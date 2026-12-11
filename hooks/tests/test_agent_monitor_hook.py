"""Tests for hooks/agent-monitor-hook.py: launch on SessionStart and bounded redaction.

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

def _stdin(data):
    """A text stdin whose .buffer yields `data`, like a real pipe."""
    return io.TextIOWrapper(io.BytesIO(data), encoding="utf-8")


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
                mock.patch.object(hook.sys, "stdin", _stdin(json.dumps(payload).encode())):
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


# Synthetic secret shapes the shared pattern list masks. None is a real credential.
FAKE_SK = "sk-" + "A1b2C3d4E5f6G7h8J9k0"
FAKE_AKIA = "AKIA" + "ABCDEFGHIJKLMNOP"


def _legacy_redact(value, key=None):
    """The redaction algorithm as it was before the bounds: masks every string whole."""
    if isinstance(value, str):
        probe = json.dumps(key) + ":" + json.dumps(value)
        if key is not None and hook.mask_secrets(probe) == "[REDACTED]":
            return "[REDACTED]"
        return hook.mask_secrets(value)
    if isinstance(value, list):
        return [_legacy_redact(item) for item in value]
    if isinstance(value, dict):
        return {
            hook.mask_secrets(name): _legacy_redact(item, name)
            for name, item in value.items()
            if name not in hook.DROP_FIELDS and (key not in hook.ENV_FIELDS or name in hook.ENV_ALLOWLIST)
        }
    return value


def _big_output(size):
    head = (
        f"export OPENAI_API_KEY={FAKE_SK}\n"
        f"aws key {FAKE_AKIA} in config\n"
        "password=hunter2-synthetic\n"
    )
    line = "build step ok: compiled module without warnings\n"
    return head + line * ((size - len(head)) // len(line) + 1)


class RedactionBoundsTest(unittest.TestCase):
    def build(self, hook_type, payload):
        with mock.patch.dict(os.environ, {"CLAUDE_HOOK_TYPE": hook_type}, clear=True):
            return hook.build_body(payload)

    def test_large_tool_response_masks_only_a_bounded_prefix(self):
        payload = {"session_id": "s1", "tool_name": "Bash", "tool_input": {"command": "make"},
                   "tool_response": {"stdout": _big_output(3_000_000), "stderr": "", "interrupted": False}}
        seen = []
        real_mask = hook.mask_secrets

        def spy(text):
            seen.append(len(text))
            return real_mask(text)

        with mock.patch.object(hook, "mask_secrets", spy):
            body = self.build("PostToolUse", payload)
        self.assertTrue(seen)
        # The keyed probe adds the key and JSON escapes; nothing near the 3 MB string is masked.
        self.assertLess(max(seen), 2 * 4096)
        self.assertIsNotNone(body)

    def test_large_tool_response_content_matches_the_unbounded_algorithm(self):
        big = _big_output(3_000_000)
        self.assertGreater(len(big), 3_000_000)
        payload = {"session_id": "s1", "tool_name": "Bash", "tool_input": {"command": "make"},
                   "tool_response": {"stdout": big, "stderr": "", "interrupted": False}}
        body = self.build("PostToolUse", payload)
        cut = {"stdout": big[:4096], "stderr": "", "interrupted": False}
        expected = hook.preview(_legacy_redact(cut, "tool_response"))
        self.assertEqual(body["content"], expected)
        self.assertEqual(len(body["content"]), 2000)
        self.assertNotIn(FAKE_SK, body["content"])
        self.assertNotIn(FAKE_AKIA, body["content"])
        self.assertNotIn("hunter2", body["content"])

    def test_string_is_cut_before_masking(self):
        text = "x" * 5000 + FAKE_SK
        self.assertEqual(hook.redact_value(text), "x" * 4096)
        self.assertEqual(hook.redact_value({"note": text})["note"], "x" * 4096)

    def test_deep_nesting_becomes_none_at_depth_64(self):
        nested = "leaf"
        for _ in range(100):
            nested = {"a": nested}
        node = hook.redact_value(nested)
        for _ in range(63):
            self.assertIsInstance(node, dict)
            node = node["a"]
        self.assertEqual(node, {"a": None})
        deep_list = "leaf"
        for _ in range(100):
            deep_list = [deep_list]
        node = hook.redact_value(deep_list)
        for _ in range(63):
            node = node[0]
        self.assertEqual(node, [None])
        body = self.build("PreToolUse", {"session_id": "s1", "tool_name": "Bash", "tool_input": nested})
        self.assertIsInstance(body["content"], str)

    def test_json_text_is_redacted_structurally(self):
        inner = {
            "environment": {"HC_TERMINAL_ID": "t1", "AWS_SECRET_ACCESS_KEY": "zz-synthetic-value"},
            "instructions": "SYNTHETIC-INSTRUCTIONS",
            "cmd": f"curl {FAKE_SK}",
        }
        text = "  " + json.dumps(inner, indent=2) + "\n"
        out = hook.redact_value({"tool_response": text})["tool_response"]
        self.assertEqual(
            out,
            json.dumps({"environment": {"HC_TERMINAL_ID": "t1"}, "cmd": "curl [REDACTED]"},
                       separators=(",", ":")),
        )
        self.assertNotIn("SYNTHETIC-INSTRUCTIONS", out)
        self.assertNotIn("zz-synthetic", out)

    def test_json_text_list_and_env_key(self):
        listed = json.dumps([{"instructions": "drop me", "ok": 1}, FAKE_AKIA])
        self.assertEqual(hook.redact_value(listed), '[{"ok":1},"[REDACTED]"]')
        env_text = json.dumps({"HC_TERMINAL_ID": "t2", "GITHUB_TOKEN": "zz-synthetic"})
        self.assertEqual(hook.redact_value({"env": env_text})["env"], '{"HC_TERMINAL_ID":"t2"}')

    def test_json_text_keeps_non_ascii_unescaped(self):
        text = json.dumps({"city": "台灣", "instructions": "drop me"})
        self.assertIn("\\u", text)
        self.assertEqual(hook.redact_value(text), '{"city":"台灣"}')

    def test_keyed_scalars_match_the_typescript_rule(self):
        raw = {"api_key": 12345678, "apiKey": True, "enabled_token": False,
               "max_tokens": 4096, "keyboard": 1, "password": None}
        self.assertEqual(hook.redact_value(raw), {
            "api_key": "[REDACTED]", "apiKey": "[REDACTED]", "enabled_token": "[REDACTED]",
            "max_tokens": 4096, "keyboard": 1, "password": None,
        })
        self.assertEqual(hook.redact_value({"api_key": 12345678.0})["api_key"], "[REDACTED]")
        self.assertEqual(hook.redact_value({"max_tokens": 4096.5})["max_tokens"], 4096.5)
        self.assertEqual(hook.redact_value([12345678, True]), [12345678, True])

    def test_json_text_keeps_the_keyed_probe(self):
        self.assertEqual(hook.redact_value({"password": '["hunter2-synthetic"]'})["password"], "[REDACTED]")

    def test_non_json_and_oversized_json_text_keep_the_text_path(self):
        broken = '{"instructions": "x", ' + FAKE_SK
        self.assertEqual(hook.redact_value(broken), hook.mask_secrets(broken))
        self.assertEqual(hook.redact_value('"[quoted]"'), '"[quoted]"')
        self.assertEqual(hook.redact_value("123"), "123")
        nested_text = "[" * 60000
        self.assertEqual(hook.redact_value(nested_text), "[" * 4096)
        big = json.dumps({"instructions": "SYNTHETIC-INSTRUCTIONS", "pad": "p" * 70000})
        self.assertGreater(len(big), 65536)
        out = hook.redact_value(big)
        self.assertEqual(out, hook.mask_secrets(big[:4096]))
        self.assertIn("SYNTHETIC-INSTRUCTIONS", out)  # text path: no structural drop

    def test_json_text_is_cut_after_structural_redaction(self):
        text = json.dumps({"instructions": "i" * 5000, "items": ["v" * 3000, "w" * 3000]})
        out = hook.redact_value(text)
        self.assertEqual(out, ('{"items":["' + "v" * 3000 + '","' + "w" * 3000 + '"]}')[:4096])

    def test_missing_patterns_still_fail_closed(self):
        with mock.patch.object(hook, "SECRET_PATTERNS", ()):
            for value in ("plain", "{}", "[]", "x" * 10000, {"k": "v"}):
                with self.assertRaises(ValueError):
                    hook.redact_value(value)
            self.assertIsNone(self.build("PostToolUse", {"session_id": "s1", "tool_response": "{}"}))


class StdinBoundTest(unittest.TestCase):
    PREFIX = b'{"session_id":"s1","tool_name":"Bash","tool_response":"'
    SUFFIX = b'"}'

    def payload_of(self, size):
        fill = size - len(self.PREFIX) - len(self.SUFFIX)
        data = self.PREFIX + b"y" * fill + self.SUFFIX
        self.assertEqual(len(data), size)
        return data

    def run_main(self, data):
        posted = []

        def fake_post(host, port, path, body, timeout, use_https=False):
            posted.append(body)

        with mock.patch.object(hook, "post_json", fake_post), \
                mock.patch.object(hook, "read_candidate_ports", return_value=[(3789, False)]), \
                mock.patch.dict(os.environ, {"CLAUDE_HOOK_TYPE": "PostToolUse"}, clear=True), \
                mock.patch.object(hook.sys, "stdin", _stdin(data)):
            hook.main()
        return posted

    def test_payload_at_the_limit_posts(self):
        posted = self.run_main(self.payload_of(8 * 1024 * 1024))
        self.assertEqual(len(posted), 1)
        self.assertEqual(json.loads(posted[0])["content"], "y" * 2000)

    def test_payload_over_the_limit_posts_nothing(self):
        self.assertEqual(self.run_main(self.payload_of(8 * 1024 * 1024 + 1)), [])

    def test_over_limit_payload_is_drained(self):
        data = self.payload_of(11 * 1024 * 1024)
        stream = io.BytesIO(data)
        self.assertIsNone(hook.read_payload(stream))
        self.assertEqual(stream.tell(), len(data))

    def test_over_limit_subprocess_exits_zero_silently(self):
        import http.server
        import tempfile
        import threading

        hits = []

        class Recorder(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                hits.append(self.path)
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.send_response(200)
                self.end_headers()

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Recorder)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as home:
                env = {
                    "PATH": "/usr/bin:/bin",
                    "HOME": home,
                    "CLAUDE_HOOK_TYPE": "PostToolUse",
                    "MONITOR_URL": f"http://127.0.0.1:{server.server_address[1]}",
                }
                # 3 MiB past the limit, so a hook that stops reading at the
                # limit would leave the writer blocked on a pipe it then closes.
                payload = self.payload_of(11 * 1024 * 1024)
                proc = subprocess.Popen(
                    [sys.executable, "-S", str(HOOKS / "agent-monitor-hook.py")],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    env=env,
                )
                # Write by hand: Popen.communicate() swallows BrokenPipeError,
                # so it could not show that the hook read every byte.
                write_error = []

                def write_all():
                    try:
                        proc.stdin.write(payload)
                        proc.stdin.close()
                    except BrokenPipeError as error:
                        write_error.append(error)

                writer = threading.Thread(target=write_all, daemon=True)
                writer.start()
                writer.join(30)
                self.assertFalse(writer.is_alive(), "writer still blocked on the hook's stdin")
                proc.wait(timeout=30)
                stdout = proc.stdout.read()
                proc.stdout.close()
                proc.stderr.close()
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual(write_error, [])
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(stdout, b"")
        self.assertEqual(hits, [])


if __name__ == "__main__":
    unittest.main()
