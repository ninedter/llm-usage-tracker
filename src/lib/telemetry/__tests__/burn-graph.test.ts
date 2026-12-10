import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { BurnAgentRow } from "@/lib/telemetry/burn";
import type { AgentLink, DbProvider } from "@/types";

const NOW = 1_700_000_000_000;

let db: typeof import("@/lib/db");
let store: typeof import("@/lib/telemetry/store");
let linker: typeof import("@/lib/telemetry/linker");
let burn: typeof import("@/lib/telemetry/burn");

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), "burn-graph-"));
  for (const [key, name] of [
    ["LLM_DATA_DIR", "data"],
    ["GROK_SESSIONS_DIR", "grok"],
    ["ANTIGRAVITY_USAGE_DIR", "agy"],
    ["CODEX_HOME", "codex"],
    ["CLAUDE_PROJECTS_DIR", "claude"],
  ] as const) {
    const dir = join(root, name);
    mkdirSync(dir);
    vi.stubEnv(key, dir);
  }
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("fetch", () => {
    throw new Error("network disabled");
  });
  db = await import("@/lib/db");
  store = await import("@/lib/telemetry/store");
  linker = await import("@/lib/telemetry/linker");
  burn = await import("@/lib/telemetry/burn");
});

afterAll(() => {
  db?.getDb().close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function machine(id: string) {
  return { id, label: null };
}

function seedSession(id: string, provider: DbProvider, machineId: string) {
  db.createSession({
    id, status: "active", project: "fixture", cwd: "/fixture", entrypoint: "cli",
    started_at: NOW, ended_at: null, metadata: null,
  }, provider, machine(machineId));
}

function seedAgent(machineId: string, id: string, sessionId: string, parent: string | null = null, type = "main") {
  db.createAgent({
    id, session_id: sessionId, parent_agent_id: parent, type, subagent_type: null,
    description: "", status: "idle", current_tool: null, started_at: NOW, ended_at: null, metadata: null,
  }, machineId);
}

function link(machineId: string, agentId: string, edge: AgentLink) {
  expect(store.setAgentLink(agentId, edge, machineId)).toBe(true);
}

function ownershipWalk(
  graph: { parent(machine: string, agentId: string): { agent_id: string | null } | null },
  machineId: string,
  ids: readonly string[],
): string[] {
  const idSet = new Set(ids);
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const id of [...ids].sort()) {
    const parentId = graph.parent(machineId, id)?.agent_id ?? null;
    if (parentId && idSet.has(parentId)) {
      const list = children.get(parentId) ?? [];
      list.push(id);
      children.set(parentId, list);
    } else {
      roots.push(id);
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    out.push(id);
    for (const child of (children.get(id) ?? []).sort()) visit(child);
  };
  for (const root of roots) visit(root);
  return out;
}

function agentRows() {
  return db.getDb().prepare(`SELECT machine_id, id, session_id, parent_agent_id, launch_method, link_quality,
    link_parent_session_id, link_parent_agent_id, kind FROM agents ORDER BY machine_id, id`).all();
}

it("resolves recursive work without duplicating linked calls", () => {
  expect(() => { void fetch("http://127.0.0.1/burn-graph"); }).toThrow(/network disabled/);

  const empty = burn.readBurnGraph();
  expect(empty.parent("A", "p")).toBeNull();
  expect([...empty.descendants("A", "p")]).toEqual([]);
  expect(empty.node("A", "p")).toBeNull();

  // Exported parent resolution (Tasks 8 and 9 import this, not a private copy).
  const key = burn.agentOwnershipKey;
  const sessions = new Set([burn.sessionOwnershipKey("A", "s"), burn.sessionOwnershipKey("A", "sc")]);
  const base = (id: string, sessionId: string, provider: DbProvider = "anthropic"): BurnAgentRow => ({
    machine_id: "A", id, session_id: sessionId, provider, parent_agent_id: null,
    launch_method: null, link_quality: null, link_parent_session_id: null, link_parent_agent_id: null, kind: null,
  });
  const resolved = burn.resolveOwnership([
    { ...base("cycle-a", "sc", "openai"), launch_method: "native_subagent", link_quality: "exact", link_parent_session_id: "sc", link_parent_agent_id: "cycle-b" },
    { ...base("cycle-b", "sc", "openai"), launch_method: "native_subagent", link_quality: "exact", link_parent_session_id: "sc", link_parent_agent_id: "cycle-a" },
    base("p", "s"),
    base("q", "sq"),
    { ...base("a", "s"), parent_agent_id: "p", launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: "sq", link_parent_agent_id: "q" },
    { ...base("strong-linked", "s"), parent_agent_id: "p", launch_method: "agent_tool", link_quality: "strong", link_parent_session_id: "s", link_parent_agent_id: "p" },
    { ...base("tool-unset", "s"), parent_agent_id: "p", launch_method: "agent_tool", link_quality: "strong" },
    { ...base("wf", "s"), parent_agent_id: "p" },
    { ...base("u", "su"), launch_method: "exec_child", link_quality: "exact", link_parent_session_id: "s" },
    { ...base("guess-only", "su"), launch_method: "unknown", link_quality: "guess", link_parent_session_id: "s" },
    { ...base("orphan", "so"), launch_method: "exec_child", link_quality: "guess", link_parent_session_id: "s", link_parent_agent_id: "ghost" },
    { ...base("g0", "s0"), kind: "approval_review" },
    { ...base("fk-only", "other"), parent_agent_id: "p" },
    { ...base("self", "s"), parent_agent_id: "self" },
    { ...base("nosession", "su"), launch_method: "exec_child", link_quality: "exact", link_parent_session_id: "missing-session" },
    base("g-root", "sgg", "google"),
    {
      ...base("past", "s-past", "xai"), parent_agent_id: "p", launch_method: "native_subagent", link_quality: "exact",
      link_parent_session_id: "sgg", link_parent_agent_id: "g-root",
    },
  ], sessions);
  expect(resolved.get(key("A", "cycle-a"))).toBeNull();
  expect(resolved.get(key("A", "cycle-b"))).toMatchObject({ session_id: "sc", agent_id: "cycle-a", link_quality: "exact" });
  expect(resolved.get(key("A", "a"))).toEqual({ session_id: "s", agent_id: "p", link_quality: "exact" });
  expect(resolved.get(key("A", "strong-linked"))).toEqual({ session_id: "s", agent_id: "p", link_quality: "strong" });
  expect(resolved.get(key("A", "tool-unset"))).toEqual({ session_id: "s", agent_id: "p", link_quality: null });
  expect(resolved.get(key("A", "wf"))).toEqual({ session_id: "s", agent_id: "p", link_quality: null });
  expect(resolved.get(key("A", "u"))).toEqual({ session_id: "s", agent_id: null, link_quality: "exact" });
  expect(resolved.get(key("A", "guess-only"))).toEqual({ session_id: "s", agent_id: null, link_quality: "guess" });
  expect(resolved.get(key("A", "orphan"))).toBeNull();
  expect(resolved.get(key("A", "g0"))).toBeNull();
  expect(resolved.get(key("A", "fk-only"))).toBeNull();
  expect(resolved.get(key("A", "self"))).toBeNull();
  expect(resolved.get(key("A", "nosession"))).toBeNull();
  expect(resolved.get(key("A", "past"))).toEqual({ session_id: "sgg", agent_id: "g-root", link_quality: "exact" });

  db.getDb().exec("SAVEPOINT fixture");
  seedSession("s", "anthropic", "A");
  seedAgent("A", "p", "s");
  seedAgent("A", "a", "s", "p", "subagent");
  link("A", "a", { launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: "s", link_parent_agent_id: "p" });
  seedSession("sb", "openai", "A");
  seedAgent("A", "b", "sb");
  link("A", "b", { launch_method: "native_subagent", link_quality: "exact", link_parent_session_id: "s", link_parent_agent_id: "a" });
  seedSession("su", "anthropic", "A");
  seedAgent("A", "u", "su");
  link("A", "u", { launch_method: "exec_child", link_quality: "exact", link_parent_session_id: "s", link_parent_agent_id: null });
  seedSession("sg", "openai", "A");
  seedAgent("A", "g", "sg");
  link("A", "g", { launch_method: "native_subagent", link_quality: "exact", link_parent_session_id: "s", link_parent_agent_id: "p" });
  expect(store.setAgentFields("g", { kind: "approval_review" }, "A")).toBe(true);

  seedSession("s0", "openai", "A");
  seedAgent("A", "g0", "s0");
  expect(store.setAgentFields("g0", { kind: "approval_review" }, "A")).toBe(true);

  seedSession("so", "anthropic", "A");
  seedAgent("A", "orphan", "so");
  link("A", "orphan", { launch_method: "exec_child", link_quality: "guess", link_parent_session_id: "s", link_parent_agent_id: "ghost" });

  seedSession("other", "openai", "A");
  seedAgent("A", "fk-only", "other", "p");

  seedSession("sw", "anthropic", "A");
  seedAgent("A", "pw", "sw");
  seedAgent("A", "wf", "sw", "pw", "subagent");
  seedAgent("A", "strong", "sw", "pw", "subagent");
  link("A", "strong", { launch_method: "agent_tool", link_quality: "strong", link_parent_session_id: null, link_parent_agent_id: null });

  seedSession("sgg", "google", "A");
  seedAgent("A", "g-root", "sgg");
  seedSession("sxc", "xai", "A");
  seedAgent("A", "xai-child", "sxc");
  link("A", "xai-child", { launch_method: "native_subagent", link_quality: "exact", link_parent_session_id: "sgg", link_parent_agent_id: "g-root" });

  seedSession("sc", "openai", "A");
  seedAgent("A", "cycle-a", "sc");
  link("A", "cycle-a", { launch_method: "native_subagent", link_quality: "exact", link_parent_session_id: "sc", link_parent_agent_id: "cycle-b" });
  seedAgent("A", "cycle-b", "sc");
  link("A", "cycle-b", { launch_method: "native_subagent", link_quality: "exact", link_parent_session_id: "sc", link_parent_agent_id: "cycle-a" });

  seedSession("s", "anthropic", "B");
  seedAgent("B", "p", "s");

  expect(db.getSession("s", "A")?.updated_at).toBe(NOW);
  const beforeRead = agentRows();
  const graph = burn.readBurnGraph();
  expect(agentRows()).toEqual(beforeRead);
  expect(db.getDb().prepare("SELECT link_parent_agent_id FROM agents WHERE machine_id = ? AND id = ?").pluck().get("A", "cycle-a")).toBe("cycle-b");

  expect([...graph.descendants("A", "p")].sort()).toEqual(["a", "b", "g"]);
  expect(new Set(graph.descendants("A", "p")).size).toBe(3);
  expect([...graph.descendants("A", "a")].sort()).toEqual(["b"]);
  expect([...graph.descendants("A", "b")]).toEqual([]);
  expect(graph.parent("A", "u")).toMatchObject({ session_id: "s", agent_id: null });
  expect(graph.parent("A", "u")?.link_quality).toBe("exact");
  expect([...graph.descendants("B", "p")]).toEqual([]);
  expect(graph.parent("B", "p")).toBeNull();
  expect(graph.node("B", "a")).toBeNull();
  expect(graph.parent("A", "g")?.agent_id).toBe("p");
  expect(graph.parent("A", "g")).toMatchObject({ session_id: "s", agent_id: "p", link_quality: "exact" });
  expect(graph.node("A", "g")).toMatchObject({ kind: "approval_review", launch_method: "native_subagent", session_id: "sg", provider: "openai" });
  expect(graph.parent("A", "g0")).toBeNull();
  expect(graph.node("A", "g0")).toMatchObject({ kind: "approval_review", launch_method: null, session_id: "s0" });
  expect([...graph.descendants("A", "p")]).not.toContain("g0");
  expect(graph.parent("A", "orphan")).toBeNull();
  expect(db.getAgent("orphan", "A")).toMatchObject({ link_quality: "guess", link_parent_agent_id: "ghost" });
  expect([...graph.descendants("A", "p")]).not.toContain("orphan");
  expect(graph.parent("A", "fk-only")).toBeNull();
  expect([...graph.descendants("A", "p")]).not.toContain("fk-only");
  expect(graph.parent("A", "a")).toMatchObject({ session_id: "s", agent_id: "p", link_quality: "exact" });
  expect(graph.node("A", "a")).toMatchObject({ kind: "work", launch_method: "agent_tool", session_id: "s", provider: "anthropic" });
  expect(graph.node("A", "b")).toMatchObject({ kind: "work", launch_method: "native_subagent", session_id: "sb", provider: "openai" });
  expect(graph.parent("A", "b")).toMatchObject({ session_id: "s", agent_id: "a", link_quality: "exact" });
  expect(graph.parent("A", "wf")).toEqual({ session_id: "sw", agent_id: "pw", link_quality: null });
  expect(graph.parent("A", "strong")).toEqual({ session_id: "sw", agent_id: "pw", link_quality: null });
  expect(graph.nodes("A").map(node => node.agent_id)).toEqual([
    "a", "b", "cycle-a", "cycle-b", "fk-only", "g", "g-root", "g0", "orphan", "p", "pw", "strong", "u", "wf", "xai-child",
  ]);
  expect(graph.nodes("B").map(node => node.agent_id)).toEqual(["p"]);
  expect(graph.parent("A", "xai-child")).toMatchObject({ session_id: "sgg", agent_id: "g-root", link_quality: "exact" });
  expect(graph.node("A", "xai-child")?.provider).toBe("xai");
  expect(graph.node("A", "g-root")?.provider).toBe("google");
  expect([...graph.descendants("A", "p")]).not.toContain("xai-child");
  expect(graph.parent("A", "cycle-a")).toBeNull();
  expect(graph.parent("A", "cycle-b")).toMatchObject({ agent_id: "cycle-a", link_quality: "exact" });
  expect([...graph.descendants("A", "cycle-a")].sort()).toEqual(["cycle-b"]);
  expect([...graph.descendants("A", "cycle-b")]).toEqual([]);
  expect(graph.parent("A", "missing-agent")).toBeNull();
  expect([...graph.descendants("A", "missing-agent")]).toEqual([]);

  const cycleIds = ["cycle-a", "cycle-b"] as const;
  const cycleWalkA = ownershipWalk(graph, "A", cycleIds);
  expect(cycleWalkA).toEqual(["cycle-a", "cycle-b"]);
  expect(new Set(cycleWalkA).size).toBe(cycleWalkA.length);

  const beforeReverse = agentRows();
  seedSession("sc", "openai", "R");
  seedAgent("R", "cycle-b", "sc");
  link("R", "cycle-b", { launch_method: "native_subagent", link_quality: "exact", link_parent_session_id: "sc", link_parent_agent_id: "cycle-a" });
  seedAgent("R", "cycle-a", "sc");
  link("R", "cycle-a", { launch_method: "native_subagent", link_quality: "exact", link_parent_session_id: "sc", link_parent_agent_id: "cycle-b" });
  const reread = burn.readBurnGraph();
  const cycleWalkReverseInsert = ownershipWalk(reread, "R", cycleIds);
  expect(cycleWalkA).toEqual(cycleWalkReverseInsert);
  expect(ownershipWalk(reread, "A", cycleIds)).toEqual(cycleWalkA);
  expect(reread.parent("R", "cycle-a")).toBeNull();
  expect(reread.parent("R", "cycle-b")?.agent_id).toBe("cycle-a");
  const afterReverseRead = agentRows();
  burn.readBurnGraph();
  expect(agentRows()).toEqual(afterReverseRead);
  expect(afterReverseRead).not.toEqual(beforeReverse);

  db.getDb().exec("ROLLBACK TO fixture");
  seedSession("s", "anthropic", "A");
  seedAgent("A", "p", "s");
  seedSession("sq", "anthropic", "A");
  seedAgent("A", "q", "sq");
  seedAgent("A", "a", "s", "p", "subagent");
  link("A", "a", { launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: "sq", link_parent_agent_id: "q" });
  const conflictingGraph = burn.readBurnGraph();
  expect(conflictingGraph.parent("A", "a")).toMatchObject({ session_id: "s", agent_id: "p", link_quality: "exact" });
  expect([...conflictingGraph.descendants("A", "q")]).not.toContain("a");
  expect([...conflictingGraph.descendants("A", "p")]).toEqual(["a"]);
  db.getDb().exec("ROLLBACK TO fixture");
  db.getDb().exec("RELEASE fixture");

  seedSession("s", "anthropic", "local");
  seedAgent("local", "p", "s");
  link("local", "p", { launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: null, link_parent_agent_id: null });
  seedSession("sn", "openai", "local");
  seedAgent("local", "native", "sn");
  link("local", "native", { launch_method: "native_subagent", link_quality: "exact", link_parent_session_id: "s", link_parent_agent_id: "p" });
  const nativeBefore = burn.readBurnGraph().parent("local", "native");
  const storedBefore = db.getAgent("native", "local");
  expect(store.setAgentLink("native", {
    launch_method: "exec_child", link_quality: "guess", link_parent_session_id: "sn", link_parent_agent_id: null,
  }, "local")).toBe(false);
  expect(store.setAgentLink("native", {
    launch_method: "herdr_child", link_quality: "strong", link_parent_session_id: "other", link_parent_agent_id: "q",
  }, "local")).toBe(false);
  expect(linker.runLinker(NOW)).toBe(0);
  const nativeAfterWeakerEvidence = burn.readBurnGraph().parent("local", "native");
  expect(nativeAfterWeakerEvidence).toEqual(nativeBefore);
  if (nativeAfterWeakerEvidence === null) throw new Error("native parent missing");
  expect(nativeAfterWeakerEvidence.link_quality).toBe("exact");
  expect(db.getAgent("native", "local")).toEqual(storedBefore);
  expect(db.getAgent("native", "local")).toMatchObject({
    launch_method: "native_subagent", link_quality: "exact", link_parent_session_id: "s", link_parent_agent_id: "p",
  });
});
