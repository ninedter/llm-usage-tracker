import { getDb, getSession, updateSession } from "@/lib/db";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import { grokHookSessionIds } from "@/lib/monitor/grok-live";
import { setAgentFields, setAgentLink } from "@/lib/telemetry/store";
import { maskSecrets } from "@/lib/telemetry/redact";
import type { AgentLink, DbProvider, LaunchInfo, SessionRecord } from "@/types";

export const LINK_SKEW_MS = 2_000;
export const MAX_RESUMES = 8;
export type LaunchResult = "stored" | "unchanged" | "parked" | "conflict";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function sanitizeLaunch(raw: unknown): LaunchInfo | null {
  if (!isObject(raw)) return null;
  const start = raw.started_at;
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 1e12 || start >= 1e14) return null;

  const launch: LaunchInfo = { started_at: start };
  for (const key of ["claude_pid", "claude_ancestor_pid"] as const) {
    const pid = raw[key];
    if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) launch[key] = pid;
  }
  for (const key of ["claude_code_session_id", "hc_terminal_id", "hc_parent_terminal", "entrypoint", "host", "cwd"] as const) {
    const value = raw[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const text = key === "entrypoint" || key === "host" || key === "cwd" ? maskSecrets(trimmed) : trimmed;
    launch[key] = text.slice(0, 256).trimEnd();
  }
  return launch;
}

function parseMetadata(metadata: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(metadata ?? "null");
    if (isObject(parsed)) return parsed;
  } catch { /* Some older session metadata is not JSON. */ }
  return {};
}

function retainLaunches(launches: LaunchInfo[]): LaunchInfo[] {
  const byTime = new Map<number, LaunchInfo>();
  for (const launch of launches) {
    if (!byTime.has(launch.started_at)) byTime.set(launch.started_at, launch);
  }
  const sorted = [...byTime.values()].sort((a, b) => a.started_at - b.started_at);
  return sorted.length <= 1 + MAX_RESUMES ? sorted : [sorted[0], ...sorted.slice(-MAX_RESUMES)];
}

function readLaunches(meta: Record<string, unknown>): LaunchInfo[] {
  const resumes = Array.isArray(meta.launch_resumes) ? meta.launch_resumes : [];
  return retainLaunches([meta.launch, ...resumes].map(sanitizeLaunch).filter((item): item is LaunchInfo => item !== null));
}

export function launchObservations(metadata: string | null): LaunchInfo[] {
  return readLaunches(parseMetadata(metadata));
}

