import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TelemetrySessionInput } from "../session-rows";

const NOW = 1_800_000_000_000;
const input: TelemetrySessionInput = {
  provider: "xai", sessionId: "grok:g1", project: "demo", cwd: "/work/demo", entrypoint: "cli",
  startedAt: 1_000, lastActivityAt: NOW - 10_000, description: "demo (Grok)", agentState: "working",
  model: "grok-4.7-build", metadata: { announced_skill_names: ["a"] },
};

let dataDir: string;
let db: typeof import("@/lib/db");
let rows: typeof import("../session-rows");

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "telemetry-session-rows-"));
  vi.stubEnv("LLM_DATA_DIR", dataDir);
  vi.stubEnv("GROK_SESSIONS_DIR", join(dataDir, "grok"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.resetModules();
  db = await import("@/lib/db");
  rows = await import("../session-rows");
});

afterEach(() => {
  db?.getDb().close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

it("treats malformed or non-object stored metadata as empty instead of failing the ingest", () => {
  for (const stored of ["{not json", "[1,2]", "null", "7"]) {
    rows.ensureTelemetrySession(input);
    db.getDb().prepare("UPDATE sessions SET metadata = ? WHERE machine_id = 'local' AND id = ?").run(stored, input.sessionId);
    expect(() => rows.ensureTelemetrySession({ ...input, metadata: { fresh: true } })).not.toThrow();
    expect(JSON.parse(db.getSession(input.sessionId, "local")!.metadata!)).toEqual({ fresh: true });
  }
});

it("keeps legacy reads unchanged", async () => {
  db.ensureAgent("claude-main", "claude-session", "demo", "cli");
  const legacyActivity = () => ({
    trends: db.getAnalyticsTrends(NOW - 60_000, NOW, "hourly"),
    sessions: db.getSessionAnalytics(0, 1e13),
    tools: db.getToolAnalytics(0, 1e13),
    files: db.getFileAnalytics(0, 1e13),
    insights: db.getUsageInsights(0, 1e13),
  });
  const baseline = legacyActivity();
  rows.ensureTelemetrySession(input);
  rows.ensureTelemetrySession({ ...input, provider: "google", sessionId: "google-session" });

  db.createEvent({
    agent_id: "google-session", session_id: "google-session", event_type: "tool_call", tool_name: "Read",
    summary: "read", content: null, files_affected: '["demo.ts"]', timestamp: NOW - 10_000,
  }, "google");
  expect(legacyActivity()).toEqual(baseline);
  expect(db.getToolAnalytics(0, 1e13, "google").tools).toMatchObject([{ tool_name: "Read", call_count: 1 }]);

  expect(db.getSession("grok:g1", "local")).toMatchObject({
    provider: "xai", status: "active", started_at: 1_000, ended_at: NOW - 10_000,
  });
  expect(db.getAgent("grok:g1", "local")).toMatchObject({
    type: "main", status: "working", model: "grok-4.7-build", started_at: 1_000,
  });
  expect(db.listSessions(50).map(r => r.provider)).toEqual(["anthropic"]);
  expect(db.listSessions(50, "xai")).toHaveLength(1);
  expect(db.listSessions(50, "google").map(r => r.session_id)).toEqual(["google-session"]);
  expect(db.getMonitorStats()).toMatchObject({ total_sessions: 1, active_sessions: 1, total_agents: 1 });
  expect(db.getMonitorStats("xai")).toMatchObject({ total_sessions: 1, working_agents: 1 });
  expect(db.listAgents({ current: true }).map(a => a.id)).toEqual(["claude-main"]);
  expect(db.listAgents({ current: true, provider: "xai" }).map(a => a.id)).toEqual(["grok:g1"]);
  expect(db.getAnalyticsOverview(0, 1e13).session_count).toBe(1);

  const xaiOverview = await (await import("@/app/api/analytics/overview/route")).GET(
    new NextRequest("http://localhost/api/analytics/overview?from=0&to=10000000000000&provider=xai"));
  expect(xaiOverview.status).toBe(200);
  expect(await xaiOverview.json()).toEqual({ success: true, data: {
    total_cost: 0, cost_change_pct: 0, session_count: 1, avg_session_duration_ms: NOW - 11_000,
    total_input_tokens: 0, total_output_tokens: 0, top_model: "N/A", top_model_pct: 0,
    tool_call_count: 0, tool_success_rate: 100,
  } });
});

it("tracks the lifecycle", () => {
  const { ensureTelemetrySession, closeIdleTelemetrySessions, TELEMETRY_LIVE_WINDOW_MS } = rows;
  expect(TELEMETRY_LIVE_WINDOW_MS).toBe(300_000);
  ensureTelemetrySession(input);
  ensureTelemetrySession({ ...input, agentState: "idle", lastActivityAt: NOW - 20_000 });
  expect(db.getSession("grok:g1", "local")).toMatchObject({ status: "active", ended_at: NOW - 10_000 });
  expect(db.getAgent("grok:g1", "local")!.status).toBe("idle");

  ensureTelemetrySession({ ...input, lastActivityAt: NOW }, { id: "remote" });
  expect(closeIdleTelemetrySessions(input.lastActivityAt + TELEMETRY_LIVE_WINDOW_MS)).toBe(0);
  expect(closeIdleTelemetrySessions(NOW + TELEMETRY_LIVE_WINDOW_MS)).toBe(1);
  expect(db.getSession("grok:g1", "local")!.status).toBe("completed");
  expect(db.getAgent("grok:g1", "local")!.status).toBe("completed");
  expect(db.getAgent("grok:g1", "remote")!.status).toBe("working");

  const d = db.getDb();
  const seq = () => d.prepare("SELECT sync_seq FROM sessions WHERE id='grok:g1' AND machine_id='local'").pluck().get();
  const before = seq();
  const changes = d.prepare("SELECT total_changes()").pluck();
  const writesBefore = changes.get();
  ensureTelemetrySession({ ...input, agentState: "completed" });
  expect(seq()).toBe(before);
  expect(changes.get()).toBe(writesBefore);

  d.prepare("UPDATE sessions SET metadata=? WHERE id='grok:g1' AND machine_id='local'")
    .run(JSON.stringify({ launch: { host: "h" } }));
  ensureTelemetrySession({ ...input, metadata: { announced_skill_names: ["a", "b"] } });
  expect(JSON.parse(db.getSession("grok:g1", "local")!.metadata!)).toEqual({
    launch: { host: "h" }, announced_skill_names: ["a", "b"],
  });
  expect(db.getSession("grok:g1", "local")!.status).toBe("active");
});

it("keeps the earliest session start and only widens the end", () => {
  vi.setSystemTime(NOW);
  const T0 = 1_700_000_000_000;
  const { ensureTelemetrySession } = rows;
  ensureTelemetrySession({ ...input, startedAt: T0 + 500, lastActivityAt: T0 + 500 });

  const d = db.getDb();
  const seq = () => d.prepare("SELECT sync_seq FROM sessions WHERE id='grok:g1' AND machine_id='local'").pluck().get() as number;
  const before = seq();

  ensureTelemetrySession({ ...input, startedAt: T0, lastActivityAt: T0 + 400 });
  expect(db.getSession("grok:g1", "local")).toMatchObject({ started_at: T0, ended_at: T0 + 500 });
  expect(db.getAgent("grok:g1", "local")).toMatchObject({ started_at: T0 });
  expect(seq()).toBeGreaterThan(before);

  ensureTelemetrySession({ ...input, startedAt: T0 + 900, lastActivityAt: T0 + 900 });
  expect(db.getSession("grok:g1", "local")).toMatchObject({ started_at: T0, ended_at: T0 + 900 });
  expect(db.getAgent("grok:g1", "local")).toMatchObject({ started_at: T0 });
});

it("leaves telemetry sessions to the idle sweep", () => {
  vi.setSystemTime(NOW);
  rows.ensureTelemetrySession(input);
  rows.ensureTelemetrySession({ ...input, provider: "google", sessionId: "google-session" });
  db.createSession({
    id: "claude-stale", status: "active", project: "demo", cwd: "/work/demo", entrypoint: "cli",
    started_at: NOW - 1_000_000, ended_at: NOW - 600_000, metadata: null,
  }, "anthropic");
  db.createAgent({
    id: "claude-stale", session_id: "claude-stale", parent_agent_id: null, type: "main", subagent_type: null,
    description: "claude", status: "working", current_tool: null,
    started_at: NOW - 1_000_000, ended_at: null, metadata: null,
  });

  const xaiBefore = db.getSession("grok:g1", "local")!;
  const googleBefore = db.getSession("google-session", "local")!;
  const xaiAgent = db.getAgent("grok:g1", "local")!;
  const googleAgent = db.getAgent("google-session", "local")!;

  const abandonAt = NOW + 5 * 60 * 1000 + 1;
  vi.setSystemTime(abandonAt);
  expect(db.abandonStaleSessions()).toBe(1);

  expect(db.getSession("grok:g1", "local")).toMatchObject({
    status: "active", ended_at: xaiBefore.ended_at,
  });
  expect(db.getSession("google-session", "local")).toMatchObject({
    status: "active", ended_at: googleBefore.ended_at,
  });
  expect(db.getAgent("grok:g1", "local")).toMatchObject({
    status: xaiAgent.status, started_at: xaiAgent.started_at, ended_at: xaiAgent.ended_at,
  });
  expect(db.getAgent("google-session", "local")).toMatchObject({
    status: googleAgent.status, started_at: googleAgent.started_at, ended_at: googleAgent.ended_at,
  });
  expect(db.getSession("claude-stale", "local")).toMatchObject({
    status: "abandoned", ended_at: abandonAt,
  });
  expect(db.getAgent("claude-stale", "local")).toMatchObject({
    status: "completed", ended_at: abandonAt,
  });
});
