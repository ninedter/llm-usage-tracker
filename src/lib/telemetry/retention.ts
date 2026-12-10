import { getDb, getSetting, setSetting } from "@/lib/db";
import { maskLegacyEvents } from "./event-mask";
import { clearExpiredCallPreviews, clearExpiredStepPreviews, PREVIEW_MAX_AGE_MS } from "./store";

const intervalMs = 24 * 60 * 60 * 1000;
const timerKey = Symbol.for("llm-usage-tracker.preview-maintenance");
const globals = globalThis as typeof globalThis & Record<symbol, NodeJS.Timeout | undefined>;

export function clearExpiredPreviews(nowMs: number, maxAgeMs = PREVIEW_MAX_AGE_MS): { calls: number; steps: number } {
  const db = getDb();
  const cutoff = nowMs - maxAgeMs;
  return db.transaction(() => ({
    calls: clearExpiredCallPreviews(db, nowMs, cutoff),
    steps: clearExpiredStepPreviews(db, nowMs, cutoff),
  })).immediate();
}

export function maskExistingEvents(): number {
  return maskLegacyEvents(getDb());
}

function sweepDue(nowMs: number): boolean {
  const last = getSetting("last_preview_clear_at");
  return last === null || nowMs - Number(last) >= intervalMs || !Number.isFinite(Number(last));
}

export function clearPreviewsIfDue(nowMs: number): void {
  if (!sweepDue(nowMs)) return;
  getDb().transaction(() => {
    // Another process may have completed its sweep while we waited for the write lock.
    if (!sweepDue(nowMs)) return;
    clearExpiredPreviews(nowMs);
    setSetting("last_preview_clear_at", String(nowMs));
  }).immediate();
}

function runPreviewMaintenance(): void {
  try {
    clearPreviewsIfDue(Date.now());
  } catch (error) {
    console.error("[telemetry] preview maintenance failed", error);
  }
}

export function startPreviewMaintenance(): void {
  runPreviewMaintenance();
  if (globals[timerKey]) return;
  globals[timerKey] = setInterval(runPreviewMaintenance, intervalMs);
  globals[timerKey].unref();
}
