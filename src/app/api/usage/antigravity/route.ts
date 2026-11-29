import { NextResponse } from "next/server";
import { getAntigravityUsage } from "@/lib/providers/usage-service";

export const dynamic = "force-dynamic";

export async function GET() {
  const result = await getAntigravityUsage();
  if (result.ok) return NextResponse.json({ success: true, data: result.data });
  return NextResponse.json(
    { success: false, error: { code: result.code, message: result.message } },
    { status: result.status }
  );
}
