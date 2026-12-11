#!/usr/bin/env python3
"""Idempotent installer for the Codex SessionStart telemetry hook.

Writes ~/.codex/hooks.json (or $CODEX_HOME, or --codex-home). An existing
hooks.json is edited in place: groups that are already there stay
byte-identical, because Codex stores trust against those entries. The new
hook is appended as the last SessionStart group, or an earlier copy of this
hook is replaced in place when its path changed.

    python3 scripts/install-codex-hook.py [--codex-home DIR] [--dry-run]
"""

from __future__ import annotations

import argparse
import errno
import json
import os
import stat
import sys
import tempfile
from pathlib import Path

MARKER = "codex-telemetry-hook.py"
TRUST_MESSAGE = (
    "Codex only runs hooks you trust. Open `codex`, run `/hooks`, "
    "and approve the new SessionStart hook once per machine."
)


def hook_command() -> str:
    repo = Path(__file__).resolve().parent.parent
    hook = repo / "hooks" / "codex-telemetry-hook.py"
    escaped = str(hook).replace("\\", "\\\\").replace('"', '\\"')
    return f'python3 -I -S "{escaped}"'


def install(hooks_path: Path, command: str) -> bool:
    """Insert or update the telemetry hook. True means the file changed."""
    raw = _read_existing(hooks_path)
    if raw is None:
        text = None
    else:
        try:
            text = raw.decode("utf-8")
            json.loads(text)
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError("malformed hooks.json") from exc
    new_text = plan_edit(text, command)
    if new_text is None:
        return False
    if raw is not None:
        backup = hooks_path.with_name(hooks_path.name + ".bak-llm-tracker")
        _write_backup_once(backup, raw)
    _atomic_write(hooks_path, new_text.encode("utf-8"))
    return True


def plan_edit(text: str | None, command: str) -> str | None:
    """Return the new file text, or None when nothing would change."""
    if text is None:
        return _fresh(command)
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError("malformed hooks.json") from exc
    if not isinstance(parsed, dict):
        raise ValueError("hooks.json must be a JSON object")
    start, end = _value_span(text, 0)
    if text[start] != "{":
        raise ValueError("hooks.json must be a JSON object")
    owned = _owned_hooks(text, start)
    if owned:
        return _replace_owned(text, owned, command)
    return _append_group(text, start, end, command)


def _fresh(command: str) -> str:
    doc = {"hooks": {"SessionStart": [_group(command)]}}
    return json.dumps(doc, ensure_ascii=False, indent=2) + "\n"


def _group(command: str) -> dict:
    return {"hooks": [{"type": "command", "command": command, "timeout": 5}]}


def _replace_owned(text: str, owned: list[dict], command: str) -> str | None:
    edits: list[tuple[int, int, str]] = []
    for hook in owned:
        if hook["command"] != command:
            edits.append((hook["command_start"], hook["command_end"], json.dumps(command, ensure_ascii=False)))
        if hook["timeout"] != 5:
            edits.extend(_timeout_edits(text, hook))
    if not edits:
        return None
    return _apply(text, edits)


def _timeout_edits(text: str, hook: dict) -> list[tuple[int, int, str]]:
    if hook["timeout_start"] is not None:
        return [(hook["timeout_start"], hook["timeout_end"], "5")]
    unit = _detect_indent(text)
    last_end = hook["last_value_end"]
    brace = hook["hook_end"] - 1
    if unit is None:
        return [(last_end, last_end, ',"timeout":5')]
    prefix = _line_prefix(text, brace)
    newline_at = brace - len(prefix) - 1
    brace_on_its_own_line = (
        newline_at >= 0 and text[newline_at] == "\n" and text[newline_at + 1 : brace] == prefix
    )
    if not brace_on_its_own_line:
        return [(last_end, last_end, ',"timeout":5')]
    inner = prefix + unit
    replacement_tail = ",\n" + inner + '"timeout": 5' + text[newline_at:brace]
    return [(last_end, brace, replacement_tail)]


