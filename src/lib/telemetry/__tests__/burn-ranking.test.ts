import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { BurnActor } from "@/lib/telemetry/burn";
import type { AgentLink, DbProvider, ModelCallRow } from "@/types";
import { call } from "./fixtures/rows";

const NOW = 1_700_000_000_000;
const GENERATED_AT = "2026-12-11T15:04:00.000Z";
const PARTIAL_FROM = Date.parse("2026-12-11T15:00:00.000Z");
const PARTIAL_TO = Date.parse("2026-12-11T18:00:00.000Z");

let db: typeof import("@/lib/db");
let store: typeof import("@/lib/telemetry/store");
let burn: typeof import("@/lib/telemetry/burn");
let agyDir: string;

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), "burn-ranking-"));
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
    if (key === "ANTIGRAVITY_USAGE_DIR") agyDir = dir;
  }
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.stubGlobal("fetch", () => {
    throw new Error("network disabled");
  });
  db = await import("@/lib/db");
  store = await import("@/lib/telemetry/store");
  burn = await import("@/lib/telemetry/burn");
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

function insertRate(model: string, rates: { input?: number; output?: number; cache_read?: number; cache_write?: number; reasoning?: number | null }) {
  db.getDb().prepare(`INSERT INTO model_prices (model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok,
      cache_write_per_mtok, reasoning_per_mtok, source, as_of, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'synthetic test rate', '2026-12-11', ?)`).run(
    model, rates.input ?? 0, rates.output ?? 0, rates.cache_read ?? 0, rates.cache_write ?? 0, rates.reasoning ?? null, NOW,
  );
}

function putCall(machineId: string, row: ModelCallRow) {
  expect(store.upsertModelCall(row, machineId)).toBe(true);
}

function usdCall(machineId: string, id: string, sessionId: string, agentId: string, usd: number, endedAt: number, provider: DbProvider = "anthropic"): void {
  putCall(machineId, call({
    provider, call_id: id, session_id: sessionId, agent_id: agentId, model: "rank-unit",
    ended_at: endedAt, request_count: null, input_tokens: usd * 1_000_000, updated_at: NOW,
  }));
}

function actor(rows: readonly BurnActor[], id: string): BurnActor {
  const found = rows.find(row => row.key[row.key.length - 1] === id);
  expect(found).toBeTruthy();
  return found!;
}

