import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { DbProvider, QuotaSampleRow } from "@/types";

const samplerKey = Symbol.for("llm-usage-tracker.quota-sampler");
const RESETS_AT = 3_600_000;
const WORKERS = ["@/lib/telemetry/retention", "@/lib/providers/codex-watcher", "@/lib/providers/claude-watcher",
  "@/lib/telemetry/grok-watcher", "@/lib/telemetry/antigravity-watcher", "@/lib/telemetry/linker", "@/lib/sync/forwarder"];

type Modules = {
  db: typeof import("@/lib/db");
  store: typeof import("@/lib/telemetry/store");
  service: typeof import("@/lib/providers/usage-service");
};

afterEach(() => {
  stopSampler();
  for (const path of WORKERS) vi.doUnmock(path);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetModules();
});

function stopSampler(): void {
  const stop = (globalThis as Record<symbol, unknown>)[samplerKey];
  if (typeof stop === "function") (stop as () => void)();
}

async function boot(): Promise<Modules> {
  stopSampler();
  const dir = mkdtempSync(join(tmpdir(), "quota-sampler-"));
  vi.stubEnv("LLM_DATA_DIR", dir);
  for (const key of ["CODEX_HOME", "CLAUDE_PROJECTS_DIR", "GROK_SESSIONS_DIR", "ANTIGRAVITY_USAGE_DIR"]) {
    mkdirSync(join(dir, key));
    vi.stubEnv(key, join(dir, key));
  }
  vi.stubEnv("HUB_URL", "");
  vi.stubEnv("MACHINE_ID", "");
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("network disabled in tests"); }));
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.resetModules();
  // The Claude OAuth reader never reaches the Keychain here.
  const { ClaudeClient } = await import("@/lib/providers/claude-client");
  vi.spyOn(ClaudeClient, "readClaudeCodeOAuthState").mockResolvedValue({ token: null, expired: false });
  return {
    db: await import("@/lib/db"),
    store: await import("@/lib/telemetry/store"),
    service: await import("@/lib/providers/usage-service"),
  };
}

function mockOtherStarters(): void {
  vi.doMock("@/lib/telemetry/retention", () => ({ startPreviewMaintenance: () => undefined }));
  vi.doMock("@/lib/providers/codex-watcher", () => ({ startCodexWatcher: () => undefined }));
  vi.doMock("@/lib/providers/claude-watcher", () => ({ startClaudeUsageWatcher: () => undefined }));
  vi.doMock("@/lib/telemetry/grok-watcher", () => ({ startGrokTelemetryWatcher: () => undefined }));
  vi.doMock("@/lib/telemetry/antigravity-watcher", () => ({ startAntigravityTelemetryWatcher: () => undefined }));
  vi.doMock("@/lib/telemetry/linker", () => ({ startLinker: () => () => undefined }));
  vi.doMock("@/lib/sync/forwarder", () => ({ startForwarder: () => undefined }));
}

function openaiSample(observedAt: number): QuotaSampleRow {
  return {
    provider: "openai", account_key: "acct-synthetic", window_key: "codex:300m", used_percent: 7,
    resets_at: RESETS_AT, observed_at: observedAt, source: "poll", thread_id: null,
  };
}

/** OpenAI answers at reading time; Claude goes through the real reader and fails without credentials. */
function stubPolls(m: Modules, claude: "real" | "reject" = "real") {
  const real = m.service.getPolledWindows;
  const openaiTimes: number[] = [];
  const claudeTimes: number[] = [];
  const poll = vi.spyOn(m.service, "getPolledWindows").mockImplementation(async provider => {
    if (provider === "openai") {
      openaiTimes.push(Date.now());
      return [openaiSample(Date.now())];
    }
    claudeTimes.push(Date.now());
    if (claude === "reject") throw new Error("synthetic Claude outage");
    return real(provider);
  });
  return { poll, openaiTimes, claudeTimes };
}

