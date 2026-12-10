import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { AgentLink, AgentStatus, DbProvider, ModelCallRow } from "@/types";
import { call, step, turn } from "./fixtures/rows";

/** Task 7's frozen clock. Stale is `updated_at` 150; fresh is `NOW`. */
const NOW = 400_000;

interface LiveTurn {
  status: string;
  ended_at: number | null;
  outcome: string | null;
}

interface LiveCall {
  machine_id: string;
  provider: string;
  call_id: string;
  session_id: string;
  agent_id: string;
  skill: string | null;
  started_at: number | null;
  ended_at: number;
  latency_ms: number | null;
  usage_quality: string;
  source: { path: string; offset: number; line: number } | null;
  tracker_hook_ms: number | null;
  turn: LiveTurn | null;
}

interface LiveStep {
  step_id: string;
  call_id: string | null;
  tool_name: string;
  skill: string | null;
  started_at: number | null;
  ended_at: number | null;
  duration_ms: number | null;
  outcome: string;
}

interface LiveAgent {
  machine_id: string;
  session_id: string;
  agent_id: string;
  parent_machine_id: string | null;
  parent_session_id: string | null;
  parent_agent_id: string | null;
  kind: string;
  launch_method: string | null;
  link_quality: string | null;
  status: string;
  active_skill: string | null;
  children: LiveAgent[];
  calls: LiveCall[];
  steps: LiveStep[];
}

interface LiveSnapshot {
  roots: LiveAgent[];
  removed_sessions: { machine_id: string; session_id: string }[];
}

interface Frame {
  type?: string;
  data?: { machine_id?: string; session_ids?: string[]; status?: string };
}

let db: typeof import("@/lib/db");
let store: typeof import("@/lib/telemetry/store");
let live: typeof import("@/app/api/monitor/live-tree/route");
let streamRoute: typeof import("@/app/api/monitor/stream/route");
let sync: typeof import("@/lib/sync/apply");
let ingest: typeof import("@/lib/monitor-ingest");
let ws: typeof import("@/lib/ws");

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), "live-tree-"));
  for (const [key, name] of [
    ["LLM_DATA_DIR", "data"],
    ["GROK_SESSIONS_DIR", "grok"],
    ["ANTIGRAVITY_USAGE_DIR", "agy"],
    ["CODEX_HOME", "codex"],
    ["CLAUDE_PROJECTS_DIR", "claude"],
  ] as const) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    vi.stubEnv(key, dir);
  }
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.stubGlobal("fetch", () => {
    throw new Error("network disabled");
  });
  db = await import("@/lib/db");
  store = await import("@/lib/telemetry/store");
  live = await import("@/app/api/monitor/live-tree/route");
  streamRoute = await import("@/app/api/monitor/stream/route");
  sync = await import("@/lib/sync/apply");
  ingest = await import("@/lib/monitor-ingest");
  ws = await import("@/lib/ws");
});

