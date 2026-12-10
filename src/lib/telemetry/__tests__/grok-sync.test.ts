import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SyncStream } from "@/types";
import { call, step, turn } from "./fixtures/rows";

const POLL = Date.UTC(2026, 11, 10, 12, 0, 0);
const RESET = POLL + 604_800_000;
const MODEL = "grok-4.7-build";
const COUNTS = { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 400, cacheCreationTokens: 0, reasoningTokens: 60 };

const line = (row: unknown) => JSON.stringify(row) + "\n";

const eventLine = (at: number, type: string, fields: object = {}) =>
  line({ type, ts: new Date(at).toISOString(), ...fields });

const completedLine = (at: number, id: string, duration = 12) =>
  eventLine(at, "tool_completed", { tool_name: "read_file", tool_call_id: id, duration_ms: duration, outcome: "success" });

const updateLine = (at: number, sessionUpdate: string, fields: object) =>
  line({ timestamp: at / 1000, params: { update: { sessionUpdate, ...fields } } });

function encodeBlobKey(name: string): string {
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
}

const quotaKey = (account: string) => `sand.client.slice.${account}.slot.weekly-usage.cache`;
const accountHash = (account: string) => createHash("sha256").update(quotaKey(account)).digest("hex").slice(0, 12);

let root: string;
let dataDir: string;
let sessionsDir: string;
let cacheDir: string;
let openDbs: Database.Database[] = [];

let dbMod: typeof import("@/lib/db");
let grokLive: typeof import("@/lib/monitor/grok-live");
let outbox: typeof import("@/lib/sync/outbox");
let apply: typeof import("@/lib/sync/apply");
let syncTypes: typeof import("@/lib/sync/types");
let store: typeof import("../store");
let ingest: typeof import("../grok-ingest");
let quota: typeof import("../grok-quota");

async function loadModules(dbDir: string) {
  vi.stubEnv("LLM_DATA_DIR", dbDir);
  vi.resetModules();
  dbMod = await import("@/lib/db");
  openDbs.push(dbMod.getDb());
  grokLive = await import("@/lib/monitor/grok-live");
  outbox = await import("@/lib/sync/outbox");
  apply = await import("@/lib/sync/apply");
  syncTypes = await import("@/lib/sync/types");
  store = await import("../store");
  ingest = await import("../grok-ingest");
  quota = await import("../grok-quota");
}

function writeGrokSession(session = "g1", at = POLL) {
  const folder = join(sessionsDir, "proj%2Fdemo", session);
  mkdirSync(folder, { recursive: true });
  const files = {
    "summary.json": line({ created_at: new Date(at - 12_000).toISOString(), info: { cwd: "/work/demo" }, session_kind: "headless" }),
    "announcement_state.json": line({ announced_skill_names: ["skill-a"] }),
    "usage.json": line({
      turns: [{
        turnNumber: 1, endedAt: new Date(at).toISOString(), ...COUNTS, modelCalls: 3,
        modelUsage: { [MODEL]: COUNTS },
      }],
    }),
    "events.jsonl": eventLine(at - 10_000, "turn_started", { turn_number: 0, model_id: MODEL })
      + completedLine(at - 100, "t1", 12)
      + completedLine(at - 50, "t2", 15)
      + eventLine(at, "turn_ended", { outcome: "completed" }),
    "updates.jsonl": updateLine(at - 120, "tool_call", { toolCallId: "t1", rawInput: { path: "/a" } })
      + updateLine(at - 100, "tool_call_update", { toolCallId: "t1", status: "completed", rawOutput: "OK" })
      + updateLine(at - 10, "agent_message_chunk", { content: { type: "text", text: "Done. Token sk-ant-" + "X".repeat(24) } })
      + updateLine(at, "turn_completed", { usage: { ...COUNTS, apiDurationMs: 8200 } }),
  };
  for (const [name, contents] of Object.entries(files)) {
    const path = join(folder, name);
    writeFileSync(path, contents);
    utimesSync(path, new Date(at), new Date(at));
  }
  return {
    folder,
    events: join(folder, "events.jsonl"),
    updates: join(folder, "updates.jsonl"),
    usage: join(folder, "usage.json"),
  };
}

