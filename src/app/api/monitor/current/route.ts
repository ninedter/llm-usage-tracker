import { NextRequest, NextResponse } from "next/server";
import { invalidMachineResponse, readMachine } from "@/lib/machine-param";
import { maintainMonitor } from "@/lib/monitor/maintenance";
import { readMonitorSnapshot } from "@/lib/monitor/current";
import { MONITOR_PROVIDERS } from "@/lib/monitor/frontier-types";

export const dynamic = "force-dynamic";

export function GET(req: NextRequest) {
  const url = new URL(req.url);
  const machine = readMachine(url);
  if (machine === null) return invalidMachineResponse();
  const raw = url.searchParams.get("provider") || "all";
  const provider = raw === "all" ? "all" : MONITOR_PROVIDERS.find(p => p === raw);
  if (!provider) return NextResponse.json({ success: false, error: { code: "INVALID_PROVIDER", message: "Unknown monitor provider" } }, { status: 400 });
  maintainMonitor();
  return NextResponse.json({ success: true, data: readMonitorSnapshot(provider, machine) }, { headers: { "Cache-Control": "no-store" } });
}
