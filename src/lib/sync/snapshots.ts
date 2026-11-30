import { createHash } from "node:crypto";
import { listMachineSnapshots } from "@/lib/db";
import { loadGrokSessions, type GrokSessionInput } from "@/lib/analytics/grok-sessions";
import type { ProviderActivityRow } from "@/lib/analytics/provider-activity";
import type { SessionSource, SessionDay, SessionModel, SessionTool } from "@/lib/analytics/session-types";
import { normalizeAntigravityAnalytics, readAntigravityAnalytics, type AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import { readInvocations, type AntigravityInvocation } from "@/lib/providers/antigravity-invocations";
import { readGrokUsageRaw } from "@/lib/providers/grok-client";
import { readAntigravityUsage } from "@/lib/providers/antigravity-client";
import type { SnapshotKind } from "@/types";
import { SNAPSHOT_MAX_BYTES, type SyncSnapshot } from "./types";

const HOUR_MS = 3_600_000;

function attempt<T>(read: () => T, label: string, warnings: string[]): T | null {
  try { return read(); } catch { warnings.push(`${label} snapshot is unreadable`); return null; }
}

export function fitSnapshot(kind: SnapshotKind, payload: unknown, now: number): { snapshot: SyncSnapshot | null; warning: string | null } {
  try {
    const serialized = JSON.stringify(payload);
    if (serialized !== undefined && Buffer.byteLength(serialized, "utf8") <= SNAPSHOT_MAX_BYTES) {
      return { snapshot: { kind, generated_at: now, payload }, warning: null };
    }
    return { snapshot: null, warning: serialized === undefined ? `${kind} snapshot is unreadable` : `${kind} snapshot exceeds 4 MiB` };
  } catch { return { snapshot: null, warning: `${kind} snapshot is unreadable` }; }
}

/** Collect only sanitized file-reader output; absent sources send nothing. */
export function buildSnapshots(now = Date.now()): { snapshots: SyncSnapshot[]; warnings: string[] } {
  const snapshots: SyncSnapshot[] = [];
  const warnings: string[] = [];
  const add = (kind: SnapshotKind, payload: unknown) => {
    const result = fitSnapshot(kind, payload, now);
    if (result.snapshot) snapshots.push(result.snapshot);
    if (result.warning) warnings.push(result.warning);
  };
  const grok = attempt(loadGrokSessions, "grok_sessions", warnings);
  if (grok !== null) add("grok_sessions", grok);
  const analytics = attempt(readAntigravityAnalytics, "antigravity analytics", warnings);
  const invocations = attempt(readInvocations, "antigravity invocations", warnings);
  if (analytics !== null || invocations !== null) add("antigravity", { analytics, invocations });
  const grokUsage = attempt(readGrokUsageRaw, "grok_usage", warnings);
  if (grokUsage !== null) add("grok_usage", grokUsage);
  const antigravityUsage = attempt(readAntigravityUsage, "antigravity_usage", warnings);
  if (antigravityUsage !== null) add("antigravity_usage", antigravityUsage);
  return { snapshots, warnings };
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

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const nullableFinite = (value: unknown) => value === null || finite(value);

function validGrokInput(value: unknown): value is GrokSessionInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  if (typeof input.key !== "string" || !nullableFinite(input.startedAt) || !nullableFinite(input.lastActivityAt) || typeof input.headless !== "boolean") return false;
  if (input.turns !== null && (!Array.isArray(input.turns) || !input.turns.every((turn: unknown) => {
    if (!turn || typeof turn !== "object" || Array.isArray(turn)) return false;
    const t = turn as Record<string, unknown>;
    return finite(t.at) && finite(t.input) && finite(t.output) && finite(t.reportedInput) && Array.isArray(t.models) && t.models.every((model: unknown) => {
      if (!model || typeof model !== "object" || Array.isArray(model)) return false;
      const m = model as Record<string, unknown>;
      return typeof m.model === "string" && finite(m.input) && finite(m.output) && finite(m.cacheRead) && nullableFinite(m.cacheWrite) && nullableFinite(m.calls);
    });
  }))) return false;
  return input.tools === null || Array.isArray(input.tools) && input.tools.every((marker: unknown) => {
    if (!marker || typeof marker !== "object" || Array.isArray(marker)) return false;
    const t = marker as Record<string, unknown>;
    return finite(t.at) && ["call", "success", "error", "other"].includes(t.kind as string) && typeof t.name === "string" && nullableFinite(t.durationMs);
  });
}

/** The DB machine id is authoritative; a bad machine is skipped as one unit. */
export function remoteGrokInputs(machine?: string): GrokSessionInput[] {
  return listMachineSnapshots("grok_sessions", machine).flatMap(row => {
    if (!Array.isArray(row.payload) || !row.payload.every(validGrokInput)) return [];
    return row.payload.map(item => ({ ...item, machine: row.machine_id, key: `${row.machine_id}:${item.key}` }));
  });
}

export interface RemoteAntigravity {
  machine: string;
  analytics: AntigravityAnalytics | null;
  invocations: AntigravityInvocation[] | null;
}

export function remoteAntigravity(machine?: string): RemoteAntigravity[] {
  return listMachineSnapshots("antigravity", machine).flatMap(row => {
    try {
      const payload = row.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
      const value = payload as Record<string, unknown>;
      if (value.analytics === undefined || value.invocations === undefined) return [];
      const analytics = value.analytics === null ? null : normalizeAntigravityAnalytics(value.analytics);
      if (value.analytics && typeof value.analytics === "object") {
        const raw = value.analytics as Record<string, unknown>;
        if (raw.cli !== null && analytics?.cli === null || raw.history !== null && analytics?.history === null) return [];
      }
      if (value.invocations !== null && (!Array.isArray(value.invocations) || value.invocations.length > 100 || !value.invocations.every((entry: unknown) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
        const call = entry as Record<string, unknown>;
        return (call.model === null || typeof call.model === "string") && typeof call.completedAt === "string" && Number.isFinite(Date.parse(call.completedAt)) && finite(call.durationMs);
      }))) return [];
      const invocations = value.invocations as AntigravityInvocation[] | null;
      return analytics === null && invocations === null ? [] : [{ machine: row.machine_id, analytics, invocations }];
    } catch { return []; }
  });
}

