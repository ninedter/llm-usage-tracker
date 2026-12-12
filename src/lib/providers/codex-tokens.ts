// Token accounting for Codex rollout logs. Pure and I/O-free, so it can be
// unit tested and shared by the watcher (codex-ingest) and the one-time
// database repair (db.ts).
//
// Codex's token_count event carries the thread's CUMULATIVE total, and the
// model only appears on turn_context lines. The watcher reads a file in
// chunks, so it has to turn those running totals into per-model increments:
// a row per (session, model) that holds only the tokens spent while that
// model was active. Then a session's rows add up to Codex's own final total,
// whatever the chunk boundaries were and however often the model changed.

/** Model name used when a chunk's tokens can't be tied to a turn_context. */
export const UNKNOWN_CODEX_MODEL = "codex";

/** Tokens in the schema's units: input and cache_read are disjoint. */
export interface TokenBucket {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
}

export const ZERO_TOKENS: TokenBucket = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 };

const FIELDS = ["input_tokens", "output_tokens", "cache_read_tokens"] as const;

interface Rec {
  type?: string;
  payload?: Record<string, unknown>;
}

const asRec = (x: unknown): Rec => (x && typeof x === "object" ? (x as Rec) : {});
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

// Codex reports input_tokens INCLUSIVE of the cached portion (total_tokens ==
// input + output, cached ⊆ input), whereas Anthropic — the convention this
// schema already follows — keeps input_tokens and cache_read_tokens DISJOINT.
// So the cached part is subtracted back out and only the fresh input is kept.
function toBucket(usage: Record<string, unknown>): TokenBucket {
  const cached = num(usage.cached_input_tokens);
  return {
    input_tokens: Math.max(0, num(usage.input_tokens) - cached),
    output_tokens: num(usage.output_tokens),
    cache_read_tokens: cached,
  };
}

export interface TokenDeltas {
  /** Tokens spent in this chunk, per model, in the order the models appeared. */
  perModel: Map<string, TokenBucket>;
  /** The model active at the end of the chunk (null if never seen). */
  model: string | null;
  /** The session's cumulative total after this chunk. */
  cumulative: TokenBucket;
}

/**
 * Walk one chunk of rollout records and split its token growth by model.
 *
 * `startModel` is the model active when the chunk begins (remembered from an
 * earlier chunk), and `previous` the cumulative total already recorded for the
 * session. Each token_count adds only what it grew by since the last one, and
 * that growth goes to the model of the latest turn_context before it.
 */
export function readTokenDeltas(
  records: unknown[],
  startModel: string | null,
  previous: TokenBucket
): TokenDeltas {
  let model = startModel;
  let cumulative = { ...previous };
  const perModel = new Map<string, TokenBucket>();

  for (const raw of records) {
    const r = asRec(raw);
    const p = r.payload ?? {};
    if (r.type === "turn_context" && typeof p.model === "string" && p.model) {
      model = p.model;
      continue;
    }
    if (p.type !== "token_count") continue;
    const usage = (p.info as { total_token_usage?: Record<string, unknown> } | null | undefined)?.total_token_usage;
    if (!usage || typeof usage !== "object") continue;

    const now = toBucket(usage);
    const delta = { ...ZERO_TOKENS };
    let grew = false;
    for (const f of FIELDS) {
      delta[f] = Math.max(0, now[f] - cumulative[f]);
      if (delta[f] > 0) grew = true;
    }
    cumulative = {
      input_tokens: Math.max(cumulative.input_tokens, now.input_tokens),
      output_tokens: Math.max(cumulative.output_tokens, now.output_tokens),
      cache_read_tokens: Math.max(cumulative.cache_read_tokens, now.cache_read_tokens),
    };
    if (!grew) continue;

    const key = model ?? UNKNOWN_CODEX_MODEL;
    const acc = perModel.get(key) ?? { ...ZERO_TOKENS };
    for (const f of FIELDS) acc[f] += delta[f];
    perModel.set(key, acc);
  }

  return { perModel, model, cumulative };
}

export interface SnapshotRow extends TokenBucket {
  model: string;
  updated_at: number;
}

/**
 * Repair the rows an older watcher wrote for one Codex session.
 *
 * That watcher stored the cumulative total of each chunk under the chunk's
 * model, falling back to UNKNOWN_CODEX_MODEL when the chunk had no
 * turn_context. So every row is a snapshot of the same running total taken at
 * a different time, and summing them double-counts. Cumulative totals only
 * grow, so sorting the snapshots by size puts them in time order; each row then
 * keeps just what the total grew by since the previous snapshot. Growth found
 * under UNKNOWN_CODEX_MODEL belongs to the model that was active before it (or,
 * if it came first, the one after it), and that placeholder row is zeroed. The
 * session total afterwards equals the largest snapshot: Codex's own figure.
 *
 * Returns one row per input row, same order, with corrected token counts.
 */
export function splitCumulativeSnapshots<T extends SnapshotRow>(rows: T[]): T[] {
  if (rows.length < 2) return rows.map((r) => ({ ...r }));

  const size = (r: TokenBucket) => r.input_tokens + r.output_tokens + r.cache_read_tokens;
  const order = rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => size(a.row) - size(b.row) || a.row.updated_at - b.row.updated_at || a.index - b.index);

  const out = rows.map((r) => ({ ...r, ...ZERO_TOKENS }));
  let prev = { ...ZERO_TOKENS };
  const deltas = order.map(({ row, index }) => {
    const d = { ...ZERO_TOKENS };
    for (const f of FIELDS) d[f] = Math.max(0, row[f] - prev[f]);
    prev = {
      input_tokens: Math.max(prev.input_tokens, row.input_tokens),
      output_tokens: Math.max(prev.output_tokens, row.output_tokens),
      cache_read_tokens: Math.max(prev.cache_read_tokens, row.cache_read_tokens),
    };
    return { index, model: row.model, d };
  });

  const named = deltas.filter((x) => x.model !== UNKNOWN_CODEX_MODEL);
  for (let i = 0; i < deltas.length; i++) {
    const { index, model, d } = deltas[i];
    let target = index;
    if (model === UNKNOWN_CODEX_MODEL && named.length > 0) {
      const before = deltas.slice(0, i).reverse().find((x) => x.model !== UNKNOWN_CODEX_MODEL);
      target = (before ?? named[0]).index;
    }
    for (const f of FIELDS) out[target][f] += d[f];
  }
  return out;
}
