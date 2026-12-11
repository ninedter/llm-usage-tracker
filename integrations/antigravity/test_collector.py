#!/usr/bin/env python3
"""stdlib tests for the Antigravity bridge: python3 integrations/antigravity/test_collector.py"""

import hashlib
import importlib.util
import json
import os
import shutil
import sqlite3
import stat
import subprocess
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("collector", HERE / "collector.py")
assert SPEC and SPEC.loader
collector = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(collector)

FIXTURE = HERE / "fixtures" / "analytics.v1.json"
SECRET_ID = "0449a9f0-4a60-4f7c-950c-a92423e0d17d"
PRIVATE_STRINGS = (SECRET_ID, "secret prompt", "Private title", "/Users/someone", "person@example.com")


def local(y, m, d, h=12):
    return datetime(y, m, d, h, 0, 0).timestamp()


def summary_db(path: Path, rows, wal: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path)
    if wal:
        connection.execute("PRAGMA journal_mode=wal")
    connection.execute(
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, "
        "step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT)"
    )
    for conversation_id, steps, modified in rows:
        connection.execute(
            "INSERT INTO conversation_summaries VALUES (?, 'Private title', 'secret prompt', ?, ?, 'file:///Users/someone')",
            (conversation_id, steps, modified),
        )
    connection.commit()
    connection.close()


def status(session="s1", model="gemini-3-pro", total_in=0, total_out=0, usage=None, cost=None, **extra):
    payload = {
        "session_id": session,
        "transcript_path": "/Users/someone/.gemini/antigravity-cli/t.jsonl",
        "cwd": "/Users/someone/project",
        "model": {"id": model, "display_name": model.title() if model else None},
        "context_window": {"total_input_tokens": total_in, "total_output_tokens": total_out,
                           "used_percentage": 12.5, "context_window_size": 1_000_000},
        "last_user_input": "secret prompt",
    }
    if usage is not None:
        payload["context_window"]["current_usage"] = usage
    if cost is not None:
        payload["cost"] = cost
    payload.update(extra)
    return payload


class TempDirs(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="ag-collector-"))
        self.published = self.tmp / "published"
        self.private = self.tmp / "private"
        self.root = self.tmp / "gemini"
        self.env = mock.patch.dict(os.environ, {
            "ANTIGRAVITY_USAGE_DIR": str(self.published),
            "ANTIGRAVITY_STATE_DIR": str(self.private),
            "ANTIGRAVITY_GEMINI_DIR": str(self.root),
        })
        self.env.start()

    def tearDown(self):
        self.env.stop()
        for directory, _, _ in os.walk(self.tmp):
            os.chmod(directory, 0o755)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def ledger(self):
        return collector.Ledger(self.private, self.published)

    def feed(self, ledger, payload, now):
        ledger.begin()
        outcome = ledger.record_statusline(collector.parse_statusline(payload), now)
        ledger.commit()
        return outcome


class StatusSnapshotTests(unittest.TestCase):
    def test_status_payload_keeps_only_usage_fields(self):
        result = collector.status_snapshot({
            "model": {"display_name": "Gemini", "private": "nope"},
            "context_window": {"total_input_tokens": 12, "total_output_tokens": 3, "used_percentage": 4.5},
            "quota": {"weekly": {"remaining_fraction": 0.75, "reset_time": "2026-12-01T00:00:00Z"}},
            "last_user_input": "secret",
        })
        self.assertEqual(result["model"], "Gemini")
        self.assertEqual(result["inputTokens"], 12)
        self.assertEqual(result["quotas"][0]["remainingPercent"], 75)
        self.assertNotIn("last_user_input", json.dumps(result))

    def test_parse_rejects_invalid_values(self):
        parsed = collector.parse_statusline({
            "session_id": "x" * 300,
            "model": {"id": "bad\nmodel", "display_name": "ok model"},
            "context_window": {"total_input_tokens": -1, "total_output_tokens": 1.5,
                               "current_usage": {"input_tokens": True, "output_tokens": "9"}},
            "cost": {"total_usd": float("nan")},
        })
        self.assertIsNone(parsed["sessionId"])
        self.assertEqual(parsed["model"], "ok model")
        self.assertIsNone(parsed["totals"])
        self.assertIsNone(parsed["lastCall"])
        self.assertIsNone(parsed["estimatedCostUsd"])

    def test_go_timestamps_parse_on_any_python(self):
        self.assertEqual(collector.parse_time("2026-03-03 11:01:52.757833+00:00")[1], "2026-03-03T11:01:52.757Z")
        self.assertEqual(collector.parse_time("2026-03-03T11:01:52.123456789Z")[1], "2026-03-03T11:01:52.123Z")
        self.assertEqual(collector.parse_time("not a time"), (0.0, None))


class SummaryReadTests(TempDirs):
    def test_read_summary_db_uses_newest_duplicate(self):
        db = self.tmp / "conversation_summaries.db"
        summary_db(db, [("id", 3, "2026-01-01T00:00:00Z")])
        rows, warnings = collector.read_summary_db(db)
        self.assertEqual(warnings, [])
        self.assertEqual(rows["id"][0], 3)

    def test_no_wal_reads_immutable_without_creating_sidecars(self):
        db = self.root / "antigravity" / "conversation_summaries.db"
        summary_db(db, [("a", 4, "2026-01-01T00:00:00Z")], wal=True)
        before = sorted(os.listdir(db.parent))
        state, rows, method = collector.read_summary_source(db)
        self.assertEqual((state, method, rows["a"][0]), ("ok", "immutable", 4))
        self.assertEqual(sorted(os.listdir(db.parent)), before)

    def test_live_wal_with_shm_uses_read_only_open(self):
        db = self.root / "antigravity" / "conversation_summaries.db"
        summary_db(db, [("a", 4, "2026-01-01T00:00:00Z")], wal=True)
        writer = sqlite3.connect(db)
        writer.execute("PRAGMA wal_autocheckpoint=0")
        writer.execute("INSERT INTO conversation_summaries VALUES ('b', 'Private title', '', 6, '2026-01-02T00:00:00Z', '')")
        writer.commit()
        try:
            self.assertGreater(os.path.getsize(f"{db}-wal"), 0)
            state, rows, method = collector.read_summary_source(db)
            self.assertEqual((state, method), ("ok", "ro"))
            self.assertEqual({key: value[0] for key, value in rows.items()}, {"a": 4, "b": 6})
        finally:
            writer.close()

    def test_nonempty_wal_in_read_only_folder_uses_private_snapshot(self):
        source = self.tmp / "live" / "conversation_summaries.db"
        summary_db(source, [("a", 4, "2026-01-01T00:00:00Z")], wal=True)
        writer = sqlite3.connect(source)
        writer.execute("PRAGMA wal_autocheckpoint=0")
        writer.execute("INSERT INTO conversation_summaries VALUES ('wal-only', '', '', 9, '2026-01-03T00:00:00Z', '')")
        writer.commit()
        folder = self.root / "antigravity"
        folder.mkdir(parents=True)
        shutil.copyfile(source, folder / "conversation_summaries.db")
        shutil.copyfile(f"{source}-wal", folder / "conversation_summaries.db-wal")
        writer.close()
        os.chmod(folder, 0o555)
        try:
            # Plain mode=ro cannot open this; immutable=1 would miss the WAL row.
            with self.assertRaises(sqlite3.OperationalError):
                sqlite3.connect((folder / "conversation_summaries.db").as_uri() + "?mode=ro", uri=True).execute(
                    "SELECT count(*) FROM conversation_summaries").fetchone()
            state, rows, method = collector.read_summary_source(folder / "conversation_summaries.db", self.private / "scratch")
        finally:
            os.chmod(folder, 0o755)
        self.assertEqual((state, method), ("ok", "snapshot"))
        self.assertEqual(rows["wal-only"][0], 9)
        self.assertEqual(sorted(os.listdir(folder)), ["conversation_summaries.db", "conversation_summaries.db-wal"])
        self.assertEqual(os.listdir(self.private / "scratch"), [])

    def test_empty_ide_database_does_not_mask_desktop_counts(self):
        summary_db(self.root / "antigravity" / "conversation_summaries.db",
                   [("a", 10, "2026-03-03 11:01:52.757833+00:00"), ("b", 5, "2026-03-02 14:49:26.950752+00:00")])
        ide = self.root / "antigravity-ide" / "conversation_summaries.db"
        ide.parent.mkdir(parents=True)
        empty = sqlite3.connect(ide)
        empty.execute("PRAGMA journal_mode=wal")  # 4 KiB WAL-mode header, no schema: a fresh IDE install
        empty.close()
        self.assertEqual(ide.stat().st_size, 4096)
        (self.root / "antigravity-cli").mkdir()
        (self.root / "antigravity-cli" / "conversation_summaries.db").write_bytes(b"")
        result, conversations = collector.collect_history(self.root)
        self.assertEqual((result["conversations"], result["steps"], result["warnings"]), (2, 15, []))
        self.assertEqual(result["lastActivity"], "2026-03-03T11:01:52.757Z")
        self.assertEqual([(s["surface"], s["state"]) for s in result["surfaces"]],
                         [("app", "ok"), ("ide", "empty"), ("cli", "empty")])
        self.assertEqual(set(conversations), {"a", "b"})

    def test_corrupt_source_is_isolated_with_a_code(self):
        summary_db(self.root / "antigravity" / "conversation_summaries.db", [("a", 10, "2026-03-03T00:00:00Z")])
        bad = self.root / "antigravity-ide" / "conversation_summaries.db"
        bad.parent.mkdir(parents=True)
        bad.write_bytes(b"not a database at all" * 300)
        result, _ = collector.collect_history(self.root)
        self.assertEqual((result["conversations"], result["warnings"]), (1, ["source_unreadable:ide"]))


