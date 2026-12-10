import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { AgentLink, DbProvider, ModelCallRow } from "@/types";
import { call, step, turn } from "./fixtures/rows";

/** Task 7's frozen clock. Stale is `updated_at` 150; fresh is `NOW`. */
const NOW = 400_000;
const DEEP = "from=1000&to=2000";

interface TreeTurn {
  status: string;
  ended_at: number | null;
  outcome: string | null;
}

interface TreeNode {
  id: string;
  parent_id: string | null;
  kind: string;
  name: string;
  has_children: boolean;
  self_weight_usd: number | null;
  with_descendants_weight_usd: number | null;
  share_pct: number | null;
  call_count: number | null;
  label: "estimated" | "no price";
  provider: string | null;
  launch_method: string | null;
  link_quality: string | null;
  tracker_hook_ms: number | null;
  turn: TreeTurn | null;
  source: { path: string; offset: number; line: number } | null;
}

interface TreePage {
  nodes: TreeNode[];
  next_offset: number | null;
}

interface Walk {
  paths: string[][];
  idsAtParent: string[][];
  nodes: TreeNode[];
}

let db: typeof import("@/lib/db");
let store: typeof import("@/lib/telemetry/store");
let burn: typeof import("@/lib/telemetry/burn");
let route: typeof import("@/app/api/analytics/burn/tree/route");

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), "burn-tree-"));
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
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.stubGlobal("fetch", () => {
    throw new Error("network disabled");
  });
  db = await import("@/lib/db");
  store = await import("@/lib/telemetry/store");
  burn = await import("@/lib/telemetry/burn");
  route = await import("@/app/api/analytics/burn/tree/route");
});

