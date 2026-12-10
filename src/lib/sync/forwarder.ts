import { getLiveMonitorEnabled, getSyncIntervalMinutes, setLiveMonitorEnabled, setSyncIntervalMinutes, SYNC_INTERVAL_PRESETS } from "@/lib/db";
import { commitOutboxPage, isCollectorMode, MONITOR_STREAMS, readOutboxPage, type OutboxPage } from "@/lib/sync/outbox";
import { buildSnapshots, SnapshotTracker } from "@/lib/sync/snapshots";
import { buildMonitorLive, MonitorLiveTracker, readLocalChangeMarker, sameMarker, type LocalChangeMarker } from "@/lib/sync/live-change";
import { MAX_BATCH_SIZE } from "@/lib/machine";
import type { MonitorLivePayload } from "@/lib/sync/monitor-live";
import type { SyncResponse, SyncSnapshot } from "@/lib/sync/types";
import type { CollectorStatus, SyncStream } from "@/types";
export type { CollectorStatus } from "@/types";

const NON_BACKFILL_STREAMS: readonly SyncStream[] = [...MONITOR_STREAMS, "token_usage", "daily_usage", "quota_samples"];
const BACKFILL_STREAMS: readonly SyncStream[] = ["model_calls_backfill", "tool_steps_backfill", "turns_backfill"];

interface ForwarderOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

type SendResult = "sent" | "idle" | "backoff" | "halted";

interface ForwarderState {
  tracker: SnapshotTracker;
  liveTracker: MonitorLiveTracker;
  started: boolean;
  options: ForwarderOptions;
  status: CollectorStatus | null;
  timer: unknown;
  liveTimer: unknown;
  liveTicks: number;
  lastMarker: LocalChangeMarker | null;
  liveBacklog: boolean;
  fullWarnings: string[];
  liveWarnings: string[];
  inFlight: Promise<SendResult> | null;
  inFlightKind: "full" | "live" | null;
  failures: number;
  pageLimit: number;
}

const forwarderKey = Symbol.for("llm-usage-tracker.sync-forwarder");
const globals = globalThis as typeof globalThis & Record<symbol, ForwarderState | undefined>;
const state = globals[forwarderKey] ??= {
  tracker: new SnapshotTracker(), liveTracker: new MonitorLiveTracker(), started: false, options: {}, status: null,
  timer: undefined, liveTimer: undefined, liveTicks: 0, lastMarker: null,
  liveBacklog: false, fullWarnings: [], liveWarnings: [],
  inFlight: null, inFlightKind: null, failures: 0, pageLimit: MAX_BATCH_SIZE,
};

function now(): number { return (state.options.now ?? Date.now)(); }
function setTimer(fn: () => void, ms: number): unknown { return (state.options.setTimer ?? setTimeout)(fn, ms); }
function clearTimer(t: unknown): void { (state.options.clearTimer ?? clearTimeout)(t as ReturnType<typeof setTimeout>); }

function redact(value: unknown): string {
  const raw = value instanceof Error ? value.message : String(value);
  const token = process.env.INGEST_TOKEN;
  return token ? raw.split(token).join("[REDACTED]") : raw;
}

function log(...parts: unknown[]): void {
  console.warn("[collector-sync]", ...parts.map(redact));
}

function currentStatus(): CollectorStatus {
  if (!state.status) {
    state.status = {
      hub_url: process.env.HUB_URL!, machine_id: process.env.MACHINE_ID!,
      state: process.env.INGEST_TOKEN ? "ok" : "halted",
      interval_minutes: getSyncIntervalMinutes("collector_interval_minutes"),
      last_success_at: null, next_sync_at: null,
      live_enabled: getLiveMonitorEnabled("collector_live_monitor_enabled"),
      last_live_at: null, live_requests_total: 0,
      last_error: process.env.INGEST_TOKEN ? null : "INGEST_TOKEN is not set",
      rejected_total: 0, snapshot_warnings: [],
    };
  }
  return state.status;
}

function updateWarnings(): void {
  currentStatus().snapshot_warnings = [...new Set([...state.fullWarnings, ...state.liveWarnings])];
}

function cancelTimer(): void {
  if (state.timer !== undefined) clearTimer(state.timer);
  state.timer = undefined;
  if (state.status) state.status.next_sync_at = null;
}

function schedule(ms: number): void {
  cancelTimer();
  const current = currentStatus();
  if (!state.started || current.state === "halted") return;
  current.next_sync_at = now() + ms;
  state.timer = setTimer(() => {
    state.timer = undefined;
    current.next_sync_at = null;
    void runSync(current.state === "backoff" ? "retry" : "schedule");
  }, ms);
}

