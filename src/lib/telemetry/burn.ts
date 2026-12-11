import { getDb, STALE_SESSION_MS } from "@/lib/db";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import { readMachine } from "@/lib/machine-param";
import { isDbProvider } from "@/lib/provider-param";
import { readAntigravityAnalytics, type AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import { remoteAntigravity } from "@/lib/sync/snapshots";
import type { AgentLink, DbProvider, ModelCallRow } from "@/types";
import { listPrices, makeWeigher, type PricedComponent } from "./prices";

const SEP = "\0";

export interface BurnParent {
  session_id: string;
  agent_id: string | null;
  link_quality: AgentLink["link_quality"] | null;
}

export interface BurnAgentRow {
  machine_id: string;
  id: string;
  session_id: string;
  provider: DbProvider | null;
  parent_agent_id: string | null;
  launch_method: AgentLink["launch_method"] | null;
  link_quality: AgentLink["link_quality"] | null;
  link_parent_session_id: string | null;
  link_parent_agent_id: string | null;
  kind: "work" | "approval_review" | null;
}

export interface BurnNode {
  machine_id: string;
  agent_id: string;
  session_id: string;
  provider: DbProvider | null;
  kind: "work" | "approval_review";
  launch_method: AgentLink["launch_method"] | null;
}

export interface BurnGraph {
  parent(machine: string, agentId: string): BurnParent | null;
  descendants(machine: string, agentId: string): ReadonlySet<string>;
  node(machine: string, agentId: string): BurnNode | null;
  nodes(machine?: string): readonly BurnNode[];
}

export function agentOwnershipKey(machineId: string, agentId: string): string {
  return `${machineId}${SEP}${agentId}`;
}

export function sessionOwnershipKey(machineId: string, sessionId: string): string {
  return `${machineId}${SEP}${sessionId}`;
}

function linkColumnsSet(row: BurnAgentRow): boolean {
  return row.link_parent_session_id != null || row.link_parent_agent_id != null;
}

// Corrected F17. A link-column edge reports the row's stored quality for every
// launch method (the linker's or the provider's own judgement). A same-session
// parent_agent_id edge reports that quality only when launch_method is
// agent_tool and the link columns are set. Workflow children and old
// `:sub:<ms>` rows have no link columns, so they report null. Do not invent
// "exact", and do not write the quality back.
function qualityFromParentAgentId(row: BurnAgentRow): AgentLink["link_quality"] | null {
  if (row.launch_method === "agent_tool" && linkColumnsSet(row)) return row.link_quality;
  return null;
}

function resolveParent(
  row: BurnAgentRow,
  byKey: ReadonlyMap<string, BurnAgentRow>,
  sessionKeys: ReadonlySet<string>,
): BurnParent | null {
  const sameSession = row.parent_agent_id
    ? byKey.get(agentOwnershipKey(row.machine_id, row.parent_agent_id))
    : undefined;
  if (sameSession && sameSession.session_id === row.session_id) {
    return { session_id: row.session_id, agent_id: sameSession.id, link_quality: qualityFromParentAgentId(row) };
  }

  if (row.link_parent_agent_id) {
    const linked = byKey.get(agentOwnershipKey(row.machine_id, row.link_parent_agent_id));
    if (linked && row.link_parent_session_id === linked.session_id) {
      return { session_id: linked.session_id, agent_id: linked.id, link_quality: row.link_quality };
    }
    // A named parent that has not synced yet stays standalone. Do not demote it
    // to an "agent unknown" session branch. The stored link_quality is left as-is.
    return null;
  }

  if (row.link_parent_session_id && sessionKeys.has(sessionOwnershipKey(row.machine_id, row.link_parent_session_id))) {
    return { session_id: row.link_parent_session_id, agent_id: null, link_quality: row.link_quality };
  }
  return null;
}

// Each agent has at most one parent, so a component contains at most one cycle.
// Drop the parent edge of that cycle's lexicographically smallest member.
// Nothing is written back: Plan 6 does not persist cycle repairs.
function droppedCycleEdges(parentKeyByChild: ReadonlyMap<string, string>, idByKey: ReadonlyMap<string, string>): Set<string> {
  const dropped = new Set<string>();
  const seen = new Set<string>();
  for (const start of [...parentKeyByChild.keys()].sort()) {
    if (seen.has(start)) continue;
    const path: string[] = [];
    const index = new Map<string, number>();
    let cursor: string | undefined = start;
    while (cursor !== undefined && !seen.has(cursor) && !index.has(cursor)) {
      index.set(cursor, path.length);
      path.push(cursor);
      cursor = parentKeyByChild.get(cursor);
    }
    const cycleAt = cursor === undefined ? undefined : index.get(cursor);
    if (cycleAt !== undefined) {
      const cycle = path.slice(cycleAt);
      let smallestKey = cycle[0];
      let smallestId = smallestKey === undefined ? undefined : idByKey.get(smallestKey);
      for (const key of cycle) {
        const id = idByKey.get(key);
        if (smallestKey === undefined || smallestId === undefined || (id !== undefined && id < smallestId)) {
          smallestKey = key;
          smallestId = id;
        }
      }
      if (smallestKey !== undefined) dropped.add(smallestKey);
    }
    for (const key of path) seen.add(key);
  }
  return dropped;
}

export function resolveOwnership(
  rows: readonly BurnAgentRow[],
  sessionKeys: ReadonlySet<string>,
): Map<string, BurnParent | null> {
  const byKey = new Map<string, BurnAgentRow>();
  for (const row of rows) byKey.set(agentOwnershipKey(row.machine_id, row.id), row);

  const resolved = new Map<string, BurnParent | null>();
  const parentKeyByChild = new Map<string, string>();
  const idByKey = new Map<string, string>();
  for (const row of byKey.values()) {
    const key = agentOwnershipKey(row.machine_id, row.id);
    idByKey.set(key, row.id);
    const parent = resolveParent(row, byKey, sessionKeys);
    resolved.set(key, parent);
    if (parent?.agent_id) parentKeyByChild.set(key, agentOwnershipKey(row.machine_id, parent.agent_id));
  }
  for (const key of droppedCycleEdges(parentKeyByChild, idByKey)) resolved.set(key, null);
  return resolved;
}

const LAUNCH_METHODS = new Set<AgentLink["launch_method"]>([
  "agent_tool", "native_subagent", "exec_child", "herdr_child", "unknown",
]);

function asLaunchMethod(value: string | null): AgentLink["launch_method"] | null {
  return value !== null && LAUNCH_METHODS.has(value as AgentLink["launch_method"])
    ? value as AgentLink["launch_method"]
    : null;
}

function asQuality(value: string | null): AgentLink["link_quality"] | null {
  return value === "exact" || value === "strong" || value === "guess" ? value : null;
}

function asKind(value: string | null): BurnAgentRow["kind"] {
  return value === "approval_review" || value === "work" ? value : null;
}

interface AgentSqlRow {
  machine_id: string;
  id: string;
  session_id: string;
  parent_agent_id: string | null;
  launch_method: string | null;
  link_quality: string | null;
  link_parent_session_id: string | null;
  link_parent_agent_id: string | null;
  kind: string | null;
  provider: string | null;
}

function loadAgents(): { rows: BurnAgentRow[]; sessionKeys: Set<string> } {
  const db = getDb();
  const readSessions = db.prepare("SELECT machine_id, id FROM sessions");
  const readAgents = db.prepare(`
    SELECT a.machine_id, a.id, a.session_id, a.parent_agent_id, a.launch_method, a.link_quality,
      a.link_parent_session_id, a.link_parent_agent_id, a.kind, s.provider AS provider
    FROM agents a
    LEFT JOIN sessions s ON s.machine_id = a.machine_id AND s.id = a.session_id
  `);
  // One snapshot: a session-only link and its session row are read together.
  return db.transaction(() => {
    const sessionKeys = new Set<string>();
    const sessions = readSessions.all() as { machine_id: string; id: string }[];
    for (const session of sessions) sessionKeys.add(sessionOwnershipKey(session.machine_id, session.id));
    const rows = (readAgents.all() as AgentSqlRow[]).map((row): BurnAgentRow => ({
      machine_id: row.machine_id,
      id: row.id,
      session_id: row.session_id,
      provider: isDbProvider(row.provider) ? row.provider : null,
      parent_agent_id: row.parent_agent_id,
      launch_method: asLaunchMethod(row.launch_method),
      link_quality: asQuality(row.link_quality),
      link_parent_session_id: row.link_parent_session_id,
      link_parent_agent_id: row.link_parent_agent_id,
      kind: asKind(row.kind),
    }));
    return { rows, sessionKeys };
  })();
}

function toNode(row: BurnAgentRow): BurnNode {
  return {
    machine_id: row.machine_id,
    agent_id: row.id,
    session_id: row.session_id,
    provider: row.provider,
    kind: row.kind === "approval_review" ? "approval_review" : "work",
    launch_method: row.launch_method,
  };
}

function descendantSet(
  machine: string,
  agentId: string,
  children: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const result = new Set<string>();
  const pending = [...(children.get(agentOwnershipKey(machine, agentId)) ?? [])];
  for (let i = 0; i < pending.length; i++) {
    const id = pending[i];
    if (id === undefined || id === agentId || result.has(id)) continue;
    result.add(id);
    const next = children.get(agentOwnershipKey(machine, id));
    if (next) pending.push(...next);
  }
  return result;
}

export function readBurnGraph(): BurnGraph {
  const { rows, sessionKeys } = loadAgents();
  const resolved = resolveOwnership(rows, sessionKeys);
  const nodesByKey = new Map<string, BurnNode>();
  const children = new Map<string, string[]>();
  for (const row of rows) {
    const key = agentOwnershipKey(row.machine_id, row.id);
    nodesByKey.set(key, toNode(row));
    const parent = resolved.get(key);
    if (!parent?.agent_id) continue;
    const parentKey = agentOwnershipKey(row.machine_id, parent.agent_id);
    const list = children.get(parentKey);
    if (list) list.push(row.id);
    else children.set(parentKey, [row.id]);
  }
  const descendantCache = new Map<string, ReadonlySet<string>>();

  return {
    parent(machine, agentId) {
      return resolved.get(agentOwnershipKey(machine, agentId)) ?? null;
    },
    descendants(machine, agentId) {
      const key = agentOwnershipKey(machine, agentId);
      const cached = descendantCache.get(key);
      if (cached) return cached;
      const found = descendantSet(machine, agentId, children);
      descendantCache.set(key, found);
      return found;
    },
    node(machine, agentId) {
      return nodesByKey.get(agentOwnershipKey(machine, agentId)) ?? null;
    },
    nodes(machine) {
      const list = [...nodesByKey.values()];
      const scoped = machine === undefined ? list : list.filter(node => node.machine_id === machine);
      return scoped.sort((a, b) => a.machine_id < b.machine_id ? -1 : a.machine_id > b.machine_id ? 1
        : a.agent_id < b.agent_id ? -1 : a.agent_id > b.agent_id ? 1 : 0);
    },
  };
}

export interface BurnQuery {
  from: number;
  to: number;
  group: "agent" | "subagent" | "session" | "model" | "machine" | "provider";
  provider?: DbProvider;
  machine?: string;
}

/** The five contract token columns. Null means the figure is unavailable, which is distinct from a measured zero. */
export interface BurnTokens {
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  reasoning_tokens: number | null;
}

export interface BurnActor {
  key: string[];
  self_weight_usd: number | null;
  with_descendants_weight_usd: number;
  share_pct: number | null;
  call_count: number | null;
  tokens: BurnTokens;
  label: "estimated";
}

export interface UnpricedActivity {
  machine_id: string | null;
  provider: DbProvider | null;
  session_id: string | null;
  agent_id: string | null;
  model: string | null;
  reason: string;
  unit: "call" | "turn" | "step";
  count: number | null;
  call_count: number | null;
  label: "no price";
  coverage: "period" | "period_unavailable";
  snapshot_count: number | null;
  observed_at: number | null;
  surface: "app" | "ide" | null;
}

export interface BurnRanking {
  rows: BurnActor[];
  unpriced: UnpricedActivity[];
  priced_weight_usd: number;
  call_count: number;
  unpriced_call_count: number;
  warning: string | null;
}

export interface BurnCall extends ModelCallRow {
  machine_id: string;
}

const UNKNOWN_TOKENS: BurnTokens = {
  input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null,
};

const UNPRICED_WARNING = "More than 20% of API requests have no price; the top-ranked actor may be wrong.";

interface CountedTokens {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
}

interface PricedCall {
  call: BurnCall;
  components: PricedComponent[];
  weight: number;
  requests: number;
  key: string;
}

function callCompositeKey(machineId: string, provider: string, callId: string): string {
  return `${machineId}${SEP}${provider}${SEP}${callId}`;
}

function requestsOf(call: { request_count: number | null }): number {
  return call.request_count ?? 1;
}

function zeroTokens(): CountedTokens {
  return { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 };
}

function addRawTokens(into: CountedTokens, call: ModelCallRow): void {
  into.input_tokens += call.input_tokens;
  into.output_tokens += call.output_tokens;
  into.cache_read_tokens += call.cache_read_tokens;
  into.cache_write_tokens += call.cache_write_tokens;
  into.reasoning_tokens += call.reasoning_tokens;
}

function compareKeys(a: readonly string[], b: readonly string[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const left = a[i] ?? "";
    const right = b[i] ?? "";
    if (left < right) return -1;
    if (left > right) return 1;
  }
  return 0;
}

function compareActors(a: BurnActor, b: BurnActor): number {
  if (a.self_weight_usd === null || b.self_weight_usd === null) {
    if (a.self_weight_usd === b.self_weight_usd) return compareKeys(a.key, b.key);
    return a.self_weight_usd === null ? 1 : -1;
  }
  if (a.self_weight_usd !== b.self_weight_usd) return a.self_weight_usd < b.self_weight_usd ? 1 : -1;
  return compareKeys(a.key, b.key);
}

/** Latest row per `(machine, provider, call)` wins. Tasks 8 and 9 import this instead of copying it. */
export function dedupeBurnCalls<T extends { machine_id: string; provider: string; call_id: string; updated_at: number }>(
  rows: readonly T[],
): T[] {
  const byKey = new Map<string, T>();
  for (const row of rows) {
    const key = callCompositeKey(row.machine_id, row.provider, row.call_id);
    const previous = byKey.get(key);
    if (!previous || row.updated_at >= previous.updated_at) byKey.set(key, row);
  }
  return [...byKey.values()];
}

/** Calls that completed in `[from, to)`, for every provider unless one is requested. */
export function selectBurnCalls(q: Pick<BurnQuery, "from" | "to" | "provider" | "machine">): BurnCall[] {
  const rows = getDb().prepare(`
    SELECT machine_id, provider, call_id, session_id, agent_id, turn_id, granularity, model,
      started_at, ended_at, latency_ms, latency_source, input_tokens, output_tokens,
      cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, reasoning_tokens,
      usage_quality, request_count, model_usage, stop_reason, skill, attribution_plugin,
      service_tier, speed, context_tokens, context_window, preview, source_ref, origin, updated_at
    FROM model_calls
    WHERE ended_at >= ? AND ended_at < ?
      AND provider IN ('anthropic', 'openai', 'xai', 'google')
      AND (? IS NULL OR provider = ?)
      AND (? IS NULL OR machine_id = ?)
  `).all(q.from, q.to, q.provider ?? null, q.provider ?? null, q.machine ?? null, q.machine ?? null) as BurnCall[];
  return dedupeBurnCalls(rows).filter((row): row is BurnCall => isDbProvider(row.provider));
}

function unpricedReason(call: ModelCallRow): string {
  if (call.usage_quality === "none") return "usage unavailable";
  if (call.model === "unsplit" || (call.model.startsWith("mixed:") && call.model_usage === null)) return "no per-model split";
  return "no price";
}

function unpricedCall(call: BurnCall, requests: number): UnpricedActivity {
  return {
    machine_id: call.machine_id,
    provider: call.provider,
    session_id: call.session_id,
    agent_id: call.agent_id,
    model: call.model,
    reason: unpricedReason(call),
    unit: call.granularity === "turn" ? "turn" : "call",
    count: 1,
    call_count: requests,
    label: "no price",
    coverage: "period",
    snapshot_count: null,
    observed_at: null,
    surface: null,
  };
}

/** `generatedAt` from a collector snapshot. Unparseable text is unavailable, not zero. */
export function surfaceObservedAt(generatedAt: string): number | null {
  const parsed = Date.parse(generatedAt);
  return Number.isFinite(parsed) ? parsed : null;
}

function stepSurfaces(analytics: AntigravityAnalytics, machineId: string): UnpricedActivity[] {
  const surfaces = analytics.history?.surfaces ?? [];
  const observedAt = surfaceObservedAt(analytics.generatedAt);
  const rows: UnpricedActivity[] = [];
  for (const surface of surfaces) {
    // CLI calls are priced from model_calls. App and IDE steps are cumulative, and history.daily
    // merges every surface, so a requested window cannot be isolated. Never split a daily total.
    if (surface.surface === "cli" || surface.state === "unreadable" || surface.steps <= 0) continue;
    rows.push({
      machine_id: machineId,
      provider: "google",
      session_id: null,
      agent_id: null,
      model: null,
      reason: "Antigravity step totals are cumulative and this period cannot be isolated",
      unit: "step",
      count: null,
      call_count: null,
      label: "no price",
      coverage: "period_unavailable",
      snapshot_count: surface.steps,
      observed_at: observedAt,
      surface: surface.surface,
    });
  }
  return rows;
}

function surfaceUnpriced(q: Pick<BurnQuery, "provider" | "machine">): UnpricedActivity[] {
  if (q.provider !== undefined && q.provider !== "google") return [];
  const rows: UnpricedActivity[] = [];
  if (q.machine === undefined || q.machine === LOCAL_MACHINE_ID) {
    try {
      const analytics = readAntigravityAnalytics();
      if (analytics) rows.push(...stepSurfaces(analytics, LOCAL_MACHINE_ID));
    } catch { /* One bad local snapshot must not hide the priced ranking. */ }
  }
  if (q.machine !== LOCAL_MACHINE_ID) {
    for (const remote of remoteAntigravity(q.machine)) {
      if (remote.analytics) rows.push(...stepSurfaces(remote.analytics, remote.machine));
    }
  }
  return rows;
}

function summarize(list: readonly PricedCall[]): { weight: number; tokens: CountedTokens } {
  const seen = new Set<string>();
  const tokens = zeroTokens();
  let weight = 0;
  for (const item of list) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    weight += item.weight;
    addRawTokens(tokens, item.call);
  }
  return { weight, tokens };
}

