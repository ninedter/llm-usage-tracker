import { createHash } from "node:crypto";
import { readAntigravityAnalytics, type AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import { readInvocations, type AntigravityInvocation } from "@/lib/providers/antigravity-invocations";
import { invocationTiming } from "@/lib/usage/antigravity";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import { mergeSessionSources, remoteAntigravity } from "@/lib/sync/snapshots";
import { antigravityActivity } from "./provider-activity";
import {
  compareSessionRecords,
  emptySessionSource,
  type SessionDay,
  type SessionModel,
  type SessionQuery,
  type SessionRecord,
  type SessionSource,
} from "./session-types";

/**
 * Antigravity session analysis from the host's sanitized snapshots:
 *
 * - analytics.json (integrations/antigravity/collector.py):
 *   - CLI token daily buckets and per-model attribution, from the statusLine bridge.
 *   - Desktop/IDE/CLI conversation-day activity, from the summary databases.
 * - invocations.json (hooks/antigravity-invocation.py): the latest 100 timed
 *   model calls.
 *
 * Local files and stored collector snapshots are scoped by machine.
 *
 * Range semantics, all on [from, to):
 * - A daily bucket counts when its whole local day is inside the range (its
 *   midnight >= from and the next midnight <= to), the same rule as
 *   antigravityActivity, so days and models add up to the activity row.
 * - A lifetime query (from 0, to after the CLI's last observation) uses the
 *   collector's exact all-time per-model totals, as the activity row does.
 * - A timed call counts when its completion is in [from, to).
 *
 * Unknowns stay null; nothing is filled with 0:
 * - No session starts or session durations exist for Antigravity.
 *   SessionDay.sessions and activity.sessions are always null. The collector's
 *   CLI-sessions-seen count dates a session by first sight, and conversations
 *   active on a day are not starts; that history lives in the conversation_day
 *   records instead.
 * - The hooks report no tokens per call.
 * - Tools and files are not reported.
 */

const UNATTRIBUTED = "Unattributed";
const UNREPORTED_MODEL = "Unreported";

function dayStart(day: string, offsetDays = 0): number {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d + offsetDays).getTime();
}

const wholeDayInRange = (day: string, from: number, to: number) => dayStart(day) >= from && dayStart(day, 1) <= to;

/** One unreadable snapshot must not hide the other. */
function attempt<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

function isLifetime(query: SessionQuery, analytics: AntigravityAnalytics | null): boolean {
  const cli = analytics?.cli;
  return !!cli && query.from === 0 && query.to > Date.parse(cli.lastObservedAt);
}

