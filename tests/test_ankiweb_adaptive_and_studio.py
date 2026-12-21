"""Fictional stdlib-only tests for public anki_adaptive and anki_vocab_studio integrations."""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
import importlib.util
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import types
import unittest

BASE_DIR = Path(__file__).resolve().parents[1] / "integrations" / "ankiweb-sync"


def _load_module(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, BASE_DIR / filename)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


anki_adaptive = _load_module("public_anki_adaptive", "anki_adaptive.py")
anki_vocab_studio = _load_module("public_anki_vocab_studio", "anki_vocab_studio.py")


class _FakeNote:
    def __init__(self, nid: int, fields: list[str]):
        self.id = nid
        self.fields = list(fields)

    def keys(self) -> list[str]:
        return ["Word", "Exam_Meaning", "Private_Hook"]


class _FakeDb:
    def __init__(self, notes: dict[int, _FakeNote], cards: list[tuple[int, int, int]]):
        self._notes = notes
        self._cards = cards

    def all(self, sql: str):
        if "FROM notes" in sql:
            return [(nid, "\x1f".join(n.fields)) for nid, n in self._notes.items()]
        if "FROM cards" in sql:
            return list(self._cards)
        raise AssertionError(sql)


class _FakeDecks:
    def __init__(self):
        self._decks = {10: {"id": 10, "name": "ExamVocab::Core", "newLimit": 10}}

    def all_names_and_ids(self):
        return [types.SimpleNamespace(id=did, name=d["name"]) for did, d in self._decks.items()]

    def get(self, did: int):
        d = self._decks.get(did)
        return dict(d) if d is not None else None

    def save(self, deck: dict):
        self._decks[deck["id"]] = dict(deck)


class _FakeCol:
    def __init__(self):
        self.notes = {
            1: _FakeNote(1, ["alpha", "<div>first</div>", "user existing hook"]),
            2: _FakeNote(2, ["beta", "<div>second</div>", "awkward hook"]),
            3: _FakeNote(3, ["gamma", "<div>third</div>", ""]),
        }
        self.cards = [(101, 1, 0), (102, 2, 1), (103, 3, 0)]
        self.db = _FakeDb(self.notes, self.cards)
        self.decks = _FakeDecks()
        self.cleared_flags: list[tuple[int, list[int]]] = []

    def get_note(self, nid: int) -> _FakeNote:
        return self.notes[nid]

    def update_note(self, note: _FakeNote) -> None:
        self.notes[note.id] = note

    def set_user_flag_for_cards(self, flag: int, cids: list[int]) -> None:
        self.cleared_flags.append((flag, list(cids)))