class CliLedgerTests(TempDirs):
    def test_counter_reset_and_replay_fixture(self):
        model = "gemini-3-pro"
        day = local(2026, 11, 28)
        expected = ["first", "delta", "duplicate", "replay", "delta", "replay", "reset", "delta"]
        sequence = [(0, 0), (100, 10), (100, 10), (0, 0), (250, 30), (100, 10), (40, 4), (60, 6)]
        with self.ledger() as ledger:
            outcomes = [self.feed(ledger, status("s1", model, i, o), day + n) for n, (i, o) in enumerate(sequence)]
            cli = ledger.analytics(day + 100)["cli"]
        self.assertEqual(outcomes, expected)
        self.assertEqual(cli["totals"], {"inputTokens": 100 + 150 + 40 + 20, "outputTokens": 10 + 20 + 4 + 2})
        self.assertEqual(cli["byModel"], [{"model": model, "inputTokens": 310, "outputTokens": 36, "sessions": 1}])
        self.assertEqual(cli["unattributed"], {"inputTokens": 0, "outputTokens": 0})
        self.assertEqual(cli["quality"], {"statuslinesProcessed": 8, "duplicatesIgnored": 1, "replaysIgnored": 2,
                                          "resetsDetected": 1, "untrackedPayloads": 0})

    def test_reprocessing_identical_statuslines_is_idempotent(self):
        with self.ledger() as ledger:
            for _ in range(5):
                self.feed(ledger, status("s1", "m", 500, 50), local(2026, 11, 28))
            self.assertEqual(ledger.analytics(local(2026, 11, 28))["cli"]["totals"], {"inputTokens": 500, "outputTokens": 50})

    def test_multi_model_counters_are_never_falsely_attributed(self):
        day1, day2 = local(2026, 11, 27), local(2026, 11, 28)
        with self.ledger() as ledger:
            self.feed(ledger, status("s2", "m1", 0, 0), day1)
            self.feed(ledger, status("s2", "m1", 100, 10), day1 + 1)   # m1 +100/10
            self.feed(ledger, status("s2", "m2", 150, 20), day1 + 2)   # switched inside interval -> unattributed
            self.feed(ledger, status("s2", "m2", 200, 25), day2)       # m2 +50/5
            self.feed(ledger, status("s2", "m3", 200, 25), day2 + 1)   # switch with no spend
            self.feed(ledger, status("s2", "m3", 300, 30), day2 + 2)   # m3 +100/5
            self.feed(ledger, status("s3", "m1", 500, 50), day2 + 3)   # first sight mid-session -> unattributed
            cli = ledger.analytics(day2 + 10)["cli"]
        self.assertEqual({row["model"]: (row["inputTokens"], row["outputTokens"], row["sessions"]) for row in cli["byModel"]},
                         {"m1": (100, 10, 1), "m2": (50, 5, 1), "m3": (100, 5, 1)})
        self.assertEqual(cli["unattributed"], {"inputTokens": 50 + 500, "outputTokens": 10 + 50})
        self.assertEqual(cli["totals"], {"inputTokens": 800, "outputTokens": 80})
        self.assertEqual(cli["sessions"], 2)
        days = {bucket["date"]: bucket for bucket in cli["daily"]}
        self.assertEqual(days["2026-11-27"]["inputTokens"], 150)
        self.assertEqual(days["2026-11-27"]["unattributed"], {"inputTokens": 50, "outputTokens": 10})
        self.assertEqual(days["2026-11-28"]["models"], [{"model": "m3", "inputTokens": 100, "outputTokens": 5},
                                                        {"model": "m2", "inputTokens": 50, "outputTokens": 5}])
        self.assertEqual(days["2026-11-28"]["unattributed"], {"inputTokens": 500, "outputTokens": 50})

    def test_last_call_context_and_cost_come_only_from_reported_fields(self):
        usage = {"input_tokens": 1200, "output_tokens": 80, "cache_read_input_tokens": 9000, "cache_creation_input_tokens": 300}
        now = local(2026, 11, 28)
        with self.ledger() as ledger:
            self.feed(ledger, status("s1", "m", 0, 0, usage=usage, cost={"total_usd": 0.42, "subagent_usd": 0.1}), now)
            cli = ledger.analytics(now)["cli"]
            self.assertEqual(cli["lastCall"], {"model": "M", "inputTokens": 1200, "outputTokens": 80, "cacheReadTokens": 9000,
                                               "cacheWriteTokens": 300, "observedAt": collector.now_iso(now)})
            self.assertEqual(cli["context"], {"usedPercent": 12.5, "windowSize": 1_000_000, "observedAt": collector.now_iso(now)})
            self.assertEqual(cli["estimatedCostUsd"], 0.42)
            # Same session momentarily omitting cost keeps its own estimate.
            self.feed(ledger, status("s1", "m", 10, 1), now + 0.5)
            self.assertEqual(ledger.analytics(now + 0.5)["cli"]["estimatedCostUsd"], 0.42)
            # A newer session that reports no cost: do not carry the old estimate over.
            self.feed(ledger, status("s9", "m", 0, 0), now + 1)
            cli = ledger.analytics(now + 1)["cli"]
            self.assertIsNone(cli["estimatedCostUsd"])
            self.assertEqual(cli["lastCall"]["cacheReadTokens"], 9000)
        for forbidden in ("throughput", "ttft", "latency", "billing"):
            self.assertNotIn(forbidden, json.dumps(cli).lower())

    def test_payload_without_session_id_is_counted_but_not_accounted(self):
        payload = status("s1", "m", 10, 1)
        del payload["session_id"]
        with self.ledger() as ledger:
            self.assertEqual(self.feed(ledger, payload, local(2026, 11, 28)), "untracked")
            cli = ledger.analytics(local(2026, 11, 28))["cli"]
        self.assertEqual((cli["totals"]["inputTokens"], cli["sessions"], cli["quality"]["untrackedPayloads"]), (0, 0, 1))

    def test_context_observation_published(self):
        usage = {"input_tokens": 25, "output_tokens": 8, "cache_read_input_tokens": 116, "cache_creation_input_tokens": 0}
        newer = {"input_tokens": 30, "output_tokens": 9, "cache_read_input_tokens": 200}
        t = 1_800_000_000.0
        t_ms = int(t * 1000)
        conversation = "synthetic-context-conversation"
        self.assertEqual(collector.record_statusline_payload(status(conversation, "m", 0, 0, usage=usage), t), "first")
        salt = collector.invocation_salt()
        s16 = collector.invocation_hook().session_id(salt, conversation)
        folder = self.published / "calls" / "context" / s16
        first = folder / f"{t_ms}.jsonl"
        raw = first.read_bytes()
        self.assertEqual(json.loads(raw), {
            "v": 1, "t": "context", "s": s16, "at": t_ms, "prev": None, "model": "m",
            "inputTokens": 25, "outputTokens": 8, "cacheReadTokens": 116, "windowSize": 1_000_000,
        })
        self.assertTrue(raw.endswith(b"\n") and raw.count(b"\n") == 1)
        self.assertEqual(stat.S_IMODE(first.stat().st_mode), 0o644)
        for forbidden in (conversation, "secret prompt", "/Users/someone"):
            self.assertNotIn(forbidden, raw.decode())

        # An identical observation (here a duplicate statusline) publishes nothing new.
        self.assertEqual(collector.record_statusline_payload(status(conversation, "m", 0, 0, usage=usage), t + 1), "duplicate")
        self.assertEqual(sorted(path.name for path in folder.iterdir()), [first.name])
        # A changed tuple carries the previous distinct observation time.
        self.assertEqual(collector.record_statusline_payload(status(conversation, "m", 100, 10, usage=newer), t + 2), "delta")
        second = folder / f"{t_ms + 2000}.jsonl"
        self.assertEqual(json.loads(second.read_bytes())["prev"], t_ms)
        # A recognised stale replay publishes nothing, even with a different tuple.
        self.assertEqual(collector.record_statusline_payload(status(conversation, "m", 0, 0, usage=usage), t + 3), "replay")
        # Incomplete tuples, a missing or zero window, and a missing model publish nothing.
        partial = {"input_tokens": 1, "output_tokens": 2}
        self.assertEqual(collector.record_statusline_payload(status(conversation, "m", 200, 20, usage=partial), t + 4), "delta")
        no_window = status(conversation, "m", 300, 30, usage={**newer, "output_tokens": 99})
        no_window["context_window"]["context_window_size"] = 0
        collector.record_statusline_payload(no_window, t + 5)
        no_model = status(conversation, None, 400, 40, usage={**newer, "output_tokens": 98})
        no_model["model"] = None
        collector.record_statusline_payload(no_model, t + 6)
        self.assertEqual(sorted(path.name for path in folder.iterdir()), [first.name, second.name])
        # Another session starts its own chain.
        collector.record_statusline_payload(status("other-conversation", "m", 0, 0, usage=usage), t + 7)
        other = collector.invocation_hook().session_id(salt, "other-conversation")
        other_file, = (self.published / "calls" / "context" / other).iterdir()
        self.assertIsNone(json.loads(other_file.read_bytes())["prev"])

        index = (self.published / "calls" / "context.index").read_text()
        header, *notices = index.splitlines()
        self.assertRegex(header, r"^gen [0-9a-f]{64}$")
        expected = []
        for path in (first, second, other_file):
            rel = path.relative_to(self.published).as_posix()
            expected.append(f"{rel} {hashlib.sha256(path.read_bytes()).hexdigest()}")
        self.assertEqual(notices, expected)
        self.assertEqual(stat.S_IMODE((self.published / "calls" / "context.index").stat().st_mode), 0o644)
        for line in notices:
            self.assertRegex(line, r"^calls/context/[0-9a-f]{16}/[0-9]+\.jsonl [0-9a-f]{64}$")


class HistoryLedgerTests(TempDirs):
    def test_baseline_then_observed_step_deltas(self):
        app = self.root / "antigravity" / "conversation_summaries.db"
        summary_db(app, [("c1", 10, "2026-11-20T10:00:00Z"), ("c2", 5, "2026-11-21T10:00:00Z")])
        scan1 = local(2026, 11, 25)
        collector.write_history(scan1)
        collector.write_history(scan1 + 30)  # unchanged rescan: idempotent
        connection = sqlite3.connect(app)
        connection.execute("UPDATE conversation_summaries SET step_count = 15, last_modified_time = ? WHERE conversation_id = 'c1'",
                           (datetime.fromtimestamp(local(2026, 11, 26)).astimezone().isoformat(),))
        connection.execute("UPDATE conversation_summaries SET step_count = 3 WHERE conversation_id = 'c2'")
        connection.execute("INSERT INTO conversation_summaries VALUES ('c3', '', '', 7, ?, '')",
                           (datetime.fromtimestamp(local(2026, 11, 26, 13)).astimezone().isoformat(),))
        connection.commit()
        connection.close()
        # A source that becomes readable later with old work stays baseline.
        summary_db(self.root / "antigravity-ide" / "conversation_summaries.db", [("c4", 8, "2026-11-01T10:00:00Z")])
        collector.write_history(local(2026, 11, 26, 14))
        analytics = json.loads((self.published / "analytics.json").read_text())
        history = analytics["history"]
        days = {bucket["date"]: bucket for bucket in history["daily"]}
        self.assertEqual(days["2026-11-26"], {"date": "2026-11-26", "observedSteps": 5 + 7, "baselineSteps": 0, "activeConversations": 2})
        self.assertEqual(days["2026-11-01"]["baselineSteps"], 8)
        self.assertEqual(sum(b["baselineSteps"] for b in history["daily"]), 10 + 5 + 8)
        self.assertEqual(sum(b["observedSteps"] for b in history["daily"]), 12)
        self.assertEqual((history["conversations"], history["steps"]), (4, 15 + 3 + 7 + 8))
        self.assertEqual(history["trackingSince"], collector.now_iso(scan1))
        self.assertIsNone(analytics["cli"])

    def test_daily_window_is_anchored_to_latest_recorded_day_not_today(self):
        # Real host shape: all work is months old, the scan happens today.
        summary_db(self.root / "antigravity" / "conversation_summaries.db", [
            ("old", 4, "2025-10-01T10:00:00Z"),       # > 90 days before the latest day: bounded out
            ("dec", 100, "2025-12-04T09:21:40Z"),  # first day inside the window
            ("mar", 812, "2026-03-03 11:01:52.757833+00:00"),
        ])
        collector.write_history(local(2026, 11, 29))
        history = json.loads((self.published / "analytics.json").read_text())["history"]
        dates = [bucket["date"] for bucket in history["daily"]]
        self.assertEqual(dates, ["2025-12-04", "2026-03-03"])
        self.assertEqual(sum(bucket["baselineSteps"] for bucket in history["daily"]), 912)
        self.assertEqual(history["steps"], 916)  # totals still include everything

    def test_token_window_is_anchored_per_table(self):
        with collector.Ledger(self.private, self.published) as ledger:
            ledger.begin()
            ledger.record_statusline(collector.parse_statusline(status("s", "m", 0, 0)), local(2026, 1, 1))
            ledger.record_statusline(collector.parse_statusline(status("s", "m", 5, 1)), local(2026, 1, 1) + 1)
            ledger.record_statusline(collector.parse_statusline(status("s", "m", 9, 2)), local(2026, 6, 1))
            ledger.commit()
            cli = ledger.analytics(local(2026, 11, 29))["cli"]
        self.assertEqual([bucket["date"] for bucket in cli["daily"]], ["2026-06-01"])
        self.assertEqual(cli["totals"], {"inputTokens": 9, "outputTokens": 2})

    def test_no_summary_database_means_missing_not_zero(self):
        self.root.mkdir()
        collector.write_history(local(2026, 11, 29))
        self.assertFalse((self.published / "history.json").exists())
        self.assertIsNone(json.loads((self.published / "analytics.json").read_text())["history"])

    def test_unreadable_only_source_keeps_previous_history(self):
        db = self.root / "antigravity" / "conversation_summaries.db"
        summary_db(db, [("a", 3, "2026-11-20T10:00:00Z")])
        collector.write_history(local(2026, 11, 25))
        db.write_bytes(b"garbage" * 1000)
        collector.write_history(local(2026, 11, 26))
        self.assertEqual(json.loads((self.published / "history.json").read_text())["conversations"], 1)
        analytics = json.loads((self.published / "analytics.json").read_text())
        self.assertEqual(analytics["history"]["conversations"], 1)
        self.assertEqual(analytics["warnings"], ["source_unreadable:app"])


