"""Transparent closed-loop adaptive new-card controller for Anki FSRS (stdlib-only).

Reusable public integration module:
  Computes tomorrow's per-deck `newLimit` from observed learner telemetry:
  1. Remaining time capacity inside `target_minutes_per_day` after tomorrow's
     known due review queue (`queue = 2, due <= today + 1`) and active
     learning/relearning cards (`queue IN (1, 3)`), using rolling per-card
     review/new duration.
  2. Overload damping driven by recent Again rate (blending latest day and
     rolling active days) plus an emergency brake when Again spikes or due
     reviews saturate the daily budget.
  3. Smooth slew-rate limiting (±max_daily_step/day, except emergency drops to 0)
     and hard bounds [min_new_per_day, max_new_per_day].

Privacy & safety:
  - Never reads `notes.flds` or private mnemonic fields.
  - Never modifies FSRS intervals, card states, or FSRS weights.
  - Only recommends/writes per-deck `deck['newLimit']` via incremental sync.
"""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
import json
from pathlib import Path
import sqlite3
from typing import Any

DEFAULT_TZ = timezone(timedelta(hours=8))
ROLLOVER_HOUR = 4

DEFAULT_CONFIG: dict[str, Any] = {
    "schema_version": "1.0",
    "controller_version": "adaptive-new-limit-v1",
    "enabled": True,
    "target_deck": "ExamVocab::Core",
    "target_minutes_per_day": 10.0,
    "min_new_per_day": 0,
    "max_new_per_day": 15,
    "max_daily_step": 3,
    "rolling_active_days": 3,
    "default_sec_per_review_card": 20.0,
    "default_sec_per_new_card": 40.0,
    "emergency_again_rate": 0.25,
    "emergency_eff_again_rate": 0.22,
    "emergency_due_reviews": 35,
    "heavy_eff_again_rate": 0.16,
    "moderate_eff_again_rate": 0.10,
    "smooth_eff_again_rate": 0.06,
    "red_flag_cap_threshold": 5,
    "red_flag_cap_new_per_day": 5,
}


def load_adaptive_config(vault_root: Path) -> dict[str, Any]:
    """Load personal adaptive-new-limit-v1 settings merged over safe defaults."""
    cfg_path = vault_root / "config" / "personal" / "anki_adaptive.json"
    merged = dict(DEFAULT_CONFIG)
    if cfg_path.is_file():
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            merged.update(raw)
    return merged


def _normalize_deck_name(raw_name: str) -> str:
    return (raw_name or "").replace("\x1f", "::")


def _study_day_for_ts_ms(ts_ms: int, tz: timezone = DEFAULT_TZ) -> date:
    dt = datetime.fromtimestamp(ts_ms / 1000.0, tz=tz)
    return (dt - timedelta(hours=ROLLOVER_HOUR)).date()


def _resolve_target_deck_id(conn: sqlite3.Connection, target_deck: str) -> int | None:
    try:
        rows = conn.execute("SELECT id, name FROM decks").fetchall()
    except sqlite3.OperationalError:
        return None
    norm_target = _normalize_deck_name(target_deck).strip()
    for did, raw_name in rows:
        if _normalize_deck_name(raw_name) == norm_target:
            return int(did)
    lower = norm_target.lower()
    partial = [int(did) for did, raw_name in rows if lower in _normalize_deck_name(raw_name).lower()]
    if len(partial) == 1:
        return partial[0]
    return None


def _estimate_today_day_index(
    conn: sqlite3.Connection, latest_day: date, tz: timezone = DEFAULT_TZ
) -> int | None:
    try:
        row = conn.execute("SELECT crt FROM col LIMIT 1").fetchone()
    except sqlite3.OperationalError:
        return None
    if not row or row[0] is None:
        return None
    crt_day = datetime.fromtimestamp(int(row[0]), tz=tz).date()
    return max(0, (latest_day - crt_day).days)