/** Retained CLI token buckets, ascending. Session starts are unknown, so `sessions` stays null. */
function sessionDays(query: SessionQuery, analytics: AntigravityAnalytics | null): SessionDay[] {
  return (analytics?.cli?.daily ?? [])
    .filter((bucket) => wholeDayInRange(bucket.date, query.from, query.to))
    .map((bucket) => ({ date: bucket.date, input: bucket.inputTokens, output: bucket.outputTokens, sessions: null }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

interface ModelDay { date: string; input: number; output: number }
/** SessionModel plus its optional per-day token history (retained CLI buckets only). */
type ModelRow = SessionModel & { daily?: ModelDay[] };

function inPeriod(calls: AntigravityInvocation[] | null, query: SessionQuery): AntigravityInvocation[] {
  return (calls ?? []).filter((call) => {
    const at = Date.parse(call.completedAt);
    return at >= query.from && at < query.to;
  });
}

/**
 * Token attribution (CLI) and timed calls (hooks), merged only when the model
 * names are identical. Totals follow the activity row's token window; `daily`
 * always comes from the retained CLI day buckets (model or unattributed) inside
 * the range, so a lifetime total can exceed the sum of its retained days.
 */
function sessionModels(query: SessionQuery, analytics: AntigravityAnalytics | null, calls: AntigravityInvocation[]): SessionModel[] {
  const rows = new Map<string, ModelRow>();
  const row = (model: string): ModelRow => rows.get(model) ?? { model, input: null, output: null, calls: null, medianMs: null, p95Ms: null };
  const addTokens = (model: string, input: number, output: number) => {
    const current = row(model);
    rows.set(model, { ...current, input: (current.input ?? 0) + input, output: (current.output ?? 0) + output });
  };
  const addDay = (model: string, date: string, input: number, output: number) => {
    const current = row(model);
    rows.set(model, { ...current, daily: [...(current.daily ?? []), { date, input, output }] });
  };
  const cli = analytics?.cli;
  const lifetime = !!cli && isLifetime(query, analytics);
  if (cli && lifetime) {
    for (const m of cli.byModel) addTokens(m.model, m.inputTokens, m.outputTokens);
    if (cli.unattributed.inputTokens || cli.unattributed.outputTokens) addTokens(UNATTRIBUTED, cli.unattributed.inputTokens, cli.unattributed.outputTokens);
  }
  const buckets = (cli?.daily ?? []).filter((bucket) => wholeDayInRange(bucket.date, query.from, query.to))
    .sort((a, b) => a.date.localeCompare(b.date));
  for (const bucket of buckets) {
    for (const m of bucket.models) {
      if (!lifetime) addTokens(m.model, m.inputTokens, m.outputTokens);
      addDay(m.model, bucket.date, m.inputTokens, m.outputTokens);
    }
    if (bucket.unattributed.inputTokens || bucket.unattributed.outputTokens) {
      if (!lifetime) addTokens(UNATTRIBUTED, bucket.unattributed.inputTokens, bucket.unattributed.outputTokens);
      addDay(UNATTRIBUTED, bucket.date, bucket.unattributed.inputTokens, bucket.unattributed.outputTokens);
    }
  }
  const byModel = new Map<string, AntigravityInvocation[]>();
  for (const call of calls) {
    const model = call.model ?? UNREPORTED_MODEL;
    byModel.set(model, [...(byModel.get(model) ?? []), call]);
  }
  for (const [model, group] of byModel) {
    const timing = invocationTiming(group);
    if (timing) rows.set(model, { ...row(model), calls: timing.calls, medianMs: timing.medianMs, p95Ms: timing.p95Ms });
  }
  const tokens = (m: SessionModel) => (m.input ?? 0) + (m.output ?? 0);
  return [...rows.values()].sort((a, b) => tokens(b) - tokens(a) || (b.calls ?? 0) - (a.calls ?? 0) || a.model.localeCompare(b.model));
}

function callKey(call: AntigravityInvocation, index: number): string {
  // The snapshot has no call id; completion time, duration and model identify a call stably.
  const digest = createHash("sha256").update(`${call.completedAt}\0${call.durationMs}\0${call.model ?? ""}`).digest("hex").slice(0, 16);
  return `antigravity:call:${digest}:${index}`;
}

function plural(n: number, word: string): string {
  return `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
}

/** Timed model calls and recorded conversation days. Distinct kinds, no invented starts or durations. */
function sessionRecords(query: SessionQuery, analytics: AntigravityAnalytics | null, calls: AntigravityInvocation[], machine: string): SessionRecord[] {
  const records: SessionRecord[] = [];
  // Identical calls (same completion, duration and model) get distinct keys by occurrence.
  const seen = new Map<string, number>();
  for (const call of calls) {
    const base = `${call.completedAt}\0${call.durationMs}\0${call.model ?? ""}`;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    records.push({
      key: callKey(call, occurrence), at: Date.parse(call.completedAt), kind: "model_call",
      label: call.model ?? "Model call (model not reported)",
      input: null, output: null, durationMs: call.durationMs, tools: null, status: "completed",
      machine, detail: "Timed between Antigravity's before-call and after-call hooks",
    });
  }
  for (const bucket of analytics?.history?.daily ?? []) {
    if (!wholeDayInRange(bucket.date, query.from, query.to)) continue;
    const steps = [
      bucket.observedSteps ? `${plural(bucket.observedSteps, "observed step")}` : null,
      bucket.baselineSteps ? `${plural(bucket.baselineSteps, "baseline step")} (before tracking, dated by last activity)` : null,
    ].filter(Boolean).join(" · ");
    records.push({
      key: `antigravity:conversations:${bucket.date}`, at: dayStart(bucket.date), kind: "conversation_day",
      label: `${plural(bucket.activeConversations, "conversation")} active on ${bucket.date}`,
      input: null, output: null, durationMs: null, tools: null, status: null,
      machine, detail: steps || undefined,
    });
  }
  return records;
}

export function readAntigravitySessionSource(query: SessionQuery): SessionSource {
  const needsCalls = query.tab === "insights" || query.tab === "models" || query.tab === "sessions";
  const sources: SessionSource[] = [];
  const combinedModels = new Map<string, number>();
  const combinedCalls: AntigravityInvocation[] = [];
  const include = (analytics: AntigravityAnalytics | null, calls: AntigravityInvocation[] | null, machine: string) => {
    try {
      const source = readAntigravitySessionSourceFrom(analytics, calls, query, machine);
      antigravityActivity({ from: query.from, to: query.to }, analytics, combinedModels);
      sources.push(source);
      if (calls) combinedCalls.push(...inPeriod(calls, query));
    } catch { /* One bad machine must not hide other machines. */ }
  };
  if (!query.machine || query.machine === LOCAL_MACHINE_ID) {
    const analytics = attempt(readAntigravityAnalytics);
    const calls = needsCalls ? attempt(readInvocations) : null;
    if (analytics !== null || calls !== null) include(analytics, calls, LOCAL_MACHINE_ID);
  }
  if (query.machine !== LOCAL_MACHINE_ID) {
    for (const remote of remoteAntigravity(query.machine)) {
      include(remote.analytics, needsCalls ? remote.invocations : null, remote.machine);
    }
  }
  const merged = sources.reduce(mergeSessionSources, emptySessionSource("antigravity"));
  const top = [...combinedModels].sort(([nameA, tokensA], [nameB, tokensB]) => tokensB - tokensA || nameA.localeCompare(nameB))[0];
  merged.activity.topModel = top && top[1] > 0 ? top[0] : null;
  for (const model of merged.models) {
    const observations = combinedCalls.filter(call => (call.model ?? UNREPORTED_MODEL) === model.model);
    const timing = invocationTiming(observations);
    if (timing) {
      model.medianMs = timing.medianMs;
      model.p95Ms = timing.p95Ms;
    }
  }
  return merged;
}

/** Compute a session source from already loaded, sanitized snapshots. */
export function readAntigravitySessionSourceFrom(
  analytics: AntigravityAnalytics | null,
  calls: AntigravityInvocation[] | null,
  query: SessionQuery,
  machine: string,
): SessionSource {
  const source = emptySessionSource("antigravity");
  // Comparison keeps the CLI-sessions-seen count; here sessions mean dated starts, which Antigravity lacks.
  source.activity = { ...antigravityActivity({ from: query.from, to: query.to }, analytics), sessions: null };

  const wantsModels = query.tab === "insights" || query.tab === "models";
  const wantsRecords = query.tab === "sessions";
  if (!wantsModels && !wantsRecords) return source; // tools/files: Antigravity reports neither
  const inRangeCalls = inPeriod(calls, query);

  if (wantsModels) {
    source.days = sessionDays(query, analytics);
    source.models = sessionModels(query, analytics, inRangeCalls);
  }
  if (wantsRecords) {
    const records = sessionRecords(query, analytics, inRangeCalls, machine).sort((a, b) => compareSessionRecords(a, b, query.sort, query.order));
    source.recordCount = records.length;
    source.records = records.slice(0, Math.max(0, query.limit)).map(record =>
      machine === LOCAL_MACHINE_ID ? record : { ...record, key: `${machine}:${record.key}` });
  }
  return source;
}
