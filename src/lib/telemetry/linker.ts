import { join } from "node:path";
import { getDb, getSession, updateSession } from "@/lib/db";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import { grokHookSessionIds } from "@/lib/monitor/grok-live";
import { antigravityUsageDirectory, readBoundedSnapshot } from "@/lib/providers/antigravity-analytics";
import { setAgentFields, setAgentLink } from "@/lib/telemetry/store";
import { maskSecrets } from "@/lib/telemetry/redact";
import type { AgentLink, DbProvider, LaunchInfo, SessionRecord } from "@/types";

export const LINK_SKEW_MS = 2_000;
export const OPEN_STEP_MAX_MS = 2 * 3_600_000;
export const HERDR_BOOT_MS = 60_000;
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

type SessionRow = Pick<SessionRecord, "id" | "provider" | "started_at" | "updated_at" | "ended_at" | "status" | "metadata" | "cwd" | "entrypoint">;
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

const HERDR_WORDS = ["hc", "herdr-app"];
const CLI_NAME: Partial<Record<DbProvider, string>> = { openai: "codex", xai: "grok", google: "agy" };
const WRAPPERS = new Set(["env", "nohup", "time", "command", "exec"]);
const SHELLS = new Set(["bash", "sh", "zsh"]);

type Step = {
  provider: DbProvider;
  session_id: string;
  agent_id: string;
  tool_name: string;
  started_at: number | null;
  ended_at: number | null;
  outcome: string;
  input_preview: string | null;
  result_preview: string | null;
  source_ref: string | null;
};

export function stepCommand(inputPreview: string | null): string | null {
  if (!inputPreview) return null;
  try {
    const parsed: unknown = JSON.parse(inputPreview);
    if (isObject(parsed)) return typeof parsed.command === "string" ? parsed.command : null;
  } catch { /* A capped preview is no longer valid JSON. */ }
  const match = /"command"\s*:\s*"/.exec(inputPreview);
  if (!match) return null;
  return jsonUnescape(inputPreview.slice(match.index + match[0].length));
}

function jsonUnescape(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') break;
    if (c !== "\\") { out += c; continue; }
    const n = raw[i + 1];
    if (n === undefined) break;
    i++;
    if (n === "u") {
      const hex = raw.slice(i + 1, i + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 4;
      } else out += n;
      continue;
    }
    const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
    out += simple[n] ?? n;
  }
  return out;
}

function mentions(text: string | null, words: readonly string[]): boolean {
  if (!text) return false;
  const edge = (ch: string) => ch === "" || !/[A-Za-z0-9_]/.test(ch);
  return words.some(word => {
    if (!word) return false;
    let from = 0;
    while (from <= text.length - word.length) {
      const at = text.indexOf(word, from);
      if (at < 0) return false;
      const before = at === 0 ? "" : text[at - 1] ?? "";
      const after = text[at + word.length] ?? "";
      if (edge(before) && edge(after)) return true;
      from = at + 1;
    }
    return false;
  });
}

function basename(word: string): string {
  const slash = Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\"));
  return slash >= 0 ? word.slice(slash + 1) : word;
}

function shellWords(segment: string): string[] {
  const words: string[] = [];
  let i = 0;
  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i])) i++;
    if (i >= segment.length) break;
    let word = "";
    let quote: "'" | '"' | null = null;
    while (i < segment.length) {
      const c = segment[i];
      if (quote === "'") {
        if (c === "'") quote = null;
        else word += c;
        i++;
        continue;
      }
      if (quote === '"') {
        if (c === "\\") {
          const n = segment[i + 1];
          if (n === undefined) { word += c; i++; break; }
          word += n;
          i += 2;
          continue;
        }
        if (c === '"') quote = null;
        else word += c;
        i++;
        continue;
      }
      if (c === "'" || c === '"') { quote = c; i++; continue; }
      if (c === "\\") {
        const n = segment[i + 1];
        if (n === undefined) { word += c; i++; break; }
        word += n;
        i += 2;
        continue;
      }
      if (/\s/.test(c)) break;
      word += c;
      i++;
    }
    words.push(word);
  }
  return words;
}

