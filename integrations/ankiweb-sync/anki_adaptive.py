"""Balanced FSRS Renewal Model Predictive Controller (MPC v3.1) for Anki (stdlib-only).

Reusable public integration module staying in exact numeric parity with:
  - integrations/dsh-go-plugin/lib/adaptive.mjs
  - postgrad-codex-vault/.github/scripts/anki_adaptive.py

Control law overview:
  - FSRS power-law retrievability: R(dt; S) = (1 + (19/81) * dt / max(0.25, S))^(-0.5)
    with implied stability inferred from interval I when per-card FSRS `s` is absent.
  - Asymmetric EWMA Empirical Bayes state estimator combining first-pass scheduled
    lapses (Again = 1.0, Hard = `hard_strain_weight` = 0.15): reacts immediately on
    meaningful worsening days (today_n1 >= 15 and p_today > p_win), while letting
    healthy recovery days release multi-day lockout debt smoothly.
  - H-day forward Markov propagation of active cards + unit new-card impulse response a[j].
  - Time-budget prefix-integral conservation over m = 1..H (plus terminal day balance)
    paired with continuous soft damping alpha in [0.35, 1.0], emergency brake to 0 only
    on genuine overload (high overdue, severe strain, or review saturating >=85% budget),
    cruise floor (`min_cruise_new_per_day`), and safe light-queue restart
    (`recovery_floor_new_per_day`).
  - Asymmetric slew rate: instantaneous downward braking, smooth ramp-up bounded by
    +max_daily_increase/day (except safe light-queue restart up to recovery floor).

Privacy & safety:
  - Never reads `notes.flds` or private mnemonic fields.
  - Never modifies FSRS intervals, card states, or FSRS weights.
  - Only recommends/writes per-deck `deck['newLimit']` via incremental sync.
"""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
import json
import math
from pathlib import Path
import sqlite3
from typing import Any

DEFAULT_TZ = timezone(timedelta(hours=8))
ROLLOVER_HOUR = 4
FSRS_FACTOR = 19.0 / 81.0
FSRS_DECAY = -0.5
PASS_GROWTH = 2.5

DEFAULT_CONFIG: dict[str, Any] = {
    "schema_version": "1.0",
    "controller_version": "fsrs-renewal-mpc-v3.1",
    "enabled": True,
    "target_deck": "ExamVocab::Core",
    "daily_budget_minutes": 15.0,
    "desired_retention": 0.85,
    "mpc_horizon_days": 7,
    "max_new_per_day": 15,
    "min_cruise_new_per_day": 4,
    "recovery_floor_new_per_day": 6,
    "max_daily_increase": 3,
    "rolling_active_days": 3,
    "prior_strength": 10,
    "hard_strain_weight": 0.15,
    "today_ewma_weight": 0.65,
    "soft_damp_start_strain": 0.20,
    "soft_damp_end_strain": 0.35,
    "soft_damp_min_factor": 0.35,
    "emergency_strain_rate": 0.38,
    "emergency_overdue_unreviewed": 15,
    "emergency_review_budget_ratio": 0.85,
    "default_sec_per_review_card": 16.0,
    "default_sec_per_new_card": 36.0,
}


def load_adaptive_config(vault_root: Path) -> dict[str, Any]:
    """Load personal MPC v3.1 settings merged over safe generic defaults."""
    cfg_path = vault_root / "config" / "personal" / "anki_adaptive.json"
    merged = dict(DEFAULT_CONFIG)
    if cfg_path.is_file():
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            merged.update(raw)
    return merged


def clamp_retention(value: float) -> float:
    return max(0.70, min(0.97, float(value)))


def fsrs_retrievability(elapsed_days: float, stability: float) -> float:
    """Official FSRS-4.5/5 power-law forgetting curve: R(S; S) == 0.90."""
    dt = max(0.0, float(elapsed_days))
    s = max(0.25, float(stability))
    return (1.0 + FSRS_FACTOR * (dt / s)) ** FSRS_DECAY


