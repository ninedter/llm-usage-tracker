import { abandonStaleSessions, archiveStaleAgents, runRetentionIfDue } from "@/lib/db";

let nextSweep = 0;

/** Share the existing housekeeping between legacy stats and the live snapshot. */
export function maintainMonitor(now = Date.now()) {
  if (now < nextSweep) return;
  nextSweep = now + 30_000;
  try {
    abandonStaleSessions();
    archiveStaleAgents();
    runRetentionIfDue(now);
  } catch (error) {
    console.error("[monitor] maintenance failed", error);
  }
}
