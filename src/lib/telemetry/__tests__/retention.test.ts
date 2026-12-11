import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { call, step } from "./fixtures/rows";

const day = 86_400_000;
const now = 100 * day;
const cutoff = now - 30 * day;
const old = cutoff - 1;
const rollout = "telemetry_events_masked_v2";
let dir: string;
let db: typeof import("@/lib/db");
let store: typeof import("../store");
let d: Database.Database;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "telemetry-retention-"));
  vi.stubEnv("LLM_DATA_DIR", dir);
  vi.useFakeTimers();
  vi.setSystemTime(cutoff);
  vi.resetModules();
  db = await import("@/lib/db");
  store = await import("../store");
  d = db.getDb();
});

afterEach(() => {
  if (d.open) d.close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function readCall(id = "old", machine = "local") {
  return d.prepare("SELECT * FROM model_calls WHERE call_id = ? AND machine_id = ?")
    .get(id, machine) as Record<string, unknown>;
}

function readStep(id = "old", machine = "local") {
  return d.prepare("SELECT * FROM tool_steps WHERE step_id = ? AND machine_id = ?")
    .get(id, machine) as Record<string, unknown>;
}

const oldCall = call({ call_id: "old", ended_at: old, preview: "reply" });
const oldStep = step({ step_id: "old", started_at: old, input_preview: "input", result_preview: "output" });

it("expires offline previews with retention disabled", async () => {
  for (const machine of ["local", "remote"]) {
    store.upsertModelCall(oldCall, machine);
    store.upsertModelCall(call({ call_id: "boundary", ended_at: cutoff, preview: "keep" }), machine);
    store.upsertModelCall(call({ call_id: "empty", ended_at: old }), machine);
    store.upsertToolStep(oldStep, machine);
    store.upsertToolStep({ ...oldStep, step_id: "end", ended_at: old, started_at: cutoff }, machine);
    store.upsertToolStep({ ...oldStep, step_id: "boundary", ended_at: cutoff }, machine);
    store.upsertToolStep({ ...oldStep, step_id: "start-boundary", started_at: cutoff, updated_at: old }, machine);
    store.upsertToolStep({ ...oldStep, step_id: "version", started_at: null, updated_at: old }, machine);
    store.upsertToolStep({ ...oldStep, step_id: "version-boundary", started_at: null, updated_at: cutoff }, machine);
  }
  vi.setSystemTime(now);
  db.setSetting("retention_enabled", "0");
  (await import("@/lib/monitor/maintenance")).maintainMonitor();
  for (const machine of ["local", "remote"]) {
    expect(readCall("old", machine)).toMatchObject({ preview: null, previews_cleared_at: now });
    expect(readCall("empty", machine)).toMatchObject({ preview: null, previews_cleared_at: now });
    expect(readCall("boundary", machine)).toMatchObject({ preview: "keep", previews_cleared_at: null });
    for (const id of ["old", "end", "version"]) {
      expect(readStep(id, machine)).toMatchObject({ input_preview: null, result_preview: null, previews_cleared_at: now });
    }
    for (const id of ["boundary", "start-boundary", "version-boundary"]) {
      expect(readStep(id, machine)).toMatchObject({ input_preview: "input", result_preview: "output", previews_cleared_at: null });
    }
  }
  expect(db.getSetting("last_purge_at")).toBeNull();
});

it("recomputes both hashes without advancing versions or sequences on expiry and replay", async () => {
  store.upsertModelCall(oldCall);
  store.upsertToolStep(oldStep);
  const callSeq = readCall().sync_seq;
  const stepSeq = readStep().sync_seq;
  vi.setSystemTime(now);
  const { clearExpiredPreviews } = await import("../retention");
  expect(clearExpiredPreviews(now)).toEqual({ calls: 1, steps: 1 });
  expect(clearExpiredPreviews(now)).toEqual({ calls: 0, steps: 0 });
  expect(store.upsertModelCall({ ...oldCall, preview: "replayed", updated_at: now })).toBe(false);
  expect(store.upsertToolStep(oldStep)).toBe(false);
  expect(readCall()).toMatchObject({ preview: null, previews_cleared_at: now, sync_seq: callSeq, updated_at: oldCall.updated_at });
  expect(readStep()).toMatchObject({ input_preview: null, result_preview: null, previews_cleared_at: now, sync_seq: stepSeq, updated_at: oldStep.updated_at });
});

it("advances the sequence once when first clearance coincides with a metadata edit", () => {
  store.upsertToolStep(oldStep);
  const seq = readStep().sync_seq as number;
  vi.setSystemTime(now);
  expect(store.upsertToolStep({ ...oldStep, outcome: "ok", updated_at: now })).toBe(true);
  expect(readStep()).toMatchObject({ outcome: "ok", input_preview: null, result_preview: null,
    previews_cleared_at: now, sync_seq: seq + 1, updated_at: now });
});

it("inserts expired backfills and inbound rows with permanently cleared previews", () => {
  vi.setSystemTime(now);
  store.upsertModelCall({ ...oldCall, origin: "backfill" });
  expect(readCall()).toMatchObject({ preview: null, previews_cleared_at: now });
  store.applyInboundToolStep(oldStep, "edge");
  expect(readStep("old", "edge")).toMatchObject({ input_preview: null, result_preview: null, previews_cleared_at: now });
  store.applyInboundToolStep({ ...oldStep, ended_at: now, updated_at: now }, "edge");
  expect(readStep("old", "edge")).toMatchObject({ input_preview: null, result_preview: null, previews_cleared_at: now });
});

it("throttles across a reopen and runs immediately after settings are cleared", async () => {
  store.upsertModelCall(oldCall);
  db.runRetentionIfDue(now - 1);
  d.close();
  vi.resetModules();
  db = await import("@/lib/db");
  d = db.getDb();
  db.runRetentionIfDue(now);
  expect(db.getSetting("last_preview_clear_at")).toBe(String(now - 1));
  expect(readCall().preview).toBe("reply");
  d.prepare("DELETE FROM app_settings").run();
  db.runRetentionIfDue(now);
  expect(readCall().previews_cleared_at).toBe(now);
  d.prepare("DELETE FROM app_settings").run();
  db.runRetentionIfDue(1);
  expect(db.getSetting("last_preview_clear_at")).toBe("1");
});

it("keeps the previous successful sweep time when a sweep fails", () => {
  store.upsertModelCall(oldCall);
  store.upsertToolStep(oldStep);
  db.setSetting("last_preview_clear_at", "1");
  d.exec("CREATE TRIGGER fail_clear BEFORE UPDATE ON tool_steps BEGIN SELECT RAISE(ABORT, 'sweep failed'); END");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(() => db.runRetentionIfDue(now)).not.toThrow();
    expect(db.getSetting("last_preview_clear_at")).toBe("1");
    expect(readCall().preview).toBe("reply");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("[telemetry] preview sweep failed", "SQLITE_CONSTRAINT_TRIGGER");
  } finally {
    log.mockRestore();
  }
});

it("runs the age purge when the preview sweep fails", () => {
  store.upsertModelCall(oldCall);
  store.upsertToolStep(oldStep);
  d.prepare(`INSERT INTO sessions (machine_id, id, status, started_at, updated_at)
    VALUES ('local', 'aged', 'completed', ?, ?)`).run(old, old);
  db.setSetting("retention_enabled", "1");
  db.setSetting("retention_days", "30");
  db.setSetting("last_preview_clear_at", "1");
  d.exec("CREATE TRIGGER fail_clear BEFORE UPDATE ON tool_steps BEGIN SELECT RAISE(ABORT, 'sweep failed'); END");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const result = db.runRetentionIfDue(now);
    expect(result).not.toBeNull();
    expect(result!.deleted.sessions).toBe(1);
    expect(d.prepare("SELECT COUNT(*) FROM sessions").pluck().get()).toBe(0);
    expect(db.getSetting("last_preview_clear_at")).toBe("1");
    expect(db.getSetting("last_purge_at")).toBe(String(now));
    expect(readCall().preview).toBe("reply");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("[telemetry] preview sweep failed", "SQLITE_CONSTRAINT_TRIGGER");
    expect(JSON.stringify(log.mock.calls)).not.toContain("reply");
  } finally {
    log.mockRestore();
  }
});