class SessionSnapshotPublishingTests(TempDirs):
    def session(self):
        return json.loads((self.published / "session.json").read_text())

    def test_replays_and_empty_startup_payloads_never_replace_current_session(self):
        quota = {"weekly": {"remaining_fraction": 0.5, "reset_time": "2026-12-01T00:00:00Z"}}
        t = local(2026, 11, 29)
        collector.record_statusline_payload(status("s1", "old-model", 0, 0), t)
        collector.record_statusline_payload(status("s1", "old-model", 100, 10, quota=quota), t + 1)
        collector.record_statusline_payload(status("s1", "new-model", 200, 20, quota=quota), t + 2)
        self.assertEqual((self.session()["model"], self.session()["inputTokens"]), ("New-Model", 200))
        # A late process carrying an older, already-seen statusLine.
        self.assertEqual(collector.record_statusline_payload(status("s1", "old-model", 100, 10), t + 3), "replay")
        self.assertEqual((self.session()["model"], self.session()["inputTokens"]), ("New-Model", 200))
        # Startup payload with nothing usable in it.
        self.assertEqual(collector.record_statusline_payload({"session_id": "s2"}, t + 4), "untracked")
        self.assertEqual(self.session()["quotas"][0]["remainingPercent"], 50)
        self.assertEqual(self.session()["observedAt"], collector.now_iso(t + 2))
        analytics = json.loads((self.published / "analytics.json").read_text())
        self.assertEqual(analytics["cli"]["totals"], {"inputTokens": 200, "outputTokens": 20})

    def test_unreported_quota_is_omitted_never_republished_with_a_fresh_age(self):
        quota = {"weekly": {"remaining_fraction": 0.25, "reset_time": "2026-12-01T00:00:00Z"}}
        t = local(2026, 11, 29)
        collector.record_statusline_payload(status("s1", "m", 10, 1, quota=quota), t)
        self.assertEqual(self.session()["quotas"][0]["remainingPercent"], 25)
        # A usable payload that does not report quota: old buckets must not
        # reappear under the newer observedAt.
        collector.record_statusline_payload(status("s2", "m", 0, 0), t + 600)
        self.assertEqual(self.session()["quotas"], [])
        self.assertEqual(self.session()["observedAt"], collector.now_iso(t + 600))
        self.assertEqual(self.session()["inputTokens"], 0)
        self.assertIsInstance(self.session()["inputTokens"], int)
        # Quota reported again: shown with its own, true observation time.
        collector.record_statusline_payload(status("s2", "m", 5, 1, quota=quota), t + 900)
        self.assertEqual((self.session()["quotas"][0]["remainingPercent"], self.session()["observedAt"]),
                         (25, collector.now_iso(t + 900)))


class PublishingTests(TempDirs):
    def run_everything(self):
        summary_db(self.root / "antigravity" / "conversation_summaries.db", [(SECRET_ID, 10, "2026-11-20T10:00:00Z")])
        collector.write_history(local(2026, 11, 25))
        usage = {"input_tokens": 1, "output_tokens": 2, "cache_read_input_tokens": 3, "cache_creation_input_tokens": 4}
        collector.record_statusline_payload(status(SECRET_ID, "gemini-3-pro", 0, 0, email="person@example.com"), local(2026, 11, 25))
        collector.record_statusline_payload(status(SECRET_ID, "gemini-3-pro", 90, 9, usage=usage, cost={"total_usd": 1.5}), local(2026, 11, 25) + 5)

    def test_privacy_no_identifiers_or_content_in_published_files(self):
        self.run_everything()
        for name in ("history.json", "session.json", "analytics.json"):
            text = (self.published / name).read_text()
            for forbidden in PRIVATE_STRINGS + ("session_id", "transcript", "cwd"):
                self.assertNotIn(forbidden, text, f"{forbidden!r} leaked into {name}")
            self.assertLess(len(text), 64 * 1024)
        self.assertEqual(sorted(os.listdir(self.published)), ["analytics.json", "calls", "history.json", "session.json"])
        published_calls = sorted(path.relative_to(self.published).as_posix()
                                 for path in (self.published / "calls").rglob("*") if path.is_file())
        self.assertEqual(len(published_calls), 2)
        self.assertEqual(published_calls[0], "calls/context.index")
        self.assertRegex(published_calls[1], r"^calls/context/[0-9a-f]{16}/[0-9]+\.jsonl$")
        for name in published_calls:
            text = (self.published / name).read_text()
            for forbidden in PRIVATE_STRINGS + ("session_id", "transcript", "cwd"):
                self.assertNotIn(forbidden, text, f"{forbidden!r} leaked into {name}")
        ledger_bytes = (self.private / "ledger.db").read_bytes()
        self.assertNotIn(SECRET_ID.encode(), ledger_bytes, "raw ids must be HMAC'd even in the private ledger")

    def test_permissions_and_separation(self):
        self.run_everything()
        mode = lambda path: stat.S_IMODE(path.stat().st_mode)
        self.assertEqual(mode(self.published), 0o755)
        for name in ("history.json", "session.json", "analytics.json"):
            self.assertEqual(mode(self.published / name), 0o644)
        self.assertEqual(mode(self.private), 0o700)
        self.assertEqual(mode(self.private / "ledger.db"), 0o600)
        with mock.patch.dict(os.environ, {"ANTIGRAVITY_STATE_DIR": str(self.published / "state")}):
            with self.assertRaises(collector.ConfigError):
                collector.write_history()

    def test_preexisting_directory_mode_is_left_alone(self):
        self.published.mkdir(mode=0o750)
        os.chmod(self.published, 0o750)
        self.run_everything()
        self.assertEqual(stat.S_IMODE(self.published.stat().st_mode), 0o750)
        self.assertEqual(stat.S_IMODE((self.published / "analytics.json").stat().st_mode), 0o644)

    def test_contract_fixture_matches_collector_output_shape(self):
        self.run_everything()
        actual = json.loads((self.published / "analytics.json").read_text())
        fixture = json.loads(FIXTURE.read_text())

        def shape(value):
            if isinstance(value, dict):
                return {key: shape(item) for key, item in value.items()}
            if isinstance(value, list):
                return [shape(value[0])] if value else []
            return "null" if value is None else type(value).__name__.replace("int", "number").replace("float", "number")

        def merge(a, b):  # nullable leaves may legitimately differ between runs
            if isinstance(a, dict) and isinstance(b, dict):
                self.assertEqual(set(a), set(b))
                for key in a:
                    merge(a[key], b[key])
            elif isinstance(a, list) and isinstance(b, list):
                if a and b:
                    merge(a[0], b[0])
            elif "null" not in (a, b):
                self.assertEqual(a, b)
        merge(shape(actual), shape(fixture))


QUOTA_FIXTURE = HERE / "fixtures" / "quota.v1.json"
# Shapes reported by root from the installed official CLI (values kept, identity removed).
AGY_QUOTA_JSON = {
    "status": "SUCCESS", "num_turns": 0,
    "command": {"name": "usage", "data": {"groups": [
        {"name": "Gemini Models", "buckets": [
            {"id": "gemini-weekly", "name": "Weekly Limit Remaining", "window": "weekly",
             "remaining_fraction": 0.9742735624313354, "reset_time": "2026-12-06T12:01:33Z"},
            {"id": "gemini-5h", "name": "Five Hour Limit Remaining", "window": "5h",
             "remaining_fraction": 0, "reset_time": "2026-11-29T17:01:33Z", "account_email": "person@example.com"},
        ]},
        {"name": "Claude and GPT models", "buckets": [
            {"id": "3p-weekly", "name": "Weekly Limit Remaining", "window": "weekly",
             "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z", "reset_in_seconds": 0},
            {"id": "3p-5h", "name": "Five Hour Limit Remaining", "window": "5h",
             "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z", "reset_in_seconds": 0},
        ]},
    ]}},
}
AGY_QUOTA_TSV = (
    "Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-06T12:01:33Z\n"
    "Gemini Models\tFive Hour Limit Remaining\t94%\t2026-11-29T17:01:33Z\n"
    "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z\n"
    "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n"
)
STATUSLINE_QUOTA = {"session_id": SECRET_ID, "email": "person@example.com", "quota": {
    "gemini-5h": {"remaining_fraction": 0.94, "remaining_amount": 0, "reset_time": "2026-11-29T17:01:33Z", "reset_in_seconds": 3600},
    "gemini-weekly": {"remaining_fraction": 0.0, "reset_time": "2026-12-06T12:01:33Z"},
    "3p-5h": {"remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z", "reset_in_seconds": 0},
    "3p-weekly": {"remaining_fraction": 1, "reset_time": 0, "reset_in_seconds": 0, "token": "secret"},
}}


