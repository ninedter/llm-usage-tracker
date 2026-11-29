"use client";

import { UsageBar } from "@/components/dashboard/UsageBar";
import { CreditSection } from "@/components/dashboard/CreditSection";
import { getUsageLevel } from "@/lib/constants";
import { formatMoney } from "@/lib/format";
import type { GrokUsageData } from "@/types";

const percent = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 2,
});

export function GrokUsageDetails({ data }: { data: GrokUsageData }) {
  const plan = [...new Set([data.planName.trim(), data.planLabel.trim()])].filter(Boolean);
  if (data.isTrial) plan.push("Trial");

  return (
    <>
      <WeeklyWindow data={data} />

      {data.stale && !data.windowReset && (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          This reading is more than a day old. Open Grok Bot to refresh.
        </p>
      )}

      {data.onDemand && <OnDemand credit={data.onDemand} />}

      <p className="text-xs text-zinc-400 dark:text-zinc-500">
        {["Usage from Grok Bot", ...plan].join(" · ")}
      </p>
    </>
  );
}

function WeeklyWindow({ data }: { data: GrokUsageData }) {
  const { weekly, windowReset } = data;
  if (windowReset || !weekly || !Number.isFinite(weekly.percentage)) {
    return (
      <p className="text-sm text-zinc-500 dark:text-zinc-400">
        {windowReset
          ? "The weekly window has reset. Open Grok Bot to refresh."
          : "Weekly usage is unavailable for this reading."}
      </p>
    );
  }

  const hundredthsUsed = Math.round(weekly.percentage * 100);
  const remaining = Math.max(0, 10_000 - hundredthsUsed) / 100;
  return (
    <UsageBar
      label="7-Day Window"
      percentage={weekly.percentage}
      percentageLabel={percent.format(hundredthsUsed / 100) + "%"}
      level={weekly.level}
      detail={percent.format(remaining) + "% remaining"}
      resetTime={weekly.resetTime}
    />
  );
}

function OnDemand({ credit }: { credit: NonNullable<GrokUsageData["onDemand"]> }) {
  const { used, limit, currency } = credit;
  const spent = formatMoney(used, currency);
  return (
    <CreditSection title="On-demand usage">
      {limit !== null && limit > 0 ? (
        <>
          <UsageBar
            label="On-demand spend"
            percentage={used / limit * 100}
            level={getUsageLevel(used / limit * 100)}
            used={spent}
            limit={formatMoney(limit, currency)}
          />
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {used <= limit
              ? formatMoney(limit - used, currency) + " left"
              : formatMoney(used - limit, currency) + " over allowance"}
          </p>
        </>
      ) : (
        <p className="text-sm text-zinc-600 dark:text-zinc-300">
          {spent} spent · {limit === null ? "no allowance cap" : formatMoney(limit, currency) + " allowance"}
        </p>
      )}
    </CreditSection>
  );
}