function armLiveTimer(): void {
  const current = currentStatus();
  if (state.liveTimer !== undefined || !state.started || !current.live_enabled || current.state === "halted" || current.state === "backoff") return;
  state.liveTimer = setTimer(() => {
    state.liveTimer = undefined;
    void runLiveTick();
    armLiveTimer();
  }, 2000);
}

function cancelLiveTimer(): void {
  if (state.liveTimer !== undefined) clearTimer(state.liveTimer);
  state.liveTimer = undefined;
}

function backoff(error: unknown): "backoff" {
  const current = currentStatus();
  current.state = "backoff";
  current.last_error = redact(error);
  cancelLiveTimer();
  log("sync failed:", error);
  const base = Math.min(30_000 * 2 ** Math.min(state.failures, 20), current.interval_minutes * 60_000);
  state.failures++;
  schedule(Math.round(base * (0.8 + 0.4 * Math.random())));
  return "backoff";
}

function validResponse(value: unknown): value is SyncResponse {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<SyncResponse>;
  return Array.isArray(data.rejected) && data.rejected.every(row =>
    row && typeof row.stream === "string" && typeof row.key === "string" && typeof row.reason === "string") && !!data.config &&
    SYNC_INTERVAL_PRESETS.some(minutes => minutes === data.config?.sync_interval_minutes) &&
    (data.config.live_monitor_enabled === undefined || typeof data.config.live_monitor_enabled === "boolean");
}

function applyConfig(data: SyncResponse): void {
  const current = currentStatus();
  if (data.config.sync_interval_minutes !== current.interval_minutes) {
    setSyncIntervalMinutes("collector_interval_minutes", data.config.sync_interval_minutes);
    current.interval_minutes = data.config.sync_interval_minutes;
  }
  if (data.config.live_monitor_enabled !== undefined) {
    setLiveMonitorEnabled("collector_live_monitor_enabled", data.config.live_monitor_enabled);
    current.live_enabled = data.config.live_monitor_enabled;
    if (!current.live_enabled) cancelLiveTimer();
  }
}