def _append_group(text: str, root_start: int, root_end: int, command: str) -> str:
    unit = _detect_indent(text)
    group = _group(command)
    root_items = _object_items(text, root_start)
    hooks = _last(root_items, "hooks")
    if hooks is None:
        rendered = _render_hooks_object(group, unit, _line_prefix(text, root_start))
        return _insert_property(text, root_start, root_end, root_items, "hooks", rendered, unit)
    hooks_start, hooks_end = hooks
    if text[hooks_start] != "{":
        raise ValueError("hooks must be a JSON object")
    hook_items = _object_items(text, hooks_start)
    session = _last(hook_items, "SessionStart")
    if session is None:
        key_prefix = _property_prefix(text, hooks_start, hook_items, unit)
        rendered = _render_group_array(group, unit, key_prefix)
        return _insert_property(text, hooks_start, hooks_end, hook_items, "SessionStart", rendered, unit)
    session_start, session_end = session
    if text[session_start] != "[":
        raise ValueError("SessionStart must be an array")
    return _append_element(text, session_start, session_end, group, unit)


def _render_hooks_object(group: dict, unit: str | None, object_prefix: str) -> str:
    key_prefix = object_prefix + (unit or "")
    array = _render_group_array(group, unit, key_prefix + (unit or ""))
    if unit is None:
        return '{"SessionStart":' + array + "}"
    inner = key_prefix + '"SessionStart": ' + array
    return "{\n" + inner + "\n" + object_prefix + "}"


def _render_group_array(group: dict, unit: str | None, key_prefix: str) -> str:
    if unit is None:
        return "[" + _dump(group, None) + "]"
    block = _indent_block(_dump(group, unit), key_prefix + unit)
    return "[\n" + block + "\n" + key_prefix + "]"


def _insert_property(text, obj_start, obj_end, items, key, value_rendered, unit) -> str:
    key_json = json.dumps(key, ensure_ascii=False)
    colon = ": " if unit is not None or ": " in text[obj_start:obj_end] else ":"
    if unit is None:
        prop = key_json + colon + value_rendered
        if not items:
            return text[: obj_start + 1] + prop + text[obj_end - 1 :]
        last_end = items[-1][2]
        sep = ", " if ": " in text[obj_start:obj_end] else ","
        return text[:last_end] + sep + prop + text[last_end:]
    prefix = _property_prefix(text, obj_start, items, unit)
    prop = prefix + key_json + colon + value_rendered
    if not items:
        close_prefix = _line_prefix(text, obj_start)
        return text[: obj_start + 1] + "\n" + prop + "\n" + close_prefix + text[obj_end - 1 :]
    last_end = items[-1][2]
    return text[:last_end] + ",\n" + prop + text[last_end:]


def _property_prefix(text: str, obj_start: int, items: list, unit: str | None) -> str:
    if items:
        first_value = items[0][1]
        key_pos = text.rfind(json.dumps(items[0][0], ensure_ascii=False), obj_start, first_value)
        if key_pos == -1:
            key_pos = first_value
        return _line_prefix(text, key_pos)
    return _line_prefix(text, obj_start) + (unit or "  ")


def _append_element(text: str, arr_start: int, arr_end: int, value: dict, unit: str | None) -> str:
    elements = _array_elements(text, arr_start)
    if unit is None:
        dumped = _dump(value, None)
        body = text[arr_start:arr_end]
        sep = ", " if ", " in body else ","
        if not elements:
            return text[: arr_start + 1] + dumped + text[arr_end - 1 :]
        last_end = elements[-1][1]
        return text[:last_end] + sep + dumped + text[last_end:]
    dumped = _dump(value, unit)
    if elements:
        prefix = _line_prefix(text, elements[0][0])
        block = _indent_block(dumped, prefix)
        last_end = elements[-1][1]
        return text[:last_end] + ",\n" + block + text[last_end:]
    prefix = _line_prefix(text, arr_start)
    elem_prefix = prefix + unit
    block = _indent_block(dumped, elem_prefix)
    close = prefix
    return text[: arr_start + 1] + "\n" + block + "\n" + close + text[arr_end - 1 :]