function writeQuotaBlob(account: string, readAtMs: number, percentUsed: number, nextResetMs: number | null = RESET) {
  mkdirSync(cacheDir, { recursive: true });
  const path = join(cacheDir, encodeBlobKey(quotaKey(account)));
  writeFileSync(path, JSON.stringify({
    value: { kind: "present", reading: { readAtMs, usage: { percentUsed, nextResetMs } } },
  }));
  const mtime = new Date(readAtMs + 1_000);
  utimesSync(path, mtime, mtime);
}

function seedHookCopy(sessionId: string, at: number) {
  dbMod.createSession({
    id: sessionId, status: "active", project: "demo", cwd: "/work/demo",
    entrypoint: "cli", started_at: at - 12_000, ended_at: null, metadata: null,
  }, "anthropic");
  dbMod.createAgent({
    id: sessionId, session_id: sessionId, parent_agent_id: null, type: "main",
    subagent_type: null, description: "hook copy", status: "working", current_tool: null,
    started_at: at - 12_000, ended_at: null, metadata: null,
  });
  for (const origin of ["live", "backfill"] as const) {
    store.upsertModelCall(call({
      provider: "anthropic", session_id: sessionId, agent_id: sessionId,
      call_id: `hook-call-${origin}`, origin, ended_at: at, updated_at: at,
    }));
    store.upsertToolStep(step({
      provider: "anthropic", session_id: sessionId, agent_id: sessionId,
      step_id: `hook-step-${origin}`, origin, updated_at: at,
    }));
    store.upsertTurn(turn({
      provider: "anthropic", session_id: sessionId, agent_id: sessionId,
      turn_id: `${sessionId}:turn-${origin}`, origin, started_at: at - 1_000, updated_at: at,
    }));
  }
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(POLL);
  root = mkdtempSync(join(tmpdir(), "grok-sync-"));
  dataDir = join(root, "collector");
  sessionsDir = join(root, "sessions");
  cacheDir = join(root, "cache");
  mkdirSync(dataDir, { recursive: true });
  vi.stubEnv("GROK_SESSIONS_DIR", sessionsDir);
  vi.stubEnv("GROK_BOT_CACHE_DIR", cacheDir);
  openDbs = [];
  await loadModules(dataDir);
});

