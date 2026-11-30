import { getDb } from "@/lib/db";
import { readAntigravityLive } from "@/lib/monitor/antigravity-live";
import type { FrontierSource } from "@/lib/monitor/frontier-types";
import { readGrokLive } from "@/lib/monitor/grok-live";
import { MONITOR_LIVE_MAX_CALLS, type MonitorLivePayload } from "./monitor-live";
import { fitSnapshot } from "./snapshots";
import type { SyncSnapshot } from "./types";

export interface LocalChangeMarker { seq: number; eventId: number }

export function readLocalChangeMarker(): LocalChangeMarker {
  const db = getDb();
  const seq = db.prepare("SELECT seq FROM sync_counter WHERE id = 1").get() as { seq: number };
  const event = db.prepare("SELECT COALESCE(MAX(id), 0) AS eventId FROM agent_events").get() as { eventId: number };
  return { seq: seq.seq, eventId: event.eventId };
}

export function sameMarker(a: LocalChangeMarker | null, b: LocalChangeMarker): boolean {
  return a !== null && a.seq === b.seq && a.eventId === b.eventId;
}

function capped(source: FrontierSource): FrontierSource {
  return { state: source.state, calls: [...source.calls].sort((a, b) => b.at - a.at).slice(0, MONITOR_LIVE_MAX_CALLS) };
}

export function buildMonitorLive(now: number): { snapshot: SyncSnapshot | null; warning: string | null } {
  const warnings: string[] = [];
  const read = (provider: "grok" | "antigravity", reader: (now: number) => FrontierSource): FrontierSource | null => {
    try { return capped(reader(now)); }
    catch { warnings.push(`${provider} live calls are unreadable`); return null; }
  };
  const payload: MonitorLivePayload = {
    grok: read("grok", readGrokLive),
    antigravity: read("antigravity", readAntigravityLive),
  };
  const fitted = fitSnapshot("monitor_live", payload, now);
  if (fitted.warning) warnings.push(fitted.warning);
  return { snapshot: fitted.snapshot, warning: warnings.length ? warnings.join("; ") : null };
}

export const MONITOR_LIVE_KEEPALIVE_MS = 60_000;

interface AckedSource {
  ids: Set<string>;
  pendingIds: Set<string>;
  state: FrontierSource["state"] | null;
}

function sourceState(source: FrontierSource | null): AckedSource {
  return {
    ids: new Set(source?.calls.map(call => call.id)),
    pendingIds: new Set(source?.calls.filter(call => call.kind === "started").map(call => call.id)),
    state: source?.state ?? null,
  };
}

function changed(current: AckedSource, previous: AckedSource): boolean {
  return current.state !== previous.state
    || [...current.ids].some(id => !previous.ids.has(id))
    || current.pendingIds.size !== previous.pendingIds.size
    || [...current.pendingIds].some(id => !previous.pendingIds.has(id));
}

export class MonitorLiveTracker {
  private last: { grok: AckedSource; antigravity: AckedSource; at: number } | null = null;

  due(payload: MonitorLivePayload, now: number): boolean {
    const grok = sourceState(payload.grok);
    const antigravity = sourceState(payload.antigravity);
    if (!this.last) return grok.ids.size > 0 || antigravity.ids.size > 0;
    return changed(grok, this.last.grok)
      || changed(antigravity, this.last.antigravity)
      || (grok.pendingIds.size > 0 || antigravity.pendingIds.size > 0)
        && now - this.last.at >= MONITOR_LIVE_KEEPALIVE_MS;
  }

  acked(payload: MonitorLivePayload, now: number): void {
    this.last = { grok: sourceState(payload.grok), antigravity: sourceState(payload.antigravity), at: now };
  }
}