class QuotaSnapshotTests(TempDirs):
    def quota(self):
        return json.loads((self.published / "quota.json").read_text())

    def test_native_json_uses_exact_fractions_bucket_ids_and_normalizes_sentinel(self):
        outcome = collector.record_quota_text(json.dumps(AGY_QUOTA_JSON), local(2026, 11, 29))
        self.assertEqual(outcome, ("written", 4))
        quota = self.quota()
        self.assertEqual(quota["source"], "cli-quota-command")
        self.assertEqual(quota["observedAt"], collector.now_iso(local(2026, 11, 29)))
        pools = {row["name"]: row for row in quota["quotas"]}
        self.assertEqual(list(pools), ["gemini-weekly", "gemini-5h", "3p-weekly", "3p-5h"])
        self.assertEqual(pools["gemini-weekly"], {"name": "gemini-weekly", "remainingPercent": 97.4274, "remainingAmount": None,
                                                  "resetTime": "2026-12-06T12:01:33.000Z", "disabled": False})
        self.assertEqual(pools["gemini-5h"]["remainingPercent"], 0)       # a real zero stays zero
        self.assertEqual(pools["3p-weekly"]["remainingPercent"], 100)     # the true balance is kept
        self.assertIsNone(pools["3p-weekly"]["resetTime"])                # the epoch sentinel is not a reset
        self.assertIsNone(pools["3p-5h"]["resetTime"])
        self.assertEqual(set(quota), {"observedAt", "source", "quotas"})
        self.assertNotIn("person@example.com", (self.published / "quota.json").read_text())
        self.assertEqual(stat.S_IMODE((self.published / "quota.json").stat().st_mode), 0o644)
        self.assertFalse((self.published / "session.json").exists())
        self.assertFalse((self.published / "analytics.json").exists())

    def test_failed_native_status_and_garbage_publish_nothing(self):
        for text in (json.dumps(dict(AGY_QUOTA_JSON, status="ERROR")), "{not json", "random text\n", "[]", ""):
            self.assertEqual(collector.record_quota_text(text, local(2026, 11, 29)), ("none", 0), text)
        self.assertFalse((self.published / "quota.json").exists())

    def test_tsv_rows_map_to_stable_names(self):
        collector.record_quota_text(AGY_QUOTA_TSV, local(2026, 11, 29))
        rows = {row["name"]: (row["remainingPercent"], row["resetTime"]) for row in self.quota()["quotas"]}
        self.assertEqual(rows, {"gemini-weekly": (98, "2026-12-06T12:01:33.000Z"), "gemini-5h": (94, "2026-11-29T17:01:33.000Z"),
                                "3p-weekly": (100, None), "3p-5h": (100, None)})
        self.assertEqual(self.quota()["source"], "cli-quota-command")
        unknown = collector.parse_quota_command("Imagen Models\tDaily Limit Remaining\t12.5%\tnot-a-time\nbad\trow\n")
        self.assertEqual(unknown, [{"name": "imagen-models-daily", "remainingPercent": 12.5, "remainingAmount": None,
                                    "resetTime": None, "disabled": False}])

    def test_statusline_format_quota_only_feed(self):
        self.assertEqual(collector.record_quota_text(json.dumps(STATUSLINE_QUOTA), local(2026, 11, 29)), ("written", 4))
        quota = self.quota()
        self.assertEqual(quota["source"], "cli-statusline")
        pools = {row["name"]: row for row in quota["quotas"]}
        self.assertEqual((pools["gemini-5h"]["remainingPercent"], pools["gemini-5h"]["remainingAmount"]), (94, 0))
        self.assertEqual(pools["gemini-weekly"]["remainingPercent"], 0)
        self.assertIsNone(pools["3p-5h"]["resetTime"])
        self.assertIsNone(pools["3p-weekly"]["resetTime"])  # numeric 0 sentinel too
        text = (self.published / "quota.json").read_text()
        for forbidden in (SECRET_ID, "person@example.com", "secret", "reset_in_seconds", "session"):
            self.assertNotIn(forbidden, text)
        self.assertFalse((self.private / "ledger.db").exists(), "quota-only feed must not touch the ledger")

    def test_no_quota_never_rewrites_or_redates_existing_snapshot(self):
        collector.record_quota_text(json.dumps(AGY_QUOTA_JSON), local(2026, 11, 29))
        before = (self.published / "quota.json").read_bytes()
        self.assertEqual(collector.record_quota_text(json.dumps({"session_id": "x", "quota": {}}), local(2026, 11, 29, 13)), ("none", 0))
        collector.record_statusline_payload(status("s1", "m", 10, 1), local(2026, 11, 29, 13))  # statusline without quota
        collector.write_history(local(2026, 11, 29, 14))                                       # history/watch run
        self.assertEqual((self.published / "quota.json").read_bytes(), before)

    def test_older_observation_never_replaces_newer(self):
        collector.record_quota_text(AGY_QUOTA_TSV, local(2026, 11, 29, 13))
        self.assertEqual(collector.record_quota_text(json.dumps(AGY_QUOTA_JSON), local(2026, 11, 29, 12))[0], "stale")
        self.assertEqual(self.quota()["observedAt"], collector.now_iso(local(2026, 11, 29, 13)))

    def test_statusline_route_publishes_quota_but_not_on_replay(self):
        t = local(2026, 11, 29)
        collector.record_statusline_payload(status("s1", "m", 0, 0), t)
        collector.record_statusline_payload(status("s1", "m", 10, 1, quota=STATUSLINE_QUOTA["quota"]), t + 1)
        self.assertEqual(self.quota()["source"], "cli-statusline")
        self.assertEqual(len(json.loads((self.published / "session.json").read_text())["quotas"]), 4)
        self.assertTrue((self.published / "analytics.json").exists())
        before = (self.published / "quota.json").read_bytes()
        self.assertEqual(collector.record_statusline_payload(status("s1", "m", 0, 0, quota=STATUSLINE_QUOTA["quota"]), t + 2), "replay")
        self.assertEqual((self.published / "quota.json").read_bytes(), before)

    def test_contract_fixture_matches_output(self):
        collector.record_quota_text(json.dumps(AGY_QUOTA_JSON), local(2026, 11, 29))
        fixture = json.loads(QUOTA_FIXTURE.read_text())
        self.assertEqual(set(fixture), set(self.quota()))
        self.assertEqual(fixture["source"], "cli-quota-command")
        self.assertEqual(fixture["quotas"], self.quota()["quotas"])


class RunAgyTests(TempDirs):
    def fake_agy(self, body: str) -> Path:
        path = self.tmp / "bin" / "agy"
        path.parent.mkdir(exist_ok=True)
        path.write_text("#!/bin/sh\n" + body)
        path.chmod(0o755)
        return path

    def cli(self, *args, agy: Path):
        import subprocess
        return subprocess.run(
            ["/usr/bin/env", "python3", "-I", str(HERE / "collector.py"), "quota", "--run-agy", "--agy", str(agy), *args],
            capture_output=True, text=True, timeout=30, env=dict(os.environ),
        )

    def test_runs_native_json_command_without_shell_and_never_prints_raw_output(self):
        payload = json.dumps(AGY_QUOTA_JSON).replace("'", "")
        agy = self.fake_agy(
            '[ "$1 $2 $3 $4" = "--output-format json -p /quota" ] || { echo "bad args: $*" >&2; exit 9; }\n'
            'echo "token=SECRET-STDERR" >&2\n'
            f"printf '%s' '{payload}'\n"
        )
        result = self.cli(agy=agy)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "Antigravity quota: 4 pools published")
        self.assertNotIn("SECRET-STDERR", result.stdout + result.stderr)
        self.assertNotIn("person@example.com", result.stdout + result.stderr + (self.published / "quota.json").read_text())
        self.assertEqual(json.loads((self.published / "quota.json").read_text())["source"], "cli-quota-command")

    def test_exit_codes_for_no_quota_errors_and_timeout(self):
        import time as clock
        cases = [
            ("exit 2\n", 3, "no account quota"),
            ("echo private-stdout-detail; exit 7\n", 2, "exited with code 7"),
            ("printf '{\"status\":\"SUCCESS\",\"command\":{\"data\":{\"groups\":[]}}}'\n", 3, "no quota pools"),
        ]
        for body, code, message in cases:
            result = self.cli(agy=self.fake_agy(body))
            self.assertEqual(result.returncode, code, body)
            self.assertIn(message, result.stderr)
            self.assertNotIn("private-stdout-detail", result.stdout + result.stderr)
        started = clock.monotonic()
        result = self.cli("--timeout", "1", agy=self.fake_agy("sleep 30\n"))
        self.assertEqual(result.returncode, 2)
        self.assertIn("timed out after 1s", result.stderr)
        self.assertLess(clock.monotonic() - started, 10)
        self.assertEqual(self.cli(agy=self.tmp / "missing-agy").returncode, 2)
        self.assertFalse((self.published / "quota.json").exists())


class HookIdentity(TempDirs):
    def test_history_before_hook(self):
        conversation = "fixture-conversation"
        logs = self.root / "antigravity-cli/brain" / conversation / ".system_generated/logs"
        logs.mkdir(parents=True)
        (logs / "transcript.jsonl").write_text('{"step_index":1,"type":"PLANNER_RESPONSE"}\n')
        original_salt = collector.invocation_salt()
        state_path = self.private / "state.json"
        state = json.loads(state_path.read_bytes())
        state["other"] = "preserve existing bytes"
        state_path.write_text(json.dumps(state, indent=2))
        before = state_path.read_bytes()
        restarted = importlib.util.module_from_spec(SPEC)
        SPEC.loader.exec_module(restarted)
        self.assertEqual(restarted.invocation_salt(), original_salt)
        self.assertEqual(state_path.read_bytes(), before)
        self.assertFalse(self.published.exists())

        hook = restarted.invocation_hook()
        hook.handle("pre", json.dumps({"conversationId": conversation, "invocationNum": 1}).encode())
        active, = json.loads((self.published / "live.json").read_bytes())["active"]
        self.assertEqual(active["session"], hook.session_id(original_salt, conversation))


