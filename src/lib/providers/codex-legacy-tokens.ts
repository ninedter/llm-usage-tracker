import { closeSync, fstatSync, openSync, readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { zstdDecompressSync } from "node:zlib";
import { getDb, getSetting, setSetting } from "@/lib/db";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import { replaceLegacyCodexTokenUsage } from "@/lib/telemetry/store";
import { ownsCodexRecord, readSessionInfo } from "@/lib/providers/codex-rollout";
import { frameEnds } from "@/lib/providers/codex-ingest";

// One-time repair of Codex token rows written before per-call accounting.
//
// The old watcher upserted each chunk's CUMULATIVE token_count total under
// that chunk's model, falling back to the name "codex" when the chunk had no
// turn_context. A session therefore kept several snapshots of the same running
// total, and every sum over token_usage counted those tokens two or more
// times (about +17% across all Codex history on a real collector). Sessions
// that per-call accounting has since decoded have model_calls rows and correct
// token_usage; only sessions with no model_calls are recomputed here, from
// their own rollout log, including logs Codex has compressed to .jsonl.zst.

export const LEGACY_REPAIR_KEY = "migration:codex_legacy_token_usage_v1";

/** A model's tokens in the schema's units: input and cache_read are disjoint. */
export interface CodexModelTotal {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

type Bucket = Omit<CodexModelTotal, "model">;
const FIELDS = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"] as const;
const zero = (): Bucket => ({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 });

const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const int = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

// Codex counts cached tokens INSIDE input_tokens; the schema keeps them apart.
function toBucket(raw: unknown): Bucket | null {
  const u = obj(raw);
  if (!u || typeof u.input_tokens !== "number" || typeof u.output_tokens !== "number") return null;
  const cached = int(u.cached_input_tokens);
  return {
    input_tokens: Math.max(0, int(u.input_tokens) - cached),
    output_tokens: int(u.output_tokens),
    cache_read_tokens: cached,
    cache_write_tokens: int(u.cache_write_input_tokens),
  };
}

function add(into: Map<string, Bucket>, model: string, b: Bucket) {
  const acc = into.get(model) ?? zero();
  for (const f of FIELDS) acc[f] += b[f];
  into.set(model, acc);
}

function readCumulative(p: Record<string, unknown>) {
  const info = obj(p.info);
  const total = toBucket(info?.total_token_usage);
  if (!info || !total) return null;
  const totalTokens = int(obj(info.total_token_usage)?.total_tokens) ||
    total.input_tokens + total.cache_read_tokens + total.output_tokens;
  return { info, total, totalTokens };
}

/**
 * Per-model token totals for one Codex thread, from its rollout log text.
 *
 * Codex's own per-response records (token_usage_record, one per response_id)
 * are the authority wherever they exist; they are what per-call accounting
 * counts. Before the first of them (older Codex versions, or the part of a
 * resumed session written by one), each token_count adds its last_token_usage
 * — or, in logs that lack it, what the cumulative total grew by — to the model
 * of the latest turn_context. A token_count whose total did not grow is a
 * repeat and adds nothing.
 */
export function legacyCodexTotals(text: string, threadId: string): CodexModelTotal[] {
  const perModel = new Map<string, Bucket>();
  const responses = new Set<string>();
  let model: string | null = null;
  let exact = false;
  let highWater = -1;
  let previousTotal: Bucket | null = null;
  // A subagent's log can start with a copy of its parent's history. Records
  // before the subagent's own history, or stamped with another thread, are
  // not this thread's usage — the same ownership rule the ingest path applies.
  let startOrdinal: number | null = null;
  let headerSeen = false;

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown> | null;
    try {
      rec = obj(JSON.parse(line));
    } catch {
      continue; // a truncated or malformed line is skipped, as the watcher does
    }
    const p = obj(rec?.payload);
    if (!rec || !p) continue;
    if (rec.type === "session_meta") {
      if (!headerSeen) startOrdinal = readSessionInfo([rec])?.history_start_ordinal ?? null;
      headerSeen = true;
      continue;
    }
    if (!ownsCodexRecord(rec, threadId, startOrdinal)) {
      // Copied parent history (this thread, before its own start) is not the
      // thread's usage, but its cumulative total is the baseline that the
      // thread's first own cumulative-only count must be measured from.
      if (ownsCodexRecord(rec, threadId, null) && rec.type === "event_msg" && p.type === "token_count") {
        const inherited = readCumulative(p);
        if (inherited) { previousTotal = inherited.total; highWater = Math.max(highWater, inherited.totalTokens); }
      }
      continue;
    }

    if (rec.type === "turn_context") {
      if (typeof p.model === "string" && p.model) model = p.model;
      continue;
    }

    if (rec.type === "token_usage_record") {
      const id = typeof p.response_id === "string" ? p.response_id : null;
      if (id && responses.has(id)) continue;
      const usage = toBucket(p.usage);
      if (!usage) continue; // a malformed record must not switch off the token_count fallback
      exact = true;
      if (id) responses.add(id);
      add(perModel, (typeof p.model === "string" && p.model) || model || "codex", usage);
      continue;
    }

    if (exact || rec.type !== "event_msg" || p.type !== "token_count") continue;
    const cumulative = readCumulative(p);
    if (!cumulative) continue;
    const { info, total, totalTokens } = cumulative;
    if (totalTokens <= highWater) continue;
    highWater = totalTokens;
    const last = toBucket(info.last_token_usage);
    let delta: Bucket;
    if (last) {
      delta = last;
    } else {
      delta = zero();
      for (const f of FIELDS) delta[f] = Math.max(0, total[f] - (previousTotal?.[f] ?? 0));
    }
    previousTotal = total;
    add(perModel, model ?? "codex", delta);
  }

  return Array.from(perModel, ([m, b]) => ({ model: m, ...b }))
    .filter((t) => t.input_tokens + t.output_tokens + t.cache_read_tokens + t.cache_write_tokens > 0);
}

const ROLLOUT_NAME = /^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/;

/**
 * Map each thread id to its rollout log: sessions/ before archived_sessions/,
 * and a plain .jsonl before the .jsonl.zst Codex compresses it into.
 */
export function indexRolloutLogs(root: string): Map<string, string> {
  const found = new Map<string, { path: string; rank: number }>();
  const walk = (dir: string, archived: boolean) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) { walk(full, archived); continue; }
      const m = e.isFile() ? ROLLOUT_NAME.exec(e.name) : null;
      if (!m) continue;
      const rank = (archived ? 2 : 0) + (m[2] ? 1 : 0);
      const prior = found.get(m[1]);
      if (!prior || rank < prior.rank) found.set(m[1], { path: full, rank });
    }
  };
  walk(join(root, "sessions"), false);
  walk(join(root, "archived_sessions"), true);
  return new Map(Array.from(found, ([id, v]) => [id, v.path]));
}

