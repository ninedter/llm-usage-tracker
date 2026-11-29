import { NextRequest, NextResponse } from "next/server";
import {
  getProviderActivity,
  parseProviderActivityQuery,
  type ProviderActivityData,
} from "@/lib/analytics/provider-activity";
import type { ApiResponse } from "@/types";

export const dynamic = "force-dynamic";

/**
 * GET /api/analytics/provider-activity?from=<Unix ms>&to=<Unix ms>[&provider=all|anthropic|openai|grok|antigravity]
 *
 * Hub-wide comparison. Every row has the same fields with the same meaning;
 * see ProviderActivityRow. The range is half-open `[from, to)`: send `to`
 * as the next local midnight for day views, and `from=0` for all time.
 * There is no machine filter. A provider whose data is unavailable gets an
 * all-null row and the others still answer.
 */
export async function GET(req: NextRequest): Promise<NextResponse<ApiResponse<ProviderActivityData>>> {
  const query = parseProviderActivityQuery(new URL(req.url));
  if (!query.ok) {
    return NextResponse.json({ success: false, error: { code: query.code, message: query.message } }, { status: 400 });
  }
  try {
    return NextResponse.json({ success: true, data: { rows: getProviderActivity(query.range, query.providers) } });
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: { code: "ANALYTICS_ERROR", message: error instanceof Error ? error.message : "Failed to get provider activity" },
      },
      { status: 500 }
    );
  }
}
