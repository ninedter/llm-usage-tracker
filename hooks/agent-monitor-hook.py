#!/usr/bin/env python3 -S
"""Claude Code hook -> LLM Usage Tracker. One process per event: parse stdin,
discover listening tracker instances, POST to each. Never blocks Claude Code:
every failure path exits 0 fast. -S skips site-packages for ~2-3x faster start."""
import http.client
import json
import math
import os
import re
import socket
import sys
import threading
import time


PORT_FILE = os.path.expanduser(
    "~/Library/Application Support/llm-usage-tracker/server-port"
)


def read_candidate_ports():
    """Yield (port, from_file) pairs. from_file marks the server-port entry:
    it is the least trustworthy candidate — a leftover from the retired
    desktop build, which could leave it pointing at an orphaned server that
    accepts TCP but never answers HTTP, so it gets a shorter timeout and stale-file cleanup below."""
    ports = []
    try:
        with open(PORT_FILE) as f:
            ports.append((int(f.read().strip()), True))
    except (OSError, ValueError):
        pass
    ports.append((int(os.environ.get("DOCKER_MONITOR_PORT", "3789")), False))
    ports.append((3000, False))
    seen, out = set(), []
    for p, from_file in ports:
        if p not in seen:
            seen.add(p)
            out.append((p, from_file))
    return out


def post_json(host, port, path, body, timeout, use_https=False):
    conn_cls = http.client.HTTPSConnection if use_https else http.client.HTTPConnection
    conn = conn_cls(host, port, timeout=timeout)
    try:
        conn.request(
            "POST", path, body=body, headers={"Content-Type": "application/json"}
        )
        conn.getresponse().read()
    finally:
        conn.close()


def post_bounded(fn, args, deadline_s):
    """Run a network post with a hard wall-clock bound. http.client's timeout
    doesn't cover DNS resolution (getaddrinfo), which can hang on a flaky
    resolver — and PreToolUse hooks block Claude Code's tool call while we
    wait. A daemon thread dies with the process, so we exit on deadline no
    matter what the resolver is doing."""
    t = threading.Thread(target=fn, args=args, daemon=True)
    t.start()
    t.join(deadline_s)


DROP_FIELDS = {"session-owner", "session_context", "instructions", "wireToolInputs"}
ENV_ALLOWLIST = {
    "CLAUDE_CODE_SESSION_ID", "CLAUDE_PID", "HC_TERMINAL_ID", "CLAUDE_CODE_ENTRYPOINT",
}
ENV_FIELDS = {"env", "environment", "envVars"}

# Bounds on the hook's work. Previews keep at most 2,000 characters, so each
# string is cut to MAX_STRING_CHARS (2,000 plus room for the longest pattern
# span) before masking: a secret that straddles the cut lies past character
# 2,000 and is dropped anyway. A payload over MAX_STDIN_BYTES is skipped whole,
# never cut, so no truncated, unmasked payload is ever stored.
MAX_STDIN_BYTES = 8 * 1024 * 1024
MAX_STRING_CHARS = 4096
MAX_JSON_TEXT_CHARS = 65536
MAX_DEPTH = 64

try:
    with open(os.path.join(os.path.dirname(__file__), "secret-patterns.json"), encoding="utf-8") as f:
        SECRET_PATTERNS = tuple(
            (re.compile(rule["pattern"], re.ASCII | (re.I if "i" in rule["flags"] else 0)),
             re.sub(r"\$(\d+)", lambda m: r"\g<" + m[1] + ">", rule["replacement"]))
            for rule in json.load(f)
        )
except (OSError, ValueError, KeyError, TypeError, re.error):
    SECRET_PATTERNS = ()


def mask_secrets(text):
    if not SECRET_PATTERNS:
        raise ValueError("Secret patterns unavailable")
    for pattern, replacement in SECRET_PATTERNS:
        text = pattern.sub(replacement, text)
    return text


def parse_json_text(text):
    """The dict or list a string of JSON text holds, else None."""
    if len(text) > MAX_JSON_TEXT_CHARS or text.strip()[:1] not in ("{", "["):
        return None
    try:
        parsed = json.loads(text)
    except (ValueError, RecursionError):
        return None
    return parsed if isinstance(parsed, (dict, list)) else None


def is_credential_field(key, text):
    """Match credential assignments whose names and values are separate JSON fields."""
    return mask_secrets(json.dumps(key) + ":" + json.dumps(text)) == "[REDACTED]"


def js_string(scalar):
    """The scalar as JavaScript's String() spells it, for the keyed probe."""
    if isinstance(scalar, bool):
        return "true" if scalar else "false"
    if isinstance(scalar, float):
        if math.isnan(scalar):
            return "NaN"
        if math.isinf(scalar):
            return "Infinity" if scalar > 0 else "-Infinity"
        if scalar.is_integer() and abs(scalar) < 1e21:
            return str(int(scalar))
    return repr(scalar)


