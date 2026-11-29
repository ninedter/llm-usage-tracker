import { readInvocations } from "@/lib/providers/antigravity-invocations";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const calls = readInvocations();
    if (calls === null) return Response.json({ success: false, error: { code: "MISSING_SOURCE", message: "Waiting for the first completed invocation from the Antigravity hooks." } }, { status: 404 });
    return Response.json({ success: true, data: calls }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ success: false, error: { code: "FETCH_ERROR", message: "The invocation timing snapshot could not be read." } }, { status: 502 });
  }
}
