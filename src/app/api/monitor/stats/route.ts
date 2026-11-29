import { NextRequest, NextResponse } from "next/server";
import { getMonitorStats } from "@/lib/db";
import { maintainMonitor } from "@/lib/monitor/maintenance";
import { readProvider } from "@/lib/provider-param";
import { invalidMachineResponse, readMachine } from "@/lib/machine-param";
import type { ApiResponse, MonitorStats } from "@/types";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest): Promise<NextResponse<ApiResponse<MonitorStats>>> {
  try {
    const url = new URL(req.url);
    const provider = readProvider(url);
    const machine = readMachine(url);
    if (machine === null) return invalidMachineResponse();
    const scope = url.searchParams.get("provider");
    if (scope === "grok" || scope === "antigravity") {
      return NextResponse.json({
        success: false,
        error: { code: "HISTORY_UNAVAILABLE", message: "This source reports live activity at /api/monitor/current." },
      }, { status: 422 });
    }

    maintainMonitor();
    const stats = getMonitorStats(provider, machine);
    return NextResponse.json({ success: true, data: stats });
  } catch (error) {
    return NextResponse.json(
      { success: false, error: { code: "STATS_ERROR", message: error instanceof Error ? error.message : "Failed to get stats" } },
      { status: 500 }
    );
  }
}