def redact_value(value, key=None, depth=0):
    if depth >= MAX_DEPTH:
        return None
    if isinstance(value, str):
        cut = value[:MAX_STRING_CHARS]
        if key is not None and is_credential_field(key, cut):
            return "[REDACTED]"
        parsed = parse_json_text(value)
        if parsed is not None:
            # JSON carried as text gets the same field drops, env allowlist and
            # key-aware masking as structured JSON, then the text pass.
            text = json.dumps(redact_value(parsed, key, depth), separators=(",", ":"), ensure_ascii=False)
            return mask_secrets(text[:MAX_STRING_CHARS])
        return mask_secrets(cut)
    # bool is an int subclass; js_string spells it true/false like the TypeScript side.
    if isinstance(value, (bool, int, float)):
        return "[REDACTED]" if key is not None and is_credential_field(key, js_string(value)) else value
    if isinstance(value, list):
        return [redact_value(item, None, depth + 1) for item in value]
    if isinstance(value, dict):
        return {
            mask_secrets(name[:MAX_STRING_CHARS]): redact_value(item, name, depth + 1)
            for name, item in value.items()
            if name not in DROP_FIELDS and (key not in ENV_FIELDS or name in ENV_ALLOWLIST)
        }
    return value


def preview(value):
    return (value if isinstance(value, str) else json.dumps(value, ensure_ascii=False))[:2000]


def short_str(value, limit):
    """value when it is a non-empty str of at most `limit` characters, else None."""
    return value if isinstance(value, str) and 0 < len(value) <= limit else None


def build_body(d):
    if not SECRET_PATTERNS:
        return None
    d = redact_value(d)
    hook_type = os.environ.get("CLAUDE_HOOK_TYPE", "unknown")
    session_id = d.get("session_id", d.get("agent_id", "unknown"))
    cwd = d.get("cwd", "")
    project = os.path.basename(cwd) if cwd else ""
    entrypoint = mask_secrets(os.environ.get("CLAUDE_CODE_ENTRYPOINT", "unknown"))
    tool_name = d.get("tool_name", "")
    tool_input = d.get("tool_input", {})
    # Claude Code sends the tool output as tool_response; tool_result is the older key.
    tool_result = d.get("tool_response", d.get("tool_result", ""))
    tool_outcome = None

    files = []
    if isinstance(tool_input, dict):
        for k in ("file_path", "path", "command", "pattern"):
            v = tool_input.get(k, "")
            if v and "/" in str(v):
                files.append(str(v))

    event_type = ""
    summary = ""
    content = ""
    launch = None

    if hook_type == "PreToolUse":
        event_type = "tool_call"
        desc = (
            tool_input.get("description", tool_input.get("command", ""))
            if isinstance(tool_input, dict)
            else ""
        )
        summary = str(desc)
        content = preview(tool_input) if tool_input else ""
        if tool_name in ("Agent", "Task"):
            sub_desc = tool_input.get("description", "") if isinstance(tool_input, dict) else ""
            sub_type = tool_input.get("subagent_type", "agent") if isinstance(tool_input, dict) else "agent"
            event_type = "subagent_start"
            summary = f"Subagent ({sub_type}): {sub_desc}"

    elif hook_type == "PostToolUse":
        event_type = "tool_result"
        desc = (
            tool_input.get("description", tool_input.get("command", ""))
            if isinstance(tool_input, dict)
            else ""
        )
        summary = str(desc)
        content = preview(tool_result)
        tool_response = d.get("tool_response")
        if isinstance(tool_response, dict) and tool_response.get("interrupted") is True:
            tool_outcome = "cancelled"

    elif hook_type == "Stop":
        event_type = "stop"
        stop_reason = d.get("stop_reason", "")
        summary = (
            f"Agent stopped — {stop_reason}"
            if stop_reason
            else "Agent stopped — waiting for user input"
        )
        content = preview(str(stop_reason)) if stop_reason else ""

    elif hook_type == "SubagentStop":
        event_type = "subagent_stop"
        sub_desc = tool_input.get("description", "") if isinstance(tool_input, dict) else ""
        sub_type = tool_input.get("subagent_type", "agent") if isinstance(tool_input, dict) else "agent"
        summary = f"Subagent finished ({sub_type}): {sub_desc}"
        content = preview(tool_result)

    elif hook_type == "SessionStart":
        event_type = "session_start"
        summary = f"Session started in {project}" if project else "Session started"
        content = preview(
            {
                "cwd": cwd,
                "entrypoint": entrypoint,
                "permission_mode": d.get("permission_mode", ""),
            }
        )
        # Only a new session id (startup, clear) or a new process (resume) is one capture.
        if d.get("source") in ("startup", "resume", "clear"):
            try:
                sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
                import launch_info
                launch = launch_info.collect_launch(
                    os.environ,
                    now_ms=int(time.time() * 1000),
                    cwd=cwd or None,
                    host=socket.gethostname(),
                )
            except Exception:
                # A failed capture must still deliver the session_start event.
                launch = None

    elif hook_type == "SessionEnd":
        event_type = "session_end"
        summary = f"Session ended in {project}" if project else "Session ended"
        content = ""

    elif hook_type == "Notification":
        event_type = "notification"
        message = d.get("message", d.get("notification", d.get("tool_result", "")))
        if isinstance(message, (dict, list)):
            message = json.dumps(message, ensure_ascii=False)
        else:
            message = str(message)
        keywords = ["compact", "compress", "context reduced", "compaction", "context window"]
        if any(kw in message.lower() for kw in keywords):
            event_type = "compaction"
            summary = "Context compaction detected"
        else:
            summary = message
        content = preview(message)

    else:
        masked_type = mask_secrets(hook_type)
        event_type = masked_type.lower()
        summary = f"Hook event: {masked_type}"
        content = preview(d)

    body = {
        "agent_id": session_id,
        "session_id": session_id,
        "event_type": event_type,
        "tool_name": tool_name,
        "summary": summary[:200],
        "content": content,
        "files_affected": files,
        "agent_project": project,
        "agent_entrypoint": entrypoint,
        "agent_cwd": cwd,
    }
    # Claude ids for exact subagent naming and instant transcript tailing; each
    # key is sent only when the payload carries a usable value. The payload's
    # agent_id is the subagent the hook fired in (absent in the main agent).
    caller_agent_id = short_str(d.get("agent_id"), 128)
    extras = {
        "tool_use_id": short_str(d.get("tool_use_id"), 128),
        "transcript_path": short_str(d.get("transcript_path"), 1024),
        "caller_agent_id": caller_agent_id if caller_agent_id != session_id else None,
        "tool_outcome": tool_outcome,
    }
    body.update((k, v) for k, v in extras.items() if v is not None)
    if launch is not None:
        body["launch"] = launch
    return body


