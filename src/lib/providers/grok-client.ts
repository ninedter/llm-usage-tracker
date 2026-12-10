import { readdirSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import type { GrokUsageData } from "@/types";
import { decodeBlobKey, parseGrokUsage } from "./grok-parse";

export function readGrokUsageBlob(): { key: string; raw: unknown } | null {
  const directory = process.env.GROK_BOT_CACHE_DIR ??
    (process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "Grok Bot", "sand-client-persistence")
      : null);
  if (!directory) return null;
  try {
    // Decode every name first. Never open a blob whose key is not the usage cache.
    const matches = readdirSync(directory)
      .flatMap((name) => {
        const key = decodeBlobKey(name);
        if (!key?.endsWith(".weekly-usage.cache")) return [];
        return [{ key, name, mtime: statSync(join(directory, name)).mtimeMs }];
      })
      .sort((a, b) => b.mtime - a.mtime);
    if (!matches.length) return null;
    const { key, name } = matches[0];
    const raw = JSON.parse(readFileSync(join(directory, name), "utf8"));
    if (!parseGrokUsage(raw)) return null;
    // Preserve the parser's raw shape so the hub can recompute time-sensitive
    // fields, while dropping cache fields the usage reader never exposes.
    const usage = raw.value.reading.usage;
    const sanitized = { value: { kind: "present", reading: {
      readAtMs: raw.value.reading.readAtMs,
      usage: {
        percentUsed: usage.percentUsed,
        nextResetMs: typeof usage.nextResetMs === "number" && Number.isFinite(usage.nextResetMs) ? usage.nextResetMs : null,
        ...(typeof usage.unifiedPlanName === "string" && { unifiedPlanName: usage.unifiedPlanName }),
        ...(typeof usage.grokPlanLabel === "string" && { grokPlanLabel: usage.grokPlanLabel }),
        ...(usage.isSandTrial === true && { isSandTrial: true }),
        ...(typeof usage.onDemand?.usedCents === "number" && Number.isFinite(usage.onDemand.usedCents) &&
          (usage.onDemand.limitCents === null || typeof usage.onDemand.limitCents === "number" && Number.isFinite(usage.onDemand.limitCents)) &&
          { onDemand: { usedCents: usage.onDemand.usedCents, limitCents: usage.onDemand.limitCents } }),
      },
    } } };
    return { key, raw: sanitized };
  } catch {
    return null;
  }
}

export function readGrokUsageRaw(): unknown | null {
  return readGrokUsageBlob()?.raw ?? null;
}

export function readGrokUsage(): GrokUsageData | null {
  return parseGrokUsage(readGrokUsageRaw());
}
