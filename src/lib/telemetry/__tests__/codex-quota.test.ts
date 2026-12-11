import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { validateSyncRow } from "@/lib/sync/types";
import type { QuotaSampleRow } from "@/types";
import { sample } from "./fixtures/rows";

const readAuth = vi.hoisted(() => vi.fn<typeof import("@/lib/providers/openai-client").OpenAIClient.readCodexAuth>());
vi.mock("@/lib/providers/openai-client", () => ({ OpenAIClient: { readCodexAuth: readAuth } }));

let db: Database.Database;
let dataDir: string;
let recordQuotaSample: typeof import("../store").recordQuotaSample;
let decodeCodexQuota: typeof import("../codex-quota").decodeCodexQuota;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "codex-quota-"));
  vi.stubEnv("LLM_DATA_DIR", dataDir);
  vi.resetModules();
  readAuth.mockReturnValue({ accountId: "acct-codex", accessToken: "synthetic-token" });
  db = (await import("@/lib/db")).getDb();
  ({ recordQuotaSample } = await import("../store"));
  ({ decodeCodexQuota } = await import("../codex-quota"));
});

afterEach(() => {
  if (db?.open) db.close();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

// Rollout timestamps are epoch milliseconds; the sync wire rejects values below 1e12.
const T0 = 1_700_000_000_000;
const info = { total_token_usage: { total_tokens: 100 } };
const weekly = { used_percent: 42, window_minutes: 10080, resets_at: 1799999999 };
function count(time: number, primary: unknown, secondary: unknown = null, usage: typeof info | null = info) {
  return { timestamp: new Date(time).toISOString(), type: "event_msg", payload: {
    type: "token_count", thread_id: "c", info: usage, rate_limits: { primary, secondary },
  } };
}

function ingest(record: unknown) {
  for (const row of decodeCodexQuota(record, "c")) {
    expect(validateSyncRow("quota_samples", row)).toBeNull();
    recordQuotaSample(row);
  }
}

function stored(): QuotaSampleRow[] {
  return db.prepare("SELECT * FROM quota_samples ORDER BY observed_at, window_key").all() as QuotaSampleRow[];
}

it("samples weekly changes even on duplicate counts", () => {
  const jitter = { ...weekly, resets_at: 1800000001 };
  const changed = { ...jitter, used_percent: 43 };
  ingest(count(T0 + 1000, weekly));
  ingest(count(T0 + 2000, jitter));
  ingest(count(T0 + 3000, changed));
  const storedWeekly = stored();
  expect(storedWeekly.map(s => [s.used_percent, s.resets_at])).toEqual([[42, 1799999999000], [43, 1800000001000]]);
  expect(storedWeekly.map(s => s.account_key)).toEqual(["acct-codex", "acct-codex"]);
  expect(storedWeekly.map(s => s.observed_at)).toEqual([T0 + 1000, T0 + 3000]);
  expect(storedWeekly[0]).toMatchObject({ provider: "openai", source: "rollout", thread_id: "c", window_key: "codex:10080m" });
  const keysBeforeSecondary = [...new Set(storedWeekly.map(s => s.window_key))];
  expect(keysBeforeSecondary).toEqual(["codex:10080m"]);

  ingest(count(T0 + 4000, changed, { window_minutes: 300, used_percent: 0 }, null));
  const rows = stored();
  expect(rows).toHaveLength(3);
  expect(rows[2]).toMatchObject({ account_key: "acct-codex", window_key: "codex:300m", used_percent: 0,
    resets_at: null, observed_at: T0 + 4000, source: "rollout", thread_id: "c" });
});

it("uses the default account when local auth is unavailable", () => {
  readAuth.mockReturnValue(null);
  ingest(count(T0 + 1000, weekly));
  expect(stored()).toMatchObject([{ account_key: "default", window_key: "codex:10080m", resets_at: 1799999999000 }]);
});

it("checks windows independently and accepts only owned timestamped counts", () => {
  const secondary = { window_minutes: 300, used_percent: 100, reset_at: 1800000001 };
  for (const primary of [
    null, { ...weekly, used_percent: NaN }, { ...weekly, used_percent: -1 }, { ...weekly, used_percent: 101 },
    { ...weekly, window_minutes: 0 }, { ...weekly, window_minutes: 2.5 },
  ]) {
    expect(decodeCodexQuota(count(1000, primary, secondary), "c")).toMatchObject([
      { window_key: "codex:300m", used_percent: 100, resets_at: 1800000001000 },
    ]);
  }
  const record = count(1000, weekly);
  expect(decodeCodexQuota(record, "other")).toEqual([]);
  expect(decodeCodexQuota({ ...record, timestamp: "invalid" }, "c")).toEqual([]);
  expect(decodeCodexQuota({ ...record, type: "response_item" }, "c")).toEqual([]);
  expect(decodeCodexQuota({ ...record, payload: { ...record.payload, type: "task_complete" } }, "c")).toEqual([]);
});

it("deduplicates historical samples against their predecessor after live ingestion", () => {
  const live = sample({ observed_at: 4000, used_percent: 43 });
  const history = sample({ observed_at: 1000, used_percent: 43 });
  expect(recordQuotaSample(live)).toBe(true);
  expect(recordQuotaSample(history)).toBe(true);
  expect(recordQuotaSample({ ...history, observed_at: 2000, used_percent: 42 })).toBe(true);
  expect(recordQuotaSample({ ...history, observed_at: 3000, used_percent: 42 })).toBe(false);
  expect(stored().map(s => [s.observed_at, s.used_percent])).toEqual([[1000, 43], [2000, 42], [4000, 43]]);
});
