import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const T = Date.UTC(2026, 11, 11, 8, 0, 0);
const A = "2026-12-09T00:00:00Z";
const B = "2026-12-10T00:00:00Z";
const R = "2026-12-14T00:00:00Z";
const watcherKey = Symbol.for("llm-usage-tracker.antigravity-watcher");

let root: string;
let usageDir: string;
let db: Database.Database;
let watcher: typeof import("../antigravity-watcher");
let calls: typeof import("../antigravity-calls");
let client: typeof import("@/lib/providers/antigravity-client");
const stops: Array<() => void> = [];

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(T);
  root = mkdtempSync(join(tmpdir(), "agy-watcher-"));
  usageDir = join(root, "usage");
  mkdirSync(usageDir);
  vi.stubEnv("LLM_DATA_DIR", root);
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", usageDir);
  vi.resetModules();
  db = (await import("@/lib/db")).getDb();
  watcher = await import("../antigravity-watcher");
  calls = await import("../antigravity-calls");
  client = await import("@/lib/providers/antigravity-client");
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  delete (globalThis as Record<symbol, unknown>)[watcherKey];
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  if (db?.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

it("switches to the newer complete observation on a quota-only host", () => {
  const pool = { name: "gemini-weekly", remainingPercent: 80, remainingAmount: null, resetTime: R, disabled: false };
  const other = { ...pool, name: "3p-5h", remainingPercent: 55.5, resetTime: null };
  const amountOnly = { ...pool, name: "amount-only", remainingPercent: null, remainingAmount: 1200, resetTime: null };
  const account = {
    source: "cli-quota-command",
    observedAt: A,
    quotas: [pool, other, { ...pool, name: "gemini-5h", disabled: true }, amountOnly],
  };
  const session = {
    observedAt: B, model: null, inputTokens: null, outputTokens: null, contextPercent: null,
    quotas: [{ ...pool, remainingPercent: 70 }],
  };
  writeFileSync(join(usageDir, "session.json"), JSON.stringify({
    observedAt: "2026-12-08T00:00:00Z", model: null, inputTokens: null, outputTokens: null, contextPercent: null,
    quotas: [{ ...pool, name: "early-only", remainingPercent: 1, resetTime: null }],
  }));
  writeFileSync(join(usageDir, "quota.json"), JSON.stringify(account));
  expect(existsSync(join(usageDir, "calls"))).toBe(false);

  const tuples = () => (db.prepare(`
    SELECT window_key, used_percent, resets_at, observed_at
    FROM quota_samples ORDER BY window_key, observed_at
  `).all() as Array<{ window_key: string; used_percent: number; resets_at: number | null; observed_at: number }>)
    .map(row => [row.window_key, row.used_percent, row.resets_at, row.observed_at]);
  const latest = () => db.prepare(`
    SELECT provider, account_key, window_key, used_percent, resets_at, observed_at, source, thread_id
    FROM quota_samples WHERE window_key = 'antigravity:gemini-weekly'
    ORDER BY observed_at DESC LIMIT 1
  `).get();

  expect(watcher.recordAntigravityQuota()).toBe(2);
  const firstSamples = tuples();
  expect(firstSamples).toEqual([
    ["antigravity:3p-5h", 44.5, null, Date.parse(A)],
    ["antigravity:gemini-weekly", 20, Date.parse(R), Date.parse(A)],
  ]);
  expect(watcher.recordAntigravityQuota()).toBe(0);

  writeFileSync(join(usageDir, "session.json"), JSON.stringify({
    observedAt: A, model: null, inputTokens: null, outputTokens: null, contextPercent: null,
    quotas: [{ ...pool, name: "tie-only", remainingPercent: 10, resetTime: null }],
  }));
  expect(watcher.recordAntigravityQuota()).toBe(0);
  expect(tuples()).toEqual(firstSamples);

  writeFileSync(join(usageDir, "session.json"), JSON.stringify(session));
  expect(watcher.recordAntigravityQuota()).toBe(1);
  expect(latest()).toMatchObject({
    provider: "google", account_key: "default", window_key: "antigravity:gemini-weekly",
    used_percent: 30, resets_at: Date.parse(R), observed_at: Date.parse(B), source: "file", thread_id: null,
  });
  expect(watcher.recordAntigravityQuota()).toBe(0);

  const sameMinuteReset = new Date(Date.parse(R) + 20_000).toISOString();
  writeFileSync(join(usageDir, "quota.json"), JSON.stringify({
    source: "cli-quota-command",
    observedAt: "2026-12-11T00:00:00Z",
    quotas: [{ ...pool, remainingPercent: 70, resetTime: sameMinuteReset }],
  }));
  expect(watcher.recordAntigravityQuota()).toBe(0);
  expect(latest()).toMatchObject({
    used_percent: 30, resets_at: Date.parse(R), observed_at: Date.parse(B), source: "file", thread_id: null,
  });
  expect(db.prepare("SELECT DISTINCT source FROM quota_samples").pluck().all()).toEqual(["file"]);
  expect(tuples()).toEqual([
    ["antigravity:3p-5h", 44.5, null, Date.parse(A)],
    ["antigravity:gemini-weekly", 20, Date.parse(R), Date.parse(A)],
    ["antigravity:gemini-weekly", 30, Date.parse(R), Date.parse(B)],
  ]);

  const mount = join(root, "missing-mount");
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", mount);
  const intervalSpy = vi.spyOn(globalThis, "setInterval");
  const ingestSpy = vi.spyOn(calls, "ingestAntigravityCalls");
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const stop1 = watcher.startAntigravityTelemetryWatcher();
  stops.push(stop1);
  expect(intervalSpy).toHaveBeenCalledTimes(2);
  expect(intervalSpy).toHaveBeenNthCalledWith(1, expect.any(Function), 2_000);
  expect(intervalSpy).toHaveBeenNthCalledWith(2, expect.any(Function), 60_000);
  expect(intervalSpy.mock.results.every(result => result.value.hasRef() === false)).toBe(true);
  expect(ingestSpy).toHaveBeenCalledTimes(1);
  expect(ingestSpy).toHaveBeenCalledWith({ now: T });
  expect(tuples()).toHaveLength(3);

  const stop2 = watcher.startAntigravityTelemetryWatcher();
  stops.push(stop2);
  expect(intervalSpy).toHaveBeenCalledTimes(2);
  expect(ingestSpy).toHaveBeenCalledTimes(1);

  mkdirSync(mount);
  writeFileSync(join(mount, "quota.json"), JSON.stringify({
    source: "cli-quota-command",
    observedAt: "2026-12-12T00:00:00Z",
    quotas: [{ ...pool, remainingPercent: 40 }],
  }));
  expect(existsSync(join(mount, "calls"))).toBe(false);

  vi.advanceTimersByTime(2_000);
  expect(ingestSpy).toHaveBeenLastCalledWith({ now: T + 2_000 });
  expect(tuples()).toHaveLength(3);

  const callsTick = intervalSpy.mock.calls[0][0] as () => void;
  const quotaTick = intervalSpy.mock.calls[1][0] as () => void;
  const readSpy = vi.spyOn(client, "readAntigravityUsage");
  readSpy.mockImplementationOnce(() => {
    quotaTick();
    throw new Error("QUOTA_DO_NOT_LOG_SOURCE");
  });
  const readsBefore = readSpy.mock.calls.length;
  quotaTick();
  expect(readSpy.mock.calls.length).toBe(readsBefore + 1);
  expect(tuples()).toHaveLength(3);
  readSpy.mockRestore();

  ingestSpy.mockImplementationOnce(() => {
    callsTick();
    throw new Error("DO_NOT_LOG_SOURCE");
  });
  const ingestBeforeThrow = ingestSpy.mock.calls.length;
  vi.advanceTimersByTime(2_000);
  expect(ingestSpy.mock.calls.length).toBe(ingestBeforeThrow + 1);
  const logged = errorSpy.mock.calls.flat().map(part => String(part)).join("\n");
  expect(logged).not.toContain("DO_NOT_LOG_SOURCE");
  expect(logged).not.toContain("QUOTA_DO_NOT_LOG_SOURCE");
  expect(logged).toContain("[antigravity-telemetry] calls tick failed");
  expect(logged).toContain("[antigravity-telemetry] quota tick failed");

  vi.advanceTimersByTime(2_000);
  expect(ingestSpy).toHaveBeenLastCalledWith({ now: T + 6_000 });
  vi.advanceTimersByTime(54_000);
  expect(tuples()).toEqual([
    ["antigravity:3p-5h", 44.5, null, Date.parse(A)],
    ["antigravity:gemini-weekly", 20, Date.parse(R), Date.parse(A)],
    ["antigravity:gemini-weekly", 30, Date.parse(R), Date.parse(B)],
    ["antigravity:gemini-weekly", 60, Date.parse(R), Date.parse("2026-12-12T00:00:00Z")],
  ]);

  const readsAfter = vi.spyOn(client, "readAntigravityUsage");
  const ingestAtStop = ingestSpy.mock.calls.length;
  stop1();
  vi.advanceTimersByTime(120_000);
  expect(ingestSpy.mock.calls.length).toBe(ingestAtStop);
  expect(readsAfter.mock.calls.length).toBe(0);
  expect(tuples()).toHaveLength(4);
  stop1();
  stop2();
});
