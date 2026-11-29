import { getDb, listAgents, listRecentEvents, listSessions } from "@/lib/db";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import type { DbProvider } from "@/types";
import { readAntigravityLive } from "./antigravity-live";
import { grokHookScope } from "./grok-hook-scope";
import { readGrokLive } from "./grok-live";
import { MONITOR_PROVIDERS, type FrontierCall, type FrontierSource, type LocalProvider, type MonitorEvent,
  type MonitorFeed, type MonitorFilter, type MonitorProvider, type MonitorSnapshot } from "./frontier-types";

const LIVE_FEED_LIMIT = 100;

function emptyFeed(provider: MonitorProvider, state: MonitorFeed["state"]): MonitorFeed {
  return { provider, state, lastSeenAt: null, agents: [], sessions: [], events: [], eventCount: 0 };
}

function databaseFeed(provider: DbProvider, machine?: string): MonitorFeed {
  const db = getDb();
  return db.transaction((): MonitorFeed => {
    const sessions = listSessions(200, provider, machine, true);
    const agents = listAgents({ provider, machine_id: machine, current: true, limit: 200 });
    const events = listRecentEvents(LIVE_FEED_LIMIT, provider, machine, true);
    const scope = machine ? " AND machine_id = ?" : "";
    const grok = grokHookScope(provider, machine);
    const last = sessions[0]?.last_activity ?? (db.prepare(
      `SELECT updated_at FROM sessions s WHERE provider = ?${scope}${grok.sql} ORDER BY updated_at DESC LIMIT 1`
    ).get(provider, ...(machine ? [machine] : []), ...grok.args) as {updated_at: number} | undefined)?.updated_at;
    return {
      provider, state: last !== undefined ? "ready" : "missing", lastSeenAt: last ?? null, sessions, agents,
      events: events.map(event => ({ ...event, content: null })),
      eventCount: sessions.reduce((sum, s) => sum + s.event_count, 0),
    };
  })();
}

function callEventType(provider: LocalProvider, call: FrontierCall): MonitorEvent["event_type"] {
  if (call.kind === "failed") return "error";
  if (call.kind === "cancelled") return "turn_cancelled";
  if (call.kind === "started") return provider === "grok" ? "turn_started" : "model_started";
  if (call.kind === "completed") return provider === "grok" ? "turn_completed" : "model_completed";
  return call.kind;
}

export function localFeed(provider: LocalProvider, source: FrontierSource): MonitorFeed {
  const feed = emptyFeed(provider, source.state);
  const groups = new Map<string, FrontierCall[]>();
  for (const call of source.calls) {
    const id = `${provider}:${call.sessionId}`;
    const group = groups.get(id);
    if (group) group.push(call);
    else groups.set(id, [call]);
    feed.events.push({
      id: `${provider}:${call.id}`, provider, machine_id: LOCAL_MACHINE_ID, session_id: id, agent_id: id,
      event_type: callEventType(provider, call), tool_name: call.tool ?? null, summary: call.model,
      timestamp: call.at, created_at: call.at, source_id: null, content: null, files_affected: null,
    });
  }
  feed.events.sort((a, b) => b.timestamp - a.timestamp);
  feed.eventCount = feed.events.length;
  feed.lastSeenAt = feed.events[0]?.timestamp ?? null;
  for (const [id, group] of groups) {
    // Adapters emit a start only while its turn or invocation is still pending.
    const pending = group.filter(call => call.kind === "started").sort((a, b) => b.at - a.at);
    if (!pending.length) continue;
    const latest = pending[0];
    const label = latest.model ?? (provider === "grok" ? "Grok Build" : "Antigravity invocation");
    const startedAt = Math.min(...pending.map(call => call.startedAt ?? call.at));
    feed.agents.push({ id, session_id: id, provider, machine_id: LOCAL_MACHINE_ID, type: "main",
      status: "working", description: label, started_at: startedAt, created_at: startedAt, ended_at: null,
      current_tool: null, parent_agent_id: null, subagent_type: null, metadata: null });
    feed.sessions.push({ session_id: id, provider, machine_id: LOCAL_MACHINE_ID, machine_label: null,
      project: label, entrypoint: provider === "grok" ? "Grok Build" : "Antigravity",
      first_started: startedAt, last_activity: Math.max(...group.map(call => call.at)),
      status: "active", agent_count: 1, working_count: 1, subagent_count: 0, event_count: group.length, total_cost: 0 });
  }
  feed.events = feed.events.slice(0, LIVE_FEED_LIMIT);
  return feed;
}

export function readMonitorFeed(provider: MonitorProvider, machine?: string, now = Date.now()): MonitorFeed {
  try {
    if (provider === "anthropic" || provider === "openai") return databaseFeed(provider, machine);
    if (machine && machine !== LOCAL_MACHINE_ID) return emptyFeed(provider, "local-only");
    return localFeed(provider, provider === "grok" ? readGrokLive(now) : readAntigravityLive(now));
  } catch {
    return emptyFeed(provider, "error");
  }
}

export function readMonitorSnapshot(scope: MonitorFilter, machine?: string): MonitorSnapshot {
  const observedAt = Date.now();
  const providers = scope === "all" ? MONITOR_PROVIDERS : [scope];
  return { observedAt, feeds: providers.map(p => readMonitorFeed(p, machine, observedAt)) };
}

/** File-backed sources have a live window only. An explicit filter must never fall through to unrelated DB records. */
export function requestedLocalFeed(url: URL, machine?: string): MonitorFeed | undefined {
  const provider = url.searchParams.get("provider");
  if (provider !== "grok" && provider !== "antigravity") return undefined;
  return url.searchParams.get("scope") === "current" ? readMonitorFeed(provider, machine) : emptyFeed(provider, "missing");
}