function extractSubst(input: string, at: number): { body: string; end: number } {
  if (input[at] === "`") {
    let body = "";
    let j = at + 1;
    while (j < input.length) {
      if (input[j] === "\\" && j + 1 < input.length) { body += input[j + 1]; j += 2; continue; }
      if (input[j] === "`") return { body, end: j + 1 };
      body += input[j++];
    }
    return { body, end: input.length };
  }
  let j = at + 2;
  let depth = 1;
  let quote: "'" | '"' | null = null;
  const start = j;
  while (j < input.length && depth > 0) {
    const c = input[j];
    if (quote) {
      if (c === "\\" && quote === '"') { j += j + 1 < input.length ? 2 : 1; continue; }
      if (c === quote) quote = null;
      j++;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; j++; continue; }
    if (c === "\\") { j += j + 1 < input.length ? 2 : 1; continue; }
    if (c === "$" && input[j + 1] === "(") { depth++; j += 2; continue; }
    if (c === "(") { depth++; j++; continue; }
    if (c === ")") { depth--; j++; continue; }
    j++;
  }
  return { body: input.slice(start, depth === 0 ? j - 1 : input.length), end: j };
}

function splitCommand(input: string): { segments: string[]; inners: string[] } {
  const segments: string[] = [];
  const inners: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quote === "'") {
      current += c;
      if (c === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (c === "\\") { current += c + (input[i + 1] ?? ""); i += input[i + 1] === undefined ? 0 : 1; continue; }
      if (c === "`" || (c === "$" && input[i + 1] === "(")) {
        const extracted = extractSubst(input, i);
        inners.push(extracted.body);
        current += " ";
        i = extracted.end - 1;
        continue;
      }
      current += c;
      if (c === '"') quote = null;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; current += c; continue; }
    if (c === "\\") { current += c + (input[i + 1] ?? ""); i += input[i + 1] === undefined ? 0 : 1; continue; }
    if (c === "`" || (c === "$" && input[i + 1] === "(")) {
      const extracted = extractSubst(input, i);
      inners.push(extracted.body);
      current += " ";
      i = extracted.end - 1;
      continue;
    }
    if (c === "\n" || c === ";") { segments.push(current); current = ""; continue; }
    if ((c === "&" || c === "|") && input[i + 1] === c) { segments.push(current); current = ""; i++; continue; }
    if (c === "|") { segments.push(current); current = ""; continue; }
    current += c;
  }
  segments.push(current);
  return { segments, inners };
}

function segmentInvokes(segment: string, names: readonly string[]): boolean {
  const words = shellWords(segment);
  let i = 0;
  while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || WRAPPERS.has(basename(words[i])))) i++;
  const command = words[i];
  if (command === undefined) return false;
  const cmd = basename(command);
  if (names.includes(cmd)) return true;
  if (!SHELLS.has(cmd)) return false;
  for (let j = i + 1; j < words.length; j++) {
    const flag = words[j];
    if (!flag || !/^-[A-Za-z]*c[A-Za-z]*$/.test(flag)) continue;
    const script = words[j + 1];
    if (script !== undefined && invokesCli(script, names)) return true;
  }
  return false;
}

export function invokesCli(command: string | null, names: readonly string[]): boolean {
  if (command === null) return false;
  const { segments, inners } = splitCommand(command);
  return inners.some(inner => invokesCli(inner, names)) || segments.some(segment => segmentInvokes(segment, names));
}

function containsStart(step: Step, t: number, graceMs: number): boolean {
  if (step.started_at === null || step.started_at > t + LINK_SKEW_MS) return false;
  if (step.ended_at !== null) return step.ended_at >= t - graceMs;
  return (step.outcome === "running" || step.outcome === "unknown") && t - step.started_at <= OPEN_STEP_MAX_MS;
}

function fallbackEligible(child: Child): boolean {
  const session = child.session;
  if (session.provider === "openai") return session.entrypoint === "codex-exec";
  if (session.provider === "xai") return session.entrypoint === "headless";
  if (session.provider === "google") return /^agy:[0-9a-f]{16}$/.test(session.id);
  return false;
}

function childCwd(child: Child): string {
  return (child.session.observations[0]?.cwd ?? child.session.cwd).trim();
}

function latestStep(rows: Step[]): Step | null {
  let best: Step | null = null;
  for (const step of rows) {
    if (!best) { best = step; continue; }
    const started = step.started_at ?? -Infinity;
    const bestStarted = best.started_at ?? -Infinity;
    if (started > bestStarted || (started === bestStarted && step.session_id < best.session_id)) best = step;
  }
  return best;
}

function guessFrom(step: Step): Proposal {
  return {
    launch_method: "exec_child", link_quality: "guess", link_parent_session_id: step.session_id,
    link_parent_agent_id: step.source_ref ? step.agent_id : null,
  };
}