// A truncated .jsonl.zst can decode to just its prefix without an error, and
// partial totals would then replace the stored ones. So a compressed log is
// used only when its Zstd frames end exactly at the end of the file (the same
// check the archive ingest path makes); otherwise this throws and the
// session's rows stay as they are.
export async function readLog(path: string): Promise<string> {
  const fd = openSync(path, "r");
  try {
    const raw = readFileSync(fd);
    if (!path.endsWith(".zst")) return raw.toString("utf8");
    if (fstatSync(fd).size !== raw.length) throw new Error("Zstd archive changed while being read");
    let end = 0;
    for await (const frameEnd of frameEnds(fd, raw.length)) end = frameEnd;
    if (end !== raw.length) throw new Error("Truncated Zstd archive");
    return zstdDecompressSync(raw).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export interface LegacyRepairSummary {
  sessions: number;   // candidates: local Codex sessions with token rows but no model_calls
  repaired: number;   // sessions whose rows changed
  unchanged: number;  // already equal to the log
  noLog: number;      // no rollout log on disk any more — left as they were
  noUsage: number;    // log has no session header — left as they were
  live: number;       // log written to in the last few minutes — left to the watcher
  purged: number;     // purged and resumed — keeps its post-purge baseline
  failed: number;     // unreadable or truncated log — left as they were
}

const LIVE_MS = 10 * 60_000;

/**
 * Run the repair once per database. Returns null when it already ran. If it is
 * aborted part-way it records nothing, so it runs again next start; that is
 * safe because every session is recomputed from its log, not adjusted.
 */
export async function repairLegacyCodexTokenUsage(
  root: string, opts?: { signal?: AbortSignal; nowMs?: number },
): Promise<LegacyRepairSummary | null> {
  if (getSetting(LEGACY_REPAIR_KEY)) return null;
  const nowMs = opts?.nowMs ?? Date.now();
  const candidates = getDb().prepare(`
    SELECT DISTINCT t.session_id FROM token_usage t
    WHERE t.machine_id = ? AND t.provider = 'openai' AND t.session_id LIKE 'codex:%'
      AND NOT EXISTS (SELECT 1 FROM model_calls c
        WHERE c.machine_id = t.machine_id AND c.provider = 'openai' AND c.session_id = t.session_id)
  `).pluck().all(LOCAL_MACHINE_ID) as string[];
  // A session purged and then resumed keeps only the usage after its purge
  // baseline (see sinceBaseline in codex-ingest). Recomputing its whole log
  // would bring the purged tokens back, so those sessions are left alone.
  const purged = new Set(getDb().prepare(`
    SELECT 'codex:' || thread_id FROM codex_ingest
    WHERE thread_id IS NOT NULL AND telemetry_state IS NOT NULL AND json_valid(telemetry_state)
      AND (json_extract(telemetry_state, '$.purgedTotals') IS NOT NULL
        OR json_extract(telemetry_state, '$.purgedAt') IS NOT NULL)
  `).pluck().all() as string[]);

  const logs = indexRolloutLogs(root);
  const summary: LegacyRepairSummary = {
    sessions: candidates.length, repaired: 0, unchanged: 0, noLog: 0, noUsage: 0, live: 0, purged: 0, failed: 0,
  };

  for (const sessionId of candidates) {
    if (opts?.signal?.aborted) return summary;
    if (purged.has(sessionId)) { summary.purged++; continue; }
    const path = logs.get(sessionId.slice("codex:".length));
    if (!path) { summary.noLog++; continue; }
    try {
      if (nowMs - statSync(path).mtimeMs < LIVE_MS) { summary.live++; continue; }
      const text = await readLog(path);
      const totals = legacyCodexTotals(text, sessionId.slice("codex:".length));
      // A readable log with no usage of its own (say, a subagent whose only
      // token count is its parent's copied history) means the stored rows are
      // inherited tokens: they are removed. Without a header the log can't be
      // trusted to say that, so the rows stay.
      if (!totals.length && !/"type"\s*:\s*"session_meta"/.test(text.slice(0, 65_536))) { summary.noUsage++; continue; }
      if (replaceLegacyCodexTokenUsage(sessionId, totals, nowMs) > 0) summary.repaired++;
      else summary.unchanged++;
    } catch (err) {
      summary.failed++;
      console.error(`[codex-repair] ${sessionId}:`, err);
    }
    // Let the watcher's live polls run between sessions.
    await new Promise((resolve) => setImmediate(resolve));
  }

  setSetting(LEGACY_REPAIR_KEY, JSON.stringify({ ...summary, at: nowMs }));
  return summary;
}
