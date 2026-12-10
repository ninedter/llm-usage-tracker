import { NextRequest, NextResponse } from "next/server";
import { invalidMachineResponse } from "@/lib/machine-param";
import { BurnQueryError } from "@/lib/telemetry/burn";
import { readBurnTree, readTreeRequest } from "@/lib/telemetry/tree";
import type { ApiResponse } from "@/types";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest): Promise<NextResponse<ApiResponse<ReturnType<typeof readBurnTree>>>> {
  try {
    const { query, parent, limit, offset } = readTreeRequest(new URL(req.url));
    return NextResponse.json({ success: true, data: readBurnTree(query, parent, limit, offset) });
  } catch (error) {
    if (error instanceof BurnQueryError) {
      if (error.code === "INVALID_MACHINE") return invalidMachineResponse();
      return NextResponse.json(
        { success: false, error: { code: "INVALID_INPUT", message: error.message } },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { success: false, error: { code: "ANALYTICS_ERROR", message: error instanceof Error ? error.message : "Failed to page the burn tree" } },
      { status: 500 },
    );
  }
}
