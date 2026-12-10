import { ownsCodexRecord } from "@/lib/providers/codex-rollout";
import { OpenAIClient } from "@/lib/providers/openai-client";
import type { QuotaSampleRow } from "@/types";

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function decodeCodexQuota(record: unknown, threadId: string, account?: () => string): QuotaSampleRow[] {
  const event = object(record);
  const payload = object(event?.payload);
  if (event?.type !== "event_msg" || payload?.type !== "token_count" || !ownsCodexRecord(record, threadId, null)) return [];

  const limits = object(payload.rate_limits);
  const observedAt = typeof event.timestamp === "string" ? Date.parse(event.timestamp) : NaN;
  if (!limits || !Number.isFinite(observedAt) || observedAt < 0) return [];

  const samples: QuotaSampleRow[] = [];
  let accountKey: string | undefined;
  for (const raw of [limits.primary, limits.secondary]) {
    const window = object(raw);
    if (!window) continue;
    const { used_percent: percent, window_minutes: minutes } = window;
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) continue;
    if (typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes <= 0) continue;

    const seconds = window.resets_at ?? window.reset_at;
    const resetMs = typeof seconds === "number" ? seconds * 1000 : NaN;
    accountKey ??= account?.() ?? OpenAIClient.readCodexAuth()?.accountId ?? "default";
    samples.push({
      provider: "openai", account_key: accountKey, window_key: `codex:${minutes}m`, used_percent: percent,
      resets_at: Number.isSafeInteger(resetMs) && resetMs >= 0 ? resetMs : null,
      observed_at: observedAt, source: "rollout", thread_id: threadId,
    });
  }
  return samples;
}
