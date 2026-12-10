import { getDb, STALE_SESSION_MS } from "@/lib/db";
import { normalizeMachineId } from "@/lib/machine";
import { grokHookScope } from "@/lib/monitor/grok-hook-scope";
import { isDbProvider } from "@/lib/provider-param";
import type { AgentLink, DbProvider, ModelCallRow, SourceRef, ToolStepRow, TurnRow } from "@/types";
import {
  agentOwnershipKey,
  type BurnActor,
  type BurnCall,
  type BurnGraph,
  type BurnNode,
  type BurnQuery,
  type BurnTokens,
  BurnQueryError,
  dedupeBurnCalls,
  openTurnBound,
  rankBurn,
  readBurnGraph,
  readBurnQuery,
  selectBurnCalls,
  sessionOwnershipKey,
} from "./burn";
import { listPrices, makeWeigher, type PricedComponent, type Weigher } from "./prices";
import { recordProjections } from "./store";

export type TreeKind = "machine" | "session" | "agent" | "unknown_agent" | "model" | "call" | "step";

/** Read-time turn summary. An open turn uses the session freshness rule; a stored end is kept. */
export interface TreeTurn {
  status: "running" | "ended";
  ended_at: number | null;
  outcome: string | null;
}

export interface TreeNode {
  id: string;
  parent_id: string | null;
  kind: TreeKind;
  name: string;
  has_children: boolean;
  self_weight_usd: number | null;
  with_descendants_weight_usd: number | null;
  share_pct: number | null;
  call_count: number | null;
  tokens: BurnTokens;
  label: "estimated" | "no price";
  provider: DbProvider | null;
  launch_method: AgentLink["launch_method"] | null;
  link_quality: AgentLink["link_quality"] | null;
  tracker_hook_ms: number | null;
  turn: TreeTurn | null;
  source: SourceRef | null;
}

export interface TreePage {
  nodes: TreeNode[];
  next_offset: number | null;
}

const KINDS: readonly TreeKind[] = ["machine", "session", "agent", "unknown_agent", "model", "call", "step"];
const ARITY: Record<TreeKind, number> = {
  machine: 2, session: 4, agent: 5, unknown_agent: 4, model: 6, call: 4, step: 4,
};
const NULL_TOKENS: BurnTokens = {
  input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null,
};

interface Part {
  model: string;
  weight: number | null;
  tokens: BurnTokens;
  mixed: boolean;
}

interface ScopedCall {
  call: BurnCall;
  parts: Part[];
  requests: number;
}

interface MachineRef { kind: "machine"; machine: string }
interface SessionRef { kind: "session"; machine: string; provider: DbProvider; session: string }
interface AgentRef { kind: "agent"; machine: string; provider: DbProvider; session: string; agent: string }
interface UnknownRef { kind: "unknown_agent"; machine: string; provider: DbProvider; session: string }
interface ModelRef { kind: "model"; machine: string; provider: DbProvider; session: string; agent: string; model: string }
interface CallRef {
  kind: "call";
  machine: string;
  provider: DbProvider;
  session: string;
  agent: string;
  model: string;
  callId: string;
}
interface StepRef { kind: "step"; machine: string; provider: DbProvider; stepId: string; name: string; source: SourceRef | null }
type NodeRef = MachineRef | SessionRef | AgentRef | UnknownRef | ModelRef | CallRef | StepRef;

type RankGroup = "agent" | "session" | "machine";

interface Placement {
  query: BurnQuery;
  calls: BurnCall[];
  byAgent: Map<string, ScopedCall[]>;
  graph: BurnGraph;
  visible: Set<string>;
  sessionProvider: Map<string, DbProvider>;
  weigher: Weigher;
  ranks: Partial<Record<RankGroup, Map<string, BurnActor>>>;
  /** Null until the first ranking of this query. Every grouping reports the same total. */
  pricedWeight: number | null;
}

function reject(message: string): never {
  throw new BurnQueryError("INVALID_INPUT", message);
}

function encode(parts: readonly string[]): string {
  return Buffer.from(JSON.stringify(parts), "utf8").toString("base64url");
}

function isKind(value: string): value is TreeKind {
  return (KINDS as readonly string[]).includes(value);
}

/** Base64url JSON tuple. Call and step tuples are the contract primary keys, so a mixed turn has one detail id. */
export function decodeTreeId(id: string): { kind: TreeKind; parts: string[] } {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) reject("parent is not a tree id");
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
  } catch {
    reject("parent is not a tree id");
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || typeof parsed[0] !== "string" || !isKind(parsed[0])) {
    reject("parent is not a tree id");
  }
  if (parsed.length !== ARITY[parsed[0]] || parsed.some(part => typeof part !== "string")) reject("parent is not a tree id");
  const parts = parsed as string[];
  if (parsed[0] !== "machine" && !isDbProvider(parts[2])) reject("parent is not a tree id");
  return { kind: parsed[0], parts };
}

