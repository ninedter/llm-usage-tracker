import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sample } from "./fixtures/rows";

let recordQuotaSample: typeof import("../store").recordQuotaSample;
let d: Database.Database;
let dataDir: string;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "telemetry-quota-"));
  vi.stubEnv("LLM_DATA_DIR", dataDir);
  vi.resetModules();
  ({ recordQuotaSample } = await import("../store"));
  d = (await import("@/lib/db")).getDb();
});

afterEach(() => {
  if (d?.open) d.close();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

it("uses observation time and emits heartbeats only for fresh polls", () => {
  const rollout = sample({ observed_at: 1000, resets_at: 119500 });
  expect(recordQuotaSample(rollout)).toBe(true);
  expect(recordQuotaSample({ ...rollout, observed_at: 2000, resets_at: 120500 })).toBe(false);
  expect(d.prepare("SELECT observed_at, resets_at FROM quota_samples").all())
    .toEqual([{ observed_at: 1000, resets_at: 119500 }]);
  expect(recordQuotaSample({ ...rollout, observed_at: 999999 }, { heartbeatMs: 1 })).toBe(false);

  const poll = sample({ provider: "anthropic", window_key: "claude:5h", source: "poll", observed_at: 1000 });
  expect(recordQuotaSample(poll, { heartbeatMs: 120000 })).toBe(true);
  expect(recordQuotaSample({ ...poll, observed_at: 121000 }, { heartbeatMs: 120000 })).toBe(false);
  expect(recordQuotaSample({ ...poll, observed_at: 121001 }, { heartbeatMs: 120000 })).toBe(true);
  expect(d.prepare("SELECT source FROM quota_samples ORDER BY observed_at DESC LIMIT 1").pluck().get())
    .toBe("heartbeat");
  expect(recordQuotaSample({ ...poll, source: "file", observed_at: 999999 }, { heartbeatMs: 1 })).toBe(false);
  expect(recordQuotaSample({ ...poll, observed_at: 999999 })).toBe(false);
  expect(d.prepare("SELECT observed_at, source FROM quota_samples WHERE provider = 'anthropic' ORDER BY observed_at").all())
    .toEqual([{ observed_at: 1000, source: "poll" }, { observed_at: 121001, source: "heartbeat" }]);
});

it("writes changes in percentage or reset minute and ignores exact primary key replays", () => {
  const weekly = sample({ resets_at: 121000, thread_id: "thread-1" });
  expect(recordQuotaSample(weekly)).toBe(true);
  expect(recordQuotaSample({ ...weekly, observed_at: 2000, resets_at: 122000 })).toBe(false);
  const resetChanged = { ...weekly, observed_at: 3000, resets_at: 180000 };
  expect(recordQuotaSample(resetChanged)).toBe(true);
  const percentChanged = { ...resetChanged, observed_at: 4000, used_percent: 13 };
  expect(recordQuotaSample(percentChanged)).toBe(true);

  const stored = d.prepare("SELECT * FROM quota_samples ORDER BY observed_at");
  const beforeReplay = stored.all();
  expect(recordQuotaSample(weekly)).toBe(false);
  expect(stored.all()).toEqual(beforeReplay);
  expect(beforeReplay).toMatchObject([weekly, resetChanged, percentChanged]);

  expect(recordQuotaSample({ ...percentChanged, observed_at: 5000, resets_at: null })).toBe(true);
  expect(recordQuotaSample({ ...percentChanged, observed_at: 6000, resets_at: null })).toBe(false);
  expect(recordQuotaSample({ ...percentChanged, observed_at: 7000, resets_at: 0 })).toBe(true);
  expect(d.prepare("SELECT resets_at FROM quota_samples ORDER BY observed_at").pluck().all())
    .toEqual([121000, 180000, 180000, null, 0]);
});

it("compares independent provider, account, and window series", () => {
  const weekly = sample();
  expect(recordQuotaSample(weekly)).toBe(true);
  expect(recordQuotaSample({ ...weekly, account_key: "another-account" })).toBe(true);
  expect(recordQuotaSample({ ...weekly, window_key: "codex:300m" })).toBe(true);
  // Matching keys isolate the effect of the provider field in this synthetic series.
  expect(recordQuotaSample({ ...weekly, provider: "xai", source: "file" })).toBe(true);
  expect(d.prepare("SELECT COUNT(*) FROM quota_samples").pluck().get()).toBe(4);
});

it("compares the latest observation across machines after an older arrival", () => {
  const latest = sample({ observed_at: 3000, used_percent: 20 });
  expect(recordQuotaSample(latest, undefined, "edge")).toBe(true);
  expect(recordQuotaSample({ ...latest, observed_at: 4000 })).toBe(false);
  expect(recordQuotaSample(sample({ observed_at: 2000 }))).toBe(true);
  expect(recordQuotaSample({ ...latest, observed_at: 4000 })).toBe(false);
  expect(d.prepare("SELECT machine_id, observed_at FROM quota_samples ORDER BY observed_at DESC").all())
    .toEqual([{ machine_id: "edge", observed_at: 3000 }, { machine_id: "local", observed_at: 2000 }]);
});

it("uses a deterministic observer order for equal observation times", () => {
  const first = sample();
  const other = { ...first, used_percent: 20 };
  expect(recordQuotaSample(other, undefined, "z-observer")).toBe(true);
  expect(recordQuotaSample(first, undefined, "a-observer")).toBe(true);
  expect(recordQuotaSample({ ...first, observed_at: 2000 })).toBe(false);
});