def implied_stability_from_interval(ivl_days: float, desired_retention: float) -> float:
    """Invert R(I; S) == R* so any card's overdue decay follows physical FSRS slope."""
    r = clamp_retention(desired_retention)
    denom = (r ** (-2.0)) - 1.0
    ivl = max(1.0, float(ivl_days))
    return max(0.25, ivl * FSRS_FACTOR / max(1e-6, denom))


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
    if not norm_target:
        return None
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


def _parse_fsrs_stability(raw_data: Any) -> float | None:
    if not raw_data:
        return None
    try:
        parsed = json.loads(raw_data) if isinstance(raw_data, (str, bytes)) else raw_data
    except Exception:
        return None
    if isinstance(parsed, dict) and parsed.get("s") is not None:
        try:
            val = float(parsed["s"])
            if math.isfinite(val) and val > 0.0:
                return val
        except (TypeError, ValueError):
            return None
    return None


def _estimate_effective_strain(
    *,
    win_n1: int,
    win_a1: int,
    win_h1: int,
    today_n1: int,
    today_a1: int,
    today_h1: int,
    p_star: float,
    prior_n0: float,
    hard_w: float,
    w_today: float,
) -> tuple[float, float, float]:
    """Asymmetric EWMA Empirical Bayes strain estimator.

    Returns (p_win, p_today, p_eff). Significant worsening days with sufficient
    sample size (today_n1 >= 15 and p_today > p_win) attack immediately, while
    healthy recovery days blend via EWMA so 3-day bad history does not lock out.
    """
    p_win = (win_a1 + hard_w * win_h1 + prior_n0 * p_star) / (win_n1 + prior_n0)
    if today_n1 > 0:
        p_today = (today_a1 + hard_w * today_h1 + prior_n0 * p_star) / (today_n1 + prior_n0)
        if p_today > p_win and today_n1 >= 15:
            p_eff = p_today
        else:
            p_eff = w_today * p_today + (1.0 - w_today) * p_win
    else:
        p_today = p_win
        p_eff = p_win
    return p_win, p_today, p_eff


