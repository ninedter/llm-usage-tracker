import { getDb } from "@/lib/db";
import { isDbProvider } from "@/lib/provider-param";
import type { AgentLink, DbProvider } from "@/types";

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