function place(child: Child, proposal: Proposal, steps: Step[], sessions: Map<string, LinkSession>): Proposal {
  const parent = sessions.get(proposal.link_parent_session_id);
  if (!parent) return proposal;
  const herdr = proposal.launch_method === "herdr_child";
  if (!herdr && parent.provider !== "anthropic") return proposal;
  const grace = herdr ? HERDR_BOOT_MS : LINK_SKEW_MS;
  const agents = new Set<string>();
  for (const step of steps) {
    if (step.session_id !== parent.id || !step.source_ref) continue;
    if (!containsStart(step, child.start, grace)) continue;
    if (herdr) {
      if (!mentions(step.input_preview, HERDR_WORDS)) continue;
    } else if (step.provider !== "anthropic" || step.tool_name !== "Bash") continue;
    agents.add(step.agent_id);
  }
  const only = agents.size === 1 ? [...agents][0] ?? null : null;
  return { ...proposal, link_parent_agent_id: only };
}

function fallbackPropose(child: Child, steps: Step[], copies: Set<string>, sessions: Map<string, LinkSession>): Proposal | null {
  const cli = CLI_NAME[child.session.provider];
  if (!cli || !fallbackEligible(child)) return null;
  const cwd = childCwd(child);
  const classified: { step: Step; kind: "match" | "unknown" | "mismatch" }[] = [];
  for (const step of steps) {
    if (step.provider !== "anthropic" || step.tool_name !== "Bash") continue;
    if (step.session_id === child.session.id || copies.has(step.session_id)) continue;
    if (!containsStart(step, child.start, LINK_SKEW_MS)) continue;
    if (!invokesCli(stepCommand(step.input_preview), [cli])) continue;
    const parent = sessions.get(step.session_id);
    if (!parent || parent.provider !== "anthropic") continue;
    const parentCwd = parent.cwd.trim();
    let kind: "match" | "unknown" | "mismatch" = "mismatch";
    if (!cwd || !parentCwd) kind = "unknown";
    else if (parentCwd === cwd) kind = "match";
    classified.push({ step, kind });
  }
  const matches = classified.filter(row => row.kind === "match");
  if (matches.length) {
    const sessionIds = new Set(matches.map(row => row.step.session_id));
    if (sessionIds.size === 1) {
      const parentId = [...sessionIds][0];
      if (!parentId) return null;
      return place(child, {
        launch_method: "exec_child", link_quality: "strong",
        link_parent_session_id: parentId, link_parent_agent_id: null,
      }, steps, sessions);
    }
    const picked = latestStep(matches.map(row => row.step));
    return picked ? guessFrom(picked) : null;
  }
  const picked = latestStep(classified.filter(row => row.kind === "unknown").map(row => row.step));
  return picked ? guessFrom(picked) : null;
}

function oneSided(child: Child, steps: Step[], copies: Set<string>): Proposal | null {
  const terminal = child.session.observations[0]?.hc_terminal_id;
  if (!terminal) return null;
  const hits = steps.filter(step => step.session_id !== child.session.id && !copies.has(step.session_id)
    && containsStart(step, child.start, HERDR_BOOT_MS)
    && mentions(step.input_preview, HERDR_WORDS)
    && (mentions(step.input_preview, [terminal]) || mentions(step.result_preview, [terminal])));
  const sessionIds = new Set(hits.map(step => step.session_id));
  if (sessionIds.size !== 1) return null;
  const parentId = [...sessionIds][0];
  if (!parentId) return null;
  const agents = new Set(hits.filter(step => step.source_ref).map(step => step.agent_id));
  return {
    launch_method: "herdr_child", link_quality: "strong", link_parent_session_id: parentId,
    link_parent_agent_id: agents.size === 1 ? [...agents][0] ?? null : null,
  };
}

function childNeedsSteps(child: Child, proposal: Proposal | null): boolean {
  if (proposal) {
    const same = child.agent.link_parent_session_id === proposal.link_parent_session_id;
    return !(same && child.agent.link_parent_agent_id !== null);
  }
  return fallbackEligible(child) || Boolean(child.session.observations[0]?.hc_terminal_id);
}

function stillUnplaced(child: Child, proposal: Proposal | null): boolean {
  if (child.agent.link_parent_agent_id === null) return true;
  return proposal !== null && proposal.link_parent_session_id !== child.agent.link_parent_session_id;
}

function readSteps(db: ReturnType<typeof getDb>, group: Child[]): Step[] {
  if (!group.length) return [];
  let minT = Infinity;
  let maxT = -Infinity;
  for (const child of group) {
    minT = Math.min(minT, child.start);
    maxT = Math.max(maxT, child.start);
  }
  return db.prepare(`SELECT provider, session_id, agent_id, tool_name, started_at, ended_at, outcome,
      input_preview, result_preview, source_ref
    FROM tool_steps
    WHERE machine_id = ?
      AND started_at IS NOT NULL
      AND started_at <= ?
      AND (ended_at >= ? OR (ended_at IS NULL AND outcome IN ('running', 'unknown') AND started_at >= ?))`)
    .all(LOCAL_MACHINE_ID, maxT + LINK_SKEW_MS, minT - HERDR_BOOT_MS, minT - OPEN_STEP_MAX_MS) as Step[];
}

