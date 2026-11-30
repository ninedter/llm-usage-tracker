import { antigravityUsageDirectory, readBoundedSnapshot } from "./antigravity-analytics";
import { join } from "node:path";

export interface AntigravityInvocation {
  model: string | null;
  completedAt: string;
  durationMs: number;
  source?: { machineId: string; label: string | null };
}

export function readInvocations(): AntigravityInvocation[] | null {
  const file = join(antigravityUsageDirectory(), "invocations.json");
  const snapshot = readBoundedSnapshot(file, 128 * 1024, "Unreadable invocation snapshot");
  if (snapshot === null) return null;
  const raw = JSON.parse(snapshot);
  if (raw?.version !== 1 || !Array.isArray(raw.calls) || raw.calls.length > 100) throw new Error("Unsupported invocation snapshot");
  return raw.calls.map((v: Partial<AntigravityInvocation> | null) => {
    if (!v || typeof v.completedAt !== "string" || !Number.isFinite(Date.parse(v.completedAt)) ||
        typeof v.durationMs !== "number" || !Number.isSafeInteger(v.durationMs) || v.durationMs < 0 ||
        !(v.model === null || (typeof v.model === "string" && v.model.length > 0 && v.model.length <= 256 && Array.from(v.model).every(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127)))) {
      throw new Error("Invalid invocation");
    }
    return { completedAt: new Date(v.completedAt).toISOString(), model: v.model, durationMs: v.durationMs };
  });
}
