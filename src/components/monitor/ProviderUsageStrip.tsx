"use client";

import { useCurrentMinute } from "@/hooks/use-now";
import { useAntigravityUsage, useClaudeUsage, useGrokUsage, useOpenAIUsage } from "@/hooks/use-usage-data";
import { getUsageLevel, PROVIDER_INFO } from "@/lib/constants";
import { currentAntigravityQuota, oldReading, quotaExpired, quotaRemaining, tightestQuota } from "@/lib/usage/antigravity";
import { claudeCreditSummary, grokCreditSummary, hasAvailableCloudCredits, openaiCreditSummary } from "@/lib/usage/credits";
import {
  claudeShortestWindow,
  grokWeeklyWindow,
  openaiShortestWindow,
  type StripWindow,
} from "@/lib/usage/windows";
import type { AntigravityQuota, AntigravityUsageData, ClaudeUsageData, GrokUsageData, OpenAIUsageData, ProviderId, UsageLevel } from "@/types";

const BAR_COLORS: Record<UsageLevel, string> = {
  safe: "bg-emerald-500",
  moderate: "bg-amber-500",
  critical: "bg-red-500",
};

export interface UsageQuery<T> {
  data?: T;
  error?: { code?: string } | null;
  isLoading: boolean;
}

interface Balance {
  label: string;
  percentage: number;
  level: UsageLevel;
  resetTime: string | null;
  stale: boolean;
}

export interface StripRowData {
  id: ProviderId;
  sourceLabel?: string;
  /** A real reading. Absent when the row must not draw a meter. */
  balance: Balance | null;
  /** Compact status when there is no meter. */
  status: string | null;
  /** When the cached reading was recorded, if known. */
  recordedAt: string | null;
  credit: string | null;
  creditAlert: boolean;
}

/**
 * Live quota for the four providers. Each row is the provider's shortest
 * unexpired window (Claude and OpenAI), Grok's weekly window, or Antigravity's
 * tightest in-range pool. Credits stay in the right-hand column.
 */
export function ProviderUsageStrip() {
  const now = useCurrentMinute();
  const claude = useClaudeUsage();
  const openai = useOpenAIUsage();
  const grok = useGrokUsage();
  const antigravity = useAntigravityUsage();
  const rows = buildProviderStrip({ claude, openai, grok, antigravity, now });
  const showCredits = rows.some((row) => row.credit);

  return (
    <section aria-label="Provider usage" className="mb-4 min-w-0 flex-shrink-0 overflow-hidden rounded-xl border border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="grid min-w-0 grid-cols-1 gap-x-3 gap-y-2.5 min-[1024px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] min-[1280px]:gap-x-4 min-[1536px]:gap-x-8">
        {rows.map((row) => (
          <StripRow key={row.id} row={row} showCredits={showCredits} />
        ))}
      </div>
    </section>
  );
}

export function buildProviderStrip(input: {
  claude: UsageQuery<ClaudeUsageData>;
  openai: UsageQuery<OpenAIUsageData>;
  grok: UsageQuery<GrokUsageData>;
  antigravity: UsageQuery<AntigravityUsageData>;
  now: number;
}): StripRowData[] {
  return [
    claudeRow(input.claude, input.now),
    openaiRow(input.openai, input.now),
    { ...grokRow(input.grok, input.now), ...(input.grok.data?.source && input.grok.data.source.machineId !== "local" && { sourceLabel: input.grok.data.source.label ?? input.grok.data.source.machineId }) },
    { ...antigravityRow(input.antigravity, input.now), ...(input.antigravity.data?.source && input.antigravity.data.source.machineId !== "local" && { sourceLabel: input.antigravity.data.source.label ?? input.antigravity.data.source.machineId }) },
  ];
}

function claudeRow(query: UsageQuery<ClaudeUsageData>, now: number): StripRowData {
  const kept = keep(query, "MISSING_CREDENTIALS");
  if (typeof kept === "string") return blank("claude", kept);
  if (!kept) return blank("claude", "Unavailable");
  const { data, fetchError } = kept;
  const picked = claudeShortestWindow(data);
  const alternate = picked?.windowSeconds === 5 * 3600 ? weeklyWindow(data) : null;
  const window = notExpired(picked, now) ?? notExpired(alternate, now);
  if (!window) {
    return note("claude", picked || alternate ? "Reset" : "Unavailable", fetchError, data.lastUpdated, claudeCreditSummary(data), !hasAvailableCloudCredits(data) && !!data.extraUsage?.outOfCredits);
  }
  return measured("claude", window, fetchError, data.lastUpdated, claudeCreditSummary(data), !hasAvailableCloudCredits(data) && !!data.extraUsage?.outOfCredits);
}

