#!/usr/bin/env python3
"""stdlib tests for the Antigravity bridge: python3 integrations/antigravity/test_collector.py"""

import importlib.util
import json
import os
import shutil
import sqlite3
import stat
import tempfile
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
        self.assertEqual(sorted(os.listdir(self.published)), ["analytics.json", "history.json", "session.json"])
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


if __name__ == "__main__":
    unittest.main()
