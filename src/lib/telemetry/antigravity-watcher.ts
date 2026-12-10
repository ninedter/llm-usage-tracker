import { readAntigravityUsage } from "@/lib/providers/antigravity-client";
import type { AntigravityQuota } from "@/types";
import { currentAntigravityQuota } from "@/lib/usage/antigravity";
import { ingestAntigravityCalls } from "./antigravity-calls";
import { recordQuotaSample } from "./store";

const CALLS_MS = 2_000;
const QUOTA_MS = 60_000;
const watcherKey = Symbol.for("llm-usage-tracker.antigravity-watcher");

type WatcherHandle = {
  callsTimer: ReturnType<typeof setInterval>;
  quotaTimer: ReturnType<typeof setInterval>;
};

type Lane = "calls" | "quota";

const globals = globalThis as typeof globalThis & Record<symbol, WatcherHandle | undefined>;

/** File observations have no stable account id. Disabled pools and amount-only pools are not samples. */
export function recordAntigravityQuota(): number {
  const observation = currentAntigravityQuota(readAntigravityUsage() ?? undefined);
  if (!observation?.quotas.length) return 0;
  const observedAt = Date.parse(observation.observedAt);
  if (!Number.isFinite(observedAt)) return 0;
  let inserted = 0;
  for (const pool of observation.quotas) {
    if (pool.disabled || pool.remainingPercent === null) continue;
    const resetsAt = parsedReset(pool.resetTime);
    if (resetsAt === undefined) continue;
    if (recordQuotaSample({
      provider: "google",
      account_key: "default",
      window_key: `antigravity:${pool.name}`,
      used_percent: 100 - pool.remainingPercent,
      resets_at: resetsAt,
      observed_at: observedAt,
      source: "file",
      thread_id: null,
    })) inserted += 1;
  }
  return inserted;
}

function parsedReset(resetTime: AntigravityQuota["resetTime"]): number | null | undefined {
  if (resetTime === null) return null;
  const parsed = Date.parse(resetTime);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function logFailure(lane: Lane, error: unknown): void {
  // Error messages from parsers can quote file text. Keep the class or filesystem code only.
  const coded = typeof error === "object" && error !== null && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
  const reason = typeof coded === "string" && coded.length > 0
    ? coded
    : error instanceof Error ? error.name : "unknown";
  console.error(`[antigravity-telemetry] ${lane} tick failed: ${reason}`);
}

function stopOf(handle: WatcherHandle): () => void {
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(handle.callsTimer);
    clearInterval(handle.quotaTimer);
    if (globals[watcherKey] === handle) delete globals[watcherKey];
  };
}

export function startAntigravityTelemetryWatcher(): () => void {
  const existing = globals[watcherKey];
  if (existing) return stopOf(existing);

  const running: Record<Lane, boolean> = { calls: false, quota: false };
  const run = (lane: Lane, tick: () => void): void => {
    if (running[lane]) return;
    running[lane] = true;
    try {
      tick();
    } catch (error) {
      logFailure(lane, error);
    } finally {
      running[lane] = false;
    }
  };

  const callsTick = () => run("calls", () => {
    ingestAntigravityCalls({ now: Date.now() });
  });
  const quotaTick = () => run("quota", () => {
    recordAntigravityQuota();
  });

  callsTick();
  quotaTick();
  const callsTimer = setInterval(callsTick, CALLS_MS);
  callsTimer.unref?.();
  const quotaTimer = setInterval(quotaTick, QUOTA_MS);
  quotaTimer.unref?.();
  const handle: WatcherHandle = { callsTimer, quotaTimer };
  globals[watcherKey] = handle;
  return stopOf(handle);
}
