import { timingSafeEqual } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import type { ApiResponse } from "@/types";

function tokensMatch(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  // timingSafeEqual throws on a length mismatch, and the length itself is not
  // a secret worth protecting here.
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Return an auth failure response, or null when the bearer token is valid. */
export function checkIngestAuth(req: NextRequest): NextResponse<ApiResponse<never>> | null {
  const expected = process.env.INGEST_TOKEN?.trim();
  if (!expected) {
    return NextResponse.json(
      { success: false, error: { code: "INGEST_DISABLED", message: "Ingest is not configured: set INGEST_TOKEN on the hub" } },
      { status: 503 }
    );
  }

  const header = req.headers.get("authorization") || "";
  const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!presented || !tokensMatch(presented, expected)) {
    return NextResponse.json(
      { success: false, error: { code: "UNAUTHORIZED", message: "Missing or invalid ingest token" } },
      { status: 401 }
    );
  }
  return null;
}
