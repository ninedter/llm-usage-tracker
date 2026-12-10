import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const R1 = 1_796_896_830_000;
const RESET = R1 + 604_800_000;

const key = (name: string) => {
  const bytes = Buffer.from(name);
  const chars = "abcdefghijklmnopqrstuvwxyz234567";
  let value = 0, bits = 0, out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += chars[(value >> bits) & 31];
      value &= (1 << bits) - 1;
    }
  }
  if (bits) out += chars[(value << (5 - bits)) & 31];
  return `${out}.blob`;
};

const blobKey = (account: string) => `sand.client.slice.${account}.slot.weekly-usage.cache`;
const accountKey = (account: string) => createHash("sha256").update(blobKey(account)).digest("hex").slice(0, 12);

let root: string;
let cacheDir: string;
let db: Database.Database;
let recordGrokQuota: typeof import("../grok-quota").recordGrokQuota;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "grok-quota-"));
  cacheDir = join(root, "cache");
  vi.stubEnv("LLM_DATA_DIR", root);
  vi.stubEnv("GROK_BOT_CACHE_DIR", cacheDir);
  vi.stubEnv("GROK_SESSIONS_DIR", join(root, "missing-sessions"));
  vi.resetModules();
  ({ recordGrokQuota } = await import("../grok-quota"));
  db = (await import("@/lib/db")).getDb();
});

afterEach(() => {
  if (db?.open) db.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function writeBlob(account: string, readAtMs: number, percentUsed: number, nextResetMs?: number) {
  const path = join(cacheDir, key(blobKey(account)));
  writeFileSync(path, JSON.stringify({ value: { kind: "present", reading: {
    readAtMs, usage: { percentUsed, nextResetMs },
  } } }));
  // Give the selected blob a deterministic mtime distinct from its reading time.
  const mtime = new Date(readAtMs + 60_000);
  utimesSync(path, mtime, mtime);
}

const rows = () => db.prepare(`
  SELECT provider, account_key, window_key, used_percent, resets_at, observed_at, source
  FROM quota_samples ORDER BY observed_at
`).all();

it("records the cache reading at its own time and separates accounts", () => {
  mkdirSync(cacheDir);
  writeBlob("acctA", R1, 12, RESET);
  expect(recordGrokQuota()).toBe(true);
  const first = {
    provider: "xai", account_key: accountKey("acctA"), window_key: "grok:weekly", used_percent: 12,
    resets_at: RESET, observed_at: R1, source: "file",
  };
  expect(rows()).toEqual([first]);
  expect(recordGrokQuota()).toBe(false);

  writeBlob("acctA", R1 + 60_000, 12, RESET);
  expect(recordGrokQuota()).toBe(false);

  writeBlob("acctA", R1 + 120_000, 15, RESET);
  expect(recordGrokQuota()).toBe(true);

  writeBlob("acctB", R1 + 180_000, 3, RESET);
  expect(recordGrokQuota()).toBe(true);
  expect(db.prepare("SELECT COUNT(DISTINCT account_key) FROM quota_samples").pluck().get()).toBe(2);
  expect(rows()).toEqual([
    first,
    { ...first, used_percent: 15, observed_at: R1 + 120_000 },
    { ...first, account_key: accountKey("acctB"), used_percent: 3, observed_at: R1 + 180_000 },
  ]);
});

it("returns false when the cache directory is missing", () => {
  expect(recordGrokQuota()).toBe(false);
  expect(rows()).toEqual([]);
});

it("clamps percentages and stores an absent reset as null", () => {
  mkdirSync(cacheDir);
  writeBlob("acctA", R1, -5);
  expect(recordGrokQuota()).toBe(true);
  writeBlob("acctA", R1 + 60_000, 125, R1 - 60_000);
  expect(recordGrokQuota()).toBe(true);
  expect(db.prepare("SELECT used_percent, resets_at FROM quota_samples ORDER BY observed_at").all()).toEqual([
    { used_percent: 0, resets_at: null },
    { used_percent: 100, resets_at: R1 - 60_000 },
  ]);
});