const LAUNCH_FILE_MAX_BYTES = 256 * 1024;
const HEX16 = /^[0-9a-f]{16}$/;

export function readAntigravityLaunches(): Record<string, LaunchInfo> {
  let raw: string | null;
  try {
    raw = readBoundedSnapshot(
      join(antigravityUsageDirectory(), "launches.json"),
      LAUNCH_FILE_MAX_BYTES,
      "Unreadable Antigravity launches",
    );
  } catch {
    // Oversized or otherwise unreadable. A bad snapshot must not fail the tick.
    return {};
  }
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isObject(parsed) || parsed.version !== 1 || !isObject(parsed.sessions)) return {};
  const launches: Record<string, LaunchInfo> = {};
  for (const [id16, entry] of Object.entries(parsed.sessions)) {
    if (!HEX16.test(id16)) continue;
    const launch = sanitizeLaunch(entry);
    if (launch) launches[id16] = launch;
  }
  return launches;
}

// The file persists, so a session that is not here yet is retried next tick instead of parked.
function recordPresentAntigravityLaunches(): void {
  for (const [id16, launch] of Object.entries(readAntigravityLaunches())) {
    const sessionId = `agy:${id16}`;
    const session = getSession(sessionId, LOCAL_MACHINE_ID);
    if (!session || session.provider !== "google") continue;
    if (sanitizeLaunch(parseMetadata(session.metadata).launch)) continue;
    recordLaunch("google", sessionId, launch, LOCAL_MACHINE_ID);
  }
}

export function runLinker(nowMs: number): number {
  const db = getDb();
  drainPendingLaunches(nowMs, LOCAL_MACHINE_ID);
  recordPresentAntigravityLaunches();
  const roster = grokHookSessionIds();
  return db.transaction(() => {
    const rows = db.prepare(`SELECT id, provider, started_at, updated_at, ended_at, status, cwd, entrypoint, metadata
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
    const pending: { child: Child; proposal: Proposal | null }[] = [];
    for (const child of children) {
      const terminal = child.session.observations[0]?.hc_terminal_id;
      if (terminal) setAgentFields(child.agent.id, { herdr_terminal: terminal }, LOCAL_MACHINE_ID);
      pending.push({ child, proposal: propose(child, parents) });
    }
    // One bounded read. Children that still lack an agent, a child whose parent session is
    // about to change, and a guess that a later step can still outrank.
    const needingSteps = pending.filter(item => {
      if (!childNeedsSteps(item.child, item.proposal)) return false;
      if (stillUnplaced(item.child, item.proposal)) return true;
      const quality = item.child.agent.link_quality;
      return quality === null || quality === "guess";
    });
    const steps = readSteps(db, needingSteps.map(item => item.child));
    let written = 0;
    for (const item of pending) {
      const proposal = item.proposal
        ? place(item.child, item.proposal, steps, sessions)
        : fallbackPropose(item.child, steps, copies, sessions) ?? oneSided(item.child, steps, copies);
      if (proposal && applyProposal(item.child.agent, proposal, mains)) written++;
    }
    return written;
  }).immediate();
}

// One scheduler per process, including when instrumentation and another bundle load separate copies.
const linkerKey = Symbol.for("llm-usage-tracker.linker");
const linkerGlobals = globalThis as typeof globalThis & Record<symbol, (() => void) | undefined>;

export function startLinker(opts?: {
  intervalMs?: number;
  firstDelayMs?: number;
  run?: (nowMs: number) => number;
}): () => void {
  const existing = linkerGlobals[linkerKey];
  if (existing) return existing;

  const intervalMs = opts?.intervalMs ?? 60_000;
  const firstDelayMs = opts?.firstDelayMs ?? 15_000;
  const run = opts?.run ?? runLinker;
  const tick = (): void => {
    try {
      run(Date.now());
    } catch (error) {
      console.error("[linker]", error);
    }
  };

  let interval: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  const first = setTimeout(() => {
    tick();
    if (stopped) return;
    interval = setInterval(tick, intervalMs);
    interval.unref?.();
  }, firstDelayMs);
  first.unref?.();
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearTimeout(first);
    if (interval) clearInterval(interval);
    if (linkerGlobals[linkerKey] === stop) delete linkerGlobals[linkerKey];
  };
  linkerGlobals[linkerKey] = stop;
  return stop;
}
