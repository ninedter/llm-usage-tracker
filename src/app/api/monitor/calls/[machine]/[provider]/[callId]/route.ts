import { NextRequest, NextResponse } from "next/server";
import { BurnQueryError } from "@/lib/telemetry/burn";
import { getCallDetail, type CallDetail } from "@/lib/telemetry/tree";
import type { ApiResponse, DbProvider } from "@/types";

export const dynamic = "force-dynamic";

// GET /api/monitor/calls/:machine/:provider/:callId — one stored call with its steps and turn.
// Previews are the persisted masked values; full text lives under /full.
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ machine: string; provider: string; callId: string }> },
): Promise<NextResponse<ApiResponse<CallDetail>>> {
  try {
    const { machine, provider, callId } = await params;
    const detail = getCallDetail(machine, provider as DbProvider, callId);
    if (!detail) {
      return NextResponse.json(
        { success: false, error: { code: "NOT_FOUND", message: "No call with this machine, provider and id" } },
        { status: 404 },
      );
    }
    return NextResponse.json({ success: true, data: detail });
  } catch (error) {
    if (error instanceof BurnQueryError) {
      return NextResponse.json({ success: false, error: { code: error.code, message: error.message } }, { status: 400 });
    }
    return NextResponse.json(
      { success: false, error: { code: "CALL_DETAIL_ERROR", message: error instanceof Error ? error.message : "Failed to read the call" } },
      { status: 500 },
    );
  }
}
