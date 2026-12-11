"""Tests for hooks/antigravity-invocation.py.

Run: python3 -m unittest discover -s hooks/tests -p 'test_*.py'

All runs use temporary directories whose names contain spaces. No real
Antigravity install, network, or user configuration is touched.
"""

from __future__ import annotations

import copy
import hashlib
import importlib.util
import io
import json
import os
import re
import shlex
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True  # keep hooks/ free of __pycache__ from these imports

HOOKS = Path(__file__).resolve().parents[1]
SCRIPT = HOOKS / "antigravity-invocation.py"
EXAMPLE = HOOKS / "antigravity-hooks.example.json"
FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "antigravity-invocation.json").read_text())

_spec = importlib.util.spec_from_file_location("antigravity_invocation", SCRIPT)
hook = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(hook)
with mock.patch.object(sys, "path", [str(HOOKS), *sys.path]):
    import launch_info

T0 = 1_800_000_000 * 10**9  # fixed wall clock for in-process tests (2027-01-15)
SEC = 10**9
ISO_RE = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\Z")
PRIVATE_STRINGS = [
    FIXTURE["conversationId"],
    hashlib.sha256(FIXTURE["conversationId"].encode()).hexdigest()[:32],
    FIXTURE["lastUserInput"],
    "fixture-user",
    "Private Workspace",
    "transcript",
    ".system_generated",
]


def payload(base=None, **overrides):
    doc = copy.deepcopy(FIXTURE if base is None else base)
    doc.update(overrides)
    return doc


class HookTestCase(unittest.TestCase):
    def setUp(self):
        commands = mock.patch.object(launch_info, "run_cmd", return_value=None)
        commands.start()
        self.addCleanup(commands.stop)
        self._tmp = tempfile.TemporaryDirectory(prefix="ag hook ")
        self.root = Path(self._tmp.name)
        self.home = self.root / "home dir"
        self.home.mkdir()
        self.state_dir = self.root / "private state"
        self.usage_dir = self.root / "usage export"
        self.env = {"ANTIGRAVITY_STATE_DIR": str(self.state_dir), "ANTIGRAVITY_USAGE_DIR": str(self.usage_dir)}

    def tearDown(self):
        self._tmp.cleanup()

    # in-process, injected clock
    def feed(self, event, doc, now_ns, env=None):
        raw = doc if isinstance(doc, bytes) else json.dumps(doc).encode()
        with mock.patch.dict(os.environ, env or self.env, clear=True):
            hook.handle(event, raw, now_ns)

    # real subprocess, exactly as Antigravity would spawn it
    def run_hook(self, *args, doc=None, raw=None, env=None, check_neutral=True):
        base = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(self.home)}
        base.update(self.env if env is None else env)
        data = raw if raw is not None else json.dumps(doc if doc is not None else FIXTURE).encode()
        proc = subprocess.run(
            [sys.executable, "-I", "-S", str(SCRIPT), *args],
            input=data, capture_output=True, env=base, cwd=str(self.root), timeout=30,
        )
        if check_neutral:
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(proc.stdout, b"{}\n")
            self.assertEqual(proc.stderr, b"")
        return proc

    def export(self, usage_dir=None):
        path = (usage_dir or self.usage_dir) / "invocations.json"
        return json.loads(path.read_text()) if path.exists() else None

    def state(self):
        return json.loads((self.state_dir / "state.json").read_text())

    def durations(self):
        doc = self.export()
        return [call["durationMs"] for call in doc["calls"]] if doc else []

    def assert_no_private_data(self, *dirs):
        for directory in dirs:
            for path in Path(directory).rglob("*"):
                if path.is_file():
                    blob = path.read_bytes()
                    for secret in PRIVATE_STRINGS:
                        self.assertNotIn(secret.encode(), blob, f"{secret!r} leaked into {path.name}")


