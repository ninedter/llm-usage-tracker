import { NextRequest, NextResponse } from "next/server";
import { getLiveMonitorEnabled, getSyncIntervalMinutes } from "@/lib/db";
import { checkIngestAuth } from "@/lib/ingest-auth";
import { LOCAL_MACHINE_ID, MAX_BATCH_SIZE, normalizeMachineId, normalizeMachineLabel } from "@/lib/machine";
import { applySyncBatch, snapshotKinds } from "@/lib/sync/apply";
import { checkSyncBounds, type SyncBatch, type SyncResponse } from "@/lib/sync/types";
import type { ApiResponse } from "@/types";

const streams = [
  "sessions", "agents", "events", "token_usage", "daily_usage", "snapshots",
  "model_calls", "tool_steps", "turns", "quota_samples", "deletions",
] as const;
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
// The largest page the forwarder builds: its full tier reads up to MAX_BATCH_SIZE rows from each of the
// ten row streams (outbox.ts readOutboxPage) and attaches at most one snapshot of each kind: 10 x 500 + 5.
const MAX_SYNC_ROWS = (streams.length - 1) * MAX_BATCH_SIZE + snapshotKinds.length;

function fail(status: number, code: string, message: string): NextResponse<ApiResponse<SyncResponse>> {
  return NextResponse.json({ success: false, error: { code, message } }, { status });
}

/** POST /api/ingest/v1/sync — authenticated telemetry batch from a collector. */
export async function POST(req: NextRequest): Promise<NextResponse<ApiResponse<SyncResponse>>> {
  const authFailure = checkIngestAuth(req);
  if (authFailure) return authFailure;

  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_REQUEST_BYTES) {
    return fail(413, "PAYLOAD_TOO_LARGE", "Sync body exceeds 64 MiB");
  }

  let body: unknown;
  try {
    const reader = req.body?.getReader();
    if (!reader) return fail(400, "INVALID_INPUT", "Body must be JSON");
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_REQUEST_BYTES) {
        void reader.cancel().catch(() => {});
        return fail(413, "PAYLOAD_TOO_LARGE", "Sync body exceeds 64 MiB");
      }
      chunks.push(value);
    }
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return fail(400, "INVALID_INPUT", "Body must be JSON");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return fail(400, "INVALID_INPUT", "Body must be an object");
  }

  const payload = body as Record<string, unknown>;
  const machineId = normalizeMachineId(payload.machine_id);
  if (!machineId || machineId === LOCAL_MACHINE_ID) {
    return fail(400, "INVALID_INPUT", "machine_id must be a remote id (1-128 chars of [A-Za-z0-9._:-])");
  }

  for (const stream of streams) {
    if (payload[stream] === undefined) continue;
    if (!Array.isArray(payload[stream])) {
      return fail(400, "INVALID_INPUT", `${stream} must be an array`);
    }
    if (payload[stream].length > MAX_BATCH_SIZE) {
      return fail(400, "BATCH_TOO_LARGE", `${stream} must contain at most ${MAX_BATCH_SIZE} entries`);
    }
  }
  if (Array.isArray(payload.snapshots)) {
    if (payload.snapshots.length > snapshotKinds.length) return fail(400, "INVALID_INPUT", `snapshots must contain at most ${snapshotKinds.length} entries`);
    const kinds = payload.snapshots.map(row => row && typeof row === "object" && !Array.isArray(row) ? row.kind : null);
    if (kinds.some(kind => typeof kind !== "string" || !snapshotKinds.includes(kind as typeof snapshotKinds[number])) || new Set(kinds).size !== kinds.length) {
      return fail(400, "INVALID_INPUT", "snapshots must have unique supported kinds");
    }
  }

  // 413 rather than 400, so a collector that ever overshoots halves its page instead of stalling.
  const bounds = checkSyncBounds(payload, MAX_SYNC_ROWS);
  if (bounds) return fail(bounds.status, bounds.code, bounds.message);

  try {
    const machine = { id: machineId, label: normalizeMachineLabel(payload.label) };
    const result = applySyncBatch(machine, payload as unknown as SyncBatch);
    return NextResponse.json({ success: true, data: {
      ...result,
      config: {
        sync_interval_minutes: getSyncIntervalMinutes("sync_interval_minutes"),
        live_monitor_enabled: getLiveMonitorEnabled("live_monitor_enabled"),
      },
    } });
  } catch (error) {
    return fail(500, "SYNC_ERROR", error instanceof Error ? error.message : "Failed to sync batch");
  }
}
