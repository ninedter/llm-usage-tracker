"""Codex SessionStart hook -> LLM Usage Tracker launch info (stdlib only).

Registered under SessionStart only. Only when the payload's source is
startup, resume or clear (never compact; a missing or unknown source is
skipped) it captures this Codex process's launch info once (allowlisted env,
bounded process walk, at most one `hc get`) and POSTs it to the local
tracker's /api/monitor/launch as {"provider": "openai", "session_id":
"codex:<session_id>", "launch": {...}}.

stdout stays empty (Codex may inject SessionStart stdout into the model's
context) and every path exits 0.

Installed as: python3 -I -S "<repo>/hooks/codex-telemetry-hook.py"
"""

import json
import os
import socket
import sys
import time

sys.dont_write_bytecode = True  # -I ignores PYTHONDONTWRITEBYTECODE; keep hooks/ free of __pycache__
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)  # -I leaves the script's directory off sys.path

try:
    import launch_info
except Exception:  # a broken checkout must not break Codex
    launch_info = None

PROVIDER = "openai"
SESSION_PREFIX = "codex:"  # sessionIdFor in src/lib/providers/codex-rollout.ts
CAPTURE_SOURCES = ("startup", "resume", "clear")  # one capture per process start; never compact


def _hostname():
    try:
        return socket.gethostname()
    except Exception:
        return None


def build_post(payload, env, now_ms):
    """The launch POST body for a Codex SessionStart payload, else None."""
    if launch_info is None or not isinstance(payload, dict):
        return None
    if payload.get("hook_event_name") != "SessionStart" or payload.get("source") not in CAPTURE_SOURCES:
        return None
    session_id = payload.get("session_id")
    if not isinstance(session_id, str) or not session_id:
        return None
    cwd = payload.get("cwd")
    launch = launch_info.collect_launch(env, now_ms=now_ms, cwd=cwd if isinstance(cwd, str) else None,
                                        host=_hostname())
    return {"provider": PROVIDER, "session_id": SESSION_PREFIX + session_id, "launch": launch}


def main():
    try:
        now_ms = time.time_ns() // 1_000_000
        post = build_post(json.load(sys.stdin), os.environ, now_ms)
        if post is not None:
            launch_info.post_launch(**post)
    except BaseException:  # noqa: BLE001 - nothing may reach Codex: no output, exit 0
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