function openaiRow(query: UsageQuery<OpenAIUsageData>, now: number): StripRowData {
  const kept = keep(query, "MISSING_CREDENTIALS");
  if (typeof kept === "string") return blank("openai", kept);
  if (!kept) return blank("openai", "Unavailable");
  const { data, fetchError } = kept;
  const live = data.windows.filter((window) => !resetPassed(window.resetTime, now));
  const window = notExpired(openaiShortestWindow({ ...data, windows: live }), now);
  if (!window) {
    const expired = data.windows.some((window) => resetPassed(window.resetTime, now));
    return note("openai", expired ? "Reset" : "Unavailable", fetchError, data.lastUpdated, openaiCreditSummary(data), data.creditsDepleted);
  }
  return measured("openai", window, fetchError, data.lastUpdated, openaiCreditSummary(data), data.creditsDepleted);
}

function grokRow(query: UsageQuery<GrokUsageData>, now: number): StripRowData {
  const kept = keep(query, "MISSING_CREDENTIALS");
  if (typeof kept === "string") return blank("grok", kept);
  if (!kept) return blank("grok", "Unavailable");
  const { data, fetchError } = kept;
  const stale = data.stale || fetchError;
  const credit = grokCreditSummary(data);
  const window = notExpired(grokWeeklyWindow(data), now);
  if (data.windowReset || (data.weekly && resetPassed(data.weekly.resetTime, now))) {
    return note("grok", "Reset", stale, data.readAt, credit, false);
  }
  if (!window) return note("grok", "Unavailable", stale, data.readAt, credit, false);
  return measured("grok", window, stale, data.readAt, credit, false);
}

function antigravityRow(query: UsageQuery<AntigravityUsageData>, now: number): StripRowData {
  const kept = keep(query, "MISSING_SOURCE");
  if (typeof kept === "string") return blank("antigravity", kept);
  if (!kept) return blank("antigravity", "Unavailable");
  const reading = currentAntigravityQuota(kept.data);
  if (!reading || reading.quotas.length === 0) return note("antigravity", "Unavailable", kept.fetchError, null, null, false);
  const recordedAt = reading.observedAt;
  const stale = kept.fetchError || !Number.isFinite(Date.parse(recordedAt)) || oldReading(recordedAt, now);
  const pool = tightestQuota(reading.quotas.filter(inRangePercent), now);
  if (pool) {
    const percentage = 100 - pool.remainingPercent;
    return {
      id: "antigravity",
      balance: { label: pool.name, percentage, level: getUsageLevel(percentage), resetTime: pool.resetTime, stale },
      status: null,
      recordedAt,
      credit: null,
      creditAlert: false,
    };
  }
  const amount = firstAmount(reading.quotas, now);
  if (amount) return note("antigravity", `${amount.name} · ${quotaRemaining(amount, now)}`, stale, recordedAt, null, false);
  const expired = reading.quotas.some((quota) => quotaExpired(quota, now));
  return note("antigravity", expired ? "Reset" : "Unavailable", stale, recordedAt, null, false);
}

/** Missing credentials drop any cached balance. A later fetch error keeps the reading and marks it stale. */
function keep<T>(query: UsageQuery<T>, missingCode: string): { data: T; fetchError: boolean } | "Loading" | "Unavailable" | null {
  if (query.error?.code === missingCode) return "Unavailable";
  if (query.data) return { data: query.data, fetchError: !!query.error };
  if (query.isLoading && !query.error) return "Loading";
  return null;
}

function blank(id: ProviderId, status: string): StripRowData {
  return { id, balance: null, status, recordedAt: null, credit: null, creditAlert: false };
}

function note(id: ProviderId, status: string, stale: boolean, recordedAt: string | null, credit: string | null, creditAlert: boolean): StripRowData {
  return { id, balance: null, status: stale ? `${status} · stale` : status, recordedAt, credit, creditAlert };
}

function measured(id: ProviderId, window: StripWindow, stale: boolean, recordedAt: string | null, credit: string | null, creditAlert: boolean): StripRowData {
  return {
    id,
    balance: { label: window.label, percentage: window.percentage, level: window.level, resetTime: window.resetTime, stale },
    status: null,
    recordedAt,
    credit,
    creditAlert,
  };
}

function weeklyWindow(data: ClaudeUsageData): StripWindow | null {
  if (!data.weekly || !Number.isFinite(data.weekly.percentage)) return null;
  return { label: "7d", percentage: data.weekly.percentage, level: data.weekly.level, windowSeconds: 7 * 86400, resetTime: data.weekly.resetTime };
}

function notExpired(window: StripWindow | null, now: number): StripWindow | null {
  if (!window || !Number.isFinite(window.percentage) || window.percentage < 0) return null;
  if (resetPassed(window.resetTime, now)) return null;
  return window;
}