def extract_telemetry(
    col_path: Path,
    latest_day: date,
    config: dict[str, Any],
    *,
    tz: timezone = DEFAULT_TZ,
    today_day_index: int | None = None,
    current_study_day: date | None = None,
    current_limit: int | None = None,
    desired_retention: float | None = None,
) -> dict[str, Any]:
    """Read-only extraction of review strain, timing, and H-day card horizon buckets."""
    rolling_days = max(1, int(config.get("rolling_active_days", 3)))
    horizon = max(2, int(config.get("mpc_horizon_days", 7)))
    raw_r = (
        desired_retention
        if desired_retention is not None and 0.70 <= float(desired_retention) <= 0.99
        else config.get("desired_retention", 0.85)
    )
    r_star = clamp_retention(float(raw_r))
    p_star = 1.0 - r_star
    prior_n0 = max(1.0, float(config.get("prior_strength", 10)))
    hard_w = max(0.0, min(1.0, float(config.get("hard_strain_weight", 0.15))))
    w_today = max(0.0, min(1.0, float(config.get("today_ewma_weight", 0.65))))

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
        card_cols = {str(r[1]).lower() for r in conn.execute("PRAGMA table_info(cards)").fetchall()}
        has_did = "did" in card_cols
        has_ivl = "ivl" in card_cols
        has_data = "data" in card_cols

        target_did = _resolve_target_deck_id(conn, str(config.get("target_deck", "")))
        if today_day_index is None:
            today_day_index = _estimate_today_day_index(conn, latest_day, tz=tz)
            active_day_index = today_day_index
        elif current_study_day is not None:
            day_offset = max(0, (current_study_day - latest_day).days)
            active_day_index = today_day_index - day_offset
        else:
            active_day_index = today_day_index

        if target_did is not None and has_did:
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
        overdue_unreviewed = 0
        learning_now = 0
        red_flagged = 0
        new_remaining = 0
        bucket_map: dict[tuple[int, int, float], int] = {}

        ivl_expr = "ivl" if has_ivl else "0"
        data_expr = "data" if has_data else "NULL"
        where_deck = "WHERE did = ?" if (target_did is not None and has_did) else ""
        params = (target_did,) if (target_did is not None and has_did) else ()

        for queue, due, flags, ivl, raw_data in conn.execute(
            f"SELECT queue, due, flags, {ivl_expr}, {data_expr} FROM cards {where_deck}",
            params,
        ):
            q = int(queue)
            if (int(flags) & 7) == 1:
                red_flagged += 1
            if q == 0:
                new_remaining += 1
            elif q in (1, 3):
                learning_now += 1
                s_val = _parse_fsrs_stability(raw_data)
                s_eff = max(0.5, s_val if s_val is not None else 0.5)
                r_base = round(fsrs_retrievability(1.0, s_eff), 4)
                b_key = (0, 3, r_base)
                bucket_map[b_key] = bucket_map.get(b_key, 0) + 1
            elif q == 2:
                due_int = int(due)
                if active_day_index is not None and due_int <= active_day_index:
                    overdue_unreviewed += 1
                if active_day_index is None or due_int <= active_day_index + 1:
                    due_tomorrow += 1

                if active_day_index is None:
                    k = 0
                    overdue_days = 0
                else:
                    due_rel = due_int - active_day_index
                    k = 0 if due_rel <= 1 else (due_rel - 1)
                    overdue_days = max(0, 1 - due_rel)

                if k < horizon:
                    s_val = _parse_fsrs_stability(raw_data)
                    if has_ivl and ivl is not None and int(ivl) > 0:
                        ivl_eff = float(ivl)
                    elif s_val is not None:
                        ivl_eff = max(1.0, s_val)
                    else:
                        ivl_eff = 2.0
                    s_eff = (
                        max(0.25, s_val)
                        if s_val is not None
                        else implied_stability_from_interval(ivl_eff, r_star)
                    )
                    r_base = round(fsrs_retrievability(ivl_eff + overdue_days, s_eff), 4)
                    nxt = max(2, int(round(ivl_eff * PASS_GROWTH)))
                    b_key = (k, nxt, r_base)
                    bucket_map[b_key] = bucket_map.get(b_key, 0) + 1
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
                "early_new_cids": set(),
                "seen_first_rev_cids": set(),
                "first_rev_lapses": 0,
                "first_rev_hards": 0,
            },
        )
        t_ms = max(0, int(time_ms or 0))
        cid_int = int(cid)
        ease_int = int(ease)
        rtype_int = int(rtype)
        bucket["clicks"] += 1
        if ease_int == 1:
            bucket["again"] += 1
        elif ease_int == 2:
            bucket["hard"] += 1
        bucket["time_ms"] += t_ms
        if rtype_int == 0:
            bucket["new_time_ms"] += t_ms
            bucket["new_cids"].add(cid_int)
            if ease_int in (1, 2):
                bucket["early_new_cids"].add(cid_int)
        else:
            bucket["rev_time_ms"] += t_ms
            bucket["rev_cids"].add(cid_int)
            if rtype_int == 1 and cid_int not in bucket["seen_first_rev_cids"]:
                bucket["seen_first_rev_cids"].add(cid_int)
                if ease_int == 1:
                    bucket["first_rev_lapses"] += 1
                elif ease_int == 2:
                    bucket["first_rev_hards"] += 1

    active_days = sorted(by_day.keys())[-rolling_days:]
    latest_bucket = by_day.get(latest_day)

    total_clicks = sum(by_day[d]["clicks"] for d in active_days)
    total_again = sum(by_day[d]["again"] for d in active_days)
    total_hard = sum(by_day[d]["hard"] for d in active_days)
    win_rev_time_s = sum(by_day[d]["rev_time_ms"] for d in active_days) / 1000.0
    win_rev_cards = sum(len(by_day[d]["rev_cids"]) for d in active_days)
    win_new_time_s = sum(by_day[d]["new_time_ms"] for d in active_days) / 1000.0
    win_new_cards = sum(len(by_day[d]["new_cids"]) for d in active_days)
    win_early_new = sum(len(by_day[d]["early_new_cids"]) for d in active_days)
    win_n1 = sum(len(by_day[d]["seen_first_rev_cids"]) for d in active_days)
    win_a1 = sum(by_day[d]["first_rev_lapses"] for d in active_days)
    win_h1 = sum(by_day[d]["first_rev_hards"] for d in active_days)

    default_rev_s = float(config.get("default_sec_per_review_card", 16.0))
    default_new_s = float(config.get("default_sec_per_new_card", 36.0))

    tau_rev_win = (win_rev_time_s + 5.0 * default_rev_s) / (win_rev_cards + 5.0)
    if latest_bucket and len(latest_bucket["rev_cids"]) > 0:
        lat_rev_cards = len(latest_bucket["rev_cids"])
        lat_rev_s = latest_bucket["rev_time_ms"] / 1000.0
        tau_rev_lat = (lat_rev_s + 5.0 * default_rev_s) / (lat_rev_cards + 5.0)
        tau_rev = (0.65 * tau_rev_lat + 0.35 * tau_rev_win) if tau_rev_lat > tau_rev_win else tau_rev_win
    else:
        tau_rev = tau_rev_win
    tau_rev = max(6.0, min(60.0, tau_rev))

    tau_new_win = (win_new_time_s + 3.0 * default_new_s) / (win_new_cards + 3.0)
    if latest_bucket and len(latest_bucket["new_cids"]) > 0:
        lat_new_cards = len(latest_bucket["new_cids"])
        lat_new_s = latest_bucket["new_time_ms"] / 1000.0
        tau_new_lat = (lat_new_s + 3.0 * default_new_s) / (lat_new_cards + 3.0)
        tau_new = (0.65 * tau_new_lat + 0.35 * tau_new_win) if tau_new_lat > tau_new_win else tau_new_win
    else:
        tau_new = tau_new_win
    tau_new = max(12.0, min(120.0, tau_new))

    p_new_win = (win_early_new + 4.0 * 0.35) / (win_new_cards + 4.0)
    if latest_bucket and len(latest_bucket["new_cids"]) > 0:
        p_new_lat = (len(latest_bucket["early_new_cids"]) + 4.0 * 0.35) / (
            len(latest_bucket["new_cids"]) + 4.0
        )
        p_new_early = max(p_new_lat, p_new_win)
    else:
        p_new_early = p_new_win
    p_new_early = max(0.05, min(0.95, p_new_early))

    rolling_again_rate = (total_again / total_clicks) if total_clicks > 0 else 0.0
    rolling_hard_rate = (total_hard / total_clicks) if total_clicks > 0 else 0.0
    rolling_first_rev_lapse_rate = (win_a1 / win_n1) if win_n1 > 0 else p_star

    if latest_bucket:
        today_n1 = len(latest_bucket["seen_first_rev_cids"])
        today_a1 = int(latest_bucket["first_rev_lapses"])
        today_h1 = int(latest_bucket["first_rev_hards"])
        latest_clicks = int(latest_bucket["clicks"])
        latest_minutes = round(latest_bucket["time_ms"] / 60000.0, 1)
        latest_again_rate = (latest_bucket["again"] / latest_clicks) if latest_clicks > 0 else 0.0
    else:
        today_n1 = 0
        today_a1 = 0
        today_h1 = 0
        latest_clicks = 0
        latest_minutes = 0.0
        latest_again_rate = rolling_again_rate

    latest_first_rev_lapse_rate = (today_a1 / today_n1) if today_n1 > 0 else rolling_first_rev_lapse_rate
    rolling_effective_strain, latest_effective_strain, effective_strain_rate = _estimate_effective_strain(
        win_n1=win_n1,
        win_a1=win_a1,
        win_h1=win_h1,
        today_n1=today_n1,
        today_a1=today_a1,
        today_h1=today_h1,
        p_star=p_star,
        prior_n0=prior_n0,
        hard_w=hard_w,
        w_today=w_today,
    )

    avg_daily_minutes = (
        round(sum(by_day[d]["time_ms"] for d in active_days) / (60000.0 * len(active_days)), 1)
        if active_days
        else 0.0
    )

    horizon_buckets = [
        {"day": k, "next_pass_ivl": nxt, "r_base": r_b, "count": cnt}
        for (k, nxt, r_b), cnt in sorted(bucket_map.items())
    ]

    return {
        "latest_day": latest_day.isoformat(),
        "active_days_count": len(active_days),
        "desired_retention": round(r_star, 4),
        "latest_clicks": latest_clicks,
        "latest_minutes": latest_minutes,
        "avg_daily_minutes": avg_daily_minutes,
        "latest_again_rate": round(latest_again_rate, 4),
        "rolling_again_rate": round(rolling_again_rate, 4),
        "latest_first_rev_lapse_rate": round(latest_first_rev_lapse_rate, 4),
        "rolling_first_rev_lapse_rate": round(rolling_first_rev_lapse_rate, 4),
        "rolling_hard_rate": round(rolling_hard_rate, 4),
        "latest_effective_strain": round(latest_effective_strain, 4),
        "rolling_effective_strain": round(rolling_effective_strain, 4),
        "effective_strain_rate": round(effective_strain_rate, 4),
        "win_n1": win_n1,
        "win_a1": win_a1,
        "win_h1": win_h1,
        "today_n1": today_n1,
        "today_a1": today_a1,
        "today_h1": today_h1,
        "p_new_early": round(p_new_early, 4),
        "avg_sec_per_review_card": round(tau_rev, 1),
        "avg_sec_per_new_card": round(tau_new, 1),
        "tomorrow_due_reviews": due_tomorrow + learning_now,
        "due_review_only": due_tomorrow,
        "overdue_unreviewed": overdue_unreviewed,
        "learning_now": learning_now,
        "new_remaining": new_remaining,
        "red_flagged": red_flagged,
        "current_limit": current_limit,
        "horizon_buckets": horizon_buckets,
    }


