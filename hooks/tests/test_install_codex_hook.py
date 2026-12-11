"""Tests for scripts/install-codex-hook.py.

Run: python3 -m unittest discover -s hooks/tests -p 'test_install_codex_hook.py'

Every run uses a temporary directory whose name contains spaces. Nothing
touches the real ~/.codex.
"""

from __future__ import annotations

import importlib.util
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "install-codex-hook.py"

if not SCRIPT.is_file():
    raise FileNotFoundError(SCRIPT)

_spec = importlib.util.spec_from_file_location("install_codex_hook", SCRIPT)
if _spec is None or _spec.loader is None:
    raise FileNotFoundError(SCRIPT)
install_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(install_mod)

COMMAND = 'python3 -I -S "/repo with spaces/hooks/codex-telemetry-hook.py"'
OTHER_COMMAND = 'python3 -I -S "/other place/hooks/codex-telemetry-hook.py"'
TRUST = (
    "Codex only runs hooks you trust. Open `codex`, run `/hooks`, "
    "and approve the new SessionStart hook once per machine."
)

# Real Codex shape: matcher groups under hooks.SessionStart. The café in the
# first command is how the rewrite proves ensure_ascii=False.
GROUP_ZERO = """{
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "echo caf\u00e9-group-zero"
          }
        ]
      }"""
GROUP_ONE = """{
        "hooks": [
          {
            "type": "command",
            "command": "echo group-one-kept",
            "timeout": 10
          }
        ]
      }"""
PRETTY = """{
  "hooks": {
    "SessionStart": [
      %s,
      %s
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "echo stop-kept"
          }
        ]
      }
    ]
  }
}
""" % (GROUP_ZERO, GROUP_ONE)


def run_cli(home: Path, *args: str) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["CODEX_HOME"] = str(home)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--codex-home", str(home), *args],
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )


class InstallCodexHookTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="codex hook ")
        self.home = Path(self._tmp.name) / "home dir"
        self.home.mkdir()
        self.hooks = self.home / "hooks.json"

    def tearDown(self):
        self._tmp.cleanup()

    def test_appends_a_new_last_group_and_leaves_existing_groups_byte_identical(self):
        """Existing groups stay byte-identical and unchanged when parsed."""
        self.hooks.write_text(PRETTY, encoding="utf-8")
        original_groups = json.loads(PRETTY)["hooks"]["SessionStart"]
        self.assertEqual(len(original_groups), 2)

        changed = install_mod.install(self.hooks, COMMAND)
        self.assertTrue(changed)
        updated = self.hooks.read_text(encoding="utf-8")

        self.assertIn(GROUP_ZERO, updated)
        self.assertIn(GROUP_ONE, updated)
        self.assertLess(updated.index(GROUP_ZERO), updated.index(GROUP_ONE))
        self.assertIn("caf\u00e9-group-zero", updated)
        self.assertNotIn("\\u00e9", updated)

        groups = json.loads(updated)["hooks"]["SessionStart"]
        self.assertEqual(groups[:2], original_groups, "unchanged when parsed")
        self.assertEqual(len(groups), 3)
        hook = groups[2]["hooks"][0]
        self.assertEqual(hook["type"], "command")
        self.assertIn("codex-telemetry-hook.py", hook["command"])
        self.assertIn("-I -S", hook["command"])
        self.assertEqual(hook["command"], COMMAND)
        self.assertEqual(hook["timeout"], 5)
        self.assertLess(updated.index(GROUP_ONE), updated.index("codex-telemetry-hook.py"))

        old_command_indent = _command_indent(PRETTY, "echo caf\u00e9-group-zero")
        new_command_indent = _command_indent(updated, "codex-telemetry-hook.py")
        self.assertEqual(new_command_indent, old_command_indent)
        self.assertEqual(new_command_indent[:2], "  ")

        replaced = install_mod.install(self.hooks, OTHER_COMMAND)
        self.assertTrue(replaced)
        after = self.hooks.read_text(encoding="utf-8")
        self.assertIn(GROUP_ZERO, after)
        self.assertIn(GROUP_ONE, after)
        replaced_groups = json.loads(after)["hooks"]["SessionStart"]
        self.assertEqual(len(replaced_groups), 3)
        self.assertEqual(replaced_groups[:2], original_groups)
        self.assertEqual(replaced_groups[2]["hooks"][0]["command"], OTHER_COMMAND)
        self.assertEqual(replaced_groups[2]["hooks"][0]["timeout"], 5)
        self.assertEqual(json.loads(after)["hooks"]["Stop"], json.loads(PRETTY)["hooks"]["Stop"])

    def test_second_run_changes_nothing(self):
        self.hooks.write_text(PRETTY, encoding="utf-8")
        self.assertTrue(install_mod.install(self.hooks, COMMAND))
        raw = self.hooks.read_bytes()
        self.assertFalse(install_mod.install(self.hooks, COMMAND))
        self.assertEqual(self.hooks.read_bytes(), raw)

    def test_creates_file_when_missing_and_other_events_are_kept(self):
        self.assertFalse(self.hooks.exists())
        created_command = 'python3 -I -S "/repo with spaces/caf\u00e9/codex-telemetry-hook.py"'
        self.assertTrue(install_mod.install(self.hooks, created_command))
        created = self.hooks.read_text(encoding="utf-8")
        self.assertIn("caf\u00e9", created)
        self.assertNotIn("\\u00e9", created)
        doc = json.loads(created)
        self.assertEqual(list(doc["hooks"]), ["SessionStart"])
        hook = doc["hooks"]["SessionStart"][0]["hooks"][0]
        self.assertEqual(hook["command"], created_command)
        self.assertIn("-I -S", hook["command"])
        self.assertEqual(hook["timeout"], 5)
        self.assertIn("\n  ", created)

        other = """{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "echo pre-tool-kept"
          }
        ]
      }
    ]
  }
}
"""
        other_path = self.home / "other hooks.json"
        other_path.write_text(other, encoding="utf-8")
        kept = """{
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "echo pre-tool-kept"
          }
        ]
      }"""
        self.assertTrue(install_mod.install(other_path, COMMAND))
        merged = other_path.read_text(encoding="utf-8")
        self.assertIn(kept, merged)
        parsed = json.loads(merged)
        self.assertEqual(parsed["hooks"]["PreToolUse"], json.loads(other)["hooks"]["PreToolUse"])
        self.assertIn("codex-telemetry-hook.py", parsed["hooks"]["SessionStart"][0]["hooks"][0]["command"])
        self.assertEqual(parsed["hooks"]["SessionStart"][0]["hooks"][0]["timeout"], 5)

    def test_malformed_json_is_refused_and_left_alone(self):
        payload = b"{not json, and not rewritten\n"
        self.hooks.write_bytes(payload)
        proc = run_cli(self.home)
        self.assertEqual(proc.returncode, 2)
        self.assertEqual(self.hooks.read_bytes(), payload)
        self.assertFalse((self.home / "hooks.json.bak-llm-tracker").exists())

    def test_backup_written_once_before_the_first_change(self):
        original = PRETTY.encode("utf-8")
        self.hooks.write_bytes(original)
        backup = self.home / "hooks.json.bak-llm-tracker"
        self.assertTrue(install_mod.install(self.hooks, COMMAND))
        self.assertTrue(backup.is_file())
        self.assertEqual(backup.read_bytes(), original)
        self.assertFalse(install_mod.install(self.hooks, COMMAND))
        self.assertEqual(backup.read_bytes(), original)
        self.assertNotEqual(self.hooks.read_bytes(), original)

    def test_backup_mode_is_0600_under_permissive_umask(self):
        """The backup is created mode 0600 even when umask would allow 0644."""
        original = PRETTY.encode("utf-8")
        self.hooks.write_bytes(original)
        os.chmod(self.hooks, 0o600)
        backup = self.home / "hooks.json.bak-llm-tracker"
        preexisting = b"already backed up\n"
        backup.write_bytes(preexisting)
        os.chmod(backup, 0o640)
        previous = os.umask(0o022)
        try:
            self.assertTrue(install_mod.install(self.hooks, COMMAND))
            self.assertEqual(backup.read_bytes(), preexisting)
            self.assertEqual(stat.S_IMODE(backup.stat().st_mode), 0o640)
            backup.unlink()
            self.hooks.write_bytes(original)
            os.chmod(self.hooks, 0o600)
            self.assertTrue(install_mod.install(self.hooks, COMMAND))
        finally:
            os.umask(previous)
        self.assertTrue(backup.is_file())
        self.assertFalse(backup.is_symlink())
        self.assertEqual(stat.S_IMODE(backup.stat().st_mode), 0o600)
        self.assertEqual(backup.read_bytes(), original)

    def test_symlink_target_is_refused_and_left_untouched(self):
        target = self.home / "real hooks.json"
        original = PRETTY.encode("utf-8")
        target.write_bytes(original)
        self.hooks.symlink_to(target.name)
        proc = run_cli(self.home)
        self.assertEqual(proc.returncode, 2)
        self.assertNotIn("Traceback", proc.stderr)
        self.assertTrue(self.hooks.is_symlink())
        self.assertEqual(os.readlink(self.hooks), target.name)
        self.assertEqual(target.read_bytes(), original)
        self.assertFalse((self.home / "hooks.json.bak-llm-tracker").exists())
        dry = run_cli(self.home, "--dry-run")
        self.assertEqual(dry.returncode, 2)
        self.assertTrue(self.hooks.is_symlink())
        self.assertEqual(target.read_bytes(), original)

    def test_non_regular_hooks_file_is_refused_and_left_untouched(self):
        self.hooks.mkdir()
        marker = self.hooks / "keep.txt"
        marker.write_text("leave me", encoding="utf-8")
        proc = run_cli(self.home)
        self.assertEqual(proc.returncode, 2)
        self.assertNotIn("Traceback", proc.stderr)
        self.assertTrue(self.hooks.is_dir())
        self.assertFalse(self.hooks.is_symlink())
        self.assertEqual(marker.read_text(encoding="utf-8"), "leave me")
        self.assertFalse((self.home / "hooks.json.bak-llm-tracker").exists())

    def test_dry_run_prints_and_writes_nothing(self):
        self.hooks.write_text(PRETTY, encoding="utf-8")
        before = self.hooks.read_bytes()
        siblings = sorted(p.name for p in self.home.iterdir())
        proc = run_cli(self.home, "--dry-run")
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(self.hooks.read_bytes(), before)
        self.assertEqual(sorted(p.name for p in self.home.iterdir()), siblings)
        self.assertIn("codex-telemetry-hook.py", proc.stdout)
        self.assertNotIn("echo caf\u00e9-group-zero", proc.stdout)
        self.assertNotIn("echo group-one-kept", proc.stdout)
        self.assertNotIn("echo stop-kept", proc.stdout)

        empty = Path(self._tmp.name) / "empty home"
        empty.mkdir()
        missing = empty / "hooks.json"
        proc = run_cli(empty, "--dry-run")
        self.assertEqual(proc.returncode, 0)
        self.assertFalse(missing.exists())
        self.assertEqual(list(empty.iterdir()), [])
        self.assertIn("codex-telemetry-hook.py", proc.stdout)

    def test_cli_prints_trust_reminder_and_never_prints_other_commands(self):
        doc = {
            "hooks": {
                "SessionStart": [
                    {"matcher": "", "hooks": [{"type": "command", "command": "UNIQUE-GROUP-ZERO-DO-NOT-PRINT"}]},
                    {"hooks": [{"type": "command", "command": "UNIQUE-GROUP-ONE-DO-NOT-PRINT", "timeout": 10}]},
                ]
            }
        }
        self.hooks.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
        proc = run_cli(self.home)
        self.assertEqual(proc.returncode, 0)
        self.assertIn("/hooks", proc.stdout)
        self.assertIn("approve", proc.stdout)
        self.assertIn(TRUST, proc.stdout)
        combined = proc.stdout + proc.stderr
        self.assertNotIn("UNIQUE-GROUP-ZERO-DO-NOT-PRINT", combined)
        self.assertNotIn("UNIQUE-GROUP-ONE-DO-NOT-PRINT", combined)
        written = json.loads(self.hooks.read_text(encoding="utf-8"))
        command = written["hooks"]["SessionStart"][-1]["hooks"][0]["command"]
        repo_hook = str(REPO / "hooks" / "codex-telemetry-hook.py")
        self.assertEqual(command, f'python3 -I -S "{repo_hook}"')
        self.assertIn("-I -S", command)
        self.assertEqual(written["hooks"]["SessionStart"][-1]["hooks"][0]["timeout"], 5)
        self.assertEqual(written["hooks"]["SessionStart"][0]["hooks"][0]["command"], "UNIQUE-GROUP-ZERO-DO-NOT-PRINT")
        self.assertEqual(written["hooks"]["SessionStart"][1]["hooks"][0]["command"], "UNIQUE-GROUP-ONE-DO-NOT-PRINT")


def _command_indent(text: str, needle: str) -> str:
    for line in text.splitlines():
        if needle in line:
            return line[: len(line) - len(line.lstrip(" \t"))]
    raise AssertionError(f"no line contains {needle!r}")


if __name__ == "__main__":
    unittest.main()
