"use client";

import { useState } from "react";
import { useCurrentMinute } from "@/hooks/use-now";

type Preset = "today" | "7d" | "30d" | "all";
export interface AnalyticsRange { from: number; to: number }

export function useAnalyticsRange() {
  const [preset, setPeriod] = useState<Preset>("7d");
  const [custom, setCustom] = useState<AnalyticsRange | null>(null);
  const minute = useCurrentMinute();
  // Account quotas keep their own reset windows. Activity uses whole local
  // calendar dates, including today, matching the collector's daily buckets.
  const start = new Date(minute);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  start.setDate(start.getDate() - (preset === "30d" ? 29 : preset === "7d" ? 6 : 0));
  return {
    ready: minute > 0,
    preset: custom ? "custom" as const : preset,
    range: custom ?? { from: preset === "all" ? 0 : Math.max(0, start.getTime()), to: end.getTime() },
    setPreset(next: Preset) { setCustom(null); setPeriod(next); },
    setCustomRange(from: number, to: number) { setCustom({ from, to }); },
  };
}

export type AnalyticsPeriod = ReturnType<typeof useAnalyticsRange>;