it("arms the daily retry when the startup sweep fails", async () => {
  const { startPreviewMaintenance } = await import("../retention");
  const busy = new Error("SQLITE_BUSY");
  const read = vi.spyOn(db, "getSetting").mockImplementationOnce(() => { throw busy; });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(() => startPreviewMaintenance()).not.toThrow();
    expect(log).toHaveBeenCalledWith("[telemetry] preview maintenance failed", busy);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(day);
    expect(db.getSetting("last_preview_clear_at")).toBe(String(cutoff + day));
  } finally {
    log.mockRestore();
    read.mockRestore();
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("llm-usage-tracker.preview-maintenance")];
  }
});

it.each(["hub", "collector"])("runs before forwarding and daily without requests on the %s", async role => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("HUB_URL", role === "collector" ? "https://hub.invalid" : "");
  vi.stubEnv("MACHINE_ID", role === "collector" ? "edge" : "");
  vi.doMock("@/lib/providers/codex-watcher", () => ({ startCodexWatcher: vi.fn() }));
  vi.doMock("@/lib/providers/claude-watcher", () => ({ startClaudeUsageWatcher: vi.fn() }));
  vi.doMock("@/lib/telemetry/grok-watcher", () => ({ startGrokTelemetryWatcher: vi.fn() }));
  vi.doMock("@/lib/telemetry/antigravity-watcher", () => ({ startAntigravityTelemetryWatcher: vi.fn() }));
  vi.doMock("@/lib/telemetry/linker", () => ({ startLinker: vi.fn() }));
  vi.doMock("@/lib/telemetry/quota-sampler", () => ({ startQuotaSampler: vi.fn() }));
  vi.doMock("@/lib/sync/forwarder", () => ({
    startForwarder: () => expect(readCall().preview).toBeNull(),
  }));
  store.upsertModelCall(oldCall);
  store.upsertModelCall({ ...oldCall, call_id: "next", ended_at: cutoff });
  vi.setSystemTime(now);
  const { register } = await import("@/instrumentation");
  const interval = vi.spyOn(globalThis, "setInterval");
  try {
    await register();
    await register();
    expect(interval).toHaveBeenCalledTimes(1);
    expect(interval.mock.results[0].value.hasRef()).toBe(false);
    expect(readCall("next").preview).toBe("reply");
    vi.advanceTimersByTime(day);
    expect(readCall("next").previews_cleared_at).toBe(now + day);
    expect(db.getSetting("last_preview_clear_at")).toBe(String(now + day));
  } finally {
    interval.mockRestore();
    vi.doUnmock("@/lib/providers/codex-watcher");
    vi.doUnmock("@/lib/providers/claude-watcher");
    vi.doUnmock("@/lib/telemetry/grok-watcher");
    vi.doUnmock("@/lib/telemetry/antigravity-watcher");
    vi.doUnmock("@/lib/telemetry/linker");
    vi.doUnmock("@/lib/telemetry/quota-sampler");
    vi.doUnmock("@/lib/sync/forwarder");
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("llm-usage-tracker.preview-maintenance")];
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("llm-usage-tracker.linker")];
  }
});

