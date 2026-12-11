"""Tests for hooks/secret-patterns.json under Python `re`.

Run: python3 -m unittest discover -s hooks/tests -p 'test_secret_patterns.py'

The patterns are compiled here exactly as agent-monitor-hook.py compiles them
(re.ASCII, re.I for an "i" flag, `$n` replacements turned into `\\g<n>`). The
cases mirror the widened-shape cases in src/lib/telemetry/__tests__/redact.test.ts,
so JavaScript and Python give the same result for the same input. All values
are synthetic.
"""

from __future__ import annotations

import importlib.util
import json
import re
import sys
import time
import unittest
from pathlib import Path

sys.dont_write_bytecode = True  # keep hooks/ free of __pycache__ from these imports

HOOKS = Path(__file__).resolve().parents[1]
PATTERNS_PATH = HOOKS / "secret-patterns.json"

JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c3ludGhldGljLXNpZ25hdHVyZQ"

# (input, expected) pairs; keep in step with redact.test.ts.
CASES = [
    ("AWS_SECRET_ACCESS_KEY=orchid-42", "[REDACTED]"),
    ("aws_secret_access_key = orchid-42", "[REDACTED]"),
    ("AWS_ACCESS_KEY_ID=orchid-42", "[REDACTED]"),
    ("API_KEY=orchid-42", "[REDACTED]"),
    ('{"api_key": "orchid-42"}', "{[REDACTED]}"),
    ('{"apiKey":"orchid-42"}', "{[REDACTED]}"),
    ("awsApiKey=orchid-42", "[REDACTED]"),
    ("s3AccessKeyId: orchid-42", "[REDACTED]"),
    ("x-api-key: orchid-42", "[REDACTED]"),
    ('"private_key_id": "orchid-42"', "[REDACTED]"),
    ("auth-key=orchid-42", "[REDACTED]"),
    ("postgres://user:orchid-42@host/db", "postgres://user:[REDACTED]@host/db"),
    ("https://user:orchid-42@host/repo.git", "https://user:[REDACTED]@host/repo.git"),
    ("REDIS_URL=redis://:orchid-42@host:6379", "REDIS_URL=redis://:[REDACTED]@host:6379"),
    ("Authorization: token orchid-42", "[REDACTED]"),
    ("Proxy-Authorization: Bearer orchid-42", "[REDACTED]"),
    ('"proxy-authorization": "Digest orchid 42"', "[REDACTED]"),
    (JWT, "[REDACTED]"),
    ("got " + JWT + " back", "got [REDACTED] back"),
    # Benign lookalikes stay as they are.
    ("keyboard=1", "keyboard=1"),
    ("monkey: x", "monkey: x"),
    ("key=value", "key=value"),
    ("public_key=orchid-42", "public_key=orchid-42"),
    ("api_keys_count=3", "api_keys_count=3"),
    ("privateKeyPath=/synthetic/id.pem", "privateKeyPath=/synthetic/id.pem"),
    ("https://host/path@v2", "https://host/path@v2"),
    ("https://host:8080/path@v2", "https://host:8080/path@v2"),
    ("ssh://git@host/repo.git", "ssh://git@host/repo.git"),
    ("git@github.com:org/repo.git", "git@github.com:org/repo.git"),
    ("Authorization required", "Authorization required"),
    ('"Authorization": "required"', '"Authorization": "required"'),
    ("eyJhbGciOi.e30.c2ln", "eyJhbGciOi.e30.c2ln"),
    ("eyJdocs.md", "eyJdocs.md"),
]


def load_rules():
    with open(PATTERNS_PATH, encoding="utf-8") as f:
        return json.load(f)


def compile_rules(rules):
    # Same expression as agent-monitor-hook.py.
    return tuple(
        (re.compile(rule["pattern"], re.ASCII | (re.I if "i" in rule["flags"] else 0)),
         re.sub(r"\$(\d+)", lambda m: r"\g<" + m[1] + ">", rule["replacement"]))
        for rule in rules
    )


def mask(compiled, text):
    for pattern, replacement in compiled:
        text = pattern.sub(replacement, text)
    return text


def load_hook():
    spec = importlib.util.spec_from_file_location("_secret_patterns_hook", HOOKS / "agent-monitor-hook.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class SecretPatternTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rules = load_rules()
        cls.compiled = compile_rules(cls.rules)

    def test_every_rule_compiles_with_flags_both_loaders_understand(self):
        self.assertTrue(self.rules)
        for rule in self.rules:
            self.assertEqual(set(rule), {"pattern", "flags", "replacement"})
            # JavaScript honours g and i; Python ignores g and maps i to re.I. Nothing else is shared.
            self.assertIn(rule["flags"], ("g", "gi"), rule["pattern"])
            self.assertNotIn("(?P", rule["pattern"])
            self.assertIsNone(re.search(r"\$(?!\d)", rule["replacement"]))
        self.assertEqual(len(self.compiled), len(self.rules))

    def test_hook_compiles_the_same_rules(self):
        hook = load_hook()
        self.assertEqual(
            [(p.pattern, p.flags, r) for p, r in hook.SECRET_PATTERNS],
            [(p.pattern, p.flags, r) for p, r in self.compiled],
        )

    def test_widened_shapes_and_benign_lookalikes(self):
        hook = load_hook()
        for text, expected in CASES:
            with self.subTest(text=text):
                masked = mask(self.compiled, text)
                self.assertEqual(masked, expected)
                self.assertEqual(mask(self.compiled, masked), expected)
                self.assertEqual(hook.mask_secrets(text), expected)

    def test_adversarial_inputs_stay_linear(self):
        inputs = [
            "word-" * 8000,
            "a" * 50_000,
            "eyJ" + "a" * 50_000,
            "eyJ" + "a." * 25_000,
            "x://" * 12_000,
            "https://" + "a" * 50_000,
            "https://u:" + "a" * 50_000,
            "Authorization: " + "a" * 50_000,
            "Proxy-Authorization: \"" + "a" * 50_000,
            "API_" * 12_000,
            "aws" + "ApiKe" * 10_000,
        ]
        for text in inputs:
            with self.subTest(text=text[:24]):
                start = time.perf_counter()
                mask(self.compiled, text)
                self.assertLess(time.perf_counter() - start, 1.0)


if __name__ == "__main__":
    unittest.main()