afterAll(() => {
  db?.getDb().close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function machine(id: string) {
  return { id, label: id };
}

function seedSession(id: string, provider: DbProvider, machineId = "local") {
  db.createSession({
    id, status: "active", project: "fixture", cwd: "/fixture", entrypoint: "cli",
    started_at: NOW, ended_at: null, metadata: null,
  }, provider, machine(machineId));
}

function seedAgent(
  machineId: string, id: string, sessionId: string,
  status: AgentStatus = "working", parent: string | null = null,
) {
  db.createAgent({
    id, session_id: sessionId, parent_agent_id: parent, type: parent ? "subagent" : "main",
    subagent_type: null, description: "", status, current_tool: null,
    started_at: NOW, ended_at: status === "completed" ? 150 : null, metadata: null,
  }, machineId);
}

function putCall(machineId: string, row: ModelCallRow) {
  expect(store.upsertModelCall(row, machineId)).toBe(true);
}

function putTurn(machineId: string, row: ReturnType<typeof turn>) {
  expect(store.upsertTurn(row, machineId)).toBe(true);
}

function putStep(machineId: string, row: ReturnType<typeof step>) {
  expect(store.upsertToolStep(row, machineId)).toBe(true);
}

async function get(qs = ""): Promise<{ status: number; data: LiveSnapshot; body: { success: boolean; error?: { code: string } } }> {
  const response = await live.GET(new NextRequest(`http://localhost/api/monitor/live-tree${qs ? `?${qs}` : ""}`));
  const body = await response.json() as { success: boolean; data: LiveSnapshot; error?: { code: string } };
  return { status: response.status, data: body.data, body };
}

function walk(agents: readonly LiveAgent[], visit: (agent: LiveAgent) => void) {
  for (const agent of agents) {
    visit(agent);
    walk(agent.children, visit);
  }
}

function findAgent(snapshot: LiveSnapshot, agentId: string): LiveAgent {
  let found: LiveAgent | undefined;
  walk(snapshot.roots, agent => {
    if (agent.agent_id === agentId) found = agent;
  });
  expect(found, agentId).toBeTruthy();
  return found!;
}

function containsSession(agent: LiveAgent, machineId: string, sessionId: string): boolean {
  if (agent.machine_id === machineId && agent.session_id === sessionId) return true;
  return agent.children.some(child => containsSession(child, machineId, sessionId));
}

async function settle() {
  await new Promise<void>(resolve => setImmediate(resolve));
}

class StreamTap {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly frames: Frame[] = [];
  private buffer = "";
  private waiter: (() => void) | null = null;
  raw = "";

  constructor(response: Response) {
    if (!response.body) throw new Error("live stream has no body");
    this.reader = response.body.getReader();
    this.pump();
  }

  private pump() {
    void this.reader.read().then(chunk => {
      if (chunk.done) return;
      const text = new TextDecoder().decode(chunk.value);
      this.raw += text;
      this.buffer += text;
      const parts = this.buffer.split("\n\n");
      this.buffer = parts.pop() ?? "";
      for (const part of parts) {
        const data = part.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).join("");
        if (!data) continue;
        this.frames.push(JSON.parse(data) as Frame);
      }
      const resolve = this.waiter;
      this.waiter = null;
      resolve?.();
      this.pump();
    }).catch(() => undefined);
  }

  private pull(): Frame | undefined {
    const index = this.frames.findIndex(frame => typeof frame.type === "string");
    if (index < 0) return undefined;
    return this.frames.splice(index, 1)[0];
  }

  async take(timeoutMs: number): Promise<Frame | null> {
    for (;;) {
      const ready = this.pull();
      if (ready) return ready;
      const got = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => {
          if (this.waiter) this.waiter = null;
          resolve(false);
        }, timeoutMs);
        this.waiter = () => {
          clearTimeout(timer);
          resolve(true);
        };
        const raced = this.pull();
        if (raced) {
          clearTimeout(timer);
          this.waiter = null;
          this.frames.unshift(raced);
          resolve(true);
        }
      });
      if (!got) return null;
    }
  }

  async cancel() {
    await this.reader.cancel();
  }
}