function shareOf(self: number | null, pricedWeight: number): number | null {
  if (self === null || pricedWeight === 0) return null;
  return 100 * self / pricedWeight;
}

function actor(
  key: string[], self: number | null, inclusive: number, callCount: number | null, tokens: BurnTokens, pricedWeight: number,
): BurnActor {
  return {
    key,
    self_weight_usd: self,
    with_descendants_weight_usd: inclusive,
    share_pct: shareOf(self, pricedWeight),
    call_count: callCount,
    tokens,
    label: "estimated",
  };
}

function rankFlat(
  calls: readonly BurnCall[], priced: readonly PricedCall[], pricedWeight: number,
  keyOf: (call: BurnCall) => string[],
): BurnActor[] {
  const buckets = new Map<string, { key: string[]; items: PricedCall[] }>();
  for (const item of priced) {
    const key = keyOf(item.call);
    const id = key.join(SEP);
    const bucket = buckets.get(id);
    if (bucket) bucket.items.push(item);
    else buckets.set(id, { key, items: [item] });
  }
  const rows: BurnActor[] = [];
  for (const bucket of buckets.values()) {
    const summary = summarize(bucket.items);
    const id = bucket.key.join(SEP);
    let callCount = 0;
    for (const call of calls) {
      // Priced and unpriced rows of this owner both count. The weight stays priced-only.
      if (keyOf(call).join(SEP) === id) callCount += requestsOf(call);
    }
    rows.push(actor(bucket.key, summary.weight, summary.weight, callCount, summary.tokens, pricedWeight));
  }
  return rows;
}