class EndToEnd(HookTestCase):
    def test_documented_fixture_round_trip(self):
        self.run_hook("pre")
        time.sleep(0.05)
        before = datetime.now(timezone.utc)
        self.run_hook("post")

        doc = self.export()
        self.assertEqual(set(doc), {"version", "calls"})
        self.assertEqual(doc["version"], 1)
        self.assertEqual(len(doc["calls"]), 1)
        call = doc["calls"][0]
        self.assertEqual(set(call), {"model", "completedAt", "durationMs"})
        self.assertEqual(call["model"], "gemini-3.6-flash-medium")
        self.assertIsInstance(call["durationMs"], int)
        self.assertGreaterEqual(call["durationMs"], 50)
        self.assertLess(call["durationMs"], 10_000)
        self.assertRegex(call["completedAt"], ISO_RE)
        completed = datetime.fromisoformat(call["completedAt"].replace("Z", "+00:00"))
        self.assertLess(abs((completed - before).total_seconds()), 10)

        export_path = self.usage_dir / "invocations.json"
        self.assertEqual(stat.S_IMODE(export_path.stat().st_mode), 0o644)
        self.assertEqual(stat.S_IMODE(self.state_dir.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((self.state_dir / "state.json").stat().st_mode), 0o600)
        self.assertEqual(sorted(p.name for p in self.usage_dir.iterdir()),
                         ["calls", "invocations.json", "launches.json", "live.json"])
        self.assertEqual(stat.S_IMODE((self.usage_dir / "launches.json").stat().st_mode), 0o644)
        self.assertEqual(sorted(p.name for p in self.state_dir.iterdir()), ["state.json", "state.lock"])
        self.assert_no_private_data(self.state_dir, self.usage_dir)

    def test_event_aliases(self):
        self.run_hook("PreInvocation", doc=payload(invocationNum=0))
        self.run_hook("PostInvocation", doc=payload(invocationNum=0))
        self.assertEqual(len(self.export()["calls"]), 1)

    def test_malformed_input_is_skipped_neutrally(self):
        bad = [
            b"", b"not json", b"[]", b'"text"', b"null", b"\xff\xfe\x00",
            json.dumps({k: v for k, v in FIXTURE.items() if k != "conversationId"}).encode(),
            json.dumps(payload(conversationId="")).encode(),
            json.dumps(payload(conversationId=12)).encode(),
            json.dumps(payload(conversationId="x" * 300)).encode(),
            json.dumps({k: v for k, v in FIXTURE.items() if k != "invocationNum"}).encode(),
            json.dumps(payload(invocationNum="3")).encode(),
            json.dumps(payload(invocationNum=True)).encode(),
            json.dumps(payload(invocationNum=-1)).encode(),
            json.dumps(payload(invocationNum=3.0)).encode(),
            json.dumps(payload(initialNumSteps="10")).encode(),
            json.dumps(payload(initialNumSteps=-2)).encode(),
        ]
        for raw in bad:
            with self.subTest(raw=raw[:40]):
                self.run_hook("pre", raw=raw)
                self.run_hook("post", raw=raw)
        for args in [(), ("both",), ("pre", "extra"), ("",)]:
            with self.subTest(args=args):
                self.run_hook(*args)
        self.assertFalse(self.state_dir.exists())
        self.assertFalse(self.usage_dir.exists())

    def test_missing_initial_num_steps_is_accepted(self):
        doc = {k: v for k, v in FIXTURE.items() if k != "initialNumSteps"}
        self.run_hook("pre", doc=doc)
        self.run_hook("post", doc=doc)
        self.assertEqual(len(self.export()["calls"]), 1)

    def test_oversized_stdin_is_drained_and_skipped(self):
        huge = payload(lastUserInput="x" * (hook.MAX_STDIN_BYTES + 1024))
        self.run_hook("pre", doc=huge)
        self.assertFalse(self.state_dir.exists())

    def test_failed_export_stays_neutral_and_heals(self):
        self.usage_dir.write_text("not a directory")  # export cannot be written
        self.run_hook("pre", doc=payload(invocationNum=1))
        self.run_hook("post", doc=payload(invocationNum=1))
        self.usage_dir.unlink()
        # The failed pre is recovered before a redelivered post can close it.
        self.run_hook("post", doc=payload(invocationNum=1))
        self.run_hook("pre", doc=payload(invocationNum=2))
        self.run_hook("post", doc=payload(invocationNum=2))
        self.assertEqual(len(self.export()["calls"]), 2)

    def test_state_inside_or_equal_to_usage_is_refused(self):
        for state in (self.usage_dir, self.usage_dir / "state", self.usage_dir / "a" / ".." / "state"):
            with self.subTest(state=state):
                env = {"ANTIGRAVITY_STATE_DIR": str(state), "ANTIGRAVITY_USAGE_DIR": str(self.usage_dir)}
                self.run_hook("pre", env=env)
                self.run_hook("post", env=env)
                self.assertFalse(self.usage_dir.exists())

    def test_state_alias_of_usage_is_refused(self):
        self.usage_dir.mkdir()
        alias = self.root / "alias"
        alias.symlink_to(self.usage_dir, target_is_directory=True)
        env = {"ANTIGRAVITY_STATE_DIR": str(alias / "state"), "ANTIGRAVITY_USAGE_DIR": str(self.usage_dir)}
        self.run_hook("pre", env=env)
        self.assertEqual(list(self.usage_dir.iterdir()), [])

    def test_relative_dirs_are_refused(self):
        env = {"ANTIGRAVITY_STATE_DIR": "relative state", "ANTIGRAVITY_USAGE_DIR": str(self.usage_dir)}
        self.run_hook("pre", env=env)
        self.assertFalse((self.root / "relative state").exists())

    def test_existing_directory_modes_are_not_changed(self):
        self.usage_dir.mkdir(mode=0o700)
        os.chmod(self.usage_dir, 0o700)
        self.state_dir.mkdir()
        os.chmod(self.state_dir, 0o755)
        self.run_hook("pre")
        self.run_hook("post")
        self.assertEqual(stat.S_IMODE(self.usage_dir.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(self.state_dir.stat().st_mode), 0o755)
        self.assertEqual(stat.S_IMODE((self.state_dir / "state.json").stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE((self.usage_dir / "invocations.json").stat().st_mode), 0o644)

    def test_default_directories_under_home(self):
        self.run_hook("pre", env={})
        self.run_hook("post", env={})
        base = self.home / ".llm-usage-tracker"
        self.assertEqual(stat.S_IMODE((base / "antigravity-state").stat().st_mode), 0o700)
        doc = json.loads((base / "antigravity" / "invocations.json").read_text())
        self.assertEqual(len(doc["calls"]), 1)

    def test_concurrent_conversations_are_all_recorded(self):
        docs = [payload(conversationId=f"00000000-0000-4000-8000-{i:012d}", invocationNum=i % 3) for i in range(24)]
        with ThreadPoolExecutor(max_workers=24) as pool:
            list(pool.map(lambda d: self.run_hook("pre", doc=d), docs))
            list(pool.map(lambda d: self.run_hook("post", doc=d), docs))
        doc = self.export()
        self.assertEqual(len(doc["calls"]), 24)
        stamps = [call["completedAt"] for call in doc["calls"]]
        self.assertEqual(stamps, sorted(stamps, reverse=True))
        self.assertEqual(self.state()["pending"], {})
        self.assertEqual(len(self.state()["done"]), 24)

    def test_concurrent_duplicate_posts_record_once(self):
        self.run_hook("pre")
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(lambda _: self.run_hook("post"), range(8)))
        self.assertEqual(len(self.export()["calls"]), 1)

    @unittest.skipIf(hook.fcntl is None, "POSIX flock only")
    def test_busy_lock_drops_event_without_stalling(self):
        self.state_dir.mkdir(mode=0o700)
        fd = os.open(self.state_dir / "state.lock", os.O_RDWR | os.O_CREAT, 0o600)
        try:
            hook.fcntl.flock(fd, hook.fcntl.LOCK_EX)
            started = time.monotonic()
            self.run_hook("pre")
            elapsed = time.monotonic() - started
        finally:
            os.close(fd)
        self.assertLess(elapsed, hook.LOCK_TIMEOUT_S + 3)
        self.assertFalse((self.state_dir / "state.json").exists())

    def test_example_config_runs_through_a_shell_with_spaces(self):
        config = json.loads(EXAMPLE.read_text())
        self.assertEqual(len(config), 1)
        (entry,) = config.values()
        self.assertIs(entry["enabled"], True)
        for event, arg in (("PreInvocation", "pre"), ("PostInvocation", "post")):
            (handler,) = entry[event]
            self.assertEqual(handler["type"], "command")
            self.assertIsInstance(handler["timeout"], int)
            self.assertGreater(handler["timeout"], hook.LOCK_TIMEOUT_S)
            command = handler["command"]
            match = re.fullmatch(r'python3 -I -S "(/[^"]* [^"]*/hooks/antigravity-invocation\.py)" ' + arg, command)
            self.assertIsNotNone(match, command)
            # Swap in this checkout (its path may also contain spaces) and this interpreter.
            runnable = command.replace(match.group(1), str(SCRIPT)).replace("python3", shlex.quote(sys.executable), 1)
            env = {"PATH": os.environ.get("PATH", ""), "HOME": str(self.home), **self.env}
            proc = subprocess.run(["/bin/sh", "-c", runnable], input=json.dumps(FIXTURE).encode(),
                                  capture_output=True, env=env, timeout=30)
            self.assertEqual((proc.returncode, proc.stdout), (0, b"{}\n"), proc.stderr)
        self.assertEqual(len(self.export()["calls"]), 1)


class LaunchInfo(HookTestCase):
    def sessions(self):
        doc = json.loads((self.usage_dir / "launches.json").read_bytes())
        self.assertEqual(set(doc), {"version", "sessions"})
        self.assertEqual(doc["version"], 1)
        return doc["sessions"]

    def test_first_pre_of_a_conversation_records_launch_keyed_like_live_json(self):
        env = {**self.env, "CLAUDE_CODE_SESSION_ID": "orch-1", "HC_TERMINAL_ID": "t7",
               "CLAUDE_CODE_MESSAGING_TOKEN": "SEKRET-VALUE"}
        with mock.patch("socket.gethostname", return_value="fixture-host"), \
                mock.patch.object(hook.time, "time_ns", return_value=T0):
            self.feed("pre", FIXTURE, T0, env=env)
        live = json.loads((self.usage_dir / "live.json").read_bytes())
        self.assertEqual(self.sessions(), {live["active"][0]["session"]: {
            "claude_code_session_id": "orch-1", "host": "fixture-host", "started_at": T0 // 10**6}})
        self.assertEqual(stat.S_IMODE((self.usage_dir / "launches.json").stat().st_mode), 0o644)
        self.assert_no_private_data(self.usage_dir, self.state_dir)
        for directory in (self.usage_dir, self.state_dir):
            for path in directory.rglob("*"):
                if path.is_file():
                    self.assertNotIn(b"SEKRET", path.read_bytes())

    def test_second_pre_and_every_post_collect_nothing(self):
        first = {"started_at": T0 // 10**6}
        with mock.patch.object(launch_info, "collect_launch", return_value=first) as collect:
            self.feed("post", FIXTURE, T0)
            collect.assert_not_called()
            self.feed("pre", FIXTURE, T0 + SEC)
            self.feed("post", FIXTURE, T0 + 2 * SEC)
            self.feed("pre", payload(invocationNum=9), T0 + 3 * SEC)
            collect.assert_called_once()
        self.assertEqual(list(self.sessions().values()), [first])

    @unittest.skipIf(hook.fcntl is None, "POSIX flock only")
    def test_collection_runs_outside_the_lock_and_before_the_pre_stamp(self):
        timestamps = []

        def collect(*args, **kwargs):
            with (self.state_dir / "state.lock").open("a+b") as probe:
                hook.fcntl.flock(probe, hook.fcntl.LOCK_EX | hook.fcntl.LOCK_NB)
                timestamps.append(time.time_ns())
            return {"started_at": kwargs["now_ms"]}

        with mock.patch.object(launch_info, "collect_launch", side_effect=collect):
            self.feed("pre", FIXTURE, None)
        self.assertEqual(len(timestamps), 1)
        self.assertGreater(next(iter(self.state()["pending"].values()))["t"], timestamps[0])

    def test_launches_are_capped_and_survive_state_reload(self):
        for i in range(300):
            with mock.patch.object(hook.time, "time_ns", return_value=T0 + i * SEC):
                self.feed("pre", payload(conversationId=f"fixture-{i}"), T0 + i * SEC)
        state = self.state()
        expected = {hook.session_id(state["salt"], f"fixture-{i}") for i in range(44, 300)}
        self.assertEqual(set(state["launches"]), expected)
        self.assertEqual(self.sessions(), state["launches"])
        self.assertIs(state["launches_dirty"], False)
        (self.usage_dir / "launches.json").rename(self.root / "previous.json")
        self.feed("post", payload(conversationId="fixture-299"), T0 + 300 * SEC)
        self.assertEqual(self.sessions(), state["launches"])

    def test_a_failed_publication_heals_on_the_next_event(self):
        write = hook.atomic_write

        def fail_launches(path, doc, mode):
            if Path(path).name == "launches.json":
                raise OSError("synthetic write failure")
            write(path, doc, mode)

        with mock.patch.object(hook, "atomic_write", side_effect=fail_launches):
            self.feed("pre", FIXTURE, T0)
        live = json.loads((self.usage_dir / "live.json").read_bytes())
        session = live["active"][0]["session"]
        self.assertEqual(next(iter(self.state()["pending"].values()))["q"], session)
        self.assertIs(self.state()["launches_dirty"], True)
        self.assertFalse((self.usage_dir / "launches.json").exists())
        self.feed("post", FIXTURE, T0 + SEC)
        self.assertEqual(self.durations(), [1000])
        self.assertEqual(list(self.sessions()), [session])
        self.assertIs(self.state()["launches_dirty"], False)
        (self.usage_dir / "launches.json").rename(self.root / "previous.json")
        with mock.patch.object(hook, "atomic_write", side_effect=fail_launches):
            self.feed("post", FIXTURE, T0 + 2 * SEC)
        self.assertIs(self.state()["launches_dirty"], True)
        self.feed("pre", FIXTURE, T0 + 3 * SEC)
        self.assertEqual(list(self.sessions()), [session])
        self.assertIs(self.state()["launches_dirty"], False)

    def test_subprocess_under_dash_I_dash_S_is_neutral_and_publishes(self):
        self.run_hook("pre", env={**self.env, "CLAUDE_CODE_SESSION_ID": "orch-1"})
        entry, = self.sessions().values()
        self.assertEqual(entry["claude_code_session_id"], "orch-1")
        self.assertNotIn("cwd", entry)

    def test_launch_capture_failure_does_not_lose_the_call(self):
        with mock.patch.object(launch_info, "collect_launch", side_effect=OSError) as collect:
            self.feed("pre", FIXTURE, T0)
            collect.assert_called_once()
        self.assertEqual(len(self.state()["pending"]), 1)
        self.assertFalse((self.usage_dir / "launches.json").exists())
        self.feed("post", FIXTURE, T0 + SEC)
        self.assertEqual(self.durations(), [1000])


class Matching(HookTestCase):
    def test_burst_survives_ring(self):
        T = T0 // 1_000_000
        root = self.usage_dir / "calls/hook"
        for i in range(105):
            doc = payload(invocationNum=i)
            start = T0 + i * SEC
            self.feed("pre", doc, start)
            if i == 0:
                live, = json.loads((self.usage_dir / "live.json").read_bytes())["active"]
                path = root / live["session"] / (live["id"] + ".jsonl")
                pre = json.loads(path.read_bytes())
                self.assertEqual(pre, {"v": 1, "t": "hook", "s": live["session"], "id": live["id"],
                                       "model": doc["modelName"], "b": T, "c": None, "d": None, "origin": "live"})
                self.feed("pre", doc, start + 1_000_000)
            self.feed("post", doc, start + 37_000_000)
            if i == 0:
                self.assertEqual(json.loads(path.read_bytes()), dict(pre, c=T + 37, d=37))
                self.assertEqual(path.read_bytes().count(b"\n"), 1)
                self.assertTrue(path.read_bytes().endswith(b"\n"))
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o644)
        self.feed("pre", payload(invocationNum=0), T0 + 105 * SEC)
        self.feed("post", payload(invocationNum=0), T0 + 106 * SEC)
        self.assertEqual(json.loads(path.read_bytes()), dict(pre, c=T + 37, d=37))
        self.assertEqual(len(list(root.glob("*/*.jsonl"))), 105)
        self.assertEqual(len(self.export()["calls"]), 100)

    def test_hook_notice_under_lock(self):
        real = hook.append_call_notice
        codes = []

        def wrapped(usage_dir, record, raw):
            probe = (
                "import fcntl, os, sys\n"
                "fd = os.open(sys.argv[1], os.O_RDWR)\n"
                "try:\n"
                "    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n"
                "except OSError:\n"
                "    sys.exit(0)\n"
                "sys.exit(1)\n"
            )
            proc = subprocess.run(
                [sys.executable, "-c", probe, str(self.state_dir / hook.LOCK_FILE)],
                capture_output=True, timeout=10,
            )
            codes.append(proc.returncode)
            real(usage_dir, record, raw)

        doc = payload(conversationId="synthetic-conv")
        with mock.patch.object(hook, "append_call_notice", side_effect=wrapped):
            self.feed("pre", doc, T0)
        self.assertEqual(codes, [0])
        index = self.usage_dir / "calls" / "hook.index"
        journal = index.read_bytes()
        self.assertRegex(journal.splitlines()[0].decode(), r"^gen [0-9a-f]{64}$")
        self.assertEqual(stat.S_IMODE(index.stat().st_mode), 0o644)
        records = list((self.usage_dir / "calls" / "hook").glob("*/*.jsonl"))
        self.assertEqual(len(records), 1)
        raw = records[0].read_bytes()
        rel = records[0].relative_to(self.usage_dir).as_posix()
        digest = hashlib.sha256(raw).hexdigest()
        self.assertIn(f"{rel} {digest}".encode(), journal.splitlines())
        self.assertEqual(json.loads(raw)["origin"], "live")
        self.feed("post", doc, T0 + 37_000_000)
        posted = records[0].read_bytes()
        posted_digest = hashlib.sha256(posted).hexdigest()
        self.assertNotEqual(posted_digest, digest)
        journal = index.read_bytes()
        self.assertIn(f"{rel} {posted_digest}".encode(), journal.splitlines())
        self.assertNotEqual(hashlib.sha256(posted).hexdigest(), digest)
        size = index.stat().st_size
        real(str(self.usage_dir), json.loads(posted), posted)
        self.assertEqual(index.read_bytes(), journal)
        self.assertEqual(index.stat().st_size, size)
        for secret in (b"synthetic-conv", FIXTURE["conversationId"].encode(), FIXTURE["lastUserInput"].encode()):
            self.assertNotIn(secret, index.read_bytes())

    def test_interrupted_transition_replays_original_times(self):
        real_write = hook.atomic_write
        def interrupt(path, *args, **kwargs):
            if Path(path).name == "state.json":
                raise OSError("interrupted checkpoint")
            return real_write(path, *args, **kwargs)

        self.feed("post", payload(invocationNum=20), T0)  # initialize state
        for event, delta in (("pre", 0), ("post", 37_000_000)):
            with mock.patch.object(hook, "atomic_write", side_effect=interrupt), self.assertRaises(OSError):
                self.feed(event, FIXTURE, T0 + delta)
            records = list((self.usage_dir / "calls/hook").glob("*/*.jsonl"))
            self.assertEqual(len(records), 1)
            before = records[0].read_bytes()
            journal = self.state_dir / hook.TRANSITION_FILE
            self.assertEqual(stat.S_IMODE(journal.stat().st_mode), 0o600)
            self.assert_no_private_data(self.state_dir, self.usage_dir)
            self.feed(event, FIXTURE, T0 + delta + 9_000_000)
            self.assertEqual(records[0].read_bytes(), before)
        record = json.loads(before)
        self.assertEqual((record["b"], record["c"], record["d"]),
                         (T0 // 1_000_000, T0 // 1_000_000 + 37, 37))
        self.assertEqual(self.durations(), [37])

    def test_seeds_surviving_identified_entries(self):
        self.state_dir.mkdir()
        old = hook.fresh_state()
        q = hook.session_id(old["salt"], "fixture")
        c = T0 + 9_123_456
        old["calls"] = [{"c": c, "d": 3, "q": q}, {"c": T0, "d": 1}]
        key = hook.pair_key(old["salt"], "fixture", 1)
        old["pending"][key] = {"q": q, "t": T0}
        (self.state_dir / "state.json").write_text(json.dumps(old))
        self.feed("post", FIXTURE, T0 + SEC)
        root = self.usage_dir / "calls/hook"
        self.assertEqual(len(list(root.glob("*/*.jsonl"))), 2)
        legacy = hook.digest16(old["salt"], "legacy-call", c, 3)
        record = json.loads((root / q / (legacy + ".jsonl")).read_bytes())
        self.assertEqual((record["b"], record["c"], record["d"]), ((c - 3_000_000)//1_000_000, c//1_000_000, 3))
        self.assertEqual(record["origin"], "backfill")
        pending = hook.call_id(old["salt"], key, T0)
        pending_body = json.loads((root / q / (pending + ".jsonl")).read_bytes())
        self.assertIsNone(pending_body["c"])
        self.assertEqual(pending_body["origin"], "backfill")
        self.assertEqual(len(self.export()["calls"]), 2)

    def test_unreadable_state_skips_publication(self):
        self.state_dir.mkdir()
        path = self.state_dir / "state.json"
        original = json.dumps(hook.fresh_state()).encode()
        path.write_bytes(original)
        real_open = open

        def denied(name, *args, **kwargs):
            if Path(name).resolve() == path.resolve():
                raise PermissionError("synthetic read failure")
            return real_open(name, *args, **kwargs)

        with mock.patch("builtins.open", side_effect=denied), mock.patch.object(launch_info, "collect_launch") as collect:
            with self.assertRaises(PermissionError):
                self.feed("pre", FIXTURE, T0)
            collect.assert_not_called()
        self.assertFalse(self.usage_dir.exists())
        self.assertEqual(path.read_bytes(), original)
        self.assertEqual(sorted(p.name for p in self.state_dir.iterdir()), ["state.json", "state.lock"])

    def test_duration_and_timestamp(self):
        self.feed("pre", FIXTURE, T0)
        self.feed("post", FIXTURE, T0 + 1_234_567_890)
        (call,) = self.export()["calls"]
        self.assertEqual(call["durationMs"], 1234)
        self.assertEqual(call["completedAt"], "2027-01-15T08:00:01.234Z")

    def test_main_stamps_pre_late_and_post_at_process_start(self):
        def run_main(event, clock_ns, started_ns):
            stdin = io.TextIOWrapper(io.BytesIO(json.dumps(FIXTURE).encode()))
            stdout = io.StringIO()
            with mock.patch.dict(os.environ, self.env), mock.patch.object(hook.time, "time_ns", lambda: clock_ns), \
                    mock.patch.object(hook, "STARTED_NS", started_ns), mock.patch.object(sys, "stdin", stdin), \
                    mock.patch.object(sys, "stdout", stdout):
                self.assertEqual(hook.main([event]), 0)
            self.assertEqual(stdout.getvalue(), "{}\n")

        run_main("pre", clock_ns=T0 + 5 * SEC, started_ns=T0)  # pre ignores the process-start stamp
        (pending,) = self.state()["pending"].values()
        self.assertEqual(pending["t"], T0 + 5 * SEC)
        run_main("post", clock_ns=T0 + 99 * SEC, started_ns=T0 + 8 * SEC)  # post uses it
        self.assertEqual(self.durations(), [3000])

    def test_duplicate_pre_keeps_earliest_start(self):
        self.feed("pre", FIXTURE, T0)
        self.feed("pre", FIXTURE, T0 + 5 * SEC)
        self.feed("post", FIXTURE, T0 + 7 * SEC)
        self.assertEqual(self.durations(), [7000])

    def test_duplicate_post_is_ignored(self):
        self.feed("pre", FIXTURE, T0)
        self.feed("post", FIXTURE, T0 + SEC)
        self.feed("post", FIXTURE, T0 + 2 * SEC)
        self.assertEqual(self.durations(), [1000])

    def test_replayed_pair_after_completion_is_ignored(self):
        self.feed("pre", FIXTURE, T0)
        self.feed("post", FIXTURE, T0 + SEC)
        self.feed("pre", FIXTURE, T0 + 3 * SEC)
        self.feed("post", FIXTURE, T0 + 4 * SEC)
        self.assertEqual(self.durations(), [1000])
        self.assertEqual(self.state()["pending"], {})

    def test_restarted_invocation_num_with_new_steps_is_a_new_call(self):
        self.feed("pre", payload(invocationNum=0, initialNumSteps=0), T0)
        self.feed("post", payload(invocationNum=0, initialNumSteps=0), T0 + SEC)
        self.feed("pre", payload(invocationNum=0, initialNumSteps=5), T0 + 10 * SEC)
        self.feed("post", payload(invocationNum=0, initialNumSteps=5), T0 + 12 * SEC)
        self.assertEqual(self.durations(), [2000, 1000])

    def test_orphaned_pre_is_replaced_by_the_next_invocation(self):
        self.feed("pre", payload(invocationNum=0, initialNumSteps=0), T0)  # its post never arrives
        self.feed("pre", payload(invocationNum=0, initialNumSteps=7), T0 + 100 * SEC)
        self.feed("post", payload(invocationNum=0, initialNumSteps=7), T0 + 101 * SEC)
        self.assertEqual(self.durations(), [1000])

    def test_late_post_of_replaced_orphan_does_not_steal_the_new_pre(self):
        self.feed("pre", payload(invocationNum=0, initialNumSteps=0), T0)  # orphaned
        self.feed("pre", payload(invocationNum=0, initialNumSteps=7), T0 + 100 * SEC)  # replaces it
        self.feed("post", payload(invocationNum=0, initialNumSteps=0), T0 + 101 * SEC)  # late, for the orphan
        self.assertIsNone(self.export())
        (pending,) = self.state()["pending"].values()
        self.assertEqual((pending["t"], pending["s"]), (T0 + 100 * SEC, 7))
        self.feed("post", payload(invocationNum=0, initialNumSteps=7), T0 + 103 * SEC)
        self.assertEqual(self.durations(), [3000])

    def test_initial_num_steps_omitted_on_one_side_still_matches(self):
        with_steps = payload(invocationNum=0, initialNumSteps=4)
        without = {k: v for k, v in with_steps.items() if k != "initialNumSteps"}
        self.feed("pre", with_steps, T0)
        self.feed("post", without, T0 + SEC)  # host Post shape omitting the field
        self.feed("pre", payload(without, invocationNum=1), T0 + 10 * SEC)
        self.feed("post", payload(with_steps, invocationNum=1), T0 + 12 * SEC)
        self.assertEqual(self.durations(), [2000, 1000])

    def test_replays_omitting_initial_num_steps_do_not_double_count(self):
        with_steps = payload(invocationNum=0, initialNumSteps=4)
        without = {k: v for k, v in with_steps.items() if k != "initialNumSteps"}
        self.feed("pre", with_steps, T0)
        self.feed("pre", without, T0 + SEC)  # duplicate pre: earliest start kept
        self.feed("post", with_steps, T0 + 2 * SEC)
        self.feed("pre", without, T0 + 3 * SEC)  # replayed pre after completion
        self.feed("post", without, T0 + 4 * SEC)  # replayed post
        self.assertEqual(self.durations(), [2000])
        self.assertEqual(self.state()["pending"], {})

    def test_conversations_and_invocations_do_not_cross_match(self):
        self.feed("pre", payload(invocationNum=1), T0)
        self.feed("post", payload(invocationNum=2), T0 + SEC)
        self.feed("post", payload(conversationId="other", invocationNum=1), T0 + SEC)
        self.assertIsNone(self.export())
        self.feed("post", payload(invocationNum=1), T0 + 3 * SEC)
        self.assertEqual(self.durations(), [3000])

    def test_unmatched_post_writes_nothing(self):
        self.feed("post", FIXTURE, T0)
        self.assertIsNone(self.export())
        self.assertEqual(self.state()["calls"], [])

    def test_expired_pre_is_unmatched(self):
        self.feed("pre", FIXTURE, T0)
        self.feed("post", FIXTURE, T0 + hook.PENDING_TTL_NS + 1)
        self.assertIsNone(self.export())
        self.assertEqual(self.state()["pending"], {})

    def test_post_at_ttl_boundary_still_matches(self):
        self.feed("pre", FIXTURE, T0)
        self.feed("post", FIXTURE, T0 + hook.PENDING_TTL_NS)
        self.assertEqual(self.durations(), [hook.PENDING_TTL_NS // 10**6])

    def test_stale_pending_is_pruned_by_other_events(self):
        self.feed("pre", payload(conversationId="old"), T0)
        self.feed("pre", payload(conversationId="new"), T0 + hook.PENDING_TTL_NS + SEC)
        self.assertEqual(len(self.state()["pending"]), 1)

    def test_clock_step_backwards_drops_the_pair(self):
        self.feed("pre", FIXTURE, T0)
        self.feed("post", FIXTURE, T0 - SEC)
        self.feed("post", FIXTURE, T0 + SEC)  # pair already consumed
        self.assertIsNone(self.export())

    def test_model_sanitizing_and_precedence(self):
        cases = [
            ("gemini-3.6-flash-medium", None, "gemini-3.6-flash-medium"),  # pre model kept
            ("a", "Claude Sonnet 4.5 (Thinking)", "Claude Sonnet 4.5 (Thinking)"),  # post wins
            ("/Users/me/secret", None, None),
            ("~/private", None, None),
            ("C:\\Users\\me", None, None),
            ("x" * 129, None, None),
            (42, None, None),
            ("line\nbreak", None, None),
        ]
        for i, (pre_model, post_model, expected) in enumerate(cases):
            with self.subTest(pre_model=pre_model):
                now = T0 + i * 10 * SEC
                pre = payload(invocationNum=i, modelName=pre_model)
                post = payload(invocationNum=i)
                post.pop("modelName")
                if post_model is not None:
                    post["modelName"] = post_model
                self.feed("pre", pre, now)
                self.feed("post", post, now + SEC)
                self.assertEqual(self.export()["calls"][0]["model"], expected)

    def test_export_keeps_100_newest_first(self):
        for i in range(150):
            doc = payload(invocationNum=i)
            self.feed("pre", doc, T0 + i * 10 * SEC)
            self.feed("post", doc, T0 + i * 10 * SEC + (i + 1) * 10**6)
        doc = self.export()
        self.assertEqual(len(doc["calls"]), 100)
        self.assertEqual(self.durations(), list(range(150, 50, -1)))
        stamps = [call["completedAt"] for call in doc["calls"]]
        self.assertEqual(stamps, sorted(stamps, reverse=True))

    def test_pending_and_done_are_bounded(self):
        for i in range(hook.MAX_PENDING + 44):
            self.feed("pre", payload(invocationNum=i), T0 + i * SEC)
        pending = self.state()["pending"]
        self.assertEqual(len(pending), hook.MAX_PENDING)
        self.feed("post", payload(invocationNum=0), T0 + 400 * SEC)  # oldest was evicted
        self.assertIsNone(self.export())
        self.feed("post", payload(invocationNum=299), T0 + 400 * SEC)
        self.assertEqual(self.durations(), [101_000])

        state = self.state()
        state["done"] = {f"{i:032x}": {"t": T0, "s": None} for i in range(hook.MAX_DONE + 50)}
        (self.state_dir / "state.json").write_text(json.dumps(state))
        self.feed("pre", payload(invocationNum=5000), T0 + 500 * SEC)
        self.feed("post", payload(invocationNum=5000), T0 + 501 * SEC)
        self.assertLessEqual(len(self.state()["done"]), hook.MAX_DONE)

    def test_corrupt_state_starts_fresh(self):
        self.state_dir.mkdir(mode=0o700)
        (self.state_dir / "state.json").write_text("{not json")
        self.feed("pre", FIXTURE, T0)
        self.feed("post", FIXTURE, T0 + SEC)
        self.assertEqual(self.durations(), [1000])
        state = self.state()
        self.assertEqual(len(state["launches"]), 1)
        state["salt"] = "invalid"
        (self.state_dir / "state.json").write_text(json.dumps(state))
        self.feed("post", FIXTURE, T0 + 2 * SEC)
        self.assertEqual(self.state()["launches"], {})
        self.assertEqual(json.loads((self.usage_dir / "launches.json").read_bytes())["sessions"], {})

    def test_state_entries_are_validated(self):
        self.state_dir.mkdir(mode=0o700)
        salt = "ab" * 32
        good = hook.pair_key(salt, FIXTURE["conversationId"], FIXTURE["invocationNum"])
        (self.state_dir / "state.json").write_text(json.dumps({
            "version": 1, "salt": salt,
            "pending": {good: {"t": T0, "s": 10, "m": "/Users/me"}, "NOTHEX": {"t": T0}, "0" * 32: {"t": -1}},
            "done": {"1" * 32: {"t": True}},
            "launches": {"2" * 16: {"started_at": T0 // 10**6}, "bad": {}, "3" * 16: [],
                         "4" * 16: {"started_at": T0 // 10**6, "cwd": "/fixture"}},
            "calls": [{"c": T0, "d": 5, "m": "m"}, {"c": "x", "d": 1}, {"c": T0, "d": -3}, "junk"],
        }))
        post = payload()
        post.pop("modelName")  # falls back to the pending model, which was sanitized away
        self.feed("post", post, T0 + SEC)
        state = self.state()
        self.assertEqual(state["pending"], {})
        self.assertEqual(list(state["done"]), [good])
        self.assertEqual(state["launches"], {"2" * 16: {"started_at": T0 // 10**6}})
        self.assertEqual(self.export()["calls"], [
            {"model": None, "completedAt": "2027-01-15T08:00:01.000Z", "durationMs": 1000},
            {"model": "m", "completedAt": "2027-01-15T08:00:00.000Z", "durationMs": 5},
        ])

    def test_pair_keys_are_salted_per_install(self):
        self.feed("pre", FIXTURE, T0)
        other_state = self.root / "second install"
        self.feed("pre", FIXTURE, T0, env={**self.env, "ANTIGRAVITY_STATE_DIR": str(other_state)})
        first = self.state()
        second = json.loads((other_state / "state.json").read_text())
        self.assertNotEqual(first["salt"], second["salt"])
        self.assertNotEqual(set(first["pending"]), set(second["pending"]))
        self.assert_no_private_data(self.state_dir, other_state)


if __name__ == "__main__":
    unittest.main()

HEX16 = re.compile(r"[0-9a-f]{16}\Z")


class LiveView(HookTestCase):
    """live.json: in-flight and recently completed calls for the tracker's monitor."""

    def live(self):
        path = self.usage_dir / "live.json"
        return json.loads(path.read_text()) if path.exists() else None

    def test_pre_opens_and_post_closes_a_call_with_one_stable_id(self):
        self.feed("pre", FIXTURE, T0)
        live = self.live()
        self.assertIsNone(self.export(), "invocations.json still appears only after a completed call")
        self.assertEqual(set(live), {"version", "updatedAt", "activeTtlMs", "active", "recent"})
        (active,) = live["active"]
        self.assertEqual(set(active), {"id", "session", "model", "startedAt", "expiresAt"})
        self.assertRegex(active["id"], HEX16)
        self.assertRegex(active["session"], HEX16)
        self.assertEqual(active["model"], "gemini-3.6-flash-medium")
        self.assertEqual((active["startedAt"], active["expiresAt"]), ("2027-01-15T08:00:00.000Z", "2027-01-15T08:15:00.000Z"))
        self.assertEqual(live["recent"], [])

        self.feed("post", FIXTURE, T0 + 2 * SEC)
        live = self.live()
        self.assertEqual(live["active"], [])
        (recent,) = live["recent"]
        self.assertEqual(recent, {"id": active["id"], "session": active["session"], "model": "gemini-3.6-flash-medium",
                                  "startedAt": "2027-01-15T08:00:00.000Z", "completedAt": "2027-01-15T08:00:02.000Z"})
        self.assertEqual(self.export()["calls"], [{"model": "gemini-3.6-flash-medium", "completedAt": "2027-01-15T08:00:02.000Z", "durationMs": 2000}])
        self.assert_no_private_data(self.state_dir, self.usage_dir)

    def test_sessions_are_opaque_and_per_conversation(self):
        other = "a0b1c2d3-0000-4000-8000-000000000000"
        self.feed("pre", FIXTURE, T0)
        self.feed("pre", payload(invocationNum=FIXTURE["invocationNum"] + 1), T0 + SEC)
        self.feed("pre", payload(conversationId=other), T0 + 2 * SEC)
        sessions = [entry["session"] for entry in sorted(self.live()["active"], key=lambda e: e["startedAt"])]
        self.assertEqual(sessions[0], sessions[1])
        self.assertNotEqual(sessions[0], sessions[2])
        blob = (self.usage_dir / "live.json").read_text()
        for secret in (FIXTURE["conversationId"], other, hashlib.sha256(other.encode()).hexdigest()[:16]):
            self.assertNotIn(secret, blob)

    def test_in_flight_expires_and_recent_window_is_bounded(self):
        self.feed("pre", FIXTURE, T0)                                         # never completes
        self.feed("pre", payload(invocationNum=50), T0 + SEC)
        self.feed("post", payload(invocationNum=50), T0 + 2 * SEC)            # completed at T0+2s
        self.feed("pre", payload(invocationNum=51), T0 + 16 * 60 * SEC)       # 16 min later
        live = self.live()
        self.assertEqual([a["startedAt"] for a in live["active"]], ["2027-01-15T08:16:00.000Z"])  # orphan expired
        self.assertEqual(live["recent"], [])                                  # older than 10 min
        self.assertEqual(len(self.export()["calls"]), 1)                       # history is untouched

    def test_state_from_older_versions_still_exports(self):
        self.state_dir.mkdir(mode=0o700)
        salt = "cd" * 32
        key = hook.pair_key(salt, FIXTURE["conversationId"], FIXTURE["invocationNum"])
        (self.state_dir / "state.json").write_text(json.dumps({
            "version": 1, "salt": salt, "done": {},
            "pending": {key: {"t": T0, "s": FIXTURE["initialNumSteps"], "m": "m"}},   # no "q"
            "calls": [{"c": T0 - SEC, "d": 500, "m": "old"}],                         # no "q"/"i"
        }))
        self.feed("pre", payload(invocationNum=99), T0 + SEC)
        live = self.live()
        legacy_active = next(a for a in live["active"] if a["startedAt"] == "2027-01-15T08:00:00.000Z")
        self.assertIsNone(legacy_active["session"])
        self.assertEqual(legacy_active["id"], hook.call_id(salt, key, T0))
        (legacy_recent,) = live["recent"]
        self.assertRegex(legacy_recent["id"], HEX16)
        self.assertEqual((legacy_recent["session"], legacy_recent["startedAt"]), (None, "2027-01-15T07:59:58.500Z"))
        self.feed("post", FIXTURE, T0 + 3 * SEC)  # completing the legacy pre keeps its id
        self.assertIn(legacy_active["id"], [r["id"] for r in self.live()["recent"]])

    def test_live_file_mode_and_real_hook_process(self):
        self.run_hook("pre")
        self.assertEqual(stat.S_IMODE((self.usage_dir / "live.json").stat().st_mode), 0o644)
        self.assertEqual(len(self.live()["active"]), 1)
        self.run_hook("post")
        self.assertEqual((len(self.live()["active"]), len(self.live()["recent"])), (0, 1))