const addNullable = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : a + b;

interface DerivedCounts { toolSuccessPercent: number; avgSessionMs: number }
const activityCounts = new WeakMap<ProviderActivityRow, DerivedCounts>();
function mergeDerived(a: number | null, b: number | null, countA: number, countB: number) {
  const count = countA + countB;
  return { value: count === 1 ? a ?? b : null, count };
}

export function mergeActivityRows(a: ProviderActivityRow, b: ProviderActivityRow): ProviderActivityRow {
  const percent = mergeDerived(a.toolSuccessPercent, b.toolSuccessPercent,
    activityCounts.get(a)?.toolSuccessPercent ?? Number(a.toolSuccessPercent !== null),
    activityCounts.get(b)?.toolSuccessPercent ?? Number(b.toolSuccessPercent !== null));
  const duration = mergeDerived(a.avgSessionMs, b.avgSessionMs,
    activityCounts.get(a)?.avgSessionMs ?? Number(a.avgSessionMs !== null),
    activityCounts.get(b)?.avgSessionMs ?? Number(b.avgSessionMs !== null));
  const merged: ProviderActivityRow = {
    sessions: addNullable(a.sessions, b.sessions),
    inputTokens: addNullable(a.inputTokens, b.inputTokens),
    outputTokens: addNullable(a.outputTokens, b.outputTokens),
    costUsd: addNullable(a.costUsd, b.costUsd),
    toolCalls: addNullable(a.toolCalls, b.toolCalls),
    toolSuccessPercent: percent.value,
    avgSessionMs: duration.value,
    topModel: a.topModel ?? b.topModel,
  };
  activityCounts.set(merged, { toolSuccessPercent: percent.count, avgSessionMs: duration.count });
  return merged;
}

