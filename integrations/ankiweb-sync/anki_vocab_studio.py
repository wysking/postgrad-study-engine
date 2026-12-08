"""Reusable AnkiWeb studio exporter and safe incremental write-back helper.

Two explicit modes:
  - export: Read-only download from AnkiWeb (upload=False) producing an
    ephemeral JSON bundle of existing private mnemonic samples, red-flagged
    cards, stubborn unhooked cards, upcoming queued new cards, and deck limits.
    Intended ONLY for short-lived private Actions artifacts, never Git history.
  - apply-patch: Incremental-only write-back of Private_Hook entries and
    per-deck daily new-card limits (deck['newLimit']). Preserves non-empty
    unflagged learner hooks by default and refuses full_upload unconditionally.
"""

from __future__ import annotations

import argparse
import base64
from datetime import datetime, timedelta, timezone
import gzip
import html
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
from typing import Any

DEFAULT_TZ = timezone(timedelta(hours=8))
CORE_DEF_RE = re.compile(r'<div class="core-def">(.*?)</div>', re.DOTALL)
TAG_RE = re.compile(r"<[^>]+>")
VALID_MODES = frozenset({"fill_if_empty", "fill_or_redflag", "force_replace"})
MAX_DECOMPRESSED_PATCH_BYTES = 1024 * 1024  # 1 MiB safety cap
MAX_NEW_PER_DAY = 200


def strip_html(raw: str) -> str:
    """Strip HTML markup and collapse whitespace from an Anki field string."""
    text = html.unescape(TAG_RE.sub(" ", raw or ""))
    return " ".join(text.split())


def extract_three_fields(flds: str) -> tuple[str, str, str, str]:
    """Return (word, short_def, full_meaning_text, private_hook_text)."""
    parts = (flds or "").split("\x1f")
    word = strip_html(parts[0]) if parts else ""
    meaning_raw = parts[1] if len(parts) > 1 else ""
    hook_raw = parts[2] if len(parts) > 2 else ""

    match = CORE_DEF_RE.search(meaning_raw)
    full_meaning = strip_html(meaning_raw)
    short_def = strip_html(match.group(1)) if match else full_meaning[:60]
    if len(full_meaning) > 260:
        full_meaning = full_meaning[:257] + "..."
    private_hook = strip_html(hook_raw)
    return word, short_def, full_meaning, private_hook


def render_hook_html(hook_text: str) -> str:
    """HTML-escape plain mnemonic text and convert newlines to <br> tags."""
    normalized = hook_text.replace("\r\n", "\n").replace("\r", "\n").strip()
    escaped = html.escape(normalized, quote=False)
    return escaped.replace("\n", "<br>")


def normalize_deck_name(raw_name: str) -> str:
    """Normalize Anki's unit-separator deck delimiter into '::'."""
    return (raw_name or "").replace("\x1f", "::")


