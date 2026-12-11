"""Tests for hooks/agent-monitor-hook.py attaching launch on SessionStart.

Run: python3 -m unittest discover -s hooks/tests -p 'test_agent_monitor_hook.py'

In-process tests patch launch_info.run_cmd, so no real ps or hc runs. The
subprocess test passes an explicit env without HC_TERMINAL_ID. All values are
synthetic.
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True  # keep hooks/ free of __pycache__ from these imports

HOOKS = Path(__file__).resolve().parents[1]


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, HOOKS / filename)
    module = importlib.util.module_from_spec(spec)
    # The hook imports launch_info lazily; register it so that import sees this module.
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


li = _load("launch_info", "launch_info.py")
hook = _load("agent_monitor_hook", "agent-monitor-hook.py")

SESSION_ENV = {
    "CLAUDE_HOOK_TYPE": "SessionStart",
    "CLAUDE_CODE_SESSION_ID": "orch-1",
    "CLAUDE_PID": "700",
    "HC_TERMINAL_ID": "t9",
    "CLAUDE_CODE_ENTRYPOINT": "cli",
    "CLAUDE_CODE_MESSAGING_TOKEN": "SEKRET-VALUE",
}


class SessionStartLaunchTest(unittest.TestCase):
    def setUp(self):
        self.run_cmd_calls = []

        def recorder(argv, timeout):
            self.run_cmd_calls.append((list(argv), timeout))
            return None

        self._run = mock.patch.object(li, "run_cmd", recorder)
        self._ppid = mock.patch.object(li.os, "getppid", return_value=800)
        self._run.start()
        self._ppid.start()

    def tearDown(self):
        self._ppid.stop()
        self._run.stop()

    def build(self, env, payload):
        with mock.patch.dict(os.environ, env, clear=True):
            return hook.build_body(payload)

    def test_session_start_carries_launch_and_no_secret(self):
        body = self.build(SESSION_ENV, {"session_id": "s1", "cwd": "/w/app", "source": "startup"})
        self.assertEqual(body["launch"]["claude_code_session_id"], "orch-1")
        self.assertEqual(body["launch"]["cwd"], "/w/app")
        dumped = json.dumps(body)
        self.assertNotIn("SEKRET", dumped)
        self.assertNotIn("MESSAGING", dumped)

    def test_resume_and_clear_capture_once_each(self):
        # one collect_launch call per SessionStart; launch.started_at is that event's time
        env = {k: v for k, v in SESSION_ENV.items() if k != "CLAUDE_CODE_MESSAGING_TOKEN"}
        for source, seconds in (("resume", 1_800_000_000.0), ("clear", 1_800_000_050.0)):
            self.run_cmd_calls.clear()
            with mock.patch("time.time", return_value=seconds):
                body = self.build(env, {"session_id": "s1", "cwd": "/w/app", "source": source})
            self.assertEqual(body["launch"]["started_at"], int(seconds * 1000))
            self.assertEqual(len(self.run_cmd_calls), 1)
            argv, timeout = self.run_cmd_calls[0]
            self.assertEqual(argv, ["ps", "-o", "ppid=,comm=", "-p", "800"])
            self.assertGreater(timeout, 0)
            self.assertLessEqual(timeout, 0.3)

    def test_compact_restart_and_other_events_skip_capture(self):
        for env_type, payload in [
            ("SessionStart", {"session_id": "s1", "source": "compact"}),
            ("PreToolUse", {"session_id": "s1", "tool_name": "Bash", "tool_input": {}}),
        ]:
            self.assertNotIn("launch", self.build({"CLAUDE_HOOK_TYPE": env_type}, payload))
        self.assertEqual(self.run_cmd_calls, [])  # no subprocess at all

    def test_missing_and_unknown_source_attach_nothing(self):
        cases = (
            {"session_id": "s1", "cwd": "/w/app"},
            {"session_id": "s1", "cwd": "/w/app", "source": "unknown"},
        )
        for payload in cases:
            body = self.build({"CLAUDE_HOOK_TYPE": "SessionStart"}, payload)
            self.assertEqual(body["event_type"], "session_start")
            self.assertNotIn("launch", body)
        self.assertEqual(self.run_cmd_calls, [])

    def test_existing_body_fields_unchanged(self):
        # session_id, event_type "session_start", agent_cwd, agent_entrypoint
        body = self.build(
            {"CLAUDE_HOOK_TYPE": "SessionStart", "CLAUDE_CODE_ENTRYPOINT": "cli"},
            {"session_id": "s1", "cwd": "/w/app", "source": "startup"},
        )
        self.assertEqual(body["session_id"], "s1")
        self.assertEqual(body["event_type"], "session_start")
        self.assertEqual(body["agent_cwd"], "/w/app")
        self.assertEqual(body["agent_entrypoint"], "cli")
        self.assertIn("launch", body)

    def test_capture_failure_keeps_the_event(self):
        with mock.patch.object(li, "collect_launch", side_effect=RuntimeError("ps failed")):
            body = self.build(
                {"CLAUDE_HOOK_TYPE": "SessionStart"},
                {"session_id": "s1", "cwd": "/w/app", "source": "startup"},
            )
        self.assertEqual(body["session_id"], "s1")
        self.assertEqual(body["event_type"], "session_start")
        self.assertNotIn("launch", body)

    def test_main_posts_body_with_launch_to_every_port(self):
        # patch post_json + read_candidate_ports; body JSON has launch.started_at int
        posted = []

        def fake_post(host, port, path, body, timeout, use_https=False):
            posted.append((host, port, path, body, timeout, use_https))

        payload = {"session_id": "s1", "cwd": "/w/app", "source": "startup"}
        env = {k: v for k, v in SESSION_ENV.items() if k != "CLAUDE_CODE_MESSAGING_TOKEN"}
        with mock.patch.object(hook, "post_json", fake_post), \
                mock.patch.object(hook, "read_candidate_ports", return_value=[(3789, False), (3000, False)]), \
                mock.patch.object(hook.http.client, "HTTPConnection") as conn, \
                mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(hook.sys, "stdin", io.StringIO(json.dumps(payload))):
            hook.main()
        self.assertEqual([item[1] for item in posted], [3789, 3000])
        self.assertEqual([item[2] for item in posted], ["/api/monitor/events", "/api/monitor/events"])
        bodies = [json.loads(item[3]) for item in posted]
        self.assertEqual(bodies[0], bodies[1])
        self.assertIsInstance(bodies[0]["launch"]["started_at"], int)
        self.assertEqual(bodies[0]["session_id"], "s1")
        self.assertFalse(conn.called)

    def test_subprocess_session_start_has_no_inherited_terminal(self):
        # Explicit env, no HC_TERMINAL_ID: the child must not report a terminal (F17).
        script = (
            "import json,runpy,sys;"
            "m=runpy.run_path(sys.argv[1]);"
            "print(json.dumps(m['build_body'](json.load(sys.stdin))))"
        )
        env = {
            "PATH": "/usr/bin:/bin",
            "CLAUDE_HOOK_TYPE": "SessionStart",
            "CLAUDE_CODE_SESSION_ID": "orch-1",
            "CLAUDE_PID": "700",
            "CLAUDE_CODE_ENTRYPOINT": "cli",
        }
        self.assertNotIn("HC_TERMINAL_ID", env)
        proc = subprocess.run(
            [sys.executable, "-I", "-S", "-c", script, str(HOOKS / "agent-monitor-hook.py")],
            input=json.dumps({"session_id": "s1", "cwd": "/w/app", "source": "startup"}).encode(),
            capture_output=True,
            env=env,
            timeout=5,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        body = json.loads(proc.stdout)
        self.assertEqual(body["launch"]["claude_code_session_id"], "orch-1")
        self.assertEqual(body["launch"]["cwd"], "/w/app")
        self.assertIsInstance(body["launch"]["started_at"], int)
        self.assertNotIn("hc_terminal_id", body["launch"])
        self.assertNotIn("hc_parent_terminal", body["launch"])
        self.assertNotIn("SEKRET", proc.stdout.decode())
        self.assertNotIn("MESSAGING", proc.stdout.decode())


if __name__ == "__main__":
    unittest.main()