interface ModelDerivedCounts { medianMs: number; p95Ms: number }
const modelCounts = new WeakMap<SessionModel, ModelDerivedCounts>();
const toolCounts = new WeakMap<SessionTool, number>();
const completeOutcomes = new WeakMap<SessionSource, boolean>();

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
  const models = keyed<SessionModel>(a.models, b.models, model => model.model, (x, y) => {
    const median = mergeDerived(x.medianMs, y.medianMs, modelCounts.get(x)?.medianMs ?? Number(x.medianMs !== null), modelCounts.get(y)?.medianMs ?? Number(y.medianMs !== null));
    const p95 = mergeDerived(x.p95Ms, y.p95Ms, modelCounts.get(x)?.p95Ms ?? Number(x.p95Ms !== null), modelCounts.get(y)?.p95Ms ?? Number(y.p95Ms !== null));
    const merged: SessionModel = ({
    model: x.model,
    input: addNullable(x.input, y.input), output: addNullable(x.output, y.output), calls: addNullable(x.calls, y.calls),
    medianMs: median.value, p95Ms: p95.value,
    ...(x.cacheRead !== undefined || y.cacheRead !== undefined ? { cacheRead: addNullable(x.cacheRead ?? null, y.cacheRead ?? null) } : {}),
    ...(x.cacheWrite !== undefined || y.cacheWrite !== undefined ? { cacheWrite: addNullable(x.cacheWrite ?? null, y.cacheWrite ?? null) } : {}),
    ...(x.cost !== undefined || y.cost !== undefined ? { cost: addNullable(x.cost ?? null, y.cost ?? null) } : {}),
    ...(x.daily || y.daily ? { daily: keyed(x.daily ?? [], y.daily ?? [], day => day.date, (p, q) => ({ date: p.date, input: p.input + q.input, output: p.output + q.output })).sort((p, q) => p.date.localeCompare(q.date)) } : {}),
    });
    modelCounts.set(merged, { medianMs: median.count, p95Ms: p95.count });
    return merged;
  });
  const tools = keyed<SessionTool>(a.tools, b.tools, tool => tool.name, (x, y) => {
    const average = mergeDerived(x.averageMs, y.averageMs, toolCounts.get(x) ?? Number(x.averageMs !== null), toolCounts.get(y) ?? Number(y.averageMs !== null));
    const merged: SessionTool = ({
    name: x.name, calls: x.calls + y.calls, success: addNullable(x.success, y.success), failed: addNullable(x.failed, y.failed),
    averageMs: average.value,
    });
    toolCounts.set(merged, average.count);
    return merged;
  });
  const outcomes = a.outcomes || b.outcomes ? {
    successful: (a.outcomes?.successful ?? 0) + (b.outcomes?.successful ?? 0),
    total: (a.outcomes?.total ?? 0) + (b.outcomes?.total ?? 0),
  } : undefined;
  const activity = mergeActivityRows(a.activity, b.activity);
  const outcomesComplete = (completeOutcomes.get(a) ?? (a.activity.toolSuccessPercent === null || !!a.outcomes)) &&
    (completeOutcomes.get(b) ?? (b.activity.toolSuccessPercent === null || !!b.outcomes));
  if (outcomesComplete && outcomes?.total) activity.toolSuccessPercent = 100 * outcomes.successful / outcomes.total;
  if (models.length) {
    const top = [...models].sort((x, y) => ((y.input ?? 0) + (y.output ?? 0)) - ((x.input ?? 0) + (x.output ?? 0)) || x.model.localeCompare(y.model))[0];
    if ((top.input ?? 0) + (top.output ?? 0) > 0) activity.topModel = top.model;
  }
  const merged = { provider: a.provider, activity, days, models, tools, records: [...a.records, ...b.records], recordCount: a.recordCount + b.recordCount, ...(outcomes && { outcomes }) };
  completeOutcomes.set(merged, outcomesComplete);
  return merged;
}