function rankModels(calls: readonly BurnCall[], priced: readonly PricedCall[], pricedWeight: number): BurnActor[] {
  const buckets = new Map<string, { weight: number; tokens: CountedTokens; requests: number; mixed: boolean }>();
  const pricedKeys = new Set<string>();
  for (const item of priced) {
    pricedKeys.add(item.key);
    const mixed = item.components.length > 1;
    for (const part of item.components) {
      const bucket = buckets.get(part.model) ?? { weight: 0, tokens: zeroTokens(), requests: 0, mixed: false };
      bucket.weight += part.weight_usd;
      bucket.tokens.input_tokens += part.tokens.input;
      bucket.tokens.output_tokens += part.tokens.output;
      bucket.tokens.cache_read_tokens += part.tokens.cache_read;
      bucket.tokens.cache_write_tokens += part.tokens.cache_write;
      bucket.tokens.reasoning_tokens += part.tokens.reasoning;
      // A mixed turn has no per-model request counts. One such turn clears the actor's count.
      if (mixed) bucket.mixed = true;
      else bucket.requests += item.requests;
      buckets.set(part.model, bucket);
    }
  }
  for (const call of calls) {
    if (pricedKeys.has(callCompositeKey(call.machine_id, call.provider, call.call_id))) continue;
    if (call.model.startsWith("mixed:") || call.model === "unsplit") continue;
    const bucket = buckets.get(call.model);
    // No priced row for a model that never priced. An existing row still owns these requests.
    if (!bucket || bucket.mixed) continue;
    bucket.requests += requestsOf(call);
  }
  const rows: BurnActor[] = [];
  for (const [model, bucket] of buckets) {
    rows.push(actor([model], bucket.weight, bucket.weight, bucket.mixed ? null : bucket.requests, bucket.tokens, pricedWeight));
  }
  return rows;
}

