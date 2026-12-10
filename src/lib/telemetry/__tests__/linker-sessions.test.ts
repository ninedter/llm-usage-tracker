import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { AgentLink, DbProvider, LaunchInfo, SessionRecord } from "@/types";

const T0 = 1_800_000_000_000;
const NOW = T0 + 60_000;
const day = 86_400_000;
let db: typeof import("@/lib/db");
let linker: typeof import("@/lib/telemetry/linker");
let store: typeof import("@/lib/telemetry/store");
let eventsPost: typeof import("@/app/api/monitor/events/route").POST;
let grokDir: string;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "linker-sessions-"));
  vi.stubEnv("LLM_DATA_DIR", dir);
  grokDir = join(dir, "grok");
  mkdirSync(grokDir);
  mkdirSync(join(dir, "agy"));
  vi.stubEnv("GROK_SESSIONS_DIR", grokDir);
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", join(dir, "agy"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  db = await import("@/lib/db");
  linker = await import("@/lib/telemetry/linker");
  store = await import("@/lib/telemetry/store");
  eventsPost = (await import("@/app/api/monitor/events/route")).POST;
});

beforeEach(() => {
  vi.setSystemTime(NOW);
  db.getDb().exec("SAVEPOINT fixture");
});
afterEach(() => { db.getDb().exec("ROLLBACK TO fixture; RELEASE fixture"); });
afterAll(() => {
  db.getDb().close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

type Parent = {
  provider?: DbProvider; pid?: number; terminal?: string; startedAt?: number;
  updatedAt?: number; status?: SessionRecord["status"]; endedAt?: number; machine?: string;
};

function seedSession(id: string, provider: DbProvider, startedAt: number, opts: Parent = {}) {
  const machine = opts.machine ?? "local";
  db.createSession({ id, started_at: startedAt, project: "fixture", cwd: "/fixture", entrypoint: "cli",
    status: opts.status ?? "active", ended_at: opts.endedAt ?? null, metadata: null,
  }, provider, { id: machine, label: null });
  db.createAgent({ id, session_id: id, type: "main", parent_agent_id: null, subagent_type: null,
    description: "", status: "idle", current_tool: null, started_at: startedAt, ended_at: null, metadata: null,
  }, machine);
}

function seedParent(id: string, opts: Parent = {}) {
  const started = opts.startedAt ?? T0;
  const machine = opts.machine ?? "local";
  const provider = opts.provider ?? "anthropic";
  seedSession(id, provider, started, opts);
  const launch = { started_at: started, claude_pid: opts.pid, hc_terminal_id: opts.terminal };
  if (machine === "local") linker.recordLaunch(provider, id, launch, machine);
  else db.updateSession(id, { metadata: JSON.stringify({ launch }) }, machine);
  db.getDb().prepare("UPDATE sessions SET updated_at = ? WHERE machine_id = ? AND id = ?")
    .run(opts.updatedAt ?? NOW, machine, id);
}

function seedChild(provider: DbProvider, id: string, launch: Partial<LaunchInfo>, startedAt = T0 + 2_500) {
  seedSession(id, provider, startedAt);
  linker.recordLaunch(provider, id, { started_at: startedAt, ...launch }, "local");
}

function resume(id: string, launch: LaunchInfo) {
  linker.recordLaunch("anthropic", id, launch, "local");
}

function tick(at = NOW) {
  vi.setSystemTime(at);
  return linker.runLinker(at);
}

function edge(parent: string, quality: AgentLink["link_quality"] = "exact",
  method: AgentLink["launch_method"] = "exec_child", placement: string | null = null): AgentLink {
  return { link_parent_session_id: parent, link_parent_agent_id: placement, launch_method: method, link_quality: quality };
}

const empty = { link_parent_session_id: null, link_parent_agent_id: null, launch_method: null, link_quality: null };
function agent(id: string) { return db.getAgent(id, "local"); }

it.each([
  ["openai", "codex:C"], ["xai", "grok:C"], ["google", "agy:cccccccccccccccc"],
] as const)("exec child via inherited CLAUDE_CODE_SESSION_ID is exact at session level (%s)", (provider, id) => {
  seedParent("P");
  seedChild(provider, id, { claude_code_session_id: "P" });
  expect(tick()).toBe(1);
  expect(agent(id)).toMatchObject(edge("P"));
});

it("NULL launch_method rows are candidates", () => {
  seedParent("P", { pid: 500 });
  seedChild("anthropic", "C", { claude_ancestor_pid: 500 });
  expect(agent("C")).toMatchObject(empty);
  tick();
  expect(agent("C")).toMatchObject(edge("P"));
});

it("own session id in env is not a parent; claude -p falls back to the pid chain", () => {
  seedParent("P", { pid: 500 });
  seedChild("anthropic", "C", { claude_code_session_id: "C", claude_ancestor_pid: 500 });
  tick();
  expect(agent("C")).toMatchObject(edge("P"));
});

it("several sessions share one claude pid: the latest observation at or before the child wins, strong", () => {
  seedParent("P1", { pid: 500 });
  seedParent("P2", { pid: 500, startedAt: T0 + 1_000 });
  seedChild("openai", "C", { claude_ancestor_pid: 500 }, T0 + 1_500);
  tick();
  expect(agent("C")).toMatchObject(edge("P2", "strong"));
});

it("a session that started after the child, inside the skew, loses to one that started before", () => {
  seedParent("P1", { pid: 500 });
  seedParent("P2", { pid: 500, startedAt: T0 + 3_500 });
  seedChild("openai", "C", { claude_ancestor_pid: 500 });
  tick();
  expect(agent("C")).toMatchObject(edge("P1", "strong"));
});

it("a sole skew-only observation is strong at the boundary and ineligible beyond it", () => {
  seedParent("P", { pid: 500, startedAt: T0 + 2_000 });
  seedChild("openai", "C", { claude_ancestor_pid: 500 }, T0);
  seedChild("openai", "early", { claude_ancestor_pid: 500 }, T0 - 1);
  tick();
  expect(agent("C")).toMatchObject(edge("P", "strong"));
  expect(agent("early")).toMatchObject(empty);
});

it("Herdr: one session on the parent terminal is exact herdr_child; two are strong", () => {
  seedParent("P2", { terminal: "term" });
  seedChild("xai", "grok:C", { hc_parent_terminal: "term" });
  tick();
  expect(agent("grok:C")).toMatchObject(edge("P2", "exact", "herdr_child"));
  seedParent("P1", { terminal: "term" });
  seedChild("xai", "grok:D", { hc_parent_terminal: "term" });
  tick();
  expect(agent("grok:D")).toMatchObject(edge("P1", "strong", "herdr_child"));
});

it("a Codex session that reported the terminal is an eligible Herdr parent", () => {
  seedParent("codex:P", { provider: "openai", terminal: "term" });
  seedChild("anthropic", "C", { hc_parent_terminal: "term" });
  tick();
  expect(agent("C")).toMatchObject(edge("codex:P", "exact", "herdr_child"));
});

it("stale env loses to valid pid evidence", () => {
  seedParent("P_old", { pid: 500 });
  seedParent("P2", { pid: 900 });
  seedChild("openai", "C", { claude_code_session_id: "P_old", claude_ancestor_pid: 900 });
  tick();
  expect(agent("C")).toMatchObject(edge("P2"));
});

it("a contradictory env terminal falls through to Herdr", () => {
  seedParent("P_old", { terminal: "old" });
  seedParent("P", { terminal: "current" });
  seedChild("xai", "grok:C", { claude_code_session_id: "P_old", hc_parent_terminal: "current" });
  tick();
  expect(agent("grok:C")).toMatchObject(edge("P", "exact", "herdr_child"));
});

it("env naming a session that ended before the child start is ignored", () => {
  seedParent("P", { startedAt: T0 - day, status: "completed", endedAt: T0 - 3_600_000 });
  seedChild("openai", "C", { claude_code_session_id: "P" });
  tick();
  expect(agent("C")).toMatchObject(empty);
});

it.each(["abandoned", "active"] as const)("a swept or reactivated parent with stale ended_at still matches (%s)", status => {
  seedParent("P", { startedAt: T0 - day, pid: 500, status, endedAt: T0 - 3_600_000 });
  seedChild("openai", "C", { claude_ancestor_pid: 500 });
  tick();
  expect(agent("C")).toMatchObject(edge("P"));
});

it("a never-ended session last heard from days ago does not match a reused pid until its next event", () => {
  seedParent("P", { startedAt: T0 - 3 * day, updatedAt: T0 - 2 * day, pid: 500 });
  seedChild("openai", "C", { claude_ancestor_pid: 500 });
  tick();
  expect(agent("C")).toMatchObject(empty);
  db.updateSession("P", { status: "active" }, "local");
  tick();
  expect(agent("C")).toMatchObject(edge("P"));
});

it("a child spawned by a resumed parent matches the resume observation, not the old process", () => {
  seedParent("P", { pid: 500 });
  resume("P", { started_at: T0 + 50_000, claude_pid: 900 });
  seedChild("openai", "C", { claude_ancestor_pid: 900 }, T0 + 55_000);
  seedChild("openai", "D", { claude_ancestor_pid: 500 }, T0 + 55_000);
  tick();
  expect(agent("C")).toMatchObject(edge("P"));
  expect(agent("D")).toMatchObject(empty);
});

it("a month-old orchestrator that is still active is an eligible parent", () => {
  seedParent("P", { startedAt: T0 - 30 * day, pid: 500 });
  seedChild("openai", "C", { claude_ancestor_pid: 500 });
  seedChild("openai", "old", { claude_ancestor_pid: 500 }, T0 - 8 * day);
  tick();
  expect(agent("C")).toMatchObject(edge("P"));
  expect(agent("old")).toMatchObject(empty);
});

it("excludes sessions last updated before the linker read window", () => {
  const firstChildStart = NOW - linker.LINK_LOOKBACK_MS;
  const cutoff = firstChildStart - linker.PARENT_QUIET_MS;
  seedParent("P", { pid: 500, startedAt: cutoff - 10_000, updatedAt: cutoff - 1 });
  // The hook started one millisecond before the session row. Its PID evidence
  // would still match P at that instant if the tick loaded the stale row.
  seedChild("openai", "C", { claude_ancestor_pid: 500, started_at: firstChildStart - 1 }, firstChildStart);
  expect(tick()).toBe(0);
  expect(agent("C")).toMatchObject(empty);
  expect(agent("P")).toMatchObject(empty);

  db.getDb().prepare("UPDATE sessions SET updated_at = ? WHERE machine_id = ? AND id = ?")
    .run(cutoff, "local", "P");
  expect(tick()).toBe(1);
  expect(agent("C")).toMatchObject(edge("P"));
});

it("a parent on another machine never matches", () => {
  seedParent("P", { machine: "remote", pid: 500, terminal: "term" });
  seedChild("openai", "C", { claude_code_session_id: "P", claude_ancestor_pid: 500, hc_parent_terminal: "term" });
  tick();
  expect(agent("C")).toMatchObject(empty);
});

it("a cycle is refused at any depth", () => {
  seedChild("openai", "C", { claude_code_session_id: "P20" });
  let previous = "C";
  for (let i = 1; i <= 20; i++) {
    const id = "P" + i;
    seedParent(id);
    store.setAgentLink(id, edge(previous), "local");
    previous = id;
  }
  expect(tick()).toBe(0);
  expect(agent("C")).toMatchObject(empty);
});

it("agent_tool and native_subagent agents are untouched", () => {
  seedParent("P");
  const agy = "agy:cccccccccccccccc";
  const agyParent = "agy:aaaaaaaaaaaaaaaa";
  const owned = [
    ["anthropic", "claude-sub", edge("session", "exact", "agent_tool", "caller")],
    ["openai", "codex:sub", edge("codex:parent", "strong", "native_subagent")],
    ["google", agy, edge(agyParent, "exact", "native_subagent", agyParent)],
  ] as const;
  for (const [provider, id, link] of owned) {
    seedChild(provider, id, { claude_code_session_id: "P", hc_terminal_id: "term" });
    store.setAgentLink(id, link, "local");
  }
  expect(tick()).toBe(0);
  for (const [, id, link] of owned) expect(agent(id)).toMatchObject({ ...link, herdr_terminal: null });
});

it("an equal-rank pick for another parent keeps the stored session; a higher-rank one replaces it", () => {
  seedParent("P1", { pid: 500 });
  seedParent("P2", { pid: 500, startedAt: T0 + 1_000 });
  seedChild("openai", "C", { claude_ancestor_pid: 500 });
  store.setAgentLink("C", edge("P1", "strong", "exec_child", "caller"), "local");
  expect(tick()).toBe(0);
  expect(agent("C")).toMatchObject(edge("P1", "strong", "exec_child", "caller"));
  resume("P1", { started_at: T0 + 2_000, claude_pid: 900 });
  expect(tick()).toBe(1);
  expect(agent("C")).toMatchObject(edge("P2"));
});

it("a same-session upgrade preserves an existing placement and exact placed rows are final", () => {
  seedParent("P");
  seedChild("openai", "C", { claude_code_session_id: "P" });
  store.setAgentLink("C", edge("P", "guess", "exec_child", "caller"), "local");
  expect(tick()).toBe(1);
  expect(agent("C")).toMatchObject(edge("P", "exact", "exec_child", "caller"));
  expect(tick()).toBe(0);
});

it("returns 0 and writes nothing on the second run", () => {
  seedParent("P");
  seedChild("openai", "C", { claude_code_session_id: "P", hc_terminal_id: "term" });
  expect(tick()).toBe(1);
  const version = db.getDb().prepare("SELECT sync_seq FROM agents WHERE machine_id = 'local' AND id = 'C'");
  const before = version.get();
  expect(tick(NOW + 1_000)).toBe(0);
  expect(version.get()).toEqual(before);
  expect(agent("C")).toMatchObject(edge("P"));
});

it("sets herdr_terminal from launch.hc_terminal_id", () => {
  seedChild("openai", "C", { hc_terminal_id: "own" });
  expect(tick()).toBe(0);
  expect(agent("C")).toMatchObject({ ...empty, herdr_terminal: "own" });
});

it("a Grok launch posted before events.jsonl exists reaches grok:<id>; the copy is neither child nor parent", async () => {
  vi.setSystemTime(T0);
  seedParent("P", { pid: 500, startedAt: T0 - 10_000 });
  const req = new NextRequest("http://localhost/api/monitor/events", { method: "POST",
    body: JSON.stringify({ agent_id: "g1", session_id: "g1", event_type: "session_start",
      launch: { started_at: T0, claude_code_session_id: "P", claude_pid: 500 } }),
  });
  expect((await eventsPost(req)).status).toBe(201);
  expect(tick(T0 + 5_000)).toBe(0);
  expect(agent("g1")).toMatchObject(empty);
  mkdirSync(join(grokDir, "proj", "g1"), { recursive: true });
  writeFileSync(join(grokDir, "proj", "g1", "events.jsonl"), "");
  seedSession("grok:g1", "xai", T0);
  seedChild("openai", "codex:other", { claude_ancestor_pid: 500 });
  tick();
  expect(agent("grok:g1")).toMatchObject(edge("P"));
  expect(agent("g1")).toMatchObject(empty);
  expect(agent("codex:other")).toMatchObject(edge("P"));
});

it("adopts original and resume observations from a database-only Grok copy in the same tick", () => {
  seedParent("P", { pid: 500, startedAt: T0 - 10_000 });
  seedChild("anthropic", "raw", { claude_code_session_id: "P", claude_pid: 500 }, T0);
  resume("raw", { started_at: T0 + 1_000, hc_terminal_id: "resumed" });
  seedSession("grok:raw", "xai", T0);
  seedChild("openai", "C", { hc_parent_terminal: "resumed" });
  tick();
  expect(agent("raw")).toMatchObject(empty);
  expect(agent("grok:raw")).toMatchObject(edge("P"));
  expect(agent("C")).toMatchObject(edge("grok:raw", "exact", "herdr_child"));
  expect(linker.launchObservations(db.getSession("grok:raw", "local")!.metadata))
    .toEqual(linker.launchObservations(db.getSession("raw", "local")!.metadata));
});

it("a google session whose id is not agy:<hex16> is never a child", () => {
  seedParent("P");
  seedChild("google", "agy:invalid", { claude_code_session_id: "P" });
  expect(tick()).toBe(0);
  expect(agent("agy:invalid")).toMatchObject(empty);
});
