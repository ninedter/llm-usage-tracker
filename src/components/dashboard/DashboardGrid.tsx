"use client";

import { ClaudeCard } from "@/components/providers/ClaudeCard";
import { OpenAICard } from "@/components/providers/OpenAICard";
import { AntigravityCard } from "@/components/providers/AntigravityCard";
import { GrokCard } from "@/components/providers/GrokCard";

export function DashboardGrid() {
  return (
    <section aria-label="Provider usage">
      <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-2 xl:grid-cols-4">
        <ClaudeCard />
        <OpenAICard />
        <GrokCard />
        <AntigravityCard />
      </div>
    </section>
  );
}