it("ranks self weight and reports unpriced units separately", () => {
  expect(() => { void fetch("http://127.0.0.1/burn-ranking"); }).toThrow(/network disabled/);

  insertRate("rank-unit", { input: 1 });
  insertRate("priced-grok", { input: 2 });
  insertRate("grok-a", { input: 2 });
  insertRate("grok-b", { output: 10, reasoning: 4 });
  // Decoys: pricing the mixed label or `unsplit` would hide the component split.
  insertRate("mixed:grok-a+grok-b", { input: 1000, output: 1000 });
  insertRate("unsplit", { input: 1000, output: 1000 });
  insertRate("cache-heavy", { cache_read: 0.01 });

  seedSession("s", "anthropic", "A");
  seedAgent("A", "p", "s");
  seedAgent("A", "c", "s", "p", "subagent");
  seedAgent("A", "gc", "s", "c", "subagent");
  seedAgent("A", "u", "s", "p", "subagent");
  seedSession("sz", "anthropic", "A");
  seedAgent("A", "z", "sz");
  seedAgent("A", "edge", "s");
  usdCall("A", "p", "s", "p", 6, 150);
  usdCall("A", "c", "s", "c", 3, 160);
  usdCall("A", "gc", "s", "gc", 1, 170);
  usdCall("A", "z", "sz", "z", 0, 180);
  putCall("A", call({
    call_id: "u", session_id: "s", agent_id: "u", model: "no-such-model",
    ended_at: 190, request_count: null, input_tokens: 50, updated_at: NOW,
  }));
  // Outside [100, 200): a huge row must not move the parent.
  usdCall("A", "before", "s", "edge", 100, 99);
  usdCall("A", "after", "s", "edge", 100, 200);

  // Same session and agent ids on another machine stay separate.
  seedSession("s", "anthropic", "B");
  seedAgent("B", "p", "s");
  usdCall("B", "p", "s", "p", 4, 150);

  const ranking = burn.rankBurn({ from: 100, to: 200, group: "agent", machine: "A" });
  const parent = actor(ranking.rows, "p");
  const fiveCalls = ranking;
  const zeroWeightActorInPositiveRanking = actor(ranking.rows, "z");
  expect(parent).toMatchObject({ self_weight_usd: 6, with_descendants_weight_usd: 10, share_pct: 60, label: "estimated" });
  expect(ranking.rows.map(row => row.self_weight_usd)).toEqual([6, 3, 1, 0]);
  expect(fiveCalls).toMatchObject({ call_count: 5, unpriced_call_count: 1, warning: null });
  expect(zeroWeightActorInPositiveRanking).toMatchObject({ self_weight_usd: 0, share_pct: 0 });
  expect(actor(ranking.rows, "c").with_descendants_weight_usd).toBe(4);
  expect(ranking.rows.map(row => row.key)).not.toContainEqual(["B", "p"]);

  const selected = burn.selectBurnCalls({ from: 100, to: 200, machine: "A" }).map(row => row.call_id).sort();
  expect(selected).toEqual(["c", "gc", "p", "u", "z"]);
  const older = { machine_id: "A", provider: "anthropic", call_id: "p", updated_at: 1, marker: "old" };
  const newer = { machine_id: "A", provider: "anthropic", call_id: "p", updated_at: 2, marker: "new" };
  expect(burn.dedupeBurnCalls([older, newer, { ...older, call_id: "c", marker: "other" }])).toEqual([
    newer, { ...older, call_id: "c", marker: "other" },
  ]);

  const bothMachines = burn.rankBurn({ from: 100, to: 200, group: "agent" });
  expect(bothMachines.rows.map(row => [row.key, row.self_weight_usd])).toEqual([
    [["A", "p"], 6], [["B", "p"], 4], [["A", "c"], 3], [["A", "gc"], 1], [["A", "z"], 0],
  ]);
  expect(bothMachines.call_count).toBe(6);

  const groups = ["agent", "subagent", "session", "model", "machine", "provider"] as const;
  const six = Object.fromEntries(groups.map(group => [
    group, burn.rankBurn({ from: 100, to: 200, group, machine: "A" }),
  ])) as Record<(typeof groups)[number], ReturnType<typeof burn.rankBurn>>;
  for (const group of groups) {
    expect(six[group]).toMatchObject({ call_count: 5, unpriced_call_count: 1, priced_weight_usd: 10, warning: null });
  }
  expect(six.subagent.rows.map(row => row.self_weight_usd)).toEqual([3, 1]);
  expect(six.subagent.rows[0]?.share_pct).toBe(30);
  // Same-session subagents are the session's own calls. sz is the priced-zero root.
  expect(six.session.rows).toEqual([
    expect.objectContaining({ key: ["A", "s"], self_weight_usd: 10, with_descendants_weight_usd: 10 }),
    expect.objectContaining({ key: ["A", "sz"], self_weight_usd: 0, with_descendants_weight_usd: 0 }),
  ]);
  expect(six.model.rows.map(row => [row.key, row.call_count, row.self_weight_usd])).toEqual([[["rank-unit"], 4, 10]]);
  expect(six.machine.rows.map(row => [row.key, row.self_weight_usd, row.with_descendants_weight_usd])).toEqual([[["A"], 10, 10]]);
  expect(six.provider.rows.map(row => row.key)).toEqual([["anthropic"]]);

  // Session-only children count in the parent session total and in no parent agent.
  seedSession("sp", "anthropic", "S");
  seedAgent("S", "p", "sp");
  seedSession("sc", "openai", "S");
  seedAgent("S", "b", "sc");
  link("S", "b", { launch_method: "exec_child", link_quality: "exact", link_parent_session_id: "sp", link_parent_agent_id: null });
  usdCall("S", "p", "sp", "p", 2, 1_300, "anthropic");
  usdCall("S", "b", "sc", "b", 5, 1_310, "openai");
  const sessionOnlyAgents = burn.rankBurn({ from: 1_300, to: 1_400, group: "agent", machine: "S" });
  const sessionOnlySessions = burn.rankBurn({ from: 1_300, to: 1_400, group: "session", machine: "S" });
  expect(actor(sessionOnlyAgents.rows, "p")).toMatchObject({ self_weight_usd: 2, with_descendants_weight_usd: 2 });
  expect(actor(sessionOnlySessions.rows, "sp")).toMatchObject({ self_weight_usd: 2, with_descendants_weight_usd: 7 });
  expect(actor(sessionOnlySessions.rows, "sc")).toMatchObject({ self_weight_usd: 5, with_descendants_weight_usd: 5 });

  // Threshold: eight priced NULL counts plus one unpriced Grok turn (modelCalls).
  seedSession("st", "xai", "T");
  seedAgent("T", "t", "st");
  for (let i = 0; i < 8; i++) usdCall("T", `priced-${i}`, "st", "t", 1, 250);
  putCall("T", call({
    provider: "xai", call_id: "grok-turn", session_id: "st", agent_id: "t", turn_id: "st:turn:0",
    granularity: "turn", model: "unpriced-grok", ended_at: 260, request_count: 2, input_tokens: 10, updated_at: NOW,
  }));
  const atThreshold = burn.rankBurn({ from: 200, to: 300, group: "agent", machine: "T" });
  expect(atThreshold).toMatchObject({ call_count: 10, unpriced_call_count: 2, warning: null });
  putCall("T", call({
    provider: "xai", call_id: "grok-turn", session_id: "st", agent_id: "t", turn_id: "st:turn:0",
    granularity: "turn", model: "unpriced-grok", ended_at: 260, request_count: 3, input_tokens: 11, updated_at: NOW + 1,
  }));
  const aboveThreshold = burn.rankBurn({ from: 200, to: 300, group: "agent", machine: "T" });
  expect(aboveThreshold).toMatchObject({
    call_count: 11, unpriced_call_count: 3,
    warning: "More than 20% of API requests have no price; the top-ranked actor may be wrong.",
  });
  expect(aboveThreshold.unpriced).toContainEqual(expect.objectContaining({ unit: "turn", count: 1, call_count: 3, label: "no price" }));

  seedSession("sg", "xai", "P");
  seedAgent("P", "g", "sg");
  putCall("P", call({
    provider: "xai", call_id: "priced-grok", session_id: "sg", agent_id: "g", turn_id: "sg:turn:0",
    granularity: "turn", model: "priced-grok", ended_at: 350, request_count: 3,
    input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0,
    updated_at: NOW,
  }));
  const pricedGrok = burn.rankBurn({ from: 300, to: 400, group: "agent", machine: "P" });
  expect(pricedGrok.rows).toHaveLength(1);
  expect(pricedGrok.rows[0]).toMatchObject({ call_count: 3, self_weight_usd: 2, tokens: { input_tokens: 1_000_000 } });

  const split = {
    "grok-a": { input: 1_000_000, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
    "grok-b": { input: 0, output: 1_000_000, cache_read: 0, cache_write: 0, reasoning: 250_000 },
  };
  seedSession("sm", "xai", "M");
  seedAgent("M", "m", "sm");
  putCall("M", call({
    provider: "xai", call_id: "mixed", session_id: "sm", agent_id: "m", turn_id: "sm:turn:0",
    granularity: "turn", model: "mixed:grok-a+grok-b", model_usage: JSON.stringify(split),
    ended_at: 450, request_count: 3,
    input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 250_000,
    updated_at: NOW,
  }));
  const mixedByModel = burn.rankBurn({ from: 400, to: 500, group: "model", machine: "M" });
  const mixedByProvider = burn.rankBurn({ from: 400, to: 500, group: "provider", machine: "M" });
  expect(mixedByModel.rows.map(row => [row.key, row.self_weight_usd, row.call_count])).toEqual([
    [["grok-b"], 8.5, null], [["grok-a"], 2, null],
  ]);
  expect(mixedByProvider).toMatchObject({ priced_weight_usd: 10.5, call_count: 3, unpriced_call_count: 0 });
  expect(mixedByProvider.rows[0]).toMatchObject({
    key: ["xai"], call_count: 3, self_weight_usd: 10.5, with_descendants_weight_usd: 10.5,
    tokens: { input_tokens: 1_000_000, output_tokens: 1_000_000, reasoning_tokens: 250_000 },
  });
  expect(mixedByModel.rows).toHaveLength(2);

  const providers = ["anthropic", "openai", "xai", "google"] as const;
  for (const provider of providers) {
    seedSession(`all-${provider}`, provider, "ALL");
    seedAgent("ALL", provider, `all-${provider}`);
    usdCall("ALL", provider, `all-${provider}`, provider, 1, 550, provider);
  }
  const allProvidersRank = burn.rankBurn({ from: 500, to: 600, group: "provider", machine: "ALL" });
  expect(allProvidersRank.rows.map(row => row.key[0]).sort()).toEqual(["anthropic", "google", "openai", "xai"]);
  expect(allProvidersRank.call_count).toBe(4);
  const onlyOpenAI = burn.rankBurn({ from: 500, to: 600, group: "agent", machine: "ALL", provider: "openai" });
  expect(onlyOpenAI.rows.map(row => row.key)).toEqual([["ALL", "openai"]]);
  expect(onlyOpenAI).toMatchObject({ call_count: 1, priced_weight_usd: 1, unpriced_call_count: 0 });

  const emptyWindow = burn.rankBurn({ from: 1, to: 2, group: "agent", machine: "nobody" });
  expect(emptyWindow).toMatchObject({ call_count: 0, unpriced_call_count: 0, warning: null, rows: [] });

  writeFileSync(join(agyDir, "analytics.json"), JSON.stringify({
    schemaVersion: 1,
    generatedAt: GENERATED_AT,
    dayBoundary: "host-local",
    history: {
      trackingSince: "2026-12-11T00:00:00.000Z",
      lastActivity: GENERATED_AT,
      conversations: 3,
      steps: 25,
      surfaces: [
        { surface: "app", state: "ok", conversations: 1, steps: 12 },
        { surface: "ide", state: "ok", conversations: 1, steps: 4 },
        { surface: "cli", state: "ok", conversations: 1, steps: 9 },
      ],
      daily: [{ date: "2026-12-11", observedSteps: 25, baselineSteps: 0, activeConversations: 3 }],
    },
    cli: null,
    warnings: [],
  }));
  const remoteAt = "2026-12-11T16:00:00.000Z";
  db.upsertMachineSnapshot({ id: "remote-1", label: "Remote" }, "antigravity", Date.parse(remoteAt), JSON.stringify({
    analytics: {
      schemaVersion: 1, generatedAt: remoteAt, dayBoundary: "host-local",
      history: {
        trackingSince: null, lastActivity: null, conversations: 1, steps: 7,
        surfaces: [
          { surface: "app", state: "ok", conversations: 1, steps: 7 },
          { surface: "ide", state: "empty", conversations: 0, steps: 0 },
          { surface: "cli", state: "ok", conversations: 0, steps: 3 },
        ],
        daily: [],
      },
      cli: null, warnings: [],
    },
    invocations: null,
  }));
  seedSession("local-cli", "google", "local");
  seedAgent("local", "cli-agent", "local-cli");
  usdCall("local", "cli-call", "local-cli", "cli-agent", 1, PARTIAL_FROM, "google");
  const partial = burn.rankBurn({ from: PARTIAL_FROM, to: PARTIAL_TO, group: "agent", machine: "local" });
  const surfaceRows = partial.unpriced.filter(row => row.unit === "step");
  expect(partial).toMatchObject({ call_count: 1, unpriced_call_count: 0, warning: null });
  expect(partial.rows.map(row => row.self_weight_usd)).toEqual([1]);
  expect(surfaceRows.map(row => [row.surface, row.unit, row.count, row.coverage, row.snapshot_count, row.label]).sort()).toEqual([
    ["app", "step", null, "period_unavailable", 12, "no price"],
    ["ide", "step", null, "period_unavailable", 4, "no price"],
  ]);
  expect(surfaceRows.every(row => row.call_count === null)).toBe(true);
  expect(surfaceRows.map(row => row.surface)).not.toContain("cli");
  expect(surfaceRows.find(row => row.surface === "app")?.observed_at).toBe(Date.parse(GENERATED_AT));
  const remoteSurfaces = burn.rankBurn({ from: PARTIAL_FROM, to: PARTIAL_TO, group: "agent", machine: "remote-1" });
  expect(remoteSurfaces.unpriced.map(row => [row.surface, row.snapshot_count, row.observed_at, row.count, row.coverage])).toEqual([
    ["app", 7, Date.parse(remoteAt), null, "period_unavailable"],
  ]);
  expect(burn.surfaceObservedAt("not-a-date")).toBeNull();
  expect(burn.surfaceObservedAt(GENERATED_AT)).toBe(Date.parse(GENERATED_AT));
  const anthropicOnly = burn.rankBurn({ from: PARTIAL_FROM, to: PARTIAL_TO, group: "agent", provider: "anthropic" });
  expect(anthropicOnly).toMatchObject({ call_count: 0, unpriced_call_count: 0 });
  expect(anthropicOnly.unpriced.filter(row => row.unit === "step")).toEqual([]);

  // A model that also has an unpriced call keeps those requests on the priced actor.
  seedSession("mix-price", "anthropic", "Q");
  seedAgent("Q", "q", "mix-price");
  usdCall("Q", "priced", "mix-price", "q", 1, 1_450);
  putCall("Q", call({
    call_id: "blind", session_id: "mix-price", agent_id: "q", model: "rank-unit",
    ended_at: 1_460, request_count: 4, usage_quality: "none", input_tokens: 80, updated_at: NOW,
  }));
  const modelOwnsUnpriced = burn.rankBurn({ from: 1_400, to: 1_500, group: "model", machine: "Q" });
  expect(modelOwnsUnpriced.rows.map(row => [row.key, row.call_count, row.self_weight_usd])).toEqual([[["rank-unit"], 5, 1]]);
  expect(modelOwnsUnpriced).toMatchObject({ call_count: 5, unpriced_call_count: 4 });

  // A high cache-read count at a tiny rate ranks below a smaller fresh-input call.
  seedSession("cache-s", "anthropic", "C");
  seedAgent("C", "heavy", "cache-s");
  seedAgent("C", "fresh", "cache-s");
  putCall("C", call({
    call_id: "heavy", session_id: "cache-s", agent_id: "heavy", model: "cache-heavy",
    ended_at: 1_250, request_count: null, cache_read_tokens: 100_000_000, updated_at: NOW,
  }));
  usdCall("C", "fresh", "cache-s", "fresh", 3, 1_260);
  const cacheRank = burn.rankBurn({ from: 1_200, to: 1_300, group: "agent", machine: "C" });
  expect(cacheRank.rows.map(row => row.self_weight_usd)).toEqual([3, 1]);
  expect(cacheRank.rows[1]).toMatchObject({ key: ["C", "heavy"], tokens: { cache_read_tokens: 100_000_000 } });
  expect(cacheRank.rows[0]?.tokens.input_tokens).toBeLessThan(cacheRank.rows[1]?.tokens.cache_read_tokens ?? 0);

  seedSession("gp", "anthropic", "G");
  seedAgent("G", "p", "gp");
  seedSession("gg", "anthropic", "G");
  seedAgent("G", "g", "gg");
  link("G", "g", { launch_method: "native_subagent", link_quality: "exact", link_parent_session_id: "gp", link_parent_agent_id: "p" });
  expect(store.setAgentFields("g", { kind: "approval_review" }, "G")).toBe(true);
  seedSession("gb", "openai", "G");
  seedAgent("G", "b", "gb");
  link("G", "b", { launch_method: "native_subagent", link_quality: "exact", link_parent_session_id: "gp", link_parent_agent_id: "p" });
  usdCall("G", "p", "gp", "p", 2, 850);
  usdCall("G", "g", "gg", "g", 3, 860);
  usdCall("G", "b", "gb", "b", 5, 870, "openai");
  const delegatedBKey = ["G", "b"];
  const subagentRank = burn.rankBurn({ from: 800, to: 900, group: "subagent", machine: "G" });
  const guardianAgents = burn.rankBurn({ from: 800, to: 900, group: "agent", machine: "G" });
  const guardianAgentRank = actor(guardianAgents.rows, "g");
  expect(subagentRank.rows.map(row => row.key)).toEqual([delegatedBKey]);
  expect(subagentRank.priced_weight_usd).toBe(10);
  expect(subagentRank.rows[0]?.share_pct).toBe(50);
  expect(guardianAgentRank.self_weight_usd).toBeGreaterThan(0);

  seedSession("zu", "anthropic", "Z");
  seedAgent("Z", "only", "zu");
  putCall("Z", call({
    call_id: "only", session_id: "zu", agent_id: "only", model: "no-such-model",
    ended_at: 950, request_count: null, input_tokens: 9, updated_at: NOW,
  }));
  const allUnpriced = burn.rankBurn({ from: 900, to: 1_000, group: "agent", machine: "Z" });
  expect(allUnpriced).toMatchObject({ rows: [], priced_weight_usd: 0 });
  expect(allUnpriced.unpriced_call_count).toBe(1);

  seedSession("zd", "anthropic", "D");
  seedAgent("D", "zero", "zd");
  usdCall("D", "zero", "zd", "zero", 0, 1_050);
  const zeroDenominatorRanking = burn.rankBurn({ from: 1_000, to: 1_100, group: "agent", machine: "D" });
  expect(zeroDenominatorRanking.priced_weight_usd).toBe(0);
  expect(zeroDenominatorRanking.rows[0]?.share_pct).toBeNull();
  expect(zeroDenominatorRanking.rows[0]?.self_weight_usd).toBe(0);

  seedSession("ua", "anthropic", "U");
  seedAgent("U", "anc", "ua");
  seedAgent("U", "kid", "ua", "anc", "subagent");
  putCall("U", call({
    call_id: "anc", session_id: "ua", agent_id: "anc", model: "no-such-model",
    ended_at: 1_150, request_count: null, input_tokens: 40, updated_at: NOW,
  }));
  usdCall("U", "kid", "ua", "kid", 4, 1_160);
  const ancestorRank = burn.rankBurn({ from: 1_100, to: 1_200, group: "agent", machine: "U" });
  const unpricedAncestor = actor(ancestorRank.rows, "anc");
  expect(unpricedAncestor).toMatchObject({ self_weight_usd: null, share_pct: null, with_descendants_weight_usd: 4 });
  expect(unpricedAncestor.tokens).toEqual({
    input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null,
  });
  expect(actor(ancestorRank.rows, "kid")).toMatchObject({ self_weight_usd: 4, share_pct: 100 });
});
