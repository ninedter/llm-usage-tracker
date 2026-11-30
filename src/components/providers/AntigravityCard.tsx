"use client";

import { useCurrentMinute } from "@/hooks/use-now";
import { useAntigravityUsage } from "@/hooks/use-usage-data";
import { getUsageLevel } from "@/lib/constants";
import { oldReading } from "@/lib/usage/antigravity";
import { ProviderCard } from "@/components/dashboard/ProviderCard";
import { UsageBar } from "@/components/dashboard/UsageBar";
import { CreditSection } from "@/components/dashboard/CreditSection";
import { CardSkeleton } from "@/components/ui/Skeleton";
import { CurrentQuota } from "@/components/analytics/antigravity/CurrentQuota";
import type { AntigravityUsageData } from "@/types";

export function AntigravityCard() {
  const { data, error, isLoading } = useAntigravityUsage();

  // A retry in flight after an error is not a first load: keep the error UI up
  if (isLoading && !data && !error) return <CardSkeleton />;

  // Same placeholder role as the siblings' "no credentials" state: the
  // collector has never written a snapshot, so there is nothing to show yet.
  if (error?.code === "MISSING_SOURCE") {
    return (
      <ProviderCard provider="antigravity" connected={false}>
        <CurrentQuota missingSource tone="card" />
      </ProviderCard>
    );
  }

  const session = data?.session ?? null;
  const latest = newestObservation(data?.quota?.observedAt, session?.observedAt);
  const tokens = session ? [
    session.inputTokens !== null ? `${session.inputTokens.toLocaleString()} input` : null,
    session.outputTokens !== null ? `${session.outputTokens.toLocaleString()} output tokens` : null,
  ].filter((part): part is string => part !== null) : [];
  return (
    <ProviderCard
      provider="antigravity"
      connected={!!data && !error}
      lastUpdated={latest}
      error={error?.message}
    >
      {data && (
        <>
          <CurrentQuota usage={data} tone="card" />
          {data.source && data.source.machineId !== "local" && <p className="text-xs text-zinc-400 dark:text-zinc-500">from {data.source.label ?? data.source.machineId}</p>}

          {session && (session.model || session.contextPercent !== null || tokens.length > 0) && (
            <CreditSection title="Latest CLI session">
              {session.model && (
                <p className="break-words text-sm font-medium text-zinc-700 dark:text-zinc-300">{session.model}</p>
              )}
              {session.contextPercent !== null && (
                <UsageBar
                  label="Context window"
                  percentage={session.contextPercent}
                  level={getUsageLevel(session.contextPercent)}
                />
              )}
              {tokens.length > 0 && <p className="text-xs text-zinc-500 dark:text-zinc-400">{tokens.join(" · ")}</p>}
            </CreditSection>
          )}

          {visibleWarnings(data).map((w) => (
            <p key={w} className="text-xs text-amber-600 dark:text-amber-400">{w}</p>
          ))}

          <p className="text-xs text-zinc-400 dark:text-zinc-500">
            Local App, IDE and CLI usage via the Antigravity collector.
          </p>
        </>
      )}
    </ProviderCard>
  );
}

function visibleWarnings(data: Pick<AntigravityUsageData, "warnings">): string[] {
  return [...new Set(data.warnings)].filter(w => !/ snapshot is unavailable$/.test(w));
}

function newestObservation(...dates: (string | undefined)[]): string | undefined {
  let newest: string | undefined;
  for (const date of dates) {
    if (date && (!newest || Date.parse(date) > Date.parse(newest))) newest = date;
  }
  return newest;
}

export function Observation({ label, date }: { label: string; date: string }) {
  const stale = oldReading(date, useCurrentMinute());
  return <p className={stale ? "text-xs text-amber-500" : "text-xs text-zinc-400"}>
    {label} {stale ? "last recorded" : "recorded"} <time dateTime={date}>{new Date(date).toLocaleString()}</time>
  </p>;
}
