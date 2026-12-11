#!/usr/bin/env python3
"""Antigravity PreInvocation/PostInvocation hook -> per-model-call durations.

Register this one script for both documented Antigravity hook events
(https://antigravity.google/docs/hooks); the payloads look the same, so the
event comes from the single argument, ``pre`` or ``post``:

    python3 -I -S "/abs/path/hooks/antigravity-invocation.py" pre
    python3 -I -S "/abs/path/hooks/antigravity-invocation.py" post

Every run reads the event JSON from stdin, then prints the neutral ``{}`` and
exits 0, even when monitoring fails. It never injects steps, terminates, or
blocks the agent. Of the payload it reads only conversationId, invocationNum,
initialNumSteps and modelName. Prompts and transcript, workspace or artifact
paths are never stored.

A PreInvocation is matched to the PostInvocation with the same
(conversationId, invocationNum). initialNumSteps tells apart invocations that
reuse an invocationNum, and it must match when both sides carry it. The full
rules for duplicates, replays, orphans and expiry are in apply_event and
hooks/ANTIGRAVITY.md. The pair key is an HMAC under a random
per-install salt, so the conversation UUID never reaches disk, and neither
does a plain hash of it. Pending pairs live in the private
ANTIGRAVITY_STATE_DIR (default ~/.llm-usage-tracker/antigravity-state). The
sanitized export is ANTIGRAVITY_USAGE_DIR/invocations.json (default
~/.llm-usage-tracker/antigravity), replaced atomically with mode 0644:

    {"version": 1, "calls": [{"model": str | null,
                              "completedAt": "YYYY-MM-DDTHH:MM:SS.mmmZ",
                              "durationMs": int >= 0}, ...]}

Every parsed event also replaces ANTIGRAVITY_USAGE_DIR/live.json (0644), the
live view for the tracker's monitor: calls in flight (a PreInvocation without
its PostInvocation yet, shown for at most 15 minutes) and calls completed in
the last 10 minutes. Each carries an opaque per-call id and an opaque session
id, both HMACs under the same per-install salt, so neither reveals or can be
matched to the conversation UUID:

    {"version": 1, "updatedAt": iso, "activeTtlMs": 900000,
     "active": [{"id": hex16, "session": hex16 | null, "model": str | null,
                 "startedAt": iso, "expiresAt": iso}, ...],
     "recent": [{"id": hex16, "session": hex16 | null, "model": str | null,
                 "startedAt": iso, "completedAt": iso}, ...]}

A completed call keeps the id it had while in flight. Each identified call
also has a durable current record at calls/hook/<session>/<id>.jsonl.

invocations.json holds up to 100 completed calls, newest first. durationMs is wall-clock
time. The pre side is stamped as late as possible, just before this hook
saves state and exits, because the host waits for a PreInvocation hook before
calling the model. The post side is stamped as early as possible, before any
imports. The figure is the model call plus the host spawning the post hook
and that hook's interpreter start-up: about 30-45 ms on a Mac.
"""

from __future__ import annotations

import time

STARTED_NS = time.time_ns()  # post stamp: taken before the imports below load

import contextlib  # noqa: E402
import hashlib
import hmac
import json
import os
import re
import secrets
import stat
import sys
import tempfile
from datetime import datetime, timezone

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None
try:
    import msvcrt
except ImportError:  # POSIX
    msvcrt = None

VERSION = 1
MAX_STDIN_BYTES = 16 * 1024 * 1024  # lastUserInput can be large; never parse more
MAX_STATE_BYTES = 4 * 1024 * 1024
MAX_CALLS = 100
MAX_PENDING = 256
MAX_LAUNCHES = 256
MAX_DONE = 1024
PENDING_TTL_NS = 3600 * 10**9  # a PostInvocation later than this stays unmatched
DONE_TTL_NS = 24 * 3600 * 10**9  # how long completed pairs suppress replays
LOCK_TIMEOUT_S = 2.0  # drop the event rather than stall the agent
MAX_COUNT = 10**12  # invocationNum, initialNumSteps, durationMs
MAX_NS = 2**63 - 1
MAX_ID_LEN = 256
KEY_RE = re.compile(r"[0-9a-f]{32}\Z")
SALT_RE = re.compile(r"[0-9a-f]{64}\Z")
# Must start alphanumeric, so "/Users/..." or "~/..." can never pass as a model.
MODEL_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9 ._:/@()+\-]{0,127}\Z")
EVENTS = {"pre": "pre", "preinvocation": "pre", "post": "post", "postinvocation": "post"}
STATE_FILE = "state.json"
LOCK_FILE = "state.lock"
TRANSITION_FILE = "transition.json"
EXPORT_FILE = "invocations.json"
LIVE_FILE = "live.json"
LAUNCH_FILE = "launches.json"
ACTIVE_TTL_NS = 15 * 60 * 10**9  # an unmatched pre counts as in flight for at most this long
RECENT_NS = 10 * 60 * 10**9  # completed calls kept in live.json
CLOCK_SKEW_NS = 60 * 10**9
HEX16_RE = re.compile(r"[0-9a-f]{16}\Z")