function startWorking(m: Modules, provider: DbProvider, sessionId: string, machine = { id: "edge", label: "Edge" }): void {
  m.db.createSession({
    id: sessionId, status: "active", project: "demo", cwd: "/work/demo", entrypoint: "cli",
    started_at: Date.now(), ended_at: null, metadata: null,
  }, provider, machine);
  m.db.createAgent({
    id: `${sessionId}:main`, session_id: sessionId, parent_agent_id: null, type: "main", subagent_type: null,
    description: "", status: "working", current_tool: null, started_at: Date.now(), ended_at: null, metadata: null,
  }, machine.id);
}

it("polls once at active or idle cadence on the hub", async () => {
  const active: Partial<Record<"xai" | "google", number[]>> = {};
  let idlePollTimesMs: number[] = [];
  for (const provider of ["xai", "google"] as const) {
    const m = await boot();
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    mockOtherStarters();
    const { openaiTimes, claudeTimes } = stubPolls(m);
    const lookups = vi.spyOn(m.db, "listAgents");
    const record = vi.spyOn(m.store, "recordQuotaSample");
    const { register } = await import("@/instrumentation");
    await register();

    await vi.advanceTimersByTimeAsync(600_000); // 10 idle minutes
    idlePollTimesMs = [...openaiTimes];
    expect(claudeTimes).toEqual(idlePollTimesMs);

    await vi.advanceTimersByTimeAsync(60_000);
    startWorking(m, provider, `${provider}-s1`); // working only on a collector
    await vi.advanceTimersByTimeAsync(180_000); // through the 840 000 ms deadline
    m.db.updateAgent(`${provider}-s1:main`, { status: "completed", ended_at: Date.now() }, "edge");
    await vi.advanceTimersByTimeAsync(240_000); // idle again: nothing before 1 440 000 ms

    active[provider] = openaiTimes.filter(t => t > 600_000);
    expect(record).toHaveBeenCalledWith(openaiSample(720_000), { heartbeatMs: 900_000 });
    const failedProviderWrites = record.mock.calls.filter(([s]) => s.provider !== "openai");
    expect(failedProviderWrites).toHaveLength(0);
    expect(lookups).toHaveBeenCalledWith({ current: true, status: "working", limit: 1, provider });
    for (const [filters] of lookups.mock.calls) {
      expect(filters).toMatchObject({ current: true, status: "working", limit: 1 });
      expect(["anthropic", "openai", "xai", "google"]).toContain(filters?.provider);
    }
    m.db.getDb().close();
  }

  expect(idlePollTimesMs).toEqual([0, 600_000]);
  expect(active.xai).toEqual([720_000, 840_000]);
  expect(active.google).toEqual([720_000, 840_000]);
});

it("forwards every active-fleet reading and lets the store keep only changes and heartbeats", async () => {
  const m = await boot();
  startWorking(m, "anthropic", "local-s1", { id: "local", label: "Local" });
  const { openaiTimes, claudeTimes } = stubPolls(m, "reject");
  const record = vi.spyOn(m.store, "recordQuotaSample");
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { startQuotaSampler } = await import("@/lib/telemetry/quota-sampler");

  startQuotaSampler();
  await vi.advanceTimersByTimeAsync(0);
  for (let t = 120_000; t <= 960_000; t += 120_000) {
    m.db.updateSession("local-s1", { status: "active" }, "local"); // keep the session fresh
    await vi.advanceTimersByTimeAsync(120_000);
  }

  const unchangedPollWrites = record.mock.calls as [QuotaSampleRow, { heartbeatMs: number }][];
  expect(unchangedPollWrites.map(([s, opts]) => [s.provider, s.used_percent, s.observed_at, opts.heartbeatMs])).toEqual(
    Array.from({ length: 9 }, (_, i) => ["openai", 7, i * 120_000, 900_000]));
  const unchangedPollObservations = m.db.getDb().prepare(
    "SELECT observed_at, source FROM quota_samples ORDER BY observed_at",
  ).all() as Pick<QuotaSampleRow, "observed_at" | "source">[];
  expect(unchangedPollObservations.map(s => [s.observed_at, s.source])).toEqual([[0, "poll"], [960_000, "heartbeat"]]);
  expect(claudeTimes).toEqual(openaiTimes);
  const failedProviderWrites = record.mock.calls.filter(([s]) => s.provider === "anthropic");
  expect(failedProviderWrites).toHaveLength(0);
  expect(logged).toHaveBeenCalledTimes(9);
  expect(logged).toHaveBeenCalledWith("[quota-sampler] anthropic poll failed:", expect.objectContaining({ message: "synthetic Claude outage" }));
  m.db.getDb().close();
});

