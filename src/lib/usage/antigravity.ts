import type { AntigravityQuota, AntigravityUsageData } from "@/types";
import type { AntigravityInvocation } from "@/lib/providers/antigravity-invocations";

export function invocationTiming(calls: AntigravityInvocation[]) {
  if (!calls.length) return null;
  const times = calls.map(c => c.durationMs).sort((a, b) => a - b);
  const middle = Math.floor(times.length / 2);
  return {
    calls: times.length,
    medianMs: times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2,
    p95Ms: times[Math.ceil(times.length * 0.95) - 1],
    lastCompletedAt: calls.reduce((latest, c) => latest > c.completedAt ? latest : c.completedAt, calls[0].completedAt),
  };
}

export function formatDuration(ms: number): string {
  return ms < 1000 ? ms.toLocaleString() + " ms" : (ms / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 }) + " s";
}

export function oldReading(observedAt: string, now = Date.now()): boolean {
  return now - Date.parse(observedAt) > 5 * 60_000;
}

export function quotaExpired(quota: AntigravityQuota, now = Date.now()): boolean {
  return !!quota.resetTime && Date.parse(quota.resetTime) <= now;
}

/** Select one complete observation; never combine balances from different times. */
export function currentAntigravityQuota(data?: Pick<AntigravityUsageData, "session" | "quota">) {
  const account = data?.quota;
  const session = data?.session;
  if (!session?.quotas.length) return account?.quotas.length ? account : undefined;
  if (account?.quotas.length && Date.parse(account.observedAt) >= Date.parse(session.observedAt)) return account;
  return { source: "Antigravity CLI", observedAt: session.observedAt, quotas: session.quotas };
}

/** Amount-only buckets use provider-specific units and cannot be ranked against percentages. */
export function tightestQuota(quotas: AntigravityQuota[], now = Date.now()) {
  let tightest: (AntigravityQuota & { remainingPercent: number }) | null = null;
  for (const q of quotas) {
    if (q.disabled || quotaExpired(q, now) || q.remainingPercent === null) continue;
    if (!tightest || q.remainingPercent < tightest.remainingPercent) tightest = { ...q, remainingPercent: q.remainingPercent };
  }
  return tightest;
}

export function quotaRemaining(quota: AntigravityQuota, now = Date.now()): string {
  if (quota.disabled) return "Disabled";
  if (quotaExpired(quota, now)) return "Reset since reading";
  if (quota.remainingPercent !== null) return quota.remainingPercent.toLocaleString("en-US", { maximumFractionDigits: 1 }) + "% left";
  if (quota.remainingAmount !== null) return quota.remainingAmount.toLocaleString("en-US") + " units left";
  return "Balance unavailable";
}