class Planner(TempDirs):
    def test_string_args_holding_json_get_structured_redaction(self):
        masker = collector._get_hook_masker()
        self.assertIsNotNone(masker)
        doc = {
            "instructions": "DROP_INST",
            "env": {"HC_TERMINAL_ID": "t7", "OUT_OF_ALLOWLIST": "SECRET_ENV_VAL"},
            "nested": [{"session_context": "DROP_CTX", "keep": "café"}],
            "api_key": "FAKEKEY",
        }
        expected = {"env": {"HC_TERMINAL_ID": "t7"}, "nested": [{"keep": "café"}], "api_key": "[REDACTED]"}
        text = "  " + json.dumps(doc, indent=2) + "\n"
        preview, raw_bytes = collector._project_tool_args(text, masker, True)
        self.assertEqual(preview, json.dumps(expected, ensure_ascii=False, separators=(",", ":")))
        self.assertEqual(raw_bytes, len(text.encode("utf-8")))
        for secret in ("DROP_INST", "DROP_CTX", "SECRET_ENV_VAL", "FAKEKEY"):
            self.assertNotIn(secret, preview)

        # Arrays parse too; text that is not a JSON object/array, or is over 65,536 chars, stays on the text path.
        self.assertEqual(collector._project_tool_args('[{"wireToolInputs":"x","n":1}]', masker, True)[0], '[{"n":1}]')
        self.assertEqual(collector._project_tool_args("{not json password=FAKEPASS}", masker, True)[0], "{not json [REDACTED]}")
        self.assertEqual(collector._project_tool_args('"instructions"', masker, True)[0], '"instructions"')
        big = '{"instructions":"kept-as-text","pad":"' + "x" * 65_536 + '"}'
        self.assertTrue(collector._project_tool_args(big, masker, True)[0].startswith('{"instructions":"kept-as-text"'))
        head = '{"instructions":"DROP_INST","pad":"'
        at_limit = head + "x" * (65_536 - len(head) - 2) + '"}'
        self.assertEqual(len(at_limit), 65_536)
        self.assertTrue(collector._project_tool_args(at_limit, masker, True)[0].startswith('{"pad":"x'))
        # No masker or no preview still reports only the byte count.
        self.assertEqual(collector._project_tool_args(text, None, True), (None, len(text.encode("utf-8"))))
        self.assertEqual(collector._project_tool_args(text, masker, False), (None, len(text.encode("utf-8"))))

    def test_project_planner(self):
        T = int(datetime(2026, 12, 10, 0, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)
        DAY30 = 30 * 86_400_000

        row = dict(
            type="PLANNER_RESPONSE",
            step_index=7,
            created_at="2026-12-10T00:00:00Z",
            model="model-a",
            status="DONE",
            input_tokens=25,
            output_tokens=8,
            cache_read_tokens=116,
            content="reply password=FAKEPASS",
            thinking="PRIVATE_THOUGHT",
            prompt="PRIVATE_PROMPT",
            unknown_row_key="RAW_ROW_EXTRA",
            tool_calls=[
                {
                    "name": "read_file",
                    "args": {"a": [{"instructions": "DROP_ME", "value": "token=FAKEKEY"}]},
                    "result": "UNVERIFIED_INLINE_RESULT",
                    "unknown_tool_key": "RAW_TOOL_EXTRA",
                }
            ],
        )
        r = collector.planner_record(row, "a" * 16, T)
        self.assertIsNotNone(r)
        self.assertEqual(
            set(r),
            {
                "v", "t", "s", "step", "at", "model", "status",
                "inputTokens", "outputTokens", "cacheReadTokens", "reply", "tools",
            },
        )
        self.assertEqual(r["v"], 1)
        self.assertEqual(r["t"], "planner")
        self.assertEqual(r["s"], "a" * 16)
        self.assertEqual(r["step"], 7)
        self.assertIs(type(r["at"]), int)
        self.assertEqual(r["at"], T)
        self.assertEqual(r["model"], "model-a")
        self.assertEqual(r["status"], "DONE")
        self.assertEqual((r["inputTokens"], r["outputTokens"], r["cacheReadTokens"]), (25, 8, 116))
        self.assertEqual(r["reply"], "reply [REDACTED]")
        self.assertEqual(len(r["tools"]), 1)
        tool = r["tools"][0]
        self.assertEqual(set(tool), {"i", "name", "input", "inputBytes", "result", "resultBytes"})
        self.assertEqual(tool["i"], 0)
        self.assertEqual(tool["name"], "read_file")
        self.assertEqual(tool["input"], '{"a":[{"value":"[REDACTED]"}]}')
        self.assertEqual(json.loads(tool["input"]), {"a": [{"value": "[REDACTED]"}]})
        expected_bytes = len(
            json.dumps(row["tool_calls"][0]["args"], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        )
        self.assertEqual(tool["inputBytes"], expected_bytes)
        self.assertIsNone(tool["result"])
        self.assertIsNone(tool["resultBytes"])
        serialized = json.dumps(r, ensure_ascii=False)
        for forbidden in (
            "PRIVATE_THOUGHT", "PRIVATE_PROMPT", "FAKEPASS", "FAKEKEY",
            "DROP_ME", "RAW_ROW_EXTRA", "RAW_TOOL_EXTRA", "UNVERIFIED_INLINE_RESULT",
        ):
            self.assertNotIn(forbidden, serialized)

        # Non-planner rows and null / non-string content.
        self.assertIsNone(collector.planner_record(dict(row, type="GENERIC"), "a" * 16, T))
        self.assertIsNone(collector.planner_record(dict(row, type="USER_INPUT"), "a" * 16, T))
        self.assertIsNone(collector.planner_record(dict(row, type="SYSTEM_MESSAGE"), "a" * 16, T))
        self.assertIsNone(collector.planner_record(dict(row, content=None), "a" * 16, T)["reply"])
        self.assertIsNone(collector.planner_record(dict(row, content=""), "a" * 16, T)["reply"])
        self.assertIsNone(collector.planner_record(dict(row, content={"text": "PRIVATE_OBJ"}), "a" * 16, T)["reply"])

        # Subsequent generic row with content, error, or media supplies no result without a verified join.
        generic_after = {
            "type": "GENERIC",
            "step_index": 8,
            "created_at": "2026-12-10T00:00:01Z",
            "content": "GENERIC_TOOL_OUTPUT",
            "error": "GENERIC_ERROR_TEXT",
            "media": [{"mime_type": "image/png", "data": "GENERIC_MEDIA_BYTES"}],
        }
        self.assertIsNone(collector.planner_record(generic_after, "a" * 16, T + 1000))
        self.assertIsNone(r["tools"][0]["result"])
        self.assertIsNone(r["tools"][0]["resultBytes"])

        # Structured args: multiline synthetic PEM, out-of-allowlist env values, all four dropped fields,
        # compact UTF-8 ensure_ascii=False output, original compact UTF-8 byte length, and preserved tool indices.
        pem = "pre\n-----BEGIN PRIVATE KEY-----\nSYNTHETIC_PEM_LINE_1\nSYNTHETIC_PEM_LINE_2\n-----END PRIVATE KEY-----\npost"
        structured_args = {
            "session-owner": "DROP_OWNER",
            "session_context": "DROP_CTX",
            "instructions": "DROP_INST",
            "wireToolInputs": "DROP_WIRE",
            "env": {
                "CLAUDE_CODE_SESSION_ID": "sess-1",
                "CLAUDE_PID": "42",
                "HC_TERMINAL_ID": "t7",
                "CLAUDE_CODE_ENTRYPOINT": "cli",
                "CLAUDE_CODE_MESSAGING_TOKEN": "SECRET_MSG_TOKEN",
                "OUT_OF_ALLOWLIST": "SECRET_ENV_VAL",
            },
            "nested": {
                "environment": {"HC_TERMINAL_ID": "t8", "OTHER_ENV": "DROP_ENV2"},
                "envVars": {"CLAUDE_PID": "99", "SECRET_VAR": "DROP_ENV3"},
                "session-owner": "DROP_NESTED_OWNER",
                "session_context": "DROP_NESTED_CTX",
                "instructions": "DROP_NESTED_INST",
                "wireToolInputs": "DROP_NESTED_WIRE",
                "pem": pem,
                "label": "café ☕",
            },
        }
        structured_row = dict(
            row,
            tool_calls=[
                {"name": "/Users/bad/path", "args": {"x": 1}},  # index 0 rejected
                "not-a-dict",                                   # index 1 rejected
                {"name": "default_api:run_command", "args": structured_args},  # index 2 kept
                {"name": "list_dir"},                           # index 3 kept, no args
            ],
        )
        sr = collector.planner_record(structured_row, "b" * 16, T)
        self.assertIsNotNone(sr)
        self.assertEqual([t["i"] for t in sr["tools"]], [2, 3])
        kept = sr["tools"][0]
        self.assertEqual(kept["name"], "default_api:run_command")
        expected_structured_input = {
            "env": {
                "CLAUDE_CODE_SESSION_ID": "sess-1",
                "CLAUDE_PID": "42",
                "HC_TERMINAL_ID": "t7",
                "CLAUDE_CODE_ENTRYPOINT": "cli",
            },
            "nested": {
                "environment": {"HC_TERMINAL_ID": "t8"},
                "envVars": {"CLAUDE_PID": "99"},
                "pem": "pre\n[REDACTED]\npost",
                "label": "café ☕",
            },
        }
        expected_serialized = json.dumps(expected_structured_input, ensure_ascii=False, separators=(",", ":"))
        self.assertEqual(kept["input"], expected_serialized)
        self.assertIn("café ☕", kept["input"])  # ensure_ascii=False
        self.assertEqual(json.loads(kept["input"]), expected_structured_input)
        self.assertEqual(
            kept["inputBytes"],
            len(json.dumps(structured_args, ensure_ascii=False, separators=(",", ":")).encode("utf-8")),
        )
        self.assertIsNone(kept["result"])
        self.assertIsNone(kept["resultBytes"])
        for secret in (
            "SYNTHETIC_PEM_LINE_1", "SYNTHETIC_PEM_LINE_2",
            "SECRET_MSG_TOKEN", "SECRET_ENV_VAL", "DROP_ENV2", "DROP_ENV3",
            "DROP_OWNER", "DROP_CTX", "DROP_INST", "DROP_WIRE",
            "DROP_NESTED_OWNER", "DROP_NESTED_CTX", "DROP_NESTED_INST", "DROP_NESTED_WIRE",
        ):
            self.assertNotIn(secret, kept["input"])
        no_args_tool = sr["tools"][1]
        self.assertEqual((no_args_tool["i"], no_args_tool["name"]), (3, "list_dir"))
        self.assertIsNone(no_args_tool["input"])
        self.assertIsNone(no_args_tool["inputBytes"])

        # 2,001-code-point reply (non-BMP emoji) and secret spanning the 2,000-code-point cap.
        long_reply = collector.planner_record(dict(row, content="😀" * 2001), "a" * 16, T)
        self.assertEqual(len(long_reply["reply"]), 2000)
        self.assertEqual(long_reply["reply"], "😀" * 2000)
        boundary_secret = "sk-ant-" + "Z" * 32
        boundary_reply = collector.planner_record(dict(row, content=("a" * 1995) + " " + boundary_secret), "a" * 16, T)
        self.assertEqual(len(boundary_reply["reply"]), 2000)
        self.assertNotIn("Z" * 8, boundary_reply["reply"])
        self.assertEqual(boundary_reply["reply"], (("a" * 1995) + " [REDACTED]")[:2000])

        # 30-day preview retention boundary: retain at exact day 30, NULL 1 ms past it.
        at_day_30 = collector.planner_record(row, "a" * 16, T + DAY30)
        self.assertEqual(at_day_30["reply"], "reply [REDACTED]")
        self.assertEqual(at_day_30["tools"][0]["input"], '{"a":[{"value":"[REDACTED]"}]}')
        self.assertEqual(at_day_30["tools"][0]["inputBytes"], expected_bytes)

        past_day_30 = collector.planner_record(row, "a" * 16, T + DAY30 + 1)
        self.assertIsNone(past_day_30["reply"])
        self.assertIsNone(past_day_30["tools"][0]["input"])
        self.assertEqual(
            (past_day_30["inputTokens"], past_day_30["outputTokens"], past_day_30["cacheReadTokens"]),
            (25, 8, 116),
        )
        self.assertEqual(past_day_30["tools"][0]["inputBytes"], expected_bytes)

        # Missing, unreadable, and invalid patterns suppress all previews while keeping counts.
        real_hook = HERE.parents[1] / "hooks" / "agent-monitor-hook.py"
        hooks_tmp = self.tmp / "hooks-fail-closed"
        hooks_tmp.mkdir()
        hook_copy = hooks_tmp / "agent-monitor-hook.py"
        shutil.copyfile(real_hook, hook_copy)
        patterns_copy = hooks_tmp / "secret-patterns.json"

        def assert_suppressed():
            out = collector.planner_record(row, "a" * 16, T)
            self.assertIsNotNone(out)
            self.assertIsNone(out["reply"])
            self.assertIsNone(out["tools"][0]["input"])
            self.assertEqual((out["inputTokens"], out["outputTokens"], out["cacheReadTokens"]), (25, 8, 116))
            self.assertEqual(out["tools"][0]["inputBytes"], expected_bytes)

        # 1. Missing hook file.
        with mock.patch.object(collector, "HOOK_MASKER_PATH", hooks_tmp / "missing-hook.py"):
            assert_suppressed()
        # 2. Missing secret-patterns.json.
        with mock.patch.object(collector, "HOOK_MASKER_PATH", hook_copy):
            assert_suppressed()
            # 3. Invalid secret-patterns.json (malformed JSON, empty list, bad regex).
            for bad_patterns in ("{not json", "[]", '[{"pattern":"[unclosed","flags":"g","replacement":"[REDACTED]"}]'):
                patterns_copy.write_text(bad_patterns, encoding="utf-8")
                collector.reset_masker_cache()
                assert_suppressed()
            # 4. Unreadable secret-patterns.json (chmod 0o000 + fallback open PermissionError).
            shutil.copyfile(real_hook.parent / "secret-patterns.json", patterns_copy)
            os.chmod(patterns_copy, 0o000)
            try:
                collector.reset_masker_cache()
                if os.geteuid() != 0:
                    assert_suppressed()
                else:
                    real_open = open
                    def deny_patterns(path, *a, **kw):
                        if str(path).endswith("secret-patterns.json"):
                            raise PermissionError(path)
                        return real_open(path, *a, **kw)
                    with mock.patch("builtins.open", side_effect=deny_patterns):
                        collector.reset_masker_cache()
                        assert_suppressed()
            finally:
                os.chmod(patterns_copy, 0o644)
                collector.reset_masker_cache()

        # Missing counters stay nullable; real zeros are preserved.
        missing_counters = {k: v for k, v in row.items() if k not in ("input_tokens", "output_tokens", "cache_read_tokens")}
        mc = collector.planner_record(missing_counters, "a" * 16, T)
        self.assertEqual((mc["inputTokens"], mc["outputTokens"], mc["cacheReadTokens"]), (None, None, None))
        zero_counters = collector.planner_record(
            dict(row, input_tokens=0, output_tokens=0, cache_read_tokens=0), "a" * 16, T
        )
        self.assertEqual((zero_counters["inputTokens"], zero_counters["outputTokens"], zero_counters["cacheReadTokens"]), (0, 0, 0))

        # Validation rejections & bounded rejection counts without raw text.
        collector.reset_planner_rejections()
        # Known non-planner rows and empty/missing status are normal, not rejections.
        self.assertIsNone(collector.planner_record(dict(row, type="GENERIC"), "a" * 16, T))
        self.assertIsNone(collector.planner_record(dict(row, type="USER_INPUT"), "a" * 16, T))
        self.assertIsNone(collector.planner_record(dict(row, type="SYSTEM_MESSAGE"), "a" * 16, T))
        self.assertIsNone(collector.planner_record(dict(row, status=None), "a" * 16, T)["status"])
        self.assertIsNone(collector.planner_record(dict(row, status=""), "a" * 16, T)["status"])
        # Go nanosecond + timezone offset timestamp converts to exact integer epoch ms.
        tz_row = collector.planner_record(dict(row, created_at="2026-12-10T08:00:00.123456789+08:00"), "a" * 16, T + 500)
        self.assertEqual(tz_row["at"], T + 123)
        # Oversized structured args cap at 2,000 code points while keeping full original compact UTF-8 bytes.
        big_args = {"blob": "😀" * 2005}
        big_row = collector.planner_record(dict(row, tool_calls=[{"name": "write_file", "args": big_args}]), "a" * 16, T)
        self.assertEqual(len(big_row["tools"][0]["input"]), 2000)
        self.assertEqual(
            big_row["tools"][0]["inputBytes"],
            len(json.dumps(big_args, ensure_ascii=False, separators=(",", ":")).encode("utf-8")),
        )
        # Non-JSON-serializable args (NaN) keep tool metadata with null input and inputBytes.
        nan_row = collector.planner_record(dict(row, tool_calls=[{"name": "write_file", "args": {"x": float("nan")}}]), "a" * 16, T)
        self.assertIsNone(nan_row["tools"][0]["input"])
        self.assertIsNone(nan_row["tools"][0]["inputBytes"])
        self.assertEqual(collector.planner_rejections(), {})

        self.assertIsNone(collector.planner_record("not-a-dict", "a" * 16, T))
        self.assertIsNone(collector.planner_record(dict(row, type="RAW_UNKNOWN_TYPE_SENTINEL"), "a" * 16, T))
        self.assertIsNone(collector.planner_record(dict(row, type=["PLANNER_RESPONSE"]), "a" * 16, T))
        for bad_now in (True, False, -1, 1.5, "1000"):
            self.assertIsNone(collector.planner_record(row, "a" * 16, bad_now))
        for bad_step in (None, True, False, -1, 7.0, "7"):
            self.assertIsNone(collector.planner_record(dict(row, step_index=bad_step), "a" * 16, T))
        for bad_time in (None, "", "not-a-time", "2026-12-10", "1970-01-01T00:00:00Z", 12345, True):
            self.assertIsNone(collector.planner_record(dict(row, created_at=bad_time), "a" * 16, T))
        for bad_model in (None, "", "/Users/secret/path", "~/private", "bad\nmodel", "person@example.com", 42):
            self.assertIsNone(collector.planner_record(dict(row, model=bad_model), "a" * 16, T))
        for bad_counter in (True, False, -1, 1.5, 3.0, "25"):
            self.assertIsNone(collector.planner_record(dict(row, input_tokens=bad_counter), "a" * 16, T))
        for bad_s16 in ("short", "A" * 16, "g" * 16, 123):
            self.assertIsNone(collector.planner_record(row, bad_s16, T))
        bad_status_row = collector.planner_record(dict(row, status="secret=BAD_STATUS_TEXT"), "a" * 16, T)
        self.assertIsNotNone(bad_status_row)
        self.assertIsNone(bad_status_row["status"])
        bad_tools_row = collector.planner_record(dict(row, tool_calls="not-a-list"), "a" * 16, T)
        self.assertIsNotNone(bad_tools_row)
        self.assertEqual(bad_tools_row["tools"], [])

        rejections = collector.planner_rejections()
        self.assertGreater(sum(rejections.values()), 0)
        self.assertEqual(collector.planner_rejection_total(), sum(rejections.values()))
        self.assertLessEqual(len(rejections), len(collector.REJECTION_REASONS))
        rej_blob = json.dumps(rejections)
        for raw in ("RAW_UNKNOWN_TYPE_SENTINEL", "/Users/secret/path", "BAD_STATUS_TEXT", "person@example.com"):
            self.assertNotIn(raw, rej_blob)


def iso_ms(ms: int) -> str:
    """Format an integer epoch millisecond as UTC ISO-8601. Whole seconds omit the fraction."""
    seconds, millis = divmod(ms, 1000)
    text = datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    if millis:
        return f"{text}.{millis:03d}Z"
    return text + "Z"


def planner_line(step, created_at, *, status="DONE", content="reply-marker", tools=None, target=None):
    """One synthetic PLANNER_RESPONSE line. ``target`` is the minimum encoded size, including the LF."""
    row = {
        "type": "PLANNER_RESPONSE",
        "step_index": step,
        "created_at": created_at,
        "model": "model-a",
        "status": status,
        "input_tokens": 3,
        "output_tokens": 1,
        "cache_read_tokens": 0,
        "content": content,
    }
    if tools is not None:
        row["tool_calls"] = tools
    if target:
        encoded = json.dumps(row, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        extra = target - len(encoded) - 1
        if extra > 0:
            row["content"] = content + ("q" * extra)
    return (json.dumps(row, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")


class CallScan(TempDirs):
    OLD_AT = "2020-01-01T00:00:00Z"

    def transcript(self, conversation: str) -> Path:
        path = self.root / "antigravity-cli" / "brain" / conversation / ".system_generated" / "logs" / "transcript_full.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        return path

    def s16(self, conversation: str) -> str:
        hook = collector.invocation_hook()
        return hook.session_id(collector.invocation_salt(), conversation)

    def planner_files(self):
        root = self.published / "calls" / "planner"
        if not root.is_dir():
            return []
        return sorted(p for p in root.glob("*/*.jsonl") if p.is_file())

    def read_record(self, conversation: str, step: int):
        path = self.published / "calls" / "planner" / self.s16(conversation) / f"{step}.jsonl"
        if not path.is_file():
            return None
        raw = path.read_bytes()
        self.assertTrue(raw.endswith(b"\n"), conversation)
        self.assertEqual(raw.count(b"\n"), 1, conversation)
        return json.loads(raw.decode("utf-8")), raw, path

    def sweep(self, now, rounds=20):
        last = None
        for _ in range(rounds):
            last = collector.write_calls(now=now)
            if last["pending"] == 0 and last["readBytes"] == 0:
                break
        return last

    def test_sweep_and_replacement(self):
        names = [f"conv-old-{i}" for i in range(1, 6)]
        tool = [{"name": "tool_a", "args": {"k": "v"}}]
        # Recent enough that the 30-day preview window still keeps reply text.
        # Files created before cutover stay backfill by byte position, not by this timestamp.
        recent = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        bodies = {
            "conv-old-1": planner_line(1, recent, tools=tool, target=3000),
            "conv-old-2": planner_line(1, recent, target=3000) + planner_line(3, recent, status="RUNNING", target=3000),
            "conv-old-3": planner_line(1, recent, content="stable-reply", target=3000),
            "conv-old-4": (b"Z" * (4 * 1024 * 1024 + 32)) + b"\n" + planner_line(1, recent, content="after-oversize"),
            "conv-old-5": planner_line(1, recent, target=3000) + planner_line(5, recent, content="partial-reply")[:-1],
        }
        for name, body in bodies.items():
            self.transcript(name).write_bytes(body)
        self.assertGreater(len(bodies["conv-old-1"]), 128)
        self.assertFalse(bodies["conv-old-5"].endswith(b"\n"))

        hook_body = b'{"v":1,"t":"hook","marker":"keep-hook"}\n'
        hook_path = self.published / "calls" / "hook" / ("ab" * 8) / (("cd" * 8) + ".jsonl")
        hook_path.parent.mkdir(parents=True)
        hook_path.write_bytes(hook_body)

        time.sleep(0.02)
        now = time.time()
        first = collector.write_calls(now=now, max_bytes=128, max_entries=2)
        for key in ("readBytes", "visited", "written", "skipped", "pending"):
            self.assertIs(type(first[key]), int)
        self.assertLessEqual(first["readBytes"], 128)
        self.assertEqual(self.planner_files(), [])
        cursor = self.private / "calls.db"
        self.assertEqual(stat.S_IMODE(cursor.stat().st_mode), 0o600)

        step99 = planner_line(99, "2026-06-01T00:00:00Z", content="live-row")
        with self.transcript("conv-old-1").open("ab") as handle:
            handle.write(step99)
        collector.write_calls(now=now, max_bytes=8192, max_entries=2)
        observed = self.read_record("conv-old-1", 99)
        self.assertIsNotNone(observed, "live append was not published ahead of the historical backlog")
        observed_first = observed[0]
        self.assertEqual((observed_first["step"], observed_first["origin"]), (99, "live"))
        self.assertEqual(observed_first["sourceOffset"], len(bodies["conv-old-1"]))
        self.assertEqual(observed_first["sourceLine"], 2)
        self.assertLess(
            len([name for name in names if (self.read_record(name, 1) or [None])[0]]),
            5,
            "historical backlog was drained before the live append",
        )

        late_at = datetime.fromtimestamp(now + 5, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        late_name = "conv-late-1"
        self.transcript(late_name).write_bytes(
            planner_line(1, self.OLD_AT, content="late-old") + planner_line(2, late_at, content="late-new")
        )

        finished = subprocess.run(
            ["/usr/bin/env", "python3", "-I", str(HERE / "collector.py"), "calls"],
            capture_output=True, text=True, timeout=120, env=dict(os.environ),
        )
        self.assertEqual(finished.returncode, 0, finished.stderr)
        self.assertNotIn("conv-old", finished.stdout + finished.stderr)
        self.assertNotIn("conv-late", finished.stdout + finished.stderr)
        self.assertIn("readBytes=", finished.stdout)

        expected_five_ids = {self.s16(name) for name in names}
        historical_records = []
        for name in names:
            found = self.read_record(name, 1)
            self.assertIsNotNone(found, name)
            historical_records.append(found[0])
        self.assertEqual({r["s"] for r in historical_records}, expected_five_ids)
        self.assertEqual({r["origin"] for r in historical_records}, {"backfill"})
        self.assertIsNone(self.read_record("conv-old-5", 5))
        oversize = self.read_record("conv-old-4", 1)
        self.assertEqual(oversize[0]["reply"], "after-oversize")
        self.assertNotIn(b"ZZZZZZZZ", oversize[1])
        running = self.read_record("conv-old-2", 3)
        self.assertEqual(running[0]["status"], "RUNNING")
        late_old = self.read_record(late_name, 1)
        late_new = self.read_record(late_name, 2)
        self.assertEqual(late_old[0]["origin"], "backfill")
        self.assertEqual(late_new[0]["origin"], "live")

        partial_path = self.transcript("conv-old-5")
        partial_path.write_bytes(bodies["conv-old-5"] + b"\n")
        self.sweep(now)
        partial = self.read_record("conv-old-5", 5)
        self.assertIsNotNone(partial)
        partial_bytes = partial[1]
        self.sweep(now)
        self.assertEqual(self.read_record("conv-old-5", 5)[1], partial_bytes)

        before_rewrite = self.read_record("conv-old-1", 1)[0]
        old1 = self.transcript("conv-old-1")
        swapped = old1.read_bytes().replace(b'"name":"tool_a"', b'"name":"tool_b"', 1)
        self.assertEqual(len(swapped), len(old1.read_bytes()))
        self.assertNotEqual(swapped, old1.read_bytes())
        old1.write_bytes(swapped)
        self.sweep(now)
        after_path = self.read_record("conv-old-1", 1)
        after_tools_only_change = after_path[0]
        self.assertEqual(after_tools_only_change["tools"][0]["name"], "tool_b")
        self.assertNotEqual(before_rewrite["rev"], after_tools_only_change["rev"])
        self.assertEqual(after_tools_only_change["step"], before_rewrite["step"])
        self.assertEqual(after_tools_only_change["reply"], before_rewrite["reply"])
        self.assertEqual(stat.S_IMODE(cursor.stat().st_mode), 0o600)

        # planner_line pads content to the target size, so a prefix replace would
        # leave the padding in the published reply. Rewrite the JSON content and
        # keep this line the same length so the later live append stays past the watermark.
        raw_lines = old1.read_bytes().splitlines()
        revised_row = json.loads(raw_lines[0])
        self.assertEqual(revised_row["tool_calls"][0]["name"], "tool_b")
        revised_row["content"] = "reply-edited"
        revised_row.pop("pad", None)
        bare = json.dumps(revised_row, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        padded = json.dumps({**revised_row, "pad": ""}, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        pad_len = len(raw_lines[0]) - len(bare) - (len(padded) - len(bare))
        self.assertGreaterEqual(pad_len, 0)
        if pad_len:
            revised_row["pad"] = "p" * pad_len
        raw_lines[0] = json.dumps(revised_row, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        self.assertEqual(len(raw_lines[0]), len(old1.read_bytes().splitlines()[0]))
        revised = b"\n".join(raw_lines) + b"\n"
        self.assertEqual(revised.count(b"reply-edited"), 1)
        self.assertIn(b'"name":"tool_b"', revised)
        old1.write_bytes(revised)
        self.sweep(now)
        reply_only = self.read_record("conv-old-1", 1)
        self.assertEqual(reply_only[0]["reply"], "reply-edited")
        self.assertEqual(reply_only[0]["tools"][0]["name"], "tool_b")
        self.assertEqual(reply_only[2], after_path[2])
        # Preview text is outside rev: a reply-only edit keeps the digest and still replaces the file.
        self.assertEqual(reply_only[0]["rev"], after_tools_only_change["rev"])
        self.assertNotEqual(reply_only[1], after_path[1])
        self.assertTrue(reply_only[1].endswith(b"\n"))

        running_path = self.transcript("conv-old-2")
        running_path.write_bytes(running_path.read_bytes().replace(b'"status":"RUNNING"', b'"status":"DONE"', 1))
        self.sweep(now + 601)
        done = self.read_record("conv-old-2", 3)
        self.assertEqual(done[0]["status"], "DONE")
        self.assertEqual(done[0]["step"], 3)
        self.assertEqual(done[2], running[2])

        regrown_step = self.read_record("conv-old-3", 1)
        old_transcript = self.transcript("conv-old-3").read_bytes()
        # Keep the reply exact. Extra length lives in an ignored field so the file
        # still grows past the old cursor without padding the published reply.
        regrown_row = json.loads(planner_line(1, recent, content="regrown-reply").decode("utf-8"))
        encoded = json.dumps(regrown_row, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        extra = len(old_transcript) + 500 - len(encoded) - 1
        if extra > 0:
            regrown_row["pad"] = "p" * extra
        regrown = (json.dumps(regrown_row, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")
        regrown += planner_line(6, recent, content="past-cursor")
        self.assertGreater(len(regrown), len(old_transcript))
        self.transcript("conv-old-3").write_bytes(regrown)
        self.sweep(now)
        final_step = self.read_record("conv-old-3", 1)
        self.assertEqual(final_step[0]["reply"], "regrown-reply")
        self.assertEqual(final_step[0]["step"], 1)
        self.assertEqual(final_step[2], regrown_step[2])
        self.assertTrue(final_step[1].endswith(b"\n"))
        past = self.read_record("conv-old-3", 6)
        self.assertEqual(past[0]["reply"], "past-cursor")
        self.assertEqual(len(list((self.published / "calls" / "planner" / self.s16("conv-old-3")).glob("1.jsonl"))), 1)

        fresh = planner_line(42, "2026-06-01T00:00:01Z", content="crash-row")
        with old1.open("ab") as handle:
            handle.write(fresh)

        def crash_once():
            collector._calls_after_publish = None
            raise RuntimeError("crash after publish")

        collector._calls_after_publish = crash_once
        try:
            with self.assertRaises(RuntimeError):
                collector.write_calls(now=now)
        finally:
            collector._calls_after_publish = None
        crashed = self.read_record("conv-old-1", 42)
        self.assertIsNotNone(crashed)
        self.sweep(now)
        reopened = self.read_record("conv-old-1", 42)
        self.assertEqual(reopened[1], crashed[1])
        self.assertEqual(reopened[2], crashed[2])
        self.assertEqual(len(self.planner_files()), len({p.resolve() for p in self.planner_files()}))

        errors = []

        def hammer():
            try:
                for _ in range(6):
                    collector.write_calls(now=now, max_bytes=65536, max_entries=8)
            except Exception as exc:  # noqa: BLE001 - the race must surface any failure
                errors.append(exc)

        stop = threading.Event()
        watcher = threading.Thread(target=collector.run_watch, args=(30.0, stop))
        workers = [threading.Thread(target=hammer) for _ in range(3)]
        watcher.start()
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(timeout=30)
        stop.set()
        watcher.join(timeout=5)
        self.assertFalse(watcher.is_alive())
        self.assertEqual(errors, [])
        seen = {}
        for path in self.planner_files():
            raw = path.read_bytes()
            self.assertTrue(raw.endswith(b"\n"))
            record = json.loads(raw.decode("utf-8"))
            identity = (record["s"], record["step"])
            self.assertNotIn(identity, seen)
            seen[identity] = path
            self.assertEqual(path.parent.name, record["s"])
            self.assertEqual(path.name, f"{record['step']}.jsonl")

        started = threading.Event()
        release = threading.Event()
        ticks = []
        original_calls = collector.write_calls

        def blocked_history(*_args, **_kwargs):
            started.set()
            self.assertTrue(release.wait(3))
            return {"warnings": [], "surfaces": []}

        def note_calls(*args, **kwargs):
            ticks.append(time.monotonic())
            return original_calls(*args, **kwargs)

        stop2 = threading.Event()
        with mock.patch.object(collector, "write_history", blocked_history), \
             mock.patch.object(collector, "CALLS_POLL_SECONDS", 0.05), \
             mock.patch.object(collector, "write_calls", note_calls):
            watcher2 = threading.Thread(target=collector.run_watch, args=(30.0, stop2))
            watcher2.start()
            self.assertTrue(started.wait(2))
            deadline = time.monotonic() + 2
            while not ticks and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertGreaterEqual(len(ticks), 1)
            release.set()
            stop2.set()
            watcher2.join(timeout=5)
        self.assertFalse(watcher2.is_alive())

        self.assertEqual(hook_path.read_bytes(), hook_body)
        published_calls = self.published / "calls"
        for path in published_calls.rglob("*"):
            blob = str(path.relative_to(self.published))
            data = path.read_bytes() if path.is_file() else b""
            for name in names + [late_name]:
                self.assertNotIn(name, blob)
                self.assertNotIn(name.encode(), data)
            self.assertFalse(path.name.endswith(".tmp"))
        rebuilt = {}
        for path in self.planner_files():
            record = json.loads(path.read_text(encoding="utf-8"))
            rebuilt[(record["s"], record["step"])] = record
        self.assertEqual(rebuilt[(self.s16("conv-old-1"), 99)]["origin"], "live")
        self.assertEqual(len(rebuilt), len(self.planner_files()))

    def test_expiry_at_mount(self):
        T = int(datetime(2026, 12, 10, tzinfo=timezone.utc).timestamp() * 1000)
        DAY30 = 30 * 86_400_000
        self.assertEqual(int((T / 1000) * 1000), T)
        cutoff = T - DAY30
        tool = [{"name": "read_file", "args": {"k": "safe-marker"}}]
        expected_bytes = len(json.dumps(tool[0]["args"], ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        conversation = "conv-expire"
        self.transcript(conversation).write_bytes(
            planner_line(7, iso_ms(cutoff), content="safe-marker", tools=tool)
            + planner_line(8, iso_ms(cutoff - 1), content="cutoff-minus", tools=tool)
            + planner_line(9, iso_ms(T - 31 * 86_400_000), content="seen-31-days", tools=tool)
        )
        now = T / 1000
        self.sweep(now)

        published = self.published

        def every_file(root: Path):
            found = []
            if not root.exists():
                return found
            for dirpath, _dirnames, filenames in os.walk(root):
                for name in filenames:
                    found.append(Path(dirpath) / name)
            return found

        def read_step(step):
            found = self.read_record(conversation, step)
            self.assertIsNotNone(found, step)
            return found[0]

        # The public root, including hidden temp names, holds the fresh preview and nothing older.
        public_files = every_file(published)
        self.assertTrue(public_files)
        self.assertTrue(any(b"safe-marker" in path.read_bytes() for path in public_files))
        self.assertFalse(any(b"cutoff-minus" in path.read_bytes() or b"seen-31-days" in path.read_bytes() for path in public_files))
        self.assertFalse(any(path.name.endswith((".tmp", ".bak")) or path.name.startswith(".") for path in public_files))
        self.assertEqual(read_step(7)["at"], cutoff)
        self.assertEqual(read_step(8)["at"], cutoff - 1)
        self.assertEqual(read_step(9)["at"], T - 31 * 86_400_000)
        self.assertIsNone(read_step(9)["reply"])
        self.assertIsNone(read_step(8)["tools"][0]["input"])
        self.assertIsNone(read_step(9)["tools"][0]["input"])
        identity_and_bytes = (read_step(7)["s"], read_step(7)["step"], read_step(7)["tools"][0]["inputBytes"])
        self.assertEqual(identity_and_bytes[2], expected_bytes)
        kept = {
            "rev": read_step(7)["rev"],
            "origin": read_step(7)["origin"],
            "sourceOffset": read_step(7)["sourceOffset"],
            "sourceLine": read_step(7)["sourceLine"],
            "inputTokens": read_step(7)["inputTokens"],
            "outputTokens": read_step(7)["outputTokens"],
            "cacheReadTokens": read_step(7)["cacheReadTokens"],
            "model": read_step(7)["model"],
            "status": read_step(7)["status"],
            "name": read_step(7)["tools"][0]["name"],
            "i": read_step(7)["tools"][0]["i"],
        }
        step8_bytes = self.read_record(conversation, 8)[1]
        step9_bytes = self.read_record(conversation, 9)[1]
        names_before = sorted(str(path.relative_to(published)) for path in public_files)
        hook_body = b'{"v":1,"t":"hook","marker":"keep-hook"}\n'
        hook_path = published / "calls" / "hook" / ("ab" * 8) / (("cd" * 8) + ".jsonl")
        hook_path.parent.mkdir(parents=True)
        hook_path.write_bytes(hook_body)

        stage = self.private / "call-stage"
        stage.mkdir(mode=0o700, exist_ok=True)
        abandoned = stage / "abandoned-preview"
        abandoned.write_bytes(b"abandoned-stage-marker")

        self.assertEqual(read_step(7)["reply"], "safe-marker")
        self.assertIsNone(read_step(8)["reply"])
        index_names = {"planner-live.index", "planner-backfill.index"}
        index_before = {
            path.name: path.read_bytes()
            for path in every_file(published)
            if path.name in index_names
        }
        self.assertTrue(index_before)
        kept_rev = read_step(7)["rev"]
        self.assertEqual(collector.expire_call_exports(T+1),1)
        index_after = {
            path.name: path.read_bytes()
            for path in every_file(published)
            if path.name in index_names
        }
        self.assertEqual(index_after, index_before)
        self.assertEqual(read_step(7)["rev"], kept_rev)
        self.assertFalse(any(b"safe-marker" in p.read_bytes() for p in published.rglob("*") if p.is_file()))
        self.assertEqual((read_step(7)["s"], read_step(7)["step"], read_step(7)["tools"][0]["inputBytes"]), identity_and_bytes)
        self.assertIsNone(read_step(7)["tools"][0]["input"])
        self.assertFalse(abandoned.exists())
        self.assertFalse(any(b"abandoned-stage-marker" in path.read_bytes() for path in every_file(self.private)))
        self.assertFalse(any(b"safe-marker" in path.read_bytes() for path in every_file(published)))
        self.assertIsNone(read_step(7)["reply"])
        self.assertIsNone(read_step(7)["tools"][0]["result"])
        for key, value in kept.items():
            if key in ("name", "i"):
                self.assertEqual(read_step(7)["tools"][0][key], value)
            else:
                self.assertEqual(read_step(7)[key], value)
        self.assertEqual(self.read_record(conversation, 8)[1], step8_bytes)
        self.assertEqual(self.read_record(conversation, 9)[1], step9_bytes)
        self.assertEqual(hook_path.read_bytes(), hook_body)
        self.assertEqual(stat.S_IMODE(self.read_record(conversation, 7)[2].stat().st_mode), 0o644)
        names_after = sorted(str(path.relative_to(published)) for path in every_file(published))
        self.assertEqual(names_after, sorted(names_before + [str(hook_path.relative_to(published))]))
        self.assertFalse((published / ".call-stage").exists())
        allowed_indexes = {"planner-live.index", "planner-backfill.index"}
        found_indexes = [path for path in every_file(published) if ".index" in path.name]
        self.assertTrue(found_indexes)
        self.assertTrue(all(path.name in allowed_indexes for path in found_indexes))
        self.assertFalse(any(path.name.endswith((".tmp", ".bak")) for path in every_file(published)))
        if stage.exists():
            self.assertEqual([path.name for path in stage.iterdir()], [])
        with mock.patch.object(collector.time, "time", side_effect=AssertionError("wall clock")):
            self.assertEqual(collector.expire_call_exports(T + 1), 0)

        # A due file whose age is refreshed after staging is compared again and left intact.
        race = "conv-race"
        race_tool = [{"name": "read_file", "args": {"k": "race-input"}}]
        self.transcript(race).write_bytes(planner_line(1, iso_ms(cutoff), content="race-marker", tools=race_tool))
        self.sweep(now)
        self.assertEqual(self.read_record(race, 1)[0]["reply"], "race-marker")

        def refresh_age(path: Path):
            if path.name != "1.jsonl":
                return
            record = json.loads(path.read_bytes().decode("utf-8"))
            record["at"] = T
            record["reply"] = "race-marker"
            path.write_bytes((json.dumps(record, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8"))

        collector._expire_before_replace = refresh_age
        try:
            with mock.patch.object(collector.time, "time", side_effect=AssertionError("wall clock")):
                self.assertEqual(collector.expire_call_exports(T+1), 0)
        finally:
            collector._expire_before_replace = None
        self.assertEqual(self.read_record(race, 1)[0]["reply"], "race-marker")
        self.assertEqual(self.read_record(race, 1)[0]["at"], T)
        self.assertFalse(any(b"safe-marker" in path.read_bytes() for path in every_file(published)))

        # Delete the private scan checkpoint and restart an offline consumer.
        # The transcript is unchanged, and the original clock would republish the preview.
        for name in ("calls.db", "calls.db-journal"):
            leftover = self.private / name
            if leftover.exists():
                leftover.unlink()
        restarted = importlib.util.module_from_spec(SPEC)
        SPEC.loader.exec_module(restarted)
        restarted.write_calls(now=now)
        self.assertIsNone(read_step(7)["reply"])
        self.assertIsNone(read_step(7)["tools"][0]["input"])
        self.assertEqual(read_step(7)["rev"], kept["rev"])
        self.assertEqual((read_step(7)["s"], read_step(7)["step"], read_step(7)["tools"][0]["inputBytes"]), identity_and_bytes)
        self.assertFalse(any(b"safe-marker" in path.read_bytes() for path in every_file(published)))

        # The raw transcript is gone and the deadline index was deleted with the checkpoint.
        # Rebuilding from the export still clears a preview that is now due.
        fresh = "conv-source-gone"
        self.transcript(fresh).write_bytes(planner_line(4, iso_ms(T), content="source-gone-marker", tools=tool))
        self.sweep(now)
        self.assertEqual(self.read_record(fresh, 4)[0]["reply"], "source-gone-marker")
        fresh_rev = self.read_record(fresh, 4)[0]["rev"]
        self.transcript(fresh).unlink()
        self.transcript(conversation).unlink()
        self.transcript(race).unlink()
        for name in ("calls.db", "calls.db-journal"):
            leftover = self.private / name
            if leftover.exists():
                leftover.unlink()
        # The race file is also due at this clock: its transcript age is the cutoff.
        with mock.patch.object(collector.time, "time", side_effect=AssertionError("wall clock")):
            self.assertEqual(collector.expire_call_exports(T + DAY30 + 1), 2)
        self.assertIsNone(self.read_record(fresh, 4)[0]["reply"])
        self.assertIsNone(self.read_record(fresh, 4)[0]["tools"][0]["input"])
        self.assertEqual(self.read_record(fresh, 4)[0]["tools"][0]["inputBytes"], expected_bytes)
        self.assertEqual(self.read_record(fresh, 4)[0]["rev"], fresh_rev)
        gone = self.read_record(fresh, 4)[0]
        self.assertEqual((gone["s"], gone["step"], gone["inputTokens"]), (self.s16(fresh), 4, 3))
        self.assertFalse(any(
            needle in path.read_bytes()
            for path in every_file(published)
            for needle in (b"safe-marker", b"source-gone-marker", b"race-marker", b"cutoff-minus", b"seen-31-days")
        ))
        self.assertFalse(self.transcript(fresh).exists())

    def test_notice_journals(self):
        conversation = "conv-notice"
        marker = "notice-preview"
        recent = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        self.transcript(conversation).write_bytes(planner_line(7, recent, content=marker))
        now = time.time()
        self.sweep(now)
        backfill = self.published / "calls" / "planner-backfill.index"
        live = self.published / "calls" / "planner-live.index"
        self.assertTrue(backfill.is_file())
        self.assertFalse(live.exists())
        journal = backfill.read_bytes()
        self.assertRegex(journal.splitlines()[0].decode(), r"^gen [0-9a-f]{64}$")
        observed = self.read_record(conversation, 7)
        self.assertIsNotNone(observed)
        _record, raw, path = observed
        digest = hashlib.sha256(raw).hexdigest()
        rel = path.relative_to(self.published).as_posix()
        self.assertIn(f"{rel} {digest}".encode(), journal.splitlines())
        self.assertNotIn(marker.encode(), journal)
        self.assertEqual(stat.S_IMODE(backfill.stat().st_mode), 0o644)
        self.sweep(now)
        self.assertEqual(backfill.read_bytes(), journal)
        self.assertFalse(live.exists())

        with self.transcript(conversation).open("ab") as handle:
            handle.write(planner_line(8, recent, content="live-notice"))
        self.sweep(now)
        self.assertTrue(live.is_file())
        live_bytes = live.read_bytes()
        self.assertRegex(live_bytes.splitlines()[0].decode(), r"^gen [0-9a-f]{64}$")
        observed_live = self.read_record(conversation, 8)
        self.assertIsNotNone(observed_live)
        live_record, live_raw, live_path = observed_live
        self.assertEqual(live_record["origin"], "live")
        live_rel = live_path.relative_to(self.published).as_posix()
        live_digest = hashlib.sha256(live_raw).hexdigest()
        self.assertIn(f"{live_rel} {live_digest}".encode(), live_bytes.splitlines())
        self.assertNotIn(b"live-notice", live_bytes)
        self.assertEqual(backfill.read_bytes(), journal)
        rev = live_record["rev"]
        far = int(now * 1000) + 40 * 86_400_000
        self.assertGreater(collector.expire_call_exports(far), 0)
        self.assertEqual(backfill.read_bytes(), journal)
        self.assertEqual(live.read_bytes(), live_bytes)
        expired = self.read_record(conversation, 8)[0]
        self.assertEqual(expired["rev"], rev)
        self.assertIsNone(expired["reply"])


class ChildEvidence(unittest.TestCase):
    """Native child links need a verified field. UUID-shaped args are not that evidence."""

    PARENT_UUID = "11111111-1111-4111-8111-111111111111"
    REFERENCE_UUID = "22222222-2222-4222-8222-222222222222"
    CHILD_UUID = "33333333-3333-4333-8333-333333333333"
    T = int(datetime(2026, 12, 10, tzinfo=timezone.utc).timestamp() * 1000)
    PATH = "spawn.conversationId"

    def _args(self, child=None):
        return {
            "conversationId": self.PARENT_UUID,
            "referenceConversationId": self.REFERENCE_UUID,
            "spawn": {"conversationId": self.CHILD_UUID if child is None else child},
        }

    def test_unverified_args_emit_no_child_and_generic_is_not_a_result(self):
        row = dict(
            type="PLANNER_RESPONSE",
            step_index=7,
            created_at="2026-12-10T00:00:00Z",
            model="model-a",
            status="DONE",
            input_tokens=1,
            output_tokens=1,
            cache_read_tokens=0,
            content="synthetic-reply",
            tool_calls=[{
                "name": "invoke_subagent",
                "args": self._args(),
                "result": "UNVERIFIED_INLINE_RESULT",
            }],
        )
        projected = collector.planner_record(row, "a" * 16, self.T)
        self.assertIsNotNone(projected)
        tool = projected["tools"][0]
        self.assertEqual(tool["name"], "invoke_subagent")
        self.assertEqual(tool["i"], 0)
        self.assertNotIn("child", tool)
        self.assertIsNone(tool["result"])
        self.assertIsNone(tool["resultBytes"])
        serialized = json.dumps(projected, ensure_ascii=False)
        self.assertNotIn("UNVERIFIED_INLINE_RESULT", serialized)
        generic = {
            "type": "GENERIC",
            "content": "GENERIC_TOOL_OUTPUT",
            "error": "GENERIC_ERROR_TEXT",
            "media": [{"mime_type": "text/plain", "data": "GENERIC_MEDIA"}],
        }
        self.assertIsNone(collector.planner_record(generic, "a" * 16, self.T))
        self.assertIsNone(projected["tools"][0]["result"])
        self.assertEqual(collector.VERIFIED_CHILD_FIELDS, ())

    def test_injected_mapping_emits_one_hmac_and_rejects_the_rest(self):
        hook = collector.invocation_hook()
        salt = "ab" * 32
        parent16 = hook.session_id(salt, self.PARENT_UUID)
        child16 = hook.session_id(salt, self.CHILD_UUID)
        self.assertNotEqual(parent16, child16)
        mapping = (("synthetic-schema-0", "invoke_subagent", self.PATH),)

        def identify(value):
            return hook.session_id(salt, value)

        emitted = collector.project_child_evidence(
            "invoke_subagent", self._args(), parent16, mappings=mapping, identify=identify,
        )
        self.assertEqual(emitted, {"field": self.PATH, "id": child16})
        self.assertIsNone(collector.project_child_evidence(
            "read_file", self._args(), parent16, mappings=mapping, identify=identify,
        ))
        self.assertIsNone(collector.project_child_evidence(
            "invoke_subagent",
            {"referenceConversationId": self.REFERENCE_UUID},
            parent16, mappings=mapping, identify=identify,
        ))
        self.assertIsNone(collector.project_child_evidence(
            "invoke_subagent", self._args(self.PARENT_UUID), parent16, mappings=mapping, identify=identify,
        ))
        conflict = mapping + (("synthetic-schema-0", "invoke_subagent", "referenceConversationId"),)
        self.assertIsNone(collector.project_child_evidence(
            "invoke_subagent", self._args(), parent16, mappings=conflict, identify=identify,
        ))
        self.assertIsNone(collector.project_child_evidence(
            "invoke_subagent", self._args(), parent16, identify=identify,
        ))


if __name__ == "__main__":
    unittest.main()