class PublicAnkiClosedLoopTests(unittest.TestCase):
    def test_example_config_is_valid_and_generic(self):
        cfg = json.loads((BASE_DIR / "anki_adaptive.example.json").read_text(encoding="utf-8"))
        self.assertEqual(cfg["target_deck"], "ExamVocab::Core")
        self.assertEqual(cfg["controller_version"], "fsrs-renewal-mpc-v3.1")
        self.assertEqual(cfg["desired_retention"], 0.85)
        self.assertEqual(cfg["max_new_per_day"], 15)
        self.assertEqual(cfg["min_cruise_new_per_day"], 4)
        self.assertEqual(cfg["recovery_floor_new_per_day"], 6)
        self.assertEqual(cfg["max_daily_increase"], 3)

    def test_adaptive_controller_cruise_and_emergency_brake(self):
        cfg = dict(anki_adaptive.DEFAULT_CONFIG)
        smooth = {
            "latest_day": "2026-12-02",
            "active_days_count": 3,
            "desired_retention": 0.85,
            "win_n1": 60,
            "win_a1": 4,
            "win_h1": 2,
            "today_n1": 20,
            "today_a1": 1,
            "today_h1": 1,
            "p_new_early": 0.25,
            "avg_sec_per_review_card": 15.0,
            "avg_sec_per_new_card": 30.0,
            "tomorrow_due_reviews": 8,
            "due_review_only": 8,
            "overdue_unreviewed": 0,
            "learning_now": 0,
            "red_flagged": 0,
            "current_limit": 0,
        }
        dec_restart = anki_adaptive.compute_adaptive_decision(smooth, cfg)
        self.assertEqual(dec_restart["regime"], "recovery_floor")
        self.assertEqual(dec_restart["recommended_limit"], 6)

        dec_ramp = anki_adaptive.compute_adaptive_decision(dict(smooth, current_limit=6), cfg)
        self.assertEqual(dec_ramp["regime"], "slew_ramp")
        self.assertEqual(dec_ramp["recommended_limit"], 9)

        spike = dict(smooth, today_n1=25, today_a1=14, today_h1=4, overdue_unreviewed=16, current_limit=10)
        dec_spike = anki_adaptive.compute_adaptive_decision(spike, cfg)
        self.assertEqual(dec_spike["regime"], "emergency_brake")
        self.assertEqual(dec_spike["recommended_limit"], 0)
        self.assertTrue(dec_spike["overload_brake"])

    def test_studio_patch_preserves_unflagged_hooks_and_refuses_full_upload(self):
        col = _FakeCol()
        patch = {
            "hooks": [
                {"word": "alpha", "hook": "must not overwrite"},
                {"word": "beta", "hook": "fresh rewritten hook"},
                {"word": "gamma", "hook": "prefilled hook"},
            ],
            "deck_new_limits": [{"deck_name": "ExamVocab::Core", "new_per_day": 6}],
        }
        encoded = anki_vocab_studio.encode_patch_payload(patch, compress=True)
        decoded = anki_vocab_studio.decode_patch_payload(encoded)
        rep = anki_vocab_studio.apply_patch_to_collection(col, decoded)

        self.assertEqual(rep["counts"]["hooks_updated"], 2)
        self.assertEqual(rep["counts"]["hooks_skipped"], 1)
        self.assertEqual(rep["counts"]["red_flags_cleared"], 1)
        self.assertEqual(col.notes[1].fields[2], "user existing hook")
        self.assertEqual(col.notes[2].fields[2], "fresh rewritten hook")
        self.assertEqual(col.notes[3].fields[2], "prefilled hook")
        self.assertEqual(col.decks.get(10)["newLimit"], 6)

        # Ensure export reads fictional SQLite cleanly
        tz = timezone(timedelta(hours=8))
        with tempfile.TemporaryDirectory(prefix="pub-studio-") as tmp:
            db_path = Path(tmp) / "fictional.anki2"
            conn = sqlite3.connect(db_path)
            conn.executescript(
                """
                CREATE TABLE decks (id INTEGER PRIMARY KEY, name TEXT);
                CREATE TABLE notes (id INTEGER PRIMARY KEY, mod INTEGER, flds TEXT);
                CREATE TABLE cards (id INTEGER PRIMARY KEY, nid INTEGER, did INTEGER, queue INTEGER, due INTEGER, reps INTEGER, lapses INTEGER, flags INTEGER, mod INTEGER);
                CREATE TABLE revlog (id INTEGER PRIMARY KEY, cid INTEGER, ease INTEGER, time INTEGER, type INTEGER);
                """
            )
            conn.execute("INSERT INTO decks VALUES (10, 'ExamVocab\x1fCore')")
            conn.execute("INSERT INTO notes VALUES (1, 100, 'delta\x1f<div class=\"core-def\">change</div>\x1f')")
            conn.execute("INSERT INTO cards VALUES (11, 1, 10, 0, 1, 0, 0, 0, 100)")
            conn.commit()
            conn.close()
            bundle = anki_vocab_studio.export_studio_bundle(
                db_path, priority_deck_substring="Core", now=datetime(2026, 12, 2, 20, 0, tzinfo=tz)
            )
            self.assertEqual([x["word"] for x in bundle["upcoming_new"]], ["delta"])

        # Stub sync_pb2 to verify unconditional refusal of FULL_UPLOAD
        fake_anki = types.ModuleType("anki")
        fake_sync = types.ModuleType("anki.sync_pb2")
        fake_sync.SyncCollectionResponse = types.SimpleNamespace(
            NO_CHANGES=0, NORMAL_SYNC=1, FULL_SYNC=2, FULL_DOWNLOAD=3, FULL_UPLOAD=4
        )
        fake_anki.sync_pb2 = fake_sync
        old_anki, old_sync = sys.modules.get("anki"), sys.modules.get("anki.sync_pb2")
        sys.modules["anki"] = fake_anki
        sys.modules["anki.sync_pb2"] = fake_sync
        try:
            bad = types.SimpleNamespace(
                sync_collection=lambda auth, sync_media=False: types.SimpleNamespace(required=4, new_endpoint="")
            )
            with self.assertRaises(RuntimeError):
                anki_vocab_studio.sync_upload_incremental_only(bad, types.SimpleNamespace(hkey="x"))
        finally:
            if old_anki is None:
                sys.modules.pop("anki", None)
            else:
                sys.modules["anki"] = old_anki
            if old_sync is None:
                sys.modules.pop("anki.sync_pb2", None)
            else:
                sys.modules["anki.sync_pb2"] = old_sync


if __name__ == "__main__":
    unittest.main()
