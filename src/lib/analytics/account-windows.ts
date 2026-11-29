import type { AntigravityUsageData, ClaudeUsageData, GrokUsageData, OpenAIUsageData } from "@/types";
import { currentAntigravityQuota, oldReading } from "@/lib/usage/antigravity";

export type QuotaWindow = "5h" | "7d";
interface Pool {
  used: number | null;
  reset: string | null;
  name?: string;
  disabled?: boolean;
}
export interface AccountReading {
  windows: Record<QuotaWindow, Pool[]>;
  windowStatus?: Partial<Record<QuotaWindow, string>>;
  observedAt: string | null;
  stale: boolean;
  onDemand: { amount: number; currency: string } | null;
  plan?: string;
  history?: AntigravityUsageData["history"];
  timing?: AntigravityUsageData["invocationSummary"];
}

function emptyReading(observedAt: string | null, stale = false): AccountReading {
  return { windows: { "5h": [], "7d": [] }, observedAt, stale, onDemand: null };
}

export function claudeAccount(data: ClaudeUsageData) {
  const reading = emptyReading(data.lastUpdated);
  if (data.extraUsage?.enabled) reading.onDemand = { amount: data.extraUsage.used, currency: data.extraUsage.currency };
  if (data.session) {
    if (data.hideSessionWindow) reading.windowStatus = { "5h": "Hidden by usage setting" };
    else reading.windows["5h"].push({ used: data.session.percentage, reset: data.session.resetTime });
  }
  reading.windows["7d"].push({ used: data.weekly.percentage, reset: data.weekly.resetTime });
  return reading;
}

export function openaiAccount(data: OpenAIUsageData) {
  const reading = emptyReading(data.lastUpdated);
  reading.plan = data.planType;
  for (const window of data.windows) {
    const key = window.windowSeconds === 18_000 ? "5h" : window.windowSeconds === 604_800 ? "7d" : null;
    if (key) reading.windows[key].push({ used: window.percentage, reset: window.resetTime });
  }
  return reading;
}

export function grokAccount(data: GrokUsageData) {
  const reading = emptyReading(data.readAt, data.stale);
  if (data.windowReset) reading.windowStatus = { "7d": "Reset since reading" };
  reading.plan = data.planName || data.planLabel;
  if (data.onDemand) reading.onDemand = { amount: data.onDemand.used, currency: data.onDemand.currency };
  if (data.weekly && !data.windowReset) reading.windows["7d"].push({ used: data.weekly.percentage, reset: data.weekly.resetTime });
  return reading;
}

export function antigravityAccount(data: AntigravityUsageData, now: number) {
  const snapshot = currentAntigravityQuota(data);
  const reading = emptyReading(snapshot?.observedAt ?? null, !!snapshot && oldReading(snapshot.observedAt, now));
  reading.history = data.history;
  reading.timing = data.invocationSummary;
  for (const pool of snapshot?.quotas ?? []) {
    const key = pool.name.endsWith("-5h") ? "5h" : pool.name.endsWith("-weekly") ? "7d" : null;
    if (key) reading.windows[key].push({
      used: pool.remainingPercent === null ? null : (10000 - Math.round(pool.remainingPercent * 100)) / 100,
      reset: pool.resetTime, name: pool.name, disabled: pool.disabled,
    });
  }
  return reading;
}

export function mostUsedPool(pools: Pool[], now: number) {
  let best: (Pool & { used: number }) | undefined;
  for (const p of pools) {
    if (p.disabled || p.used === null || !Number.isFinite(p.used) || (p.reset && Date.parse(p.reset) <= now)) continue;
    if (!best || p.used > best.used) best = { ...p, used: p.used };
  }
  return best;
}
