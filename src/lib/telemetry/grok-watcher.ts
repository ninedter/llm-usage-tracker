import { lstatSync } from "node:fs";
import { sessionRoot } from "@/lib/monitor/grok-live";
import { pollGrokSessions } from "./grok-ingest";
import { recordGrokQuota } from "./grok-quota";
import { closeIdleTelemetrySessions } from "./session-rows";

const DEFAULT_INTERVAL_MS = 4_000;
const DEFAULT_QUOTA_MS = 60_000;

function hasSessionRoot(): boolean {
  return lstatSync(sessionRoot(), { throwIfNoEntry: false })?.isDirectory() ?? false;
}

export function startGrokTelemetryWatcher(opts?: { intervalMs?: number; quotaMs?: number }): () => void {
  const pollTick = () => {
    try {
      if (hasSessionRoot()) pollGrokSessions({ now: Date.now() });
    } catch (error) {
      console.error("[grok-telemetry] poll failed:", error);
    }
    try {
      closeIdleTelemetrySessions(Date.now());
    } catch (error) {
      console.error("[grok-telemetry] closing idle sessions failed:", error);
    }
  };

  const quotaTick = () => {
    try {
      recordGrokQuota();
    } catch (error) {
      console.error("[grok-telemetry] quota poll failed:", error);
    }
  };

  pollTick();
  quotaTick();

  const pollTimer = setInterval(pollTick, opts?.intervalMs ?? DEFAULT_INTERVAL_MS);
  pollTimer.unref?.();

  const quotaTimer = setInterval(quotaTick, opts?.quotaMs ?? DEFAULT_QUOTA_MS);
  quotaTimer.unref?.();

  return () => {
    clearInterval(pollTimer);
    clearInterval(quotaTimer);
  };
}
