import { createHash } from "node:crypto";
import { readGrokUsageBlob } from "@/lib/providers/grok-client";
import { recordQuotaSample } from "./store";

export function recordGrokQuota(): boolean {
  const blob = readGrokUsageBlob();
  if (!blob) return false;

  // The cache reader validates and normalizes these fields before returning the blob.
  const { value: { reading } } = blob.raw as {
    value: { reading: { readAtMs: number; usage: { percentUsed: number; nextResetMs: number | null } } };
  };
  return recordQuotaSample({
    provider: "xai",
    account_key: createHash("sha256").update(blob.key).digest("hex").slice(0, 12),
    window_key: "grok:weekly",
    used_percent: Math.min(100, Math.max(0, reading.usage.percentUsed)),
    resets_at: reading.usage.nextResetMs,
    observed_at: reading.readAtMs,
    source: "file",
    thread_id: null,
  });
}
