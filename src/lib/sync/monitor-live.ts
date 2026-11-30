import type { FrontierCall, FrontierSource } from "@/lib/monitor/frontier-types";

export const MONITOR_LIVE_MAX_CALLS = 300;
export const MONITOR_LIVE_MAX_STRING = 512;
export const LIVE_PENDING_FRESH_MS = 150_000;
export const LIVE_WINDOW_MS = 300_000;
export const LIVE_FUTURE_SKEW_MS = 60_000;

export interface MonitorLivePayload {
  grok: FrontierSource | null;
  antigravity: FrontierSource | null;
}

const callKinds: FrontierCall["kind"][] = ["started", "completed", "cancelled", "failed", "tool_call", "tool_result"];
const states: FrontierSource["state"][] = ["ready", "missing", "error"];
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const hasOnlyKeys = (value: Record<string, unknown>, keys: string[]): boolean =>
  Object.keys(value).every(key => keys.includes(key));
const shortString = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MONITOR_LIVE_MAX_STRING;
const timestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

function validCall(value: unknown): value is FrontierCall {
  if (!record(value) || !hasOnlyKeys(value, ["id", "sessionId", "model", "kind", "at", "startedAt", "tool"])) return false;
  return shortString(value.id) && value.id.length > 0
    && shortString(value.sessionId) && value.sessionId.length > 0
    && (value.model === null || shortString(value.model))
    && callKinds.includes(value.kind as FrontierCall["kind"])
    && timestamp(value.at)
    && (!("startedAt" in value) || timestamp(value.startedAt))
    && (!("tool" in value) || shortString(value.tool));
}

function validSource(value: unknown): value is FrontierSource {
  return record(value) && hasOnlyKeys(value, ["state", "calls"])
    && states.includes(value.state as FrontierSource["state"])
    && Array.isArray(value.calls) && value.calls.length <= MONITOR_LIVE_MAX_CALLS
    && value.calls.every(validCall);
}

export function parseMonitorLive(payload: unknown): MonitorLivePayload | null {
  if (!record(payload) || Object.keys(payload).length !== 2 || !hasOnlyKeys(payload, ["grok", "antigravity"])) return null;
  if (payload.grok !== null && !validSource(payload.grok)) return null;
  if (payload.antigravity !== null && !validSource(payload.antigravity)) return null;
  return payload as unknown as MonitorLivePayload;
}

export function ageRemoteSource(source: FrontierSource, receivedAt: number, now: number): FrontierSource {
  if (now - receivedAt > LIVE_WINDOW_MS) return { state: "missing", calls: [] };
  return {
    state: source.state,
    calls: source.calls.filter(call => {
      if (call.at > now + LIVE_FUTURE_SKEW_MS) return false;
      if (call.kind === "started") return now - receivedAt <= LIVE_PENDING_FRESH_MS;
      return call.at >= now - LIVE_WINDOW_MS;
    }),
  };
}