def encode_patch_payload(patch: dict[str, Any], compress: bool = True) -> str:
    """Serialize and optionally gzip-compress a studio patch into base64."""
    raw = json.dumps(patch, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if compress:
        raw = gzip.compress(raw, compresslevel=9)
    return base64.b64encode(raw).decode("ascii")


def validate_patch(patch: Any) -> dict[str, Any]:
    """Validate Private_Hook rewrite entries and bounded per-deck newLimit updates."""
    if not isinstance(patch, dict):
        raise ValueError("Patch payload must be a JSON object.")

    hooks_raw = patch.get("hooks", [])
    if hooks_raw is None:
        hooks_raw = []
    if not isinstance(hooks_raw, list):
        raise ValueError("'hooks' must be a list.")

    hooks: list[dict[str, Any]] = []
    for idx, item in enumerate(hooks_raw):
        if not isinstance(item, dict):
            raise ValueError(f"hooks[{idx}] must be an object.")
        nid = item.get("nid")
        word = item.get("word")
        if nid is not None and (not isinstance(nid, int) or isinstance(nid, bool) or nid <= 0):
            raise ValueError(f"hooks[{idx}].nid must be a positive integer.")
        if word is not None and (not isinstance(word, str) or not word.strip()):
            raise ValueError(f"hooks[{idx}].word must be a non-empty string.")
        if nid is None and word is None:
            raise ValueError(f"hooks[{idx}] must specify 'nid' or 'word'.")

        hook = item.get("hook")
        if not isinstance(hook, str) or not hook.strip():
            raise ValueError(f"hooks[{idx}].hook must be a non-empty string.")

        mode = item.get("mode", "fill_or_redflag")
        if mode not in VALID_MODES:
            raise ValueError(f"hooks[{idx}].mode must be one of {sorted(VALID_MODES)}.")

        clear_red_flag = item.get("clear_red_flag", True)
        if not isinstance(clear_red_flag, bool):
            raise ValueError(f"hooks[{idx}].clear_red_flag must be a boolean.")

        hooks.append(
            {
                "nid": nid,
                "word": word.strip() if isinstance(word, str) else None,
                "hook": hook.strip(),
                "mode": mode,
                "clear_red_flag": clear_red_flag,
            }
        )

    limits_raw = patch.get("deck_new_limits", [])
    if limits_raw is None:
        limits_raw = []
    if not isinstance(limits_raw, list):
        raise ValueError("'deck_new_limits' must be a list.")

    deck_limits: list[dict[str, Any]] = []
    for idx, item in enumerate(limits_raw):
        if not isinstance(item, dict):
            raise ValueError(f"deck_new_limits[{idx}] must be an object.")
        deck_name = item.get("deck_name")
        if not isinstance(deck_name, str) or not deck_name.strip():
            raise ValueError(f"deck_new_limits[{idx}].deck_name must be a non-empty string.")
        if "new_per_day" not in item:
            raise ValueError(f"deck_new_limits[{idx}].new_per_day is required (int or null).")
        new_per_day = item["new_per_day"]
        if new_per_day is not None:
            if (
                not isinstance(new_per_day, int)
                or isinstance(new_per_day, bool)
                or new_per_day < 0
                or new_per_day > MAX_NEW_PER_DAY
            ):
                raise ValueError(
                    f"deck_new_limits[{idx}].new_per_day must be null or 0..{MAX_NEW_PER_DAY}."
                )
        deck_limits.append(
            {
                "deck_name": deck_name.strip(),
                "new_per_day": new_per_day,
            }
        )

    return {"hooks": hooks, "deck_new_limits": deck_limits}


def _gunzip_bounded(data: bytes, max_bytes: int) -> bytes:
    with gzip.GzipFile(fileobj=io.BytesIO(data), mode="rb") as gz:
        out = gz.read(max_bytes + 1)
    if len(out) > max_bytes:
        raise ValueError("Decompressed patch payload exceeds maximum allowed size.")
    return out


def decode_patch_payload(raw_b64: str) -> dict[str, Any]:
    """Decode and size-bound a base64 (optionally gzipped) studio patch payload."""
    cleaned = "".join((raw_b64 or "").split())
    if not cleaned:
        raise ValueError("Empty patch_b64 payload.")
    try:
        raw_bytes = base64.b64decode(cleaned, validate=True)
    except Exception as exc:
        raise ValueError(f"Invalid base64 patch payload: {exc}") from exc

    if raw_bytes.startswith(b"\x1f\x8b"):
        try:
            raw_bytes = _gunzip_bounded(raw_bytes, MAX_DECOMPRESSED_PATCH_BYTES)
        except ValueError:
            raise
        except Exception as exc:
            raise ValueError(f"Failed to decompress gzipped patch payload: {exc}") from exc
    elif len(raw_bytes) > MAX_DECOMPRESSED_PATCH_BYTES:
        raise ValueError("Patch payload exceeds maximum allowed size.")

    try:
        parsed = json.loads(raw_bytes.decode("utf-8"))
    except Exception as exc:
        raise ValueError(f"Invalid UTF-8 JSON patch payload: {exc}") from exc

    return validate_patch(parsed)


def export_studio_bundle(
    col_path: Path,
    *,
    upcoming_limit: int = 50,
    sample_limit: int = 200,
    recent_days: int = 7,
    priority_deck_substring: str = "",
    now: datetime | None = None,
    deck_configs: dict[int, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Read-only SQLite export of samples, red-flagged, stubborn, and upcoming cards."""
    current = (now or datetime.now(DEFAULT_TZ)).astimezone(DEFAULT_TZ)
    cutoff_ms = int((current - timedelta(days=max(1, recent_days))).timestamp() * 1000)

    conn = sqlite3.connect(f"file:{col_path.as_posix()}?mode=ro", uri=True)
    try:
        deck_names: dict[int, str] = {}
        try:
            for did, raw_name in conn.execute("SELECT id, name FROM decks"):
                deck_names[int(did)] = normalize_deck_name(raw_name)
        except sqlite3.OperationalError:
            pass

        deck_counts: dict[int, dict[str, int]] = {}
        for did, queue, cnt in conn.execute(
            "SELECT did, queue, COUNT(*) FROM cards GROUP BY did, queue"
        ):
            d = deck_counts.setdefault(
                int(did), {"new_total": 0, "learning_total": 0, "review_total": 0, "other_total": 0}
            )
            if queue == 0:
                d["new_total"] += int(cnt)
            elif queue in (1, 3):
                d["learning_total"] += int(cnt)
            elif queue == 2:
                d["review_total"] += int(cnt)
            else:
                d["other_total"] += int(cnt)

        decks_out: list[dict[str, Any]] = []
        for did in sorted(set(deck_names.keys()) | set(deck_counts.keys())):
            counts = deck_counts.get(
                did, {"new_total": 0, "learning_total": 0, "review_total": 0, "other_total": 0}
            )
            cfg = (deck_configs or {}).get(did, {})
            decks_out.append(
                {
                    "id": did,
                    "name": deck_names.get(did, f"deck:{did}"),
                    "preset_new_per_day": cfg.get("preset_new_per_day"),
                    "deck_new_limit": cfg.get("deck_new_limit"),
                    "due_new_today": cfg.get("due_new_today"),
                    "due_review_today": cfg.get("due_review_today"),
                    **counts,
                }
            )

        recent_again_by_cid: dict[int, int] = {}
        recent_seen_cids: set[int] = set()
        for cid, again_cnt in conn.execute(
            """
            SELECT cid, SUM(CASE WHEN ease = 1 THEN 1 ELSE 0 END)
            FROM revlog
            WHERE id >= ?
            GROUP BY cid
            """,
            (cutoff_ms,),
        ):
            cid_int = int(cid)
            recent_seen_cids.add(cid_int)
            if again_cnt and int(again_cnt) > 0:
                recent_again_by_cid[cid_int] = int(again_cnt)

        rows = conn.execute(
            """
            SELECT n.id, n.mod, n.flds,
                   c.id, c.did, c.queue, c.due, c.reps, c.lapses, c.flags, c.mod
            FROM notes n
            JOIN cards c ON c.nid = n.id
            ORDER BY n.id ASC, c.id ASC
            """
        ).fetchall()
    finally:
        conn.close()

    notes_map: dict[int, dict[str, Any]] = {}
    for nid, nmod, flds, cid, did, queue, due, reps, lapses, flags, cmod in rows:
        nid_int = int(nid)
        cid_int = int(cid)
        did_int = int(did)
        word, short_def, full_meaning, private_hook = extract_three_fields(flds)
        if not word:
            continue

        entry = notes_map.get(nid_int)
        if entry is None:
            entry = {
                "nid": nid_int,
                "note_mod": int(nmod),
                "word": word,
                "short_def": short_def,
                "exam_meaning": full_meaning,
                "private_hook": private_hook,
                "deck_id": did_int,
                "deck_name": deck_names.get(did_int, f"deck:{did_int}"),
                "cids": [],
                "red_flagged": False,
                "lapses": 0,
                "reps": 0,
                "recent_again": 0,
                "recent_seen": False,
                "is_new": False,
                "min_new_due": None,
                "max_card_mod": 0,
            }
            notes_map[nid_int] = entry

        entry["cids"].append(cid_int)
        if (int(flags) & 7) == 1:
            entry["red_flagged"] = True
        entry["lapses"] = max(entry["lapses"], int(lapses))
        entry["reps"] = max(entry["reps"], int(reps))
        entry["recent_again"] += recent_again_by_cid.get(cid_int, 0)
        if cid_int in recent_seen_cids:
            entry["recent_seen"] = True
        if int(queue) == 0:
            entry["is_new"] = True
            due_int = int(due)
            if entry["min_new_due"] is None or due_int < entry["min_new_due"]:
                entry["min_new_due"] = due_int
        entry["max_card_mod"] = max(entry["max_card_mod"], int(cmod))

    hook_samples: list[dict[str, Any]] = []
    red_flagged: list[dict[str, Any]] = []
    stubborn_unhooked: list[dict[str, Any]] = []
    upcoming_candidates: list[dict[str, Any]] = []

    for entry in notes_map.values():
        has_hook = bool(entry["private_hook"])
        if has_hook:
            hook_samples.append(
                {
                    "nid": entry["nid"],
                    "word": entry["word"],
                    "short_def": entry["short_def"],
                    "private_hook": entry["private_hook"],
                    "deck_name": entry["deck_name"],
                    "lapses": entry["lapses"],
                    "reps": entry["reps"],
                    "red_flagged": entry["red_flagged"],
                    "note_mod": entry["note_mod"],
                }
            )
        if entry["red_flagged"]:
            red_flagged.append(
                {
                    "nid": entry["nid"],
                    "cids": entry["cids"],
                    "word": entry["word"],
                    "short_def": entry["short_def"],
                    "exam_meaning": entry["exam_meaning"],
                    "current_hook": entry["private_hook"],
                    "deck_name": entry["deck_name"],
                    "lapses": entry["lapses"],
                    "reps": entry["reps"],
                    "max_card_mod": entry["max_card_mod"],
                }
            )
        if not has_hook and (entry["lapses"] >= 1 or entry["recent_again"] > 0):
            stubborn_unhooked.append(
                {
                    "nid": entry["nid"],
                    "word": entry["word"],
                    "short_def": entry["short_def"],
                    "exam_meaning": entry["exam_meaning"],
                    "deck_name": entry["deck_name"],
                    "lapses": entry["lapses"],
                    "recent_again": entry["recent_again"],
                    "reps": entry["reps"],
                }
            )
        if not has_hook and entry["is_new"] and not entry["red_flagged"]:
            upcoming_candidates.append(entry)

    hook_samples.sort(key=lambda x: (-x["note_mod"], x["nid"]))
    if sample_limit >= 0:
        hook_samples = hook_samples[:sample_limit]
    for item in hook_samples:
        item.pop("note_mod", None)

    red_flagged.sort(key=lambda x: (-x["max_card_mod"], x["nid"]))
    for item in red_flagged:
        item.pop("max_card_mod", None)

    stubborn_unhooked.sort(key=lambda x: (-x["recent_again"], -x["lapses"], x["nid"]))
    stubborn_unhooked = stubborn_unhooked[:60]

    priority = priority_deck_substring.strip()
    upcoming_candidates.sort(
        key=lambda e: (
            0 if (priority and priority in e["deck_name"]) else 1,
            e["min_new_due"] if e["min_new_due"] is not None else 10**12,
            e["nid"],
        )
    )
    upcoming_new = [
        {
            "nid": e["nid"],
            "word": e["word"],
            "short_def": e["short_def"],
            "exam_meaning": e["exam_meaning"],
            "deck_name": e["deck_name"],
            "due": e["min_new_due"],
        }
        for e in upcoming_candidates[: max(0, upcoming_limit)]
    ]

    return {
        "exported_at": current.isoformat(timespec="seconds"),
        "counts": {
            "total_notes": len(notes_map),
            "hook_samples": len(hook_samples),
            "red_flagged": len(red_flagged),
            "stubborn_unhooked": len(stubborn_unhooked),
            "upcoming_new": len(upcoming_new),
        },
        "decks": decks_out,
        "hook_samples": hook_samples,
        "red_flagged": red_flagged,
        "stubborn_unhooked": stubborn_unhooked,
        "upcoming_new": upcoming_new,
    }


def _find_private_hook_field_index(note: Any) -> int | None:
    keys = list(note.keys()) if hasattr(note, "keys") else []
    for idx, name in enumerate(keys):
        if name == "Private_Hook":
            return idx
    if len(note.fields) >= 3:
        return 2
    return None


def _resolve_deck_id(col: Any, query: str) -> tuple[int | None, str | None, str | None]:
    all_decks = [(int(d.id), normalize_deck_name(d.name)) for d in col.decks.all_names_and_ids()]
    q_norm = normalize_deck_name(query).strip()
    for did, name in all_decks:
        if name == q_norm:
            return did, name, None
    q_lower = q_norm.lower()
    exact_ci = [(did, name) for did, name in all_decks if name.lower() == q_lower]
    if len(exact_ci) == 1:
        return exact_ci[0][0], exact_ci[0][1], None
    partial = [(did, name) for did, name in all_decks if q_lower in name.lower()]
    if len(partial) == 1:
        return partial[0][0], partial[0][1], None
    if len(partial) > 1:
        return None, None, "ambiguous_deck"
    return None, None, "deck_not_found"


def apply_patch_to_collection(
    col: Any,
    patch: dict[str, Any],
    *,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Apply validated hooks & per-deck new limits safely to an Anki Collection."""
    validated = validate_patch(patch)

    word_to_nids: dict[str, list[int]] = {}
    known_nids: set[int] = set()
    for nid, flds in col.db.all("SELECT id, flds FROM notes"):
        nid_int = int(nid)
        known_nids.add(nid_int)
        word, _, _, _ = extract_three_fields(flds)
        if word:
            word_to_nids.setdefault(word.lower(), []).append(nid_int)

    cards_by_nid: dict[int, list[tuple[int, int]]] = {}
    for cid, nid, flags in col.db.all("SELECT id, nid, flags FROM cards"):
        cards_by_nid.setdefault(int(nid), []).append((int(cid), int(flags)))

    hook_results: list[dict[str, Any]] = []
    updated_hooks = 0
    skipped_hooks = 0
    cleared_red_flags = 0

    for item in validated["hooks"]:
        target_nid: int | None = item["nid"]
        target_word = item["word"]
        if target_nid is not None:
            if target_nid not in known_nids:
                skipped_hooks += 1
                hook_results.append(
                    {"word": target_word, "nid": target_nid, "action": "skipped", "reason": "nid_not_found"}
                )
                continue
        else:
            matches = word_to_nids.get((target_word or "").lower(), [])
            if len(matches) != 1:
                reason = "word_not_found" if not matches else "ambiguous_word"
                skipped_hooks += 1
                hook_results.append(
                    {"word": target_word, "nid": None, "action": "skipped", "reason": reason}
                )
                continue
            target_nid = matches[0]

        note = col.get_note(target_nid)
        word_actual = strip_html(note.fields[0]) if note.fields else (target_word or "")
        field_idx = _find_private_hook_field_index(note)
        if field_idx is None:
            skipped_hooks += 1
            hook_results.append(
                {
                    "word": word_actual,
                    "nid": target_nid,
                    "action": "skipped",
                    "reason": "missing_private_hook_field",
                }
            )
            continue

        current_hook = strip_html(note.fields[field_idx])
        has_existing = bool(current_hook)
        note_cards = cards_by_nid.get(target_nid, [])
        red_cids = [cid for cid, flags in note_cards if (flags & 7) == 1]
        is_red_flagged = bool(red_cids)

        mode = item["mode"]
        if mode == "fill_if_empty" and has_existing:
            skipped_hooks += 1
            hook_results.append(
                {"word": word_actual, "nid": target_nid, "action": "skipped", "reason": "already_has_hook"}
            )
            continue
        if mode == "fill_or_redflag" and has_existing and not is_red_flagged:
            skipped_hooks += 1
            hook_results.append(
                {
                    "word": word_actual,
                    "nid": target_nid,
                    "action": "skipped",
                    "reason": "already_has_hook_unflagged",
                }
            )
            continue

        rendered = render_hook_html(item["hook"])
        will_clear_flag = bool(item["clear_red_flag"] and is_red_flagged)
        if not dry_run:
            note.fields[field_idx] = rendered
            col.update_note(note)
            if will_clear_flag:
                col.set_user_flag_for_cards(0, red_cids)

        updated_hooks += 1
        if will_clear_flag:
            cleared_red_flags += 1
        hook_results.append(
            {
                "word": word_actual,
                "nid": target_nid,
                "action": "would_update" if dry_run else "updated",
                "replaced_existing": has_existing,
                "cleared_red_flag": will_clear_flag,
            }
        )

    deck_results: list[dict[str, Any]] = []
    updated_decks = 0
    skipped_decks = 0

    for item in validated["deck_new_limits"]:
        did, resolved_name, err = _resolve_deck_id(col, item["deck_name"])
        if did is None:
            skipped_decks += 1
            deck_results.append({"deck_name": item["deck_name"], "action": "skipped", "reason": err})
            continue
        deck = col.decks.get(did)
        if deck is None:
            skipped_decks += 1
            deck_results.append({"deck_name": resolved_name, "action": "skipped", "reason": "deck_not_found"})
            continue
        old_limit = deck.get("newLimit")
        new_limit = item["new_per_day"]
        if not dry_run:
            deck["newLimit"] = new_limit
            col.decks.save(deck)
        updated_decks += 1
        deck_results.append(
            {
                "deck_name": resolved_name,
                "deck_id": did,
                "old_new_limit": old_limit,
                "new_limit": new_limit,
                "action": "would_update" if dry_run else "updated",
            }
        )

    return {
        "dry_run": dry_run,
        "counts": {
            "hooks_requested": len(validated["hooks"]),
            "hooks_updated": updated_hooks,
            "hooks_skipped": skipped_hooks,
            "red_flags_cleared": cleared_red_flags,
            "decks_requested": len(validated["deck_new_limits"]),
            "decks_updated": updated_decks,
            "decks_skipped": skipped_decks,
        },
        "hooks": hook_results,
        "deck_new_limits": deck_results,
    }


def sync_download_collection(col: Any, hkey: str, endpoint: str | None = None) -> Any:
    """Pull latest AnkiWeb collection into `col` strictly one-way (upload=False)."""
    from anki.sync_pb2 import SyncAuth, SyncCollectionResponse

    auth = SyncAuth(hkey=hkey, endpoint=endpoint) if endpoint else SyncAuth(hkey=hkey)
    resp = col.sync_collection(auth, sync_media=False)
    if getattr(resp, "new_endpoint", ""):
        auth = SyncAuth(hkey=hkey, endpoint=resp.new_endpoint)
        resp = col.sync_collection(auth, sync_media=False)
    if resp.required in (
        SyncCollectionResponse.FULL_SYNC,
        SyncCollectionResponse.FULL_DOWNLOAD,
        SyncCollectionResponse.FULL_UPLOAD,
    ):
        col.full_upload_or_download(auth=auth, server_usn=None, upload=False)
    return auth


def sync_upload_incremental_only(col: Any, auth: Any) -> str:
    """Push incremental edits back to AnkiWeb; NEVER allow full_upload."""
    from anki.sync_pb2 import SyncCollectionResponse

    resp = col.sync_collection(auth, sync_media=False)
    if getattr(resp, "new_endpoint", ""):
        from anki.sync_pb2 import SyncAuth

        auth = SyncAuth(hkey=auth.hkey, endpoint=resp.new_endpoint)
        resp = col.sync_collection(auth, sync_media=False)
    if resp.required in (
        SyncCollectionResponse.FULL_SYNC,
        SyncCollectionResponse.FULL_DOWNLOAD,
        SyncCollectionResponse.FULL_UPLOAD,
    ):
        raise RuntimeError(
            f"Refusing non-incremental AnkiWeb upload (required={resp.required}) "
            "to protect mobile progress."
        )
    if resp.required == SyncCollectionResponse.NO_CHANGES:
        return "no_changes"
    return "incremental_synced"


def main() -> int:
    """CLI entry point for AnkiWeb studio bundle export and incremental patch apply."""
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_exp = sub.add_parser("export", help="Read-only export of samples and upcoming vocab queue")
    p_exp.add_argument("--output", type=Path, required=True)
    p_exp.add_argument("--upcoming-limit", type=int, default=50)
    p_exp.add_argument("--sample-limit", type=int, default=200)
    p_exp.add_argument("--priority-deck-substring", type=str, default="")
    p_exp.add_argument("--col-path", type=Path, required=True)

    p_apply = sub.add_parser("apply-patch", help="Safe incremental write-back to a local collection")
    p_apply.add_argument("--patch-file", type=Path, default=None)
    p_apply.add_argument("--patch-b64-env", type=str, default="ANKI_PATCH_B64")
    p_apply.add_argument("--dry-run", action="store_true")
    p_apply.add_argument("--report", type=Path, default=None)
    p_apply.add_argument("--col-path", type=Path, required=True)

    args = parser.parse_args()
    if args.command == "export":
        bundle = export_studio_bundle(
            args.col_path,
            upcoming_limit=args.upcoming_limit,
            sample_limit=args.sample_limit,
            priority_deck_substring=args.priority_deck_substring,
        )
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(bundle, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print("Anki studio export summary:", json.dumps(bundle["counts"], ensure_ascii=False))
        return 0

    from anki.collection import Collection

    patch = (
        validate_patch(json.loads(args.patch_file.read_text(encoding="utf-8")))
        if args.patch_file is not None
        else decode_patch_payload(os.environ.get(args.patch_b64_env, ""))
    )
    col = Collection(str(args.col_path))
    try:
        report = apply_patch_to_collection(col, patch, dry_run=args.dry_run)
    finally:
        col.close()
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("Anki studio apply summary:", json.dumps(report["counts"], ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
