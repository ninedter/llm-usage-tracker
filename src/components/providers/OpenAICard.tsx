"use client";

import { useOpenAIUsage } from "@/hooks/use-usage-data";
import { ProviderCard } from "@/components/dashboard/ProviderCard";
import { UsageBar } from "@/components/dashboard/UsageBar";
import { UsageStat } from "@/components/dashboard/UsageStat";
import { ResetCredits } from "@/components/dashboard/ResetCredits";
import { CreditSection } from "@/components/dashboard/CreditSection";
import { CardSkeleton } from "@/components/ui/Skeleton";
import { openaiCreditSummary } from "@/lib/usage/credits";

export function OpenAICard() {
  const { data, error, isLoading } = useOpenAIUsage();

  // A retry in flight after an error is not a first load: keep the error UI up
  if (isLoading && !data && !error) return <CardSkeleton />;

  // Only a definitive "no credentials" answer earns the setup placeholder —
  // even over stale data, so deleting credentials clears the card. Any other
  // failure keeps whatever data we have and shows the error banner.
  if (error?.code === "MISSING_CREDENTIALS") {
    return (
      <ProviderCard
        provider="openai"
        connected={false}
      >
        <p className="text-sm text-zinc-500">
          Run <code className="rounded bg-zinc-100 px-1 dark:bg-zinc-800">codex login</code>{" "}
          to connect your ChatGPT account and track OpenAI usage.
        </p>
      </ProviderCard>
    );
  }

  return (
    <ProviderCard
      provider="openai"
      connected={!!data && !error}
      lastUpdated={data?.lastUpdated}
      error={error?.message}
    >
      {data && (
        <>
          {data.windows.map((w) => (
            <UsageBar
              key={w.label}
              label={w.label}
              percentage={w.percentage}
              level={w.level}
              resetTime={w.resetTime}
            />
          ))}

          {data.featureLimits.length > 0 && (
            <div className="ml-3 space-y-2 border-l-2 border-zinc-200 pl-3 dark:border-zinc-700">
              {data.featureLimits.map((w) => (
                <UsageBar
                  key={w.label}
                  label={w.label}
                  percentage={w.percentage}
                  level={w.level}
                  resetTime={w.resetTime}
                />
              ))}
            </div>
          )}

          {data.resetCreditsAvailable != null && (
            <ResetCredits available={data.resetCreditsAvailable} credits={data.resetCredits} noun="rate-limit reset" />
          )}

          {/* Same order and format as the Claude card: resets, then add-on credits */}
          {(data.credits || data.creditsDepleted) && (
            <CreditSection alert={data.creditsDepleted ? "Depleted" : undefined}>
              {data.credits?.unlimited || data.credits?.hasCredits ? (
                <UsageStat label="Credit balance" value={openaiCreditSummary(data) ?? ""} />
              ) : (
                <p className="text-xs text-zinc-400 dark:text-zinc-500">
                  {openaiCreditSummary(data) ?? "No credits"}
                </p>
              )}
            </CreditSection>
          )}

          <p className="text-xs text-zinc-400 dark:text-zinc-500">
            ChatGPT{data.planType ? ` ${data.planType}` : ""} subscription usage
            via Codex CLI credentials.
          </p>
        </>
      )}
    </ProviderCard>
  );
}