function isWorkChild(graph: BurnGraph, machine: string, agentId: string): boolean {
  if (!graph.parent(machine, agentId)) return false;
  return graph.node(machine, agentId)?.kind !== "approval_review";
}

function rankAgents(
  calls: readonly BurnCall[], priced: readonly PricedCall[], pricedWeight: number, subagentOnly: boolean,
): BurnActor[] {
  const graph = readBurnGraph();
  const byAgent = new Map<string, PricedCall[]>();
  for (const item of priced) {
    const key = agentOwnershipKey(item.call.machine_id, item.call.agent_id);
    const list = byAgent.get(key);
    if (list) list.push(item);
    else byAgent.set(key, [item]);
  }
  const emit = new Set<string>();
  const consider = (machine: string, agentId: string) => {
    if (subagentOnly && !isWorkChild(graph, machine, agentId)) return;
    emit.add(agentOwnershipKey(machine, agentId));
  };
  for (const item of priced) consider(item.call.machine_id, item.call.agent_id);
  for (const key of [...emit]) {
    const sep = key.indexOf(SEP);
    const machine = key.slice(0, sep);
    let agentId: string | null = key.slice(sep + 1);
    const seen = new Set<string>();
    while (agentId && !seen.has(agentId)) {
      seen.add(agentId);
      const parent = graph.parent(machine, agentId);
      agentId = parent?.agent_id ?? null;
      if (!agentId) break;
      if (subagentOnly && !isWorkChild(graph, machine, agentId)) break;
      emit.add(agentOwnershipKey(machine, agentId));
    }
  }
  const rows: BurnActor[] = [];
  for (const key of emit) {
    const sep = key.indexOf(SEP);
    const machine = key.slice(0, sep);
    const agentId = key.slice(sep + 1);
    const selfItems = byAgent.get(key) ?? [];
    const descendantIds = new Set<string>([agentId, ...graph.descendants(machine, agentId)]);
    const inclusive: PricedCall[] = [];
    for (const id of descendantIds) inclusive.push(...(byAgent.get(agentOwnershipKey(machine, id)) ?? []));
    const self = summarize(selfItems);
    const total = summarize(inclusive);
    let callCount = 0;
    for (const call of calls) {
      if (call.machine_id === machine && call.agent_id === agentId) callCount += requestsOf(call);
    }
    // No priced self: the row exists only so a priced descendant stays attached. Weight is unavailable, not zero.
    const selfWeight = selfItems.length === 0 ? null : self.weight;
    rows.push(actor(
      [machine, agentId], selfWeight, total.weight, callCount,
      selfWeight === null ? UNKNOWN_TOKENS : self.tokens, pricedWeight,
    ));
  }
  return rows;
}