def read_payload(stream):
    """The parsed hook payload, or None when it is over MAX_STDIN_BYTES."""
    raw = stream.read(MAX_STDIN_BYTES + 1)
    if len(raw) > MAX_STDIN_BYTES:
        # Drain the rest without keeping it, so the writer never sees a closed pipe.
        while stream.read(1024 * 1024):
            pass
        return None
    return json.loads(raw)


def main():
    try:
        d = read_payload(sys.stdin.buffer)
    except Exception:
        return
    if d is None:
        return
    event = build_body(d)
    if event is None:
        return
    body = json.dumps(event)

    override = os.environ.get("MONITOR_URL")
    if override:
        # Explicit override — single target, parse host:port from the URL.
        # No /api/health pre-check: we just attempt the POST directly (see
        # agent-monitor-hook.py's header note in task-12-report.md for why).
        # Use HTTPS when the URL scheme says so (e.g. Cloudflare tunnels) so
        # the hooks_cloud example in claude-hooks-config.json keeps working —
        # plain HTTPConnection cannot speak TLS.
        from urllib.parse import urlparse

        u = urlparse(override)
        if u.hostname:
            use_https = u.scheme == "https"
            port = u.port or (443 if use_https else 80)
            try:
                def _post():
                    post_json(u.hostname, port, "/api/monitor/events", body, 5, use_https=use_https)
                post_bounded(_post, (), 6.0)
            except Exception:
                pass
        return

    for port, from_file in read_candidate_ports():
        # Post to EVERY listening instance — otherwise whichever instance is
        # open steals the events and the other's history has gaps. A refused
        # connection fails in ~1ms; only a listening-but-slow server costs time.
        # The port-file entry gets a much smaller budget: a healthy embedded
        # server on localhost answers in ~10ms, while a wedged orphan (stale
        # file after an unclean Electron exit) eats the whole timeout on
        # every single hook event.
        try:
            post_json("127.0.0.1", port, "/api/monitor/events", body,
                      0.75 if from_file else 3)
        except ConnectionRefusedError:
            if from_file:
                # Nothing listens there at all. The file is definitely stale —
                # Electron writes it only after its server passes /api/live —
                # so remove it instead of paying this path on every event.
                try:
                    os.unlink(PORT_FILE)
                except OSError:
                    pass
        except Exception:
            pass


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
    sys.exit(0)
