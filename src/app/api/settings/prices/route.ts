import { NextRequest, NextResponse } from "next/server";
import { isCollectorMode } from "@/lib/sync/outbox";
import { listPrices, putPrices, type PriceRow } from "@/lib/telemetry/prices";
import type { ApiResponse } from "@/types";

export const dynamic = "force-dynamic";

interface PriceSettings {
  prices: PriceRow[];
}

const HUB_ONLY_MESSAGE = "Prices are read and edited on the hub";

function fail(status: number, code: string, message: string): NextResponse<ApiResponse<PriceSettings>> {
  return NextResponse.json({ success: false, error: { code, message } }, { status });
}

function denied(): NextResponse<ApiResponse<PriceSettings>> | null {
  return isCollectorMode() ? fail(409, "HUB_ONLY", HUB_ONLY_MESSAGE) : null;
}

function readSettings(): PriceSettings {
  return { prices: listPrices() };
}

function priceFailure(error: unknown): { status: number; code: string; message: string } | null {
  if (!(error instanceof Error) || !("code" in error)) return null;
  const code = (error as { code?: unknown }).code;
  if (code === "INVALID_INPUT") return { status: 400, code, message: error.message };
  if (code === "HUB_ONLY") return { status: 409, code, message: error.message };
  return null;
}

/** GET /api/settings/prices — hub price table, sorted by model_pattern. */
export async function GET(): Promise<NextResponse<ApiResponse<PriceSettings>>> {
  const blocked = denied();
  if (blocked) return blocked;
  try {
    return NextResponse.json({ success: true, data: readSettings() });
  } catch (error) {
    return fail(500, "PRICE_SETTINGS_ERROR", error instanceof Error ? error.message : "Failed to read prices");
  }
}

/** PUT /api/settings/prices — { prices: Omit<PriceRow, "updated_at">[] }. Returns the same snapshot as GET. */
export async function PUT(req: NextRequest): Promise<NextResponse<ApiResponse<PriceSettings>>> {
  const blocked = denied();
  if (blocked) return blocked;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return fail(400, "INVALID_INPUT", "Body must be JSON");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return fail(400, "INVALID_INPUT", "Body must be an object");
  }
  const fields = body as Record<string, unknown>;
  if (Object.keys(fields).length !== 1 || !Object.hasOwn(fields, "prices")) {
    return fail(400, "INVALID_INPUT", "Body must be { prices }");
  }

  try {
    const prices = putPrices(fields.prices as Omit<PriceRow, "updated_at">[]);
    return NextResponse.json({ success: true, data: { prices } });
  } catch (error) {
    const coded = priceFailure(error);
    if (coded) return fail(coded.status, coded.code, coded.message);
    return fail(500, "PRICE_SETTINGS_ERROR", error instanceof Error ? error.message : "Failed to update prices");
  }
}
