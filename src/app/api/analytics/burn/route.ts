import { NextRequest, NextResponse } from "next/server";
import { invalidMachineResponse } from "@/lib/machine-param";
import { BurnQueryError, getBurn, readBurnQuery } from "@/lib/telemetry/burn";
import type { ApiResponse } from "@/types";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest): Promise<NextResponse<ApiResponse<ReturnType<typeof getBurn>>>> {
  try {
    const data = getBurn(readBurnQuery(new URL(req.url)));
    return NextResponse.json({ success: true, data });
  } catch (error) {
    if (error instanceof BurnQueryError) {
      if (error.code === "INVALID_MACHINE") return invalidMachineResponse();
      return NextResponse.json(
        { success: false, error: { code: "INVALID_INPUT", message: error.message } },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { success: false, error: { code: "ANALYTICS_ERROR", message: error instanceof Error ? error.message : "Failed to get burn" } },
      { status: 500 },
    );
  }
}
