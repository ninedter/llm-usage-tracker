import { readInvocations } from "@/lib/providers/antigravity-invocations";
import { mergeAntigravityInvocations } from "@/lib/sync/remote-usage";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    let local = null;
    let failed = false;
    try { local = readInvocations(); } catch { failed = true; }
    const calls = mergeAntigravityInvocations(local);
    if (calls === null) {
      if (failed) throw new Error("Local invocations unreadable");
      return Response.json({ success: false, error: { code: "MISSING_SOURCE", message: "Waiting for the first completed invocation from the Antigravity hooks." } }, { status: 404 });
    }
    return Response.json({ success: true, data: calls }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ success: false, error: { code: "FETCH_ERROR", message: "The invocation timing snapshot could not be read." } }, { status: 502 });
  }
}
