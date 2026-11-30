import { NextRequest, NextResponse } from "next/server";
import { getSyncIntervalMinutes, setSyncIntervalMinutes, SYNC_INTERVAL_PRESETS } from "@/lib/db";
import type { ApiResponse } from "@/types";

export const dynamic = "force-dynamic";

interface SyncSettings {
  sync_interval_minutes: number;
  presets: number[];
}

function readSettings(): SyncSettings {
  return {
    sync_interval_minutes: getSyncIntervalMinutes("sync_interval_minutes"),
    presets: [...SYNC_INTERVAL_PRESETS],
  };
}

function fail(status: number, code: string, message: string): NextResponse<ApiResponse<SyncSettings>> {
  return NextResponse.json({ success: false, error: { code, message } }, { status });
}

/** GET /api/sync/settings — the hub's collector interval. */
export async function GET(): Promise<NextResponse<ApiResponse<SyncSettings>>> {
  try {
    return NextResponse.json({ success: true, data: readSettings() });
  } catch (error) {
    return fail(500, "SYNC_SETTINGS_ERROR", error instanceof Error ? error.message : "Failed to read sync settings");
  }
}

/** PUT /api/sync/settings — { sync_interval_minutes }. */
export async function PUT(req: NextRequest): Promise<NextResponse<ApiResponse<SyncSettings>>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return fail(400, "INVALID_INPUT", "Body must be JSON");
  }
  const minutes = body !== null && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>).sync_interval_minutes
    : undefined;
  if (typeof minutes !== "number" || !SYNC_INTERVAL_PRESETS.some(preset => preset === minutes)) {
    return fail(400, "INVALID_INPUT", "sync_interval_minutes must be one of the supported presets");
  }

  try {
    setSyncIntervalMinutes("sync_interval_minutes", minutes);
    return NextResponse.json({ success: true, data: readSettings() });
  } catch (error) {
    return fail(500, "SYNC_SETTINGS_ERROR", error instanceof Error ? error.message : "Failed to update sync settings");
  }
}
