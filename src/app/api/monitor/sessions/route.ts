import { requestedLocalFeed } from "@/lib/monitor/current";
import type { MonitorSession } from "@/lib/monitor/frontier-types";
import { NextRequest, NextResponse } from "next/server";
import { listSessions } from "@/lib/db";
import { readProvider } from "@/lib/provider-param";
import { invalidMachineResponse, readMachine } from "@/lib/machine-param";
import type { ApiResponse } from "@/types";

// GET /api/monitor/sessions — List all sessions (optionally one provider)
export async function GET(req: NextRequest): Promise<NextResponse<ApiResponse<MonitorSession[]>>> {
  try {
    const url = new URL(req.url);
    const provider = readProvider(url);
    const machine = readMachine(url);
    if (machine === null) return invalidMachineResponse();

    // ?scope=current: active sessions only (live monitor). Default stays the 50 most recent of any status.
    const fileFeed = requestedLocalFeed(url, machine);
    if (fileFeed) return NextResponse.json({ success: true, data: fileFeed.sessions });
    const sessions = listSessions(50, provider, machine, url.searchParams.get("scope") === "current");
    return NextResponse.json({ success: true, data: sessions });
  } catch (error) {
    return NextResponse.json(
      { success: false, error: { code: "FETCH_ERROR", message: error instanceof Error ? error.message : "Failed to fetch sessions" } },
      { status: 500 }
    );
  }
}
