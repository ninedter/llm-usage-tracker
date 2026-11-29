import { describe, it, expect, beforeAll, vi } from "vitest";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NextRequest } from "next/server";

let db: typeof import("@/lib/db");
let agentsRoute: typeof import("@/app/api/monitor/agents/route");
let eventsRoute: typeof import("@/app/api/monitor/events/route");
let sessionsRoute: typeof import("@/app/api/monitor/sessions/route");

const NOW = Date.now();
const MINI = "mini";
const LAPTOP = "laptop";

beforeAll(async () => {
  process.env.LLM_DATA_DIR = mkdtempSync(join(tmpdir(), "monitor-current-"));
  vi.stubEnv("GROK_SESSIONS_DIR", join(process.env.LLM_DATA_DIR, "grok-sessions"));
  db = await import("@/lib/db");
  agentsRoute = await import("@/app/api/monitor/agents/route");
  eventsRoute = await import("@/app/api/monitor/events/route");
  sessionsRoute = await import("@/app/api/monitor/sessions/route");

  const session = (id: string, status: string, machine = "local", provider: "anthropic" | "openai" = "anthropic") =>
    db.createSession({ id, status: status as never, project: id, cwd: "/w", entrypoint: "cli", started_at: NOW - 60_000, ended_at: null, metadata: null },
      provider, { id: machine, label: machine });
  const agent = (id: string, sessionId: string, status: string, machine = "local") =>
    db.createAgent({ id, session_id: sessionId, parent_agent_id: null, type: "main", subagent_type: null, description: id,
      status: status as never, current_tool: null, started_at: NOW - 30_000, ended_at: null, metadata: null }, machine);
  const event = (agentId: string, sessionId: string, type: string, machine = "local", ts = NOW - 1_000) =>
    db.createEvent({ agent_id: agentId, session_id: sessionId, event_type: type as never, tool_name: null, summary: `${sessionId} ${type}`,
      content: null, files_affected: null, timestamp: ts }, "anthropic", null, machine);

  // A live session with a working main agent, an idle subagent, a finished one and in-session events (incl. a pause).
  session("live", "active");
  agent("live-main", "live", "working");
  agent("live-sub", "live", "idle");
  agent("live-done", "live", "completed");
  event("live-main", "live", "tool_call");
  event("live-main", "live", "stop");
  // Old sessions that must never replay as current.
  session("ended", "completed");
  agent("ended-main", "ended", "completed");
  event("ended-main", "ended", "session_end", "local", NOW - 3_600_000);
  session("abandoned", "abandoned");
  agent("abandoned-main", "abandoned", "idle"); // stale agent row left behind
  event("abandoned-main", "abandoned", "tool_call", "local", NOW - 10_000);
  // Same session id on two machines: only the laptop's is still running.
  session("shared", "active", LAPTOP);
  agent("shared-main", "shared", "working", LAPTOP);
  event("shared-main", "shared", "tool_call", LAPTOP);
  // Still marked active but idle past the 5-minute cutoff, before any stats sweep ran.
  session("stale", "active");
  agent("stale-main", "stale", "working");
  event("stale-main", "stale", "tool_call", "local", NOW - 6 * 60_000);
  db.getDb().prepare("UPDATE sessions SET updated_at = ? WHERE id = 'stale'").run(NOW - 6 * 60_000);
  session("shared", "completed", MINI);
  agent("shared-main-mini", "shared", "working", MINI); // its session ended: not current
  event("shared-main-mini", "shared", "tool_call", MINI);
});

const get = async (route: { GET: (req: NextRequest) => Promise<Response> }, path: string) => {
  const json = await (await route.GET(new NextRequest(`http://localhost${path}`))).json();
  expect(json.success).toBe(true);
  return json.data;
};

