import { listAgents } from "@/lib/db";
import { getPolledWindows } from "@/lib/providers/usage-service";
import { isCollectorMode } from "@/lib/sync/outbox";
import { recordQuotaSample } from "@/lib/telemetry/store";
import type { DbProvider } from "@/types";

// The hub polls the account-wide Claude and OpenAI quotas: every 2 minutes
// while any machine has a working agent, otherwise every 10 minutes. Only
// these fresh polls may ask the store for a 15-minute heartbeat.
const CHECK_MS = 120_000;
const IDLE_MS = 600_000;
const HEARTBEAT_MS = 900_000;
const FLEET: readonly DbProvider[] = ["anthropic", "openai", "xai", "google"];
const POLLED = ["anthropic", "openai"] as const;

// One scheduler per process, including when instrumentation and another bundle load separate copies.
const samplerKey = Symbol.for("llm-usage-tracker.quota-sampler");
const samplerGlobals = globalThis as typeof globalThis & Record<symbol, (() => void) | undefined>;

/** Any working agent on any machine. Each lookup names its provider: the unscoped legacy view omits xai and google. */
function fleetWorking(): boolean {
  return FLEET.some(provider => listAgents({ current: true, status: "working", limit: 1, provider }).length > 0);
}

async function pollProvider(provider: (typeof POLLED)[number]): Promise<void> {
  try {
    // Change detection and heartbeat insertion belong to the store.
    for (const sample of await getPolledWindows(provider)) recordQuotaSample(sample, { heartbeatMs: HEARTBEAT_MS });
  } catch (error) {
    console.error(`[quota-sampler] ${provider} poll failed:`, error);
  }
}

export function startQuotaSampler(): () => void {
  if (isCollectorMode()) return () => undefined;
  const existing = samplerGlobals[samplerKey];
  if (existing) return existing;

  let inFlight = false;
  let lastAttemptAt = -Infinity;
  const poll = (): void => {
    inFlight = true;
    lastAttemptAt = Date.now();
    void Promise.allSettled(POLLED.map(pollProvider)).finally(() => { inFlight = false; });
  };
  const tick = (): void => {
    if (inFlight) return;
    try {
      if (Date.now() - lastAttemptAt >= IDLE_MS || fleetWorking()) poll();
    } catch (error) {
      console.error("[quota-sampler]", error);
    }
  };

  tick();
  const timer = setInterval(tick, CHECK_MS);
  timer.unref?.();
  const stop = (): void => {
    clearInterval(timer);
    if (samplerGlobals[samplerKey] === stop) delete samplerGlobals[samplerKey];
  };
  samplerGlobals[samplerKey] = stop;
  return stop;
}