def _owned_hooks(text: str, root_start: int) -> list[dict]:
    hooks = _last(_object_items(text, root_start), "hooks")
    if hooks is None:
        return []
    hooks_start, _hooks_end = hooks
    if text[hooks_start] != "{":
        raise ValueError("hooks must be a JSON object")
    owned = []
    for _event, value_start, _value_end in _object_items(text, hooks_start):
        if text[value_start] != "[":
            continue
        for group_start, _group_end in _array_elements(text, value_start):
            if text[group_start] != "{":
                continue
            group_hooks = _last(_object_items(text, group_start), "hooks")
            if group_hooks is None or text[group_hooks[0]] != "[":
                continue
            for hook_start, hook_end in _array_elements(text, group_hooks[0]):
                if text[hook_start] != "{":
                    continue
                fields = _object_items(text, hook_start)
                command_span = _last(fields, "command")
                if command_span is None:
                    continue
                command = json.loads(text[command_span[0] : command_span[1]])
                if not isinstance(command, str) or MARKER not in command:
                    continue
                timeout_span = _last(fields, "timeout")
                timeout = None if timeout_span is None else json.loads(text[timeout_span[0] : timeout_span[1]])
                owned.append(
                    {
                        "command": command,
                        "command_start": command_span[0],
                        "command_end": command_span[1],
                        "timeout": timeout,
                        "timeout_start": None if timeout_span is None else timeout_span[0],
                        "timeout_end": None if timeout_span is None else timeout_span[1],
                        "hook_end": hook_end,
                        "last_value_end": fields[-1][2],
                    }
                )
    return owned


def _apply(text: str, edits: list[tuple[int, int, str]]) -> str:
    for start, end, replacement in sorted(edits, key=lambda item: item[0], reverse=True):
        text = text[:start] + replacement + text[end:]
    return text


def _dump(value, unit: str | None) -> str:
    if unit is None:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return json.dumps(value, ensure_ascii=False, indent=unit)


def _indent_block(dumped: str, prefix: str) -> str:
    return "\n".join(prefix + line if line else line for line in dumped.split("\n"))


def _detect_indent(text: str) -> str | None:
    for line in text.splitlines():
        if not line.strip():
            continue
        whitespace = line[: len(line) - len(line.lstrip(" \t"))]
        if whitespace:
            return whitespace
    return None


def _line_prefix(text: str, index: int) -> str:
    """Leading whitespace on the line that contains index, up to index itself."""
    line_start = text.rfind("\n", 0, index) + 1
    raw = text[line_start:index]
    return raw[: len(raw) - len(raw.lstrip(" \t"))]


def _skip_ws(text: str, index: int) -> int:
    while index < len(text) and text[index] in " \t\r\n":
        index += 1
    return index


def _value_span(text: str, index: int) -> tuple[int, int]:
    index = _skip_ws(text, index)
    _parsed, end = json.JSONDecoder().raw_decode(text, index)
    return index, end


def _object_items(text: str, start: int) -> list[tuple[str, int, int]]:
    if text[start] != "{":
        raise ValueError("expected a JSON object")
    index = start + 1
    decoder = json.JSONDecoder()
    items: list[tuple[str, int, int]] = []
    while True:
        index = _skip_ws(text, index)
        if index >= len(text):
            raise ValueError("unclosed JSON object")
        if text[index] == "}":
            return items
        key, index = decoder.raw_decode(text, index)
        if not isinstance(key, str):
            raise ValueError("JSON object key is not a string")
        index = _skip_ws(text, index)
        if index >= len(text) or text[index] != ":":
            raise ValueError("expected a colon")
        value_start, value_end = _value_span(text, index + 1)
        items.append((key, value_start, value_end))
        index = _skip_ws(text, value_end)
        if index < len(text) and text[index] == ",":
            index += 1
            continue
        if index < len(text) and text[index] == "}":
            return items
        raise ValueError("expected a comma or the end of an object")


