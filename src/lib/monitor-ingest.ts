import type Database from "better-sqlite3";
import {
  createAgent,
  createEvent,
  completeSessionAgents,
  ensureAgent,
  ensureSession,
  getAgent,
  getDb,
  getMainAgent,
  getWorkingSubagents,
  hasEventSource,
  rollupDailyUsage,
  updateAgent,
  updateSession,
} from "@/lib/db";
import { broadcastEvent } from "@/lib/ws";
import { LOCAL_MACHINE, type MachineCtx } from "@/lib/machine";
import { isDbProvider } from "@/lib/provider-param";
import { claudeTranscriptSession } from "@/lib/telemetry/claude-calls";
import { recordHookStep } from "@/lib/telemetry/claude-ingest";
import { setAgentLink } from "@/lib/telemetry/store";
import type { AgentEvent, DbProvider } from "@/types";

/**
 * One agent-monitor event, in the shape both ingest paths speak.
 *
 * `POST /api/monitor/events` (local hooks, unauthenticated) and
 * `POST /api/ingest/v1` (authenticated, batched, from a remote edge) apply the
 * *same* lifecycle semantics — session start/end, agent auto-registration,
 * subagent routing, status transitions. The only differences are which machine
 * the rows are stamped with and whether an idempotency key is supplied, so the
 * semantics live here rather than being copy-pasted into the hub route.
 */
export interface MonitorEventInput {
  agent_id: string;
  event_type: string;
  session_id?: string | null;
  tool_name?: string | null;
  summary?: string | null;
  content?: string | null;
  files_affected?: string[] | string | null;
  agent_project?: string | null;
  agent_entrypoint?: string | null;
  agent_cwd?: string | null;
  provider?: DbProvider;
  /** Epoch ms from the edge; defaults to now for the local path. */
  timestamp?: number | null;
  /** Stable idempotency key. Required by the hub, absent for local hooks. */
  source_id?: string | null;
  /** Claude hook: the event's tool use id. On `subagent_start` it names the subagent exactly. */
  tool_use_id?: string | null;
  /** Claude hook: the session's main transcript path on the hook's host. Proves Claude origin. */
  transcript_path?: string | null;
  /** Claude hook: the transcript agent id of the subagent the hook fired in; absent in the main agent. */
  caller_agent_id?: string | null;
  /** Claude hook, `tool_result` only: "cancelled" when the tool was interrupted. */
  tool_outcome?: string | null;
}

export interface ProcessResult {
  /** Null when the event was a replay of an already-recorded source_id. */
  event: AgentEvent | null;
  duplicate: boolean;
}

export interface ProcessOptions {
  machine?: MachineCtx;
}

/** Validate the two fields every path requires. Returns null when input is fine. */
export function validateEventInput(input: Partial<MonitorEventInput>): string | null {
  if (typeof input.agent_id !== "string" || !input.agent_id) return "agent_id is required";
  if (typeof input.event_type !== "string" || !input.event_type) return "event_type is required";
  return null;
}

const CLAUDE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** `value` when it is a Claude id (tool use id or transcript agent id), else null. */
function claudeId(value: unknown): string | null {
  return typeof value === "string" && CLAUDE_ID_RE.test(value) ? value : null;
}

/** Skill name from a Skill tool's input JSON. A cut or unparseable input is null; the step is still written. */
function hookSkill(toolName: string | null | undefined, content: string | null | undefined): string | null {
  if (toolName !== "Skill" || typeof content !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const skill = (parsed as { skill?: unknown }).skill;
    return typeof skill === "string" && skill.length > 0 ? skill : null;
  } catch {
    return null;
  }
}

/** `files_affected` as the JSON string[] the step column stores, or null when there are none. */
function hookFiles(value: MonitorEventInput["files_affected"]): string | null {
  if (!Array.isArray(value)) return null;
  const files = value.filter((item): item is string => typeof item === "string" && item.length > 0);
  return files.length > 0 ? JSON.stringify(files) : null;
}

const callerStatements = new WeakMap<Database.Database, Database.Statement>();

/** The agent of `sessionId` whose transcript is `agent-<transcriptAgentId>.jsonl`, once the reader has seen it. */
function findTranscriptAgent(machineId: string, sessionId: string, transcriptAgentId: string): string | null {
  const d = getDb();
  let statement = callerStatements.get(d);
  if (!statement) {
    statement = d.prepare("SELECT id FROM agents WHERE machine_id = ? AND session_id = ? AND transcript_agent_id = ?");
    callerStatements.set(d, statement);
  }
  const row = statement.get(machineId, sessionId, transcriptAgentId) as { id: string } | undefined;
  return row?.id ?? null;
}

let lastRollup = 0;