describe("monitor scope=current", () => {
  it("lists only active sessions, machine-aware", async () => {
    const sessions = await get(sessionsRoute, "/api/monitor/sessions?scope=current");
    expect(sessions.map((s: { session_id: string; machine_id: string }) => `${s.machine_id}/${s.session_id}`).sort())
      .toEqual(["laptop/shared", "local/live"]);
    const live = sessions.find((s: { session_id: string }) => s.session_id === "live");
    expect(live.event_count).toBe(2);
  });

  it("lists only working/idle agents of active sessions", async () => {
    const agents = await get(agentsRoute, "/api/monitor/agents?limit=200&scope=current");
    expect(agents.map((a: { id: string }) => a.id).sort()).toEqual(["live-main", "live-sub", "shared-main"]);
    const mini = await get(agentsRoute, `/api/monitor/agents?scope=current&machine=${MINI}`);
    expect(mini).toEqual([]);
  });

  it("feeds only events of active sessions, keeping in-session events such as a pause", async () => {
    const events = await get(eventsRoute, "/api/monitor/events?limit=100&scope=current");
    const rows = events.map((e: { machine_id: string; session_id: string; event_type: string }) => `${e.machine_id}/${e.session_id}/${e.event_type}`).sort();
    expect(rows).toEqual(["laptop/shared/tool_call", "local/live/stop", "local/live/tool_call"]);
  });

  it("leaves the broader defaults unchanged for Analytics and other callers", async () => {
    expect((await get(sessionsRoute, "/api/monitor/sessions")).length).toBe(6);
    expect((await get(agentsRoute, "/api/monitor/agents?limit=200")).length).toBe(8);
    expect((await get(eventsRoute, "/api/monitor/events?limit=100")).length).toBe(7);
    expect(db.listSessions(50).length).toBe(6);
    expect(db.listRecentEvents(100).length).toBe(7);
  });

  it.each<[string, Parameters<typeof db.listRecentEvents>, unknown[]]>([
    ["unscoped", [100, undefined, undefined, true], [NOW, 100]],
    ["provider + machine scoped", [100, "anthropic", "local", true], [NOW, "anthropic", "local", 100]],
  ])("plans the %s current event feed session-first, never scanning the event history", (_label, args, params) => {
    const d = db.getDb();
    const prepare = d.prepare.bind(d);
    const captured: string[] = [];
    const spy = vi.spyOn(d, "prepare").mockImplementation(((sql: string) => { captured.push(sql); return prepare(sql); }) as typeof d.prepare);
    try {
      db.listRecentEvents(...args);
    } finally {
      spy.mockRestore();
    }
    const sql = captured.find((q) => q.includes("agent_events"));
    expect(sql).toBeDefined();
    const plan = (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail);
    const sessionStep = plan.findIndex((detail) => /^SEARCH s USING (COVERING )?INDEX idx_sessions_/.test(detail));
    const eventStep = plan.findIndex((detail) => /^SEARCH e USING INDEX idx_events_machine_session/.test(detail));
    expect(sessionStep).toBeGreaterThanOrEqual(0);
    expect(eventStep).toBeGreaterThan(sessionStep);
    expect(plan.some((detail) => /idx_events_timestamp|SCAN e\b|SCAN agent_events/.test(detail))).toBe(false);
  });

  it("combines with the provider filter", async () => {
    expect(await get(sessionsRoute, "/api/monitor/sessions?scope=current&provider=openai")).toEqual([]);
    expect((await get(eventsRoute, "/api/monitor/events?scope=current&provider=anthropic")).length).toBe(3);
  });
});

describe("agent timeline scoped by machine + agent", () => {
  let timelineRoute: typeof import("@/app/api/monitor/events/[agentId]/route");
  const timeline = async (agentId: string, query = "") => {
    const res = await timelineRoute.GET(new NextRequest(`http://localhost/api/monitor/events/${agentId}${query}`), { params: Promise.resolve({ agentId }) });
    return { status: res.status, json: await res.json() };
  };

  beforeAll(async () => {
    timelineRoute = await import("@/app/api/monitor/events/[agentId]/route");
    // The same agent id on two machines: running on the laptop, long finished on the mini.
    for (const [machine, status, summary, ts] of [[LAPTOP, "active", "laptop live", NOW - 2_000], [MINI, "completed", "mini ended", NOW - 7_200_000]] as const) {
      db.createSession({ id: "dup-session", status: status as never, project: "dup", cwd: "/w", entrypoint: "cli", started_at: ts, ended_at: null, metadata: null },
        "anthropic", { id: machine, label: machine });
      db.createAgent({ id: "dup-agent", session_id: "dup-session", parent_agent_id: null, type: "main", subagent_type: null, description: summary,
        status: (status === "active" ? "working" : "completed") as never, current_tool: null, started_at: ts, ended_at: null, metadata: null }, machine);
      db.createEvent({ agent_id: "dup-agent", session_id: "dup-session", event_type: "tool_call" as never, tool_name: null, summary,
        content: null, files_affected: null, timestamp: ts }, "anthropic", null, machine);
    }
  });

  it("returns only the requested machine's events for a colliding agent id", async () => {
    const laptop = await timeline("dup-agent", `?limit=200&order=desc&machine=${LAPTOP}`);
    expect(laptop.json.data.map((e: { machine_id: string; summary: string }) => `${e.machine_id}:${e.summary}`)).toEqual(["laptop:laptop live"]);
    const mini = await timeline("dup-agent", `?machine=${MINI}`);
    expect(mini.json.data.map((e: { summary: string }) => e.summary)).toEqual(["mini ended"]);
  });

  it("keeps the unscoped default and rejects a malformed machine", async () => {
    const all = await timeline("dup-agent");
    expect(all.json.data.map((e: { summary: string }) => e.summary)).toEqual(["mini ended", "laptop live"]);
    expect((await timeline("dup-agent", "?machine=bad%20id")).status).toBe(400);
  });

  it("lists only the running machine's agent as current", async () => {
    const agents = await get(agentsRoute, "/api/monitor/agents?limit=200&scope=current");
    expect(agents.filter((a: { id: string }) => a.id === "dup-agent").map((a: { machine_id: string }) => a.machine_id)).toEqual([LAPTOP]);
  });
});