function seedLegacyEvents() {
  const insert = d.prepare(`INSERT INTO agent_events (agent_id,event_type,summary,content,files_affected,timestamp,created_at)
    VALUES ('agent','tool',?,?,?,10,11)`);
  insert.run("token=synthetic", "Authorization: Bearer synthetic", JSON.stringify(["safe", "password=synthetic"]));
  insert.run(null, "clean", '[ "clean" ]');
  db.setSyncCursor("events", { seq: 11, rowid: 2 });
  d.prepare("DELETE FROM app_settings WHERE key = ?").run(rollout);
  return insert;
}

it("masks legacy events in place once and preserves the marker on reopen", async () => {
  seedLegacyEvents();
  const seq = d.prepare("SELECT seq FROM sync_counter").pluck().get();
  const { maskExistingEvents } = await import("../retention");
  expect(maskExistingEvents()).toBe(1);
  expect(maskExistingEvents()).toBe(0);
  expect(d.prepare("SELECT id,created_at,summary,content,files_affected FROM agent_events ORDER BY id").all()).toEqual([
    { id: 1, created_at: 11, summary: "[REDACTED]", content: "[REDACTED]", files_affected: '["safe","[REDACTED]"]' },
    { id: 2, created_at: 11, summary: null, content: "clean", files_affected: '[ "clean" ]' },
  ]);
  expect(db.getSyncCursor("events")).toEqual({ seq: 11, rowid: 2 });
  expect(d.prepare("SELECT seq FROM sync_counter").pluck().get()).toBe(seq);
  d.close();
  vi.resetModules();
  db = await import("@/lib/db");
  d = db.getDb();
  expect(db.getSetting(rollout)).toBe("1");
});

