import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolStepRow } from "@/types";

const START = Date.UTC(2026, 11, 10, 12, 0, 0);
const RESET = START + 604_800_000;

const encodeBlobKey = (name: string) => {
  const bytes = Buffer.from(name);
  const chars = "abcdefghijklmnopqrstuvwxyz234567";
  let value = 0;
  let bits = 0;
  let out = "";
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

const line = (row: unknown) => JSON.stringify(row) + "\n";

const eventLine = (at: number, type: string, fields: object = {}) =>
  line({ type, ts: new Date(at).toISOString(), ...fields });

const completedLine = (id: string, at = Date.now()) =>
  eventLine(at, "tool_completed", { tool_name: "read_file", tool_call_id: id, duration_ms: 12, outcome: "success" });

let root: string;
let sessionsDir: string;
let cacheDir: string;
let db: Database.Database;
let stopWatcher: (() => void) | null = null;
let ingestMod: typeof import("../grok-ingest");
let quotaMod: typeof import("../grok-quota");
let sessionRowsMod: typeof import("../session-rows");
let watcherMod: typeof import("../grok-watcher");

function writeQuotaBlob(account: string, readAtMs: number, percentUsed: number, nextResetMs: number | null = RESET) {
  mkdirSync(cacheDir, { recursive: true });
  const name = encodeBlobKey(`sand.client.slice.${account}.slot.weekly-usage.cache`);
  const path = join(cacheDir, name);
  writeFileSync(path, JSON.stringify({
    value: {
      kind: "present",
      reading: { readAtMs, usage: { percentUsed, nextResetMs } },
    },
  }));
  const mtime = new Date(readAtMs + 1_000);
  utimesSync(path, mtime, mtime);
}

function createSessionDir(session = "g1", at = Date.now()) {
  const folder = join(sessionsDir, "proj%2Fdemo", session);
  mkdirSync(folder, { recursive: true });
  const events = join(folder, "events.jsonl");
  const initial = eventLine(at - 1_000, "turn_started", { turn_number: 0, model_id: "grok-4.7-build" })
    + completedLine("t1", at - 500)
    + eventLine(at, "turn_ended", { outcome: "completed" });
  writeFileSync(events, initial);
  utimesSync(events, new Date(at), new Date(at));
  return { folder, events };
}

const quotaRows = () => db.prepare("SELECT COUNT(*) FROM quota_samples WHERE provider = 'xai'").pluck().get() as number;

const step = (id: string) =>
  db.prepare("SELECT * FROM tool_steps WHERE machine_id = 'local' AND provider = 'xai' AND step_id = ?")
    .get(id) as ToolStepRow;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  root = mkdtempSync(join(tmpdir(), "grok-watcher-"));
  sessionsDir = join(root, "sessions");
  cacheDir = join(root, "cache");
  vi.stubEnv("LLM_DATA_DIR", root);
  vi.stubEnv("GROK_SESSIONS_DIR", sessionsDir);
  vi.stubEnv("GROK_BOT_CACHE_DIR", cacheDir);
  vi.resetModules();
  db = (await import("@/lib/db")).getDb();
  ingestMod = await import("../grok-ingest");
  quotaMod = await import("../grok-quota");
  sessionRowsMod = await import("../session-rows");
  watcherMod = await import("../grok-watcher");
});

