import { NextRequest, NextResponse } from "next/server";
import { getLiveMonitorEnabled, getSyncIntervalMinutes, setLiveMonitorEnabled, setSyncIntervalMinutes, SYNC_INTERVAL_PRESETS } from "@/lib/db";
import type { ApiResponse } from "@/types";

export const dynamic = "force-dynamic";

interface SyncSettings {
  sync_interval_minutes: number;
  live_monitor_enabled: boolean;
  presets: number[];
}

function readSettings(): SyncSettings {
  return {
    sync_interval_minutes: getSyncIntervalMinutes("sync_interval_minutes"),
    live_monitor_enabled: getLiveMonitorEnabled("live_monitor_enabled"),
    presets: [...SYNC_INTERVAL_PRESETS],
  };
}

function fail(status: number, code: string, message: string): NextResponse<ApiResponse<SyncSettings>> {
  return NextResponse.json({ success: false, error: { code, message } }, { status });
}

/** GET /api/sync/settings — the hub's collector settings. */
export async function GET(): Promise<NextResponse<ApiResponse<SyncSettings>>> {
  try {
    return NextResponse.json({ success: true, data: readSettings() });
  } catch (error) {
    return fail(500, "SYNC_SETTINGS_ERROR", error instanceof Error ? error.message : "Failed to read sync settings");
  }
}

/** PUT /api/sync/settings — { sync_interval_minutes?, live_monitor_enabled? }. */
export async function PUT(req: NextRequest): Promise<NextResponse<ApiResponse<SyncSettings>>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return fail(400, "INVALID_INPUT", "Body must be JSON");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return fail(400, "INVALID_INPUT", "Body must be an object");
  }
  const fields = body as Record<string, unknown>;
  const hasInterval = Object.hasOwn(fields, "sync_interval_minutes");
  const hasLiveMonitor = Object.hasOwn(fields, "live_monitor_enabled");
  if (!hasInterval && !hasLiveMonitor) {
    return fail(400, "INVALID_INPUT", "At least one sync setting is required");
  }
  const minutes = fields.sync_interval_minutes;
  const liveMonitorEnabled = fields.live_monitor_enabled;
  if (hasInterval && (typeof minutes !== "number" || !SYNC_INTERVAL_PRESETS.some(preset => preset === minutes))) {
    return fail(400, "INVALID_INPUT", "sync_interval_minutes must be one of the supported presets");
  }
  if (hasLiveMonitor && typeof liveMonitorEnabled !== "boolean") {
    return fail(400, "INVALID_INPUT", "live_monitor_enabled must be a boolean");
  }

  try {
    if (hasInterval) setSyncIntervalMinutes("sync_interval_minutes", minutes as number);
    if (hasLiveMonitor) setLiveMonitorEnabled("live_monitor_enabled", liveMonitorEnabled as boolean);
    return NextResponse.json({ success: true, data: readSettings() });
  } catch (error) {
    return fail(500, "SYNC_SETTINGS_ERROR", error instanceof Error ? error.message : "Failed to update sync settings");
  }
}
