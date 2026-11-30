import { listMachineSnapshots } from "@/lib/db";
import { parseGrokUsage } from "@/lib/providers/grok-parse";
import { normalizeAntigravityAnalytics, type AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import type { AntigravityInvocation } from "@/lib/providers/antigravity-invocations";
import type { AntigravityUsageData, GrokUsageData, StoredSnapshot } from "@/types";
import { invocationTiming } from "@/lib/usage/antigravity";

type Source = { machineId: string; label: string | null };
const source = (row: StoredSnapshot): Source => ({ machineId: row.machine_id, label: row.label });
const time = (value: unknown): number => typeof value === "string" && Number.isFinite(Date.parse(value)) ? Date.parse(value) : -Infinity;

export function selectGrokUsage(localRaw: unknown, now = Date.now()): GrokUsageData | null {
  let winner = parseGrokUsage(localRaw, now);
  for (const row of listMachineSnapshots("grok_usage")) {
    const parsed = parseGrokUsage(row.payload, now);
    if (parsed && (!winner || time(parsed.readAt) > time(winner.readAt))) winner = { ...parsed, source: source(row) };
  }
  return winner;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function count(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value >= 0; }
function nullableCount(value: unknown): value is number | null { return value === null || count(value); }

/** Rebuild remote documents from the public reader fields. Ignore extra keys. */
function remoteUsage(raw: unknown): AntigravityUsageData | null {
  const data = record(raw);
  if (!data || !Array.isArray(data.warnings) || !data.warnings.every(w => typeof w === "string" && w.length <= 512)) return null;
  const quotas = (rawQuotas: unknown) => {
    if (!Array.isArray(rawQuotas) || rawQuotas.length > 64) return null;
    const cleaned = rawQuotas.map(rawQuota => {
      const q = record(rawQuota);
      if (!q || typeof q.name !== "string" || q.name.length > 128 || !nullableCount(q.remainingPercent) ||
        !nullableCount(q.remainingAmount) || !(q.resetTime === null || time(q.resetTime) !== -Infinity) || typeof q.disabled !== "boolean") return null;
      return { name: q.name, remainingPercent: q.remainingPercent, remainingAmount: q.remainingAmount,
        resetTime: q.resetTime as string | null, disabled: q.disabled };
    });
    return cleaned.every(q => q !== null) ? cleaned as NonNullable<AntigravityUsageData["quota"]>["quotas"] : null;
  };
  const quotaRaw = data.quota === undefined ? null : record(data.quota);
  const quotaPools = quotaRaw ? quotas(quotaRaw.quotas) : null;
  if (data.quota !== undefined && (!quotaRaw || time(quotaRaw.observedAt) === -Infinity || typeof quotaRaw.source !== "string" || quotaPools === null)) return null;
  const historyRaw = data.history === null ? null : record(data.history);
  if (data.history !== null && (!historyRaw || !count(historyRaw.conversations) || !count(historyRaw.steps) ||
    time(historyRaw.observedAt) === -Infinity || !(historyRaw.lastActivity === null || time(historyRaw.lastActivity) !== -Infinity))) return null;
  const surfaces = historyRaw?.surfaces;
  if (surfaces !== undefined && (!Array.isArray(surfaces) || surfaces.length > 3 || !surfaces.every(item => {
    const entry = record(item);
    return entry && ["app", "ide", "cli"].includes(entry.surface as string) &&
      ["ok", "empty", "unreadable"].includes(entry.state as string) && count(entry.conversations) && count(entry.steps);
  }))) return null;
  const sessionRaw = data.session === null ? null : record(data.session);
  const sessionPools = sessionRaw ? quotas(sessionRaw.quotas) : null;
  if (data.session !== null && (!sessionRaw || time(sessionRaw.observedAt) === -Infinity ||
    !(sessionRaw.model === null || typeof sessionRaw.model === "string") ||
    !nullableCount(sessionRaw.inputTokens) || !nullableCount(sessionRaw.outputTokens) || !nullableCount(sessionRaw.contextPercent) || sessionPools === null)) return null;
  if (!quotaRaw && !historyRaw && !sessionRaw) return null;
  return {
    ...(quotaRaw && { quota: { observedAt: quotaRaw.observedAt as string, source: quotaRaw.source as string, quotas: quotaPools! } }),
    history: historyRaw ? {
      conversations: historyRaw.conversations as number, steps: historyRaw.steps as number,
      observedAt: historyRaw.observedAt as string, lastActivity: historyRaw.lastActivity as string | null,
      ...(Array.isArray(surfaces) && { surfaces: surfaces.map(item => ({ surface: item.surface, state: item.state, conversations: item.conversations, steps: item.steps })) }),
    } : null,
    session: sessionRaw ? {
      model: sessionRaw.model as string | null, inputTokens: sessionRaw.inputTokens as number | null,
      outputTokens: sessionRaw.outputTokens as number | null, contextPercent: sessionRaw.contextPercent as number | null,
      observedAt: sessionRaw.observedAt as string, quotas: sessionPools!,
    } : null,
    warnings: data.warnings,
  };
}

type Candidate = { data: AntigravityUsageData; source?: Source };
function warningPart(warning: string): "quota" | "history" | "session" {
  if (/conversation history|history snapshot/i.test(warning)) return "history";
  if (/quota/i.test(warning)) return "quota";
  if (/session|CLI token analytics/i.test(warning)) return "session";
  return "history";
}

export function selectAntigravityUsage(local: AntigravityUsageData | null): AntigravityUsageData | null {
  const candidates: Candidate[] = local ? [{ data: local }] : [];
  const invocationRows = new Map(listMachineSnapshots("antigravity").map(row => [row.machine_id, row]));
  for (const row of listMachineSnapshots("antigravity_usage")) {
    const data = remoteUsage(row.payload);
    if (!data) continue;
    const invocations = record(invocationRows.get(row.machine_id)?.payload)?.invocations;
    const timing = validCalls(invocations) ? invocationTiming(invocations) : null;
    candidates.push({ data: { ...data, ...(timing && { invocationSummary: timing }) }, source: source(row) });
  }
  if (!candidates.length) return null;
  const pick = (part: "quota" | "history" | "session", at: (data: AntigravityUsageData) => number) =>
    candidates.filter(c => c.data[part] != null).sort((a, b) => at(b.data) - at(a.data))[0];
  const quota = pick("quota", d => time(d.quota?.observedAt));
  const history = candidates.filter(c => c.data.history != null).sort((a, b) => {
    const aHistory = a.data.history!;
    const bHistory = b.data.history!;
    return time(bHistory.lastActivity ?? bHistory.observedAt) - time(aHistory.lastActivity ?? aHistory.observedAt) ||
      time(bHistory.observedAt) - time(aHistory.observedAt);
  })[0];
  const session = pick("session", d => time(d.session?.observedAt));
  const warnings = new Set<string>();
  for (const [part, chosen] of [["quota", quota], ["history", history], ["session", session]] as const) {
    for (const warning of chosen?.data.warnings ?? []) if (warningPart(warning) === part) warnings.add(warning);
    if (!chosen) {
      const fallback = history ?? quota ?? session;
      for (const warning of fallback?.data.warnings ?? []) if (warningPart(warning) === part) warnings.add(warning);
    }
  }
  const winnerSource = history ? history.source : quota ? quota.source : session?.source;
  return {
    ...(quota?.data.quota && { quota: quota.data.quota }),
    history: history?.data.history ?? null,
    session: session?.data.session ?? null,
    ...(history?.data.invocationSummary && { invocationSummary: history.data.invocationSummary }),
    warnings: [...warnings],
    ...(winnerSource && { source: winnerSource }),
  };
}

export function selectAntigravityAnalytics(local: AntigravityAnalytics | null): AntigravityAnalytics | null {
  const activity = (data: AntigravityAnalytics): [number, number] => {
    if (data.history?.lastActivity) return [2, time(data.history.lastActivity)];
    const newestCliDay = data.cli?.daily.reduce((latest, day) => day.date > latest ? day.date : latest, "");
    return newestCliDay ? [1, time(`${newestCliDay}T00:00:00Z`)] : [0, time(data.generatedAt)];
  };
  let winner = local;
  for (const row of listMachineSnapshots("antigravity")) {
    try {
      if (!row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)) continue;
      const payload = row.payload as Record<string, unknown>;
      if (payload.analytics === null) continue;
      const parsed = normalizeAntigravityAnalytics(payload.analytics);
      const [rank, at] = activity(parsed);
      const [winnerRank, winnerAt] = winner ? activity(winner) : [-1, -Infinity];
      if (!winner || rank > winnerRank ||
        (rank === winnerRank && (at > winnerAt ||
          (at === winnerAt && time(parsed.generatedAt) > time(winner.generatedAt))))) {
        winner = { ...parsed, source: source(row) };
      }
    } catch { /* A corrupt machine does not hide a healthy reading. */ }
  }
  return winner;
}

function validCalls(value: unknown): value is AntigravityInvocation[] {
  return Array.isArray(value) && value.length <= 100 && value.every(entry =>
    entry && typeof entry === "object" && !Array.isArray(entry) &&
    (entry.model === null || typeof entry.model === "string" && entry.model.length > 0 && entry.model.length <= 256 &&
      Array.from(entry.model as string).every(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127)) &&
    time(entry.completedAt) !== -Infinity &&
    Number.isSafeInteger(entry.durationMs) && entry.durationMs >= 0);
}

export function mergeAntigravityInvocations(local: AntigravityInvocation[] | null): AntigravityInvocation[] | null {
  const calls = local ? [...local] : [];
  let available = local !== null;
  for (const row of listMachineSnapshots("antigravity")) {
    if (!row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)) continue;
    const remote = (row.payload as Record<string, unknown>).invocations;
    if (!validCalls(remote)) continue;
    available = true;
    calls.push(...remote.map(entry => ({ model: entry.model, completedAt: entry.completedAt, durationMs: entry.durationMs, source: source(row) })));
  }
  return available ? calls.sort((a, b) => time(b.completedAt) - time(a.completedAt)).slice(0, 100) : null;
}
