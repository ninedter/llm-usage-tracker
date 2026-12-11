"""Launch-info capture shared by the Codex and Antigravity hooks (stdlib only).

One capture per agent process start: read the allowlisted environment, walk
the process tree upward within a fixed time budget, and ask `hc` once for the
parent terminal of a terminal this agent provably owns. Nothing here raises to
the caller and nothing reads any other environment variable.

The Claude hook (agent-monitor-hook.py) keeps its own copy of ENV_ALLOWLIST so
it does not import another module on every event; a test keeps the two equal.
"""

import http.client
import json
import os
import re
import subprocess
import threading
import time

ENV_ALLOWLIST = ("CLAUDE_CODE_SESSION_ID", "CLAUDE_PID", "HC_TERMINAL_ID", "CLAUDE_CODE_ENTRYPOINT")
CLAUDE_COMMS = {"claude"}
AGENT_HOST_COMMS = {"grok", "codex", "agy", "antigravity"}
WALK_BUDGET_S = 0.3
HC_TIMEOUT_S = 0.2

LAUNCH_PATH = "/api/monitor/launch"
POST_CONNECT_TIMEOUT_S = 0.75
POST_JOIN_S = 1.5

_PID_RE = re.compile(r"[1-9][0-9]{0,9}")
_PPID_RE = re.compile(r"[0-9]{1,10}")


def run_cmd(argv, timeout):
    """stdout of argv when it exits 0 within timeout seconds, else None."""
    try:
        done = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    except Exception:
        return None
    return done.stdout if done.returncode == 0 else None


def _parse_ps(out):
    """(ppid, comm basename) from one `ps -o ppid=,comm=` line, else None."""
    if not isinstance(out, str):
        return None
    parts = out.strip().split(None, 1)
    if len(parts) != 2 or not _PPID_RE.fullmatch(parts[0]):
        return None
    comm = os.path.basename(parts[1].strip())
    return (int(parts[0]), comm) if comm else None


def process_chain(start_pid, run=None, deadline_s=WALK_BUDGET_S, max_hops=12, clock=time.monotonic):
    """(ancestors nearest first as (pid, comm basename), complete). Starts at
    start_pid itself. complete only when the walk reached pid <= 1; a failed
    or garbled ps, a repeated pid, max_hops entries or no time left stop it
    incomplete. Each ps gets only the time left of deadline_s."""
    if run is None:
        run = run_cmd
    chain, seen = [], set()
    pid = start_pid
    start = clock()
    while True:
        if pid <= 1:
            return chain, bool(chain)  # an empty walk proves nothing
        if pid in seen or len(chain) >= max_hops:
            return chain, False
        left = deadline_s - (clock() - start)
        if left <= 0:
            return chain, False
        try:
            parsed = _parse_ps(run(["ps", "-o", "ppid=,comm=", "-p", str(pid)], left))
        except Exception:
            parsed = None
        if parsed is None:
            return chain, False
        seen.add(pid)
        chain.append((pid, parsed[1]))
        pid = parsed[0]


def find_claude_ancestor(chain, self_pid):
    """Nearest claude in chain other than the claude hosting this hook. The
    host is skipped only when it is self_pid and no agent host (grok, codex,
    ...) sits below it: then CLAUDE_PID was inherited and names an ancestor."""
    saw_agent_host = False
    skipped_self = False
    for pid, comm in chain:
        if comm in AGENT_HOST_COMMS:
            saw_agent_host = True
        if comm not in CLAUDE_COMMS:
            continue
        if self_pid is not None and pid == self_pid and not saw_agent_host and not skipped_self:
            skipped_self = True
            continue  # the claude process hosting this hook
        return pid
    return None


def owns_terminal(chain, complete):
    """True when the walk is complete and no agent host sits above the hook's own host."""
    if not complete:
        return False
    hosts = CLAUDE_COMMS | AGENT_HOST_COMMS
    return sum(1 for _pid, comm in chain if comm in hosts) <= 1


def hc_parent_terminal(terminal, run=None, timeout_s=HC_TIMEOUT_S):
    """`parent` of `hc get --json <terminal>` when it is a non-empty string, else None."""
    if run is None:
        run = run_cmd
    try:
        doc = json.loads(run(["hc", "get", "--json", terminal], timeout_s) or "")
    except Exception:
        return None
    parent = doc.get("parent") if isinstance(doc, dict) else None
    return parent if isinstance(parent, str) and parent else None


def _text(value):
    return value if isinstance(value, str) and value else None


def _pid(value):
    return int(value) if isinstance(value, str) and _PID_RE.fullmatch(value) else None


def collect_launch(env, *, now_ms, cwd, host, include_cwd=True, run=None, clock=time.monotonic):
    """LaunchInfo for this agent process: allowlisted env, the nearest claude
    ancestor, the owned Herdr terminal and its parent, host, cwd, started_at.
    Keys whose value is unknown are left out."""
    if run is None:
        run = run_cmd
    claude_pid = _pid(env.get("CLAUDE_PID"))
    chain, complete = process_chain(os.getppid(), run=run, clock=clock)
    terminal = _text(env.get("HC_TERMINAL_ID")) if owns_terminal(chain, complete) else None
    out = {
        "claude_code_session_id": _text(env.get("CLAUDE_CODE_SESSION_ID")),
        "claude_pid": claude_pid,
        "claude_ancestor_pid": find_claude_ancestor(chain, claude_pid),
        "hc_terminal_id": terminal,
        "hc_parent_terminal": hc_parent_terminal(terminal, run=run) if terminal else None,
        "entrypoint": _text(env.get("CLAUDE_CODE_ENTRYPOINT")),
        "host": _text(host),
        "cwd": _text(cwd) if include_cwd else None,
        "started_at": now_ms,
    }
    return {key: value for key, value in out.items() if value is not None}


def _ports():
    ports = []
    try:
        ports.append(int(os.environ.get("DOCKER_MONITOR_PORT", "3789")))
    except ValueError:
        pass
    ports.append(3000)
    return list(dict.fromkeys(ports))


def _post_one(port, body):
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=POST_CONNECT_TIMEOUT_S)
        try:
            conn.request("POST", LAUNCH_PATH, body=body, headers={"Content-Type": "application/json"})
            conn.getresponse().read()
        finally:
            conn.close()
    except Exception:
        pass


def post_launch(provider, session_id, launch):
    """POST {provider, session_id, launch} to every local tracker port. Each
    post runs in a daemon thread joined for at most POST_JOIN_S, so a hung
    resolver or server cannot hold the hook. Never raises."""
    try:
        body = json.dumps({"provider": provider, "session_id": session_id, "launch": launch})
        for port in _ports():
            worker = threading.Thread(target=_post_one, args=(port, body), daemon=True)
            worker.start()
            worker.join(POST_JOIN_S)
    except Exception:
        pass
