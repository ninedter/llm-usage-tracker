import { readAntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import { selectAntigravityAnalytics } from "@/lib/sync/remote-usage";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    let local = null;
    let failed = false;
    try { local = readAntigravityAnalytics(); } catch { failed = true; }
    const data = selectAntigravityAnalytics(local);
    if (data) return Response.json({ success: true, data }, { headers: { "Cache-Control": "no-store" } });
    if (failed) throw new Error("Local analytics unreadable");
    return Response.json({ success: false, error: { code: "MISSING_SOURCE", message: "Waiting for the first analytics snapshot." } }, { status: 404 });
  } catch {
    return Response.json({ success: false, error: { code: "FETCH_ERROR", message: "The analytics snapshot could not be read. Run the collector to refresh it." } }, { status: 502 });
  }
}
