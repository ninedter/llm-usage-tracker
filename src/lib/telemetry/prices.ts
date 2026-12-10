import { getDb } from "@/lib/db";
import type { ModelCallRow } from "@/types";
import { PRICE_SEED } from "./price-seed";

/** One `model_prices` row: USD per million tokens, an API list-price proxy. */
export interface PriceRow {
  model_pattern: string; // exact model id, or a literal prefix ending in '*'
  input_per_mtok: number;
  output_per_mtok: number;
  cache_read_per_mtok: number;
  cache_write_per_mtok: number;
  reasoning_per_mtok: number | null; // NULL = priced as output
  source: string;
  as_of: string; // YYYY-MM-DD
  updated_at: number;
}

/** The token classes of one priced model inside a call. `reasoning` is a subset of `output`. */
export interface TokenClasses { input: number; output: number; cache_read: number; cache_write: number; reasoning: number }
export interface PricedComponent { model: string; weight_usd: number; tokens: TokenClasses }

/** Prices calls against one price snapshot. `components` is the per-model view; the call itself returns its sum. */
export interface Weigher {
  (call: ModelCallRow): number | null;
  components(call: ModelCallRow): PricedComponent[] | null;
}

const MTOK = 1_000_000;
const CLASSES = ["input", "output", "cache_read", "cache_write", "reasoning"] as const;

let seeded = false;

/** Inserts the verified rows that are missing. Never overwrites an existing (possibly edited) row. */
export function seedPrices(): void {
  const db = getDb();
  const insert = db.prepare(`INSERT INTO model_prices (model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok,
      cache_write_per_mtok, reasoning_per_mtok, source, as_of, updated_at)
    VALUES (@model_pattern, @input_per_mtok, @output_per_mtok, @cache_read_per_mtok, @cache_write_per_mtok,
      @reasoning_per_mtok, @source, @as_of, @updated_at)
    ON CONFLICT(model_pattern) DO NOTHING`);
  const now = Date.now();
  db.transaction(() => {
    for (const row of PRICE_SEED) insert.run({ ...row, updated_at: now });
  })();
  seeded = true;
}

/** The current price snapshot. Seeds the verified rows on first use on any machine. */
export function listPrices(): PriceRow[] {
  if (!seeded) seedPrices();
  return getDb().prepare(`SELECT model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok,
    reasoning_per_mtok, source, as_of, updated_at FROM model_prices ORDER BY model_pattern`).all() as PriceRow[];
}

/** A call's estimated weight in USD at the current prices; null when any part of it has no price. */
export function weightUsd(call: ModelCallRow): number | null {
  return makeWeigher(listPrices())(call);
}

/** Builds one price lookup for a whole query, so a Settings edit applies on the next read. */
export function makeWeigher(rows: readonly PriceRow[]): Weigher {
  const exact = new Map<string, PriceRow>();
  const prefixes: PriceRow[] = [];
  for (const row of rows) {
    if (row.model_pattern.endsWith("*")) prefixes.push(row);
    else exact.set(row.model_pattern, row);
  }
  prefixes.sort((a, b) => b.model_pattern.length - a.model_pattern.length);
  const find = (model: string) =>
    exact.get(model) ?? thinkingLevelBase(model, exact)
      ?? prefixes.find(row => model.startsWith(row.model_pattern.slice(0, -1))) ?? null;

  const components = (call: ModelCallRow): PricedComponent[] | null => {
    const parts = pricedParts(call);
    if (!parts) return null;
    const out: PricedComponent[] = [];
    for (const [model, tokens] of parts) {
      const price = find(model);
      if (!price) return null;
      out.push({ model, weight_usd: weigh(tokens, price), tokens });
    }
    return out;
  };
  const weigher = ((call: ModelCallRow) => {
    const parts = components(call);
    return parts ? parts.reduce((sum, part) => sum + part.weight_usd, 0) : null;
  }) as Weigher;
  weigher.components = components;
  return weigher;
}

/**
 * Antigravity reports a Gemini SKU plus its thinking level (`gemini-3.6-flash-medium`). Gemini bills thinking
 * as output at the same per-token rate, so the level does not change the price: use the base SKU's exact row.
 * This one fixed suffix rule applies to Google ids only; no other family wildcard exists.
 */
const GEMINI_THINKING_LEVEL = /^(gemini-[a-z0-9.-]+?)-(minimal|low|medium|high|xhigh)$/;
function thinkingLevelBase(model: string, exact: ReadonlyMap<string, PriceRow>): PriceRow | undefined {
  const base = GEMINI_THINKING_LEVEL.exec(model)?.[1];
  return base === undefined ? undefined : exact.get(base);
}

function weigh(t: TokenClasses, p: PriceRow): number {
  return (t.input * p.input_per_mtok + t.cache_read * p.cache_read_per_mtok + t.cache_write * p.cache_write_per_mtok
    + (t.output - t.reasoning) * p.output_per_mtok + t.reasoning * (p.reasoning_per_mtok ?? p.output_per_mtok)) / MTOK;
}

/** The (model, tokens) parts a row is priced by, or null when the row cannot be priced. */
function pricedParts(call: ModelCallRow): [string, TokenClasses][] | null {
  if (call.usage_quality === "none" || call.model === "unsplit") return null;
  if (call.model_usage !== null) return parseModelUsage(call.model_usage);
  if (call.model.startsWith("mixed:")) return null;
  return [[call.model, { input: call.input_tokens, output: call.output_tokens, cache_read: call.cache_read_tokens,
    cache_write: call.cache_write_tokens, reasoning: call.reasoning_tokens }]];
}

function parseModelUsage(text: string): [string, TokenClasses][] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const parts: [string, TokenClasses][] = [];
  for (const [model, value] of Object.entries(parsed)) {
    if (!isRecord(value)) return null;
    const counts = CLASSES.map(key => value[key]);
    if (!counts.every((n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0)) return null;
    const [input, output, cache_read, cache_write, reasoning] = counts;
    if (reasoning > output) return null;
    parts.push([model, { input, output, cache_read, cache_write, reasoning }]);
  }
  return parts.length > 0 ? parts : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