async function postPage(page: OutboxPage, snapshots: SyncSnapshot[]): Promise<"ok" | "retry" | "backoff" | "halted"> {
  const current = currentStatus();
  current.live_requests_total += state.inFlightKind === "live" ? 1 : 0;
  let response: Response;
  try {
    response = await (state.options.fetchImpl ?? fetch)(`${process.env.HUB_URL!.replace(/\/+$/, "")}/api/ingest/v1/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.INGEST_TOKEN}` },
      body: JSON.stringify({ machine_id: process.env.MACHINE_ID, label: process.env.MACHINE_LABEL, ...page.batch, snapshots }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) { return backoff(error); }
  if (response.status === 401 || response.status === 403) {
    current.state = "halted";
    current.last_error = "hub rejected the ingest token";
    cancelTimer();
    cancelLiveTimer();
    log(current.last_error);
    return "halted";
  }
  if (response.status === 413) {
    if (state.pageLimit === 1) return backoff("hub rejected a one-row sync page as too large");
    state.pageLimit = Math.max(1, Math.floor(state.pageLimit / 2));
    return "retry";
  }
  if (!response.ok) return backoff(`hub returned HTTP ${response.status}`);
  let data: unknown;
  try {
    const json: unknown = await response.json();
    data = json && typeof json === "object" && "success" in json && json.success === true && "data" in json ? json.data : null;
  } catch (error) { return backoff(error); }
  if (!validResponse(data)) return backoff("hub returned an invalid sync response");
  for (const field of ["model_calls", "tool_steps", "turns", "deletions", "quota_samples"] as const) {
    if (!page.batch[field]?.length) continue;
    // A POST selects one tier, so the first row identifies the whole array's logical stream.
    const stream: SyncStream = field !== "deletions" && field !== "quota_samples" && page.batch[field]?.[0].origin === "backfill"
      ? `${field}_backfill` : field;
    if (!Number.isFinite(data.accepted?.[stream])) return backoff(`hub did not acknowledge ${stream}`);
  }
  commitOutboxPage(page);
  state.pageLimit = MAX_BATCH_SIZE;
  for (const rejected of data.rejected) {
    current.rejected_total++;
    log("rejected", rejected.stream, rejected.key, rejected.reason);
  }
  applyConfig(data);
  state.failures = 0;
  return "ok";
}

function hasRows(page: OutboxPage): boolean {
  return Object.values(page.batch).some(rows => rows.length > 0);
}

function readTier(streams: readonly SyncStream[]): OutboxPage {
  const next: OutboxPage["next"] = {};
  for (;;) {
    const page = readOutboxPage(state.pageLimit, streams, next, now());
    // A fresh position supersedes the earlier one for that stream only.
    Object.assign(next, page.next);
    if (hasRows(page) || !page.more) return { ...page, next };
  }
}

async function send(): Promise<"sent" | "idle" | "backoff" | "halted"> {
  const current = currentStatus();
  if (!process.env.INGEST_TOKEN) {
    current.state = "halted";
    current.last_error = "INGEST_TOKEN is not set";
    cancelTimer();
    return "halted";
  }
  current.state = "syncing";
  current.last_error = null;
  cancelTimer();
  let outcome: "idle" | "sent" | undefined;
  state.pageLimit = MAX_BATCH_SIZE;
  const built = buildSnapshots(now());
  state.fullWarnings = built.warnings;
  updateWarnings();
  const requestTime = now();
  let snapshots = built.snapshots.filter(snapshot => state.tracker.due(snapshot, requestTime));
  for (;;) {
    let page = readTier(NON_BACKFILL_STREAMS);
    if (!hasRows(page) && snapshots.length === 0) {
      const history = readTier(BACKFILL_STREAMS);
      const next = { ...page.next, ...history.next };
      if (hasRows(history)) page = history;
      else if (outcome !== undefined) break;
      page.next = next;
    }
    const result = await postPage(page, snapshots);
    if (result === "retry") continue;
    if (result !== "ok") return result;
    outcome = hasRows(page) || snapshots.length ? "sent" : "idle";
    for (const snapshot of snapshots) state.tracker.acked(snapshot, now());
    snapshots = [];
    current.last_success_at = now();
    state.failures = 0;
  }
  current.state = "ok";
  state.liveBacklog = false;
  schedule(current.interval_minutes * 60_000);
  armLiveTimer();
  return outcome;
}

async function sendLive(marker: LocalChangeMarker, snapshot: SyncSnapshot | null): Promise<SendResult> {
  const current = currentStatus();
  const page = readTier(MONITOR_STREAMS);
  if (!hasRows(page) && !snapshot) {
    state.liveBacklog = false;
    state.lastMarker = marker;
    return "idle";
  }
  const result = await postPage(page, snapshot ? [snapshot] : []);
  if (result === "retry") {
    state.liveBacklog = true;
    return "idle";
  }
  if (result !== "ok") return result;
  if (snapshot) state.liveTracker.acked(snapshot.payload as MonitorLivePayload, now());
  current.last_live_at = now();
  state.liveBacklog = page.more;
  if (!page.more) state.lastMarker = marker;
  return "sent";
}

export function runLiveTick(): Promise<"sent" | "idle" | "skipped" | "failed"> {
  const current = state.started && isCollectorMode() ? currentStatus() : null;
  if (!current || !current.live_enabled || current.state === "halted" || current.state === "backoff" || state.inFlight) return Promise.resolve("skipped");
  const marker = readLocalChangeMarker();
  const build = ++state.liveTicks % 2 === 0 ? buildMonitorLive(now()) : null;
  if (build) {
    state.liveWarnings = build.warning ? build.warning.split("; ") : [];
    updateWarnings();
  }
  const snapshot = build?.snapshot && state.liveTracker.due(build.snapshot.payload as MonitorLivePayload, now()) ? build.snapshot : null;
  if (sameMarker(state.lastMarker, marker) && !snapshot && !state.liveBacklog) return Promise.resolve("idle");
  state.inFlightKind = "live";
  const run = sendLive(marker, snapshot).catch(backoff)
    .finally(() => { state.inFlight = null; state.inFlightKind = null; });
  state.inFlight = run;
  return run.then(result =>
    result === "backoff" || result === "halted" ? "failed" as const :
    result === "idle" && state.liveBacklog ? "skipped" as const : result);
}

/** Start one collector loop per server process. */
export function startForwarder(opts: ForwarderOptions = {}): void {
  if (!isCollectorMode() || state.started) return;
  state.options = opts;
  state.started = true;
  currentStatus();
  void runSync("startup");
  armLiveTimer();
}

/** Concurrent callers share one network run. */
export function runSync(_reason: "startup" | "schedule" | "manual" | "retry"): Promise<"sent" | "idle" | "backoff" | "halted"> {
  void _reason;
  if (!isCollectorMode()) return Promise.resolve("idle");
  if (state.inFlightKind === "live" && state.inFlight) return state.inFlight.then(() => runSync(_reason));
  if (state.inFlight) return state.inFlight;
  if (currentStatus().state === "halted") return Promise.resolve("halted");
  state.inFlightKind = "full";
  state.inFlight = send().catch(backoff).finally(() => { state.inFlight = null; state.inFlightKind = null; });
  return state.inFlight;
}

export async function syncNow(): Promise<CollectorStatus> {
  if (!isCollectorMode()) throw new Error("NOT_A_COLLECTOR");
  const current = currentStatus();
  if (current.state === "halted") {
    current.state = "ok";
    current.last_error = null;
  }
  await runSync("manual");
  return { ...currentStatus() };
}

export function getCollectorStatus(): CollectorStatus | null {
  return isCollectorMode() ? { ...currentStatus() } : null;
}
