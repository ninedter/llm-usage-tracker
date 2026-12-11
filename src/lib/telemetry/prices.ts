import { getDb } from "@/lib/db";
import { isCollectorMode } from "@/lib/sync/outbox";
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
const MAX_PRICE_ROWS = 500;
const MAX_PATTERN_CHARS = 256;
const MAX_SOURCE_CHARS = 2_048;
const MAX_RATE_PER_MTOK = 10_000;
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

const PRICE_FIELDS = ["model_pattern", "input_per_mtok", "output_per_mtok", "cache_read_per_mtok", "cache_write_per_mtok",
  "reasoning_per_mtok", "source", "as_of"] as const;

const UPSERT_PRICE = `INSERT INTO model_prices (model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok,
    cache_write_per_mtok, reasoning_per_mtok, source, as_of, updated_at)
  VALUES (@model_pattern, @input_per_mtok, @output_per_mtok, @cache_read_per_mtok, @cache_write_per_mtok,
    @reasoning_per_mtok, @source, @as_of, @updated_at)
  ON CONFLICT(model_pattern) DO UPDATE SET
    input_per_mtok = excluded.input_per_mtok,
    output_per_mtok = excluded.output_per_mtok,
    cache_read_per_mtok = excluded.cache_read_per_mtok,
    cache_write_per_mtok = excluded.cache_write_per_mtok,
    reasoning_per_mtok = excluded.reasoning_per_mtok,
    source = excluded.source,
    as_of = excluded.as_of,
    updated_at = excluded.updated_at`;

type PriceFailure = Error & { code: "INVALID_INPUT" | "HUB_ONLY" };

function failPrice(code: PriceFailure["code"], message: string): never {
  throw Object.assign(new Error(message), { code });
}

function finiteRate(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_RATE_PER_MTOK) {
    failPrice("INVALID_INPUT", `${field} must be a finite number from 0 to ${MAX_RATE_PER_MTOK}`);
  }
  return value;
}

function modelPattern(value: unknown): string {
  const wildcard = "model_pattern must be a nonblank literal or a single trailing wildcard of at most 256 characters";
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PATTERN_CHARS || value !== value.trim()) {
    failPrice("INVALID_INPUT", wildcard);
  }
  const star = value.indexOf("*");
  if (star === -1) return value;
  const prefix = value.slice(0, -1);
  if (star !== value.length - 1 || prefix.length === 0 || prefix !== prefix.trim() || prefix.includes("*")) {
    failPrice("INVALID_INPUT", wildcard);
  }
  return value;
}

function sourceUrl(value: unknown): string {
  const message = "source must be an absolute http(s) URL of at most 2048 characters";
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_SOURCE_CHARS || value !== value.trim()) {
    failPrice("INVALID_INPUT", message);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    failPrice("INVALID_INPUT", message);
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname.length === 0) failPrice("INVALID_INPUT", message);
  return value;
}

function asOf(value: unknown): string {
  const message = "as_of must be a round-trippable YYYY-MM-DD date";
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) failPrice("INVALID_INPUT", message);
  const [year, month, day] = value.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  const monthText = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const dayText = String(utc.getUTCDate()).padStart(2, "0");
  if (`${utc.getUTCFullYear()}-${monthText}-${dayText}` !== value) failPrice("INVALID_INPUT", message);
  return value;
}

function parsePrice(value: unknown): Omit<PriceRow, "updated_at"> {
  if (!isRecord(value) || PRICE_FIELDS.some(field => !Object.hasOwn(value, field)) || Object.keys(value).length !== PRICE_FIELDS.length) {
    failPrice("INVALID_INPUT", "Each price must have exactly the price fields");
  }
  const reasoning = value.reasoning_per_mtok;
  return {
    model_pattern: modelPattern(value.model_pattern),
    input_per_mtok: finiteRate(value.input_per_mtok, "input_per_mtok"),
    output_per_mtok: finiteRate(value.output_per_mtok, "output_per_mtok"),
    cache_read_per_mtok: finiteRate(value.cache_read_per_mtok, "cache_read_per_mtok"),
    cache_write_per_mtok: finiteRate(value.cache_write_per_mtok, "cache_write_per_mtok"),
    reasoning_per_mtok: reasoning === null ? null : finiteRate(reasoning, "reasoning_per_mtok"),
    source: sourceUrl(value.source),
    as_of: asOf(value.as_of),
  };
}

/**
 * Upserts only the supplied patterns in one transaction and returns the full snapshot, sorted by `model_pattern`.
 * `updated_at` is the server clock. Seeding still runs on a collector; editing throws `HUB_ONLY`.
 */
export function putPrices(rows: Omit<PriceRow, "updated_at">[]): PriceRow[] {
  if (isCollectorMode()) failPrice("HUB_ONLY", "Prices are read and edited on the hub");
  if (!Array.isArray(rows) || rows.length === 0) failPrice("INVALID_INPUT", "prices must be a nonempty array");
  if (rows.length > MAX_PRICE_ROWS) failPrice("INVALID_INPUT", `prices must contain at most ${MAX_PRICE_ROWS} rows`);
  const parsed = rows.map(parsePrice);
  const seen = new Set<string>();
  for (const row of parsed) {
    if (seen.has(row.model_pattern)) failPrice("INVALID_INPUT", `duplicate model_pattern ${row.model_pattern}`);
    seen.add(row.model_pattern);
  }
  const updated_at = Date.now();
  const db = getDb();
  const upsert = db.prepare(UPSERT_PRICE);
  db.transaction(() => {
    for (const row of parsed) upsert.run({ ...row, updated_at });
  })();
  return listPrices();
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
  // reasoning is a subset of output. Clamp a stored row that breaks it so a cheaper reasoning rate cannot under-weight the call.
  const reasoning = Math.min(t.reasoning, t.output);
  return (t.input * p.input_per_mtok + t.cache_read * p.cache_read_per_mtok + t.cache_write * p.cache_write_per_mtok
    + (t.output - reasoning) * p.output_per_mtok + reasoning * (p.reasoning_per_mtok ?? p.output_per_mtok)) / MTOK;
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
