#!/usr/bin/env python3
"""Local-only usage bridge for Google Antigravity.

The collector reads:

* ``conversation_summaries.db`` (App, IDE and CLI): only the conversation id,
  step count and last-modified time columns. Titles, previews, workspaces and
  the protobuf summary blob are never selected.
* CLI ``transcript_full.jsonl`` planner rows, projected to masked per-call
  records under ``calls/planner/<s16>/<step>.jsonl``. Reply and tool previews
  older than 30 days are cleared in place. Raw conversation ids are not
  written into published names or record bodies. Each replacement appends a
  metadata-only notice (relative path and SHA-256 of the exact bytes) to
  ``calls/planner-live.index`` or ``calls/planner-backfill.index``.
* The documented CLI ``statusLine`` JSON payload on stdin. A payload with the
  full last-call token tuple and a context window size also publishes a
  context observation under ``calls/context/<s16>/<observedMs>.jsonl`` with a
  notice in ``calls/context.index``.
* Its own private ledger and the private calls checkpoint.

Published output (``ANTIGRAVITY_USAGE_DIR``) is sanitized JSON snapshots plus
those per-call records. The tracker hub may read them over a read-only mount.
Private state (``ANTIGRAVITY_STATE_DIR``) holds the ledger and the calls
checkpoint. It must never be mounted or published, and the collector refuses
to run when the two directories overlap.

Runs on the system Python 3.9+ standard library.
"""

from __future__ import annotations

import argparse
import errno
import hashlib
import hmac
import importlib.util
import json
import os
import re
import secrets
import shutil
import sqlite3
import stat
import sys
import tempfile
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCHEMA_VERSION = 1
# (public surface name, folder under ~/.gemini)
SURFACES = (("app", "antigravity"), ("ide", "antigravity-ide"), ("cli", "antigravity-cli"))
APP_NAMES = tuple(folder for _, folder in SURFACES)
MAX_STEPS = 10**12
MAX_TOKENS = 10**12
MAX_COST_USD = 10**6
MAX_QUOTAS = 64
MAX_STDIN_BYTES = 1_000_000
DAILY_DAYS = 90
MAX_MODELS = 32
MAX_DAY_MODELS = 12
SEEN_TUPLES = 32
SNAPSHOT_ATTEMPTS = 3
PUBLIC_DIR_MODE = 0o755
PUBLIC_FILE_MODE = 0o644
PRIVATE_DIR_MODE = 0o700
PRIVATE_FILE_MODE = 0o600
MODEL_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9 ._:/()+\-]{0,63}")
HEX16_RE = re.compile(r"[0-9a-f]{16}")
TOOL_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:\-]{0,127}")
STATUS_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._\-]{0,63}")
ISO_TIME_RE = re.compile(r"(\d{4}-\d{2}-\d{2})[ Tt](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|z|[+-]\d{2}:?\d{2})?")
EPOCH_UTC = datetime(1970, 1, 1, tzinfo=timezone.utc)
MAX_EPOCH_MS = 4_102_444_800_000  # 2100-01-01T00:00:00Z
PREVIEW_MAX_CHARS = 2000
PREVIEW_MAX_AGE_MS = 30 * 86_400_000
CALLS_MAX_BYTES = 1_048_576
CALLS_MAX_ENTRIES = 64
CALLS_MAX_LINE = 4 * 1024 * 1024
CALLS_POLL_SECONDS = 2.0
# Test seam: raised after a planner file is replaced and before the checkpoint
# row is saved, so a crash there republishes the same step instead of losing it.
_calls_after_publish = None
# Test seam: called after an expiry replacement is staged and before its age
# is compared again. Production leaves this unset.
_expire_before_replace = None
KNOWN_NON_PLANNER_TYPES = frozenset({"USER_INPUT", "GENERIC", "SYSTEM_MESSAGE"})
REJECTION_REASONS = frozenset({
    "invalid_row",
    "unknown_type",
    "invalid_session",
    "invalid_now",
    "invalid_step",
    "invalid_time",
    "invalid_model",
    "invalid_counter",
    "invalid_status",
    "invalid_content",
    "invalid_tool_calls",
    "invalid_tool",
    "other",
})
HOOK_MASKER_PATH = Path(__file__).resolve().parents[2] / "hooks" / "agent-monitor-hook.py"

Conversation = Tuple[int, float, Optional[str]]  # (steps, epoch seconds, normalized ISO)


class ConfigError(Exception):
    """Unsafe directory configuration. The message never contains paths."""


# --------------------------------------------------------------------------
# Paths and files
# --------------------------------------------------------------------------

def output_dir() -> Path:
    configured = os.environ.get("ANTIGRAVITY_USAGE_DIR")
    return Path(configured).expanduser() if configured else Path.home() / ".llm-usage-tracker" / "antigravity"


def state_dir() -> Path:
    configured = os.environ.get("ANTIGRAVITY_STATE_DIR")
    return Path(configured).expanduser() if configured else Path.home() / ".llm-usage-tracker" / "antigravity-state"


def gemini_dir() -> Path:
    configured = os.environ.get("ANTIGRAVITY_GEMINI_DIR")
    return Path(configured).expanduser() if configured else Path.home() / ".gemini"


def check_separation(published: Path, private: Path) -> None:
    a = published.expanduser().resolve()
    b = private.expanduser().resolve()
    if a == b or a in b.parents or b in a.parents:
        raise ConfigError("ANTIGRAVITY_STATE_DIR must not be inside, equal to, or a parent of ANTIGRAVITY_USAGE_DIR")


def ensure_dir(path: Path, leaf_mode: int, parent_mode: int = PUBLIC_DIR_MODE) -> None:
    """Create missing directories with explicit modes (not umask-dependent).

    Pre-existing directories are never chmod'ed: they may be arbitrary user
    choices. ``doctor`` explains when a pre-existing mode is too restrictive.
    """
    if path.is_dir():
        return
    missing: List[Path] = []
    cursor = path
    while not cursor.exists():
        missing.append(cursor)
        if cursor.parent == cursor:
            break
        cursor = cursor.parent
    for index, directory in enumerate(reversed(missing)):
        mode = leaf_mode if index == len(missing) - 1 else parent_mode
        try:
            os.mkdir(directory, mode)
        except FileExistsError:
            continue
        os.chmod(directory, mode)


def invocation_hook():
    path = Path(__file__).resolve().parents[2] / "hooks" / "antigravity-invocation.py"
    spec = importlib.util.spec_from_file_location("antigravity_invocation", path)
    if spec is None or spec.loader is None:
        raise ConfigError("cannot load invocation hook")
    hook = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hook)
    return hook


def invocation_salt() -> str:
    hook = invocation_hook()
    private = hook.configured_dir("ANTIGRAVITY_STATE_DIR", "antigravity-state")
    published = hook.configured_dir("ANTIGRAVITY_USAGE_DIR", "antigravity")
    check_separation(Path(published), Path(private))
    ensure_dir(Path(private), PRIVATE_DIR_MODE)
    with hook.locked(os.path.join(private, hook.LOCK_FILE)):
        return hook.read_or_initialize_state(os.path.join(private, hook.STATE_FILE))["salt"]


def now_iso(instant: Optional[float] = None) -> str:
    moment = datetime.fromtimestamp(time.time() if instant is None else instant, timezone.utc)
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def atomic_json(path: Path, value: Dict[str, Any]) -> None:
    """Atomically publish a world-readable JSON snapshot.

    mkstemp creates 0600 files; the hub container usually runs under a
    different UID, so the file is fchmod'ed to 0644 before the rename. Only
    sanitized aggregates are ever written through this function.
    """
    ensure_dir(path.parent, PUBLIC_DIR_MODE)
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(value, handle, separators=(",", ":"), sort_keys=True, allow_nan=False)
            handle.flush()
            os.fchmod(handle.fileno(), PUBLIC_FILE_MODE)
            os.fsync(handle.fileno())
        os.replace(name, path)
    except BaseException:
        try:
            os.unlink(name)
        except FileNotFoundError:
            pass
        raise


def parse_time(value: object) -> Tuple[float, Optional[str]]:
    if not isinstance(value, str) or not value or len(value) > 64:
        return (0.0, None)
    try:
        normalized = value.strip().replace("Z", "+00:00")
        instant = datetime.fromisoformat(normalized)
        if instant.tzinfo is None:
            instant = instant.replace(tzinfo=timezone.utc)
        instant = instant.astimezone(timezone.utc)
        return (instant.timestamp(), instant.isoformat(timespec="milliseconds").replace("+00:00", "Z"))
    except ValueError:
        pass
    # Antigravity writes Go-style timestamps with microseconds and "+00:00";
    # Python 3.9's fromisoformat needs exactly 3 or 6 fractional digits.
    match = re.fullmatch(r"(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?", value.strip())
    if not match:
        return (0.0, None)
    day, clock, fraction, zone = match.groups()
    micros = (fraction or "0")[:6].ljust(6, "0")
    zone = "+00:00" if zone in (None, "Z") else (zone if ":" in zone else zone[:3] + ":" + zone[3:])
    try:
        instant = datetime.fromisoformat(f"{day}T{clock}.{micros}{zone}").astimezone(timezone.utc)
    except ValueError:
        return (0.0, None)
    return (instant.timestamp(), instant.isoformat(timespec="milliseconds").replace("+00:00", "Z"))


def parse_time_ms(value: object) -> Optional[int]:
    if not isinstance(value, str) or not value or len(value) > 64 or "\n" in value or "\r" in value:
        return None
    match = ISO_TIME_RE.fullmatch(value.strip())
    if not match:
        return None
    day, clock, fraction, zone = match.groups()
    micros = (fraction or "0")[:6].ljust(6, "0")
    zone = "+00:00" if zone in (None, "Z", "z") else (zone if ":" in zone else zone[:3] + ":" + zone[3:])
    try:
        instant = datetime.fromisoformat(f"{day}T{clock}.{micros}{zone}").astimezone(timezone.utc)
    except ValueError:
        return None
    delta = instant - EPOCH_UTC
    ms = (delta.days * 86_400 + delta.seconds) * 1000 + delta.microseconds // 1000
    return ms if 0 < ms <= MAX_EPOCH_MS else None


def finite_number(value: object, minimum: float = 0, maximum: float = MAX_TOKENS) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    value = float(value)
    if value != value or not (minimum <= value <= maximum):
        return None
    return int(value) if value.is_integer() else value


def counter(value: object, maximum: int = MAX_TOKENS) -> Optional[int]:
    number = finite_number(value, 0, maximum)
    if number is None or number != int(number):
        return None
    return int(number)


def strict_counter(value: object, maximum: int = MAX_TOKENS) -> Optional[int]:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if 0 <= value <= maximum else None


def clean_model(value: object) -> Optional[str]:
    if not isinstance(value, str) or "\n" in value or "\r" in value:
        return None
    value = value.strip()
    return value if MODEL_PATTERN.fullmatch(value) else None


def clean_tool_name(value: object) -> Optional[str]:
    if not isinstance(value, str) or ".." in value:
        return None
    return value if TOOL_PATTERN.fullmatch(value) else None


def clean_status(value: object) -> Optional[str]:
    if not isinstance(value, str):
        return None
    return value if STATUS_PATTERN.fullmatch(value) else None


def local_day(instant: float) -> str:
    return datetime.fromtimestamp(instant).date().isoformat()


# --------------------------------------------------------------------------
# conversation_summaries.db — read-only, consistent
# --------------------------------------------------------------------------

def _fingerprint(db_path: Path) -> Tuple[Any, ...]:
    parts: List[Any] = []
    for candidate in (db_path, Path(f"{db_path}-wal")):
        try:
            info = candidate.stat()
            parts.append((info.st_size, info.st_mtime_ns, info.st_ino))
        except FileNotFoundError:
            parts.append(None)
    return tuple(parts)


def _query_summaries(connection: sqlite3.Connection) -> Optional[Dict[str, Conversation]]:
    """None means the database has no conversation_summaries table yet."""
    has_table = connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'"
    ).fetchone()
    if not has_table:
        return None
    output: Dict[str, Conversation] = {}
    for conversation_id, step_count, modified in connection.execute(
        "SELECT conversation_id, step_count, last_modified_time FROM conversation_summaries"
    ):
        if not isinstance(conversation_id, str) or not conversation_id or len(conversation_id) > 256:
            continue
        steps = step_count if isinstance(step_count, int) and 0 <= step_count <= MAX_STEPS else 0
        stamp, normalized = parse_time(modified)
        current = output.get(conversation_id)
        if current is None or stamp > current[1] or (stamp == current[1] and steps > current[0]):
            output[conversation_id] = (steps, stamp, normalized)
    return output


def _read_uri(uri: str) -> Optional[Dict[str, Conversation]]:
    connection = sqlite3.connect(uri, uri=True, timeout=0.25)
    try:
        connection.execute("PRAGMA query_only = 1")
        return _query_summaries(connection)
    finally:
        connection.close()


def _read_private_copy(db_path: Path, scratch_parent: Optional[Path]) -> Optional[Dict[str, Conversation]]:
    """Copy the database and its WAL into a private 0700 temp dir and read the copy.

    Used only when the WAL holds frames that a read-only open cannot replay
    (for example the live -shm cannot be opened). The copy is deleted at once.
    """
    if scratch_parent is not None:
        ensure_dir(scratch_parent, PRIVATE_DIR_MODE, PRIVATE_DIR_MODE)
    with tempfile.TemporaryDirectory(prefix="agsnap-", dir=str(scratch_parent) if scratch_parent else None) as scratch:
        copy = Path(scratch) / "summaries.db"
        shutil.copyfile(db_path, copy)
        wal = Path(f"{db_path}-wal")
        if wal.exists():
            shutil.copyfile(wal, Path(f"{copy}-wal"))
        connection = sqlite3.connect(str(copy), timeout=0.25)
        try:
            return _query_summaries(connection)
        finally:
            connection.close()