/** Daily rollup, at most once per 60s across every ingest path. */
export function maybeRollupDaily(nowMs = Date.now()): void {
  if (nowMs - lastRollup <= 60_000) return;
  lastRollup = nowMs;
  try { rollupDailyUsage(); } catch { /* ignore rollup errors */ }
}

export function processMonitorEvent(input: MonitorEventInput, opts: ProcessOptions = {}): ProcessResult {
  const machine = opts.machine ?? LOCAL_MACHINE;
  // Never trust an inbound provider string: it lands in a column the whole
  // analytics layer filters on.
  const provider = isDbProvider(input.provider) ? input.provider : "anthropic";
  const sourceId = input.source_id ?? null;
  const {
    agent_id, event_type, tool_name, summary, content,
    files_affected, agent_project, agent_entrypoint, agent_cwd,
  } = input;

  // Replay check comes first, so a retried batch doesn't re-run the side
  // effects below — subagent_start in particular mints a brand-new agent row
  // every time it runs.
  if (sourceId !== null && hasEventSource(machine.id, sourceId)) {
    return { event: null, duplicate: true };
  }

  const sid = input.session_id || agent_id;
  const ts = typeof input.timestamp === "number" && Number.isFinite(input.timestamp)
    ? input.timestamp
    : Date.now();

  // Claude-specific ids are honoured only for a verified Claude hook: no other
  // provider named, and a transcript_path that is this session's main
  // transcript inside the Claude projects dir. A Grok copy of the hook posts
  // without a provider, so the path is what tells them apart.
  const fromClaude = provider === "anthropic"
    && (input.provider == null || input.provider === "anthropic")
    && typeof sid === "string" && claudeTranscriptSession(input.transcript_path) === sid.toLowerCase();
  const toolUseId = fromClaude ? claudeId(input.tool_use_id) : null;
  const callerAgentId = fromClaude ? claudeId(input.caller_agent_id) : null;

  // --- Handle session lifecycle events ---
  if (event_type === "session_start") {
    const session = ensureSession(sid, agent_project ?? undefined, agent_cwd ?? undefined, agent_entrypoint ?? undefined, machine, provider);
    broadcastEvent({ type: "session_created", data: session });

    // Also ensure the main agent exists
    const agent = ensureAgent(agent_id, sid, agent_project ?? undefined, agent_entrypoint ?? undefined, machine, provider);
    if (agent.created_at === agent.started_at) {
      broadcastEvent({ type: "agent_created", data: agent });
    }
  } else if (event_type === "session_end") {
    // Mark session completed
    const session = updateSession(sid, { status: "completed", ended_at: Date.now() }, machine.id);
    if (session) broadcastEvent({ type: "session_updated", data: session });

    // Complete all running agents in this session
    completeSessionAgents(sid, machine.id);

    // Update the main agent status
    const mainAgent = getMainAgent(sid, machine.id);
    if (mainAgent) {
      const updated = updateAgent(mainAgent.id, { status: "completed", ended_at: Date.now(), current_tool: null }, machine.id);
      if (updated) broadcastEvent({ type: "agent_updated", data: updated });
    }
  } else {
    // For all other events, ensure session and agent exist
    ensureSession(sid, agent_project ?? undefined, agent_cwd ?? undefined, agent_entrypoint ?? undefined, machine, provider);
    const agent = ensureAgent(agent_id, sid, agent_project ?? undefined, agent_entrypoint ?? undefined, machine, provider);
    if (agent.created_at === agent.started_at) {
      broadcastEvent({ type: "agent_created", data: agent });
    }
  }

  // --- Route events to the correct agent ---
  // When there are working subagents and the event came from the session's main agent,
  // attribute tool_call/tool_result events to the most recent working subagent.
  // Note: stop events are NOT routed — Stop means the main agent paused, not a subagent.
  let effectiveAgentId = agent_id;
  if (
    (event_type === "tool_call" || event_type === "tool_result") &&
    tool_name !== "Agent" && tool_name !== "Task" // Agent (formerly Task) tool calls belong to the parent
  ) {
    const mainAgent = getMainAgent(sid, machine.id);
    if (mainAgent && mainAgent.id === agent_id) {
      const workingSubs = getWorkingSubagents(sid, machine.id);
      if (workingSubs.length > 0) {
        // Route to the most recently created working subagent
        effectiveAgentId = workingSubs[workingSubs.length - 1].id;
      }
    }
  }

  // --- Handle agent status transitions based on event type ---
  if (event_type === "tool_call") {
    // Agent is working on a tool
    const updated = updateAgent(effectiveAgentId, { status: "working", current_tool: tool_name || null }, machine.id);
    if (updated) broadcastEvent({ type: "agent_updated", data: updated });
  } else if (event_type === "tool_result") {
    // Tool finished — agent still working but clear current_tool
    const updated = updateAgent(effectiveAgentId, { status: "working", current_tool: null }, machine.id);
    if (updated) broadcastEvent({ type: "agent_updated", data: updated });
  } else if (event_type === "stop") {
    // Agent stopped (waiting for input or done)
    const updated = updateAgent(effectiveAgentId, { status: "idle", current_tool: null }, machine.id);
    if (updated) broadcastEvent({ type: "agent_updated", data: updated });
  } else if (event_type === "subagent_start") {
    // A subagent was spawned — create a child agent record
    // Parse subagent info from summary
    let subType = "agent";
    let subDesc = summary || "";
    if (typeof content === "string") {
      try {
        const toolInput = JSON.parse(content);
        subType = toolInput.subagent_type || "agent";
        subDesc = toolInput.description || toolInput.prompt?.substring(0, 100) || subDesc;
      } catch { /* use defaults */ }
    }

    // A verified Claude hook names the subagent after its launching tool use,
    // the same id the transcript reader gives it, so a replayed hook or the
    // reader finds the row instead of minting another. An existing row is left
    // alone: the transcript's link may already be more precise.
    const subagentId = toolUseId ? `${sid}:sub:${toolUseId}` : `${agent_id}:sub:${Date.now()}`;
    if (!toolUseId || !getAgent(subagentId, machine.id)) {
      // Launched inside a subagent the reader already knows: that is the parent.
      // Launched inside one it has not read yet: park under the main agent
      // (agent_id, which a Claude hook sets to the session id) and claim no
      // parent agent until the transcript says which.
      const callerId = toolUseId && callerAgentId ? findTranscriptAgent(machine.id, sid, callerAgentId) : null;
      let subagent = createAgent({
        id: subagentId,
        session_id: sid,
        parent_agent_id: callerId ?? agent_id,
        type: "subagent",
        subagent_type: subType,
        description: subDesc,
        status: "working",
        current_tool: null,
        started_at: Date.now(),
        ended_at: null,
        metadata: JSON.stringify({ subagent_type: subType }),
      }, machine.id);
      if (toolUseId) {
        setAgentLink(subagentId, {
          launch_method: "agent_tool",
          link_quality: "exact",
          link_parent_session_id: sid,
          link_parent_agent_id: callerAgentId ? callerId : agent_id,
        }, machine.id);
        subagent = getAgent(subagentId, machine.id) ?? subagent;
      }
      broadcastEvent({ type: "agent_created", data: subagent });
    }
  } else if (event_type === "subagent_stop") {
    // A subagent finished — find and complete the most recent working subagent
    const workingSubs = getWorkingSubagents(sid, machine.id);
    if (workingSubs.length > 0) {
      const sub = workingSubs[workingSubs.length - 1]; // most recent
      const updated = updateAgent(sub.id, { status: "completed", ended_at: Date.now(), current_tool: null }, machine.id);
      if (updated) broadcastEvent({ type: "agent_updated", data: updated });
    }
  }

  // A verified Claude hook with an accepted tool_use id writes the step now, so the
  // row shows before the transcript is read. The transcript merges into the same id.
  // A step failure must not fail the hook POST.
  if (toolUseId && (event_type === "tool_call" || event_type === "subagent_start" || event_type === "tool_result")) {
    try {
      const start = event_type !== "tool_result";
      const toolOutcome = input.tool_outcome === "cancelled" || input.tool_outcome === "error" ? input.tool_outcome : undefined;
      recordHookStep({
        kind: start ? "start" : "end",
        stepId: toolUseId,
        sessionId: sid,
        agentId: event_type === "subagent_start" ? agent_id : effectiveAgentId,
        toolName: tool_name ?? "",
        at: ts,
        content: typeof content === "string" && content.length > 0 ? content : null,
        filesAffected: hookFiles(files_affected),
        childAgentId: event_type === "subagent_start" ? `${sid}:sub:${toolUseId}` : null,
        skill: start ? hookSkill(tool_name, typeof content === "string" ? content : null) : null,
        ...(start || toolOutcome === undefined ? {} : { outcome: toolOutcome }),
      }, machine.id);
    } catch { /* the raw event below is still recorded */ }
  }

  // --- Record the event ---
  const event = createEvent({
    agent_id: effectiveAgentId,
    session_id: sid,
    event_type: event_type as AgentEvent["event_type"],
    tool_name: tool_name || null,
    summary: summary || null,
    content: content || null,
    files_affected: Array.isArray(files_affected) ? JSON.stringify(files_affected) : (files_affected || null),
    timestamp: ts,
  }, provider, sourceId, machine.id);

  // A racing duplicate (two retries in flight at once) loses the OR IGNORE and
  // must not be broadcast or counted as accepted.
  if (!event.inserted && sourceId !== null) {
    return { event: null, duplicate: true };
  }

  broadcastEvent({ type: "event_created", data: event });
  return { event, duplicate: false };
}