function readBound(raw: string | null, name: string, fallback: number, min: number, max: number): number {
  if (raw === null || raw === "") return fallback;
  if (!/^[0-9]+$/.test(raw)) reject(`${name} must be an integer from ${min} to ${max}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) reject(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

/** Burn filters plus `parent` (absent = root), `offset` (default 0) and `limit` (default 50, 1–100). */
export function readTreeRequest(url: URL): { query: BurnQuery; parent: string | null; limit: number; offset: number } {
  const query = readBurnQuery(url);
  const parentRaw = url.searchParams.get("parent");
  const parent = parentRaw === null || parentRaw === "" ? null : parentRaw;
  if (parent !== null) decodeTreeId(parent);
  return {
    query,
    parent,
    limit: readBound(url.searchParams.get("limit"), "limit", 50, 1, 100),
    offset: readBound(url.searchParams.get("offset"), "offset", 0, 0, Number.MAX_SAFE_INTEGER),
  };
}

function requestsOf(call: { request_count: number | null }): number {
  return call.request_count ?? 1;
}

function shareOf(self: number | null, pricedWeight: number): number | null {
  if (self === null || pricedWeight === 0) return null;
  return 100 * self / pricedWeight;
}

function tokensOf(part: PricedComponent): BurnTokens {
  return {
    input_tokens: part.tokens.input,
    output_tokens: part.tokens.output,
    cache_read_tokens: part.tokens.cache_read,
    cache_write_tokens: part.tokens.cache_write,
    reasoning_tokens: part.tokens.reasoning,
  };
}

function partsOf(call: BurnCall, weigher: Weigher): Part[] {
  const components = weigher.components(call);
  if (components && components.length > 0) {
    const mixed = components.length > 1;
    return components.map(part => ({ model: part.model, weight: part.weight_usd, tokens: tokensOf(part), mixed }));
  }
  return [{
    model: call.model,
    weight: null,
    tokens: NULL_TOKENS,
    mixed: call.model.startsWith("mixed:") || call.model === "unsplit",
  }];
}

function parseSource(raw: string | null): SourceRef | null {
  if (raw === null || raw === "") return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SourceRef>;
    if (!parsed || typeof parsed.path !== "string" || typeof parsed.offset !== "number" || typeof parsed.line !== "number") {
      return null;
    }
    return { path: parsed.path, offset: parsed.offset, line: parsed.line };
  } catch {
    return null;
  }
}

function compareText(a: readonly string[], b: readonly string[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const left = a[i] ?? "";
    const right = b[i] ?? "";
    if (left < right) return -1;
    if (left > right) return 1;
  }
  return 0;
}

function compareCalls(a: BurnCall, b: BurnCall): number {
  if (a.ended_at !== b.ended_at) return a.ended_at < b.ended_at ? 1 : -1;
  return a.call_id < b.call_id ? -1 : a.call_id > b.call_id ? 1 : 0;
}

function indexActors(rows: readonly BurnActor[]): Map<string, BurnActor> {
  const map = new Map<string, BurnActor>();
  for (const row of rows) map.set(row.key.join("\0"), row);
  return map;
}

/** SQLite binds two columns per pair. 500 pairs stays under the default variable cap. */
const SESSION_PAIR_CHUNK = 500;

function loadSessionProviders(calls: readonly BurnCall[]): Map<string, DbProvider> {
  const map = new Map<string, DbProvider>();
  const pairs: [string, string][] = [];
  const seen = new Set<string>();
  for (const call of calls) {
    const key = sessionOwnershipKey(call.machine_id, call.session_id);
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push([call.machine_id, call.session_id]);
  }
  if (pairs.length === 0) return map;
  const database = getDb();
  for (let start = 0; start < pairs.length; start += SESSION_PAIR_CHUNK) {
    const chunk = pairs.slice(start, start + SESSION_PAIR_CHUNK);
    const placeholders = chunk.map(() => "(?, ?)").join(", ");
    const rows = database.prepare(
      `SELECT machine_id, id, provider FROM sessions WHERE (machine_id, id) IN (VALUES ${placeholders})`,
    ).all(...chunk.flat()) as { machine_id: string; id: string; provider: string | null }[];
    for (const row of rows) {
      if (isDbProvider(row.provider)) map.set(sessionOwnershipKey(row.machine_id, row.id), row.provider);
    }
  }
  return map;
}

function actors(ctx: Placement, group: RankGroup): Map<string, BurnActor> {
  const cached = ctx.ranks[group];
  if (cached) return cached;
  const ranking = rankBurn({ ...ctx.query, group });
  if (ctx.pricedWeight === null) ctx.pricedWeight = ranking.priced_weight_usd;
  const indexed = indexActors(ranking.rows);
  ctx.ranks[group] = indexed;
  return indexed;
}

function pricedWeightOf(ctx: Placement): number {
  if (ctx.pricedWeight === null) actors(ctx, "machine");
  return ctx.pricedWeight ?? 0;
}

function loadPlacement(q: BurnQuery): Placement {
  const calls = selectBurnCalls(q);
  const weigher = makeWeigher(listPrices());
  const byAgent = new Map<string, ScopedCall[]>();
  for (const call of dedupeBurnCalls(calls)) {
    const scoped = { call, parts: partsOf(call, weigher), requests: requestsOf(call) };
    const key = agentOwnershipKey(call.machine_id, call.agent_id);
    const list = byAgent.get(key);
    if (list) list.push(scoped);
    else byAgent.set(key, [scoped]);
  }
  const graph = readBurnGraph();
  const visible = new Set<string>();
  const mark = (machine: string, agentId: string) => {
    const key = agentOwnershipKey(machine, agentId);
    if (visible.has(key)) return;
    visible.add(key);
    const parent = graph.parent(machine, agentId);
    if (parent?.agent_id) mark(machine, parent.agent_id);
  };
  for (const call of calls) mark(call.machine_id, call.agent_id);
  return {
    query: q,
    calls, byAgent, graph, visible,
    sessionProvider: loadSessionProviders(calls),
    weigher,
    ranks: {},
    pricedWeight: null,
  };
}

function providerFor(ctx: Placement, machine: string, session: string, agent: string): DbProvider {
  return ctx.sessionProvider.get(sessionOwnershipKey(machine, session))
    ?? ctx.byAgent.get(agentOwnershipKey(machine, agent))?.[0]?.call.provider
    ?? "anthropic";
}

function hostSession(ctx: Placement, machine: string, agentId: string, fallback: string): string {
  const seen = new Set<string>();
  let current = agentId;
  while (!seen.has(current)) {
    seen.add(current);
    const parent = ctx.graph.parent(machine, current);
    if (!parent) return ctx.graph.node(machine, current)?.session_id ?? fallback;
    if (parent.agent_id === null) return parent.session_id;
    current = parent.agent_id;
  }
  return ctx.graph.node(machine, agentId)?.session_id ?? fallback;
}

function agentRef(ctx: Placement, node: BurnNode): AgentRef {
  return {
    kind: "agent",
    machine: node.machine_id,
    provider: providerFor(ctx, node.machine_id, node.session_id, node.agent_id),
    session: node.session_id,
    agent: node.agent_id,
  };
}

function compareAgents(a: AgentRef, b: AgentRef): number {
  return compareText([a.provider, a.session, a.agent], [b.provider, b.session, b.agent]);
}

function visibleNode(ctx: Placement, machine: string, agentId: string): boolean {
  return ctx.visible.has(agentOwnershipKey(machine, agentId));
}

function rootSessions(ctx: Placement, machine: string): SessionRef[] {
  const found = new Map<string, SessionRef>();
  for (const call of ctx.calls) {
    if (call.machine_id !== machine) continue;
    const session = hostSession(ctx, machine, call.agent_id, call.session_id);
    if (found.has(session)) continue;
    found.set(session, {
      kind: "session",
      machine,
      provider: ctx.sessionProvider.get(sessionOwnershipKey(machine, session)) ?? call.provider,
      session,
    });
  }
  return [...found.values()].sort((a, b) => compareText([a.provider, a.session], [b.provider, b.session]));
}

function rootAgents(ctx: Placement, machine: string, session: string): AgentRef[] {
  const found = new Map<string, AgentRef>();
  for (const node of ctx.graph.nodes(machine)) {
    if (!visibleNode(ctx, machine, node.agent_id) || node.session_id !== session) continue;
    if (ctx.graph.parent(machine, node.agent_id) !== null) continue;
    found.set(node.agent_id, agentRef(ctx, node));
  }
  for (const scoped of ctx.byAgent.values()) {
    for (const { call } of scoped) {
      if (call.machine_id !== machine || call.session_id !== session || ctx.graph.node(machine, call.agent_id)) continue;
      if (found.has(call.agent_id)) continue;
      found.set(call.agent_id, {
        kind: "agent", machine, provider: providerFor(ctx, machine, session, call.agent_id), session, agent: call.agent_id,
      });
    }
  }
  return [...found.values()].sort(compareAgents);
}

function childAgents(ctx: Placement, machine: string, agentId: string): AgentRef[] {
  const found: AgentRef[] = [];
  for (const node of ctx.graph.nodes(machine)) {
    if (!visibleNode(ctx, machine, node.agent_id)) continue;
    if (ctx.graph.parent(machine, node.agent_id)?.agent_id !== agentId) continue;
    found.push(agentRef(ctx, node));
  }
  return found.sort(compareAgents);
}

function unknownChildren(ctx: Placement, machine: string, session: string): AgentRef[] {
  const found: AgentRef[] = [];
  for (const node of ctx.graph.nodes(machine)) {
    if (!visibleNode(ctx, machine, node.agent_id)) continue;
    const parent = ctx.graph.parent(machine, node.agent_id);
    if (!parent || parent.agent_id !== null || parent.session_id !== session) continue;
    found.push(agentRef(ctx, node));
  }
  return found.sort(compareAgents);
}

function modelNames(ctx: Placement, machine: string, agent: string): string[] {
  const names = new Set<string>();
  for (const scoped of ctx.byAgent.get(agentOwnershipKey(machine, agent)) ?? []) {
    for (const part of scoped.parts) names.add(part.model);
  }
  return [...names].sort();
}

function callsForModel(ctx: Placement, machine: string, agent: string, model: string): ScopedCall[] {
  const rows = (ctx.byAgent.get(agentOwnershipKey(machine, agent)) ?? [])
    .filter(scoped => scoped.parts.some(part => part.model === model));
  const deduped = dedupeBurnCalls(rows.map(scoped => scoped.call));
  const byKey = new Map(rows.map(scoped => [`${scoped.call.machine_id}\0${scoped.call.provider}\0${scoped.call.call_id}`, scoped]));
  return deduped
    .map(call => byKey.get(`${call.machine_id}\0${call.provider}\0${call.call_id}`))
    .filter((scoped): scoped is ScopedCall => scoped !== undefined)
    .sort((a, b) => compareCalls(a.call, b.call));
}

function refId(ref: Exclude<NodeRef, StepRef>): string {
  switch (ref.kind) {
    case "machine":
      return encode(["machine", ref.machine]);
    case "session":
      return encode(["session", ref.machine, ref.provider, ref.session]);
    case "agent":
      return encode(["agent", ref.machine, ref.provider, ref.session, ref.agent]);
    case "unknown_agent":
      return encode(["unknown_agent", ref.machine, ref.provider, ref.session]);
    case "model":
      return encode(["model", ref.machine, ref.provider, ref.session, ref.agent, ref.model]);
    case "call":
      return encode(["call", ref.machine, ref.provider, ref.callId]);
  }
}

function childrenOf(ctx: Placement, ref: NodeRef): NodeRef[] {
  switch (ref.kind) {
    case "machine":
      return rootSessions(ctx, ref.machine);
    case "session": {
      const agents = rootAgents(ctx, ref.machine, ref.session);
      const unknown = unknownChildren(ctx, ref.machine, ref.session);
      const bucket: UnknownRef[] = unknown.length === 0 ? [] : [{
        kind: "unknown_agent", machine: ref.machine, provider: ref.provider, session: ref.session,
      }];
      return [...agents, ...bucket];
    }
    case "agent": {
      const models: ModelRef[] = modelNames(ctx, ref.machine, ref.agent).map(model => ({
        kind: "model", machine: ref.machine, provider: ref.provider, session: ref.session, agent: ref.agent, model,
      }));
      return [...childAgents(ctx, ref.machine, ref.agent), ...models];
    }
    case "unknown_agent":
      return unknownChildren(ctx, ref.machine, ref.session);
    case "model":
      return callsForModel(ctx, ref.machine, ref.agent, ref.model).map((scoped): CallRef => ({
        kind: "call",
        machine: scoped.call.machine_id,
        provider: scoped.call.provider,
        session: scoped.call.session_id,
        agent: scoped.call.agent_id,
        model: ref.model,
        callId: scoped.call.call_id,
      }));
    case "call":
    case "step":
      return [];
  }
}

function stepCount(machine: string, provider: string, callId: string): number {
  const row = getDb().prepare(
    "SELECT COUNT(*) AS n FROM tool_steps WHERE machine_id = ? AND provider = ? AND call_id = ?",
  ).get(machine, provider, callId) as { n: number };
  return row.n;
}

function pageSteps(machine: string, provider: DbProvider, callId: string, parentId: string, offset: number, limit: number): TreePage {
  const rows = getDb().prepare(`
    SELECT step_id, tool_name, source_ref, provider
    FROM tool_steps
    WHERE machine_id = ? AND provider = ? AND call_id = ?
    ORDER BY COALESCE(started_at, ended_at, updated_at) ASC, step_id ASC
    LIMIT ? OFFSET ?
  `).all(machine, provider, callId, limit + 1, offset) as {
    step_id: string; tool_name: string; source_ref: string | null; provider: string;
  }[];
  const extra = rows.length > limit;
  const page = extra ? rows.slice(0, limit) : rows;
  return {
    nodes: page.map(row => blank({
      id: encode(["step", machine, isDbProvider(row.provider) ? row.provider : provider, row.step_id]),
      parent_id: parentId,
      kind: "step",
      name: row.tool_name,
      has_children: false,
      provider: isDbProvider(row.provider) ? row.provider : provider,
      source: parseSource(row.source_ref),
      label: "no price",
    })),
    next_offset: extra ? offset + limit : null,
  };
}

interface Metrics {
  self_weight_usd: number | null;
  with_descendants_weight_usd: number | null;
  share_pct: number | null;
  call_count: number | null;
  tokens: BurnTokens;
  label: "estimated" | "no price";
}

function blank(node: Pick<TreeNode, "id" | "parent_id" | "kind" | "name" | "has_children"> & Partial<TreeNode>): TreeNode {
  return {
    self_weight_usd: null,
    with_descendants_weight_usd: null,
    share_pct: null,
    call_count: null,
    tokens: NULL_TOKENS,
    label: "estimated",
    provider: null,
    launch_method: null,
    link_quality: null,
    tracker_hook_ms: null,
    turn: null,
    source: null,
    ...node,
  };
}

function fromActor(actor: BurnActor | undefined, unpricedRequests: number): Metrics {
  if (!actor) {
    return {
      self_weight_usd: null,
      with_descendants_weight_usd: null,
      share_pct: null,
      call_count: unpricedRequests,
      tokens: NULL_TOKENS,
      label: "no price",
    };
  }
  return {
    self_weight_usd: actor.self_weight_usd,
    with_descendants_weight_usd: actor.with_descendants_weight_usd,
    share_pct: actor.share_pct,
    call_count: actor.call_count,
    tokens: actor.tokens,
    label: actor.label,
  };
}

function requestTotal(ctx: Placement, matches: (call: BurnCall) => boolean): number {
  let total = 0;
  for (const call of ctx.calls) if (matches(call)) total += requestsOf(call);
  return total;
}

function addTokens(into: BurnTokens, part: BurnTokens): void {
  into.input_tokens = (into.input_tokens ?? 0) + (part.input_tokens ?? 0);
  into.output_tokens = (into.output_tokens ?? 0) + (part.output_tokens ?? 0);
  into.cache_read_tokens = (into.cache_read_tokens ?? 0) + (part.cache_read_tokens ?? 0);
  into.cache_write_tokens = (into.cache_write_tokens ?? 0) + (part.cache_write_tokens ?? 0);
  into.reasoning_tokens = (into.reasoning_tokens ?? 0) + (part.reasoning_tokens ?? 0);
}

function modelMetricsOf(ctx: Placement, machine: string, agent: string, model: string): Metrics {
  const tokens: BurnTokens = {
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0,
  };
  let weight = 0;
  let priced = false;
  let mixed = false;
  let requests = 0;
  for (const scoped of callsForModel(ctx, machine, agent, model)) {
    const part = scoped.parts.find(item => item.model === model);
    if (!part) continue;
    if (part.mixed) mixed = true;
    else requests += scoped.requests;
    if (part.weight === null) continue;
    priced = true;
    weight += part.weight;
    addTokens(tokens, part.tokens);
  }
  const self = priced ? weight : null;
  return {
    self_weight_usd: self,
    with_descendants_weight_usd: self,
    share_pct: shareOf(self, pricedWeightOf(ctx)),
    call_count: mixed ? null : requests,
    tokens: priced ? tokens : NULL_TOKENS,
    label: self === null ? "no price" : "estimated",
  };
}

function callMetrics(ctx: Placement, scoped: ScopedCall, model: string): Metrics {
  const part = scoped.parts.find(item => item.model === model) ?? scoped.parts[0];
  const self = part?.weight ?? null;
  return {
    self_weight_usd: self,
    with_descendants_weight_usd: self,
    share_pct: shareOf(self, pricedWeightOf(ctx)),
    call_count: part?.mixed ? null : scoped.requests,
    tokens: self === null ? NULL_TOKENS : part?.tokens ?? NULL_TOKENS,
    label: self === null ? "no price" : "estimated",
  };
}

interface TurnJoin {
  ended_at: number | null;
  outcome: string;
  tracker_hook_ms: number | null;
  session_status: string | null;
  session_ended_at: number | null;
  session_updated_at: number | null;
}

function summarizeTurn(row: TurnJoin | undefined, now = Date.now()): { tracker_hook_ms: number | null; turn: TreeTurn | null } {
  if (!row) return { tracker_hook_ms: null, turn: null };
  if (row.ended_at !== null || row.outcome !== "running") {
    return {
      tracker_hook_ms: row.tracker_hook_ms,
      turn: { status: "ended", ended_at: row.ended_at, outcome: row.outcome === "running" ? null : row.outcome },
    };
  }
  const session = row.session_status === null || row.session_updated_at === null ? null : {
    status: row.session_status,
    ended_at: row.session_ended_at,
    updated_at: row.session_updated_at,
  };
  return { tracker_hook_ms: row.tracker_hook_ms, turn: openTurnBound(session, now) };
}

function joinedTurn(call: BurnCall): { tracker_hook_ms: number | null; turn: TreeTurn | null } {
  if (call.turn_id === null) return { tracker_hook_ms: null, turn: null };
  const row = getDb().prepare(`
    SELECT t.ended_at AS ended_at, t.outcome AS outcome, t.tracker_hook_ms AS tracker_hook_ms,
      s.status AS session_status, s.ended_at AS session_ended_at, s.updated_at AS session_updated_at
    FROM turns t
    LEFT JOIN sessions s ON s.machine_id = t.machine_id AND s.id = t.session_id
    WHERE t.machine_id = ? AND t.provider = ? AND t.turn_id = ?
  `).get(call.machine_id, call.provider, call.turn_id) as TurnJoin | undefined;
  return summarizeTurn(row);
}

function hasChildren(ctx: Placement, ref: NodeRef): boolean {
  if (ref.kind === "step") return false;
  if (ref.kind === "call") return stepCount(ref.machine, ref.provider, ref.callId) > 0;
  return childrenOf(ctx, ref).length > 0;
}

function materialize(ctx: Placement, ref: NodeRef, parentId: string | null): TreeNode {
  if (ref.kind === "step") {
    return blank({
      id: encode(["step", ref.machine, ref.provider, ref.stepId]),
      parent_id: parentId,
      kind: "step",
      name: ref.name,
      has_children: false,
      provider: ref.provider,
      source: ref.source,
      label: "no price",
    });
  }
  const id = refId(ref);
  const kids = hasChildren(ctx, ref);
  if (ref.kind === "machine") {
    return blank({
      id, parent_id: parentId, kind: "machine", name: ref.machine, has_children: kids,
      ...fromActor(actors(ctx, "machine").get(ref.machine), requestTotal(ctx, call => call.machine_id === ref.machine)),
    });
  }
  if (ref.kind === "session") {
    return blank({
      id, parent_id: parentId, kind: "session", name: ref.session, has_children: kids, provider: ref.provider,
      ...fromActor(
        actors(ctx, "session").get(`${ref.machine}\0${ref.session}`),
        requestTotal(ctx, call => call.machine_id === ref.machine && call.session_id === ref.session),
      ),
    });
  }
  if (ref.kind === "unknown_agent") {
    const children = unknownChildren(ctx, ref.machine, ref.session);
    let weight = 0;
    let priced = false;
    for (const child of children) {
      const actor = actors(ctx, "agent").get(`${child.machine}\0${child.agent}`);
      if (!actor) continue;
      priced = true;
      weight += actor.with_descendants_weight_usd;
    }
    return blank({
      id, parent_id: parentId, kind: "unknown_agent", name: "agent unknown", has_children: children.length > 0,
      provider: ref.provider,
      self_weight_usd: null,
      with_descendants_weight_usd: priced ? weight : null,
      label: priced ? "estimated" : "no price",
    });
  }
  if (ref.kind === "agent") {
    const node = ctx.graph.node(ref.machine, ref.agent);
    const parent = ctx.graph.parent(ref.machine, ref.agent);
    return blank({
      id, parent_id: parentId, kind: "agent", name: ref.agent, has_children: kids, provider: ref.provider,
      launch_method: node?.launch_method ?? null,
      link_quality: parent?.link_quality ?? null,
      ...fromActor(
        actors(ctx, "agent").get(`${ref.machine}\0${ref.agent}`),
        requestTotal(ctx, call => call.machine_id === ref.machine && call.agent_id === ref.agent),
      ),
    });
  }
  if (ref.kind === "model") {
    return blank({
      id, parent_id: parentId, kind: "model", name: ref.model, has_children: kids, provider: ref.provider,
      ...modelMetricsOf(ctx, ref.machine, ref.agent, ref.model),
    });
  }
  const scoped = (ctx.byAgent.get(agentOwnershipKey(ref.machine, ref.agent)) ?? [])
    .find(item => item.call.provider === ref.provider && item.call.call_id === ref.callId);
  const joined = scoped ? joinedTurn(scoped.call) : { tracker_hook_ms: null, turn: null };
  return blank({
    id, parent_id: parentId, kind: "call", name: ref.callId, has_children: kids, provider: ref.provider,
    source: parseSource(scoped?.call.source_ref ?? null),
    tracker_hook_ms: joined.tracker_hook_ms,
    turn: joined.turn,
    ...(scoped ? callMetrics(ctx, scoped, ref.model) : { label: "no price" as const }),
  });
}

function outOfScope(q: BurnQuery, kind: TreeKind, parts: string[]): boolean {
  const machine = parts[1];
  if (machine === undefined) return true;
  if (q.machine !== undefined && q.machine !== machine) return true;
  if ((kind === "call" || kind === "step") && q.provider !== undefined && parts[2] !== q.provider) return true;
  return false;
}

function refFromParent(ctx: Placement, kind: TreeKind, parts: string[]): NodeRef | null {
  if (kind === "machine") return { kind, machine: parts[1]! };
  if (kind === "session" || kind === "unknown_agent") {
    const provider = parts[2];
    if (!isDbProvider(provider)) return null;
    return { kind, machine: parts[1]!, provider, session: parts[3]! };
  }
  if (kind === "agent" || kind === "model") {
    const provider = parts[2];
    if (!isDbProvider(provider)) return null;
    return kind === "agent"
      ? { kind, machine: parts[1]!, provider, session: parts[3]!, agent: parts[4]! }
      : { kind, machine: parts[1]!, provider, session: parts[3]!, agent: parts[4]!, model: parts[5]! };
  }
  if (kind === "call") {
    const provider = parts[2];
    if (!isDbProvider(provider)) return null;
    const call = ctx.calls.find(row => row.machine_id === parts[1] && row.provider === provider && row.call_id === parts[3]);
    if (!call) return null;
    return {
      kind, machine: call.machine_id, provider: call.provider, session: call.session_id, agent: call.agent_id,
      model: call.model, callId: call.call_id,
    };
  }
  const provider = parts[2];
  if (!isDbProvider(provider)) return null;
  return { kind: "step", machine: parts[1]!, provider, stepId: parts[3]!, name: "", source: null };
}

function pageRefs(ctx: Placement, refs: readonly NodeRef[], parentId: string | null, offset: number, limit: number): TreePage {
  const slice = refs.slice(offset, offset + limit + 1);
  const extra = slice.length > limit;
  return {
    nodes: slice.slice(0, limit).map(ref => materialize(ctx, ref, parentId)),
    next_offset: extra ? offset + limit : null,
  };
}

/**
 * Rows this page renders. A model page has no actor rows; its call shares use
 * `priced_weight_usd`, and the flat machine grouping is enough to obtain it.
 */
function rankFor(kind: TreeKind): RankGroup | null {
  if (kind === "machine") return "session";
  if (kind === "session" || kind === "agent" || kind === "unknown_agent") return "agent";
  if (kind === "model") return "machine";
  return null;
}

function rankPage(ctx: Placement, group: RankGroup | null): void {
  if (group && ctx.calls.length > 0) actors(ctx, group);
}

/** One level of the drill-down. `parent` null is the machine root. Ids are re-checked against the query scope. */
export function readBurnTree(q: BurnQuery, parent: string | null, limit: number, offset: number): TreePage {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) reject("limit must be an integer from 1 to 100");
  if (!Number.isSafeInteger(offset) || offset < 0) reject("offset must be an integer from 0 to 9007199254740991");
  const ctx = loadPlacement(q);
  if (parent === null) {
    rankPage(ctx, "machine");
    const machines = [...new Set(ctx.calls.map(call => call.machine_id))].sort()
      .map((machine): MachineRef => ({ kind: "machine", machine }));
    return pageRefs(ctx, machines, null, offset, limit);
  }
  const decoded = decodeTreeId(parent);
  if (outOfScope(q, decoded.kind, decoded.parts)) return { nodes: [], next_offset: null };
  if (decoded.kind === "step") return { nodes: [], next_offset: null };
  if (decoded.kind === "call") {
    const provider = decoded.parts[2];
    const call = isDbProvider(provider)
      ? ctx.calls.find(row => row.machine_id === decoded.parts[1] && row.provider === provider && row.call_id === decoded.parts[3])
      : undefined;
    if (!call || !isDbProvider(provider)) return { nodes: [], next_offset: null };
    return pageSteps(call.machine_id, call.provider, call.call_id, parent, offset, limit);
  }
  const ref = refFromParent(ctx, decoded.kind, decoded.parts);
  if (!ref) return { nodes: [], next_offset: null };
  rankPage(ctx, rankFor(decoded.kind));
  return pageRefs(ctx, childrenOf(ctx, ref), parent, offset, limit);
}

export interface LiveSessionRef {
  machine_id: string;
  session_id: string;
}

export interface LiveCall {
  machine_id: string;
  provider: DbProvider;
  call_id: string;
  session_id: string;
  agent_id: string;
  turn_id: string | null;
  model: string;
  skill: string | null;
  started_at: number | null;
  ended_at: number;
  latency_ms: number | null;
  usage_quality: string;
  source: SourceRef | null;
  tracker_hook_ms: number | null;
  turn: TreeTurn | null;
}

export interface LiveStep {
  machine_id: string;
  provider: DbProvider;
  step_id: string;
  session_id: string;
  agent_id: string;
  call_id: string | null;
  turn_id: string | null;
  tool_name: string;
  skill: string | null;
  started_at: number | null;
  ended_at: number | null;
  duration_ms: number | null;
  outcome: string;
  source: SourceRef | null;
}

export interface LiveAgent {
  machine_id: string;
  session_id: string;
  agent_id: string;
  parent_machine_id: string | null;
  parent_session_id: string | null;
  parent_agent_id: string | null;
  kind: "work" | "approval_review";
  launch_method: AgentLink["launch_method"] | null;
  link_quality: AgentLink["link_quality"] | null;
  status: string;
  active_skill: string | null;
  children: LiveAgent[];
  calls: LiveCall[];
  steps: LiveStep[];
}

export interface LiveSnapshot {
  roots: LiveAgent[];
  removed_sessions: LiveSessionRef[];
}

interface LiveIdentity {
  machine_id: string;
  agent_id: string;
  session_id: string;
  status: string;
  kind: string | null;
  launch_method: string | null;
}

interface CallSql {
  machine_id: string;
  provider: string;
  call_id: string;
  session_id: string;
  agent_id: string;
  turn_id: string | null;
  model: string;
  skill: string | null;
  started_at: number | null;
  ended_at: number;
  latency_ms: number | null;
  usage_quality: string;
  source_ref: string | null;
  updated_at: number;
  turn_ended_at: number | null;
  turn_outcome: string | null;
  tracker_hook_ms: number | null;
  session_status: string | null;
  session_ended_at: number | null;
  session_updated_at: number | null;
}

interface StepSql {
  machine_id: string;
  provider: string;
  step_id: string;
  session_id: string;
  agent_id: string;
  call_id: string | null;
  turn_id: string | null;
  tool_name: string;
  skill: string | null;
  started_at: number | null;
  ended_at: number | null;
  duration_ms: number | null;
  outcome: string;
  source_ref: string | null;
  updated_at: number;
}

function compareIdDesc(left: string, right: string): number {
  return left < right ? 1 : left > right ? -1 : 0;
}

function liveCalls(machineId: string, agentId: string, limit: number, now: number): LiveCall[] {
  const rows = getDb().prepare(`
    SELECT c.machine_id, c.provider, c.call_id, c.session_id, c.agent_id, c.turn_id, c.model, c.skill,
      c.started_at, c.ended_at, c.latency_ms, c.usage_quality, c.source_ref, c.updated_at,
      t.ended_at AS turn_ended_at, t.outcome AS turn_outcome, t.tracker_hook_ms AS tracker_hook_ms,
      s.status AS session_status, s.ended_at AS session_ended_at, s.updated_at AS session_updated_at
    FROM model_calls c
    LEFT JOIN turns t ON t.machine_id = c.machine_id AND t.provider = c.provider AND t.turn_id = c.turn_id
    LEFT JOIN sessions s ON s.machine_id = t.machine_id AND s.id = t.session_id
    WHERE c.machine_id = ? AND c.agent_id = ?
    ORDER BY c.ended_at DESC, c.call_id DESC
    LIMIT ?
  `).all(machineId, agentId, limit) as CallSql[];
  return dedupeBurnCalls(rows).sort((a, b) => b.ended_at - a.ended_at || compareIdDesc(a.call_id, b.call_id))
    .map((row): LiveCall => {
      const provider = isDbProvider(row.provider) ? row.provider : "anthropic";
      const joined = row.turn_outcome === null ? { tracker_hook_ms: null, turn: null } : summarizeTurn({
        ended_at: row.turn_ended_at,
        outcome: row.turn_outcome,
        tracker_hook_ms: row.tracker_hook_ms,
        session_status: row.session_status,
        session_ended_at: row.session_ended_at,
        session_updated_at: row.session_updated_at,
      }, now);
      return {
        machine_id: row.machine_id,
        provider,
        call_id: row.call_id,
        session_id: row.session_id,
        agent_id: row.agent_id,
        turn_id: row.turn_id,
        model: row.model,
        skill: row.skill,
        started_at: row.started_at,
        ended_at: row.ended_at,
        latency_ms: row.latency_ms,
        usage_quality: row.usage_quality,
        source: parseSource(row.source_ref),
        tracker_hook_ms: joined.tracker_hook_ms,
        turn: joined.turn,
      };
    });
}

function liveSteps(machineId: string, agentId: string, limit: number): LiveStep[] {
  const rows = getDb().prepare(`
    SELECT machine_id, provider, step_id, session_id, agent_id, call_id, turn_id, tool_name, skill,
      started_at, ended_at, duration_ms, outcome, source_ref, updated_at
    FROM tool_steps
    WHERE machine_id = ? AND agent_id = ?
    ORDER BY COALESCE(started_at, ended_at, updated_at) DESC, step_id DESC
    LIMIT ?
  `).all(machineId, agentId, limit) as StepSql[];
  return rows.sort((a, b) => {
    const left = a.started_at ?? a.ended_at ?? a.updated_at;
    const right = b.started_at ?? b.ended_at ?? b.updated_at;
    return right - left || compareIdDesc(a.step_id, b.step_id);
  }).map((row): LiveStep => ({
    machine_id: row.machine_id,
    provider: isDbProvider(row.provider) ? row.provider : "anthropic",
    step_id: row.step_id,
    session_id: row.session_id,
    agent_id: row.agent_id,
    call_id: row.call_id,
    turn_id: row.turn_id,
    tool_name: row.tool_name,
    skill: row.skill,
    started_at: row.started_at,
    ended_at: row.ended_at,
    duration_ms: row.duration_ms,
    outcome: row.outcome,
    source: parseSource(row.source_ref),
  }));
}

function runningSkill(machineId: string, agentId: string, now: number): string | null {
  const row = getDb().prepare(`
    SELECT st.skill AS skill, t.ended_at AS ended_at, t.outcome AS outcome, t.tracker_hook_ms AS tracker_hook_ms,
      s.status AS session_status, s.ended_at AS session_ended_at, s.updated_at AS session_updated_at
    FROM tool_steps st
    LEFT JOIN turns t ON t.machine_id = st.machine_id AND t.provider = st.provider AND t.turn_id = st.turn_id
    LEFT JOIN sessions s ON s.machine_id = t.machine_id AND s.id = t.session_id
    WHERE st.machine_id = ? AND st.agent_id = ? AND st.tool_name = 'Skill'
      AND st.outcome = 'running' AND st.ended_at IS NULL
    ORDER BY COALESCE(st.started_at, st.ended_at, st.updated_at) DESC, st.step_id DESC
    LIMIT 1
  `).get(machineId, agentId) as (TurnJoin & { skill: string | null }) | undefined;
  if (!row?.skill) return null;
  const summary = summarizeTurn(row, now);
  return summary.turn?.status === "running" ? row.skill : null;
}

function activeSkill(machineId: string, agentId: string, now: number): string | null {
  const explicit = runningSkill(machineId, agentId, now);
  if (explicit) return explicit;
  // Newest call on an ongoing turn, independent of the display limit. A null skill stays null.
  const row = getDb().prepare(`
    SELECT c.skill AS skill, t.ended_at AS ended_at, t.outcome AS outcome, t.tracker_hook_ms AS tracker_hook_ms,
      s.status AS session_status, s.ended_at AS session_ended_at, s.updated_at AS session_updated_at
    FROM model_calls c
    JOIN turns t ON t.machine_id = c.machine_id AND t.provider = c.provider AND t.turn_id = c.turn_id
    JOIN sessions s ON s.machine_id = t.machine_id AND s.id = t.session_id
    WHERE c.machine_id = ? AND c.agent_id = ?
      AND t.outcome = 'running' AND t.ended_at IS NULL
      AND s.status = 'active' AND s.updated_at >= ?
    ORDER BY c.ended_at DESC, c.call_id DESC
    LIMIT 1
  `).get(machineId, agentId, now - STALE_SESSION_MS) as (TurnJoin & { skill: string | null }) | undefined;
  if (!row) return null;
  const summary = summarizeTurn(row, now);
  return summary.turn?.status === "running" ? row.skill : null;
}

function compareLiveAgents(left: LiveAgent, right: LiveAgent): number {
  return compareText(
    [left.machine_id, left.session_id, left.agent_id],
    [right.machine_id, right.session_id, right.agent_id],
  );
}

function containsSession(agent: LiveAgent, machineId: string, sessionId: string): boolean {
  if (agent.machine_id === machineId && agent.session_id === sessionId) return true;
  return agent.children.some(child => containsSession(child, machineId, sessionId));
}

/**
 * Working and idle agents of fresh active sessions, plus structural ancestors of those
 * agents, for every provider. A scoped session that is no longer in that forest is an
 * empty tombstone the client can drop.
 */
export function readLiveTree(n: number, machine?: string, session?: string): LiveSnapshot {
  if (!Number.isSafeInteger(n) || n < 1 || n > 100) reject("limit must be an integer from 1 to 100");
  if (session !== undefined && !machine) reject("session requires a concrete machine");
  const now = Date.now();
  const database = getDb();
  const grok = grokHookScope(undefined, machine);
  const values: unknown[] = [now - STALE_SESSION_MS];
  const machineSql = machine ? " AND a.machine_id = ?" : "";
  if (machine) values.push(machine);
  const current = database.prepare(`
    SELECT a.machine_id, a.id, a.session_id, a.status, a.kind, a.launch_method
    FROM agents a
    JOIN sessions s ON s.machine_id = a.machine_id AND s.id = a.session_id
    WHERE a.status IN ('working', 'idle') AND s.status = 'active' AND s.updated_at >= ?${machineSql}${grok.sql}
  `).all(...values, ...grok.args) as {
    machine_id: string; id: string; session_id: string; status: string; kind: string | null; launch_method: string | null;
  }[];

  const graph = readBurnGraph();
  const identities = new Map<string, LiveIdentity>();
  const readOne = database.prepare(`
    SELECT machine_id, id, session_id, status, kind, launch_method FROM agents WHERE machine_id = ? AND id = ?
  `);
  const include = (machineId: string, agentId: string) => {
    const key = agentOwnershipKey(machineId, agentId);
    if (identities.has(key)) return;
    const known = current.find(row => row.machine_id === machineId && row.id === agentId);
    const stored = known ?? readOne.get(machineId, agentId) as {
      machine_id: string; id: string; session_id: string; status: string; kind: string | null; launch_method: string | null;
    } | undefined;
    if (!stored) return;
    identities.set(key, {
      machine_id: stored.machine_id,
      agent_id: stored.id,
      session_id: stored.session_id,
      status: stored.status,
      kind: stored.kind,
      launch_method: stored.launch_method,
    });
    const parent = graph.parent(machineId, agentId);
    if (parent?.agent_id) include(machineId, parent.agent_id);
  };
  for (const row of current) include(row.machine_id, row.id);

  const built = new Map<string, LiveAgent>();
  for (const identity of identities.values()) {
    const parent = graph.parent(identity.machine_id, identity.agent_id);
    const node = graph.node(identity.machine_id, identity.agent_id);
    const calls = liveCalls(identity.machine_id, identity.agent_id, n, now);
    built.set(agentOwnershipKey(identity.machine_id, identity.agent_id), {
      machine_id: identity.machine_id,
      session_id: identity.session_id,
      agent_id: identity.agent_id,
      parent_machine_id: parent ? identity.machine_id : null,
      parent_session_id: parent?.session_id ?? null,
      parent_agent_id: parent?.agent_id ?? null,
      kind: node?.kind === "approval_review" || identity.kind === "approval_review" ? "approval_review" : "work",
      launch_method: node?.launch_method ?? (identity.launch_method as AgentLink["launch_method"] | null),
      link_quality: parent?.link_quality ?? null,
      status: identity.status,
      active_skill: activeSkill(identity.machine_id, identity.agent_id, now),
      children: [],
      calls,
      steps: liveSteps(identity.machine_id, identity.agent_id, n),
    });
  }

  const roots: LiveAgent[] = [];
  for (const agent of built.values()) {
    const parent = agent.parent_agent_id
      ? built.get(agentOwnershipKey(agent.machine_id, agent.parent_agent_id))
      : undefined;
    if (parent) parent.children.push(agent);
    else roots.push(agent);
  }
  const sortTree = (agent: LiveAgent) => {
    agent.children.sort(compareLiveAgents);
    for (const child of agent.children) sortTree(child);
  };
  roots.sort(compareLiveAgents);
  for (const root of roots) sortTree(root);

  if (session === undefined || machine === undefined) return { roots, removed_sessions: [] };
  const kept = roots.filter(root => containsSession(root, machine, session));
  return {
    roots: kept,
    removed_sessions: kept.length === 0 ? [{ machine_id: machine, session_id: session }] : [],
  };
}

export interface CallDetail {
  machine_id: string;
  call: ModelCallRow;
  steps: ToolStepRow[];
  turn: TurnRow | null;
  tracker_hook_ms: number | null;
}

/**
 * One stored call by its composite key, with its steps in chronological order and its turn.
 * Previews are the persisted masked values, for local and synced calls alike. Null when no
 * such call exists.
 */
export function getCallDetail(machine: string, provider: DbProvider, callId: string): CallDetail | null {
  if (normalizeMachineId(machine) !== machine) throw new BurnQueryError("INVALID_MACHINE", "machine is not a valid machine id");
  if (!isDbProvider(provider)) reject("provider must be anthropic, openai, xai or google");
  if (typeof callId !== "string" || callId === "") reject("callId must be a nonempty string");
  const database = getDb();
  const call = database.prepare(`SELECT ${recordProjections.model_calls} FROM model_calls
    WHERE machine_id = ? AND provider = ? AND call_id = ?`).get(machine, provider, callId) as ModelCallRow | undefined;
  if (!call) return null;
  const steps = database.prepare(`SELECT ${recordProjections.tool_steps} FROM tool_steps
    WHERE machine_id = ? AND provider = ? AND call_id = ?
    ORDER BY COALESCE(started_at, ended_at, updated_at) ASC, step_id ASC`).all(machine, provider, callId) as ToolStepRow[];
  const turn = call.turn_id === null ? null : database.prepare(`SELECT ${recordProjections.turns} FROM turns
    WHERE machine_id = ? AND provider = ? AND turn_id = ?`).get(machine, provider, call.turn_id) as TurnRow | undefined ?? null;
  return { machine_id: machine, call, steps, turn, tracker_hook_ms: turn?.tracker_hook_ms ?? null };
}