# --- input -----------------------------------------------------------------

def is_count(value: object, maximum: int = MAX_COUNT) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= maximum


def is_ns(value: object) -> bool:
    """A stored epoch-nanosecond timestamp (int64 range, like time.time_ns())."""
    return is_count(value, MAX_NS)


def clean_model(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    value = value.strip()
    return value if MODEL_RE.match(value) else None


def parse_payload(raw: bytes):
    """Return (conversationId, invocationNum, initialNumSteps, model), or None if malformed."""
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    conversation = data.get("conversationId")
    if not isinstance(conversation, str) or not conversation.strip() or len(conversation) > MAX_ID_LEN:
        return None
    invocation = data.get("invocationNum")
    if not is_count(invocation):
        return None
    steps = data.get("initialNumSteps")
    if steps is not None and not is_count(steps):
        return None
    return conversation, invocation, steps, clean_model(data.get("modelName"))


def read_stdin() -> bytes | None:
    stream = getattr(sys.stdin, "buffer", None)
    if stream is None:
        return None
    chunks, size = [], 0
    while True:
        chunk = stream.read(1 << 20)
        if not chunk:
            break
        size += len(chunk)
        if size <= MAX_STDIN_BYTES:
            chunks.append(chunk)
        else:
            chunks = []  # keep draining so the host never hits a broken pipe
    return None if size > MAX_STDIN_BYTES else b"".join(chunks)


# --- paths -----------------------------------------------------------------

def configured_dir(env_name: str, leaf: str) -> str:
    raw = os.environ.get(env_name)
    path = os.path.expanduser(raw) if raw else os.path.join(os.path.expanduser("~"), ".llm-usage-tracker", leaf)
    if not os.path.isabs(path):  # also catches an unset HOME ("~" stays relative)
        raise ValueError(env_name + " must be an absolute path")
    return os.path.realpath(path)


def state_exposed(state_dir: str, usage_dir: str) -> bool:
    """True if private state would sit at or below the shared export directory."""
    a, b = os.path.normcase(state_dir), os.path.normcase(usage_dir)
    if a == b or a.startswith(b.rstrip(os.sep) + os.sep):
        return True
    if not os.path.isdir(usage_dir):
        return False
    current = state_dir  # catch aliases such as a case-insensitive volume
    while True:
        with contextlib.suppress(OSError):
            if os.path.samefile(current, usage_dir):
                return True
        parent = os.path.dirname(current)
        if parent == current:
            return False
        current = parent


@contextlib.contextmanager
def locked(path: str):
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    fd = os.open(path, flags, 0o600)
    try:
        deadline = time.monotonic() + LOCK_TIMEOUT_S
        while True:
            try:
                if fcntl is not None:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                else:
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise TimeoutError("state lock busy") from None
                time.sleep(0.01)
        try:
            yield
        finally:
            if fcntl is None:
                with contextlib.suppress(OSError):
                    msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    finally:
        os.close(fd)  # closing also releases the flock


def sync_directory(directory: str) -> None:
    if os.name == "posix":
        fd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def make_directory(directory: str, mode: int = 0o755) -> None:
    """Persist new path components before committing records beneath them."""
    if os.path.isdir(directory):
        return
    parent = os.path.dirname(directory)
    make_directory(parent)
    try:
        os.mkdir(directory, mode)
    except FileExistsError:
        if not os.path.isdir(directory):
            raise
    sync_directory(parent)


def atomic_write(path: str, doc: dict, mode: int) -> None:
    """Write via a fresh temp file in the same directory, then rename it over
    path. Readers never see a partial document. Only our own temp file gets
    a mode; existing directories and files are never chmod-ed."""
    fd, tmp = tempfile.mkstemp(prefix="." + os.path.basename(path) + ".", suffix=".tmp", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            if hasattr(os, "fchmod"):
                os.fchmod(handle.fileno(), mode)
            else:
                os.chmod(tmp, mode)
            json.dump(doc, handle, separators=(",", ":"))
            if os.fspath(path).endswith(".jsonl"):
                handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
        sync_directory(os.path.dirname(path))
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


# --- state -----------------------------------------------------------------

def fresh_state() -> dict:
    return {"version": VERSION, "salt": secrets.token_hex(32), "pending": {}, "done": {}, "calls": [],
            "launches": {}, "launches_dirty": False}


def optional_count(value: object) -> int | None:
    return value if is_count(value) else None


def read_json(path: str) -> dict:
    with open(path, "rb") as handle:
        data = handle.read(MAX_STATE_BYTES + 1)
    if len(data) > MAX_STATE_BYTES:
        raise OSError("private document too large")
    return json.loads(data)


def valid_salt(raw) -> bool:
    return isinstance(raw, dict) and isinstance(raw.get("salt"), str) and bool(SALT_RE.fullmatch(raw["salt"]))


def valid_launch(entry) -> bool:
    if not isinstance(entry, dict) or not is_count(entry.get("started_at"), 2**53 - 1):
        return False
    for key, value in entry.items():
        if key in ("claude_pid", "claude_ancestor_pid"):
            if not is_count(value):
                return False
        elif key != "started_at" and (key not in ("claude_code_session_id", "hc_terminal_id",
                                                  "hc_parent_terminal", "entrypoint", "host")
                                      or not isinstance(value, str)):
            return False
    return True


def collect_new_launch(path: str, conversation: str) -> dict | None:
    """Read the atomic snapshot without the lock. Only the locked check commits a capture."""
    try:
        raw = read_json(path)
    except (FileNotFoundError, UnicodeDecodeError, ValueError):
        raw = None  # the locked reader will initialize state
    except OSError:
        return None  # skip capture; the locked reader handles an unreadable checkpoint
    if valid_salt(raw):
        entries = raw.get("launches")
        if isinstance(entries, dict) and valid_launch(entries.get(session_id(raw["salt"], conversation))):
            return None
    try:
        import socket
        directory = os.path.dirname(os.path.abspath(__file__))
        if sys.path[:1] != [directory]:  # isolated Python excludes the script directory
            sys.path.insert(0, directory)
        from launch_info import collect_launch
        return collect_launch(os.environ, now_ms=time.time_ns() // 10**6, cwd=None,
                              host=socket.gethostname(), include_cwd=False)
    except Exception:
        return None


def read_or_initialize_state(path: str) -> dict:
    """Caller holds state.lock. Only replace missing state or a readable, lost salt."""
    try:
        raw = read_json(path)
    except FileNotFoundError:
        raw = None
    except (UnicodeDecodeError, ValueError):
        raw = None
    if valid_salt(raw):
        return raw
    state = fresh_state()
    if isinstance(raw, dict):
        state["calls"] = normalized_state({**state, "calls": raw.get("calls")})["calls"]
    atomic_write(path, state, 0o600)
    return state


def normalized_state(raw: dict) -> dict:
    state = {"version": VERSION, "salt": raw["salt"], "pending": {}, "done": {}, "calls": [],
             "launches": {}, "launches_dirty": raw.get("launches_dirty") is True}
    launches = raw.get("launches")
    if isinstance(launches, dict):
        state["launches"] = {key: entry for key, entry in launches.items()
                             if isinstance(key, str) and HEX16_RE.fullmatch(key) and valid_launch(entry)}
        cap_launches(state["launches"])
        if len(state["launches"]) != len(launches):
            state["launches_dirty"] = True
    if raw.get("hookSeeded") is True:
        state["hookSeeded"] = True
    calls = raw.get("calls")
    for call in calls if isinstance(calls, list) else []:
        if isinstance(call, dict) and is_ns(call.get("c")) and is_count(call.get("d")):
            kept = {"c": call["c"], "d": call["d"], "m": clean_model(call.get("m"))}
            for field in ("q", "i"):  # optional: absent in state written by older versions
                if isinstance(call.get(field), str) and HEX16_RE.match(call[field]):
                    kept[field] = call[field]
            if is_ns(call.get("b")) and call["b"] <= call["c"]:  # exact start, so live.json matches the in-flight stamp
                kept["b"] = call["b"]
            state["calls"].append(kept)
    for name in ("pending", "done"):
        entries = raw.get(name)
        for key, entry in entries.items() if isinstance(entries, dict) else ():
            if isinstance(key, str) and KEY_RE.match(key) and isinstance(entry, dict) and is_ns(entry.get("t")):
                kept = {"t": entry["t"], "s": optional_count(entry.get("s"))}
                if name == "pending":
                    kept["m"] = clean_model(entry.get("m"))
                    if isinstance(entry.get("q"), str) and HEX16_RE.match(entry["q"]):
                        kept["q"] = entry["q"]
                state[name][key] = kept
    return state


def cap_launches(launches: dict) -> None:
    excess = len(launches) - MAX_LAUNCHES
    if excess > 0:
        for key in sorted(launches, key=lambda k: launches[k]["started_at"])[:excess]:
            del launches[key]


def pair_key(salt: str, conversation: str, invocation: int) -> str:
    message = conversation.encode("utf-8", "surrogatepass") + b"\0" + str(invocation).encode("ascii")
    return hmac.new(bytes.fromhex(salt), message, hashlib.sha256).hexdigest()[:32]


def digest16(salt: str, label: str, *parts: object) -> str:
    message = "\0".join([label, *(str(part) for part in parts)]).encode("utf-8", "surrogatepass")
    return hmac.new(bytes.fromhex(salt), message, hashlib.sha256).hexdigest()[:16]


def session_id(salt: str, conversation: str) -> str:
    """Opaque, salted id for one conversation: equal across its calls, unlinkable to the UUID."""
    return digest16(salt, "session", conversation)


def call_id(salt: str, key: str, started_ns: int) -> str:
    """Opaque id for one invocation, the same while in flight and once completed."""
    return digest16(salt, "call", key, started_ns)


def newest(entries: dict, ttl_ns: int, limit: int, now_ns: int) -> dict:
    live = [(k, v) for k, v in entries.items() if abs(now_ns - v["t"]) <= ttl_ns]
    live.sort(key=lambda item: item[1]["t"], reverse=True)
    return dict(live[:limit])


def same_invocation(stored: int | None, steps: int | None) -> bool:
    """initialNumSteps tells apart invocations that share an invocationNum.
    If either side omits it, the two can't be told apart, so they count as
    the same invocation."""
    return stored is None or steps is None or stored == steps


def apply_event(state: dict, event: str, fields, now_ns: int) -> dict | None:
    """Fold one event into state. Return the observation for an accepted start or completion."""
    conversation, invocation, steps, model = fields
    state["pending"] = newest(state["pending"], PENDING_TTL_NS, MAX_PENDING, now_ns)
    state["done"] = newest(state["done"], DONE_TTL_NS, MAX_DONE, now_ns)
    pending, done = state["pending"], state["done"]
    key = pair_key(state["salt"], conversation, invocation)

    if event == "pre":
        completed = done.get(key)
        if completed is not None and same_invocation(completed["s"], steps):
            return None  # replayed PreInvocation of a pair already completed
        opened = pending.get(key)
        if opened is not None and same_invocation(opened["s"], steps):
            return None  # duplicate PreInvocation: the earliest start wins
        # Otherwise this is a new invocation. A different initialNumSteps under
        # the same key means invocationNum restarted, and it replaces any
        # orphaned pre whose post never came.
        done.pop(key, None)
        pending[key] = {"t": now_ns, "s": steps, "m": model, "q": session_id(state["salt"], conversation)}
        state["pending"] = newest(pending, PENDING_TTL_NS, MAX_PENDING, now_ns)
        return pending_record(state["salt"], key, pending[key])

    opened = pending.get(key)
    if opened is None:
        return None  # unmatched, expired, or a replayed PostInvocation
    if not same_invocation(opened["s"], steps):
        return None  # a late post for an orphaned pre a newer one replaced
    del pending[key]
    done[key] = {"t": now_ns, "s": opened["s"]}
    state["done"] = newest(done, DONE_TTL_NS, MAX_DONE, now_ns)
    elapsed = now_ns - opened["t"]
    if elapsed < 0:
        return None  # wall clock stepped backwards: no trustworthy duration
    call = {
        "c": now_ns, "d": elapsed // 1_000_000, "m": model or opened["m"],
        "q": opened.get("q") or session_id(state["salt"], conversation),
        "i": call_id(state["salt"], key, opened["t"]), "b": opened["t"],
    }
    calls = [call] + state["calls"]
    calls.sort(key=lambda call: call["c"], reverse=True)  # stable: ties keep newest first
    state["calls"] = calls[:MAX_CALLS]
    return completed_record(state["salt"], call)


# --- export ----------------------------------------------------------------

def iso_utc(ns: int) -> str:
    seconds, remainder = divmod(ns, 10**9)
    instant = datetime.fromtimestamp(seconds, timezone.utc).replace(microsecond=remainder // 1000)
    return instant.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def export_doc(calls: list) -> dict:
    return {
        "version": VERSION,
        "calls": [{"model": call["m"], "completedAt": iso_utc(call["c"]), "durationMs": call["d"]} for call in calls],
    }


def live_doc(state: dict, now_ns: int) -> dict:
    """The monitor's view: in-flight calls (bounded by ACTIVE_TTL_NS) and recent completions."""
    active = []
    for key, entry in state["pending"].items():
        age = now_ns - entry["t"]
        if -CLOCK_SKEW_NS <= age <= ACTIVE_TTL_NS:
            active.append({
                "id": call_id(state["salt"], key, entry["t"]), "session": entry.get("q"), "model": entry["m"],
                "startedAt": iso_utc(entry["t"]), "expiresAt": iso_utc(entry["t"] + ACTIVE_TTL_NS),
            })
    active.sort(key=lambda item: item["startedAt"], reverse=True)
    recent = []
    for call in state["calls"]:
        age = now_ns - call["c"]
        if -CLOCK_SKEW_NS <= age <= RECENT_NS and call["c"] >= call["d"] * 1_000_000:
            recent.append({
                # Calls recorded by an older version have no id; derive a stable one.
                "id": call.get("i") or digest16(state["salt"], "legacy-call", call["c"], call["d"]),
                "session": call.get("q"), "model": call["m"],
                "startedAt": iso_utc(call.get("b", call["c"] - call["d"] * 1_000_000)), "completedAt": iso_utc(call["c"]),
            })
    return {
        "version": VERSION, "updatedAt": iso_utc(now_ns), "activeTtlMs": ACTIVE_TTL_NS // 1_000_000,
        "active": active[:MAX_PENDING], "recent": recent[:MAX_CALLS],
    }


def pending_record(salt: str, key: str, entry: dict, origin: str = "live") -> dict:
    return {"v": 1, "t": "hook", "s": entry.get("q"), "id": call_id(salt, key, entry["t"]),
            "model": entry["m"], "b": entry["t"] // 1_000_000, "c": None, "d": None, "origin": origin}


def completed_record(salt: str, call: dict, origin: str = "live") -> dict:
    end, duration = call["c"], call["d"]
    return {"v": 1, "t": "hook", "s": call.get("q"),
            "id": call.get("i") or digest16(salt, "legacy-call", end, duration),
            "model": call["m"], "b": call.get("b", end - duration * 1_000_000) // 1_000_000,
            "c": end // 1_000_000, "d": duration, "origin": origin}


def append_call_notice(usage_dir: str, record: dict, raw: bytes) -> None:
    """Append one path-and-digest notice while the caller holds the state lock."""
    relpath = f"calls/hook/{record['s']}/{record['id']}.jsonl"
    line = f"{relpath} {hashlib.sha256(raw).hexdigest()}\n".encode("ascii")
    directory = os.path.join(usage_dir, "calls")
    make_directory(directory)
    path = os.path.join(directory, "hook.index")
    flags = os.O_RDWR | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    fd = os.open(path, flags, 0o644)
    try:
        if hasattr(os, "fchmod"):
            os.fchmod(fd, 0o644)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            return
        os.lseek(fd, 0, os.SEEK_SET)
        existing = os.read(fd, info.st_size) if info.st_size else b""
        if line[:-1] in existing.splitlines():
            return
        payload = line if existing else b"gen " + secrets.token_hex(32).encode("ascii") + b"\n" + line
        if existing and not existing.endswith(b"\n"):
            payload = b"\n" + payload
        os.write(fd, payload)
        os.fsync(fd)
    finally:
        os.close(fd)
    sync_directory(directory)


def publish_record(usage_dir: str, record: dict) -> None:
    if not all(isinstance(record.get(k), str) and HEX16_RE.fullmatch(record[k]) for k in ("s", "id")):
        raise ValueError("invalid observation identity")
    directory = os.path.join(usage_dir, "calls", "hook", record["s"])
    make_directory(directory)
    path = os.path.join(directory, record["id"] + ".jsonl")
    atomic_write(path, record, 0o644)
    with open(path, "rb") as handle:
        raw = handle.read()
    append_call_notice(usage_dir, record, raw)


def publish_snapshots(usage_dir: str, state: dict, now_ns: int, event: str, completed: bool) -> None:
    make_directory(usage_dir)
    export_path = os.path.join(usage_dir, EXPORT_FILE)
    if event == "post" and (completed or (state["calls"] and not os.path.exists(export_path))):
        atomic_write(export_path, export_doc(state["calls"]), 0o644)
    atomic_write(os.path.join(usage_dir, LIVE_FILE), live_doc(state, now_ns), 0o644)


def finish_transition(state_dir: str, usage_dir: str, prepared: dict) -> None:
    record, state = prepared["record"], prepared["state"]
    publish_record(usage_dir, record)
    atomic_write(os.path.join(state_dir, STATE_FILE), state, 0o600)
    event = "pre" if record["c"] is None else "post"
    publish_snapshots(usage_dir, state, prepared["now"], event, event == "post")
    os.unlink(os.path.join(state_dir, TRANSITION_FILE))


def handle(event: str, raw: bytes, now_ns: int | None = None) -> None:
    """Record one event. If now_ns is None, the clock is read under the lock."""
    fields = parse_payload(raw)
    if fields is None:
        return
    state_dir = configured_dir("ANTIGRAVITY_STATE_DIR", "antigravity-state")
    usage_dir = configured_dir("ANTIGRAVITY_USAGE_DIR", "antigravity")
    if state_exposed(state_dir, usage_dir) or state_exposed(usage_dir, state_dir):
        raise ValueError("state and usage directories must be separate")
    make_directory(state_dir, 0o700)
    state_path = os.path.join(state_dir, STATE_FILE)
    launch_path = os.path.join(usage_dir, LAUNCH_FILE)
    launch = collect_new_launch(state_path, fields[0]) if event == "pre" else None
    with locked(os.path.join(state_dir, LOCK_FILE)):
        state = normalized_state(read_or_initialize_state(state_path))
        transition_path = os.path.join(state_dir, TRANSITION_FILE)
        try:
            prepared = read_json(transition_path)
        except FileNotFoundError:
            prepared = None
        if prepared is not None:
            finish_transition(state_dir, usage_dir, prepared)
            state = normalized_state(prepared["state"])  # also accepts a pre-upgrade transition

        if launch is not None:
            session = session_id(state["salt"], fields[0])
            if session not in state["launches"]:
                state["launches"][session] = launch
                cap_launches(state["launches"])
                state["launches_dirty"] = True

        # Migrate before apply_event prunes old entries or evicts a ring member.
        if not state.get("hookSeeded"):
            if os.path.exists(launch_path):
                state["launches_dirty"] = True  # replace any snapshot under a lost salt
            for key, entry in state["pending"].items():
                if entry.get("q"):
                    publish_record(usage_dir, pending_record(state["salt"], key, entry, origin="backfill"))
            for call in state["calls"]:
                if call.get("q"):
                    publish_record(usage_dir, completed_record(state["salt"], call, origin="backfill"))
            state["hookSeeded"] = True

        if state["launches"] and not state["launches_dirty"] and not os.path.exists(launch_path):
            state["launches_dirty"] = True
        if now_ns is None:
            now_ns = time.time_ns()
        record = apply_event(state, event, fields, now_ns)
        if record is not None:
            prepared = {"state": state, "record": record, "now": now_ns}
            atomic_write(transition_path, prepared, 0o600)
            finish_transition(state_dir, usage_dir, prepared)
        else:
            atomic_write(state_path, state, 0o600)
            publish_snapshots(usage_dir, state, now_ns, event, False)

        # Save the dirty flag with the call first. Either event can retry this export.
        try:
            if state["launches_dirty"]:
                atomic_write(launch_path, {"version": VERSION, "sessions": state["launches"]}, 0o644)
                state["launches_dirty"] = False
                atomic_write(state_path, state, 0o600)
        except Exception:
            pass


def main(argv: list | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    try:
        event = EVENTS.get(args[0].lower()) if len(args) == 1 else None
        raw = read_stdin()
        if event is not None and raw is not None:
            # The model call starts once this pre hook exits, so stamp pre late
            # (under the lock). It ended before this post hook launched, so
            # stamp post at process start.
            handle(event, raw, STARTED_NS if event == "post" else None)
    except BaseException as exc:  # monitoring must never surface to the agent
        if os.environ.get("ANTIGRAVITY_HOOK_DEBUG") == "1":
            with contextlib.suppress(Exception):
                sys.stderr.write("antigravity-invocation: " + type(exc).__name__ + "\n")
    finally:
        with contextlib.suppress(Exception):
            sys.stdout.write("{}\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
