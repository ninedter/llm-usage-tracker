import { createHash } from "node:crypto";
import { listMachineSnapshots } from "@/lib/db";
import { loadGrokSessions, type GrokSessionInput } from "@/lib/analytics/grok-sessions";
import type { ProviderActivityRow } from "@/lib/analytics/provider-activity";
import type { SessionSource, SessionDay, SessionModel, SessionTool } from "@/lib/analytics/session-types";
import { readAntigravityAnalytics, type AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import { readInvocations, type AntigravityInvocation } from "@/lib/providers/antigravity-invocations";
import type { SnapshotKind } from "@/types";
import { SNAPSHOT_MAX_BYTES, type SyncSnapshot } from "./types";

const HOUR_MS = 3_600_000;

function attempt<T>(read: () => T): T | null {
  try { return read(); } catch { return null; }
}

/** Collect only sanitized file-reader output; absent or failed sources send nothing. */
export function buildSnapshots(now = Date.now()): SyncSnapshot[] {
  const snapshots: SyncSnapshot[] = [];
  const add = (kind: SnapshotKind, payload: unknown) => {
    try {
      if (Buffer.byteLength(JSON.stringify(payload), "utf8") <= SNAPSHOT_MAX_BYTES) {
        snapshots.push({ kind, generated_at: now, payload });
      }
    } catch { /* An unserializable source is omitted. */ }
  };
  const grok = attempt(loadGrokSessions);
  if (grok?.length) add("grok_sessions", grok);
  const analytics = attempt(readAntigravityAnalytics);
  const invocations = attempt(readInvocations);
  if (analytics !== null || invocations !== null) add("antigravity", { analytics, invocations });
  return snapshots;
}

/** Acknowledgements are recorded only after a successful hub sync. */
export class SnapshotTracker {
  private readonly last = new Map<SnapshotKind, { hash: string; at: number }>();

  private hash(snapshot: SyncSnapshot): string {
    return createHash("sha256").update(JSON.stringify(snapshot.payload)).digest("hex");
  }

  due(snapshot: SyncSnapshot, now: number): boolean {
    const previous = this.last.get(snapshot.kind);
    return !previous || previous.hash !== this.hash(snapshot) || now - previous.at >= HOUR_MS;
  }

  acked(snapshot: SyncSnapshot, now: number): void {
    this.last.set(snapshot.kind, { hash: this.hash(snapshot), at: now });
  }
}

/** The DB machine id is authoritative; payloads cannot claim another machine. */
export function remoteGrokInputs(machine?: string): GrokSessionInput[] {
  return listMachineSnapshots("grok_sessions", machine).flatMap(row =>
    Array.isArray(row.payload)
      ? row.payload.filter((item): item is GrokSessionInput =>
        item !== null && typeof item === "object" && typeof item.key === "string" &&
        (Array.isArray(item.turns) || item.turns === null) &&
        (Array.isArray(item.tools) || item.tools === null))
        .map(item => ({ ...item, machine: row.machine_id, key: `${row.machine_id}:${item.key}` }))
      : []
  );
}

export interface RemoteAntigravity {
  machine: string;
  analytics: AntigravityAnalytics | null;
  invocations: AntigravityInvocation[] | null;
}

export function remoteAntigravity(machine?: string): RemoteAntigravity[] {
  return listMachineSnapshots("antigravity", machine).flatMap(row => {
    const payload = row.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
    const value = payload as Record<string, unknown>;
    const analytics = value.analytics && typeof value.analytics === "object" && !Array.isArray(value.analytics)
      ? value.analytics as AntigravityAnalytics : null;
    const invocations = Array.isArray(value.invocations) ? value.invocations as AntigravityInvocation[] : null;
    return analytics === null && invocations === null ? [] : [{ machine: row.machine_id, analytics, invocations }];
  });
}

const addNullable = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : a + b;

export function mergeActivityRows(a: ProviderActivityRow, b: ProviderActivityRow): ProviderActivityRow {
  return {
    sessions: addNullable(a.sessions, b.sessions),
    inputTokens: addNullable(a.inputTokens, b.inputTokens),
    outputTokens: addNullable(a.outputTokens, b.outputTokens),
    costUsd: addNullable(a.costUsd, b.costUsd),
    toolCalls: addNullable(a.toolCalls, b.toolCalls),
    toolSuccessPercent: addNullable(a.toolSuccessPercent, b.toolSuccessPercent),
    avgSessionMs: addNullable(a.avgSessionMs, b.avgSessionMs),
    topModel: a.topModel ?? b.topModel,
  };
}

function keyed<T>(left: T[], right: T[], key: (value: T) => string, merge: (a: T, b: T) => T): T[] {
  const values = new Map<string, T>();
  for (const item of [...left, ...right]) {
    const id = key(item);
    values.set(id, values.has(id) ? merge(values.get(id)!, item) : item);
  }
  return [...values.values()];
}

export function mergeSessionSources(a: SessionSource, b: SessionSource): SessionSource {
  if (a.provider !== b.provider) throw new Error("Cannot merge different providers");
  const days = keyed<SessionDay>(a.days, b.days, day => day.date, (x, y) => ({
    date: x.date, input: addNullable(x.input, y.input), output: addNullable(x.output, y.output), sessions: addNullable(x.sessions, y.sessions),
  })).sort((x, y) => x.date.localeCompare(y.date));
  const models = keyed<SessionModel>(a.models, b.models, model => model.model, (x, y) => ({
    model: x.model,
    input: addNullable(x.input, y.input), output: addNullable(x.output, y.output), calls: addNullable(x.calls, y.calls),
    medianMs: addNullable(x.medianMs, y.medianMs), p95Ms: addNullable(x.p95Ms, y.p95Ms),
    ...(x.cacheRead !== undefined || y.cacheRead !== undefined ? { cacheRead: addNullable(x.cacheRead ?? null, y.cacheRead ?? null) } : {}),
    ...(x.cacheWrite !== undefined || y.cacheWrite !== undefined ? { cacheWrite: addNullable(x.cacheWrite ?? null, y.cacheWrite ?? null) } : {}),
    ...(x.cost !== undefined || y.cost !== undefined ? { cost: addNullable(x.cost ?? null, y.cost ?? null) } : {}),
    ...(x.daily || y.daily ? { daily: keyed(x.daily ?? [], y.daily ?? [], day => day.date, (p, q) => ({ date: p.date, input: p.input + q.input, output: p.output + q.output })).sort((p, q) => p.date.localeCompare(q.date)) } : {}),
  }));
  const tools = keyed<SessionTool>(a.tools, b.tools, tool => tool.name, (x, y) => ({
    name: x.name, calls: x.calls + y.calls, success: addNullable(x.success, y.success), failed: addNullable(x.failed, y.failed),
    averageMs: addNullable(x.averageMs, y.averageMs),
  }));
  const outcomes = a.outcomes || b.outcomes ? {
    successful: (a.outcomes?.successful ?? 0) + (b.outcomes?.successful ?? 0),
    total: (a.outcomes?.total ?? 0) + (b.outcomes?.total ?? 0),
  } : undefined;
  const activity = mergeActivityRows(a.activity, b.activity);
  if (outcomes?.total) activity.toolSuccessPercent = 100 * outcomes.successful / outcomes.total;
  if (models.length) {
    const top = [...models].sort((x, y) => ((y.input ?? 0) + (y.output ?? 0)) - ((x.input ?? 0) + (x.output ?? 0)) || x.model.localeCompare(y.model))[0];
    if ((top.input ?? 0) + (top.output ?? 0) > 0) activity.topModel = top.model;
  }
  return { provider: a.provider, activity, days, models, tools, records: [...a.records, ...b.records], recordCount: a.recordCount + b.recordCount, ...(outcomes && { outcomes }) };
}
