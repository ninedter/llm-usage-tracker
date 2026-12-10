import { NextRequest, NextResponse } from "next/server";
import { BurnQueryError } from "@/lib/telemetry/burn";
import { isTrustedLocalIngress, readFullText, type FullText } from "@/lib/telemetry/full-text";
import { getCallDetail } from "@/lib/telemetry/tree";
import type { ApiResponse, DbProvider } from "@/types";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

// GET /api/monitor/calls/:machine/:provider/:callId/full — the call's complete masked reply.
// Only the originating machine, reached through the private-ingress overlay's loopback
// listener, reads its source; every other request gets { available: false, machine_label }.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ machine: string; provider: string; callId: string }> },
): Promise<NextResponse<ApiResponse<FullText>>> {
  try {
    const { machine, provider, callId } = await params;
    const detail = getCallDetail(machine, provider as DbProvider, callId);
    if (!detail) {
      return NextResponse.json(
        { success: false, error: { code: "NOT_FOUND", message: "No call with this machine, provider and id" } },
        { status: 404, headers: NO_STORE },
      );
    }
    const data = await readFullText(detail, isTrustedLocalIngress(req.headers));
    return NextResponse.json({ success: true, data }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof BurnQueryError) {
      return NextResponse.json(
        { success: false, error: { code: error.code, message: error.message } },
        { status: 400, headers: NO_STORE },
      );
    }
    return NextResponse.json(
      { success: false, error: { code: "FULL_TEXT_ERROR", message: error instanceof Error ? error.message : "Failed to read the full text" } },
      { status: 500, headers: NO_STORE },
    );
  }
}
