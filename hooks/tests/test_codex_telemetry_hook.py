"""Tests for hooks/codex-telemetry-hook.py.

Run: python3 -m unittest discover -s hooks/tests -p 'test_codex_telemetry_hook.py'

In-process tests patch launch_info.run_cmd (no real ps or hc) and
launch_info.post_launch (no network). The subprocess tests only use payloads
that post nothing, with an explicit env that has no HC_TERMINAL_ID. All values
are synthetic.
"""

from __future__ import annotations

import contextlib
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
HOOK_FILE = HOOKS / "codex-telemetry-hook.py"


def _load():
    spec = importlib.util.spec_from_file_location("codex_telemetry_hook", HOOK_FILE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


hook = _load()

T0 = 1_800_000_000_000  # fixed epoch milliseconds

START = {"hook_event_name": "SessionStart", "session_id": "th-1", "cwd": "/w", "source": "startup"}
ENV = {"CLAUDE_CODE_SESSION_ID": "orch-1", "HC_TERMINAL_ID": "t9"}
SECRET_ENV = {
    "CLAUDE_CODE_SESSION_ID": "orch-1", "CLAUDE_PID": "700", "CLAUDE_CODE_ENTRYPOINT": "cli",
    "CLAUDE_CODE_MESSAGING_TOKEN": "SEKRET-TOKEN", "OPENAI_API_KEY": "SEKRET-KEY",
    "CODEX_HOME": "/SEKRET-home", "PATH": "/SEKRET-path",
}


def no_commands(argv, timeout):
    """A run_cmd stand-in: every ps or hc fails, so no real process is touched."""
    return None


class HookTestCase(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(hook.launch_info, "run_cmd", no_commands)
        patcher.start()
        self.addCleanup(patcher.stop)


class BuildPostTest(HookTestCase):
    def test_session_start_builds_openai_post_with_codex_prefix(self):
        post = hook.build_post({"hook_event_name": "SessionStart", "session_id": "th-1", "cwd": "/w", "source": "startup"},
                               {"CLAUDE_CODE_SESSION_ID": "orch-1", "HC_TERMINAL_ID": "t9"}, T0)
        self.assertEqual(post["provider"], "openai")
        self.assertEqual(post["session_id"], "codex:th-1")
        self.assertEqual(post["launch"]["claude_code_session_id"], "orch-1")
        self.assertEqual(post["launch"]["cwd"], "/w")
        self.assertEqual(post["launch"]["started_at"], T0)
        self.assertEqual(set(post), {"provider", "session_id", "launch"})

    def test_host_comes_from_the_hostname(self):
        with mock.patch.object(hook.socket, "gethostname", return_value="h1"):
            post = hook.build_post(START, ENV, T0)
        self.assertEqual(post["launch"]["host"], "h1")
        with mock.patch.object(hook.socket, "gethostname", side_effect=OSError()):
            post = hook.build_post(START, ENV, T0)
        self.assertNotIn("host", post["launch"])
        self.assertEqual(post["session_id"], "codex:th-1")

    def test_other_events_missing_session_id_and_non_dict_payload_post_nothing(self):
        for payload in (
            {**START, "hook_event_name": "Stop"},
            {**START, "hook_event_name": "UserPromptSubmit"},
            {**START, "hook_event_name": "PreToolUse"},
            {k: v for k, v in START.items() if k != "hook_event_name"},
            {k: v for k, v in START.items() if k != "session_id"},
            {**START, "session_id": ""},
            {**START, "session_id": None},
            {**START, "session_id": 7},
            {**START, "session_id": ["th-1"]},
            ["SessionStart"], "SessionStart", None, 7,
        ):
            with self.subTest(payload=payload):
                self.assertIsNone(hook.build_post(payload, ENV, T0))

    def test_messaging_token_and_other_env_never_in_post(self):
        post = hook.build_post(START, SECRET_ENV, T0)
        blob = json.dumps(post)
        self.assertNotIn("SEKRET", blob)
        self.assertNotIn("MESSAGING", blob)
        self.assertNotIn("OPENAI", blob)
        self.assertEqual(post["launch"]["claude_code_session_id"], "orch-1")
        self.assertEqual(post["launch"]["claude_pid"], 700)
        self.assertEqual(post["launch"]["entrypoint"], "cli")

    def test_resume_posts_too_and_compact_does_not(self):
        for source in ("startup", "resume", "clear"):
            with self.subTest(source=source):
                post = hook.build_post({**START, "source": source}, ENV, T0)
                self.assertEqual(post["session_id"], "codex:th-1")
                self.assertEqual(post["launch"]["started_at"], T0)
        self.assertIsNone(hook.build_post({**START, "source": "compact"}, ENV, T0))

    def test_missing_or_unknown_source_posts_nothing(self):
        for payload in ({k: v for k, v in START.items() if k != "source"}, {**START, "source": "reload"},
                        {**START, "source": None}, {**START, "source": "Startup"}):
            with self.subTest(payload=payload):
                self.assertIsNone(hook.build_post(payload, ENV, T0))

    def test_a_non_string_cwd_is_left_out(self):
        post = hook.build_post({**START, "cwd": 7}, ENV, T0)
        self.assertNotIn("cwd", post["launch"])
        self.assertEqual(post["session_id"], "codex:th-1")


class MainTest(HookTestCase):
    def _main(self, stdin_text, env=None):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(hook.sys, "stdin", io.StringIO(stdin_text)), \
                mock.patch.dict(hook.os.environ, env or {}, clear=True), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = hook.main()
        return code, out.getvalue(), err.getvalue()

    def test_main_posts_the_built_launch_once(self):
        with mock.patch.object(hook.launch_info, "post_launch") as post, \
                mock.patch.object(hook.time, "time_ns", return_value=T0 * 1_000_000):
            code, out, err = self._main(json.dumps(START), env=SECRET_ENV)
        self.assertEqual((code, out, err), (0, "", ""))
        self.assertEqual(post.call_count, 1)
        kwargs = post.call_args.kwargs
        self.assertEqual((kwargs["provider"], kwargs["session_id"]), ("openai", "codex:th-1"))
        self.assertEqual(kwargs["launch"]["started_at"], T0)
        self.assertEqual(kwargs["launch"]["claude_code_session_id"], "orch-1")
        self.assertNotIn("SEKRET", json.dumps(post.call_args.kwargs))  # the token never leaves the hook

    def test_main_is_silent_and_exits_zero_even_when_posting_explodes(self):
        with mock.patch.object(hook.launch_info, "post_launch", side_effect=RuntimeError("boom")) as post:
            code, out, err = self._main(json.dumps(START), env=ENV)
        self.assertEqual(post.call_count, 1)
        self.assertEqual((code, out, err), (0, "", ""))

    def test_main_is_silent_and_posts_nothing_for_bad_or_other_input(self):
        for stdin_text in ("", "not json", "[1]", json.dumps({**START, "hook_event_name": "Stop"}),
                           json.dumps({**START, "source": "compact"})):
            with self.subTest(stdin=stdin_text), mock.patch.object(hook.launch_info, "post_launch") as post:
                code, out, err = self._main(stdin_text, env=ENV)
                self.assertEqual((code, out, err), (0, "", ""))
                self.assertEqual(post.call_count, 0)

    def test_main_survives_a_failing_collect(self):
        with mock.patch.object(hook.launch_info, "collect_launch", side_effect=RuntimeError("boom")), \
                mock.patch.object(hook.launch_info, "post_launch") as post:
            code, out, err = self._main(json.dumps(START), env=ENV)
        self.assertEqual((code, out, err), (0, "", ""))
        self.assertEqual(post.call_count, 0)


class SubprocessTest(unittest.TestCase):
    """The installed command form, `python3 -I -S <hook>`, with payloads that post nothing."""

    ENV = {"PATH": "/usr/bin:/bin", "CLAUDE_CODE_SESSION_ID": "orch-1"}  # explicit, no HC_TERMINAL_ID

    def _run(self, stdin_text):
        return subprocess.run([sys.executable, "-I", "-S", str(HOOK_FILE)], input=stdin_text, capture_output=True,
                              text=True, timeout=30, env=self.ENV, cwd=str(HOOKS))

    def test_isolated_mode_still_imports_launch_info(self):
        probe = ("import importlib.util as u, sys; sys.dont_write_bytecode = True; "
                 f"s = u.spec_from_file_location('h', {str(HOOK_FILE)!r}); m = u.module_from_spec(s); "
                 "s.loader.exec_module(m); print(m.launch_info is not None and m.launch_info.__name__)")
        done = subprocess.run([sys.executable, "-I", "-S", "-c", probe], capture_output=True, text=True,
                              timeout=30, env=self.ENV, cwd="/")
        self.assertEqual((done.returncode, done.stdout, done.stderr), (0, "launch_info\n", ""))

    def test_stdout_stays_empty_and_exit_is_zero(self):
        for stdin_text in ("", "not json", json.dumps({**START, "hook_event_name": "Stop"}),
                           json.dumps({**START, "source": "compact"})):
            with self.subTest(stdin=stdin_text):
                done = self._run(stdin_text)
                self.assertEqual((done.returncode, done.stdout, done.stderr), (0, "", ""))


if __name__ == "__main__":
    unittest.main()