afterEach(() => {
  stopWatcher?.();
  stopWatcher = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  if (db?.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

it("reads quota without a sessions root and discovers the root later", () => {
  writeQuotaBlob("acctA", START, 12);
  const pollSpy = vi.spyOn(ingestMod, "pollGrokSessions");
  const quotaSpy = vi.spyOn(quotaMod, "recordGrokQuota");
  const closeSpy = vi.spyOn(sessionRowsMod, "closeIdleTelemetrySessions");
  const intervalSpy = vi.spyOn(globalThis, "setInterval");
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  const stop = stopWatcher = watcherMod.startGrokTelemetryWatcher();
  expect(intervalSpy).toHaveBeenCalledTimes(2);
  expect(intervalSpy).toHaveBeenNthCalledWith(1, expect.any(Function), 4_000);
  expect(intervalSpy).toHaveBeenNthCalledWith(2, expect.any(Function), 60_000);
  expect(intervalSpy.mock.results.every(r => r.value.hasRef() === false)).toBe(true);
  expect(quotaRows()).toBe(1);
  expect(pollSpy).not.toHaveBeenCalled();

  const { events } = createSessionDir("g1", Date.now());
  vi.advanceTimersByTime(4_000);
  expect(pollSpy).toHaveBeenCalledTimes(1);
  expect(pollSpy).toHaveBeenLastCalledWith({ now: START + 4_000 });
  expect(step("t1")).toMatchObject({ origin: "backfill", updated_at: START + 4_000 });

  appendFileSync(events, completedLine("t9", Date.now()));
  utimesSync(events, new Date(Date.now()), new Date(Date.now()));
  vi.advanceTimersByTime(4_000);
  expect(step("t9")).toMatchObject({ origin: "live", updated_at: START + 8_000 });

  writeQuotaBlob("acctA", Date.now() + 30_000, 15);
  vi.advanceTimersByTime(60_000);
  expect(quotaSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(quotaRows()).toBe(2);

  pollSpy.mockImplementationOnce(() => { throw new Error("boom"); });
  vi.advanceTimersByTime(4_000);
  expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("[grok-telemetry]"), expect.any(Error));
  const n = pollSpy.mock.calls.length;
  vi.advanceTimersByTime(4_000);
  expect(pollSpy.mock.calls.length).toBe(n + 1);

  const qBeforeStop = quotaSpy.mock.calls.length;
  const cBeforeStop = closeSpy.mock.calls.length;
  stop();
  stopWatcher = null;
  vi.advanceTimersByTime(120_000);
  expect(pollSpy.mock.calls.length).toBe(n + 1);
  expect(quotaSpy.mock.calls.length).toBe(qBeforeStop);
  expect(closeSpy.mock.calls.length).toBe(cBeforeStop);
});

it("closes idle sessions after 5 minutes without writes", async () => {
  const { getAgent, getSession } = await import("@/lib/db");
  const closeSpy = vi.spyOn(sessionRowsMod, "closeIdleTelemetrySessions");
  createSessionDir("g1", START);

  stopWatcher = watcherMod.startGrokTelemetryWatcher();
  expect(getSession("grok:g1", "local")?.status).toBe("active");
  expect(getAgent("grok:g1", "local")?.status).toBe("idle");
  expect(closeSpy).toHaveBeenCalledWith(START);

  vi.advanceTimersByTime(300_000);
  expect(getSession("grok:g1", "local")?.status).toBe("active");
  expect(getAgent("grok:g1", "local")?.status).toBe("idle");

  vi.advanceTimersByTime(4_000);
  expect(getSession("grok:g1", "local")).toMatchObject({ status: "completed", updated_at: START + 304_000 });
  expect(getAgent("grok:g1", "local")?.status).toBe("completed");
  expect(closeSpy.mock.calls.length).toBe(1 + 304_000 / 4_000);
});

it("polls when the sessions root is a symlink to a directory", () => {
  const real = join(root, "real-sessions");
  mkdirSync(real, { recursive: true });
  symlinkSync(real, sessionsDir);
  const pollSpy = vi.spyOn(ingestMod, "pollGrokSessions");
  createSessionDir("g1", START);
  stopWatcher = watcherMod.startGrokTelemetryWatcher();
  expect(pollSpy).toHaveBeenCalled();
  expect(step("t1")).toMatchObject({ origin: "backfill" });
});

it("keeps timers running when quota or idle-close throws, skips non-directory roots, and uses custom intervals", () => {
  writeFileSync(sessionsDir, "not a directory");
  const pollSpy = vi.spyOn(ingestMod, "pollGrokSessions");
  const quotaSpy = vi.spyOn(quotaMod, "recordGrokQuota")
    .mockImplementationOnce(() => { throw new Error("quota startup boom"); })
    .mockImplementationOnce(() => { throw new Error("quota tick boom"); });
  const closeSpy = vi.spyOn(sessionRowsMod, "closeIdleTelemetrySessions")
    .mockImplementationOnce(() => { throw new Error("idle startup boom"); })
    .mockImplementationOnce(() => { throw new Error("idle tick boom"); });
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  stopWatcher = watcherMod.startGrokTelemetryWatcher({ intervalMs: 1_000, quotaMs: 5_000 });
  expect(pollSpy).not.toHaveBeenCalled();
  expect(quotaSpy).toHaveBeenCalledTimes(1);
  expect(closeSpy).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(2_000);
  expect(pollSpy).not.toHaveBeenCalled();
  expect(closeSpy).toHaveBeenCalledTimes(3);
  expect(quotaSpy).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(8_000);
  expect(quotaSpy).toHaveBeenCalledTimes(3);
  expect(errorSpy).toHaveBeenCalledTimes(4);
  expect(errorSpy.mock.calls.every(args => typeof args[0] === "string" && args[0].includes("[grok-telemetry]"))).toBe(true);
});

it("registers the Grok telemetry watcher in instrumentation after the Claude watcher", async () => {
  const order: string[] = [];
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.doMock("@/lib/telemetry/retention", () => ({ startPreviewMaintenance: () => order.push("retention") }));
  vi.doMock("@/lib/providers/codex-watcher", () => ({ startCodexWatcher: () => order.push("codex") }));
  vi.doMock("@/lib/providers/claude-watcher", () => ({ startClaudeUsageWatcher: () => order.push("claude") }));
  vi.doMock("@/lib/telemetry/grok-watcher", () => ({ startGrokTelemetryWatcher: () => order.push("grok") }));
  vi.doMock("@/lib/telemetry/antigravity-watcher", () => ({ startAntigravityTelemetryWatcher: () => order.push("antigravity") }));
  vi.doMock("@/lib/telemetry/linker", () => ({ startLinker: () => order.push("linker") }));
  vi.doMock("@/lib/telemetry/quota-sampler", () => ({ startQuotaSampler: () => order.push("quota-sampler") }));
  vi.doMock("@/lib/sync/forwarder", () => ({ startForwarder: () => order.push("forwarder") }));
  try {
    const { register } = await import("@/instrumentation");
    await register();
    expect(order).toEqual(["retention", "codex", "claude", "grok", "antigravity", "linker", "quota-sampler", "forwarder"]);
    vi.stubEnv("NEXT_RUNTIME", "edge");
    await register();
    expect(order).toEqual(["retention", "codex", "claude", "grok", "antigravity", "linker", "quota-sampler", "forwarder"]);
  } finally {
    vi.doUnmock("@/lib/telemetry/retention");
    vi.doUnmock("@/lib/providers/codex-watcher");
    vi.doUnmock("@/lib/providers/claude-watcher");
    vi.doUnmock("@/lib/telemetry/grok-watcher");
    vi.doUnmock("@/lib/telemetry/antigravity-watcher");
    vi.doUnmock("@/lib/telemetry/linker");
    vi.doUnmock("@/lib/telemetry/quota-sampler");
    vi.doUnmock("@/lib/sync/forwarder");
  }
});