function ensureLaunchPending() {
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS launch_pending (
    machine_id TEXT NOT NULL, session_id TEXT NOT NULL, provider TEXT NOT NULL,
    launches TEXT NOT NULL, received_at INTEGER NOT NULL,
    PRIMARY KEY (machine_id, session_id)
  )`);
  return db;
}

type Pending = { session_id: string; provider: DbProvider; launches: string };

export function recordLaunch(provider: DbProvider, sessionId: string, launch: LaunchInfo, machineId: string = LOCAL_MACHINE_ID): LaunchResult {
  const clean = sanitizeLaunch(launch);
  if (!clean || machineId !== LOCAL_MACHINE_ID) return "unchanged";

  const db = getDb();
  return db.transaction((): LaunchResult => {
    const session = getSession(sessionId, machineId);
    if (session) {
      if (session.provider !== provider) return "conflict";
      const meta = parseMetadata(session.metadata);
      const retained = retainLaunches([...readLaunches(meta), clean]);
      if (!retained.includes(clean)) return "unchanged";
      const [first, ...resumes] = retained;
      meta.launch = first;
      if (resumes.length || "launch_resumes" in meta) meta.launch_resumes = resumes;
      updateSession(sessionId, { metadata: JSON.stringify(meta) }, machineId);
      return "stored";
    }

    ensureLaunchPending();
    const pending = db.prepare("SELECT provider, launches FROM launch_pending WHERE machine_id = ? AND session_id = ?")
      .get(machineId, sessionId) as Pick<Pending, "provider" | "launches"> | undefined;
    if (pending && pending.provider !== provider) return "conflict";
    const existing: LaunchInfo[] = pending ? JSON.parse(pending.launches) : [];
    const retained = retainLaunches([...existing, clean]);
    if (retained.includes(clean)) {
      db.prepare(`INSERT INTO launch_pending (machine_id, session_id, provider, launches, received_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (machine_id, session_id) DO UPDATE SET
        launches = excluded.launches, received_at = excluded.received_at`)
        .run(machineId, sessionId, provider, JSON.stringify(retained), Date.now());
    }
    return "parked";
  }).immediate();
}

export function drainPendingLaunches(nowMs: number, machineId: string = LOCAL_MACHINE_ID): number {
  if (machineId !== LOCAL_MACHINE_ID) return 0;
  const db = ensureLaunchPending();
  return db.transaction(() => {
    db.prepare("DELETE FROM launch_pending WHERE machine_id = ? AND received_at < ?")
      .run(machineId, nowMs - 24 * 60 * 60 * 1000);
    const ready = db.prepare(`SELECT p.session_id, p.provider, p.launches, s.provider AS session_provider
      FROM launch_pending p JOIN sessions s ON s.machine_id = p.machine_id AND s.id = p.session_id
      WHERE p.machine_id = ?`).all(machineId) as (Pending & { session_provider: DbProvider })[];
    const remove = db.prepare("DELETE FROM launch_pending WHERE machine_id = ? AND session_id = ?");
    let count = 0;
    for (const row of ready) {
      if (row.provider === row.session_provider) {
        let stored = false;
        for (const launch of JSON.parse(row.launches) as LaunchInfo[]) {
          if (recordLaunch(row.provider, row.session_id, launch, machineId) === "stored") stored = true;
        }
        if (stored) count++;
      }
      remove.run(machineId, row.session_id);
    }
    return count;
  }).immediate();
}

export function clearPendingLaunches(): void {
  ensureLaunchPending().prepare("DELETE FROM launch_pending WHERE machine_id = ?").run(LOCAL_MACHINE_ID);
}

export const LINK_LOOKBACK_MS = 7 * 86_400_000;
export const PARENT_QUIET_MS = 5 * 60_000;
export const SETTLE_MS = 15_000;

type SessionRow = Pick<SessionRecord, "id" | "provider" | "started_at" | "updated_at" | "ended_at" | "status" | "metadata">;
type LinkSession = Omit<SessionRow, "metadata"> & { observations: LaunchInfo[] };
type MainAgent = {
  id: string;
  session_id: string;
  eligible: number;
  link_parent_session_id: string | null;
  link_parent_agent_id: string | null;
  link_quality: AgentLink["link_quality"] | null;
};
type Child = { agent: MainAgent; session: LinkSession; start: number };
type ParentIndex = {
  sessions: Map<string, LinkSession>;
  byPid: Map<number, Set<LinkSession>>;
  byTerminal: Map<string, Set<LinkSession>>;
};

function obsAt(session: LinkSession, t: number): LaunchInfo | undefined {
  const observations = session.observations;
  for (let i = observations.length - 1; i >= 0; i--) {
    if (observations[i].started_at <= t) return observations[i];
  }
  if (observations[0]?.started_at <= t + LINK_SKEW_MS) return observations[0];
}

function aliveAt(session: LinkSession, t: number): boolean {
  const start = Math.min(session.started_at, session.observations[0]?.started_at ?? Infinity);
  return start <= t + LINK_SKEW_MS && session.updated_at >= t - PARENT_QUIET_MS
    && !(session.status === "completed" && session.ended_at !== null && session.ended_at < t - PARENT_QUIET_MS);
}

function indexParent<K>(map: Map<K, Set<LinkSession>>, key: K, parent: LinkSession) {
  const bucket = map.get(key);
  if (bucket) bucket.add(parent);
  else map.set(key, new Set([parent]));
}

function parentIndex(sessions: Iterable<LinkSession>, copies: Set<string>, earliest: number): ParentIndex {
  const index: ParentIndex = { sessions: new Map(), byPid: new Map(), byTerminal: new Map() };
  for (const session of sessions) {
    if (session.updated_at < earliest - PARENT_QUIET_MS || copies.has(session.id)) continue;
    index.sessions.set(session.id, session);
    for (const obs of session.observations) {
      if (session.provider === "anthropic" && obs.claude_pid !== undefined) indexParent(index.byPid, obs.claude_pid, session);
      if (obs.hc_terminal_id) indexParent(index.byTerminal, obs.hc_terminal_id, session);
    }
  }
  return index;
}

type Proposal = AgentLink & { link_parent_session_id: string; launch_method: "exec_child" | "herdr_child" };

function propose(child: Child, parents: ParentIndex): Proposal | null {
  const launch = child.session.observations[0];
  if (!launch) return null;

  function link(parent: LinkSession, obs: LaunchInfo | undefined, quality: AgentLink["link_quality"]): Proposal {
    return {
      launch_method: launch.hc_parent_terminal && launch.hc_parent_terminal === obs?.hc_terminal_id ? "herdr_child" : "exec_child",
      link_quality: quality, link_parent_session_id: parent.id, link_parent_agent_id: null,
    };
  }

  const t = child.start;
  const env = launch.claude_code_session_id && parents.sessions.get(launch.claude_code_session_id);
  if (env && env.id !== child.session.id && env.provider === "anthropic" && aliveAt(env, t)) {
    const obs = obsAt(env, t);
    const pidConflict = launch.claude_ancestor_pid !== undefined && obs?.claude_pid !== undefined && launch.claude_ancestor_pid !== obs.claude_pid;
    const termConflict = launch.hc_parent_terminal && obs?.hc_terminal_id && launch.hc_parent_terminal !== obs.hc_terminal_id;
    if (!pidConflict && !termConflict) return link(env, obs, "exact");
  }

  function best(candidates: Set<LinkSession> | undefined, matches: (obs: LaunchInfo) => boolean): Proposal | null {
    if (!candidates) return null;
    const found: { parent: LinkSession; obs: LaunchInfo }[] = [];
    for (const parent of candidates) {
      if (parent.id === child.session.id || !aliveAt(parent, t)) continue;
      const obs = obsAt(parent, t);
      if (obs && matches(obs)) found.push({ parent, obs });
    }
    found.sort((a, b) =>
      Number(a.obs.started_at > t) - Number(b.obs.started_at > t)
      || b.obs.started_at - a.obs.started_at
      || (a.parent.id < b.parent.id ? -1 : a.parent.id > b.parent.id ? 1 : 0));
    const pick = found[0];
    return pick ? link(pick.parent, pick.obs, found.length === 1 && pick.obs.started_at <= t ? "exact" : "strong") : null;
  }

  const pid = launch.claude_ancestor_pid;
  const pidLink = pid === undefined ? null : best(parents.byPid.get(pid), obs => obs.claude_pid === pid);
  if (pidLink) return pidLink;
  const terminal = launch.hc_parent_terminal;
  return terminal ? best(parents.byTerminal.get(terminal), obs => obs.hc_terminal_id === terminal) : null;
}

function wouldCycle(childId: string, parentId: string, mains: Map<string, MainAgent[]>): boolean {
  const pending = [parentId];
  const visited = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (id === childId) return true;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const agent of mains.get(id) ?? []) {
      if (agent.link_parent_session_id !== null) pending.push(agent.link_parent_session_id);
    }
  }
  return false;
}

const rank = { exact: 3, strong: 2, guess: 1 };

function applyProposal(agent: MainAgent, proposal: Proposal, mains: Map<string, MainAgent[]>): boolean {
  if (wouldCycle(agent.session_id, proposal.link_parent_session_id, mains)) return false;

  const upgrade = rank[proposal.link_quality] > (agent.link_quality ? rank[agent.link_quality] : 0);
  if (agent.link_parent_session_id === proposal.link_parent_session_id) {
    const placesAgent = agent.link_parent_agent_id === null && proposal.link_parent_agent_id !== null;
    if (!upgrade && !placesAgent) return false;
    proposal = { ...proposal, link_parent_agent_id: agent.link_parent_agent_id ?? proposal.link_parent_agent_id,
      link_quality: upgrade ? proposal.link_quality : agent.link_quality ?? proposal.link_quality };
  } else if (agent.link_parent_session_id !== null && !upgrade) {
    return false;
  }

  if (!setAgentLink(agent.id, proposal, LOCAL_MACHINE_ID)) return false;
  Object.assign(agent, proposal); // Later proposals in this tick must see the newly written edge.
  return true;
}

function adoptGrokLaunches(sessions: Map<string, LinkSession>, roster: string[]): Set<string> {
  const copies = new Set(roster.filter(id => sessions.get(id)?.provider === "anthropic"));
  for (const session of sessions.values()) {
    if (session.provider !== "xai" || !session.id.startsWith("grok:")) continue;
    const copy = sessions.get(session.id.slice(5));
    if (copy?.provider !== "anthropic") continue;
    copies.add(copy.id);
    if (session.observations.length || !copy.observations.length) continue;
    for (const launch of copy.observations) recordLaunch("xai", session.id, launch, LOCAL_MACHINE_ID);
    session.observations = copy.observations;
    session.updated_at = Date.now();
  }
  return copies;
}

export function runLinker(nowMs: number): number {
  const db = getDb();
  drainPendingLaunches(nowMs, LOCAL_MACHINE_ID);
  const roster = grokHookSessionIds();
  return db.transaction(() => {
    const rows = db.prepare(`SELECT id, provider, started_at, updated_at, ended_at, status, metadata
      FROM sessions WHERE machine_id = ? AND updated_at >= ?`)
      .all(LOCAL_MACHINE_ID, nowMs - LINK_LOOKBACK_MS - PARENT_QUIET_MS) as SessionRow[];
    const sessions = new Map<string, LinkSession>();
    for (const { metadata, ...session } of rows) {
      sessions.set(session.id, { ...session, observations: launchObservations(metadata) });
    }
    const copies = adoptGrokLaunches(sessions, roster);
    // Even final, provider-owned and older links must be visible to the cycle walk.
    const agents = db.prepare(`SELECT id, session_id, link_parent_session_id, link_parent_agent_id, link_quality,
        COALESCE(launch_method, 'unknown') NOT IN ('agent_tool', 'native_subagent') AS eligible
      FROM agents WHERE machine_id = ? AND type = 'main' ORDER BY id`).all(LOCAL_MACHINE_ID) as MainAgent[];
    const mains = new Map<string, MainAgent[]>();
    const children: Child[] = [];
    let earliest = Infinity;
    for (const agent of agents) {
      const siblings = mains.get(agent.session_id);
      if (siblings) siblings.push(agent);
      else mains.set(agent.session_id, [agent]);
      const session = sessions.get(agent.session_id);
      if (!session || !agent.eligible || copies.has(session.id) || session.started_at < nowMs - LINK_LOOKBACK_MS) continue;
      if (agent.link_quality === "exact" && agent.link_parent_agent_id !== null) continue;
      if (session.provider === "google" && !/^agy:[0-9a-f]{16}$/.test(session.id)) continue;
      const start = session.observations[0]?.started_at ?? session.started_at;
      if (session.provider === "anthropic" && nowMs - start < SETTLE_MS) continue;
      children.push({ agent, session, start });
      earliest = Math.min(earliest, start);
    }
    const parents = parentIndex(sessions.values(), copies, earliest);
    let written = 0;
    for (const child of children) {
      const terminal = child.session.observations[0]?.hc_terminal_id;
      if (terminal) setAgentFields(child.agent.id, { herdr_terminal: terminal }, LOCAL_MACHINE_ID);
      const proposal = propose(child, parents);
      if (proposal && applyProposal(child.agent, proposal, mains)) written++;
    }
    return written;
  }).immediate();
}