def extract_telemetry(
    col_path: Path,
    latest_day: date,
    config: dict[str, Any],
    *,
    tz: timezone = DEFAULT_TZ,
    today_day_index: int | None = None,
    current_limit: int | None = None,
) -> dict[str, Any]:
    """Read-only extraction of recent review pacing, Again rates, and tomorrow's due queue."""
    rolling_days = max(1, int(config.get("rolling_active_days", 3)))
    lookback_start = datetime.combine(
        latest_day - timedelta(days=14), time(ROLLOVER_HOUR, 0), tzinfo=tz
    )
    end_dt = datetime.combine(
        latest_day + timedelta(days=1), time(ROLLOVER_HOUR, 0), tzinfo=tz
    )
    start_ms = int(lookback_start.timestamp() * 1000)
    end_ms = int(end_dt.timestamp() * 1000)

    conn = sqlite3.connect(f"file:{col_path.as_posix()}?mode=ro", uri=True)
    try:
        target_did = _resolve_target_deck_id(conn, str(config.get("target_deck", "")))
        if today_day_index is None:
            today_day_index = _estimate_today_day_index(conn, latest_day, tz=tz)

        if target_did is not None:
            rev_rows = conn.execute(
                """
                SELECT r.id, r.cid, r.ease, r.time, r.type
                FROM revlog r
                JOIN cards c ON c.id = r.cid
                WHERE c.did = ? AND r.id >= ? AND r.id < ?
                ORDER BY r.id ASC
                """,
                (target_did, start_ms, end_ms),
            ).fetchall()
        else:
            rev_rows = conn.execute(
                """
                SELECT id, cid, ease, time, type
                FROM revlog
                WHERE id >= ? AND id < ?
                ORDER BY id ASC
                """,
                (start_ms, end_ms),
            ).fetchall()

        due_tomorrow = 0
        learning_now = 0
        red_flagged = 0
        where_deck = "WHERE did = ?" if target_did is not None else ""
        params = (target_did,) if target_did is not None else ()
        for queue, due, flags in conn.execute(
            f"SELECT queue, due, flags FROM cards {where_deck}", params
        ):
            q = int(queue)
            if (int(flags) & 7) == 1:
                red_flagged += 1
            if q in (1, 3):
                learning_now += 1
            elif q == 2:
                if today_day_index is None or int(due) <= today_day_index + 1:
                    due_tomorrow += 1
    finally:
        conn.close()

    by_day: dict[date, dict[str, Any]] = {}
    for ts_ms, cid, ease, time_ms, rtype in rev_rows:
        d = _study_day_for_ts_ms(int(ts_ms), tz=tz)
        if d > latest_day:
            continue
        bucket = by_day.setdefault(
            d,
            {
                "clicks": 0,
                "again": 0,
                "hard": 0,
                "time_ms": 0,
                "rev_time_ms": 0,
                "rev_cids": set(),
                "new_time_ms": 0,
                "new_cids": set(),
            },
        )
        t_ms = max(0, int(time_ms or 0))
        bucket["clicks"] += 1
        if int(ease) == 1:
            bucket["again"] += 1
        elif int(ease) == 2:
            bucket["hard"] += 1
        bucket["time_ms"] += t_ms
        if int(rtype) == 0:
            bucket["new_time_ms"] += t_ms
            bucket["new_cids"].add(int(cid))
        else:
            bucket["rev_time_ms"] += t_ms
            bucket["rev_cids"].add(int(cid))

    active_days = sorted(by_day.keys())[-rolling_days:]
    latest_bucket = by_day.get(latest_day) or (by_day[active_days[-1]] if active_days else None)

    total_clicks = sum(by_day[d]["clicks"] for d in active_days)
    total_again = sum(by_day[d]["again"] for d in active_days)
    total_hard = sum(by_day[d]["hard"] for d in active_days)
    total_rev_time = sum(by_day[d]["rev_time_ms"] for d in active_days)
    total_rev_cards = sum(len(by_day[d]["rev_cids"]) for d in active_days)
    total_new_time = sum(by_day[d]["new_time_ms"] for d in active_days)
    total_new_cards = sum(len(by_day[d]["new_cids"]) for d in active_days)

    default_rev_s = float(config.get("default_sec_per_review_card", 20.0))
    default_new_s = float(config.get("default_sec_per_new_card", 40.0))

    if total_rev_cards >= 5:
        avg_sec_per_review = max(8.0, min(45.0, (total_rev_time / 1000.0) / total_rev_cards))
    else:
        avg_sec_per_review = default_rev_s

    if total_new_cards >= 3:
        avg_sec_per_new = max(15.0, min(90.0, (total_new_time / 1000.0) / total_new_cards))
    else:
        avg_sec_per_new = default_new_s

    rolling_again_rate = (total_again / total_clicks) if total_clicks > 0 else 0.0
    rolling_hard_rate = (total_hard / total_clicks) if total_clicks > 0 else 0.0
    if latest_bucket and latest_bucket["clicks"] > 0:
        latest_again_rate = latest_bucket["again"] / latest_bucket["clicks"]
        latest_minutes = round(latest_bucket["time_ms"] / 60000.0, 1)
        latest_clicks = latest_bucket["clicks"]
    else:
        latest_again_rate = rolling_again_rate
        latest_minutes = 0.0
        latest_clicks = 0

    avg_daily_minutes = (
        round(sum(by_day[d]["time_ms"] for d in active_days) / (60000.0 * len(active_days)), 1)
        if active_days
        else 0.0
    )

    return {
        "latest_day": latest_day.isoformat(),
        "active_days_count": len(active_days),
        "latest_clicks": latest_clicks,
        "latest_minutes": latest_minutes,
        "avg_daily_minutes": avg_daily_minutes,
        "latest_again_rate": round(latest_again_rate, 4),
        "rolling_again_rate": round(rolling_again_rate, 4),
        "rolling_hard_rate": round(rolling_hard_rate, 4),
        "avg_sec_per_review_card": round(avg_sec_per_review, 1),
        "avg_sec_per_new_card": round(avg_sec_per_new, 1),
        "tomorrow_due_reviews": due_tomorrow + learning_now,
        "due_review_only": due_tomorrow,
        "learning_now": learning_now,
        "red_flagged": red_flagged,
        "current_limit": current_limit,
    }