it("withholds the DB after a failed migration chunk and retries from committed pages", async () => {
  const insert = seedLegacyEvents();
  d.transaction(() => {
    for (let i = 0; i < 510; i++) insert.run("token=synthetic", null, null);
    insert.run(null, null, "broken token=synthetic");
  })();
  d.exec("CREATE TRIGGER fail_chunk BEFORE UPDATE ON agent_events WHEN OLD.id = 513 BEGIN SELECT RAISE(ABORT, 'chunk failed'); END");
  d.close();
  vi.resetModules();
  db = await import("@/lib/db");
  expect(() => db.getDb()).toThrow("chunk failed");
  expect(() => db.getDb()).toThrow("chunk failed");
  const raw = new Database(join(dir, "agent-monitor.db"));
  try {
    expect(raw.prepare("SELECT value FROM app_settings WHERE key = ?").get(rollout)).toBeUndefined();
    expect(raw.prepare("SELECT summary FROM agent_events WHERE id=1").pluck().get()).toBe("[REDACTED]");
    expect(raw.prepare("SELECT summary FROM agent_events WHERE id=512").pluck().get()).toBe("token=synthetic");
    raw.exec("DROP TRIGGER fail_chunk");
  } finally {
    raw.close();
  }
  d = db.getDb();
  expect(d.prepare("SELECT files_affected FROM agent_events WHERE id=513").pluck().get()).toBe("broken [REDACTED]");
  expect(db.getSetting(rollout)).toBe("1");
});

it("re-runs the pass once on a database marked only v1, with the widened patterns", async () => {
  d.prepare(`INSERT INTO agent_events (agent_id,event_type,summary,content,files_affected,timestamp,created_at)
    VALUES ('agent','tool','API_KEY=x','clean',NULL,10,11)`).run();
  d.prepare("DELETE FROM app_settings WHERE key = ?").run(rollout);
  db.setSetting("telemetry_events_masked_v1", "1");
  d.close();
  vi.resetModules();
  db = await import("@/lib/db");
  d = db.getDb();
  expect(d.prepare("SELECT summary,content FROM agent_events WHERE id=1").get())
    .toEqual({ summary: "[REDACTED]", content: "clean" });
  expect(db.getSetting(rollout)).toBe("1");
  const { maskExistingEvents } = await import("../retention");
  expect(maskExistingEvents()).toBe(0);
});
