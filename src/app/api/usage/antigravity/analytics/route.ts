import { readAntigravityAnalytics } from "@/lib/providers/antigravity-analytics";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const data = readAntigravityAnalytics();
    if (data) return Response.json({ success: true, data }, { headers: { "Cache-Control": "no-store" } });
    return Response.json({ success: false, error: { code: "MISSING_SOURCE", message: "Waiting for the first analytics snapshot." } }, { status: 404 });
  } catch {
    return Response.json({ success: false, error: { code: "FETCH_ERROR", message: "The analytics snapshot could not be read. Run the collector to refresh it." } }, { status: 502 });
  }
}