function rankSessions(calls: readonly BurnCall[], priced: readonly PricedCall[], pricedWeight: number): BurnActor[] {
  const graph = readBurnGraph();
  const selfOf = (machine: string, sessionId: string) =>
    priced.filter(item => item.call.machine_id === machine && item.call.session_id === sessionId);
  const inclusiveOf = (machine: string, sessionId: string): PricedCall[] => {
    const agentIds = new Set<string>();
    const add = (agentId: string) => {
      if (agentIds.has(agentId)) return;
      agentIds.add(agentId);
      for (const descendant of graph.descendants(machine, agentId)) agentIds.add(descendant);
    };
    for (const node of graph.nodes(machine)) {
      if (node.session_id === sessionId) add(node.agent_id);
      // A session-only child belongs to the parent session total and to no agent total.
      const parent = graph.parent(machine, node.agent_id);
      if (parent && parent.agent_id === null && parent.session_id === sessionId) add(node.agent_id);
    }
    const byKey = new Map<string, PricedCall>();
    for (const item of priced) {
      if (item.call.machine_id !== machine) continue;
      if (item.call.session_id === sessionId || agentIds.has(item.call.agent_id)) byKey.set(item.key, item);
    }
    return [...byKey.values()];
  };
  const emit = new Set<string>();
  for (const item of priced) emit.add(sessionOwnershipKey(item.call.machine_id, item.call.session_id));
  const pending = [...emit];
  for (let i = 0; i < pending.length; i++) {
    const key = pending[i];
    if (key === undefined) continue;
    const sep = key.indexOf(SEP);
    const machine = key.slice(0, sep);
    const sessionId = key.slice(sep + 1);
    for (const node of graph.nodes(machine)) {
      if (node.session_id !== sessionId) continue;
      const parent = graph.parent(machine, node.agent_id);
      if (!parent || parent.session_id === sessionId) continue;
      const parentKey = sessionOwnershipKey(machine, parent.session_id);
      if (emit.has(parentKey)) continue;
      emit.add(parentKey);
      pending.push(parentKey);
    }
  }
  const rows: BurnActor[] = [];
  for (const key of emit) {
    const sep = key.indexOf(SEP);
    const machine = key.slice(0, sep);
    const sessionId = key.slice(sep + 1);
    const selfItems = selfOf(machine, sessionId);
    const self = summarize(selfItems);
    const total = summarize(inclusiveOf(machine, sessionId));
    let callCount = 0;
    for (const call of calls) {
      if (call.machine_id === machine && call.session_id === sessionId) callCount += requestsOf(call);
    }
    const selfWeight = selfItems.length === 0 ? null : self.weight;
    rows.push(actor(
      [machine, sessionId], selfWeight, total.weight, callCount,
      selfWeight === null ? UNKNOWN_TOKENS : self.tokens, pricedWeight,
    ));
  }
  return rows;
}

