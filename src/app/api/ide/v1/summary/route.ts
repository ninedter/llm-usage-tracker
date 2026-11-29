import { getIdeSummary } from "@/lib/ide/summary";

export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json({ success: true, data: await getIdeSummary() }, {
    headers: { "Cache-Control": "no-store" },
  });
}
