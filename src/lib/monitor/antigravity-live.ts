import { createHash } from "node:crypto";
import { join } from "node:path";
import { antigravityUsageDirectory, readBoundedSnapshot } from "@/lib/providers/antigravity-analytics";
import type { FrontierCall, FrontierSource } from "./frontier-types";

/**
 * Live Antigravity model calls for the Agent Monitor.
 *
 * Source: the sanitized files that hooks/antigravity-invocation.py writes from
 * Antigravity's documented PreInvocation/PostInvocation hooks into
 * ANTIGRAVITY_USAGE_DIR (mounted read-only in Docker):
 *
 * - live.json (current hook): calls in flight, each with the hook's own expiry,
 *   plus calls completed in the last 10 minutes. Every call carries an opaque
 *   id (the same in flight and once completed) and an opaque session id.
 * - invocations.json (fallback for hook versions without live.json): completed
 *   calls only, with no session. Ids are derived from the record itself, so they
 *   stay stable across reads.
 *
 * Only real hook events are reported:
 * - "started": a call still in flight, i.e. a PreInvocation with no
 *   PostInvocation yet, until the hook's own expiry (15 minutes after its
 *   start). A matched start is never reported as started.
 * - "completed": a call that finished in the last 5 minutes, with startedAt.
 *   invocations.json records completions only, so the fallback never reports
 *   anything as in flight.
 * Nothing comes from quota snapshots or file modification times. Antigravity's
 * invocation hooks report no failures or tool activity, so those kinds never occur.
 */

const WINDOW_MS = 5 * 60_000;
const ACTIVE_TTL_MS = 15 * 60_000;
const CLOCK_SKEW_MS = 60_000;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_ENTRIES = 512;
const MAX_CALLS = 500;
const HEX16 = /^[0-9a-f]{16}$/;
// Same rule as the hook: must start alphanumeric, so paths can never pass as a model.
const MODEL = /^[A-Za-z0-9][A-Za-z0-9 ._:/@()+-]{0,127}$/;
const UNATTRIBUTED_SESSION = "antigravity:unattributed";

type Row = Record<string, unknown>;

function rows(value: unknown): Row[] | null {
  if (!Array.isArray(value)) return null;
  return value.slice(0, MAX_ENTRIES).filter((item): item is Row => item !== null && typeof item === "object" && !Array.isArray(item));
}

function instant(value: unknown): number | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function model(value: unknown): string | null {
  return typeof value === "string" && MODEL.test(value) ? value : null;
}

function session(value: unknown): string {
  return typeof value === "string" && HEX16.test(value) ? `antigravity:${value}` : UNATTRIBUTED_SESSION;
}

const inWindow = (at: number, now: number) => at >= now - WINDOW_MS && at <= now + CLOCK_SKEW_MS;

function document(raw: string): Row | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as Row).version === 1 ? parsed as Row : null;
  } catch {
    return null;
  }
}

/** A finished call is one "completed" event, if it finished within the window. */
function finished(id: string, sessionId: string, callModel: string | null, startedAt: number, completedAt: number, now: number): FrontierCall[] {
  return inWindow(completedAt, now)
    ? [{ id: `antigravity:c:${id}`, sessionId, model: callModel, kind: "completed", at: completedAt, startedAt }]
    : [];
}

function fromLive(doc: Row, now: number): FrontierSource | null {
  const active = rows(doc.active);
  const recent = rows(doc.recent);
  if (!active || !recent) return null;
  const calls: FrontierCall[] = [];
  const completedIds = new Set<string>();
  for (const entry of recent) {
    const startedAt = instant(entry.startedAt);
    const completedAt = instant(entry.completedAt);
    if (typeof entry.id !== "string" || !HEX16.test(entry.id) || startedAt === null || completedAt === null || startedAt > completedAt) continue;
    completedIds.add(entry.id);
    calls.push(...finished(entry.id, session(entry.session), model(entry.model), startedAt, completedAt, now));
  }
  for (const entry of active) {
    const startedAt = instant(entry.startedAt);
    const expiresAt = instant(entry.expiresAt);
    if (typeof entry.id !== "string" || !HEX16.test(entry.id) || completedIds.has(entry.id)) continue;
    // Genuinely in flight: started (allowing for clock skew) and not past the hook's own expiry.
    if (startedAt === null || expiresAt === null || startedAt > now + CLOCK_SKEW_MS ||
      expiresAt <= startedAt || Math.min(expiresAt, startedAt + ACTIVE_TTL_MS) <= now) continue;
    calls.push({ id: `antigravity:s:${entry.id}`, sessionId: session(entry.session), model: model(entry.model), kind: "started", at: startedAt, startedAt });
  }
  return { state: "ready", calls };
}

function fromInvocations(doc: Row, now: number): FrontierSource | null {
  const completed = rows(doc.calls);
  if (!completed) return null;
  const calls: FrontierCall[] = [];
  for (const entry of completed) {
    const completedAt = instant(entry.completedAt);
    const durationMs = entry.durationMs;
    if (completedAt === null || typeof durationMs !== "number" || !Number.isSafeInteger(durationMs) || durationMs < 0) continue;
    const callModel = model(entry.model);
    const id = createHash("sha256").update(`${entry.completedAt}\0${durationMs}\0${callModel ?? ""}`).digest("hex").slice(0, 16);
    calls.push(...finished(id, UNATTRIBUTED_SESSION, callModel, completedAt - durationMs, completedAt, now));
  }
  return { state: "ready", calls };
}

function finish(source: FrontierSource): FrontierSource {
  const unique = new Map(source.calls.map((call) => [call.id, call]));
  const calls = [...unique.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  return { state: source.state, calls: calls.slice(-MAX_CALLS) };
}

/**
 * Synchronous, bounded read. "missing" when neither hook file exists yet,
 * "error" when the file present is unreadable, oversized, not a regular file
 * or not a version-1 document. Individual malformed entries are skipped.
 */
export function readAntigravityLive(now: number = Date.now()): FrontierSource {
  const directory = antigravityUsageDirectory();
  try {
    const live = readBoundedSnapshot(join(directory, "live.json"), MAX_FILE_BYTES, "unreadable");
    if (live !== null) {
      const doc = document(live);
      const source = doc && fromLive(doc, now);
      return source ? finish(source) : { state: "error", calls: [] };
    }
    const invocations = readBoundedSnapshot(join(directory, "invocations.json"), MAX_FILE_BYTES, "unreadable");
    if (invocations === null) return { state: "missing", calls: [] };
    const doc = document(invocations);
    const source = doc && fromInvocations(doc, now);
    return source ? finish(source) : { state: "error", calls: [] };
  } catch {
    return { state: "error", calls: [] };
  }
}