afterEach(() => {
  for (const d of openDbs) {
    if (d?.open) d.close();
  }
  openDbs = [];
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

it("ships xai rows live and backfill, excludes the hook copy, and applies under a collector id", async () => {
  const { events } = writeGrokSession("g1", POLL);
  expect(grokLive.grokHookSessionIds()).toEqual(["g1"]);

  // Seed a local anthropic hook-copy session g1 with call, step, and turn rows.
  seedHookCopy("g1", POLL);

  // First sweep: existing files ingest as backfill.
  expect(ingest.pollGrokSessions({ now: POLL })).toEqual({ sessions: 1, pending: 0, calls: 1, steps: 2, turns: 1 });

  // Second sweep: later append ingests as live.
  const liveAt = POLL + 5_000;
  vi.setSystemTime(liveAt);
  appendFileSync(events, completedLine(liveAt, "t3", 9));
  utimesSync(events, new Date(liveAt), new Date(liveAt));
  expect(ingest.pollGrokSessions({ now: liveAt })).toEqual({ sessions: 1, pending: 0, calls: 0, steps: 1, turns: 0 });

  // Write one Grok cache blob and record weekly quota.
  writeQuotaBlob("acctA", liveAt, 18, RESET);
  expect(quota.recordGrokQuota()).toBe(true);

  const live = outbox.readOutboxPage(500, ["sessions", "agents", "model_calls", "tool_steps", "turns"]);
  const hist = outbox.readOutboxPage(500, ["model_calls_backfill", "tool_steps_backfill", "turns_backfill"]);
  const quotaPage = outbox.readOutboxPage(500, ["quota_samples"]);

  expect(live.batch.sessions!.map(s => s.id)).toEqual(["grok:g1"]);
  expect(live.batch.agents!.map(a => a.id)).toEqual(["grok:g1"]);
  expect(live.batch.agents![0]).toMatchObject({ id: "grok:g1", session_id: "grok:g1", model: MODEL });
  expect(live.batch.model_calls!.map(r => r.call_id)).toEqual([]);
  expect(hist.batch.model_calls!.map(r => r.call_id)).toEqual(["grok:g1:turn:0"]);
  expect(hist.batch.tool_steps!.map(r => r.step_id).sort()).toEqual(["t1", "t2"]);
  expect(live.batch.tool_steps!.map(r => r.step_id)).toEqual(["t3"]);
  expect(hist.batch.turns!.map(r => r.turn_id)).toEqual(["grok:g1:turn:0"]);
  expect(live.batch.turns!.map(r => r.turn_id)).toEqual([]);
  expect(quotaPage.batch.quota_samples!.map(q => q.window_key)).toEqual(["grok:weekly"]);
  expect(outbox.readOutboxPage(500, ["token_usage"]).batch.token_usage).toEqual([]);
  expect(quotaPage.batch.quota_samples![0]).toMatchObject({
    provider: "xai",
    account_key: accountHash("acctA"),
    window_key: "grok:weekly",
    used_percent: 18,
    resets_at: RESET,
    observed_at: liveAt,
    source: "file",
  });

  // Hook copy rows stay excluded across all streams.
  expect([...live.batch.model_calls!, ...hist.batch.model_calls!].some(r => r.session_id === "g1")).toBe(false);
  expect([...live.batch.tool_steps!, ...hist.batch.tool_steps!].some(r => r.session_id === "g1")).toBe(false);
  expect([...live.batch.turns!, ...hist.batch.turns!].some(r => r.session_id === "g1")).toBe(false);
  expect(live.batch.agents!.some(a => a.session_id === "g1")).toBe(false);

  // Every emitted row passes wire validation.
  const toValidate: [SyncStream, unknown[]][] = [
    ["sessions", live.batch.sessions!],
    ["agents", live.batch.agents!],
    ["model_calls_backfill", hist.batch.model_calls!],
    ["tool_steps", live.batch.tool_steps!],
    ["tool_steps_backfill", hist.batch.tool_steps!],
    ["turns_backfill", hist.batch.turns!],
    ["quota_samples", quotaPage.batch.quota_samples!],
  ];
  for (const [stream, rows] of toValidate) {
    for (const row of rows) {
      expect(syncTypes.validateSyncRow(stream, row), `validateSyncRow(${stream})`).toBeNull();
    }
  }

  // Committing outbox pages advances all cursors so nothing remains pending.
  outbox.commitOutboxPage(live);
  outbox.commitOutboxPage(hist);
  outbox.commitOutboxPage(quotaPage);
  const drained = outbox.readOutboxPage(500);
  expect(drained.more).toBe(false);
  expect(drained.batch.sessions).toEqual([]);
  expect(drained.batch.agents).toEqual([]);
  expect(drained.batch.model_calls).toEqual([]);
  expect(drained.batch.tool_steps).toEqual([]);
  expect(drained.batch.turns).toEqual([]);
  expect(drained.batch.quota_samples).toEqual([]);

  // Snapshot local rows before applying under collector "edge".
  const d = dbMod.getDb();
  const readTable = (table: string, machineId: string) =>
    d.prepare(`SELECT * FROM ${table} WHERE machine_id = ? ORDER BY rowid`).all(machineId);
  const localBefore = {
    sessions: readTable("sessions", "local"),
    agents: readTable("agents", "local"),
    calls: store.listSessionCalls("grok:g1", "local"),
    steps: store.listSessionSteps("grok:g1", "local"),
    hookCalls: store.listSessionCalls("g1", "local"),
    turns: readTable("turns", "local"),
    quota: readTable("quota_samples", "local"),
  };

  // Apply under collector "edge" on the same DB: accepted once, "local" untouched.
  const firstLive = apply.applySyncBatch({ id: "edge" }, { machine_id: "edge", ...live.batch });
  expect(firstLive.rejected).toEqual([]);
  expect(firstLive.accepted).toMatchObject({ sessions: 1, agents: 1, model_calls: 0, tool_steps: 1, turns: 0 });

  const firstHist = apply.applySyncBatch({ id: "edge" }, { machine_id: "edge", ...hist.batch });
  expect(firstHist.rejected).toEqual([]);
  expect(firstHist.accepted).toMatchObject({ model_calls_backfill: 1, tool_steps_backfill: 2, turns_backfill: 1 });

  expect(store.listSessionCalls("grok:g1", "edge")).toMatchObject([{
    provider: "xai",
    call_id: "grok:g1:turn:0",
    turn_id: "grok:g1:turn:0",
    model: MODEL,
    input_tokens: 600,
    output_tokens: 100,
    cache_read_tokens: 400,
    reasoning_tokens: 60,
    latency_ms: 8200,
    latency_source: "turn_api_duration",
    preview: "Done. Token [REDACTED]",
    origin: "backfill",
  }]);
  const edgeSteps = store.listSessionSteps("grok:g1", "edge");
  expect(edgeSteps.map(s => [s.step_id, s.origin]).sort())
    .toEqual([["t1", "backfill"], ["t2", "backfill"], ["t3", "live"]]);
  expect(edgeSteps.find(s => s.step_id === "t1")).toMatchObject({
    provider: "xai",
    call_id: "grok:g1:turn:0",
    turn_id: "grok:g1:turn:0",
    input_preview: '{"path":"/a"}',
    result_preview: "OK",
    outcome: "ok",
    duration_ms: 12,
  });
  const edgeSession = dbMod.getSession("grok:g1", "edge");
  expect(edgeSession).toMatchObject({
    provider: "xai", project: "demo", cwd: "/work/demo", entrypoint: "headless",
  });
  expect(JSON.parse(edgeSession!.metadata!).announced_skill_names).toEqual(["skill-a"]);
  expect(dbMod.getAgent("grok:g1", "edge")).toMatchObject({ id: "grok:g1", session_id: "grok:g1", model: MODEL });
  expect(dbMod.getSession("g1", "edge")).toBeUndefined();
  expect(dbMod.getAgent("g1", "edge")).toBeUndefined();
  expect(store.listSessionCalls("g1", "edge")).toEqual([]);
  expect(store.listSessionSteps("g1", "edge")).toEqual([]);
  expect(d.prepare("SELECT COUNT(*) FROM token_usage WHERE provider = 'xai'").pluck().get()).toBe(0);
  expect(readTable("turns", "edge")).toMatchObject([{
    provider: "xai", turn_id: "grok:g1:turn:0", session_id: "grok:g1", outcome: "completed", origin: "backfill",
  }]);

  // "local" copy stays untouched.
  expect(readTable("sessions", "local")).toEqual(localBefore.sessions);
  expect(readTable("agents", "local")).toEqual(localBefore.agents);
  expect(store.listSessionCalls("grok:g1", "local")).toEqual(localBefore.calls);
  expect(store.listSessionSteps("grok:g1", "local")).toEqual(localBefore.steps);
  expect(store.listSessionCalls("g1", "local")).toEqual(localBefore.hookCalls);
  expect(readTable("turns", "local")).toEqual(localBefore.turns);
  expect(readTable("quota_samples", "local")).toEqual(localBefore.quota);

  // Replay writes nothing to telemetry tables or sync_counter.
  const seqBeforeReplay = d.prepare("SELECT seq FROM sync_counter WHERE id = 1").pluck().get();
  const edgeBeforeReplay = {
    calls: readTable("model_calls", "edge"),
    steps: readTable("tool_steps", "edge"),
    turns: readTable("turns", "edge"),
  };

  const replayHist = apply.applySyncBatch({ id: "edge" }, { machine_id: "edge", ...hist.batch });
  expect(replayHist.rejected).toEqual([]);
  expect(replayHist.accepted).toMatchObject({
    model_calls: 0, model_calls_backfill: 0, tool_steps: 0, tool_steps_backfill: 0, turns: 0, turns_backfill: 0,
  });
  expect(replayHist.duplicates).toBe(4);

  const replayLiveTelemetry = apply.applySyncBatch({ id: "edge" }, {
    machine_id: "edge",
    model_calls: live.batch.model_calls,
    tool_steps: live.batch.tool_steps,
    turns: live.batch.turns,
  });
  expect(replayLiveTelemetry.rejected).toEqual([]);
  expect(replayLiveTelemetry.accepted).toMatchObject({ model_calls: 0, tool_steps: 0, turns: 0 });
  expect(replayLiveTelemetry.duplicates).toBe(1);

  expect(d.prepare("SELECT seq FROM sync_counter WHERE id = 1").pluck().get()).toBe(seqBeforeReplay);
  expect(readTable("model_calls", "edge")).toEqual(edgeBeforeReplay.calls);
  expect(readTable("tool_steps", "edge")).toEqual(edgeBeforeReplay.steps);
  expect(readTable("turns", "edge")).toEqual(edgeBeforeReplay.turns);
  expect(store.listSessionCalls("grok:g1", "local")).toEqual(localBefore.calls);

  // Applying all pages including quota_samples to a separate hub DB accepts quota once and ignores replay.
  const hubDir = join(root, "hub");
  mkdirSync(hubDir, { recursive: true });
  await loadModules(hubDir);
  const hubDb = dbMod.getDb();

  const hubFirst = apply.applySyncBatch({ id: "edge" }, {
    machine_id: "edge",
    sessions: live.batch.sessions,
    agents: live.batch.agents,
    model_calls: [...live.batch.model_calls!, ...hist.batch.model_calls!],
    tool_steps: [...live.batch.tool_steps!, ...hist.batch.tool_steps!],
    turns: [...live.batch.turns!, ...hist.batch.turns!],
    quota_samples: quotaPage.batch.quota_samples,
  });
  expect(hubFirst.rejected).toEqual([]);
  expect(hubFirst.accepted).toMatchObject({
    sessions: 1, agents: 1, model_calls: 0, model_calls_backfill: 1,
    tool_steps: 1, tool_steps_backfill: 2, turns: 0, turns_backfill: 1, quota_samples: 1,
  });
  expect(hubDb.prepare("SELECT provider, account_key, window_key, used_percent, resets_at, observed_at, source FROM quota_samples WHERE machine_id = 'edge'").all())
    .toEqual([{
      provider: "xai",
      account_key: accountHash("acctA"),
      window_key: "grok:weekly",
      used_percent: 18,
      resets_at: RESET,
      observed_at: liveAt,
      source: "file",
    }]);

  const hubSeqBeforeReplay = hubDb.prepare("SELECT seq FROM sync_counter WHERE id = 1").pluck().get();
  const hubReplay = apply.applySyncBatch({ id: "edge" }, {
    machine_id: "edge",
    model_calls: [...live.batch.model_calls!, ...hist.batch.model_calls!],
    tool_steps: [...live.batch.tool_steps!, ...hist.batch.tool_steps!],
    turns: [...live.batch.turns!, ...hist.batch.turns!],
    quota_samples: quotaPage.batch.quota_samples,
  });
  expect(hubReplay.rejected).toEqual([]);
  expect(hubReplay.accepted).toMatchObject({
    model_calls: 0, model_calls_backfill: 0, tool_steps: 0, tool_steps_backfill: 0,
    turns: 0, turns_backfill: 0, quota_samples: 0,
  });
  expect(hubReplay.duplicates).toBe(6);
  expect(hubDb.prepare("SELECT seq FROM sync_counter WHERE id = 1").pluck().get()).toBe(hubSeqBeforeReplay);
});

it("ships live mixed-model turns and remap tombstones on live streams and applies them once", () => {
  const { events, usage } = writeGrokSession("g1", POLL);
  expect(ingest.pollGrokSessions({ now: POLL })).toEqual({ sessions: 1, pending: 0, calls: 1, steps: 2, turns: 1 });
  outbox.commitOutboxPage(outbox.readOutboxPage(500));

  // Usage turn 2 arrives before its matching event turn: ships as live :turn:u2.
  const liveAt = POLL + 15_000;
  vi.setSystemTime(liveAt);
  const half = {
    inputTokens: 500, outputTokens: 50, cachedReadTokens: 200, cacheCreationTokens: 2,
    reasoningTokens: 25, totalTokens: 550, modelCalls: 1,
  };
  const parsedUsage = JSON.parse(readFileSync(usage, "utf8")) as { turns: unknown[] };
  parsedUsage.turns.push({
    turnNumber: 2,
    endedAt: new Date(liveAt).toISOString(),
    inputTokens: 1000,
    outputTokens: 100,
    cachedReadTokens: 400,
    cacheCreationTokens: 4,
    reasoningTokens: 50,
    modelCalls: 2,
    modelUsage: { "grok-4.3-heavy": half, "grok-4.3-fast": half },
  });
  writeFileSync(usage, JSON.stringify(parsedUsage));
  utimesSync(usage, new Date(liveAt), new Date(liveAt));

  expect(ingest.pollGrokSessions({ now: liveAt })).toEqual({ sessions: 1, pending: 0, calls: 1, steps: 0, turns: 0 });
  const unmappedPage = outbox.readOutboxPage(500, ["model_calls", "turns", "deletions"]);
  expect(unmappedPage.batch.model_calls!.map(r => [r.call_id, r.model, r.origin]))
    .toEqual([["grok:g1:turn:u2", "mixed:grok-4.3-fast+grok-4.3-heavy", "live"]]);
  expect(syncTypes.validateSyncRow("model_calls", unmappedPage.batch.model_calls![0])).toBeNull();
  outbox.commitOutboxPage(unmappedPage);

  const firstApply = apply.applySyncBatch({ id: "edge" }, { machine_id: "edge", ...unmappedPage.batch });
  expect(firstApply.rejected).toEqual([]);
  expect(firstApply.accepted).toMatchObject({ model_calls: 1, turns: 0, deletions: 0 });
  expect(store.listSessionCalls("grok:g1", "edge").map(r => r.call_id)).toEqual(["grok:g1:turn:u2"]);

  // Event turn 1 arrives within the join window: remaps :turn:u2 -> :turn:1 and emits a deletion tombstone.
  const remapAt = liveAt + 2_000;
  vi.setSystemTime(remapAt);
  appendFileSync(
    events,
    eventLine(liveAt - 2_000, "turn_started", { turn_number: 1, model_id: "grok-4.3-heavy" })
      + eventLine(liveAt, "turn_ended", { outcome: "completed" }),
  );
  utimesSync(events, new Date(remapAt), new Date(remapAt));

  expect(ingest.pollGrokSessions({ now: remapAt })).toEqual({ sessions: 1, pending: 0, calls: 1, steps: 0, turns: 1 });

  const live = outbox.readOutboxPage(500, ["model_calls", "turns", "deletions"]);
  const hist = outbox.readOutboxPage(500, ["model_calls_backfill", "turns_backfill"]);

  expect(live.batch.model_calls!.map(r => [r.call_id, r.model, r.origin]))
    .toEqual([["grok:g1:turn:1", "mixed:grok-4.3-fast+grok-4.3-heavy", "live"]]);
  expect(live.batch.turns!.map(r => [r.turn_id, r.origin])).toEqual([["grok:g1:turn:1", "live"]]);
  expect(live.batch.deletions).toEqual([{
    table_name: "model_calls",
    row_key: JSON.stringify(["xai", "grok:g1:turn:u2"]),
    deleted_at: expect.any(Number),
  }]);
  expect(hist.batch.model_calls).toEqual([]);
  expect(hist.batch.turns).toEqual([]);
  expect(syncTypes.validateSyncRow("model_calls", live.batch.model_calls![0])).toBeNull();
  expect(syncTypes.validateSyncRow("turns", live.batch.turns![0])).toBeNull();
  expect(syncTypes.validateSyncRow("deletions", live.batch.deletions![0])).toBeNull();
  outbox.commitOutboxPage(live);

  const remapApply = apply.applySyncBatch({ id: "edge" }, { machine_id: "edge", ...live.batch });
  expect(remapApply.rejected).toEqual([]);
  expect(remapApply.accepted).toMatchObject({ model_calls: 1, turns: 1, deletions: 1 });
  expect(store.listSessionCalls("grok:g1", "edge")).toMatchObject([{
    call_id: "grok:g1:turn:1",
    turn_id: "grok:g1:turn:1",
    model: "mixed:grok-4.3-fast+grok-4.3-heavy",
    request_count: 2,
    origin: "live",
  }]);

  const replay = apply.applySyncBatch({ id: "edge" }, { machine_id: "edge", ...live.batch });
  expect(replay.rejected).toEqual([]);
  expect(replay.accepted).toMatchObject({ model_calls: 0, turns: 0, deletions: 0 });
  expect(replay.duplicates).toBe(3);
});