def read_summary_source(db_path: Path, scratch_parent: Optional[Path] = None) -> Tuple[str, Dict[str, Conversation], Optional[str]]:
    """Return (state, rows, method). state is "ok" | "empty" | "unreadable".

    Strategy, cheapest and least invasive first:
    1. No WAL or an empty WAL: ``immutable=1`` reads the main file only and
       creates no -shm/-wal sidecars. The file fingerprint must be unchanged
       after the read, otherwise a checkpoint raced us and we retry.
    2. Non-empty WAL and a live -shm (the app is running): ``mode=ro`` lets
       SQLite replay the WAL consistently under its own locking. (``mode=ro``
       fails with "unable to open database file" when the -shm cannot be
       opened, and ``immutable=1`` would silently ignore the WAL frames.)
    3. Otherwise: read a private copy of db + WAL, accepted only if the
       fingerprint is stable across the copy. We never create a -shm in the
       Antigravity folder ourselves.
    """
    try:
        if db_path.stat().st_size == 0:
            return ("empty", {}, None)
    except OSError:
        return ("unreadable", {}, None)
    shm = Path(f"{db_path}-shm")
    for _ in range(SNAPSHOT_ATTEMPTS):
        before = _fingerprint(db_path)
        wal_state = before[1]
        wal_has_frames = wal_state is not None and wal_state[0] > 0
        try:
            if not wal_has_frames:
                rows = _read_uri(db_path.resolve().as_uri() + "?immutable=1")
                method = "immutable"
            else:
                rows, method = None, "snapshot"
                if shm.exists():
                    try:
                        rows = _read_uri(db_path.resolve().as_uri() + "?mode=ro")
                        return ("empty", {}, "ro") if rows is None else ("ok", rows, "ro")
                    except sqlite3.Error:
                        pass
                rows = _read_private_copy(db_path, scratch_parent)
        except (sqlite3.Error, OSError):
            rows, method = None, "failed"
        if method != "failed" and _fingerprint(db_path) == before:
            return ("empty", {}, method) if rows is None else ("ok", rows, method)
        time.sleep(0.05)
    return ("unreadable", {}, None)


def read_summary_db(db_path: Path) -> Tuple[Dict[str, Conversation], List[str]]:
    """Back-compatible helper: rows plus warning codes."""
    state, rows, _ = read_summary_source(db_path)
    return rows, ([f"source_unreadable:{db_path.parent.name}"] if state == "unreadable" else [])


def collect_history(root: Optional[Path] = None, scratch_parent: Optional[Path] = None) -> Tuple[Dict[str, Any], Dict[str, Conversation]]:
    """Return (history.json payload, deduplicated conversations keyed by raw id).

    The raw ids never leave this process except as HMAC keys in the private
    ledger. An existing-but-uninitialised database (no schema yet, as a fresh
    IDE install leaves behind) is reported as "empty" and adds no warning.
    """
    base = root if root is not None else gemini_dir()
    conversations: Dict[str, Conversation] = {}
    surfaces: List[Dict[str, Any]] = []
    warnings: List[str] = []
    for surface, folder in SURFACES:
        candidate = base / folder / "conversation_summaries.db"
        if not candidate.is_file():
            continue
        state, rows, _ = read_summary_source(candidate, scratch_parent)
        if state == "unreadable":
            warnings.append(f"source_unreadable:{surface}")
        surfaces.append({
            "surface": surface,
            "state": state,
            "conversations": len(rows),
            "steps": sum(item[0] for item in rows.values()),
        })
        for conversation_id, item in rows.items():
            current = conversations.get(conversation_id)
            if current is None or item[1] > current[1] or (item[1] == current[1] and item[0] > current[0]):
                conversations[conversation_id] = item
    latest = max(conversations.values(), key=lambda item: item[1], default=(0, 0.0, None))
    result = {
        "conversations": len(conversations),
        "steps": sum(item[0] for item in conversations.values()),
        "lastActivity": latest[2],
        "observedAt": now_iso(),
        "warnings": warnings,
        "sources": sum(1 for item in surfaces if item["state"] == "ok"),
        "surfaces": surfaces,
    }
    return result, conversations


# --------------------------------------------------------------------------
# statusLine payload
# --------------------------------------------------------------------------

def quota_reset_time(value: object) -> Optional[str]:
    """Normalize a pool's ``reset_time``; the CLI's "no reset" sentinel becomes null.

    Pools without a reset window (observed on the ``3p-*`` pools) report the
    Unix epoch (with ``reset_in_seconds: 0``). Go's zero time is treated the
    same way. Any instant at or before the epoch is not a real reset.
    """
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if value != value or value <= 0 or value > 4102444800:  # NaN, sentinel, or after 2100
            return None
        return now_iso(float(value))
    stamp, normalized = parse_time(value)
    return normalized if normalized is not None and stamp > 0 else None


def quota_snapshot(raw: object) -> List[Dict[str, Any]]:
    """Keep exactly five fields per pool; real zeros and fractions are preserved."""
    if not isinstance(raw, dict):
        return []
    quotas: List[Dict[str, Any]] = []
    for name, source in raw.items():
        if len(quotas) >= MAX_QUOTAS:
            break
        if not isinstance(name, str) or not name or len(name) > 128 or not isinstance(source, dict):
            continue
        remaining_fraction = finite_number(source.get("remaining_fraction"), 0, 1)
        remaining_amount = finite_number(source.get("remaining_amount"))
        reset_time = quota_reset_time(source.get("reset_time"))
        quotas.append({
            "name": name,
            "remainingPercent": round(remaining_fraction * 100, 4) if remaining_fraction is not None else None,
            "remainingAmount": remaining_amount,
            "resetTime": reset_time,
            "disabled": source.get("disabled") is True,
        })
    return quotas


def _model_fields(data: Dict[str, Any]) -> Tuple[Optional[str], Optional[str]]:
    """(attribution key, display label). The id is stable; the label is for humans."""
    value = data.get("model")
    if isinstance(value, str):
        cleaned = clean_model(value)
        return cleaned, cleaned
    if not isinstance(value, dict):
        return None, None
    model_id = clean_model(value.get("id"))
    label = clean_model(value.get("display_name"))
    return model_id or label, label or model_id


def status_snapshot(payload: object) -> Dict[str, Any]:
    """session.json — unchanged public shape used by readAntigravityUsage()."""
    data = payload if isinstance(payload, dict) else {}
    _, label = _model_fields(data)
    context = data.get("context_window")
    context = context if isinstance(context, dict) else {}
    return {
        "model": label,
        "inputTokens": finite_number(context.get("total_input_tokens")),
        "outputTokens": finite_number(context.get("total_output_tokens")),
        "contextPercent": finite_number(context.get("used_percentage"), 0, 100),
        "quotas": quota_snapshot(data.get("quota")),
        "observedAt": now_iso(),
    }