afterAll(() => {
  db?.getDb().close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function treeId(parts: readonly string[]): string {
  return Buffer.from(JSON.stringify(parts), "utf8").toString("base64url");
}

function decoded(id: string): string[] {
  return JSON.parse(Buffer.from(id, "base64url").toString("utf8")) as string[];
}

async function get(qs: string): Promise<{ status: number; data: TreePage; body: { success: boolean; error?: { code: string } } }> {
  const response = await route.GET(new NextRequest(`http://localhost/api/analytics/burn/tree?${qs}`));
  const body = await response.json() as { success: boolean; data: TreePage; error?: { code: string } };
  return { status: response.status, data: body.data, body };
}

async function walk(query: string): Promise<Walk> {
  const paths: string[][] = [];
  const idsAtParent: string[][] = [];
  const nodes: TreeNode[] = [];

  async function expand(parent: string | null, kinds: string[]): Promise<void> {
    const ids: string[] = [];
    let offset = 0;
    for (let guard = 0; guard < 40; guard++) {
      const parentQs = parent === null ? "" : `&parent=${encodeURIComponent(parent)}`;
      const page = await get(`${query}&limit=1&offset=${offset}${parentQs}`);
      expect(page.status, JSON.stringify(page.body)).toBe(200);
      if (page.data.nodes.length === 0) {
        expect(page.data.next_offset).toBeNull();
        break;
      }
      expect(page.data.nodes).toHaveLength(1);
      const node = page.data.nodes[0]!;
      expect(node.parent_id).toBe(parent);
      ids.push(node.id);
      nodes.push(node);
      if (node.has_children) await expand(node.id, [...kinds, node.kind]);
      else paths.push([...kinds, node.kind]);
      if (page.data.next_offset === null) break;
      expect(page.data.next_offset).toBe(offset + 1);
      offset = page.data.next_offset;
    }
    idsAtParent.push(ids);
  }

  await expand(null, []);
  return { paths, idsAtParent, nodes };
}

function machine(id: string) {
  return { id, label: id };
}

function seedSession(id: string, provider: DbProvider, machineId: string) {
  db.createSession({
    id, status: "active", project: "fixture", cwd: "/fixture", entrypoint: "cli",
    started_at: NOW, ended_at: null, metadata: null,
  }, provider, machine(machineId));
}

function seedAgent(machineId: string, id: string, sessionId: string, parent: string | null = null) {
  db.createAgent({
    id, session_id: sessionId, parent_agent_id: parent, type: parent ? "subagent" : "main", subagent_type: null,
    description: "", status: "idle", current_tool: null, started_at: NOW, ended_at: null, metadata: null,
  }, machineId);
}

function link(machineId: string, agentId: string, edge: AgentLink) {
  expect(store.setAgentLink(agentId, edge, machineId)).toBe(true);
}

function insertRate(model: string, rates: { input?: number; output?: number; reasoning?: number | null } = {}) {
  db.getDb().prepare(`INSERT INTO model_prices (model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok,
      cache_write_per_mtok, reasoning_per_mtok, source, as_of, updated_at)
    VALUES (?, ?, ?, 0, 0, ?, 'synthetic test rate', '2026-12-11', ?)`).run(
    model, rates.input ?? 0, rates.output ?? 0, rates.reasoning ?? null, NOW,
  );
}

function putCall(machineId: string, row: ModelCallRow) {
  expect(store.upsertModelCall(row, machineId)).toBe(true);
}

function usdCall(machineId: string, id: string, sessionId: string, agentId: string, usd: number, endedAt: number, provider: DbProvider = "anthropic", model = "unit-price") {
  putCall(machineId, call({
    provider, call_id: id, session_id: sessionId, agent_id: agentId, model,
    ended_at: endedAt, request_count: null, input_tokens: usd * 1_000_000, updated_at: NOW,
  }));
}

function byId(nodes: readonly TreeNode[], kind: string, id: string): TreeNode {
  const found = nodes.find(node => node.kind === kind && decoded(node.id).at(-1) === id);
  expect(found, `${kind} ${id}`).toBeTruthy();
  return found!;
}

it("pages each tree level with the ranking totals", async () => {
  expect(() => { void fetch("http://127.0.0.1/burn-tree"); }).toThrow(/network disabled/);

  insertRate("unit-price", { input: 1 });
  insertRate("model+c", { input: 1 });
  insertRate("model.a/b", { input: 1 });
  insertRate("priced-grok", { input: 2 });
  insertRate("grok-a", { input: 2 });
  insertRate("grok-b", { output: 10, reasoning: 4 });
  insertRate("mixed:grok-a+grok-b", { input: 1000, output: 1000 });
  insertRate("unsplit", { input: 1000, output: 1000 });

  // Two siblings at each level, three agent depths, punctuation in two model names.
  seedSession("s-a", "anthropic", "m-a");
  seedSession("s-b", "anthropic", "m-a");
  seedAgent("m-a", "a1", "s-a");
  seedAgent("m-a", "a1b", "s-a");
  seedAgent("m-a", "a2", "s-a", "a1");
  seedAgent("m-a", "a2b", "s-a", "a1");
  seedAgent("m-a", "a3", "s-a", "a2");
  seedAgent("m-a", "a3b", "s-a", "a2");
  // Same-session agent_tool edge keeps the stored quality. a2 has no link columns, so its quality stays null.
  link("m-a", "a2b", {
    launch_method: "agent_tool", link_quality: "guess", link_parent_session_id: "s-a", link_parent_agent_id: "a1",
  });
  seedSession("s-link", "anthropic", "m-a");
  seedAgent("m-a", "link-1", "s-link");
  link("m-a", "link-1", {
    launch_method: "exec_child", link_quality: "exact", link_parent_session_id: "s-a", link_parent_agent_id: "a1",
  });
  seedSession("s-only", "anthropic", "m-a");
  seedAgent("m-a", "only-1", "s-only");
  link("m-a", "only-1", {
    launch_method: "herdr_child", link_quality: "strong", link_parent_session_id: "s-a", link_parent_agent_id: null,
  });
  seedSession("s-m2", "openai", "m-b");
  seedAgent("m-b", "b1", "s-m2");

  putCall("m-a", call({
    call_id: "call-new", session_id: "s-a", agent_id: "a3", model: "model+c",
    ended_at: 1800, input_tokens: 3_000_000, turn_id: "s-a:new", updated_at: NOW,
    source_ref: JSON.stringify({ path: "synthetic/tree.jsonl", offset: 4, line: 1 }),
  }));
  putCall("m-a", call({
    call_id: "call-old", session_id: "s-a", agent_id: "a3", model: "model+c",
    ended_at: 1400, input_tokens: 4_000_000, turn_id: "s-a:old", updated_at: NOW,
  }));
  usdCall("m-a", "call-a", "s-a", "a3", 1, 1600, "anthropic", "model.a/b");
  putCall("m-a", call({
    call_id: "call-b", session_id: "s-a", agent_id: "a3", model: "model.a/b",
    ended_at: 1600, input_tokens: 1_000_000, turn_id: "s-a:unknown", updated_at: NOW,
  }));
  putCall("m-a", call({
    call_id: "call-none", session_id: "s-a", agent_id: "a3", model: "no-such-model",
    ended_at: 1500, input_tokens: 9, updated_at: NOW,
  }));
  usdCall("m-a", "call-a3b", "s-a", "a3b", 2, 1550);
  usdCall("m-a", "call-a2b", "s-a", "a2b", 1, 1510);
  usdCall("m-a", "call-a1b", "s-a", "a1b", 4, 1520);
  usdCall("m-a", "call-link", "s-link", "link-1", 6, 1530);
  usdCall("m-a", "call-only", "s-only", "only-1", 7, 1540);
  usdCall("m-a", "call-sb", "s-b", "sb", 5, 1560);
  seedAgent("m-a", "sb", "s-b");
  usdCall("m-b", "call-mb", "s-m2", "b1", 8, 1570, "openai");

  expect(store.upsertTurn(turn({
    provider: "anthropic", turn_id: "s-a:new", session_id: "s-a", agent_id: "a3",
    started_at: 1700, ended_at: null, outcome: "running", hook_ms: 31, tracker_hook_ms: 7, updated_at: NOW,
  }), "m-a")).toBe(true);
  expect(store.upsertTurn(turn({
    provider: "anthropic", turn_id: "s-a:old", session_id: "s-a", agent_id: "a3",
    started_at: 1300, ended_at: 111, outcome: "completed", hook_ms: 31, tracker_hook_ms: 99, updated_at: NOW,
  }), "m-a")).toBe(true);
  expect(store.upsertTurn(turn({
    provider: "anthropic", turn_id: "s-a:unknown", session_id: "s-a", agent_id: "a3",
    started_at: 1600, ended_at: null, outcome: "running", hook_ms: 31, tracker_hook_ms: null, updated_at: NOW,
  }), "m-a")).toBe(true);
  expect(store.upsertToolStep(step({
    step_id: "z-step", session_id: "s-a", agent_id: "a3", call_id: "call-new", tool_name: "Grep",
    started_at: 10, ended_at: 12, updated_at: NOW,
  }), "m-a")).toBe(true);
  expect(store.upsertToolStep(step({
    step_id: "a-step", session_id: "s-a", agent_id: "a3", call_id: "call-new", tool_name: "Read",
    started_at: 20, ended_at: 22, updated_at: NOW,
  }), "m-a")).toBe(true);

  const firstWalk = await walk(DEEP);
  const secondWalk = await walk(DEEP);
  const parentNode = byId(firstWalk.nodes, "agent", "a1");
  const parentRanking = burn.rankBurn({ from: 1000, to: 2000, group: "agent", machine: "m-a" }).rows
    .find(row => row.key[1] === "a1");
  const sessionNode = byId(firstWalk.nodes, "session", "s-a");
  const sessionRanking = burn.rankBurn({ from: 1000, to: 2000, group: "session", machine: "m-a" }).rows
    .find(row => row.key[1] === "s-a");
  expect(parentRanking, "agent a1 ranking").toBeTruthy();
  expect(sessionRanking, "session s-a ranking").toBeTruthy();

  const knownCall = byId(firstWalk.nodes, "call", "call-new");
  const unknownCall = byId(firstWalk.nodes, "call", "call-b");
  const recordedCall = byId(firstWalk.nodes, "call", "call-old");
  const linked = byId(firstWalk.nodes, "agent", "link-1");
  const sessionOnly = byId(firstWalk.nodes, "agent", "only-1");
  const bareChild = byId(firstWalk.nodes, "agent", "a2");
  const toolChild = byId(firstWalk.nodes, "agent", "a2b");
  const unknownAgent = firstWalk.nodes.find(node => node.kind === "unknown_agent");
  const punctual = firstWalk.nodes.find(node => node.kind === "model" && node.name === "model.a/b");
  const newestModel = firstWalk.nodes.find(node => node.kind === "model" && node.name === "model+c");
  const unpriced = firstWalk.nodes.find(node => node.kind === "model" && node.name === "no-such-model");
  expect(punctual, "model.a/b").toBeTruthy();
  expect(newestModel, "model+c").toBeTruthy();
  expect(unknownAgent, "agent unknown").toBeTruthy();

  const sameTimeFirst = await get(`${DEEP}&limit=1&offset=0&parent=${encodeURIComponent(punctual!.id)}`);
  const lastPage = await get(`${DEEP}&limit=1&offset=1&parent=${encodeURIComponent(punctual!.id)}`);
  const newestFirst = await get(`${DEEP}&limit=1&offset=0&parent=${encodeURIComponent(newestModel!.id)}`);
  const newestLast = await get(`${DEEP}&limit=1&offset=1&parent=${encodeURIComponent(newestModel!.id)}`);
  const stepPage = await get(`${DEEP}&limit=10&parent=${encodeURIComponent(knownCall.id)}`);
  const terminal = await get(`${DEEP}&limit=10&parent=${encodeURIComponent(stepPage.data.nodes[0]!.id)}`);
  const outsideFilter = await get("from=0&to=1");

  expect(firstWalk.paths).toContainEqual(["machine", "session", "agent", "agent", "agent", "model", "call", "step"]);
  expect(firstWalk.idsAtParent.map(ids => new Set(ids).size)).toEqual(firstWalk.idsAtParent.map(ids => ids.length));
  expect(secondWalk).toEqual(firstWalk);
  expect(parentNode.with_descendants_weight_usd).toBe(parentRanking!.with_descendants_weight_usd);
  expect(sessionNode.with_descendants_weight_usd).toBe(sessionRanking!.with_descendants_weight_usd);
  expect(decoded(linked.id)).toEqual(["agent", "m-a", "anthropic", "s-link", "link-1"]);
  expect(decoded(sessionOnly.id)).toEqual(["agent", "m-a", "anthropic", "s-only", "only-1"]);
  expect(sessionOnly.parent_id).toBe(unknownAgent!.id);
  expect(unknownAgent).toMatchObject({ name: "agent unknown", kind: "unknown_agent" });
  expect([bareChild.link_quality, toolChild.link_quality, linked.link_quality, sessionOnly.link_quality]).toEqual([
    null, "guess", "exact", "strong",
  ]);
  expect([bareChild.launch_method, toolChild.launch_method, linked.launch_method, sessionOnly.launch_method]).toEqual([
    null, "agent_tool", "exec_child", "herdr_child",
  ]);
  expect(unpriced).toMatchObject({ self_weight_usd: null, label: "no price" });
  expect(knownCall.source).toEqual({ path: "synthetic/tree.jsonl", offset: 4, line: 1 });
  expect([knownCall.tracker_hook_ms, unknownCall.tracker_hook_ms]).toEqual([7, null]);
  expect(recordedCall.turn).toEqual({ status: "ended", ended_at: 111, outcome: "completed" });
  expect(recordedCall.tracker_hook_ms).toBe(99);
  expect(decoded(sameTimeFirst.data.nodes[0]!.id)).toEqual(["call", "m-a", "anthropic", "call-a"]);
  expect(decoded(lastPage.data.nodes[0]!.id)).toEqual(["call", "m-a", "anthropic", "call-b"]);
  expect(decoded(newestFirst.data.nodes[0]!.id)).toEqual(["call", "m-a", "anthropic", "call-new"]);
  expect(decoded(newestLast.data.nodes[0]!.id)).toEqual(["call", "m-a", "anthropic", "call-old"]);
  expect(stepPage.data.nodes.map(node => [node.kind, node.name])).toEqual([["step", "Grep"], ["step", "Read"]]);
  expect(stepPage.data.nodes.every(node => node.has_children === false)).toBe(true);
  expect(terminal.data).toEqual({ nodes: [], next_offset: null });
  expect(lastPage.data.next_offset).toBeNull();
  expect(outsideFilter.data.nodes).toEqual([]);

  // One Grok model whose single turn row covers three requests.
  seedSession("s-gk", "xai", "gk");
  seedAgent("gk", "gk-agent", "s-gk");
  putCall("gk", call({
    provider: "xai", call_id: "gk-turn", session_id: "s-gk", agent_id: "gk-agent", turn_id: "s-gk:turn:0",
    granularity: "turn", model: "priced-grok", ended_at: 3500, request_count: 3,
    input_tokens: 1_000_000, updated_at: NOW,
  }));
  const grokWalk = await walk("from=3000&to=4000&machine=gk");
  const grokModelNode = grokWalk.nodes.find(node => node.kind === "model" && node.name === "priced-grok");
  expect(grokModelNode, "priced-grok").toBeTruthy();
  const grokCallPage = await get(`from=3000&to=4000&machine=gk&limit=10&parent=${encodeURIComponent(grokModelNode!.id)}`);
  expect(grokModelNode!.call_count).toBe(3);
  expect(grokCallPage.data.nodes.map(node => node.call_count)).toEqual([3]);

  // Four priced sessions, one provider each, with no legacy totals and no quota snapshots.
  for (const provider of ["anthropic", "openai", "xai", "google"] as const) {
    seedSession(`p-${provider}`, provider, "pv");
    seedAgent("pv", provider, `p-${provider}`);
    usdCall("pv", provider, `p-${provider}`, provider, 1, 5500, provider);
  }
  const pricedWalk = await walk("from=5000&to=6000&machine=pv");
  const providersInWalk = new Set(pricedWalk.nodes.filter(node => node.kind === "call").map(node => node.provider));
  expect([...providersInWalk].sort()).toEqual(["anthropic", "google", "openai", "xai"]);
  expect(db.getDb().prepare("SELECT COUNT(*) AS n FROM quota_samples").get()).toEqual({ n: 0 });

  // Task 3's mixed turn is reachable from each constituent model, at that model's own weight.
  const split = {
    "grok-a": { input: 1_000_000, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
    "grok-b": { input: 0, output: 1_000_000, cache_read: 0, cache_write: 0, reasoning: 250_000 },
  };
  seedSession("s-mx", "xai", "mx");
  seedAgent("mx", "mx-agent", "s-mx");
  putCall("mx", call({
    provider: "xai", call_id: "mixed", session_id: "s-mx", agent_id: "mx-agent", turn_id: "s-mx:turn:0",
    granularity: "turn", model: "mixed:grok-a+grok-b", model_usage: JSON.stringify(split),
    ended_at: 4500, request_count: 3,
    input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 250_000,
    updated_at: NOW,
  }));
  const mixedWalk = await walk("from=4000&to=5000&machine=mx");
  const mixedModelChildren = mixedWalk.nodes.filter(node => node.kind === "model");
  const mixedTurnDetailKey = treeId(["call", "mx", "xai", "mixed"]);
  const modelA = mixedModelChildren.find(node => node.name === "grok-a");
  const modelB = mixedModelChildren.find(node => node.name === "grok-b");
  expect(modelA && modelB, "mixed model children").toBeTruthy();
  const underA = await get(`from=4000&to=5000&machine=mx&limit=10&parent=${encodeURIComponent(modelA!.id)}`);
  const underB = await get(`from=4000&to=5000&machine=mx&limit=10&parent=${encodeURIComponent(modelB!.id)}`);
  const mixedDetailKeysUnderA = underA.data.nodes.map(node => node.id);
  const mixedDetailKeysUnderB = underB.data.nodes.map(node => node.id);
  expect(mixedModelChildren.map(node => [node.name, node.self_weight_usd, node.call_count]).sort()).toEqual([
    ["grok-a", 2, null], ["grok-b", 8.5, null],
  ]);
  expect(mixedDetailKeysUnderA).toEqual([mixedTurnDetailKey]);
  expect(mixedDetailKeysUnderB).toEqual([mixedTurnDetailKey]);
  expect(underA.data.nodes.map(node => [node.self_weight_usd, node.call_count])).toEqual([[2, null]]);
  expect(underB.data.nodes.map(node => [node.self_weight_usd, node.call_count])).toEqual([[8.5, null]]);

  // Task 7's completed, stale and fresh sessions, each joined to an open turn.
  const openCases = [
    { id: "ot-done", status: "completed", ended_at: 150, updated_at: 350 },
    { id: "ot-stale", status: "active", ended_at: null, updated_at: 150 },
    { id: "ot-fresh", status: "active", ended_at: null, updated_at: NOW },
  ] as const;
  const insertSession = db.getDb().prepare(`
    INSERT INTO sessions (machine_id, id, status, project, cwd, entrypoint, provider, started_at, ended_at, updated_at)
    VALUES ('ot', ?, ?, 'fixture', '/fixture', 'cli', 'openai', 50, ?, ?)
  `);
  for (const session of openCases) {
    insertSession.run(session.id, session.status, session.ended_at, session.updated_at);
    seedAgent("ot", session.id, session.id);
    expect(store.upsertTurn(turn({
      provider: "openai", turn_id: `${session.id}:t`, session_id: session.id, agent_id: session.id,
      started_at: 50, ended_at: null, outcome: "running", updated_at: NOW,
    }), "ot")).toBe(true);
    putCall("ot", call({
      provider: "openai", call_id: session.id, session_id: session.id, agent_id: session.id,
      turn_id: `${session.id}:t`, model: "unit-price", started_at: null, ended_at: 280,
      input_tokens: 1_000_000, updated_at: NOW,
    }));
  }
  const openWalk = await walk("from=0&to=1000&machine=ot");
  const completedCall = byId(openWalk.nodes, "call", "ot-done");
  const staleCall = byId(openWalk.nodes, "call", "ot-stale");
  const freshCall = byId(openWalk.nodes, "call", "ot-fresh");
  expect([completedCall.turn, staleCall.turn, freshCall.turn]).toEqual([
    { status: "ended", ended_at: 150, outcome: null },
    { status: "ended", ended_at: 150, outcome: null },
    { status: "running", ended_at: null, outcome: "running" },
  ]);
});

it("rejects malformed paging and parent ids", async () => {
  const cases = [
    ["from=0&to=10&limit=0", "INVALID_INPUT"],
    ["from=0&to=10&limit=101", "INVALID_INPUT"],
    ["from=0&to=10&limit=-1", "INVALID_INPUT"],
    ["from=0&to=10&limit=1.5", "INVALID_INPUT"],
    ["from=0&to=10&offset=-1", "INVALID_INPUT"],
    ["from=0&to=10&offset=nope", "INVALID_INPUT"],
    ["from=0&to=10&parent=%%%", "INVALID_INPUT"],
    [`from=0&to=10&parent=${encodeURIComponent(treeId(["nope"]))}`, "INVALID_INPUT"],
    [`from=0&to=10&parent=${encodeURIComponent(treeId(["call", "only-two"]))}`, "INVALID_INPUT"],
    [`from=0&to=10&parent=${encodeURIComponent(Buffer.from(JSON.stringify(["machine", 1]), "utf8").toString("base64url"))}`, "INVALID_INPUT"],
    [`from=0&to=10&parent=${encodeURIComponent(treeId(["session", "m-a", "claude", "s-a"]))}`, "INVALID_INPUT"],
    ["from=0&to=10&machine=bad%2Fid", "INVALID_MACHINE"],
  ] as const;
  for (const [qs, code] of cases) {
    const page = await get(qs);
    expect(page.status, qs).toBe(400);
    expect(page.body, qs).toMatchObject({ success: false, error: { code } });
  }
});

it("does not leak calls or steps across machines", async () => {
  seedSession("s-leak", "anthropic", "leak-a");
  seedSession("s-leak", "anthropic", "leak-b");
  seedAgent("leak-a", "agent", "s-leak");
  seedAgent("leak-b", "agent", "s-leak");
  putCall("leak-a", call({
    call_id: "same", session_id: "s-leak", agent_id: "agent", model: "unit-price",
    ended_at: 6500, input_tokens: 1_000_000, updated_at: NOW,
  }));
  putCall("leak-b", call({
    call_id: "same", session_id: "s-leak", agent_id: "agent", model: "unit-price",
    ended_at: 6500, input_tokens: 1_000_000, updated_at: NOW,
  }));
  expect(store.upsertToolStep(step({
    step_id: "step-a", session_id: "s-leak", agent_id: "agent", call_id: "same", tool_name: "tool-a",
    started_at: 1, updated_at: NOW,
  }), "leak-a")).toBe(true);
  expect(store.upsertToolStep(step({
    step_id: "step-b", session_id: "s-leak", agent_id: "agent", call_id: "same", tool_name: "tool-b",
    started_at: 1, updated_at: NOW,
  }), "leak-b")).toBe(true);

  const parentA = treeId(["call", "leak-a", "anthropic", "same"]);
  const parentB = treeId(["call", "leak-b", "anthropic", "same"]);
  const range = "from=6000&to=7000";
  const scoped = await get(`${range}&machine=leak-b&parent=${encodeURIComponent(parentA)}`);
  const own = await get(`${range}&machine=leak-b&parent=${encodeURIComponent(parentB)}`);
  const walked = await walk(`${range}&machine=leak-b`);
  expect(scoped.data.nodes).toEqual([]);
  expect(own.data.nodes.map(node => node.name)).toEqual(["tool-b"]);
  expect(walked.nodes.map(node => decoded(node.id)[1])).not.toContain("leak-a");
  expect(walked.nodes.map(node => node.name)).not.toContain("tool-a");
});

it("runs at most one ranking for a root page and a session page", async () => {
  seedSession("s-rank", "anthropic", "rank-m");
  seedAgent("rank-m", "rank-a", "s-rank");
  usdCall("rank-m", "call-rank", "s-rank", "rank-a", 1, 12_000);
  const spy = vi.spyOn(burn, "rankBurn");
  try {
    const root = await get("from=12000&to=13000&machine=rank-m&limit=1");
    expect(root.status).toBe(200);
    expect(root.data.nodes.map(node => node.kind)).toEqual(["machine"]);
    const rootGroups = spy.mock.calls.map(call => call[0].group);
    expect(rootGroups.length).toBeLessThanOrEqual(1);
    expect(rootGroups).toEqual(["machine"]);

    spy.mockClear();
    const parent = treeId(["session", "rank-m", "anthropic", "s-rank"]);
    const session = await get(`from=12000&to=13000&machine=rank-m&limit=1&parent=${encodeURIComponent(parent)}`);
    expect(session.status).toBe(200);
    expect(session.data.nodes.map(node => node.kind)).toEqual(["agent"]);
    const sessionGroups = spy.mock.calls.map(call => call[0].group);
    expect(sessionGroups.length).toBeLessThanOrEqual(1);
    expect(sessionGroups).toEqual(["agent"]);
  } finally {
    spy.mockRestore();
  }
});

it("does not read a session that has no calls in the window", async () => {
  seedSession("s-busy", "anthropic", "sess-m");
  seedSession("s-idle", "openai", "sess-m");
  seedAgent("sess-m", "sess-a", "s-busy");
  usdCall("sess-m", "call-busy", "s-busy", "sess-a", 1, 11_000);

  const database = db.getDb();
  const hits: { sql: string; args: unknown[]; ids: string[] }[] = [];
  const originalPrepare = database.prepare.bind(database);
  const prepare = vi.spyOn(database, "prepare").mockImplementation((sql: string) => {
    const stmt = originalPrepare(sql);
    if (!/\bsessions\b/i.test(sql)) return stmt;
    return new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop !== "all" && prop !== "get") {
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        }
        const method = Reflect.get(target, prop, receiver) as (...args: unknown[]) => unknown;
        return (...args: unknown[]) => {
          const result = method.apply(target, args);
          hits.push({ sql, args, ids: sessionIds(result) });
          return result;
        };
      },
    });
  });
  try {
    const page = await get("from=11000&to=12000&machine=sess-m&limit=50");
    expect(page.status).toBe(200);
    expect(page.data.nodes.map(node => node.name)).toEqual(["sess-m"]);
    // The provider lookup is the tree's own session read. readBurnGraph still scans session keys in burn.ts.
    const providerReads = hits.filter(hit =>
      /\bfrom sessions\b/i.test(hit.sql) && /\bprovider\b/i.test(hit.sql) && !/\bjoin\b/i.test(hit.sql));
    const seen = providerReads.flatMap(hit => [
      ...hit.ids,
      ...hit.args.filter((arg): arg is string => arg === "s-busy" || arg === "s-idle"),
    ]);
    expect(providerReads.length).toBeGreaterThan(0);
    expect(providerReads.every(hit => /\bwhere\b/i.test(hit.sql))).toBe(true);
    expect(seen).toContain("s-busy");
    expect(seen).not.toContain("s-idle");
  } finally {
    prepare.mockRestore();
  }
});

function sessionIds(result: unknown): string[] {
  const rows = Array.isArray(result) ? result : result == null ? [] : [result];
  const ids: string[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as { id?: unknown; session_id?: unknown };
    if (typeof record.id === "string") ids.push(record.id);
    if (typeof record.session_id === "string") ids.push(record.session_id);
  }
  return ids;
}