export function rankBurn(q: BurnQuery): BurnRanking {
  const calls = selectBurnCalls(q);
  // One weigher for the whole query (ruling F6). Do not call weightUsd, which would re-read prices per call.
  const weigher = makeWeigher(listPrices());
  const priced: PricedCall[] = [];
  const unpriced: UnpricedActivity[] = [];
  let callCount = 0;
  let unpricedCallCount = 0;
  let pricedWeight = 0;
  for (const call of calls) {
    const requests = requestsOf(call);
    callCount += requests;
    const components = weigher.components(call);
    if (!components) {
      unpricedCallCount += requests;
      unpriced.push(unpricedCall(call, requests));
      continue;
    }
    const weight = components.reduce((sum, part) => sum + part.weight_usd, 0);
    pricedWeight += weight;
    priced.push({ call, components, weight, requests, key: callCompositeKey(call.machine_id, call.provider, call.call_id) });
  }
  // Step totals are not API requests, so they change neither count nor the warning.
  unpriced.push(...surfaceUnpriced(q));
  const warning = callCount > 0 && 5 * unpricedCallCount > callCount ? UNPRICED_WARNING : null;
  const rows = q.group === "model" ? rankModels(calls, priced, pricedWeight)
    : q.group === "session" ? rankSessions(calls, priced, pricedWeight)
    : q.group === "agent" || q.group === "subagent" ? rankAgents(calls, priced, pricedWeight, q.group === "subagent")
    : rankFlat(calls, priced, pricedWeight, call => q.group === "provider" ? [call.provider] : [call.machine_id]);
  rows.sort(compareActors);
  return { rows, unpriced, priced_weight_usd: pricedWeight, call_count: callCount, unpriced_call_count: unpricedCallCount, warning };
}

export interface MeasuredTick {
  observed_at: number;
  used_percent: number;
  thread_id: string | null;
}

export interface MeasuredWindow {
  provider: DbProvider;
  account_key: string;
  window_key: string;
  label: "measured, whole account";
  rise_points: number | null;
  unattributed_min_points: number | null;
  unattributed_label: string | null;
  ticks: MeasuredTick[];
}

/** Read-time view of a turn that is still stored as running with a NULL end. Nothing is written back. */
export interface OpenTurnBound {
  status: "running" | "ended";
  ended_at: number | null;
  outcome: "running" | null;
}

export class BurnQueryError extends Error {
  readonly code: "INVALID_INPUT" | "INVALID_MACHINE";

  constructor(code: "INVALID_INPUT" | "INVALID_MACHINE", message: string) {
    super(message);
    this.name = "BurnQueryError";
    this.code = code;
  }
}

const BURN_GROUPS = ["agent", "subagent", "session", "model", "machine", "provider"] as const;
const WEEK_MS = 7 * 86_400_000;

/**
 * Freshness rule for a running turn whose end was never stored. Tasks 8 and 9 import this
 * instead of copying it. A fresh active session is still running; anything else ended at
 * the session bound, with the outcome unavailable.
 */