def _synthesize_fallback_buckets(
    telemetry: dict[str, Any],
    horizon: int,
    r_star: float,
) -> list[dict[str, Any]]:
    buckets: list[dict[str, Any]] = []
    overdue = max(0, int(telemetry.get("overdue_unreviewed", 0)))
    learning_now = max(0, int(telemetry.get("learning_now", 0)))

    if learning_now > 0:
        buckets.append(
            {
                "day": 0,
                "next_pass_ivl": 3,
                "r_base": fsrs_retrievability(1.0, 0.5),
                "count": learning_now,
            }
        )
    if overdue > 0:
        s_over = implied_stability_from_interval(2.0, r_star)
        buckets.append(
            {
                "day": 0,
                "next_pass_ivl": 5,
                "r_base": fsrs_retrievability(3.0, s_over),
                "count": overdue,
            }
        )

    due_by_day = telemetry.get("due_by_day")
    if isinstance(due_by_day, list):
        for k, cnt_raw in enumerate(due_by_day[:horizon]):
            cnt = max(0, int(cnt_raw))
            if cnt > 0:
                buckets.append({"day": k, "next_pass_ivl": 6, "r_base": r_star, "count": cnt})
        return buckets

    if "due_review_only" in telemetry:
        due_only_total = max(0, int(telemetry["due_review_only"]))
    else:
        due_only_total = max(0, int(telemetry.get("tomorrow_due_reviews", 0)) - learning_now)
    due_tomorrow_non_overdue = max(0, due_only_total - overdue)
    for k in range(horizon):
        cnt = due_tomorrow_non_overdue if k == 0 else int(round(due_tomorrow_non_overdue * (0.72 ** k)))
        if cnt > 0:
            buckets.append({"day": k, "next_pass_ivl": 6, "r_base": r_star, "count": cnt})
    return buckets


