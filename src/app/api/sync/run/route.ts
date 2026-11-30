import { NextResponse } from "next/server";
import { getCollectorStatus, syncNow, type CollectorStatus } from "@/lib/sync/forwarder";
import type { ApiResponse } from "@/types";

export const dynamic = "force-dynamic";

/** POST /api/sync/run — trigger a collector sync, including after a token is fixed. */
export async function POST(): Promise<NextResponse<ApiResponse<CollectorStatus>>> {
  if (!getCollectorStatus()) {
    return NextResponse.json({ success: false, error: { code: "NOT_A_COLLECTOR", message: "This tracker is not in collector mode" } }, { status: 409 });
  }
  try {
    return NextResponse.json({ success: true, data: await syncNow() });
  } catch {
    return NextResponse.json({ success: false, error: { code: "SYNC_ERROR", message: "Failed to start collector sync" } }, { status: 500 });
  }
}
