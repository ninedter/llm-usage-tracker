"""Tests for hooks/launch_info.py.

Run: python3 -m unittest discover -s hooks/tests -p 'test_*.py'

No real ps, hc, network or tracker is used: every command goes through a fake
`run(argv, timeout)` (or a patched launch_info.run_cmd) and every connection
through a patched http.client.HTTPConnection. All values are synthetic.
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True  # keep hooks/ free of __pycache__ from these imports

HOOKS = Path(__file__).resolve().parents[1]


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, HOOKS / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


li = _load("launch_info", "launch_info.py")

T0 = 1_800_000_000_000  # fixed epoch milliseconds

# A Claude hook process (pid 800, a shell) whose host claude (700) runs in a
# terminal shell, and nothing above it.
OWNED = {800: (700, "sh"), 700: (650, "claude"), 650: (1, "zsh")}
# The same, but the host claude is itself a `claude -p` child of an orchestrating claude (500).
CLAUDE_ABOVE = {800: (700, "sh"), 700: (650, "claude"), 650: (500, "zsh"), 500: (1, "claude")}
# A Grok hook whose grok host runs under a codex.
CODEX_ABOVE_GROK = {800: (700, "sh"), 700: (650, "grok"), 650: (600, "zsh"), 600: (1, "codex")}

ENV_WITH_TERMINAL = {"CLAUDE_CODE_SESSION_ID": "s1", "CLAUDE_PID": "700", "HC_TERMINAL_ID": "t9"}

# Shaped like one `hc get --json <t>` record (28 keys, as Task 1 recorded); values synthetic.
REPLY = {
    "address": "t9", "argv": ["claude"], "cols": 120, "created_ms": T0 - 60_000, "cwd": "/w",
    "die_with_parent": False, "exit_code": None, "finished_ms": None, "foreground": "claude",
    "identity": "synthetic-identity", "keep": False, "labels": {"team": "x"}, "name": "worker-a",
    "notify": False, "parent": "t1v", "pid": 700, "reason": None, "reported": None, "rm": False,
    "rows": 40, "screen": None, "signal": None, "state": "running", "status": "working",
    "status_ms": T0 - 1_000, "template": "claude-worker", "title": "synthetic", "turn": 3,
}


class Fake:
    """Answers `ps -o ppid=,comm= -p <pid>` from {pid: (ppid, comm)} and
    `hc get --json <t>` from {t: reply}; a dict reply is printed as JSON, a str
    as-is, None as a failure. Records every argv and timeout."""

    def __init__(self, table, hc=None, clock=None, step=0.0):
        self.table, self.hc, self.clock, self.step = table, hc or {}, clock, step
        self.calls = []

    def __call__(self, argv, timeout):
        self.calls.append((list(argv), timeout))
        if self.clock is not None:
            self.clock.t += self.step
        if argv[:4] == ["ps", "-o", "ppid=,comm=", "-p"] and len(argv) == 5:
            row = self.table.get(int(argv[4]))
            return None if row is None else f"{row[0]} /usr/bin/{row[1]}\n"
        if argv[:3] == ["hc", "get", "--json"] and len(argv) == 4:
            reply = self.hc.get(argv[3])
            return json.dumps(reply) if isinstance(reply, dict) else reply
        return None

    @property
    def hc_calls(self):
        return [c for c in self.calls if c[0][0] == "hc"]

    @property
    def ps_calls(self):
        return [c for c in self.calls if c[0][0] == "ps"]


def fake(table, hc=None):
    return Fake(table, hc)


class Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t


def collect(env, table, hc=None, start=800, **kw):
    run = Fake(table, hc)
    kw.setdefault("cwd", None)
    kw.setdefault("host", None)
    with mock.patch.object(li.os, "getppid", return_value=start):
        out = li.collect_launch(env, now_ms=T0, run=run, **kw)
    return out, run


class ProcessChainTest(unittest.TestCase):
    def test_claude_p_child_finds_orchestrator(self):
        table = {800: (700, "sh"), 700: (650, "claude"), 650: (500, "zsh"), 500: (1, "claude")}
        chain, complete = li.process_chain(800, run=fake(table))
        self.assertEqual(chain, [(800, "sh"), (700, "claude"), (650, "zsh"), (500, "claude")])
        self.assertTrue(complete)
        self.assertEqual(li.find_claude_ancestor(chain, self_pid=700), 500)  # skip itself
        self.assertFalse(li.owns_terminal(chain, complete))  # a claude sits above its own host

    def test_codex_host_has_no_self_to_skip(self):
        self.assertEqual(li.find_claude_ancestor([(800, "codex"), (700, "zsh"), (500, "claude")], self_pid=None), 500)

    def test_grok_host_does_not_mistake_orchestrator_for_itself(self):
        # CLAUDE_PID is inherited from the orchestrator, so it names the orchestrator, not this host.
        chain = [(800, "sh"), (700, "grok"), (650, "zsh"), (500, "claude")]
        self.assertEqual(li.find_claude_ancestor(chain, self_pid=500), 500)

    def test_interactive_claude_owns_its_terminal(self):
        chain = [(800, "claude"), (700, "zsh")]
        self.assertIsNone(li.find_claude_ancestor(chain, self_pid=800))
        self.assertTrue(li.owns_terminal(chain, True))

    def test_an_incomplete_walk_never_owns_a_terminal(self):
        self.assertFalse(li.owns_terminal([(800, "claude"), (700, "zsh")], False))

    def test_walk_gives_each_ps_only_the_time_left(self):
        clock = Clock()
        table = {pid: (pid + 1, "sh") for pid in range(100, 140)}
        run = Fake(table, clock=clock, step=0.11)
        chain, complete = li.process_chain(100, run=run, clock=clock)
        self.assertFalse(complete)
        self.assertLessEqual(len(run.ps_calls), 3)
        self.assertEqual(len(chain), len(run.ps_calls))
        elapsed = 0.0
        for _argv, timeout in run.ps_calls:
            self.assertGreater(timeout, 0)
            self.assertLessEqual(timeout, li.WALK_BUDGET_S - elapsed + 1e-9)
            elapsed += 0.11

    def test_walk_stops_at_the_hop_cap(self):
        table = {pid: (pid + 1, "sh") for pid in range(100, 140)}  # 40 distinct ancestors
        run = fake(table)
        chain, complete = li.process_chain(100, run=run)
        self.assertEqual(len(chain), 12)
        self.assertEqual(chain[0], (100, "sh"))
        self.assertEqual(chain[-1], (111, "sh"))
        self.assertFalse(complete)
        self.assertEqual(len(run.ps_calls), 12)

    def test_walk_stops_on_a_pid_cycle(self):
        chain, complete = li.process_chain(5, run=fake({5: (6, "a"), 6: (5, "b")}))
        self.assertEqual(chain, [(5, "a"), (6, "b")])
        self.assertFalse(complete)

    def test_walk_stops_on_failed_or_garbled_ps(self):
        self.assertEqual(li.process_chain(800, run=lambda a, t: None), ([], False))
        self.assertEqual(li.process_chain(800, run=lambda a, t: "garbage\n"), ([], False))
        self.assertEqual(li.process_chain(800, run=lambda a, t: ""), ([], False))
        # A hook reparented to launchd walked nothing, so it proves nothing.
        self.assertEqual(li.process_chain(1, run=fake({})), ([], False))

    def test_comm_is_the_basename_even_with_spaces_in_the_path(self):
        run = lambda a, t: "1 /Applications/Some App.app/Contents/MacOS/claude\n"  # noqa: E731
        self.assertEqual(li.process_chain(42, run=run), ([(42, "claude")], True))

    def test_ps_argv_is_exact(self):
        run = fake({800: (1, "zsh")})
        li.process_chain(800, run=run)
        self.assertEqual(run.calls[0][0], ["ps", "-o", "ppid=,comm=", "-p", "800"])


class HcParentTerminalTest(unittest.TestCase):
    def test_reads_the_parent_string(self):
        run = fake({}, hc={"t9": REPLY})
        self.assertEqual(li.hc_parent_terminal("t9", run=run), "t1v")
        self.assertEqual(run.calls, [(["hc", "get", "--json", "t9"], li.HC_TIMEOUT_S)])

    def test_null_non_json_non_object_or_failure_gives_none(self):
        for reply in ({**REPLY, "parent": None}, {**REPLY, "parent": 7}, {**REPLY, "parent": ""}, "oops", "[1]", None):
            with self.subTest(reply=reply):
                self.assertIsNone(li.hc_parent_terminal("t9", run=fake({}, hc={"t9": reply})))


class CollectLaunchTest(unittest.TestCase):
    def test_allowlist_only_and_token_never_captured(self):
        env = {"CLAUDE_CODE_SESSION_ID": "s1", "CLAUDE_PID": "700", "HC_TERMINAL_ID": "t9", "CLAUDE_CODE_ENTRYPOINT": "cli",
               "CLAUDE_CODE_MESSAGING_TOKEN": "SEKRET-VALUE", "ANTHROPIC_API_KEY": "SEKRET-KEY", "PATH": "/x"}
        out, _run = collect(env, OWNED, hc={}, cwd="/w", host="h1")
        blob = json.dumps(out)
        self.assertNotIn("SEKRET", blob)
        self.assertNotIn("MESSAGING", blob)
        self.assertNotIn("ANTHROPIC", blob)
        self.assertNotIn('"/x"', blob)  # PATH
        self.assertEqual((out["claude_code_session_id"], out["claude_pid"], out["entrypoint"], out["started_at"]), ("s1", 700, "cli", T0))
        self.assertEqual((out["host"], out["cwd"], out["hc_terminal_id"]), ("h1", "/w", "t9"))
        self.assertLessEqual(set(out), {"claude_code_session_id", "claude_pid", "claude_ancestor_pid", "hc_terminal_id",
                                        "hc_parent_terminal", "entrypoint", "host", "cwd", "started_at"})

    def test_env_allowlist_matches_the_claude_hook(self):
        hook = _load("agent_monitor_hook", "agent-monitor-hook.py")
        self.assertEqual(set(li.ENV_ALLOWLIST), set(hook.ENV_ALLOWLIST))
        self.assertEqual(len(li.ENV_ALLOWLIST), len(set(li.ENV_ALLOWLIST)))

    def test_hc_parent_read_once_from_a_real_shaped_reply(self):
        self.assertEqual(len(REPLY), 28)
        out, run = collect(ENV_WITH_TERMINAL, OWNED, hc={"t9": REPLY})
        self.assertEqual(out["hc_terminal_id"], "t9")
        self.assertEqual(out["hc_parent_terminal"], "t1v")
        self.assertEqual(len(run.hc_calls), 1)
        argv, timeout = run.hc_calls[0]
        self.assertEqual(argv, ["hc", "get", "--json", "t9"])
        self.assertLessEqual(timeout, 0.2)
        self.assertNotIn("claude_ancestor_pid", out)

    def test_parent_null_non_json_or_timeout_gives_no_parent_terminal(self):
        for reply in ({**REPLY, "parent": None}, "oops", None):
            with self.subTest(reply=reply):
                out, run = collect(ENV_WITH_TERMINAL, OWNED, hc={"t9": reply})
                self.assertNotIn("hc_parent_terminal", out)
                self.assertEqual(out["hc_terminal_id"], "t9")
                self.assertEqual(len(run.hc_calls), 1)

    def test_an_inherited_terminal_is_neither_reported_nor_asked_about(self):
        results = {}
        for name, table in (("claude_above", CLAUDE_ABOVE), ("codex_above_grok", CODEX_ABOVE_GROK)):
            with self.subTest(table=name):
                out, run = collect(ENV_WITH_TERMINAL, table, hc={"t9": REPLY})
                self.assertEqual(len(run.hc_calls), 0)
                self.assertNotIn("hc_terminal_id", out)
                self.assertNotIn("hc_parent_terminal", out)
                results[name] = out
        self.assertEqual(results["claude_above"]["claude_ancestor_pid"], 500)
        self.assertNotIn("claude_ancestor_pid", results["codex_above_grok"])

    def test_an_incomplete_walk_reports_no_terminal(self):  # ps missing, timeout or hop cap
        calls = []

        def run(argv, timeout):
            calls.append(argv)
            return None

        with mock.patch.object(li.os, "getppid", return_value=800):
            out = li.collect_launch(ENV_WITH_TERMINAL, now_ms=T0, cwd=None, host=None, run=run)
        self.assertEqual(out["claude_code_session_id"], "s1")
        self.assertEqual([a for a in calls if a[0] == "hc"], [])
        for key in ("hc_terminal_id", "hc_parent_terminal", "claude_ancestor_pid", "cwd"):
            self.assertNotIn(key, out)
        self.assertEqual(out["started_at"], T0)

    def test_include_cwd_false_omits_cwd(self):
        out, _run = collect(ENV_WITH_TERMINAL, OWNED, cwd="/w", host="h1", include_cwd=False)
        self.assertNotIn("cwd", out)
        self.assertEqual(out["host"], "h1")
        out, _run = collect(ENV_WITH_TERMINAL, OWNED, cwd="/w", host="h1")
        self.assertEqual(out["cwd"], "/w")

    def test_claude_pid_unset_means_no_self_to_skip(self):
        # A codex hook (no CLAUDE_PID) under a claude: the first claude above is the ancestor.
        table = {800: (700, "codex"), 700: (650, "zsh"), 650: (1, "claude")}
        out, _run = collect({"HC_TERMINAL_ID": "t9"}, table)
        self.assertEqual(out["claude_ancestor_pid"], 650)
        self.assertNotIn("claude_pid", out)
        self.assertNotIn("hc_terminal_id", out)

    def test_non_numeric_pid_and_empty_values_are_skipped(self):
        env = {"CLAUDE_CODE_SESSION_ID": "", "CLAUDE_PID": "7x", "CLAUDE_CODE_ENTRYPOINT": ""}
        out, _run = collect(env, {800: (1, "zsh")})
        self.assertEqual(out, {"started_at": T0})
        for bad in ("-5", "0", " 7", "²", "12345678901"):
            with self.subTest(bad=bad):
                out, _run = collect({"CLAUDE_PID": bad}, {800: (1, "zsh")})
                self.assertNotIn("claude_pid", out)

    def test_run_none_looks_up_run_cmd_at_call_time(self):
        run = fake(OWNED, hc={"t9": REPLY})
        with mock.patch.object(li, "run_cmd", run), mock.patch.object(li.os, "getppid", return_value=800):
            out = li.collect_launch(ENV_WITH_TERMINAL, now_ms=T0, cwd=None, host=None)
        self.assertEqual(out["hc_parent_terminal"], "t1v")
        self.assertEqual(len(run.ps_calls), 3)
        self.assertEqual(len(run.hc_calls), 1)


class RunCmdTest(unittest.TestCase):
    def test_returns_stdout_only_on_exit_zero(self):
        self.assertEqual(li.run_cmd([sys.executable, "-c", "print('ok')"], 5), "ok\n")
        self.assertIsNone(li.run_cmd([sys.executable, "-c", "import sys; print('x'); sys.exit(3)"], 5))

    def test_missing_binary_or_timeout_gives_none(self):
        self.assertIsNone(li.run_cmd(["/nonexistent/launch-info-test-binary"], 1))
        self.assertIsNone(li.run_cmd([sys.executable, "-c", "import time; time.sleep(5)"], 0.2))


class PostLaunchTest(unittest.TestCase):
    def _patched(self, refuse_ports=()):
        conns = []

        class FakeConn:
            def __init__(self, host, port, timeout=None):
                self.host, self.port, self.timeout = host, port, timeout
                self.requests = []
                conns.append(self)

            def request(self, method, path, body=None, headers=None):
                if self.port in refuse_ports:
                    raise ConnectionRefusedError()
                self.requests.append((method, path, body, headers))

            def getresponse(self):
                return mock.Mock(read=lambda: b"{}")

            def close(self):
                pass

        return conns, mock.patch.object(li.http.client, "HTTPConnection", FakeConn)

    def test_post_launch_posts_json_to_both_ports_and_swallows_errors(self):
        launch = {"claude_code_session_id": "s1", "started_at": T0}
        conns, patch = self._patched()
        with patch, mock.patch.dict(os.environ, {"DOCKER_MONITOR_PORT": "3999"}):
            self.assertIsNone(li.post_launch("openai", "sess-1", launch))
        self.assertEqual([(c.host, c.port) for c in conns], [("127.0.0.1", 3999), ("127.0.0.1", 3000)])
        for c in conns:
            self.assertLessEqual(c.timeout, 0.75)
            self.assertEqual(len(c.requests), 1)
            method, path, body, headers = c.requests[0]
            self.assertEqual((method, path), ("POST", "/api/monitor/launch"))
            self.assertEqual(headers["Content-Type"], "application/json")
            self.assertEqual(json.loads(body), {"provider": "openai", "session_id": "sess-1", "launch": launch})

        conns, patch = self._patched(refuse_ports=(3789, 3000))
        with patch, mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("DOCKER_MONITOR_PORT", None)
            self.assertIsNone(li.post_launch("openai", "sess-1", launch))
        self.assertEqual([c.port for c in conns], [3789, 3000])

    def test_post_launch_does_not_post_twice_to_one_port(self):
        conns, patch = self._patched()
        with patch, mock.patch.dict(os.environ, {"DOCKER_MONITOR_PORT": "3000"}):
            li.post_launch("openai", "sess-1", {"started_at": T0})
        self.assertEqual([c.port for c in conns], [3000])

    def test_post_launch_survives_a_bad_port_setting(self):
        conns, patch = self._patched()
        with patch, mock.patch.dict(os.environ, {"DOCKER_MONITOR_PORT": "not-a-port"}):
            self.assertIsNone(li.post_launch("openai", "sess-1", {"started_at": T0}))
        self.assertEqual([c.port for c in conns], [3000])


if __name__ == "__main__":
    unittest.main()