def compute_adaptive_decision(
    telemetry: dict[str, Any],
    config: dict[str, Any],
) -> dict[str, Any]:
    """Pure deterministic control law returning tomorrow's recommended new_per_day + audit info."""
    min_new = max(0, int(config.get("min_new_per_day", 0)))
    max_new = max(min_new, int(config.get("max_new_per_day", 15)))
    max_step = max(1, int(config.get("max_daily_step", 3)))
    target_min = max(3.0, float(config.get("target_minutes_per_day", 10.0)))

    latest_again = float(telemetry["latest_again_rate"])
    rolling_again = float(telemetry["rolling_again_rate"])
    eff_again = 0.5 * latest_again + 0.5 * rolling_again
    due_tomorrow = int(telemetry["tomorrow_due_reviews"])
    sec_rev = float(telemetry["avg_sec_per_review_card"])
    sec_new = float(telemetry["avg_sec_per_new_card"])
    latest_min = float(telemetry["latest_minutes"])
    red_flagged = int(telemetry["red_flagged"])
    current_limit = telemetry.get("current_limit")

    est_review_sec = due_tomorrow * sec_rev
    free_sec = max(0.0, target_min * 60.0 - est_review_sec)
    time_budget_new = free_sec / max(1.0, sec_new)

    emergency_again = float(config.get("emergency_again_rate", 0.25))
    emergency_eff = float(config.get("emergency_eff_again_rate", 0.22))
    emergency_due = int(config.get("emergency_due_reviews", 35))
    heavy_eff = float(config.get("heavy_eff_again_rate", 0.16))
    moderate_eff = float(config.get("moderate_eff_again_rate", 0.10))
    smooth_eff = float(config.get("smooth_eff_again_rate", 0.06))

    is_emergency = (
        latest_again >= emergency_again
        or eff_again >= emergency_eff
        or due_tomorrow >= emergency_due
    )

    if is_emergency:
        gamma = 0.0
        regime = "emergency_brake"
    elif eff_again >= heavy_eff:
        gamma = 0.45
        regime = "heavy_load"
    elif eff_again >= moderate_eff:
        gamma = 0.75
        regime = "moderate_load"
    elif eff_again < smooth_eff and latest_min <= target_min * 0.9:
        gamma = 1.10
        regime = "smooth_cruise"
    else:
        gamma = 1.00
        regime = "normal"

    raw_target = int(round(time_budget_new * gamma))
    bounded = max(min_new, min(max_new, raw_target))

    red_flag_threshold = int(config.get("red_flag_cap_threshold", 5))
    red_flag_cap = int(config.get("red_flag_cap_new_per_day", 5))
    red_flag_capped = False
    if red_flagged >= red_flag_threshold and bounded > red_flag_cap:
        bounded = max(min_new, red_flag_cap)
        red_flag_capped = True

    if is_emergency:
        recommended = min_new
    elif current_limit is not None:
        cur = int(current_limit)
        recommended = max(cur - max_step, min(cur + max_step, bounded))
        recommended = max(min_new, min(max_new, recommended))
    else:
        recommended = bounded

    return {
        "controller_version": str(config.get("controller_version", "adaptive-new-limit-v1")),
        "target_deck": str(config.get("target_deck", "")),
        "previous_limit": current_limit,
        "recommended_limit": recommended,
        "raw_target": raw_target,
        "bounded_target": bounded,
        "regime": regime,
        "gamma": gamma,
        "eff_again_rate": round(eff_again, 4),
        "est_review_minutes": round(est_review_sec / 60.0, 1),
        "free_minutes": round(free_sec / 60.0, 1),
        "red_flag_capped": red_flag_capped,
        "changed": (current_limit is None) or (int(current_limit) != recommended),
        "telemetry": telemetry,
    }


def format_decision_note(
    decision: dict[str, Any],
    *,
    applied_status: str,
    error_reason: str | None = None,
) -> str:
    """Compact human-readable audit line safe for study_records.jsonl (zero private hooks)."""
    t = decision["telemetry"]
    prev = decision["previous_limit"]
    rec = decision["recommended_limit"]
    prev_str = "default" if prev is None else str(prev)
    eff_pct = round(float(decision["eff_again_rate"]) * 100.0, 1)
    due = int(t["tomorrow_due_reviews"])
    sec_rev = t["avg_sec_per_review_card"]
    sec_new = t["avg_sec_per_new_card"]
    regime = decision["regime"]

    base = (
        f"{t['active_days_count']}d eff_again={eff_pct}%, "
        f"due_tomorrow={due} (~{decision['est_review_minutes']}m), "
        f"pace={sec_rev}s/rev {sec_new}s/new, regime={regime}"
    )
    if error_reason:
        return f"Adaptive newLimit skipped ({prev_str}->{rec}; {base}; reason={error_reason})."
    if applied_status == "unchanged":
        return f"Adaptive newLimit kept at {rec} ({base})."
    return f"Adaptive newLimit updated: {prev_str} -> {rec} ({base})."