export function openTurnBound(
  session: { status: string; ended_at: number | null; updated_at: number } | null,
  now = Date.now(),
): OpenTurnBound {
  if (session !== null && session.status === "active" && session.updated_at >= now - STALE_SESSION_MS) {
    return { status: "running", ended_at: null, outcome: "running" };
  }
  return {
    status: "ended",
    ended_at: session === null ? null : session.ended_at ?? session.updated_at,
    outcome: null,
  };
}

function rejectInput(message: string): never {
  throw new BurnQueryError("INVALID_INPUT", message);
}

function readDecimal(raw: string | null, name: string): number | undefined {
  if (raw === null || raw === "") return undefined;
  if (!/^[0-9]+$/.test(raw)) rejectInput(`${name} must be a decimal safe integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) rejectInput(`${name} must be a decimal safe integer`);
  return value;
}

/** Parse `from`, `to`, `group`, `provider` and `machine`. Invalid machine is `INVALID_MACHINE`; the other rejects are `INVALID_INPUT`. */
export function readBurnQuery(url: URL): BurnQuery {
  const machine = readMachine(url);
  if (machine === null) {
    throw new BurnQueryError("INVALID_MACHINE", "machine must be 1-128 characters of [A-Za-z0-9._:-], or 'all'");
  }
  const providerRaw = url.searchParams.get("provider");
  let provider: DbProvider | undefined;
  if (providerRaw !== null && providerRaw !== "" && providerRaw !== "all") {
    if (!isDbProvider(providerRaw)) rejectInput("provider must be anthropic, openai, xai, google, or all");
    provider = providerRaw;
  }
  const groupRaw = url.searchParams.get("group");
  let group: BurnQuery["group"] = "agent";
  if (groupRaw !== null && groupRaw !== "") {
    if (!(BURN_GROUPS as readonly string[]).includes(groupRaw)) {
      rejectInput("group must be agent, subagent, session, model, machine, or provider");
    }
    group = groupRaw as BurnQuery["group"];
  }
  const now = Date.now();
  const to = readDecimal(url.searchParams.get("to"), "to") ?? now;
  const from = readDecimal(url.searchParams.get("from"), "from") ?? Math.max(0, to - WEEK_MS);
  if (from < 0 || from >= to) rejectInput("from and to must satisfy 0 <= from < to");
  return { from, to, group, provider, machine };
}

interface SampleRow {
  provider: string;
  account_key: string;
  window_key: string;
  used_percent: number;
  resets_at: number | null;
  observed_at: number;
  source: string;
  thread_id: string | null;
}

interface Reading {
  observed_at: number;
  used_percent: number;
  resetMinute: number | null;
  rollout: boolean;
  thread_id: string | null;
}

interface CallSpan {
  start: number | null;
  end: number | null;
  open: boolean;
}

interface SpanRow {
  call_started_at: number | null;
  call_ended_at: number;
  turn_id: string | null;
  turn_started_at: number | null;
  turn_ended_at: number | null;
  turn_outcome: string | null;
  session_started_at: number | null;
  session_ended_at: number | null;
  session_updated_at: number | null;
  session_status: string | null;
}

/** Nearest minute, so a reset that jitters by a second around a boundary stays one window. */
function resetMinute(resetsAt: number | null): number | null {
  return resetsAt === null ? null : Math.round(resetsAt / 60_000);
}

function readSamples(q: Pick<BurnQuery, "from" | "to" | "provider">): SampleRow[] {
  return getDb().prepare(`
    SELECT provider, account_key, window_key, used_percent, resets_at, observed_at, source, thread_id
    FROM quota_samples
    WHERE observed_at >= ? AND observed_at < ?
      AND provider IN ('anthropic', 'openai', 'xai', 'google')
      AND (? IS NULL OR provider = ?)
    ORDER BY provider, account_key, window_key, observed_at, machine_id
  `).all(q.from, q.to, q.provider ?? null, q.provider ?? null) as SampleRow[];
}

function readCallSpans(now: number, from: number): CallSpan[] {
  // A closed call with ended_at <= from cannot overlap [from, to). A running turn can, even when its call row ended earlier.
  const rows = getDb().prepare(`
    SELECT c.started_at AS call_started_at, c.ended_at AS call_ended_at, c.turn_id,
      t.started_at AS turn_started_at, t.ended_at AS turn_ended_at, t.outcome AS turn_outcome,
      s.started_at AS session_started_at, s.ended_at AS session_ended_at,
      s.updated_at AS session_updated_at, s.status AS session_status
    FROM model_calls c
    LEFT JOIN turns t
      ON t.machine_id = c.machine_id AND t.provider = c.provider AND t.turn_id = c.turn_id
    LEFT JOIN sessions s
      ON s.machine_id = c.machine_id AND s.id = c.session_id
    WHERE c.ended_at > ?
       OR (t.outcome = 'running' AND t.ended_at IS NULL)
  `).all(from) as SpanRow[];
  return rows.map(row => callSpan(row, now));
}

function callSpan(row: SpanRow, now: number): CallSpan {
  const start = row.call_started_at ?? row.turn_started_at ?? row.session_started_at ?? null;
  const incomplete = row.turn_id !== null && row.turn_outcome === "running" && row.turn_ended_at === null;
  if (!incomplete) return { start, end: row.call_ended_at, open: false };
  const session = row.session_status === null || row.session_updated_at === null ? null : {
    status: row.session_status,
    ended_at: row.session_ended_at,
    updated_at: row.session_updated_at,
  };
  const bound = openTurnBound(session, now);
  // No session bound: the running turn may still cover the interval, so it cannot support a lower bound.
  if (bound.status === "running" || bound.ended_at === null) return { start, end: null, open: true };
  return { start, end: bound.ended_at, open: false };
}

/** Interval `(startAt, endAt]`. A missing call start withholds the interval when the call could still cover it. */
function overlaps(span: CallSpan, startAt: number, endAt: number): boolean {
  if (span.start === null) {
    if (span.open || span.end === null) return true;
    return span.end > startAt;
  }
  if (span.start > endAt) return false;
  if (span.open) return true;
  return span.end !== null && span.end > startAt;
}

function groupSamples(rows: readonly SampleRow[]): SampleRow[][] {
  const groups: SampleRow[][] = [];
  for (const row of rows) {
    const last = groups[groups.length - 1];
    const head = last?.[0];
    if (!head || head.provider !== row.provider || head.account_key !== row.account_key || head.window_key !== row.window_key) {
      groups.push([row]);
    } else {
      last.push(row);
    }
  }
  return groups;
}

function collapseAt(group: readonly SampleRow[]): Reading | "break" {
  const first = group[0];
  if (!first) return "break";
  const minute = resetMinute(first.resets_at);
  for (const sample of group) {
    if (sample.used_percent !== first.used_percent || resetMinute(sample.resets_at) !== minute) return "break";
  }
  const threadId = group.every(sample => sample.thread_id === first.thread_id) ? first.thread_id : null;
  return {
    observed_at: first.observed_at,
    used_percent: first.used_percent,
    resetMinute: minute,
    rollout: group.some(sample => sample.source === "rollout"),
    thread_id: threadId,
  };
}

function slotsOf(samples: readonly SampleRow[]): Array<Reading | "break"> {
  const slots: Array<Reading | "break"> = [];
  let index = 0;
  while (index < samples.length) {
    const at = samples[index]?.observed_at;
    let next = index + 1;
    while (next < samples.length && samples[next]?.observed_at === at) next += 1;
    slots.push(collapseAt(samples.slice(index, next)));
    index = next;
  }
  return slots;
}

/** Null means the pair is a break: reset change, known/unknown reset, or a decrease. Zero is a real flat pair. */
function comparableDelta(left: Reading, right: Reading): number | null {
  if ((left.resetMinute === null) !== (right.resetMinute === null)) return null;
  if (left.resetMinute !== right.resetMinute) return null;
  if (right.used_percent < left.used_percent) return null;
  return right.used_percent - left.used_percent;
}

function measureSeries(provider: DbProvider, samples: readonly SampleRow[], spans: readonly CallSpan[]): MeasuredWindow | null {
  const head = samples[0];
  if (!head) return null;
  let rise = 0;
  let unattributed = 0;
  let sawPair = false;
  const ticks: MeasuredTick[] = [];
  let previous: Reading | null = null;
  for (const slot of slotsOf(samples)) {
    if (slot === "break") {
      previous = null;
      continue;
    }
    const left = previous;
    if (left) {
      const delta = comparableDelta(left, slot);
      if (delta !== null) {
        sawPair = true;
        rise += delta;
        if (delta > 0) {
          const covered = spans.some(span => overlaps(span, left.observed_at, slot.observed_at));
          if (!covered) unattributed += delta;
          if (slot.rollout) ticks.push({ observed_at: slot.observed_at, used_percent: slot.used_percent, thread_id: slot.thread_id });
        }
      }
    }
    previous = slot;
  }
  const risePoints = sawPair ? rise : null;
  const unattributedMin = sawPair ? unattributed : null;
  return {
    provider,
    account_key: head.account_key,
    window_key: head.window_key,
    label: "measured, whole account",
    rise_points: risePoints,
    unattributed_min_points: unattributedMin,
    unattributed_label: unattributedMin !== null && unattributedMin > 0
      ? `at least ${unattributedMin} points unattributed`
      : null,
    ticks,
  };
}

function compareWindows(a: MeasuredWindow, b: MeasuredWindow): number {
  if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1;
  if (a.account_key !== b.account_key) return a.account_key < b.account_key ? -1 : 1;
  if (a.window_key !== b.window_key) return a.window_key < b.window_key ? -1 : 1;
  return 0;
}

/** Whole-account rises for `[from, to)`. Machine and group filters do not apply. */
export function measureWindows(q: Pick<BurnQuery, "from" | "to" | "provider">): MeasuredWindow[] {
  const spans = readCallSpans(Date.now(), q.from);
  const windows: MeasuredWindow[] = [];
  for (const samples of groupSamples(readSamples(q))) {
    const provider = samples[0]?.provider;
    if (!provider || !isDbProvider(provider)) continue;
    const measured = measureSeries(provider, samples, spans);
    if (measured) windows.push(measured);
  }
  windows.sort(compareWindows);
  return windows;
}

export function getBurn(q: BurnQuery): BurnRanking & { windows: MeasuredWindow[] } {
  return { ...rankBurn(q), windows: measureWindows(q) };
}
