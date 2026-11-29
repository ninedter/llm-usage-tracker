"use client";

import { useCurrentMinute } from "@/hooks/use-now";
import { getUsageLevel } from "@/lib/constants";
import { currentAntigravityQuota, oldReading, quotaExpired } from "@/lib/usage/antigravity";
import type { AntigravityQuota, AntigravityUsageData } from "@/types";

const POOL_LABELS: Record<string, string> = {
  "gemini-5h": "Gemini · 5 hours",
  "gemini-weekly": "Gemini · Weekly",
  "3p-5h": "Claude & GPT · 5 hours",
  "3p-weekly": "Claude & GPT · Weekly",
};

const BAR_COLORS = {
  safe: "bg-emerald-500",
  moderate: "bg-amber-500",
  critical: "bg-red-500",
} as const;

type Tone = "card" | "panel";

type QuotaReading = NonNullable<AntigravityUsageData["quota"]>;

export function poolLabel(name: string): string {
  return POOL_LABELS[name] ?? name;
}

/** Hundredths of a percent. Used is the complement, so the pair adds to 100. */
function percentCents(value: number): number {
  return Math.round(value * 100);
}

/** One decimal, or two when rounding to tenths would hide the hundredths. */
export function formatQuotaPercent(value: number): string {
  const cents = percentCents(value);
  const hundredths = cents / 100;
  const tenths = Math.round(cents / 10) / 10;
  const digits = Object.is(tenths, hundredths) ? 1 : 2;
  return `${hundredths.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`;
}

export function CurrentQuota({
  usage = null,
  missingSource = false,
  tone,
}: {
  usage?: AntigravityUsageData | null;
  missingSource?: boolean;
  tone: Tone;
}) {
  const now = useCurrentMinute();
  const reading = missingSource ? null : currentAntigravityQuota(usage ?? undefined) ?? null;
  const title = tone === "card"
    ? "text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400"
    : "mb-3 text-base font-semibold text-zinc-100";
  const body = (
    <div className="space-y-3">
      <h2 className={title}>Current usage and quota</h2>
      {!reading ? (
        <Availability tone={tone} />
      ) : (
        <ReadingDetails reading={reading} now={now} tone={tone} />
      )}
    </div>
  );
  if (tone === "panel") {
    return <section className="min-w-0 rounded-xl border border-zinc-800 bg-zinc-900 p-4" aria-label="Current usage and quota">{body}</section>;
  }
  return <div className="space-y-2 border-t border-zinc-100 pt-3 first:border-t-0 first:pt-0 dark:border-zinc-800" aria-label="Current usage and quota">{body}</div>;
}

function Availability({ tone }: { tone: Tone }) {
  const text = tone === "card" ? "text-sm text-zinc-500 dark:text-zinc-400" : "text-sm text-zinc-400";
  const code = tone === "card"
    ? "mt-2 block break-all rounded bg-zinc-100 px-1.5 py-1 text-xs text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
    : "mt-2 block break-all text-sm text-blue-300";
  return (
    <div>
      <p className={text}>
        Waiting for a quota reading. Run the quota reader on the machine where you use the signed-in Antigravity CLI.
      </p>
      <code className={code}>python3 integrations/antigravity-live/quota_watch.py --interval 120</code>
    </div>
  );
}

function ReadingDetails({ reading, now, tone }: { reading: QuotaReading; now: number; tone: Tone }) {
  const recordedAt = Date.parse(reading.observedAt);
  const stale = Number.isFinite(recordedAt) && oldReading(reading.observedAt, now);
  const meta = tone === "card" ? "text-xs text-zinc-500 dark:text-zinc-400" : "text-xs text-zinc-400";
  const warn = tone === "card" ? "text-xs text-amber-600 dark:text-amber-400" : "text-xs text-amber-400";
  return (
    <div className="space-y-3">
      <p className={stale ? warn : meta}>
        {Number.isFinite(recordedAt) ? (
          <>
            {reading.source} · <time dateTime={reading.observedAt}>{new Date(reading.observedAt).toLocaleString()}</time>
            {stale ? " · older than 5 minutes. Quotas may have changed." : ""}
          </>
        ) : (
          "Recorded time unavailable."
        )}
      </p>
      <div className="space-y-3">
        {reading.quotas.map((quota) => <PoolRow key={quota.name} quota={quota} now={now} tone={tone} />)}
      </div>
    </div>
  );
}

function PoolRow({ quota, now, tone }: { quota: AntigravityQuota; now: number; tone: Tone }) {
  const label = poolLabel(quota.name);
  const reset = quota.resetTime && Number.isFinite(Date.parse(quota.resetTime)) ? quota.resetTime : null;
  const expired = quotaExpired(quota, now);
  const name = tone === "card" ? "break-words text-sm font-medium text-zinc-700 dark:text-zinc-300" : "break-words text-sm font-medium text-zinc-200";
  const aside = tone === "card" ? "text-xs text-zinc-400 dark:text-zinc-500" : "text-xs text-zinc-500";
  const detail = tone === "card" ? "text-sm text-zinc-600 dark:text-zinc-300" : "text-sm text-zinc-300";
  const strong = tone === "card" ? "text-sm font-semibold text-zinc-900 dark:text-zinc-100" : "text-sm font-semibold text-zinc-100";

  let status: string;
  let percent: { used: number; remaining: number } | null = null;
  if (quota.disabled) status = "Disabled";
  else if (expired) status = "Reset since this reading";
  else if (quota.remainingPercent !== null && Number.isFinite(quota.remainingPercent) && quota.remainingPercent >= 0 && quota.remainingPercent <= 100) {
    const remaining = percentCents(quota.remainingPercent);
    percent = { used: (10000 - remaining) / 100, remaining: remaining / 100 };
    status = `${formatQuotaPercent(percent.used)} used · ${formatQuotaPercent(percent.remaining)} remaining`;
  } else if (quota.remainingAmount !== null && Number.isFinite(quota.remainingAmount)) {
    status = `${quota.remainingAmount.toLocaleString("en-US")} units remaining`;
  } else status = "Balance unavailable";

  const showReset = reset && !quota.disabled;
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className={name}>
          {label}
        </p>
        <p className={percent ? strong : detail}>{status}</p>
      </div>
      {percent && <UsedBar used={percent.used} label={label} tone={tone} />}
      {showReset && (
        <p className={aside}>
          {expired ? "Reset was " : "Resets "}
          <time dateTime={reset}>{new Date(reset).toLocaleString()}</time>
        </p>
      )}
    </div>
  );
}

function UsedBar({ used, label, tone }: { used: number; label: string; tone: Tone }) {
  const width = Math.min(100, Math.max(0, used));
  const level = getUsageLevel(width);
  const track = tone === "card" ? "bg-zinc-200 dark:bg-zinc-700" : "bg-zinc-800";
  return (
    <div
      className={`h-2.5 w-full overflow-hidden rounded-full ${track}`}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={width}
      aria-valuetext={`${formatQuotaPercent(used)} used`}
    >
      <div className={`h-full rounded-full ${BAR_COLORS[level]}`} style={{ width: `${width}%` }} />
    </div>
  );
}
