import { getSyncIntervalMinutes, setSyncIntervalMinutes, SYNC_INTERVAL_PRESETS } from "@/lib/db";
import { commitOutboxPage, isCollectorMode, readOutboxPage } from "@/lib/sync/outbox";
import { buildSnapshots, SnapshotTracker } from "@/lib/sync/snapshots";
import { MAX_BATCH_SIZE } from "@/lib/machine";
import type { SyncResponse } from "@/lib/sync/types";
import type { CollectorStatus } from "@/types";
export type { CollectorStatus } from "@/types";

interface ForwarderOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

type SendResult = "sent" | "idle" | "backoff" | "halted";

interface ForwarderState {
  tracker: SnapshotTracker;
  started: boolean;
  options: ForwarderOptions;
  status: CollectorStatus | null;
  timer: unknown;
  inFlight: Promise<SendResult> | null;
  failures: number;
  pageLimit: number;
}

const forwarderKey = Symbol.for("llm-usage-tracker.sync-forwarder");
const globals = globalThis as typeof globalThis & Record<symbol, ForwarderState | undefined>;
const state = globals[forwarderKey] ??= {
  tracker: new SnapshotTracker(), started: false, options: {}, status: null,
  timer: undefined, inFlight: null, failures: 0, pageLimit: MAX_BATCH_SIZE,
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
      last_error: process.env.INGEST_TOKEN ? null : "INGEST_TOKEN is not set",
      rejected_total: 0, snapshot_warnings: [],
    };
  }
  return state.status;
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

function backoff(error: unknown): "backoff" {
  const current = currentStatus();
  current.state = "backoff";
  current.last_error = redact(error);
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
    SYNC_INTERVAL_PRESETS.some(minutes => minutes === data.config?.sync_interval_minutes);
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
  let sentRows = false;
  state.pageLimit = MAX_BATCH_SIZE;
  const built = buildSnapshots(now());
  current.snapshot_warnings = built.warnings;
  for (;;) {
    const page = readOutboxPage(state.pageLimit);
    const requestTime = now();
    const snapshots = built.snapshots.filter(snapshot => state.tracker.due(snapshot, requestTime));
    sentRows ||= Object.values(page.batch).some(rows => rows.length > 0) || snapshots.length > 0;
    let response: Response;
    try {
      response = await (state.options.fetchImpl ?? fetch)(`${process.env.HUB_URL!.replace(/\/+$/, "")}/api/ingest/v1/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.INGEST_TOKEN}` },
        body: JSON.stringify({ machine_id: process.env.MACHINE_ID, label: process.env.MACHINE_LABEL, ...page.batch, snapshots }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      return backoff(error);
    }
    if (response.status === 401 || response.status === 403) {
      current.state = "halted";
      current.last_error = "hub rejected the ingest token";
      cancelTimer();
      log(current.last_error);
      return "halted";
    }
    if (response.status === 413) {
      if (state.pageLimit === 1) return backoff("hub rejected a one-row sync page as too large");
      state.pageLimit = Math.max(1, Math.floor(state.pageLimit / 2));
      continue;
    }
    if (!response.ok) return backoff(`hub returned HTTP ${response.status}`);

    let data: unknown;
    try {
      const json: unknown = await response.json();
      data = json && typeof json === "object" && "success" in json && json.success === true && "data" in json ? json.data : null;
    } catch (error) {
      return backoff(error);
    }
    if (!validResponse(data)) return backoff("hub returned an invalid sync response");

    commitOutboxPage(page);
    state.pageLimit = MAX_BATCH_SIZE;
    for (const snapshot of snapshots) state.tracker.acked(snapshot, now());
    for (const rejected of data.rejected) {
      current.rejected_total++;
      log("rejected", rejected.stream, rejected.key, rejected.reason);
    }
    if (data.config.sync_interval_minutes !== current.interval_minutes) {
      setSyncIntervalMinutes("collector_interval_minutes", data.config.sync_interval_minutes);
      current.interval_minutes = data.config.sync_interval_minutes;
    }
    current.last_success_at = now();
    state.failures = 0;
    if (!page.more) break;
  }
  current.state = "ok";
  schedule(current.interval_minutes * 60_000);
  return sentRows ? "sent" : "idle";
}

/** Start one collector loop per server process. */
export function startForwarder(opts: ForwarderOptions = {}): void {
  if (!isCollectorMode() || state.started) return;
  state.options = opts;
  state.started = true;
  currentStatus();
  void runSync("startup");
}

/** Concurrent callers share one network run. */
export function runSync(_reason: "startup" | "schedule" | "manual" | "retry"): Promise<"sent" | "idle" | "backoff" | "halted"> {
  void _reason;
  if (!isCollectorMode()) return Promise.resolve("idle");
  if (state.inFlight) return state.inFlight;
  if (currentStatus().state === "halted") return Promise.resolve("halted");
  state.inFlight = send().catch(backoff).finally(() => { state.inFlight = null; });
  return state.inFlight;
}

export async function syncNow(): Promise<CollectorStatus> {
  if (!isCollectorMode()) throw new Error("NOT_A_COLLECTOR");
  const current = currentStatus();
  if (current.state === "halted") {
    current.state = "ok";
    current.last_error = null;
  }
  cancelTimer();
  await runSync("manual");
  return { ...currentStatus() };
}

export function getCollectorStatus(): CollectorStatus | null {
  return isCollectorMode() ? { ...currentStatus() } : null;
}
