"use client";

import { useGrokUsage } from "@/hooks/use-usage-data";
import { ProviderCard } from "@/components/dashboard/ProviderCard";
import { CardSkeleton } from "@/components/ui/Skeleton";
import { GrokUsageDetails } from "@/components/providers/GrokUsageDetails";

export function GrokCard() {
  const { data, error, isLoading } = useGrokUsage();
  const missing = error?.code === "MISSING_CREDENTIALS";

  if (isLoading && !data && !error) return <CardSkeleton />;

  // A missing cache is the unconfigured state. Drop any reading SWR still has.
  if (missing) {
    return (
      <ProviderCard provider="grok" connected={false}>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">{error.message}</p>
      </ProviderCard>
    );
  }

  return (
    <ProviderCard
      provider="grok"
      connected={!!data && !error}
      lastUpdated={data?.lastUpdated}
      error={error?.message}
    >
      {data && <GrokUsageDetails data={data} />}
      {data?.source && data.source.machineId !== "local" && <p className="text-xs text-zinc-400 dark:text-zinc-500">from {data.source.label ?? data.source.machineId}</p>}
    </ProviderCard>
  );
}
