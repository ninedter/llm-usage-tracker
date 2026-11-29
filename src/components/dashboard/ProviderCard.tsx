"use client";

import Image from "next/image";
import { ConnectionBadge } from "@/components/ui/StatusBadge";
import { PROVIDER_INFO } from "@/lib/constants";
import type { ProviderId } from "@/types";

const productIcons = {
  claude: "/icons/providers/claude.svg",
  openai: "/icons/providers/chatgpt.svg",
  grok: "/icons/providers/grok.svg",
  antigravity: "/icons/providers/antigravity.svg",
} satisfies Record<ProviderId, string>;

interface ProviderCardProps {
  provider: ProviderId;
  connected: boolean;
  lastUpdated?: string;
  error?: string;
  children: React.ReactNode;
}

export function ProviderCard({
  provider,
  connected,
  lastUpdated,
  error,
  children,
}: ProviderCardProps) {
  const { displayName, color } = PROVIDER_INFO[provider];
  const monochrome = provider === "openai" || provider === "grok";
  return (
    <div className="flex h-full flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
      {/* Header accent line */}
      <div className="h-1 flex-shrink-0" style={{ backgroundColor: color }} />

      <div className="flex flex-1 flex-col p-5">
        {/* Header */}
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div
              className="flex size-8 shrink-0 items-center justify-center rounded-lg"
              style={{ backgroundColor: color + "20" }}
            >
              <Image
                src={productIcons[provider]}
                alt=""
                width={20}
                height={20}
                unoptimized
                className={`size-5 shrink-0 object-contain${monochrome ? " dark:invert" : ""}`}
              />
            </div>
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              {displayName}
            </h3>
          </div>
          <ConnectionBadge
            status={connected ? "connected" : error ? "error" : "unconfigured"}
          />
        </div>

        {/* Error state */}
        {error && (
          <div className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-900/20 dark:text-red-400">
            {error}
          </div>
        )}

        {/* Content */}
        <div className="flex-1 space-y-4">{children}</div>

        {/* Footer */}
        {lastUpdated && (
          <p className="mt-4 text-xs text-zinc-400 dark:text-zinc-500">
            Updated <time dateTime={lastUpdated} title={new Date(lastUpdated).toLocaleString()}>{formatRelativeTime(lastUpdated)}</time>
          </p>
        )}
      </div>
    </div>
  );
}

function formatRelativeTime(iso: string): string {
  try {
    const date = new Date(iso);
    const now = new Date();
    const diffSec = Math.floor((now.getTime() - date.getTime()) / 1000);

    if (diffSec < 10) return "just now";
    if (diffSec < 60) return `${diffSec}s ago`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    return `${Math.floor(diffSec / 3600)}h ago`;
  } catch {
    return "";
  }
}
