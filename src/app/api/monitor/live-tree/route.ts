import { NextRequest, NextResponse } from "next/server";
import { invalidMachineResponse, readMachine } from "@/lib/machine-param";
import { BurnQueryError } from "@/lib/telemetry/burn";
import { readLiveTree, type LiveSnapshot } from "@/lib/telemetry/tree";
import type { ApiResponse } from "@/types";

export const dynamic = "force-dynamic";

function invalid(message: string): NextResponse<ApiResponse<LiveSnapshot>> {
  return NextResponse.json(
    { success: false, error: { code: "INVALID_INPUT", message } },
    { status: 400 },
  );
}

export async function GET(req: NextRequest): Promise<NextResponse<ApiResponse<LiveSnapshot>>> {
  try {
    const url = new URL(req.url);
    const machine = readMachine(url);
    if (machine === null) return invalidMachineResponse();
    const sessionRaw = url.searchParams.get("session");
    const session = sessionRaw === null || sessionRaw === "" ? undefined : sessionRaw;
    if (session !== undefined && machine === undefined) return invalid("session requires a concrete machine");
    const limitRaw = url.searchParams.get("limit");
    if (limitRaw !== null && limitRaw !== "" && !/^[0-9]+$/.test(limitRaw)) {
      return invalid("limit must be an integer from 1 to 100");
    }
    const limit = limitRaw === null || limitRaw === "" ? 10 : Number(limitRaw);
    return NextResponse.json({ success: true, data: readLiveTree(limit, machine, session) });
  } catch (error) {
    if (error instanceof BurnQueryError) {
      return NextResponse.json(
        { success: false, error: { code: error.code, message: error.message } },
        { status: 400 },
      );
    }
    return NextResponse.json(
      {
        success: false,
        error: { code: "LIVE_TREE_ERROR", message: error instanceof Error ? error.message : "Failed to read the live tree" },
      },
      { status: 500 },
    );
  }
}