def parse_statusline(payload: object) -> Dict[str, Any]:
    """Extract only the fields the ledger needs. The session id stays in memory."""
    data = payload if isinstance(payload, dict) else {}
    session_id = None
    for field in ("session_id", "conversation_id"):
        candidate = data.get(field)
        if isinstance(candidate, str) and 0 < len(candidate) <= 256:
            session_id = candidate
            break
    model, label = _model_fields(data)
    context = data.get("context_window")
    context = context if isinstance(context, dict) else {}
    total_in = counter(context.get("total_input_tokens"))
    total_out = counter(context.get("total_output_tokens"))
    usage = context.get("current_usage")
    last_call = None
    if isinstance(usage, dict):
        last_call = {
            "model": label,
            "inputTokens": counter(usage.get("input_tokens")),
            "outputTokens": counter(usage.get("output_tokens")),
            "cacheReadTokens": counter(usage.get("cache_read_input_tokens")),
            "cacheWriteTokens": counter(usage.get("cache_creation_input_tokens")),
        }
        if all(last_call[key] is None for key in ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens")):
            last_call = None
    used = finite_number(context.get("used_percentage"), 0, 100)
    size = counter(context.get("context_window_size"))
    cost = data.get("cost")
    estimated_cost = finite_number(cost.get("total_usd"), 0, MAX_COST_USD) if isinstance(cost, dict) else None
    return {
        "sessionId": session_id,
        "model": model,
        "totals": (total_in, total_out) if total_in is not None and total_out is not None else None,
        "lastCall": last_call,
        "context": {"usedPercent": used, "windowSize": size} if used is not None or size is not None else None,
        "estimatedCostUsd": estimated_cost,
    }


# --------------------------------------------------------------------------
# Planner call projection (host privacy boundary)
# --------------------------------------------------------------------------

_PLANNER_REJECTIONS: Dict[str, int] = {}
_masker_cache: Optional[Tuple[Path, Optional[Tuple[int, int, int, int]], Optional[Tuple[int, int, int, int]], Any]] = None


def _reject(reason: str) -> None:
    key = reason if reason in REJECTION_REASONS else "other"
    _PLANNER_REJECTIONS[key] = _PLANNER_REJECTIONS.get(key, 0) + 1


def planner_rejections() -> Dict[str, int]:
    return dict(_PLANNER_REJECTIONS)


def planner_rejection_total() -> int:
    return sum(_PLANNER_REJECTIONS.values())


def reset_planner_rejections() -> Dict[str, int]:
    snapshot = dict(_PLANNER_REJECTIONS)
    _PLANNER_REJECTIONS.clear()
    return snapshot


def reset_masker_cache() -> None:
    global _masker_cache
    _masker_cache = None


def _file_sig(path: Path) -> Optional[Tuple[int, int, int, int]]:
    try:
        info = path.stat()
        return (info.st_ino, info.st_size, info.st_mtime_ns, info.st_mode)
    except OSError:
        return None


def _load_hook_masker(hook_path: Path) -> Optional[Any]:
    """Path-load hooks/agent-monitor-hook.py and verify its Plan 1 patterns loaded.

    Fails closed (returns None) if the hook script or hooks/secret-patterns.json
    is missing, unreadable, invalid, or empty.
    """
    try:
        if not hook_path.is_file():
            return None
        spec = importlib.util.spec_from_file_location("_antigravity_hook_masker", str(hook_path))
        if spec is None or spec.loader is None:
            return None
        module = importlib.util.module_from_spec(spec)
        previous_no_bytecode = sys.dont_write_bytecode
        sys.dont_write_bytecode = True
        try:
            spec.loader.exec_module(module)
        finally:
            sys.dont_write_bytecode = previous_no_bytecode
        patterns = getattr(module, "SECRET_PATTERNS", None)
        if not patterns or not callable(getattr(module, "mask_secrets", None)) or not callable(getattr(module, "redact_value", None)):
            return None
        return module
    except Exception:
        return None


def _get_hook_masker() -> Optional[Any]:
    global _masker_cache
    target = HOOK_MASKER_PATH
    hook_sig = _file_sig(target)
    patterns_sig = _file_sig(target.parent / "secret-patterns.json")
    if _masker_cache is not None and _masker_cache[:3] == (target, hook_sig, patterns_sig):
        module = _masker_cache[3]
    else:
        module = _load_hook_masker(target) if hook_sig is not None and patterns_sig is not None else None
        _masker_cache = (target, hook_sig, patterns_sig, module)
    if module is None or not getattr(module, "SECRET_PATTERNS", None):
        return None
    return module


# Verified invoke_subagent child-conversation fields. Empty until a CLI or schema
# version, the exact nested path inside tool args, and evidence that the value is
# the resulting child conversation are recorded together. A UUID-shaped argument
# is not that evidence. Each entry is (version, tool, dotted path). Production
# writes no native edge (contract known gap).
VERIFIED_CHILD_FIELDS: Tuple[Tuple[str, str, str], ...] = ()


def _at_path(value: object, path: str) -> object:
    current = value
    for part in path.split("."):
        if not isinstance(current, dict) or part not in current:
            return None
        current = current[part]
    return current


def _identify_child(conversation: str) -> Optional[str]:
    """HMAC a conversation the way the hook ids a session. None when that cannot be done."""
    try:
        hook = invocation_hook()
        return hook.session_id(invocation_salt(), conversation)
    except (ConfigError, OSError, ValueError, TypeError, sqlite3.Error):
        return None


def project_child_evidence(
    tool_name: str,
    args: object,
    parent16: str,
    *,
    mappings: Optional[Tuple[Tuple[str, str, str], ...]] = None,
    identify: Optional[Any] = None,
) -> Optional[Dict[str, str]]:
    """Return ``{field, id}`` only for a verified ``invoke_subagent`` child.

    ``id`` is the hook's 16-hex session HMAC of the child conversation. The
    production mapping table is empty, so a UUID-shaped argument emits nothing.
    ``mappings`` and ``identify`` exist so a test can pin one synthetic path.
    """
    if tool_name != "invoke_subagent":
        return None
    if not isinstance(parent16, str) or HEX16_RE.fullmatch(parent16) is None:
        return None
    rules = VERIFIED_CHILD_FIELDS if mappings is None else mappings
    if not rules:
        return None
    identify_fn = _identify_child if identify is None else identify
    found: List[Tuple[str, str]] = []
    for version, tool, path in rules:
        if tool != tool_name or not isinstance(version, str) or version == "":
            continue
        if not isinstance(path, str) or path == "" or any(part == "" for part in path.split(".")):
            continue
        raw = _at_path(args, path)
        if not isinstance(raw, str) or raw == "" or raw.strip() != raw:
            continue
        try:
            child_id = identify_fn(raw)
        except (ConfigError, OSError, ValueError, TypeError, sqlite3.Error):
            return None
        if not isinstance(child_id, str) or HEX16_RE.fullmatch(child_id) is None:
            continue
        found.append((path, child_id))
    if len({child_id for _, child_id in found}) != 1:
        return None
    path, child_id = found[0]
    if child_id == parent16:
        return None
    return {"field": path, "id": child_id}


JSON_TEXT_MAX_CHARS = 65_536  # same bound as redact.ts and the Claude hook


def _parse_json_container(text: str) -> Optional[Any]:
    """The parsed dict or list when ``text`` is bounded JSON for one; else None."""
    if len(text) > JSON_TEXT_MAX_CHARS:
        return None
    trimmed = text.strip()
    if not trimmed.startswith(("{", "[")):
        return None
    try:
        parsed = json.loads(trimmed)
    except (ValueError, RecursionError):
        return None
    return parsed if isinstance(parsed, (dict, list)) else None


def _project_tool_args(args: object, masker: Optional[Any], allow_preview: bool) -> Tuple[Optional[str], Optional[int]]:
    if args is None:
        return None, None
    if isinstance(args, str):
        try:
            raw_bytes = len(args.encode("utf-8"))
        except UnicodeEncodeError:
            return None, None
        if not allow_preview or masker is None:
            return None, raw_bytes
        try:
            container = _parse_json_container(args)
            if container is None:
                return masker.mask_secrets(args)[:PREVIEW_MAX_CHARS], raw_bytes
            redacted = masker.redact_value(container)
            serialized = json.dumps(redacted, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            return serialized[:PREVIEW_MAX_CHARS], raw_bytes
        except (ValueError, TypeError, RecursionError):
            return None, raw_bytes
    try:
        original_json = json.dumps(args, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        raw_bytes = len(original_json.encode("utf-8"))
    except (TypeError, ValueError, RecursionError):
        return None, None
    if not allow_preview or masker is None:
        return None, raw_bytes
    try:
        redacted = masker.redact_value(json.loads(original_json))
        serialized = json.dumps(redacted, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        return serialized[:PREVIEW_MAX_CHARS], raw_bytes
    except (ValueError, TypeError, RecursionError):
        return None, raw_bytes


def planner_record(row: object, s16: str, now_ms: int) -> Optional[Dict[str, Any]]:
    """Project one Antigravity CLI PLANNER_RESPONSE transcript row to the wire v1 body.

    Masking, field dropping, environment allowlisting, 2,000-code-point capping,
    and 30-day preview expiry all happen here at the host privacy boundary.
    """
    if not isinstance(row, dict):
        _reject("invalid_row")
        return None
    row_type = row.get("type")
    if isinstance(row_type, str) and row_type in KNOWN_NON_PLANNER_TYPES:
        return None
    if row_type != "PLANNER_RESPONSE":
        _reject("unknown_type")
        return None
    if not isinstance(s16, str) or not HEX16_RE.fullmatch(s16):
        _reject("invalid_session")
        return None
    if isinstance(now_ms, bool) or not isinstance(now_ms, int) or now_ms < 0:
        _reject("invalid_now")
        return None
    step = strict_counter(row.get("step_index"), MAX_STEPS)
    if step is None:
        _reject("invalid_step")
        return None
    at_ms = parse_time_ms(row.get("created_at"))
    if at_ms is None:
        _reject("invalid_time")
        return None
    model = clean_model(row.get("model"))
    if model is None:
        _reject("invalid_model")
        return None

    counters: Dict[str, Optional[int]] = {}
    for source_key, wire_key in (
        ("input_tokens", "inputTokens"),
        ("output_tokens", "outputTokens"),
        ("cache_read_tokens", "cacheReadTokens"),
    ):
        raw_value = row.get(source_key)
        if raw_value is None:
            counters[wire_key] = None
        else:
            parsed = strict_counter(raw_value, MAX_TOKENS)
            if parsed is None:
                _reject("invalid_counter")
                return None
            counters[wire_key] = parsed

    raw_status = row.get("status")
    status: Optional[str] = None
    if raw_status is not None and raw_status != "":
        status = clean_status(raw_status)
        if status is None:
            _reject("invalid_status")

    masker = _get_hook_masker()
    allow_preview = (now_ms - at_ms) <= PREVIEW_MAX_AGE_MS and masker is not None

    reply: Optional[str] = None
    raw_content = row.get("content")
    if raw_content is not None:
        if isinstance(raw_content, str):
            if raw_content and allow_preview and masker is not None:
                try:
                    reply = masker.mask_secrets(raw_content)[:PREVIEW_MAX_CHARS]
                except (ValueError, TypeError, RecursionError):
                    reply = None
        else:
            _reject("invalid_content")

    tools: List[Dict[str, Any]] = []
    raw_tools = row.get("tool_calls")
    if raw_tools is not None:
        if not isinstance(raw_tools, list):
            _reject("invalid_tool_calls")
        else:
            for index, item in enumerate(raw_tools):
                if not isinstance(item, dict):
                    _reject("invalid_tool")
                    continue
                tool_name = clean_tool_name(item.get("name"))
                if tool_name is None:
                    _reject("invalid_tool")
                    continue
                input_preview, input_bytes = _project_tool_args(item.get("args"), masker, allow_preview)
                projected_tool: Dict[str, Any] = {
                    "i": index,
                    "name": tool_name,
                    "input": input_preview,
                    "inputBytes": input_bytes,
                    "result": None,
                    "resultBytes": None,
                }
                # Inline result text and a following GENERIC row are not a join.
                # A child link is added only when project_child_evidence accepts it.
                child = project_child_evidence(tool_name, item.get("args"), s16)
                if child is not None:
                    projected_tool["child"] = child
                tools.append(projected_tool)

    return {
        "v": SCHEMA_VERSION,
        "t": "planner",
        "s": s16,
        "step": step,
        "at": at_ms,
        "model": model,
        "status": status,
        "inputTokens": counters["inputTokens"],
        "outputTokens": counters["outputTokens"],
        "cacheReadTokens": counters["cacheReadTokens"],
        "reply": reply,
        "tools": tools,
    }


# --------------------------------------------------------------------------
# Private ledger
# --------------------------------------------------------------------------

LEDGER_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS conversations (
  key TEXT PRIMARY KEY, steps INTEGER NOT NULL, last_modified REAL NOT NULL);
CREATE TABLE IF NOT EXISTS step_daily (
  day TEXT NOT NULL, key TEXT NOT NULL,
  observed INTEGER NOT NULL DEFAULT 0, baseline INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, key));
CREATE TABLE IF NOT EXISTS cli_sessions (
  key TEXT PRIMARY KEY, model TEXT, input INTEGER NOT NULL, output INTEGER NOT NULL,
  seen TEXT NOT NULL, first_seen REAL NOT NULL, last_seen REAL NOT NULL);
CREATE TABLE IF NOT EXISTS token_daily (
  day TEXT NOT NULL, model TEXT NOT NULL, key TEXT NOT NULL,
  input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, model, key));
"""
QUALITY_KEYS = ("statuslinesProcessed", "duplicatesIgnored", "replaysIgnored", "resetsDetected", "untrackedPayloads")
UNATTRIBUTED = ""  # model column value for tokens that cannot be assigned to one model


class Ledger:
    """Idempotent accounting store. Lives only in the private state directory.

    Rollback-journal mode (no WAL) so it never needs -shm coherence, and every
    mutation runs in ``BEGIN IMMEDIATE`` so concurrent statusLine processes
    serialize instead of double counting.
    """

    def __init__(self, directory: Path, published: Optional[Path] = None) -> None:
        if published is not None:
            check_separation(published, directory)
        ensure_dir(directory, PRIVATE_DIR_MODE)
        self.path = directory / "ledger.db"
        if not self.path.exists():
            os.close(os.open(self.path, os.O_CREAT | os.O_RDWR, PRIVATE_FILE_MODE))
        self.db = sqlite3.connect(str(self.path), timeout=5.0, isolation_level=None)
        self.db.execute("PRAGMA journal_mode = DELETE")
        self.db.executescript(LEDGER_SCHEMA)
        self._secret: Optional[bytes] = None

    def close(self) -> None:
        self.db.close()

    def __enter__(self) -> "Ledger":
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    # -- helpers ---------------------------------------------------------
    def meta(self, key: str) -> Optional[str]:
        row = self.db.execute("SELECT v FROM meta WHERE k = ?", (key,)).fetchone()
        return row[0] if row else None

    def set_meta(self, key: str, value: str) -> None:
        self.db.execute("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", (key, value))

    def bump(self, key: str) -> None:
        self.set_meta(f"q:{key}", str(int(self.meta(f"q:{key}") or 0) + 1))

    def key(self, kind: str, raw_id: str) -> str:
        if self._secret is None:
            stored = self.meta("hmac_key")
            if stored is None:
                stored = secrets.token_hex(32)
                self.set_meta("hmac_key", stored)
            self._secret = bytes.fromhex(stored)
        return hmac.new(self._secret, f"{kind}\0{raw_id}".encode("utf-8"), hashlib.sha256).hexdigest()

    def begin(self) -> None:
        self.db.execute("BEGIN IMMEDIATE")

    def commit(self) -> None:
        self.db.execute("COMMIT")

    def rollback(self) -> None:
        if self.db.in_transaction:
            self.db.execute("ROLLBACK")

    # -- history -----------------------------------------------------------
    def record_history(self, conversations: Dict[str, Conversation], summary: Dict[str, Any], now: float) -> None:
        since_raw = self.meta("history_since")
        first_scan = since_raw is None
        since = now if first_scan else float(since_raw)
        if first_scan:
            self.set_meta("history_since", repr(now))
        for conversation_id, (steps, modified, _) in conversations.items():
            key = self.key("conversation", conversation_id)
            when = min(modified, now) if modified > 0 else now
            row = self.db.execute("SELECT steps FROM conversations WHERE key = ?", (key,)).fetchone()
            if row is None:
                # Pre-tracking work (first scan, or a source that just became
                # readable with old conversations) is a dated estimate.
                baseline = first_scan or when < since
                if steps > 0:
                    self._add_steps(local_day(when), key, 0 if baseline else steps, steps if baseline else 0)
                self.db.execute("INSERT INTO conversations (key, steps, last_modified) VALUES (?, ?, ?)", (key, steps, modified))
                continue
            previous = row[0]
            if steps > previous:
                self._add_steps(local_day(when), key, steps - previous, 0)
            if steps != previous:
                # A decrease (revert/truncation) moves the baseline without a negative delta.
                self.db.execute("UPDATE conversations SET steps = ?, last_modified = ? WHERE key = ?", (steps, modified, key))
        public_summary = {key: summary[key] for key in ("conversations", "steps", "lastActivity", "surfaces")}
        self.set_meta("history_summary", json.dumps(public_summary, sort_keys=True))
        self.set_meta("history_warnings", json.dumps(summary.get("warnings", [])))

    def _add_steps(self, day: str, key: str, observed: int, baseline: int) -> None:
        self.db.execute(
            "INSERT INTO step_daily (day, key, observed, baseline) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(day, key) DO UPDATE SET observed = observed + excluded.observed, baseline = baseline + excluded.baseline",
            (day, key, observed, baseline),
        )

    # -- CLI statusLine ------------------------------------------------------
    def record_statusline(self, parsed: Dict[str, Any], now: float) -> str:
        """Fold one statusLine observation into the ledger. Returns the outcome."""
        self.bump("statuslinesProcessed")
        self.set_meta("cli_last_observed", repr(now))
        if self.meta("cli_since") is None:
            self.set_meta("cli_since", repr(now))
        outcome = self._record_counters(parsed, now)
        if outcome != "replay":
            # A recognised stale replay must not overwrite newer last-call data.
            if parsed["lastCall"] is not None:
                self.set_meta("last_call", json.dumps(dict(parsed["lastCall"], observedAt=now_iso(now))))
            if parsed["context"] is not None:
                self.set_meta("context", json.dumps(dict(parsed["context"], observedAt=now_iso(now))))
            self._record_cost(parsed)
        return outcome

    def next_context(self, parsed: Dict[str, Any], now: float) -> Optional[Dict[str, Any]]:
        """The context observation to publish for this payload, or None.

        Only a session with a model, the full fresh/output/cache-read tuple and a
        positive window qualifies. An observation identical to the session's
        previous one is dropped. ``prev`` is that previous observation's time.
        Call ``remember_context`` once the observation is published.
        """
        session, model, last, context = parsed["sessionId"], parsed["model"], parsed["lastCall"], parsed["context"]
        if session is None or model is None or not isinstance(last, dict) or not isinstance(context, dict):
            return None
        tokens = [last.get(key) for key in ("inputTokens", "outputTokens", "cacheReadTokens")]
        window = context.get("windowSize")
        if any(value is None for value in tokens) or not isinstance(window, int) or isinstance(window, bool) or window <= 0:
            return None
        at = int(round(now * 1000))
        signature = [model, *tokens, window]
        try:
            stored = json.loads(self.meta(f"context:{self.key('cli-session', session)}") or "null")
        except ValueError:
            stored = None
        prev = stored.get("at") if isinstance(stored, dict) else None
        if not isinstance(prev, int) or isinstance(prev, bool):
            prev = None
        if isinstance(stored, dict) and stored.get("sig") == signature:
            return None
        if prev is not None and prev >= at:
            return None
        return {"v": 1, "t": "context", "at": at, "prev": prev, "model": model, "inputTokens": tokens[0],
                "outputTokens": tokens[1], "cacheReadTokens": tokens[2], "windowSize": window}

    def remember_context(self, session: str, observation: Dict[str, Any]) -> None:
        signature = [observation["model"], observation["inputTokens"], observation["outputTokens"],
                     observation["cacheReadTokens"], observation["windowSize"]]
        self.set_meta(f"context:{self.key('cli-session', session)}", json.dumps({"at": observation["at"], "sig": signature}))

    def _record_cost(self, parsed: Dict[str, Any]) -> None:
        """Keep the CLI's own cost estimate for the latest session only.

        A new session without a reported estimate clears it; a payload of the
        same session that momentarily omits ``cost`` keeps the last value.
        """
        if parsed["sessionId"] is None:
            return
        key = self.key("cli-session", parsed["sessionId"])
        value = parsed["estimatedCostUsd"]
        try:
            stored = json.loads(self.meta("estimated_cost") or "null")
        except ValueError:
            stored = None
        same_session = isinstance(stored, dict) and stored.get("key") == key
        if value is not None or not same_session:
            self.set_meta("estimated_cost", json.dumps({"key": key, "value": value}))

    def _record_counters(self, parsed: Dict[str, Any], now: float) -> str:
        if parsed["sessionId"] is None or parsed["totals"] is None:
            self.bump("untrackedPayloads")
            return "untracked"
        key = self.key("cli-session", parsed["sessionId"])
        total_in, total_out = parsed["totals"]
        model = parsed["model"]
        signature = f"{total_in}:{total_out}"
        row = self.db.execute("SELECT model, input, output, seen FROM cli_sessions WHERE key = ?", (key,)).fetchone()
        if row is None:
            # First sight of a session. Tokens it already carries were spent
            # before we were watching, possibly on several models: never
            # attribute them to the current one.
            if total_in or total_out:
                self._add_tokens(local_day(now), UNATTRIBUTED, key, total_in, total_out)
            self.db.execute(
                "INSERT INTO cli_sessions (key, model, input, output, seen, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (key, model, total_in, total_out, json.dumps([signature]), now, now),
            )
            return "first"
        previous_model, previous_in, previous_out, seen_raw = row
        try:
            seen = [item for item in json.loads(seen_raw) if isinstance(item, str)]
        except ValueError:
            seen = []
        if (total_in, total_out) == (previous_in, previous_out):
            # Repeated statusLine: no tokens were spent in between, so the
            # current model is a safe start for the next interval.
            self.bump("duplicatesIgnored")
            self.db.execute("UPDATE cli_sessions SET model = ?, last_seen = ? WHERE key = ?", (model, now, key))
            return "duplicate"
        if signature in seen:
            self.bump("replaysIgnored")
            return "replay"
        if total_in >= previous_in and total_out >= previous_out:
            delta_in, delta_out, outcome = total_in - previous_in, total_out - previous_out, "delta"
        else:
            # Any decrease of a cumulative counter means it restarted from 0.
            self.bump("resetsDetected")
            delta_in, delta_out, outcome = total_in, total_out, "reset"
        # Attribute only when the interval started and ended on the same model.
        attributed = model if model is not None and model == previous_model else UNATTRIBUTED
        self._add_tokens(local_day(now), attributed, key, delta_in, delta_out)
        seen = (seen + [signature])[-SEEN_TUPLES:]
        self.db.execute(
            "UPDATE cli_sessions SET model = ?, input = ?, output = ?, seen = ?, last_seen = ? WHERE key = ?",
            (model, total_in, total_out, json.dumps(seen), now, key),
        )
        return outcome

    def _add_tokens(self, day: str, model: str, key: str, input_tokens: int, output_tokens: int) -> None:
        if not input_tokens and not output_tokens:
            return
        self.db.execute(
            "INSERT INTO token_daily (day, model, key, input, output) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(day, model, key) DO UPDATE SET input = input + excluded.input, output = output + excluded.output",
            (day, model, key, input_tokens, output_tokens),
        )

    # -- public analytics ----------------------------------------------------
    def analytics(self, now: float) -> Dict[str, Any]:
        warnings: List[str] = []
        history_warnings = self.meta("history_warnings")
        if history_warnings:
            warnings.extend(code for code in json.loads(history_warnings) if isinstance(code, str))
        return {
            "schemaVersion": SCHEMA_VERSION,
            "generatedAt": now_iso(now),
            "dayBoundary": "host-local",
            "history": self._history_section(self._cutoff("step_daily")),
            "cli": self._cli_section(self._cutoff("token_daily"), warnings),
            "warnings": sorted(set(warnings)),
        }

    def _cutoff(self, table: str) -> str:
        """The DAILY_DAYS window ends at the table's latest recorded day, not today.

        Imported baseline history can be months old; anchoring to "now" would
        export an empty series. The window stays bounded either way.
        """
        assert table in ("step_daily", "token_daily")
        latest = self.db.execute(f"SELECT MAX(day) FROM {table}").fetchone()[0]
        if latest is None:
            return "9999-12-31"
        return (date.fromisoformat(latest) - timedelta(days=DAILY_DAYS - 1)).isoformat()

    def _history_section(self, cutoff: str) -> Optional[Dict[str, Any]]:
        summary_raw = self.meta("history_summary")
        if summary_raw is None:
            return None
        summary = json.loads(summary_raw)
        since = self.meta("history_since")
        daily = [
            {"date": day, "observedSteps": observed, "baselineSteps": baseline, "activeConversations": active}
            for day, observed, baseline, active in self.db.execute(
                "SELECT day, SUM(observed), SUM(baseline), COUNT(*) FROM step_daily WHERE day >= ? "
                "GROUP BY day ORDER BY day", (cutoff,))
        ]
        return {
            "trackingSince": now_iso(float(since)) if since else None,
            "lastActivity": summary.get("lastActivity"),
            "conversations": summary.get("conversations", 0),
            "steps": summary.get("steps", 0),
            "surfaces": summary.get("surfaces", []),
            "daily": daily,
        }

    def _cli_section(self, cutoff: str, warnings: List[str]) -> Optional[Dict[str, Any]]:
        since = self.meta("cli_since")
        if since is None:
            return None
        totals = self.db.execute("SELECT COALESCE(SUM(input), 0), COALESCE(SUM(output), 0) FROM token_daily").fetchone()
        unattributed = self.db.execute(
            "SELECT COALESCE(SUM(input), 0), COALESCE(SUM(output), 0) FROM token_daily WHERE model = ?", (UNATTRIBUTED,)
        ).fetchone()
        models = self.db.execute(
            "SELECT model, SUM(input), SUM(output), COUNT(DISTINCT key) FROM token_daily WHERE model != ? "
            "GROUP BY model ORDER BY SUM(input) + SUM(output) DESC, model LIMIT ?", (UNATTRIBUTED, MAX_MODELS + 1)
        ).fetchall()
        if len(models) > MAX_MODELS:
            warnings.append("models_truncated")
            models = models[:MAX_MODELS]
        days: Dict[str, Dict[str, Any]] = {}
        for day, model, input_tokens, output_tokens in self.db.execute(
            "SELECT day, model, SUM(input), SUM(output) FROM token_daily WHERE day >= ? GROUP BY day, model "
            "ORDER BY day, SUM(input) + SUM(output) DESC, model", (cutoff,)
        ):
            bucket = days.setdefault(day, {
                "date": day, "inputTokens": 0, "outputTokens": 0,
                "unattributed": {"inputTokens": 0, "outputTokens": 0}, "models": [],
            })
            bucket["inputTokens"] += input_tokens
            bucket["outputTokens"] += output_tokens
            if model == UNATTRIBUTED:
                bucket["unattributed"] = {"inputTokens": input_tokens, "outputTokens": output_tokens}
            elif len(bucket["models"]) < MAX_DAY_MODELS:
                bucket["models"].append({"model": model, "inputTokens": input_tokens, "outputTokens": output_tokens})
            else:
                warnings.append("models_truncated")
        last_call = self.meta("last_call")
        context = self.meta("context")
        try:
            cost_record = json.loads(self.meta("estimated_cost") or "null")
        except ValueError:
            cost_record = None
        cost = cost_record.get("value") if isinstance(cost_record, dict) else None
        if not isinstance(cost, (int, float)) or isinstance(cost, bool):
            cost = None
        last_observed = self.meta("cli_last_observed") or since
        return {
            "trackingSince": now_iso(float(since)),
            "lastObservedAt": now_iso(float(last_observed)),
            "sessions": self.db.execute("SELECT COUNT(*) FROM cli_sessions").fetchone()[0],
            "totals": {"inputTokens": totals[0], "outputTokens": totals[1]},
            "byModel": [
                {"model": model, "inputTokens": input_tokens, "outputTokens": output_tokens, "sessions": sessions}
                for model, input_tokens, output_tokens, sessions in models
            ],
            "unattributed": {"inputTokens": unattributed[0], "outputTokens": unattributed[1]},
            "daily": list(days.values()),
            "lastCall": json.loads(last_call) if last_call else None,
            "context": json.loads(context) if context else None,
            "estimatedCostUsd": cost,
            "quality": {key: int(self.meta(f"q:{key}") or 0) for key in QUALITY_KEYS},
        }

    def publish(self, directory: Path, now: float) -> Dict[str, Any]:
        result = self.analytics(now)
        atomic_json(directory / "analytics.json", result)
        return result


# --------------------------------------------------------------------------
# Planner transcript export (bounded, restartable)
# --------------------------------------------------------------------------

CALLS_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources (
  relpath TEXT PRIMARY KEY,
  dev INTEGER NOT NULL,
  ino INTEGER NOT NULL,
  size INTEGER NOT NULL,
  mtime_ns INTEGER NOT NULL,
  ctime_ns INTEGER NOT NULL,
  high_water INTEGER NOT NULL,
  discovered_after INTEGER NOT NULL,
  hist_pos INTEGER NOT NULL,
  hist_line INTEGER NOT NULL,
  hist_fill INTEGER NOT NULL,
  hist_skip INTEGER NOT NULL,
  hist_align INTEGER NOT NULL,
  live_pos INTEGER NOT NULL,
  live_line INTEGER NOT NULL,
  live_fill INTEGER NOT NULL,
  live_skip INTEGER NOT NULL,
  live_align INTEGER NOT NULL,
  tail_pos INTEGER NOT NULL,
  audit INTEGER NOT NULL,
  audit_bound INTEGER NOT NULL,
  audit_dev INTEGER NOT NULL,
  audit_ino INTEGER NOT NULL,
  audit_mtime_ns INTEGER NOT NULL,
  audit_ctime_ns INTEGER NOT NULL,
  queue_pos INTEGER NOT NULL,
  head64 BLOB,
  tail64 BLOB,
  nl_pos INTEGER NOT NULL,
  nl_count INTEGER NOT NULL,
  idle_size INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sources_queue ON sources(queue_pos, relpath);
CREATE TABLE IF NOT EXISTS export_deadlines (
  relpath TEXT PRIMARY KEY,
  deadline_ms INTEGER NOT NULL,
  rev TEXT NOT NULL,
  has_text INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS export_deadlines_due ON export_deadlines(has_text, deadline_ms);
"""

_SOURCE_FIELDS = (
    "relpath", "dev", "ino", "size", "mtime_ns", "ctime_ns", "high_water", "discovered_after",
    "hist_pos", "hist_line", "hist_fill", "hist_skip", "hist_align",
    "live_pos", "live_line", "live_fill", "live_skip", "live_align", "tail_pos",
    "audit", "audit_bound", "audit_dev", "audit_ino", "audit_mtime_ns", "audit_ctime_ns",
    "queue_pos", "head64", "tail64", "nl_pos", "nl_count", "idle_size",
)


def _component(name: str) -> bool:
    return bool(name) and name not in (".", "..") and "/" not in name and "\\" not in name and "\x00" not in name


def _birth_ns(info: os.stat_result) -> int:
    if hasattr(info, "st_birthtime_ns"):
        return int(info.st_birthtime_ns)
    if hasattr(info, "st_birthtime"):
        return int(float(info.st_birthtime) * 1_000_000_000)
    return int(info.st_ctime_ns)


def _meta_get(db: sqlite3.Connection, key: str) -> Optional[str]:
    row = db.execute("SELECT v FROM meta WHERE k = ?", (key,)).fetchone()
    return None if row is None else row[0]


def _meta_set(db: sqlite3.Connection, key: str, value: str) -> None:
    db.execute(
        "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        (key, value),
    )


def _calls_db(private: Path) -> sqlite3.Connection:
    ensure_dir(private, PRIVATE_DIR_MODE)
    path = private / "calls.db"
    flags = os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC
    if not path.exists():
        flags |= os.O_CREAT
    fd = os.open(path, flags, PRIVATE_FILE_MODE)
    try:
        os.fchmod(fd, PRIVATE_FILE_MODE)
    finally:
        os.close(fd)
    db = sqlite3.connect(str(path), timeout=5.0, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA journal_mode = DELETE")
    db.execute("PRAGMA busy_timeout = 5000")
    db.executescript(CALLS_SCHEMA)
    return db


class _CallsLock:
    def __init__(self, private: Path) -> None:
        import fcntl

        ensure_dir(private, PRIVATE_DIR_MODE)
        flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC
        self._fd = os.open(private / "calls.lock", flags, PRIVATE_FILE_MODE)
        self._fcntl = fcntl
        try:
            os.fchmod(self._fd, PRIVATE_FILE_MODE)
            fcntl.flock(self._fd, fcntl.LOCK_EX)
        except BaseException:
            os.close(self._fd)
            raise

    def close(self) -> None:
        try:
            self._fcntl.flock(self._fd, self._fcntl.LOCK_UN)
        finally:
            os.close(self._fd)


def _open_dir(parent: int, name: str) -> Optional[int]:
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        return os.open(name, flags, dir_fd=parent)
    except OSError:
        return None


def _brain_fd(gemini: Path) -> Optional[int]:
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        root = os.open(gemini, flags)
    except OSError:
        return None
    cli = _open_dir(root, "antigravity-cli")
    os.close(root)
    if cli is None:
        return None
    brain = _open_dir(cli, "brain")
    os.close(cli)
    return brain


def _open_transcript(brain: int, conversation: str) -> Optional[int]:
    if not _component(conversation):
        return None
    generated = _open_dir(brain, conversation)
    if generated is None:
        return None
    system = _open_dir(generated, ".system_generated")
    os.close(generated)
    if system is None:
        return None
    logs = _open_dir(system, "logs")
    os.close(system)
    if logs is None:
        return None
    try:
        return os.open("transcript_full.jsonl", os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=logs)
    except OSError:
        return None
    finally:
        os.close(logs)


def _list_conversations(brain: int) -> List[str]:
    names: List[str] = []
    with os.scandir(brain) as iterator:
        for entry in iterator:
            name = entry.name
            if not _component(name):
                continue
            try:
                info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISDIR(info.st_mode):
                names.append(name)
    return names


def _save_source(db: sqlite3.Connection, source: Dict[str, Any]) -> None:
    assignments = ", ".join(f"{field} = ?" for field in _SOURCE_FIELDS if field != "relpath")
    values = [source[field] for field in _SOURCE_FIELDS if field != "relpath"]
    values.append(source["relpath"])
    db.execute("BEGIN IMMEDIATE")
    try:
        db.execute(f"UPDATE sources SET {assignments} WHERE relpath = ?", values)
        db.execute("COMMIT")
    except BaseException:
        if db.in_transaction:
            db.execute("ROLLBACK")
        raise


def _insert_source(db: sqlite3.Connection, source: Dict[str, Any]) -> None:
    fields = ", ".join(_SOURCE_FIELDS)
    marks = ", ".join("?" for _ in _SOURCE_FIELDS)
    db.execute(
        f"INSERT OR IGNORE INTO sources ({fields}) VALUES ({marks})",
        [source[field] for field in _SOURCE_FIELDS],
    )


def _source_from_row(row: sqlite3.Row) -> Dict[str, Any]:
    return {field: row[field] for field in _SOURCE_FIELDS}


def _fresh_source(conversation: str, info: os.stat_result, cutover_ms: int, queue_pos: int) -> Dict[str, Any]:
    birth = _birth_ns(info)
    return {
        "relpath": conversation,
        "dev": int(info.st_dev),
        "ino": int(info.st_ino),
        "size": int(info.st_size),
        "mtime_ns": int(info.st_mtime_ns),
        "ctime_ns": int(info.st_ctime_ns),
        "high_water": int(info.st_size),
        "discovered_after": 1 if birth > cutover_ms * 1_000_000 else 0,
        "hist_pos": 0,
        "hist_line": 1,
        "hist_fill": 0,
        "hist_skip": 0,
        "hist_align": 1,
        "live_pos": int(info.st_size),
        "live_line": 1,
        "live_fill": int(info.st_size),
        "live_skip": 0,
        "live_align": 0,
        "tail_pos": int(info.st_size),
        "audit": 0,
        "audit_bound": 0,
        "audit_dev": 0,
        "audit_ino": 0,
        "audit_mtime_ns": 0,
        "audit_ctime_ns": 0,
        "queue_pos": queue_pos,
        "head64": None,
        "tail64": None,
        "nl_pos": 0,
        "nl_count": 0,
        "idle_size": -1,
    }


def _begin_audit(source: Dict[str, Any], info: os.stat_result) -> None:
    """Rescan from byte 0 up to a fixed bound. The origin watermark stays put."""
    source["audit"] = 1
    source["audit_bound"] = int(info.st_size)
    source["audit_dev"] = int(info.st_dev)
    source["audit_ino"] = int(info.st_ino)
    source["audit_mtime_ns"] = int(info.st_mtime_ns)
    source["audit_ctime_ns"] = int(info.st_ctime_ns)
    source["dev"] = int(info.st_dev)
    source["ino"] = int(info.st_ino)
    source["size"] = int(info.st_size)
    source["mtime_ns"] = int(info.st_mtime_ns)
    source["ctime_ns"] = int(info.st_ctime_ns)
    source["hist_pos"] = 0
    source["hist_line"] = 1
    source["hist_fill"] = 0
    source["hist_skip"] = 0
    source["hist_align"] = 1
    source["live_pos"] = int(source["high_water"])
    source["live_line"] = 1
    source["live_fill"] = int(source["high_water"])
    source["live_skip"] = 0
    source["live_align"] = 0
    source["tail_pos"] = int(info.st_size)
    source["head64"] = None
    source["tail64"] = None
    source["nl_pos"] = 0
    source["nl_count"] = 0
    source["idle_size"] = -1


def _note_generation(source: Dict[str, Any], fd: int, info: os.stat_result) -> str:
    """Classify a stat change. Continuous growth does not restart an open audit."""
    if source["idle_size"] != -1 and source["idle_size"] != info.st_size:
        source["idle_size"] = -1
    same_file = int(info.st_dev) == source["dev"] and int(info.st_ino) == source["ino"]
    if source["audit"] and same_file and int(info.st_size) > source["audit_bound"] and int(info.st_size) >= source["hist_pos"]:
        source["size"] = int(info.st_size)
        source["mtime_ns"] = int(info.st_mtime_ns)
        source["ctime_ns"] = int(info.st_ctime_ns)
        return "append"
    if (not same_file) or int(info.st_size) < source["size"] or int(info.st_size) < source["hist_pos"] or int(info.st_size) < source["live_pos"]:
        _begin_audit(source, info)
        return "reset"
    if int(info.st_size) == source["size"] and (
        int(info.st_mtime_ns) != source["mtime_ns"] or int(info.st_ctime_ns) != source["ctime_ns"]
    ):
        _begin_audit(source, info)
        return "reset"
    if int(info.st_size) > source["size"]:
        old_size = source["size"]
        changed = False
        if source["head64"]:
            try:
                head = os.pread(fd, len(source["head64"]), 0)
            except OSError:
                head = b""
            changed = head != source["head64"]
        if not changed and source["tail64"] and old_size >= len(source["tail64"]):
            try:
                tail = os.pread(fd, len(source["tail64"]), old_size - len(source["tail64"]))
            except OSError:
                tail = b""
            changed = tail != source["tail64"]
        if changed:
            _begin_audit(source, info)
            return "reset"
        source["size"] = int(info.st_size)
        source["mtime_ns"] = int(info.st_mtime_ns)
        source["ctime_ns"] = int(info.st_ctime_ns)
        return "append"
    source["mtime_ns"] = int(info.st_mtime_ns)
    source["ctime_ns"] = int(info.st_ctime_ns)
    return "same"


def _has_work(source: Dict[str, Any], size: int) -> bool:
    if source["idle_size"] == size:
        return False
    if source["audit"] and source["tail_pos"] < size:
        return True
    if source["hist_skip"] and source["hist_fill"] < size:
        return True
    if source["hist_pos"] < source["high_water"] and source["hist_pos"] < size:
        if not (source["hist_fill"] >= size and not source["hist_skip"]):
            return True
    if source["live_skip"] and source["live_fill"] < size:
        return True
    live_limit = source["audit_bound"] if source["audit"] else size
    if source["live_pos"] < live_limit and source["live_pos"] < size:
        if not (source["live_fill"] >= min(size, live_limit) and not source["live_skip"]):
            return True
    return False


def _rev_body(projected: Dict[str, Any]) -> Dict[str, Any]:
    """Identity, usage, tool names and source position. Preview text is not part of ``rev``."""
    body = {key: value for key, value in projected.items() if key != "reply"}
    tools = body.get("tools")
    if isinstance(tools, list):
        revised_tools = []
        for tool in tools:
            if isinstance(tool, dict):
                revised_tools.append({key: value for key, value in tool.items() if key not in ("input", "result")})
            else:
                revised_tools.append(tool)
        body["tools"] = revised_tools
    return body


def _call_rev(projected: Dict[str, Any], source_offset: int, source_line: int) -> str:
    body = json.dumps(_rev_body(projected), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    digest = hashlib.sha256()
    digest.update(body.encode("utf-8"))
    digest.update(b"\0")
    digest.update(str(source_offset).encode("ascii"))
    digest.update(b"\0")
    digest.update(str(source_line).encode("ascii"))
    return digest.hexdigest()


def _stage_directories(dest_parent: Path) -> List[Path]:
    """First staging dir on ``dest_parent``'s filesystem. Prefer a directory outside the mount.

    Later candidates are not created once an earlier one is usable, so a same-filesystem
    private directory never leaves a stage folder inside the published tree.
    """
    published = output_dir()
    private = state_dir()
    ensure_dir(private, PRIVATE_DIR_MODE)
    candidates = [private / "call-stage"]
    try:
        sibling = published.resolve().parent / ".antigravity-call-stage"
        if published.resolve() not in sibling.resolve().parents:
            candidates.append(sibling)
    except OSError:
        pass
    candidates.append(published / ".call-stage")
    try:
        dest_dev = dest_parent.stat().st_dev
    except OSError:
        dest_dev = None
    for directory in candidates:
        try:
            parent_dev = directory.parent.stat().st_dev
        except OSError:
            continue
        if dest_dev is not None and parent_dev != dest_dev:
            continue
        try:
            ensure_dir(directory, PRIVATE_DIR_MODE)
            if dest_dev is not None and directory.stat().st_dev != dest_dev:
                continue
        except OSError:
            continue
        return [directory]
    return []


def _clean_abandoned_staging() -> None:
    """Drop leftover stage files. Never removes a public record or a backup copy."""
    published = output_dir()
    directories = [state_dir() / "call-stage", published / ".call-stage"]
    try:
        directories.append(published.resolve().parent / ".antigravity-call-stage")
    except OSError:
        pass
    for directory in directories:
        try:
            info = directory.lstat()
        except OSError:
            continue
        if not stat.S_ISDIR(info.st_mode):
            continue
        try:
            children = list(directory.iterdir())
        except OSError:
            continue
        for child in children:
            try:
                child_info = child.lstat()
            except OSError:
                continue
            if stat.S_ISREG(child_info.st_mode):
                try:
                    child.unlink()
                except OSError:
                    pass


def _atomic_public_bytes(path: Path, payload: bytes, recheck=None) -> bool:
    """Replace ``path`` from a stage file outside the mount when the filesystem allows.

    ``recheck`` runs after the stage file is durable and immediately before
    ``os.replace``. A false result discards the stage file and leaves ``path``.
    """
    ensure_dir(path.parent, PUBLIC_DIR_MODE)
    directories = _stage_directories(path.parent)
    last_error: Optional[BaseException] = None
    for directory in directories:
        fd, name = tempfile.mkstemp(prefix=".ag-stage-", dir=str(directory))
        try:
            os.write(fd, payload)
            os.fchmod(fd, PUBLIC_FILE_MODE)
            os.fsync(fd)
            os.close(fd)
            fd = -1
            if recheck is not None and not recheck():
                os.unlink(name)
                return False
            os.replace(name, path)
            return True
        except OSError as error:
            last_error = error
            if fd >= 0:
                try:
                    os.close(fd)
                except OSError:
                    pass
            try:
                os.unlink(name)
            except OSError:
                pass
            if error.errno == errno.EXDEV:
                continue
            raise
        except BaseException:
            if fd >= 0:
                try:
                    os.close(fd)
                except OSError:
                    pass
            try:
                os.unlink(name)
            except OSError:
                pass
            raise
    if last_error is not None:
        raise last_error
    raise OSError(errno.EXDEV, "no staging directory on the export filesystem")


def _read_public(path: Path) -> Optional[bytes]:
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > CALLS_MAX_LINE:
            return None
        return os.read(fd, info.st_size)
    finally:
        os.close(fd)


def _serialize_record(record: Dict[str, Any]) -> bytes:
    return (json.dumps(record, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")


def _without_previews(record: Dict[str, Any]) -> Dict[str, Any]:
    body = dict(record)
    body["reply"] = None
    tools = body.get("tools")
    if isinstance(tools, list):
        cleaned = []
        for tool in tools:
            if isinstance(tool, dict):
                item = dict(tool)
                item["input"] = None
                item["result"] = None
                cleaned.append(item)
            else:
                cleaned.append(tool)
        body["tools"] = cleaned
    return body


def _preview_text(record: Dict[str, Any]) -> bool:
    if record.get("reply") is not None:
        return True
    tools = record.get("tools")
    if isinstance(tools, list):
        for tool in tools:
            if isinstance(tool, dict) and (tool.get("input") is not None or tool.get("result") is not None):
                return True
    return False


def _clear_previews(record: Dict[str, Any]) -> Dict[str, Any]:
    """Drop reply/input/result text. ``rev`` and every count stay as they are."""
    return _without_previews(json.loads(json.dumps(record)))


def _due_preview(record: Dict[str, Any], now_ms: int) -> bool:
    at_ms = record.get("at")
    if isinstance(at_ms, bool) or not isinstance(at_ms, int):
        return False
    return now_ms - at_ms > PREVIEW_MAX_AGE_MS


def _null_text_applied(existing: bytes, record: Dict[str, Any]) -> bool:
    """True when ``existing`` matches ``record`` except that its preview text is already NULL."""
    try:
        current = json.loads(existing.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return False
    if not isinstance(current, dict) or _preview_text(current):
        return False
    return _without_previews(current) == _without_previews(record)


_EXPORT_REL = re.compile(r"calls/planner/([0-9a-f]{16})/([0-9]+)\.jsonl")


def _planner_relpath(record: Dict[str, Any]) -> Optional[str]:
    session = record.get("s")
    step = record.get("step")
    if not isinstance(session, str) or HEX16_RE.fullmatch(session) is None:
        return None
    if isinstance(step, bool) or not isinstance(step, int) or step < 0:
        return None
    return f"calls/planner/{session}/{step}.jsonl"


def _export_path(published: Path, relpath: str) -> Optional[Path]:
    match = _EXPORT_REL.fullmatch(relpath)
    if match is None:
        return None
    path = published / "calls" / "planner" / match.group(1) / f"{match.group(2)}.jsonl"
    try:
        path.resolve().relative_to(published.resolve())
    except (OSError, ValueError):
        return None
    return path


def _upsert_deadline(db: sqlite3.Connection, relpath: str, deadline_ms: int, rev: str, has_text: int) -> None:
    db.execute(
        "INSERT INTO export_deadlines (relpath, deadline_ms, rev, has_text) VALUES (?, ?, ?, ?) "
        "ON CONFLICT(relpath) DO UPDATE SET deadline_ms = excluded.deadline_ms, rev = excluded.rev, "
        "has_text = excluded.has_text",
        (relpath, deadline_ms, rev, has_text),
    )


def _deadline_from_record(relpath: str, record: Dict[str, Any]) -> Optional[Tuple[str, int, str, int]]:
    at_ms = record.get("at")
    rev = record.get("rev")
    if isinstance(at_ms, bool) or not isinstance(at_ms, int) or not isinstance(rev, str):
        return None
    return relpath, at_ms + PREVIEW_MAX_AGE_MS, rev, 1 if _preview_text(record) else 0


def _commit_deadline(db: sqlite3.Connection, relpath: str, record: Dict[str, Any]) -> None:
    fields = _deadline_from_record(relpath, record)
    if fields is None:
        return
    db.execute("BEGIN IMMEDIATE")
    try:
        _upsert_deadline(db, *fields)
        db.execute("COMMIT")
    except BaseException:
        if db.in_transaction:
            db.execute("ROLLBACK")
        raise


def _remember_export(db: sqlite3.Connection, published: Path, record: Dict[str, Any]) -> None:
    """Index the deadline of the bytes actually on disk. Does not store preview text."""
    relpath = _planner_relpath(record)
    if relpath is None:
        return
    path = _export_path(published, relpath)
    if path is None:
        return
    raw = _read_public(path)
    if raw is None:
        return
    try:
        current = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return
    if isinstance(current, dict):
        _commit_deadline(db, relpath, current)


def _walk_exports(published: Path) -> List[Tuple[str, Dict[str, Any]]]:
    found: List[Tuple[str, Dict[str, Any]]] = []
    root = published / "calls" / "planner"
    if not root.is_dir():
        return found
    try:
        session_names = [entry.name for entry in os.scandir(root) if entry.is_dir(follow_symlinks=False)]
    except OSError:
        return found
    for session in session_names:
        if HEX16_RE.fullmatch(session) is None:
            continue
        session_dir = root / session
        try:
            filenames = [entry.name for entry in os.scandir(session_dir) if entry.is_file(follow_symlinks=False)]
        except OSError:
            continue
        for name in filenames:
            relpath = f"calls/planner/{session}/{name}"
            path = _export_path(published, relpath)
            if path is None:
                continue
            raw = _read_public(path)
            if raw is None:
                continue
            try:
                record = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                continue
            if not isinstance(record, dict):
                continue
            if record.get("s") != session or str(record.get("step")) != name[:-6]:
                continue
            found.append((relpath, record))
    return found


def _rebuild_deadlines(db: sqlite3.Connection, published: Path) -> None:
    db.execute("DELETE FROM export_deadlines")
    for relpath, record in _walk_exports(published):
        fields = _deadline_from_record(relpath, record)
        if fields is not None:
            _upsert_deadline(db, *fields)


def _index_untracked(db: sqlite3.Connection, published: Path) -> None:
    known = {row[0] for row in db.execute("SELECT relpath FROM export_deadlines")}
    for relpath, record in _walk_exports(published):
        if relpath in known:
            continue
        fields = _deadline_from_record(relpath, record)
        if fields is not None:
            _upsert_deadline(db, *fields)


def _fsync_dir(path: Path) -> None:
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC
    fd = os.open(path, flags)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _append_planner_notice(published: Path, relpath: str, raw: bytes, origin: str) -> None:
    _append_notice(published, "planner-live.index" if origin == "live" else "planner-backfill.index", relpath, raw)


def _append_notice(published: Path, name: str, relpath: str, raw: bytes) -> None:
    """Append one path-and-digest notice. The generation header is written only for a new journal."""
    if not raw or "\n" in relpath or " " in relpath:
        return
    line = f"{relpath} {hashlib.sha256(raw).hexdigest()}\n".encode("ascii")
    path = published / "calls" / name
    ensure_dir(path.parent, PUBLIC_DIR_MODE)
    flags = os.O_RDWR | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open(path, flags, PUBLIC_FILE_MODE)
    try:
        os.fchmod(fd, PUBLIC_FILE_MODE)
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
    _fsync_dir(path.parent)


def _ensure_planner_notice(published: Path, record: Dict[str, Any]) -> None:
    """Repair a missing notice when the file already matches the projected record.

    Preview expiry leaves different bytes and must not grow the journal.
    """
    relpath = _planner_relpath(record)
    if relpath is None:
        return
    path = _export_path(published, relpath)
    if path is None:
        return
    raw = _read_public(path)
    if raw is None or raw != _serialize_record(record):
        return
    origin = record.get("origin")
    _append_planner_notice(published, relpath, raw, origin if isinstance(origin, str) else "")


def _publish_planner(published: Path, record: Dict[str, Any]) -> bool:
    global _calls_after_publish
    session = record.get("s")
    step = record.get("step")
    if not isinstance(session, str) or HEX16_RE.fullmatch(session) is None:
        return False
    if isinstance(step, bool) or not isinstance(step, int) or step < 0:
        return False
    path = published / "calls" / "planner" / session / f"{step}.jsonl"
    payload = _serialize_record(record)
    existing = _read_public(path)
    if existing == payload:
        return False
    # A recovery walk must not put preview text back onto a file expiry already cleared.
    if existing is not None and _null_text_applied(existing, record):
        return False
    if not _atomic_public_bytes(path, payload):
        return False
    raw = _read_public(path) or payload
    relpath = f"calls/planner/{session}/{step}.jsonl"
    origin = record.get("origin")
    _append_planner_notice(published, relpath, raw, origin if isinstance(origin, str) else "")
    hook = _calls_after_publish
    if hook is not None:
        hook()
    return True


def _origin_for(source: Dict[str, Any], line_start: int, at_ms: int, cutover_ms: int) -> str:
    if line_start >= source["high_water"]:
        return "live"
    if source["discovered_after"] and at_ms >= cutover_ms:
        return "live"
    return "backfill"


def _count_newlines(fd: int, source: Dict[str, Any], target: int, budget: int) -> Tuple[int, int]:
    """Advance the file-wide newline counter toward ``target``. Returns (budget left, bytes read)."""
    read = 0
    while source["nl_pos"] < target and budget > 0:
        chunk = min(budget, target - source["nl_pos"], 65536)
        try:
            data = os.pread(fd, chunk, source["nl_pos"])
        except OSError:
            break
        if not data:
            break
        source["nl_count"] += data.count(b"\n")
        source["nl_pos"] += len(data)
        budget -= len(data)
        read += len(data)
    return budget, read


class _Scan:
    def __init__(self) -> None:
        self.read = 0
        self.entries = 0
        self.written = 0
        self.skipped = 0
        self.visited = False
        self.idle = False


def _previous_newline(fd: int, pos: int) -> bool:
    if pos <= 0:
        return True
    try:
        return os.pread(fd, 1, pos - 1) == b"\n"
    except OSError:
        return False


def _take(fd: int, cursor_fill: int, file_size: int, hard_end: int, budget: int) -> Tuple[bytes, int]:
    room = min(budget, file_size - cursor_fill, hard_end - cursor_fill, 65536)
    if room <= 0:
        return b"", 0
    try:
        data = os.pread(fd, room, cursor_fill)
    except OSError:
        return b"", 0
    return data, len(data)


def _scan_region(
    fd: int,
    source: Dict[str, Any],
    *,
    prefix: str,
    min_start: int,
    max_start: Optional[int],
    hard_end: int,
    file_size: int,
    budget_bytes: int,
    budget_entries: int,
    now_ms: int,
    cutover_ms: int,
    session: str,
    published: Path,
    use_hist_line: bool,
    db: Optional[sqlite3.Connection] = None,
) -> _Scan:
    """Read one cursor. Lines that start before ``min_start`` are aligned past, not published."""
    scan = _Scan()
    pos = source[f"{prefix}_pos"]
    fill = source[f"{prefix}_fill"]
    skip = source[f"{prefix}_skip"]
    align = source[f"{prefix}_align"]
    line_no = source[f"{prefix}_line"]
    if not align and (pos == 0 or pos >= file_size or _previous_newline(fd, pos)):
        align = 1
    held = fill - pos if fill > pos and not skip else 0
    stopped_on_budget = False

    def remember() -> None:
        source[f"{prefix}_pos"] = pos
        source[f"{prefix}_fill"] = fill
        source[f"{prefix}_skip"] = skip
        source[f"{prefix}_align"] = align
        source[f"{prefix}_line"] = line_no

    while budget_bytes > 0 and scan.entries < budget_entries and pos < file_size and fill < hard_end:
        if not align:
            data, nread = _take(fd, fill, file_size, hard_end, budget_bytes)
            if nread == 0:
                break
            scan.visited = True
            scan.read += nread
            budget_bytes -= nread
            newline = data.find(b"\n")
            if newline < 0:
                fill += nread
                if fill >= file_size or fill >= hard_end:
                    break
                stopped_on_budget = True
                break
            fill += newline + 1
            pos = fill
            align = 1
            line_no += data[: newline + 1].count(b"\n")
            continue
        if max_start is not None and pos >= max_start:
            break
        if pos < min_start:
            # A cursor parked before the region it owns skips to the boundary.
            align = 0
            fill = pos
            continue
        data, nread = _take(fd, fill, file_size, hard_end, budget_bytes)
        if nread == 0:
            break
        scan.visited = True
        scan.read += nread
        budget_bytes -= nread
        if skip:
            newline = data.find(b"\n")
            if newline < 0:
                fill += nread
                if fill - pos > CALLS_MAX_LINE and fill < file_size and fill < hard_end:
                    stopped_on_budget = budget_bytes <= 0
                if budget_bytes <= 0 and fill < file_size and fill < hard_end:
                    stopped_on_budget = True
                continue
            fill += newline + 1
            pos = fill
            skip = 0
            held = 0
            line_no += 1
            scan.entries += 1
            scan.skipped += 1
            continue
        newline = data.find(b"\n")
        if newline < 0:
            fill += nread
            if fill - pos > CALLS_MAX_LINE:
                skip = 1
                held = 0
                continue
            if fill >= file_size or fill >= hard_end:
                break
            stopped_on_budget = True
            break
        line_end = fill + newline  # absolute index of the LF
        line_start = pos
        if line_end - line_start > CALLS_MAX_LINE:
            fill = line_end + 1
            pos = fill
            skip = 0
            held = 0
            line_no += 1
            scan.entries += 1
            scan.skipped += 1
            continue
        try:
            raw = os.pread(fd, line_end - line_start, line_start)
        except OSError:
            raw = b""
        fill = line_end + 1
        pos = fill
        held = 0
        current_line = line_no
        line_no += 1
        scan.entries += 1
        try:
            row = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            scan.skipped += 1
            continue
        if use_hist_line:
            source_line = current_line
        else:
            budget_bytes, counted = _count_newlines(fd, source, line_start, budget_bytes)
            scan.read += counted
            if source["nl_pos"] < line_start:
                # Put the line back; its number is not known yet. The bytes stay consumed
                # only up to the previous line so the next pass recounts this one.
                pos = line_start
                fill = line_start
                line_no = current_line
                scan.entries -= 1
                stopped_on_budget = True
                break
            source_line = source["nl_count"] + 1
        before = planner_rejection_total()
        projected = planner_record(row, session, now_ms)
        if projected is None:
            if planner_rejection_total() != before:
                scan.skipped += 1
            continue
        envelope = dict(projected)
        envelope["origin"] = _origin_for(source, line_start, projected["at"], cutover_ms)
        envelope["sourceOffset"] = line_start
        envelope["sourceLine"] = source_line
        envelope["rev"] = _call_rev(projected, line_start, source_line)
        if _publish_planner(published, envelope):
            scan.written += 1
        else:
            _ensure_planner_notice(published, envelope)
        if db is not None:
            _remember_export(db, published, envelope)
    else:
        stopped_on_budget = False
    if (
        not stopped_on_budget
        and fill >= file_size
        and pos < file_size
        and not skip
        and (max_start is None or pos < max_start)
    ):
        scan.idle = True
    remember()
    return scan


def _refresh_marks(fd: int, source: Dict[str, Any], size: int) -> None:
    if size <= 0 or _has_work(source, size):
        return
    try:
        source["head64"] = os.pread(fd, min(64, size), 0)
        source["tail64"] = os.pread(fd, min(64, size), max(0, size - 64))
    except OSError:
        return


def _rotate(source: Dict[str, Any], nxt: int) -> int:
    source["queue_pos"] = nxt
    return nxt + 1


def _load_sources(db: sqlite3.Connection) -> List[Dict[str, Any]]:
    rows = db.execute("SELECT * FROM sources ORDER BY queue_pos, relpath").fetchall()
    return [_source_from_row(row) for row in rows]


def _expire_one(db: sqlite3.Connection, published: Path, relpath: str, now_ms: int) -> bool:
    path = _export_path(published, relpath)
    if path is None:
        return False
    original = _read_public(path)
    if original is None:
        return False
    try:
        record = json.loads(original.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return False
    if not isinstance(record, dict):
        return False
    if not _due_preview(record, now_ms) or not _preview_text(record):
        _commit_deadline(db, relpath, record)
        return False
    cleared = _clear_previews(record)
    payload = _serialize_record(cleared)
    if payload == original:
        _commit_deadline(db, relpath, cleared)
        return False

    def recheck() -> bool:
        global _expire_before_replace
        hook = _expire_before_replace
        if hook is not None:
            hook(path)
        current = _read_public(path)
        if current != original:
            return False
        try:
            again = json.loads(current.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return False
        return isinstance(again, dict) and _due_preview(again, now_ms) and _preview_text(again)

    if not _atomic_public_bytes(path, payload, recheck=recheck):
        current = _read_public(path)
        if current is not None:
            try:
                again = json.loads(current.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                again = None
            if isinstance(again, dict):
                _commit_deadline(db, relpath, again)
        return False
    _commit_deadline(db, relpath, cleared)
    return True


def expire_call_exports(now_ms: int) -> int:
    """Clear due reply, input and result previews. Returns how many files changed.

    The clock is ``now_ms``. This function does not read the wall clock. It takes
    the publication lock, rebuilds the private deadline index when that index is
    missing, and replaces each due file in place without a notice or a new ``rev``.
    """
    if isinstance(now_ms, bool) or not isinstance(now_ms, int) or now_ms < 0:
        raise ConfigError("invalid clock")
    published, private = output_dir(), state_dir()
    check_separation(published, private)
    lock = _CallsLock(private)
    _clean_abandoned_staging()
    db = _calls_db(private)
    cleared = 0
    try:
        db.execute("BEGIN IMMEDIATE")
        try:
            if _meta_get(db, "expiry_indexed") is None:
                _rebuild_deadlines(db, published)
                _meta_set(db, "expiry_indexed", "1")
            else:
                _index_untracked(db, published)
            due = [
                row[0]
                for row in db.execute(
                    "SELECT relpath FROM export_deadlines WHERE has_text = 1 AND deadline_ms < ? ORDER BY relpath",
                    (now_ms,),
                )
            ]
            db.execute("COMMIT")
        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise
        for relpath in due:
            if _expire_one(db, published, relpath, now_ms):
                cleared += 1
        return cleared
    finally:
        db.close()
        lock.close()


def write_calls(now: Optional[float] = None, *, max_bytes: int = CALLS_MAX_BYTES, max_entries: int = CALLS_MAX_ENTRIES) -> Dict[str, int]:
    """Publish planner steps from CLI transcripts under a byte and entry budget.

    Due previews are cleared before any transcript is read, including on startup,
    on every watch tick and on each pass of a manual sweep. Post-watermark appends
    are read before historical bytes. A historical slice is reserved whenever both
    kinds of work exist. The checkpoint advances only after the planner file is in place.
    """
    published, private = output_dir(), state_dir()
    check_separation(published, private)
    instant = time.time() if now is None else now
    if isinstance(instant, bool) or not isinstance(instant, (int, float)) or instant < 0 or instant != instant:
        raise ConfigError("invalid clock")
    now_ms = int(instant * 1000)
    if max_bytes < 0 or max_entries < 0:
        raise ConfigError("invalid budget")
    # Expire before taking the scan lock: expire_call_exports locks the same file.
    expire_call_exports(now_ms)
    gemini = gemini_dir()
    lock = _CallsLock(private)
    db = _calls_db(private)
    totals = {"readBytes": 0, "visited": 0, "written": 0, "skipped": 0, "pending": 0}
    try:
        db.execute("BEGIN IMMEDIATE")
        try:
            if _meta_get(db, "cutover_ms") is None:
                _meta_set(db, "cutover_ms", str(now_ms))
            if _meta_get(db, "next_queue") is None:
                _meta_set(db, "next_queue", "1")
            cutover_ms = int(_meta_get(db, "cutover_ms") or now_ms)
            nxt = int(_meta_get(db, "next_queue") or "1")
            brain = _brain_fd(gemini)
            if brain is not None:
                try:
                    known = {row[0] for row in db.execute("SELECT relpath FROM sources")}
                    for name in _list_conversations(brain):
                        if name in known:
                            continue
                        transcript = _open_transcript(brain, name)
                        if transcript is None:
                            continue
                        try:
                            info = os.fstat(transcript)
                            if not stat.S_ISREG(info.st_mode):
                                continue
                            _insert_source(db, _fresh_source(name, info, cutover_ms, nxt))
                            known.add(name)
                            nxt += 1
                        finally:
                            os.close(transcript)
                finally:
                    os.close(brain)
            _meta_set(db, "next_queue", str(nxt))
            db.execute("COMMIT")
        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise

        sources = _load_sources(db)
        hook = None
        salt = None
        sessions: Dict[str, str] = {}

        def session_for(conversation: str) -> str:
            nonlocal hook, salt
            cached = sessions.get(conversation)
            if cached is not None:
                return cached
            if hook is None or salt is None:
                hook = invocation_hook()
                salt = invocation_salt()
            sessions[conversation] = hook.session_id(salt, conversation)
            return sessions[conversation]

        def open_ready(source: Dict[str, Any]) -> Optional[Tuple[int, os.stat_result]]:
            brain_fd = _brain_fd(gemini)
            if brain_fd is None:
                return None
            try:
                transcript = _open_transcript(brain_fd, source["relpath"])
            finally:
                os.close(brain_fd)
            if transcript is None:
                return None
            try:
                info = os.fstat(transcript)
            except OSError:
                os.close(transcript)
                return None
            if not stat.S_ISREG(info.st_mode):
                os.close(transcript)
                return None
            return transcript, info

        def run_slice(selected: List[Dict[str, Any]], *, live: bool, budget_bytes: int, budget_entries: int) -> None:
            nonlocal nxt
            for source in selected:
                if budget_bytes <= 0 or budget_entries <= 0:
                    break
                opened = open_ready(source)
                if opened is None:
                    nxt = _rotate(source, nxt)
                    _save_source(db, source)
                    continue
                transcript, info = opened
                try:
                    _note_generation(source, transcript, info)
                    size = int(info.st_size)
                    if live:
                        if source["audit"]:
                            prefix, min_start, max_start, hard_end = "tail", int(source["audit_bound"]), None, size
                            source["tail_fill"] = int(source.get("tail_fill", source["tail_pos"]))
                            source["tail_skip"] = int(source.get("tail_skip", 0))
                            source["tail_align"] = int(source.get("tail_align", 0))
                            source["tail_line"] = int(source.get("tail_line", 1))
                        else:
                            prefix, min_start, max_start, hard_end = "live", int(source["high_water"]), None, size
                        use_hist = False
                    else:
                        hard = int(source["audit_bound"]) if source["audit"] else size
                        hist_open = source["hist_pos"] < source["high_water"] or source["hist_skip"] or source["hist_fill"] < source["hist_pos"]
                        if hist_open or not source["audit"]:
                            prefix, min_start, max_start, hard_end = "hist", 0, int(source["high_water"]), hard
                            use_hist = True
                        else:
                            prefix, min_start, max_start, hard_end = "live", int(source["high_water"]), int(source["audit_bound"]), hard
                            use_hist = False
                    scan = _scan_region(
                        transcript, source, prefix=prefix, min_start=min_start, max_start=max_start,
                        hard_end=hard_end, file_size=size, budget_bytes=budget_bytes, budget_entries=budget_entries,
                        now_ms=now_ms, cutover_ms=cutover_ms, session=session_for(source["relpath"]),
                        published=published, use_hist_line=use_hist, db=db,
                    )
                    if prefix == "tail":
                        source["tail_pos"] = int(source.get("tail_fill", source["tail_pos"]))
                    # A finished audit must not stay pending, or every later pass reopens the file.
                    if source["audit"] and not _has_work(source, size) and int(source["tail_pos"]) >= size:
                        source["audit"] = 0
                        source["idle_size"] = size
                    if scan.idle and not _has_work(source, size):
                        source["idle_size"] = size
                    elif scan.idle and prefix == "hist" and source["hist_fill"] >= size and not source["audit"]:
                        source["idle_size"] = size
                    _refresh_marks(transcript, source, size)
                    budget_bytes -= scan.read
                    budget_entries -= scan.entries
                    totals["readBytes"] += scan.read
                    totals["written"] += scan.written
                    totals["skipped"] += scan.skipped
                    if scan.visited:
                        totals["visited"] += 1
                finally:
                    os.close(transcript)
                nxt = _rotate(source, nxt)
                _save_source(db, source)
                if budget_bytes <= 0 or budget_entries <= 0:
                    break

        # Re-stat to split the budget. Stat is not transcript payload.
        live_sources: List[Dict[str, Any]] = []
        hist_sources: List[Dict[str, Any]] = []
        refreshed: List[Tuple[Dict[str, Any], int]] = []
        for source in sources:
            opened = open_ready(source)
            if opened is None:
                refreshed.append((source, source["size"]))
                continue
            transcript, info = opened
            try:
                _note_generation(source, transcript, info)
                refreshed.append((source, int(info.st_size)))
            finally:
                os.close(transcript)
        for source, size in refreshed:
            if source["audit"] and source["tail_pos"] < size:
                live_sources.append(source)
            elif not source["audit"] and source["live_pos"] < size and source["idle_size"] != size:
                live_sources.append(source)
            if _has_work(source, size) and source not in live_sources:
                hist_sources.append(source)
            elif source["audit"] or (source["hist_pos"] < source["high_water"] and source["idle_size"] != size):
                if source not in hist_sources:
                    hist_sources.append(source)
        has_live = bool(live_sources)
        has_hist = bool(hist_sources)
        if has_live and has_hist and max_bytes > 0 and max_entries > 0:
            hist_bytes = max(1, max_bytes // 4) if max_bytes > 1 else 0
            hist_entries = max(1, max_entries // 4) if max_entries > 1 else 0
            if hist_bytes >= max_bytes:
                hist_bytes = max(0, max_bytes - 1)
            if hist_entries >= max_entries:
                hist_entries = max(0, max_entries - 1)
            live_bytes = max_bytes - hist_bytes
            live_entries = max_entries - hist_entries
        elif has_live:
            live_bytes, live_entries, hist_bytes, hist_entries = max_bytes, max_entries, 0, 0
        else:
            live_bytes, live_entries, hist_bytes, hist_entries = 0, 0, max_bytes, max_entries
        if has_live and live_bytes > 0 and live_entries > 0:
            run_slice(live_sources, live=True, budget_bytes=live_bytes, budget_entries=live_entries)
        if has_hist and hist_bytes > 0 and hist_entries > 0:
            # Reload queue order after live rotation.
            order = {item["relpath"]: item for item in _load_sources(db)}
            hist_sources = [order[item["relpath"]] for item in hist_sources if item["relpath"] in order]
            hist_sources.sort(key=lambda item: (item["queue_pos"], item["relpath"]))
            run_slice(hist_sources, live=False, budget_bytes=hist_bytes, budget_entries=hist_entries)
        _meta_set_quiet = nxt
        db.execute("BEGIN IMMEDIATE")
        try:
            _meta_set(db, "next_queue", str(_meta_set_quiet))
            db.execute("COMMIT")
        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise
        pending = 0
        for source in _load_sources(db):
            opened = open_ready(source)
            if opened is None:
                continue
            transcript, info = opened
            try:
                if _has_work(source, int(info.st_size)):
                    pending += 1
            finally:
                os.close(transcript)
        totals["pending"] = pending
        return totals
    finally:
        db.close()
        lock.close()


def run_calls(now: Optional[float] = None) -> Dict[str, int]:
    """Finite sweep of the transcripts visible when the command starts, in bounded passes.

    Every pass clears due export previews before it reads.
    """
    totals = {"readBytes": 0, "visited": 0, "written": 0, "skipped": 0, "pending": 0}
    for _ in range(100000):
        result = write_calls(now=now)
        for key in ("readBytes", "visited", "written", "skipped"):
            totals[key] += result[key]
        totals["pending"] = result["pending"]
        if result["readBytes"] == 0 and result["written"] == 0:
            break
    return totals


def run_watch(interval: float, stop: Optional[Any] = None) -> int:
    """History keeps ``interval``. Planner export ticks every ``CALLS_POLL_SECONDS`` and does not wait on history."""
    import threading

    interval = max(1.0, min(interval, 3600.0))
    gate = stop if isinstance(stop, threading.Event) else threading.Event()

    def history_worker() -> None:
        while not gate.is_set():
            try:
                write_history()
            except (OSError, sqlite3.Error, ConfigError) as error:
                print(f"antigravity collector: history refresh failed ({type(error).__name__})", file=sys.stderr)
            if gate.wait(interval):
                return

    def calls_worker() -> None:
        while not gate.is_set():
            try:
                write_calls()
            except (OSError, sqlite3.Error, ConfigError) as error:
                print(f"antigravity collector: calls refresh failed ({type(error).__name__})", file=sys.stderr)
            if gate.wait(CALLS_POLL_SECONDS):
                return

    workers = [
        threading.Thread(target=history_worker, name="antigravity-history", daemon=True),
        threading.Thread(target=calls_worker, name="antigravity-calls", daemon=True),
    ]
    for worker in workers:
        worker.start()
    try:
        while not gate.is_set() and any(worker.is_alive() for worker in workers):
            gate.wait(0.2)
    except KeyboardInterrupt:
        gate.set()
    for worker in workers:
        worker.join(timeout=1.0)
    return 0


# --------------------------------------------------------------------------
# Commands
# --------------------------------------------------------------------------

def has_real_history(result: Dict[str, Any]) -> bool:
    """True when at least one summary database was actually read (ok or empty schema)."""
    return any(item["state"] in ("ok", "empty") for item in result.get("surfaces", []))


def write_history(now: Optional[float] = None) -> Dict[str, Any]:
    """Scan, account and publish under the ledger lock so overlapping runs serialize.

    With no readable summary database the history is *missing*, not zero: the
    previous history.json (if any) is left untouched and the ledger summary is
    not replaced.
    """
    published, private = output_dir(), state_dir()
    check_separation(published, private)
    ensure_dir(private, PRIVATE_DIR_MODE)
    instant = time.time() if now is None else now
    with Ledger(private, published) as ledger:
        ledger.begin()
        try:
            result, conversations = collect_history(scratch_parent=private / "scratch")
            if has_real_history(result):
                atomic_json(published / "history.json", result)
                ledger.record_history(conversations, result, instant)
            else:
                ledger.set_meta("history_warnings", json.dumps(result["warnings"]))
            ledger.publish(published, instant)
            ledger.commit()
        except BaseException:
            ledger.rollback()
            raise
    return result


def usable_session_snapshot(snapshot: Dict[str, Any]) -> bool:
    """Startup payloads often carry nothing yet; they must not erase good data."""
    return bool(snapshot["quotas"]) or any(
        snapshot[key] is not None for key in ("model", "inputTokens", "outputTokens", "contextPercent"))


QUOTA_SOURCES = ("cli-statusline", "cli-quota-command")
AGY_TIMEOUT_SECONDS = 60.0
MAX_COMMAND_OUTPUT = 64 * 1024
# `agy -p "/quota"` prints one tab-separated record per pool:
#   <group>\t<window> Limit Remaining\t<percent>%\t<reset ISO, UTC when piped>
QUOTA_GROUPS = {"gemini models": "gemini", "claude and gpt models": "3p"}
QUOTA_WINDOWS = {"weekly limit remaining": "weekly", "five hour limit remaining": "5h"}


def _slug(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")[:60]


BUCKET_ID = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")


def parse_quota_buckets(data: object) -> List[Dict[str, Any]]:
    """Structured `agy --output-format json -p "/quota"`: ``command.data.groups[].buckets[]``.

    Uses the exact ``remaining_fraction`` (not the rounded TSV percent) and the
    bucket's own stable ``id`` (gemini-5h, gemini-weekly, 3p-5h, 3p-weekly).
    Only the five public fields are kept.
    """
    groups = data.get("groups") if isinstance(data, dict) else None
    if not isinstance(groups, list):
        return []
    quotas: List[Dict[str, Any]] = []
    seen = set()
    for group in groups[:32]:
        buckets = group.get("buckets") if isinstance(group, dict) else None
        if not isinstance(buckets, list):
            continue
        group_name = group.get("name") if isinstance(group.get("name"), str) else ""
        for bucket in buckets[:MAX_QUOTAS]:
            if not isinstance(bucket, dict) or len(quotas) >= MAX_QUOTAS:
                continue
            bucket_id = bucket.get("id")
            if not (isinstance(bucket_id, str) and BUCKET_ID.fullmatch(bucket_id)):
                window = bucket.get("window") if isinstance(bucket.get("window"), str) else ""
                group_key = QUOTA_GROUPS.get(group_name.lower()) or _slug(group_name)
                bucket_id = f"{group_key}-{_slug(window)}" if group_key and _slug(window) else None
            if not bucket_id or bucket_id in seen:
                continue
            seen.add(bucket_id)
            fraction = finite_number(bucket.get("remaining_fraction"), 0, 1)
            quotas.append({
                "name": bucket_id,
                "remainingPercent": round(fraction * 100, 4) if fraction is not None else None,
                "remainingAmount": finite_number(bucket.get("remaining_amount")),
                "resetTime": quota_reset_time(bucket.get("reset_time")),
                "disabled": bucket.get("disabled") is True,
            })
    return quotas


def parse_quota_command(text: str) -> List[Dict[str, Any]]:
    """Parse `agy -p "/quota"` output: native JSON (preferred) or the TSV records.

    JSON: ``{status, command: {name, data: {groups: [{name, buckets: [...]}]}}}``.
    A non-SUCCESS status yields nothing.
    TSV: known pools map to stable names (gemini-5h, gemini-weekly, 3p-5h,
    3p-weekly). An unknown pool keeps a slug of its own labels rather than
    being dropped or guessed. Rows that do not parse are skipped; the epoch
    reset sentinel becomes null.
    """
    stripped = text.strip()
    if stripped.startswith("{"):
        try:
            document = json.loads(stripped)
        except ValueError:
            return []
        if not isinstance(document, dict):
            return []
        if isinstance(document.get("quota"), dict):
            return quota_snapshot(document["quota"])
        if "status" in document and document.get("status") != "SUCCESS":
            return []
        command = document.get("command")
        if isinstance(command, dict) and isinstance(command.get("data"), dict):
            return parse_quota_buckets(command["data"])
        result = document.get("result")
        if not isinstance(result, str):
            return []
        stripped = result
    quotas: List[Dict[str, Any]] = []
    seen = set()
    for line in stripped.splitlines()[:256]:
        columns = [column.strip() for column in line.split("\t")]
        if len(columns) != 4 or not columns[2].endswith("%"):
            continue
        group, window, percent_text, reset_text = columns
        group_key = QUOTA_GROUPS.get(group.lower()) or _slug(group)
        window_key = QUOTA_WINDOWS.get(window.lower()) or _slug(re.sub(r"(?i)\s*limit remaining$", "", window))
        try:
            percent = float(percent_text[:-1])
        except ValueError:
            continue
        name = f"{group_key}-{window_key}"
        if not group_key or not window_key or not (0 <= percent <= 100) or name in seen or len(quotas) >= MAX_QUOTAS:
            continue
        seen.add(name)
        quotas.append({
            "name": name,
            "remainingPercent": int(percent) if percent.is_integer() else percent,
            "remainingAmount": None,
            "resetTime": quota_reset_time(reset_text),
            "disabled": False,
        })
    return quotas


def publish_quota(payload: object, source: str, now: float, published: Path, private: Path,
                  quotas: Optional[List[Dict[str, Any]]] = None) -> bool:
    """Publish ``quota.json`` from the payload's own ``quota`` object (or parsed command rows).

    Independent of session.json and analytics.json, so account quota keeps its
    own true observation time. Nothing is written (and nothing is re-dated)
    when the source reports no usable pool. Writers serialize on a private
    lock file, and an older observation never replaces a newer one.
    """
    assert source in QUOTA_SOURCES
    if quotas is None:
        quotas = quota_snapshot(payload.get("quota") if isinstance(payload, dict) else None)
    if not quotas:
        return False
    import fcntl  # POSIX only, like the rest of the host-side bridge

    ensure_dir(private, PRIVATE_DIR_MODE)
    target = published / "quota.json"
    with open(private / "quota.lock", "a") as lock:
        os.chmod(lock.name, PRIVATE_FILE_MODE)
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        try:
            previous = json.loads(target.read_text(encoding="utf-8")) if target.is_file() and target.stat().st_size <= 128 * 1024 else {}
            previous_stamp, _ = parse_time(previous.get("observedAt") if isinstance(previous, dict) else None)
        except (OSError, ValueError):
            previous_stamp = 0.0
        if previous_stamp > now:
            return False
        atomic_json(target, {"observedAt": now_iso(now), "source": source, "quotas": quotas})
    return True


def record_quota_text(text: str, now: Optional[float] = None) -> Tuple[str, int]:
    """Quota-only feed: no ledger, no session.json, no analytics.json changes.

    Accepts a statusLine-format JSON payload (source ``cli-statusline``) or the
    output of `agy -p "/quota"`, TSV or `--output-format json`
    (source ``cli-quota-command``). Returns (outcome, pools).
    """
    published, private = output_dir(), state_dir()
    check_separation(published, private)
    instant = time.time() if now is None else now
    source = "cli-quota-command"
    try:
        document = json.loads(text) if text.lstrip().startswith("{") else None
    except ValueError:
        document = None
    if isinstance(document, dict) and isinstance(document.get("quota"), dict):
        source, quotas = "cli-statusline", quota_snapshot(document["quota"])
    else:
        quotas = parse_quota_command(text)
    if not quotas:
        return ("none", 0)
    return ("written" if publish_quota(None, source, instant, published, private, quotas) else "stale", len(quotas))


def default_agy() -> Optional[str]:
    found = shutil.which("agy")
    if found:
        return found
    candidate = Path.home() / ".local" / "bin" / "agy"
    return str(candidate) if candidate.is_file() and os.access(candidate, os.X_OK) else None


def run_agy_quota(agy: Optional[str], timeout: float) -> Tuple[Optional[str], str]:
    """Run the official read-only `agy --output-format json -p "/quota"`. Returns (stdout, status).

    No shell, stdin closed, own process group killed on timeout. Raw stdout and
    stderr are never printed or stored: only the parsed pools leave here.
    """
    import signal
    import subprocess

    executable = agy or default_agy()
    if not executable or not os.access(executable, os.X_OK):
        return None, "agy not found"
    private = state_dir()
    ensure_dir(private, PRIVATE_DIR_MODE)
    try:
        process = subprocess.Popen(
            [executable, "--output-format", "json", "-p", "/quota"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, cwd=str(private), start_new_session=True,
        )
    except OSError:
        return None, "agy could not be started"
    try:
        stdout, _ = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except OSError:
            pass
        process.communicate()
        return None, f"agy timed out after {timeout:g}s"
    if process.returncode == 2:
        return None, "agy reports no account quota for this sign-in (exit 2)"
    if process.returncode != 0:
        return None, f"agy exited with code {process.returncode}"
    return stdout[:MAX_COMMAND_OUTPUT].decode("utf-8", "replace"), "ok"


def run_quota(run_agy: bool = False, agy: Optional[str] = None, timeout: float = AGY_TIMEOUT_SECONDS) -> int:
    """`collector.py quota [--run-agy]`.

    Exit 0 when quota.json was written, 3 when no pool was reported (nothing
    written), 2 on any error. Prints one sanitized status line, never raw output.
    """
    if run_agy:
        text, status = run_agy_quota(agy, max(1.0, min(timeout, 300.0)))
        if text is None:
            print(f"Antigravity quota: {status}", file=sys.stderr)
            return 3 if "no account quota" in status else 2
    else:
        try:
            text = sys.stdin.read(MAX_STDIN_BYTES + 1)
        except OSError:
            text = ""
        if not text or len(text) > MAX_STDIN_BYTES:
            print("Antigravity quota: unreadable input", file=sys.stderr)
            return 2
    try:
        outcome, pools = record_quota_text(text)
    except (OSError, ConfigError) as error:
        print(f"Antigravity quota: could not publish ({type(error).__name__})", file=sys.stderr)
        return 2
    if outcome == "none":
        print("Antigravity quota: no quota pools reported", file=sys.stderr)
        return 3
    print(f"Antigravity quota: {pools} pools {'published' if outcome == 'written' else 'older than quota.json, skipped'}")
    return 0


def _publish_context(published: Path, observation: Dict[str, Any]) -> bool:
    """Write one context observation and its notice. Holds the ledger lock, so notices stay serialized."""
    relpath = f"calls/context/{observation['s']}/{observation['at']}.jsonl"
    path = published / relpath
    payload = _serialize_record(observation)
    if _read_public(path) != payload and not _atomic_public_bytes(path, payload):
        return False
    _append_notice(published, "context.index", relpath, _read_public(path) or payload)
    return True


def publish_context_observation(ledger: Ledger, parsed: Dict[str, Any], now: float, published: Path) -> bool:
    """Publish this payload's context observation under the hook's HMAC session id.

    The record holds the session, the observation time, the previous distinct
    observation time and the counters only. Failures leave the ledger's last
    observation unchanged and never block the snapshots.
    """
    observation = ledger.next_context(parsed, now)
    if observation is None:
        return False
    try:
        hook = invocation_hook()
        observation["s"] = hook.session_id(invocation_salt(), parsed["sessionId"])
        if not _publish_context(published, observation):
            return False
    except (OSError, ConfigError, ValueError, KeyError, TypeError):
        return False
    ledger.remember_context(parsed["sessionId"], observation)
    return True


def record_statusline_payload(payload: object, now: Optional[float] = None) -> str:
    """Classify, then publish session.json + analytics.json in the same locked step.

    A recognised stale replay changes neither snapshot, so an older session can
    no longer overwrite the current model/quota view. When the payload carries
    a ``quota`` object, quota.json is published too (source ``cli-statusline``).
    """
    published, private = output_dir(), state_dir()
    check_separation(published, private)
    instant = time.time() if now is None else now
    with Ledger(private, published) as ledger:
        ledger.begin()
        try:
            parsed = parse_statusline(payload)
            outcome = ledger.record_statusline(parsed, instant)
            if outcome != "replay":
                publish_context_observation(ledger, parsed, instant, published)
                snapshot = status_snapshot(payload)
                if usable_session_snapshot(snapshot):
                    # Every field, quotas included, is exactly what this payload
                    # reported at observedAt. Quotas it did not report are
                    # omitted, never carried over under a newer timestamp.
                    snapshot["observedAt"] = now_iso(instant)
                    atomic_json(published / "session.json", snapshot)
                ledger.publish(published, instant)
                publish_quota(payload, "cli-statusline", instant, published, private)
            ledger.commit()
        except BaseException:
            ledger.rollback()
            raise
    return outcome


def run_statusline() -> int:
    label = "Antigravity"
    try:
        raw = sys.stdin.read(MAX_STDIN_BYTES + 1)
        if len(raw) > MAX_STDIN_BYTES:
            raise ValueError("payload too large")
        payload = json.loads(raw)
        snapshot = status_snapshot(payload)
        parts = []
        if snapshot["model"]:
            parts.append(str(snapshot["model"]))
        if snapshot["contextPercent"] is not None:
            parts.append(f"ctx {snapshot['contextPercent']:.0f}%")
        label = " · ".join(parts) or label
        record_statusline_payload(payload)
    except (json.JSONDecodeError, OSError, TypeError, ValueError, sqlite3.Error, ConfigError):
        # The host suppresses a status line after repeated failures. Keep its
        # UI usable even when an incomplete payload arrives during startup.
        pass
    print(label)
    return 0


def _mode(path: Path) -> Optional[str]:
    try:
        return oct(stat.S_IMODE(path.stat().st_mode))
    except OSError:
        return None


def doctor() -> int:
    """Report directory modes and separation. Never prints file contents."""
    published, private = output_dir(), state_dir()
    ok = True
    lines: List[str] = []
    try:
        check_separation(published, private)
        lines.append("separation: ok (private state is outside the published directory)")
    except ConfigError as error:
        ok = False
        lines.append(f"separation: FAIL - {error}")
    published_mode = _mode(published)
    lines.append(f"published dir: {published} mode={published_mode or 'missing'}")
    if published_mode is not None and (int(published_mode, 8) & 0o005) != 0o005:
        lines.append(
            "  note: others cannot list/read this directory. A hub container running as a different UID "
            "(e.g. node, UID 1000) may be denied. Point ANTIGRAVITY_USAGE_DIR at a new dedicated directory "
            "(the collector creates it as 0755) or adjust this directory's mode yourself."
        )
    for name in ("history.json", "session.json", "analytics.json", "quota.json"):
        path = published / name
        mode = _mode(path)
        if mode is None:
            lines.append(f"  {name}: missing")
            continue
        size = path.stat().st_size
        readable = (int(mode, 8) & 0o004) == 0o004
        ok = ok and readable
        lines.append(f"  {name}: mode={mode} bytes={size}{'' if readable else '  NOT world-readable: rerun the collector to republish'}")
    private_mode = _mode(private)
    lines.append(f"private state dir: {private} mode={private_mode or 'missing'}")
    if private_mode is not None and int(private_mode, 8) & 0o077:
        lines.append("  note: the private state dir is accessible to other users; chmod 700 it. Never mount it.")
    lines.append(
        "container check: docker compose -f docker-compose.yml -f docker-compose.antigravity.yml exec tracker "
        "sh -c 'id -u; ls -ln /antigravity-usage; wc -c /antigravity-usage/*.json'"
    )
    checkpoint = private / "calls.db"
    checkpoint_mode = _mode(checkpoint)
    if checkpoint_mode is None:
        lines.append("calls checkpoint: missing")
    else:
        lines.append(f"calls checkpoint: mode={checkpoint_mode} bytes={checkpoint.stat().st_size}")
    published_calls = 0
    planner_root = published / "calls" / "planner"
    if planner_root.is_dir():
        for directory, _dirnames, filenames in os.walk(planner_root):
            for filename in filenames:
                if not filename.endswith(".jsonl"):
                    continue
                try:
                    info = os.stat(os.path.join(directory, filename), follow_symlinks=False)
                except OSError:
                    continue
                if stat.S_ISREG(info.st_mode):
                    published_calls += 1
    lines.append(f"calls published: files={published_calls}")
    print("\n".join(lines))
    return 0 if ok else 1


def main() -> int:
    parser = argparse.ArgumentParser(description="Export local Antigravity aggregate usage")
    subcommands = parser.add_subparsers(dest="command", required=True)
    subcommands.add_parser("history", help="Scan conversation summaries once and publish snapshots")
    watch = subcommands.add_parser("watch", help="Refresh history periodically")
    watch.add_argument("--interval", type=float, default=30.0)
    subcommands.add_parser("statusline", help="Record the documented statusLine payload from stdin")
    quota = subcommands.add_parser(
        "quota", help="Publish quota.json only: from stdin (statusLine JSON or `agy -p /quota` output) or --run-agy")
    quota.add_argument("--run-agy", action="store_true", help='run the official read-only `agy --output-format json -p "/quota"` (no shell)')
    quota.add_argument("--agy", help="path to the agy executable (default: PATH, then ~/.local/bin/agy)")
    quota.add_argument("--timeout", type=float, default=AGY_TIMEOUT_SECONDS, help="seconds before agy is killed (1-300)")
    subcommands.add_parser("calls", help="Publish planner transcripts in bounded passes")
    subcommands.add_parser("doctor", help="Check directory modes and state separation")
    args = parser.parse_args()
    if args.command == "statusline":
        return run_statusline()
    if args.command == "quota":
        return run_quota(args.run_agy, args.agy, args.timeout)
    if args.command == "doctor":
        return doctor()
    if args.command == "history":
        write_history()
        return 0
    if args.command == "calls":
        result = run_calls()
        print(
            "readBytes={readBytes} visited={visited} written={written} skipped={skipped} pending={pending}".format(
                **result
            )
        )
        return 0
    return run_watch(args.interval)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except ConfigError as error:
        print(f"antigravity collector: {error}", file=sys.stderr)
        raise SystemExit(2)
