import { NextRequest, NextResponse } from "next/server";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import { isDbProvider } from "@/lib/provider-param";
import { recordLaunch, sanitizeLaunch } from "@/lib/telemetry/linker";
import type { ApiResponse } from "@/types";

type LaunchStatus = { result: "stored" | "unchanged" | "parked" };

function fail(status: number, code: string, message: string) {
  return NextResponse.json({ success: false, error: { code, message } }, { status });
}

// POST /api/monitor/launch — Store one launch observation for a local session.
// The body is `{ provider, session_id, launch }`. Unknown launch keys are dropped
// by sanitizeLaunch before anything is written.
export async function POST(req: NextRequest): Promise<NextResponse<ApiResponse<LaunchStatus>>> {
  try {
    const body = await req.json().catch(() => null);
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return fail(400, "INVALID_INPUT", "Body must be a JSON object");
    }
    const provider = (body as { provider?: unknown }).provider;
    const sessionId = (body as { session_id?: unknown }).session_id;
    const launch = (body as { launch?: unknown }).launch;
    if (!isDbProvider(provider)) {
      return fail(400, "INVALID_INPUT", "provider must be anthropic, openai, xai, or google");
    }
    if (typeof sessionId !== "string" || sessionId.length < 1 || sessionId.length > 200) {
      return fail(400, "INVALID_INPUT", "session_id must be a string of 1 to 200 characters");
    }
    const clean = sanitizeLaunch(launch);
    if (!clean) {
      return fail(400, "INVALID_INPUT", "launch must include an integer started_at in epoch milliseconds");
    }
    const result = recordLaunch(provider, sessionId, clean, LOCAL_MACHINE_ID);
    if (result === "conflict") {
      return fail(409, "PROVIDER_MISMATCH", "Session exists under another provider");
    }
    return NextResponse.json({ success: true, data: { result } }, { status: 201 });
  } catch (error) {
    return fail(500, "LAUNCH_ERROR", error instanceof Error ? error.message : "Failed to record launch");
  }
}