it("hydrates live activity and refreshes only committed changed sessions", async () => {
  expect(() => { void fetch("http://127.0.0.1/live-tree"); }).toThrow(/network disabled/);

  const grokRoot = process.env.GROK_SESSIONS_DIR ?? "";
  mkdirSync(join(grokRoot, "proj", "hook-copy"), { recursive: true });
  writeFileSync(join(grokRoot, "proj", "hook-copy", "events.jsonl"), "{\"synthetic\":true}\n");

  seedSession("hook-copy", "anthropic");
  seedAgent("local", "hook-agent", "hook-copy");
  putCall("local", call({ call_id: "hook-call", session_id: "hook-copy", agent_id: "hook-agent" }));

  const source = JSON.stringify({ path: "synthetic/session.jsonl", offset: 12, line: 3 });
  for (const [sessionId, provider, agentId] of [
    ["anth", "anthropic", "anth-agent"],
    ["oai", "openai", "oai-agent"],
    ["xai-s", "xai", "xai-agent"],
    ["goog", "google", "goog-agent"],
  ] as const) {
    seedSession(sessionId, provider);
    seedAgent("local", agentId, sessionId);
    putCall("local", call({
      provider, call_id: `${provider}-call`, session_id: sessionId, agent_id: agentId,
      source_ref: source, usage_quality: "delta", started_at: null, latency_ms: null, updated_at: NOW,
    }));
  }

  const missingSession = await get("session=s");
  expect(missingSession.status).toBe(400);
  expect(missingSession.body.error?.code).toBe("INVALID_INPUT");
  const badLimit = await get("limit=0");
  expect(badLimit.status).toBe(400);
  const fleetResponse = await get();
  expect(fleetResponse.status).toBe(200);
  const fleet = fleetResponse.data;
  expect(fleet.removed_sessions).toEqual([]);
  expect(fleet.roots.flatMap(root => root.calls.map(item => item.provider)).sort()).toEqual(["anthropic", "google", "openai", "xai"]);
  expect(fleet.roots.some(root => root.session_id === "hook-copy")).toBe(false);
  const anth = findAgent(fleet, "anth-agent");
  expect(anth.calls[0]).toMatchObject({
    usage_quality: "delta", started_at: null, latency_ms: null,
    source: { path: "synthetic/session.jsonl", offset: 12, line: 3 },
  });

  seedSession("delta", "anthropic");
  seedAgent("local", "latest", "delta");
  seedAgent("local", "idle-sib", "delta", "idle", "latest");
  putTurn("local", turn({ turn_id: "delta:t", session_id: "delta", agent_id: "latest", tracker_hook_ms: 7, updated_at: NOW }));
  putCall("local", call({ call_id: "c1", session_id: "delta", agent_id: "latest", ended_at: 100, skill: "old", updated_at: NOW }));
  putCall("local", call({ call_id: "c2", session_id: "delta", agent_id: "latest", turn_id: "delta:t", ended_at: 200, skill: "old", updated_at: NOW }));
  putCall("local", call({
    call_id: "c3", session_id: "delta", agent_id: "latest", turn_id: "delta:t", ended_at: 300,
    skill: null, latency_ms: null, started_at: null, updated_at: NOW,
  }));
  putStep("local", step({
    step_id: "pending-hook", session_id: "delta", agent_id: "latest", call_id: null,
    tool_name: "Bash", duration_source: "hook", outcome: "running", started_at: 100, updated_at: NOW,
  }));
  putStep("local", step({
    step_id: "without-call", session_id: "delta", agent_id: "latest", call_id: null,
    tool_name: "Read", outcome: "ok", started_at: 200, duration_ms: null, updated_at: NOW,
  }));
  putStep("local", step({
    step_id: "running", session_id: "delta", agent_id: "latest", call_id: "c3", turn_id: "delta:t",
    tool_name: "Skill", skill: "review", outcome: "running", started_at: 300, ended_at: null, updated_at: NOW,
  }));

  seedSession("after", "anthropic");
  seedAgent("local", "after-agent", "after");
  putTurn("local", turn({ turn_id: "after:t", session_id: "after", agent_id: "after-agent", updated_at: NOW }));
  putStep("local", step({
    step_id: "finished-skill", session_id: "after", agent_id: "after-agent", turn_id: "after:t",
    tool_name: "Skill", skill: "review", outcome: "ok", started_at: 100, ended_at: 150, updated_at: NOW,
  }));
  putCall("local", call({
    call_id: "after-call", session_id: "after", agent_id: "after-agent", turn_id: "after:t",
    ended_at: 250, skill: null, updated_at: NOW,
  }));

  seedSession("codex-s", "openai");
  seedAgent("local", "codex-agent", "codex-s");
  putCall("local", call({
    provider: "openai", call_id: "codex-call", session_id: "codex-s", agent_id: "codex-agent", skill: null, updated_at: NOW,
  }));
  putStep("local", step({
    provider: "openai", step_id: "codex-step", session_id: "codex-s", agent_id: "codex-agent",
    call_id: null, tool_name: "shell", skill: "codex-skill", outcome: "running", started_at: 200, updated_at: NOW,
  }));

  seedSession("remote-s", "openai", "remote");
  seedAgent("remote", "remote-agent", "remote-s");
  putCall("remote", call({
    provider: "openai", call_id: "remote-call", session_id: "remote-s", agent_id: "remote-agent", updated_at: NOW,
  }));

  seedSession("old", "anthropic", "anc");
  seedSession("kid", "anthropic", "anc");
  db.getDb().prepare("UPDATE sessions SET updated_at = 150 WHERE machine_id = ? AND id = ?").run("anc", "old");
  seedAgent("anc", "orch", "old", "completed");
  seedAgent("anc", "child", "kid");
  const childLink: AgentLink = {
    launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: "old", link_parent_agent_id: "orch",
  };
  expect(store.setAgentLink("child", childLink, "anc")).toBe(true);
  putTurn("anc", turn({ turn_id: "old:t", session_id: "old", agent_id: "orch", outcome: "running", ended_at: null, updated_at: 150 }));
  putTurn("anc", turn({ turn_id: "kid:t", session_id: "kid", agent_id: "child", outcome: "running", ended_at: null, updated_at: NOW }));
  putCall("anc", call({
    call_id: "old-call", session_id: "old", agent_id: "orch", turn_id: "old:t", ended_at: 140, updated_at: 150,
  }));
  putCall("anc", call({
    call_id: "kid-call", session_id: "kid", agent_id: "child", turn_id: "kid:t", ended_at: NOW, updated_at: NOW,
  }));

  await settle();
  const bounded = await get("limit=2");
  expect(bounded.status).toBe(200);
  const latest = findAgent(bounded.data, "latest");
  const runningSkill = latest;
  const afterSkill = findAgent(bounded.data, "after-agent");
  const codex = findAgent(bounded.data, "codex-agent");
  expect(db.getDb().prepare("SELECT step_id FROM tool_steps WHERE step_id = 'pending-hook'").get()).toBeTruthy();
  expect(db.getDb().prepare("SELECT call_id FROM model_calls WHERE call_id = 'c1'").get()).toBeTruthy();
  expect(latest.calls.map(item => item.call_id)).toEqual(["c3", "c2"]);
  expect(latest.steps.map(item => item.step_id)).toEqual(["running", "without-call"]);
  expect(latest.steps.map(item => item.duration_ms)).toEqual([null, null]);
  expect([runningSkill.active_skill, afterSkill.active_skill, codex.active_skill]).toEqual(["review", null, null]);
  expect(latest.calls[0]?.tracker_hook_ms).toBe(7);
  expect(codex.steps.map(item => item.call_id)).toEqual([null]);
  const idle = findAgent(bounded.data, "idle-sib");
  expect(idle.status).toBe("idle");
  expect(idle.link_quality).toBeNull();
  expect(idle.parent_agent_id).toBe("latest");
  const remote = findAgent(bounded.data, "remote-agent");
  expect(remote.machine_id).toBe("remote");
  expect(remote.calls.map(item => item.call_id)).toEqual(["remote-call"]);

  const fullStale = await get();
  const scopedStale = await get("machine=anc&session=kid");
  const staleRoot = findAgent(fullStale.data, "orch");
  const staleChild = findAgent(fullStale.data, "child");
  expect(findAgent(scopedStale.data, "orch").agent_id).toBe("orch");
  expect(findAgent(scopedStale.data, "child").agent_id).toBe("child");
  expect(scopedStale.data.roots.map(root => root.agent_id)).toEqual(["orch"]);
  expect(staleChild.link_quality).toBe("exact");
  expect(staleChild.launch_method).toBe("agent_tool");
  const staleAncestorCall = staleRoot.calls.find(item => item.call_id === "old-call");
  const activeChildCall = staleChild.calls.find(item => item.call_id === "kid-call");
  expect(staleAncestorCall).toBeTruthy();
  expect(activeChildCall).toBeTruthy();

  db.getDb().prepare("UPDATE sessions SET status = 'completed', ended_at = 150, updated_at = 350 WHERE machine_id = ? AND id = ?").run("anc", "old");
  const fullDone = await get();
  const scopedDone = await get("machine=anc&session=old");
  const completedAncestorCall = findAgent(fullDone.data, "orch").calls.find(item => item.call_id === "old-call");
  expect(findAgent(scopedDone.data, "orch").calls.find(item => item.call_id === "old-call")?.turn).toEqual(completedAncestorCall?.turn);
  expect(findAgent(fullDone.data, "child").calls.find(item => item.call_id === "kid-call")?.turn).toEqual(activeChildCall?.turn);
  expect(findAgent(scopedDone.data, "child").calls.find(item => item.call_id === "kid-call")?.turn).toEqual(activeChildCall?.turn);
  expect([staleAncestorCall?.turn, completedAncestorCall?.turn, activeChildCall?.turn]).toEqual([
    { status: "ended", ended_at: 150, outcome: null },
    { status: "ended", ended_at: 150, outcome: null },
    { status: "running", ended_at: null, outcome: "running" },
  ]);

  seedSession("s", "anthropic");
  seedAgent("local", "s", "s");
  await settle();

  expect(ws.getListenerCount()).toBe(0);
  const opened = await streamRoute.GET();
  expect(opened.headers.get("content-type")).toContain("text/event-stream");
  const tap = new StreamTap(opened);
  await settle();
  expect(ws.getListenerCount()).toBe(1);

  const hydrated = await get();
  putCall("local", call({ call_id: "live-1", session_id: "s", agent_id: "s", output_tokens: 1, updated_at: 10 }));
  putStep("local", step({ step_id: "live-step", session_id: "s", agent_id: "s", outcome: "ok", started_at: 10, updated_at: 10 }));
  await settle();
  const decodedFrame = await tap.take(50);
  expect(decodedFrame).toEqual({ type: "telemetry_updated", data: { machine_id: "local", session_ids: ["s"] } });
  expect(tap.raw).toContain("event: message\n");
  expect(tap.raw).not.toContain("event: telemetry_updated");
  const changed = await get("machine=local&session=s");
  const fresh = await get();
  const changedSubtree = changed.data.roots;
  const sameSubtreeInFreshSnapshot = fresh.data.roots.filter(root => containsSession(root, "local", "s"));
  expect(changedSubtree).toEqual(sameSubtreeInFreshSnapshot);
  expect(findAgent(changed.data, "s").calls.map(item => item.call_id)).toContain("live-1");
  expect(hydrated.data.roots.some(root => root.session_id === "s" && root.calls.some(item => item.call_id === "live-1"))).toBe(false);

  const replayAndRollbackFrames: Frame[] = [];
  expect(store.upsertModelCall(call({ call_id: "live-1", session_id: "s", agent_id: "s", output_tokens: 1, updated_at: 11 }))).toBe(false);
  expect(() => db.getDb().transaction(() => {
    expect(store.upsertModelCall(call({ call_id: "rolled", session_id: "s", agent_id: "s", output_tokens: 3, updated_at: 12 }))).toBe(true);
    throw new Error("rollback");
  }).immediate()).toThrow(/rollback/);
  await settle();
  const replayFrame = await tap.take(40);
  if (replayFrame) replayAndRollbackFrames.push(replayFrame);
  expect(replayAndRollbackFrames).toHaveLength(0);
  expect(store.listSessionCalls("s").some(item => item.call_id === "rolled")).toBe(false);

  expect(store.upsertModelCall(call({ call_id: "bf", session_id: "s", agent_id: "s", origin: "backfill", updated_at: 13 }))).toBe(true);
  const backfillLive = call({ call_id: "bf-live", session_id: "s", agent_id: "s", output_tokens: 1, updated_at: 14 });
  expect(store.upsertModelCall(backfillLive)).toBe(true);
  await settle();
  expect(await tap.take(50)).toEqual({ type: "telemetry_updated", data: { machine_id: "local", session_ids: ["s"] } });
  expect(store.upsertModelCall({ ...backfillLive, output_tokens: 2, origin: "backfill", updated_at: 15 })).toBe(true);
  await settle();
  expect(await tap.take(40)).toBeNull();

  expect(store.applyInboundModelCall(call({ call_id: "inbound", session_id: "in-s", updated_at: 16 }), "edge-in")).toBe("written");
  await settle();
  expect(await tap.take(40)).toBeNull();

  const hub = sync.applySyncBatch({ id: "hub", label: "hub" }, {
    machine_id: "hub",
    model_calls: [
      call({ call_id: "h1", session_id: "hub-a", updated_at: 20 }),
      call({ call_id: "h2", session_id: "hub-b", updated_at: 20 }),
    ],
  });
  expect(hub.accepted.model_calls).toBe(2);
  await settle();
  const hubFrame = await tap.take(50);
  expect(hubFrame?.type).toBe("telemetry_updated");
  expect(hubFrame?.data?.machine_id).toBe("hub");
  expect([...(hubFrame?.data?.session_ids ?? [])].sort()).toEqual(["hub-a", "hub-b"]);
  expect(await tap.take(40)).toBeNull();

  store.deriveTokenUsage("anth", "anthropic");
  await settle();
  expect(await tap.take(40)).toBeNull();
  expect(store.deleteSyncedRows("token_usage", [["anth", "m"]])).toBe(1);
  await settle();
  expect(await tap.take(40)).toBeNull();

  const cleared = store.clearExpiredCallPreviews(db.getDb(), NOW, NOW + 1);
  expect(cleared).toBeGreaterThan(0);
  await settle();
  expect(await tap.take(40)).toBeNull();

  seedSession("child-s", "anthropic");
  seedSession("old-s", "anthropic");
  seedSession("new-s", "anthropic");
  seedAgent("local", "link-child", "child-s");
  seedAgent("local", "link-old", "old-s");
  seedAgent("local", "link-new", "new-s");
  const oldLink: AgentLink = {
    launch_method: "agent_tool", link_quality: "strong", link_parent_session_id: "old-s", link_parent_agent_id: "link-old",
  };
  const newLink: AgentLink = {
    launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: "new-s", link_parent_agent_id: "link-new",
  };
  expect(store.setAgentLink("link-child", oldLink)).toBe(true);
  await settle();
  expect((await tap.take(50))?.type).toBe("telemetry_updated");
  expect(store.setAgentLink("link-child", oldLink)).toBe(false);
  await settle();
  expect(await tap.take(40)).toBeNull();
  expect(store.setAgentLink("link-child", newLink)).toBe(true);
  await settle();
  const reparented = await tap.take(50);
  expect(reparented?.type).toBe("telemetry_updated");
  expect(reparented?.data?.machine_id).toBe("local");
  expect([...(reparented?.data?.session_ids ?? [])].sort()).toEqual(["child-s", "new-s", "old-s"]);
  expect(store.setAgentFields("link-child", { kind: "approval_review" })).toBe(true);
  await settle();
  const fieldsFrame = await tap.take(50);
  expect([...(fieldsFrame?.data?.session_ids ?? [])].sort()).toEqual(["child-s", "new-s"]);
  expect(store.setAgentFields("link-child", { kind: "approval_review" })).toBe(false);
  await settle();
  expect(await tap.take(40)).toBeNull();

  expect(store.deleteSyncedRows("model_calls", [["anthropic", "live-1"]])).toBe(1);
  await settle();
  const removedFrame = await tap.take(50);
  expect(removedFrame).toEqual({ type: "telemetry_updated", data: { machine_id: "local", session_ids: ["s"] } });

  seedSession("s", "anthropic", "A");
  seedAgent("A", "gone", "s");
  db.getDb().prepare("UPDATE sessions SET status = 'completed', ended_at = 150, updated_at = 200 WHERE machine_id = ? AND id = ?").run("A", "s");
  const removed = await get("machine=A&session=s");
  expect(removed.data.roots).toEqual([]);
  expect(removed.data.removed_sessions).toContainEqual({ machine_id: "A", session_id: "s" });

  async function until(type: string): Promise<Frame> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const frame = await tap.take(50);
      if (frame?.type === type) return frame;
    }
    throw new Error(`missing ${type}`);
  }

  ingest.processMonitorEvent({
    agent_id: "life", event_type: "session_start", session_id: "life", agent_project: "fixture", provider: "anthropic",
  });
  ingest.processMonitorEvent({
    agent_id: "life", event_type: "tool_call", session_id: "life", tool_name: "Read", provider: "anthropic",
  });
  await settle();
  expect((await until("agent_updated")).type).toBe("agent_updated");
  expect(findAgent((await get()).data, "life").status).toBe("working");
  ingest.processMonitorEvent({
    agent_id: "life", event_type: "stop", session_id: "life", provider: "anthropic",
  });
  await settle();
  expect((await until("agent_updated")).type).toBe("agent_updated");
  expect(findAgent((await get()).data, "life").status).toBe("idle");
  ingest.processMonitorEvent({
    agent_id: "life", event_type: "session_end", session_id: "life", provider: "anthropic",
  });
  await settle();
  expect((await until("session_updated")).type).toBe("session_updated");
  const afterEnd = await get();
  let stillThere = false;
  walk(afterEnd.data.roots, agent => {
    if (agent.agent_id === "life") stillThere = true;
  });
  expect(stillThere).toBe(false);

  await tap.cancel();
  await settle();
  expect(ws.getListenerCount()).toBe(0);
});
