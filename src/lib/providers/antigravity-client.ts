import { join } from "node:path";
import type { AntigravityQuota, AntigravityUsageData } from "@/types";
import { antigravityUsageDirectory, antigravityWarningMessage, parseAntigravitySurfaces, readBoundedSnapshot } from "./antigravity-analytics";

const MAX_FILE_BYTES = 128 * 1024;
const MAX_TOKENS = 1_000_000_000_000;
const MAX_STEPS = 1_000_000_000_000;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function number(value: unknown, maximum: number): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= maximum ? value : null;
}

function text(value: unknown, maximum = 256): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= maximum ? value : null;
}

function timestamp(value: unknown): string | null {
  const raw = text(value, 64);
  return raw && Number.isFinite(Date.parse(raw)) ? raw : null;
}

/** Missing file → null; non-regular, oversized, unreadable or non-object JSON → sanitized throw. */
function readJson(name: string, label: string): Record<string, unknown> | null {
  const unreadable = `Antigravity ${label} snapshot is unreadable`;
  const raw = readBoundedSnapshot(join(antigravityUsageDirectory(), name), MAX_FILE_BYTES, unreadable);
  if (raw === null) return null;
  let parsed: Record<string, unknown> | null;
  try {
    parsed = record(JSON.parse(raw));
  } catch {
    throw new Error(unreadable);
  }
  if (!parsed) throw new Error(unreadable);
  return parsed;
}

function history(source: Record<string, unknown> | null): AntigravityUsageData["history"] {
  if (!source) return null;
  const conversations = number(source.conversations, MAX_STEPS);
  const steps = number(source.steps, MAX_STEPS);
  const observedAt = timestamp(source.observedAt);
  if (conversations === null || steps === null || !observedAt) throw new Error("Antigravity history snapshot is invalid");
  const lastActivity = source.lastActivity === null ? null : timestamp(source.lastActivity);
  if (source.lastActivity !== null && !lastActivity) throw new Error("Antigravity history snapshot is invalid");
  const totals = { conversations, steps, lastActivity, observedAt };
  if (source.surfaces === undefined) return totals;
  try {
    return { ...totals, surfaces: parseAntigravitySurfaces(source.surfaces) };
  } catch {
    // The optional breakdown can fail independently of the deduplicated totals.
    return totals;
  }
}

function readQuotaPools(value: unknown, invalid: string): AntigravityQuota[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error(invalid);
  return value.map((entry) => {
    const quota = record(entry);
    const name = quota && text(quota.name, 128);
    const remainingPercent = quota && (quota.remainingPercent === null ? null : number(quota.remainingPercent, 100));
    const remainingAmount = quota && (quota.remainingAmount === null ? null : number(quota.remainingAmount, MAX_TOKENS));
    const resetTime = quota && (quota.resetTime === null ? null : timestamp(quota.resetTime));
    if (!quota || !name || typeof quota.disabled !== "boolean"
      || (quota.remainingPercent !== null && remainingPercent === null)
      || (quota.remainingAmount !== null && remainingAmount === null)
      || (quota.resetTime !== null && resetTime === null)) {
      throw new Error(invalid);
    }
    return { name, remainingPercent, remainingAmount, resetTime, disabled: quota.disabled };
  });
}

function accountQuota(source: Record<string, unknown> | null): AntigravityUsageData["quota"] | null {
  if (!source) return null;
  const invalid = "Antigravity quota snapshot is invalid";
  const observedAt = timestamp(source.observedAt);
  if (!observedAt || !text(source.source, 64)) throw new Error(invalid);
  // Public responses contain only the normalized quota fields and a fixed source label.
  return { observedAt, source: "Antigravity account", quotas: readQuotaPools(source.quotas, invalid) };
}

function session(source: Record<string, unknown> | null): AntigravityUsageData["session"] {
  if (!source) return null;
  const observedAt = timestamp(source.observedAt);
  if (!observedAt) throw new Error("Antigravity session snapshot is invalid");
  const quotas = readQuotaPools(source.quotas, "Antigravity session snapshot is invalid");
  const model = source.model === null ? null : text(source.model);
  const inputTokens = source.inputTokens === null ? null : number(source.inputTokens, MAX_TOKENS);
  const outputTokens = source.outputTokens === null ? null : number(source.outputTokens, MAX_TOKENS);
  const contextPercent = source.contextPercent === null ? null : number(source.contextPercent, 100);
  if (model === undefined || inputTokens === undefined || outputTokens === undefined || contextPercent === undefined) throw new Error("Antigravity session snapshot is invalid");
  return { model, inputTokens, outputTokens, contextPercent, quotas, observedAt };
}

type Parsed<T> = { value: T | null; source: Record<string, unknown> | null; error: Error | null };

function load<T>(name: string, label: string, validate: (source: Record<string, unknown> | null) => T | null): Parsed<T> {
  let source: Record<string, unknown> | null = null;
  try {
    source = readJson(name, label);
    return { value: validate(source), source, error: null };
  } catch (error) {
    return { value: null, source, error: error instanceof Error ? error : new Error(`Antigravity ${label} snapshot is unreadable`) };
  }
}

/**
 * Each snapshot is validated in isolation: one malformed file is reported as a
 * warning while the other still renders. Throws only when nothing usable is
 * left (so a lone malformed file still surfaces as a fetch error).
 */
export function readAntigravityUsage(): AntigravityUsageData | null {
  const historyResult = load("history.json", "history", history);
  const sessionResult = load("session.json", "session", session);
  const quotaResult = load("quota.json", "quota", accountQuota);
  if (!historyResult.value && !sessionResult.value && !quotaResult.value) {
    const failure = historyResult.error ?? sessionResult.error ?? quotaResult.error;
    if (failure) throw failure;
    return null;
  }
  const warnings: string[] = [];
  if (quotaResult.error) warnings.push(`${quotaResult.error.message}; it was ignored`);
  if (historyResult.error) warnings.push(`${historyResult.error.message}; it was ignored`);
  else if (!historyResult.value) warnings.push("Antigravity history snapshot is unavailable");
  if (sessionResult.error) warnings.push(`${sessionResult.error.message}; it was ignored`);
  else if (!sessionResult.value) warnings.push("Antigravity CLI session snapshot is unavailable");
  const codes = historyResult.value && Array.isArray(historyResult.source?.warnings) ? historyResult.source.warnings.slice(0, 32) : [];
  for (const code of codes) {
    const message = antigravityWarningMessage(code);
    if (message && !warnings.includes(message)) warnings.push(message);
  }
  return { history: historyResult.value, session: sessionResult.value, warnings, ...(quotaResult.value && { quota: quotaResult.value }) };
}