function resetPassed(resetTime: string | null, now: number): boolean {
  if (!resetTime) return false;
  const parsed = Date.parse(resetTime);
  return Number.isFinite(parsed) && parsed <= now;
}

function inRangePercent(quota: AntigravityQuota): boolean {
  const remaining = quota.remainingPercent;
  return remaining === null || (Number.isFinite(remaining) && remaining >= 0 && remaining <= 100);
}

function firstAmount(quotas: AntigravityQuota[], now: number): AntigravityQuota | null {
  return quotas.find((quota) => (
    !quota.disabled &&
    !quotaExpired(quota, now) &&
    quota.remainingPercent === null &&
    quota.remainingAmount !== null &&
    Number.isFinite(quota.remainingAmount)
  )) ?? null;
}

function StripRow({ row, showCredits }: { row: StripRowData; showCredits: boolean }) {
  const info = PROVIDER_INFO[row.id];
  const balance = row.balance;
  const width = balance ? Math.min(100, Math.max(0, balance.percentage)) : 0;
  const shown = balance ? Math.round(balance.percentage) : null;
  const recorded = row.recordedAt && Number.isFinite(Date.parse(row.recordedAt)) ? new Date(row.recordedAt).toLocaleString() : null;
  const staleText = recorded ? `Stale · recorded ${recorded}` : "Stale";
  const valueText = balance ? `${shown}% used${balance.stale ? `, ${staleText}` : ""}` : row.status ?? "Unavailable";

  return (
    <div className="flex min-w-0 items-center gap-1.5 sm:gap-2 xl:gap-3">
      <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: info.color }} aria-hidden="true" />
      <span title={info.displayName} className="min-w-10 max-w-36 shrink truncate text-xs font-medium text-zinc-700 dark:text-zinc-300 sm:max-w-48 sm:text-sm 2xl:w-48 2xl:shrink-0">
        {info.displayName}
      </span>
      {row.sourceLabel && <span className="max-w-24 shrink truncate text-[10px] text-zinc-400 dark:text-zinc-500" title={`from ${row.sourceLabel}`}>from {row.sourceLabel}</span>}
      {balance ? (
        <>
          <span title={balance.label} className="min-w-4 max-w-16 shrink-0 truncate font-mono text-[10px] text-zinc-500 dark:text-zinc-400 sm:min-w-7 sm:max-w-24 sm:text-xs">
            {balance.label}
          </span>
          <div
            className="h-2.5 min-w-6 flex-1 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
            role="meter"
            aria-label={`${info.displayName} ${balance.label}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={width}
            aria-valuetext={valueText}
          >
            <div className={`h-full rounded-full transition-all duration-500 ${BAR_COLORS[balance.level]}`} style={{ width: `${width}%` }} />
          </div>
          <span className="w-9 shrink-0 text-right text-xs font-semibold tabular-nums text-zinc-900 dark:text-zinc-100 sm:w-12 sm:text-sm">
            {shown}%
          </span>
          {balance.stale && (
            <span className="shrink-0 text-[10px] font-medium text-amber-600 dark:text-amber-400 sm:text-xs" title={staleText}>
              stale
            </span>
          )}
          <span className="hidden w-16 shrink-0 truncate text-right text-[10px] text-zinc-400 min-[1280px]:block xl:w-20 dark:text-zinc-500 2xl:w-24 2xl:text-xs">
            {balance.resetTime ? formatReset(balance.resetTime) : ""}
          </span>
        </>
      ) : (
        <span className="min-w-0 flex-1 truncate text-xs text-zinc-500 dark:text-zinc-400" title={recorded ? `${row.status} · recorded ${recorded}` : row.status ?? undefined}>
          {row.status}
        </span>
      )}
      {showCredits && (
        <span
          title={row.credit ?? undefined}
          className={`hidden w-16 shrink-0 truncate text-right text-[10px] tabular-nums sm:block lg:w-20 xl:w-24 xl:text-xs 2xl:w-28 ${
            row.creditAlert ? "text-red-600 dark:text-red-400" : "text-zinc-500 dark:text-zinc-400"
          }`}
        >
          {row.credit ?? ""}
        </span>
      )}
    </div>
  );
}

function formatReset(iso: string): string {
  try {
    const diffMs = new Date(iso).getTime() - Date.now();
    if (diffMs <= 0) return "resets soon";
    const days = Math.floor(diffMs / 86400000);
    const hours = Math.floor((diffMs % 86400000) / 3600000);
    const minutes = Math.floor((diffMs % 3600000) / 60000);
    if (days > 0) return `resets ${days}d ${hours}h`;
    if (hours > 0) return `resets ${hours}h ${minutes}m`;
    return `resets ${minutes}m`;
  } catch {
    return "";
  }
}