it("skips a tick while a poll cycle is still in flight", async () => {
  const m = await boot();
  startWorking(m, "openai", "local-s1", { id: "local", label: "Local" });
  let inFlight = 0;
  let maxConcurrentPollCycles = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const pollTimes: number[] = [];
  vi.spyOn(m.service, "getPolledWindows").mockImplementation(async provider => {
    if (provider === "anthropic") return [];
    pollTimes.push(Date.now());
    maxConcurrentPollCycles = Math.max(maxConcurrentPollCycles, ++inFlight);
    if (pollTimes.length === 1) await held;
    inFlight--;
    return [openaiSample(Date.now())];
  });
  const { startQuotaSampler } = await import("@/lib/telemetry/quota-sampler");

  startQuotaSampler();
  m.db.updateSession("local-s1", { status: "active" }, "local");
  await vi.advanceTimersByTimeAsync(240_000); // 120 000 and 240 000 find the first cycle running
  release();
  m.db.updateSession("local-s1", { status: "active" }, "local");
  await vi.advanceTimersByTimeAsync(120_000);

  expect(pollTimes).toEqual([0, 360_000]);
  expect(maxConcurrentPollCycles).toBe(1);
  m.db.getDb().close();
});

it("keeps one process-wide timer across registrations and restarts after stop", async () => {
  const m = await boot();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  mockOtherStarters();
  const { openaiTimes } = stubPolls(m);
  const { register } = await import("@/instrumentation");

  await register();
  const timers = vi.getTimerCount();
  await register();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(timers);
  expect(openaiTimes).toEqual([0]);

  stopSampler();
  expect((globalThis as Record<symbol, unknown>)[samplerKey]).toBeUndefined();
  expect(vi.getTimerCount()).toBe(timers - 1);
  await vi.advanceTimersByTimeAsync(1_200_000);
  expect(openaiTimes).toEqual([0]);

  const { startQuotaSampler } = await import("@/lib/telemetry/quota-sampler");
  const stop = startQuotaSampler();
  expect(startQuotaSampler()).toBe(stop);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(openaiTimes).toEqual([0, 1_200_000, 1_800_000]);
  stop();
  m.db.getDb().close();
});

it("starts no sampler on a collector or outside the nodejs runtime", async () => {
  let collectorStarts = 0;
  let edgeStarts = 0;
  for (const role of ["collector", "edge"] as const) {
    const m = await boot();
    vi.stubEnv("NEXT_RUNTIME", role === "edge" ? "edge" : "nodejs");
    if (role === "collector") {
      vi.stubEnv("HUB_URL", "https://hub.invalid");
      vi.stubEnv("MACHINE_ID", "edge");
    }
    mockOtherStarters();
    const { poll } = stubPolls(m);
    const timers = vi.getTimerCount();
    const { register } = await import("@/instrumentation");
    await register();
    await register();
    await vi.advanceTimersByTimeAsync(1_200_000);
    const starts = poll.mock.calls.length + vi.getTimerCount() - timers +
      ((globalThis as Record<symbol, unknown>)[samplerKey] ? 1 : 0);
    if (role === "collector") collectorStarts = starts;
    else edgeStarts = starts;
    m.db.getDb().close();
  }
  expect(collectorStarts + edgeStarts).toBe(0);
});