def compute_adaptive_decision(
    telemetry: dict[str, Any],
    config: dict[str, Any],
) -> dict[str, Any]:
    """Solve the balanced H-day FSRS Renewal Time-MPC with soft damping & safe recovery."""
    horizon = max(2, int(config.get("mpc_horizon_days", 7)))
    max_new = max(0, int(config.get("max_new_per_day", 15)))
    min_cruise_new = max(0, min(max_new, int(config.get("min_cruise_new_per_day", 4))))
    recovery_floor = max(min_cruise_new, min(max_new, int(config.get("recovery_floor_new_per_day", 6))))
    max_inc = max(1, int(config.get("max_daily_increase", config.get("max_daily_step", 3))))
    raw_budget = config.get("daily_budget_minutes", config.get("target_minutes_per_day", 15.0))
    budget_min = max(3.0, float(raw_budget))
    t_sec = budget_min * 60.0

    raw_r = (
        telemetry.get("desired_retention")
        if telemetry.get("desired_retention") is not None
        else config.get("desired_retention", 0.85)
    )
    r_star = clamp_retention(float(raw_r))
    p_star = 1.0 - r_star
    prior_n0 = max(1.0, float(config.get("prior_strength", 10)))
    hard_w = max(0.0, min(1.0, float(config.get("hard_strain_weight", 0.15))))
    w_today = max(0.0, min(1.0, float(config.get("today_ewma_weight", 0.65))))

    if "win_n1" in telemetry:
        win_n1 = max(0, int(telemetry.get("win_n1", 0)))
        win_a1 = max(0, int(telemetry.get("win_a1", 0)))
        win_h1 = max(0, int(telemetry.get("win_h1", 0)))
        today_n1 = max(0, int(telemetry.get("today_n1", 0)))
        today_a1 = max(0, int(telemetry.get("today_a1", 0)))
        today_h1 = max(0, int(telemetry.get("today_h1", 0)))
        _, _, p_eff = _estimate_effective_strain(
            win_n1=win_n1,
            win_a1=win_a1,
            win_h1=win_h1,
            today_n1=today_n1,
            today_a1=today_a1,
            today_h1=today_h1,
            p_star=p_star,
            prior_n0=prior_n0,
            hard_w=hard_w,
            w_today=w_today,
        )
    elif telemetry.get("effective_strain_rate") is not None:
        p_eff = float(telemetry["effective_strain_rate"])
    else:
        lat_l = float(telemetry.get("latest_first_rev_lapse_rate", telemetry.get("latest_again_rate", p_star)))
        rol_l = float(telemetry.get("rolling_first_rev_lapse_rate", telemetry.get("rolling_again_rate", p_star)))
        rol_h = float(telemetry.get("rolling_hard_rate", 0.0))
        p_eff = max(lat_l, rol_l) + hard_w * rol_h
    p_eff = max(0.01, min(0.95, p_eff))

    r_eff = max(0.05, min(0.995, 1.0 - p_eff))
    kappa = max(0.5, min(4.0, math.log(r_eff) / math.log(r_star)))

    tau_rev = max(
        6.0,
        min(60.0, float(telemetry.get("avg_sec_per_review_card", config.get("default_sec_per_review_card", 16.0)))),
    )
    tau_new = max(
        12.0,
        min(120.0, float(telemetry.get("avg_sec_per_new_card", config.get("default_sec_per_new_card", 36.0)))),
    )
    p_new_early = max(0.05, min(0.95, float(telemetry.get("p_new_early", 0.35))))

    buckets = telemetry.get("horizon_buckets")
    if not isinstance(buckets, list):
        buckets = _synthesize_fallback_buckets(telemetry, horizon, r_star)

    direct_count = [0.0] * horizon
    sched_lapses = [0.0] * horizon
    echo_mass: list[dict[int, float]] = [{} for _ in range(horizon + 10)]

    for b in buckets:
        k = int(b.get("day", 0))
        if k < 0 or k >= horizon:
            continue
        cnt = float(b.get("count", 0))
        if cnt <= 0.0:
            continue
        r_base = max(0.05, min(0.999, float(b.get("r_base", r_star))))
        nxt = max(2, int(b.get("next_pass_ivl", 3)))
        q_i = 1.0 - (r_base ** kappa)
        direct_count[k] += cnt
        sched_lapses[k] += cnt * q_i
        echo_mass[k + 1][1] = echo_mass[k + 1].get(1, 0.0) + cnt * q_i
        if k + nxt < horizon:
            echo_mass[k + nxt][nxt] = echo_mass[k + nxt].get(nxt, 0.0) + cnt * (1.0 - q_i)

    q_exist = [0.0] * horizon
    l_exist = [0.0] * horizon
    for k in range(horizon):
        e_tot = sum(echo_mass[k].values())
        q_exist[k] = direct_count[k] + e_tot
        l_exist[k] = sched_lapses[k] + e_tot * p_eff
        for ivl_e, cnt in echo_mass[k].items():
            l_c = cnt * p_eff
            p_c = cnt - l_c
            echo_mass[k + 1][1] = echo_mass[k + 1].get(1, 0.0) + l_c
            nxt = max(2, int(round(ivl_e * PASS_GROWTH)))
            if k + nxt < horizon:
                echo_mass[k + nxt][nxt] = echo_mass[k + nxt].get(nxt, 0.0) + p_c

    new_mass: list[dict[int, float]] = [{} for _ in range(horizon + 10)]
    new_mass[1][1] = p_new_early
    new_mass[3][3] = 1.0 - p_new_early
    a_imp = [0.0] * horizon
    for j in range(1, horizon):
        a_imp[j] = sum(new_mass[j].values())
        for ivl_n, cnt in new_mass[j].items():
            l_c = cnt * p_eff
            p_c = cnt - l_c
            new_mass[j + 1][1] = new_mass[j + 1].get(1, 0.0) + l_c
            nxt = max(2, int(round(ivl_n * PASS_GROWTH)))
            if j + nxt < horizon:
                new_mass[j + nxt][nxt] = new_mass[j + nxt].get(nxt, 0.0) + p_c

    l_budget = p_star * (t_sec / tau_rev)
    u_time = float(max_new)
    sum_q_time = 0.0
    sum_u_time = 0.0
    cum_a = 0.0

    for m in range(1, horizon + 1):
        k = m - 1
        if k > 0:
            cum_a += a_imp[k]
        sum_q_time += q_exist[k] * tau_rev
        sum_u_time += tau_new + cum_a * tau_rev

        free_time_m = m * t_sec - sum_q_time
        u_time = min(u_time, max(0.0, free_time_m / max(1e-9, sum_u_time)))

    free_last_time = t_sec - q_exist[horizon - 1] * tau_rev
    u_time = min(u_time, max(0.0, free_last_time / max(1e-9, tau_new + cum_a * tau_rev)))

    est_review_min = (float(telemetry.get("tomorrow_due_reviews", q_exist[0])) * tau_rev) / 60.0
    overdue = max(0, int(telemetry.get("overdue_unreviewed", 0)))

    s_lo = float(config.get("soft_damp_start_strain", 0.20))
    s_hi = max(s_lo + 1e-6, float(config.get("soft_damp_end_strain", 0.35)))
    a_min = max(0.05, min(1.0, float(config.get("soft_damp_min_factor", 0.35))))
    emerg_strain = float(config.get("emergency_strain_rate", 0.38))
    emerg_overdue = max(1, int(config.get("emergency_overdue_unreviewed", 15)))
    emerg_rev_ratio = float(config.get("emergency_review_budget_ratio", 0.85))

    is_emergency = (
        overdue >= emerg_overdue
        or p_eff >= emerg_strain
        or est_review_min >= budget_min * emerg_rev_ratio
    )

    if is_emergency:
        damping_alpha = 0.0
        raw_target = 0.0
        bounded_target = 0
    else:
        if p_eff <= s_lo:
            strain_alpha = 1.0
        elif p_eff >= s_hi:
            strain_alpha = a_min
        else:
            strain_alpha = 1.0 - (1.0 - a_min) * (p_eff - s_lo) / (s_hi - s_lo)

        if overdue > 0:
            overdue_alpha = max(a_min, 1.0 - overdue / float(emerg_overdue))
            damping_alpha = min(strain_alpha, overdue_alpha)
        else:
            damping_alpha = strain_alpha

        raw_target = u_time * damping_alpha
        u_time_int = max(0, int(math.floor(u_time)))
        bounded_target = max(0, min(max_new, int(math.floor(raw_target))))
        if overdue == 0 and est_review_min <= budget_min * 0.70 and u_time_int >= 1:
            cruise_floor = min(min_cruise_new, u_time_int)
            bounded_target = max(cruise_floor, bounded_target)

    current_limit = telemetry.get("current_limit")
    slew_capped = False
    recovery_boosted = False
    if current_limit is not None:
        cur = int(current_limit)
        if bounded_target <= cur:
            recommended = max(0, min(max_new, bounded_target))
        else:
            light_recovery_ok = (
                (not is_emergency)
                and cur < recovery_floor
                and overdue == 0
                and est_review_min <= budget_min * 0.50
                and p_eff < 0.25
            )
            allowed_up = max(cur + max_inc, recovery_floor) if light_recovery_ok else (cur + max_inc)
            recommended = min(max_new, bounded_target, allowed_up)
            if light_recovery_ok and recommended > cur + max_inc:
                recovery_boosted = True
            if bounded_target > allowed_up:
                slew_capped = True
    else:
        recommended = bounded_target

    peak_q = max(q_exist) if q_exist else 0.0
    peak_l = max(l_exist) if l_exist else 0.0

    if is_emergency:
        regime = "emergency_brake"
    elif recovery_boosted:
        regime = "recovery_floor"
    elif slew_capped:
        regime = "slew_ramp"
    elif bounded_target >= max_new and raw_target >= max_new:
        regime = "cap_bound"
    elif damping_alpha < 0.999:
        regime = "soft_damp"
    else:
        regime = "time_bound"

    latest_l = float(telemetry.get("latest_first_rev_lapse_rate", p_eff))
    rolling_l = float(telemetry.get("rolling_first_rev_lapse_rate", p_eff))
    eff_lapse = max(latest_l, rolling_l) if telemetry.get("today_n1", 1) > 0 else rolling_l

    return {
        "controller_version": str(config.get("controller_version", "fsrs-renewal-mpc-v3.1")),
        "target_deck": str(config.get("target_deck", "")),
        "previous_limit": current_limit,
        "recommended_limit": recommended,
        "raw_target": round(raw_target, 2),
        "bounded_target": bounded_target,
        "u_time": round(u_time, 2),
        "u_retention": round(raw_target, 2),
        "damping_alpha": round(damping_alpha, 2),
        "regime": regime,
        "horizon_days": horizon,
        "desired_retention": round(r_star, 4),
        "effective_strain_rate": round(p_eff, 4),
        "eff_lapse_rate": round(eff_lapse, 4),
        "eff_again_rate": round(p_eff, 4),
        "kappa": round(kappa, 2),
        "lapse_budget": round(l_budget, 1),
        "peak_expected_reviews": round(peak_q, 1),
        "peak_expected_lapses": round(peak_l, 1),
        "est_review_minutes": round(est_review_min, 1),
        "free_minutes": round(max(0.0, budget_min - est_review_min), 1),
        "overload_brake": is_emergency,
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
    prev_str = "默认" if prev is None else str(prev)
    strain_pct = round(float(decision["effective_strain_rate"]) * 100.0, 1)
    lapse_pct = round(float(decision["eff_lapse_rate"]) * 100.0, 1)
    kappa = decision["kappa"]
    alpha = decision.get("damping_alpha", 1.0)
    due = int(t["tomorrow_due_reviews"])
    overdue = int(t.get("overdue_unreviewed", 0))
    sec_rev = t["avg_sec_per_review_card"]
    sec_new = t["avg_sec_per_new_card"]
    regime = decision["regime"]
    horizon = int(decision.get("horizon_days", 7))
    peak_q = decision.get("peak_expected_reviews", due)

    due_detail = f"约{decision['est_review_minutes']}分"
    if overdue > 0:
        due_detail += f", 未完积压{overdue}张"
    base = (
        f"近{t['active_days_count']}日有效失稳率{strain_pct}%(纯忘{lapse_pct}%, κ={kappa}, 阻尼α={alpha})、"
        f"明日待复习{due}张({due_detail})、{horizon}日预期峰{peak_q}张、"
        f"实测旧卡{sec_rev}s/新卡{sec_new}s、约束={regime}"
    )
    if error_reason:
        return f"自适应新卡上限未写回（建议 {prev_str}→{rec}；{base}；原因：{error_reason}），保留原上限。"
    if applied_status == "unchanged":
        return f"自适应新卡上限保持 {rec}（{base}）。"
    return f"自适应新卡上限已自动调整：{prev_str} → {rec}（{base}）。"