def _array_elements(text: str, start: int) -> list[tuple[int, int]]:
    if text[start] != "[":
        raise ValueError("expected a JSON array")
    index = start + 1
    spans: list[tuple[int, int]] = []
    while True:
        index = _skip_ws(text, index)
        if index >= len(text):
            raise ValueError("unclosed JSON array")
        if text[index] == "]":
            return spans
        value_start, value_end = _value_span(text, index)
        spans.append((value_start, value_end))
        index = _skip_ws(text, value_end)
        if index < len(text) and text[index] == ",":
            index += 1
            continue
        if index < len(text) and text[index] == "]":
            return spans
        raise ValueError("expected a comma or the end of an array")


def _last(items: list[tuple[str, int, int]], key: str) -> tuple[int, int] | None:
    found = None
    for name, start, end in items:
        if name == key:
            found = (start, end)
    return found


def _read_existing(path: Path) -> bytes | None:
    """Read a regular hooks file. None when the path is absent.

    Symlinks and other non-regular files are refused before they are opened,
    so a fifo cannot block and a symlink is not followed. O_NOFOLLOW covers
    a swap between the lstat and the open.
    """
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("hooks.json must be a regular file")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise ValueError("hooks.json must be a regular file") from exc
        raise
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("hooks.json must be a regular file")
        chunks: list[bytes] = []
        while True:
            block = os.read(fd, 1024 * 1024)
            if not block:
                break
            chunks.append(block)
        return b"".join(chunks)
    finally:
        os.close(fd)


def _write_backup_once(backup: Path, raw: bytes) -> None:
    """Create the backup once as a private regular file and fsync it.

    Mode 0600 is requested directly so a permissive umask cannot broaden it.
    O_EXCL | O_NOFOLLOW leaves an existing backup, including a symlink, as it is.
    """
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    try:
        fd = os.open(backup, flags, 0o600)
    except FileExistsError:
        return
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            return
        raise
    try:
        view = memoryview(raw)
        while view:
            written = os.write(fd, view)
            if written == 0:
                raise OSError("short write while creating hooks backup")
            view = view[written:]
        os.fsync(fd)
    except Exception:
        try:
            os.unlink(backup)
        except OSError:
            pass
        raise
    finally:
        os.close(fd)


def _atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        os.write(fd, data)
        os.fsync(fd)
        os.close(fd)
        fd = -1
        os.replace(name, path)
        name = ""
    finally:
        if fd >= 0:
            os.close(fd)
        if name:
            try:
                os.unlink(name)
            except OSError:
                pass


def _resolve_home(codex_home: str | None) -> Path:
    if codex_home:
        return Path(codex_home).expanduser()
    env_home = os.environ.get("CODEX_HOME")
    if env_home:
        return Path(env_home).expanduser()
    return Path.home() / ".codex"


def _describe(changed: bool, command: str, dry_run: bool) -> str:
    if not changed:
        line = "SessionStart hook already installed"
    elif dry_run:
        line = f"would update SessionStart hook: {command}"
    else:
        line = f"updated SessionStart hook: {command}"
    return line + "\n" + TRUST_MESSAGE


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Install the Codex SessionStart telemetry hook.")
    parser.add_argument("--codex-home", default=None, help="Codex home (default: $CODEX_HOME or ~/.codex)")
    parser.add_argument("--dry-run", action="store_true", help="print what would change and write nothing")
    args = parser.parse_args(argv)
    home = _resolve_home(args.codex_home)
    hooks_path = home / "hooks.json"
    command = hook_command()
    try:
        if args.dry_run:
            raw = _read_existing(hooks_path)
            text = None if raw is None else raw.decode("utf-8")
            if text is not None:
                json.loads(text)
            new_text = plan_edit(text, command)
            print(_describe(new_text is not None, command, dry_run=True))
            return 0
        changed = install(hooks_path, command)
    except json.JSONDecodeError:
        print("hooks.json is not valid JSON; left unchanged.", file=sys.stderr)
        return 2
    except (UnicodeError, ValueError) as exc:
        message = str(exc) or "refused"
        print(f"hooks.json was left unchanged: {message}", file=sys.stderr)
        return 2
    print(_describe(changed, command, dry_run=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
