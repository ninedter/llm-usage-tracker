import type { PriceRow } from "./prices";

/**
 * Verified first-party API list prices (USD per million tokens), standard paid tier, base context tier.
 * Each row was read from the cited page on `as_of`. Exact model ids only: no wildcard family guesses.
 *
 * Columns: input, output, cache read (hit), cache write at the shortest published lifetime.
 * Where a provider has no per-token cache-write charge (xAI; Google, which bills cache storage per hour;
 * OpenAI models without a write column) writes are priced as ordinary input. Reasoning/thinking tokens
 * are billed as output by all four providers, so `reasoning_per_mtok` is null throughout.
 * Ids with no verified price stay `no price`; see the coverage list in __tests__/prices.test.ts.
 */
export type PriceSeedRow = Omit<PriceRow, "updated_at">;

const AS_OF = "2026-12-11";
const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing";
const OPENAI = "https://developers.openai.com/api/docs/pricing";
const OPENAI_GPT5_CODEX = "https://developers.openai.com/api/docs/models/gpt-5-codex";
const XAI = "https://docs.grok.com/developers/pricing";
const GOOGLE = "https://aistudio.google.com/docs/pricing";

const row = (model_pattern: string, source: string, input: number, output: number, cacheRead: number, cacheWrite: number):
  PriceSeedRow => ({
  model_pattern, input_per_mtok: input, output_per_mtok: output, cache_read_per_mtok: cacheRead,
  cache_write_per_mtok: cacheWrite, reasoning_per_mtok: null, source, as_of: AS_OF,
});

export const PRICE_SEED: readonly PriceSeedRow[] = [
  // Anthropic: input, output, cache hits, 5-minute cache write. Ids are the pricing table's own row ids.
  row("claude-fable-5-2", ANTHROPIC, 8, 40, 0.2, 10),
  row("claude-opus-5-5", ANTHROPIC, 4, 20, 0.2, 5),
  row("claude-sonnet-5-5", ANTHROPIC, 2, 10, 0.1, 2.5),
  row("claude-haiku-5-5", ANTHROPIC, 0.1, 0.5, 0.01, 0.125), // prompts up to 100,000 tokens
  row("claude-mythos-5-2", ANTHROPIC, 8, 40, 0.2, 10),
  row("claude-fable-5-1", ANTHROPIC, 10, 50, 0.25, 12.5),
  row("claude-mythos-5-1", ANTHROPIC, 10, 50, 0.25, 12.5),
  row("claude-fable-5", ANTHROPIC, 10, 50, 1, 12.5),
  row("claude-mythos-5", ANTHROPIC, 10, 50, 1, 12.5),
  row("claude-opus-5", ANTHROPIC, 5, 25, 0.5, 6.25),
  row("claude-opus-4-8", ANTHROPIC, 5, 25, 0.5, 6.25),
  row("claude-opus-4-7", ANTHROPIC, 5, 25, 0.5, 6.25),
  row("claude-opus-4-6", ANTHROPIC, 5, 25, 0.5, 6.25),
  row("claude-opus-4-5-20251101", ANTHROPIC, 5, 25, 0.5, 6.25),
  row("claude-opus-4-1-20250805", ANTHROPIC, 15, 75, 1.5, 18.75),
  row("claude-opus-4-20250514", ANTHROPIC, 15, 75, 1.5, 18.75),
  row("claude-sonnet-5", ANTHROPIC, 2, 10, 0.2, 2.5),
  row("claude-sonnet-4-6", ANTHROPIC, 3, 15, 0.3, 3.75),
  row("claude-sonnet-4-5-20250929", ANTHROPIC, 3, 15, 0.3, 3.75),
  row("claude-sonnet-4-20250514", ANTHROPIC, 3, 15, 0.3, 3.75),
  row("claude-haiku-4-5-20251001", ANTHROPIC, 1, 5, 0.1, 1.25),

  // OpenAI, Standard tier, short context: input, output, cached input, 30-minute write (input rate where none is listed).
  row("gpt-6.2-astra", OPENAI, 8, 40, 0.4, 10),
  row("gpt-6.2-sol", OPENAI, 2, 10, 0.1, 2.5),
  row("gpt-6-astra", OPENAI, 10, 50, 1, 12.5),
  row("gpt-6.1-sol", OPENAI, 2, 10, 0.1, 2.5),
  row("gpt-6.1-terra", OPENAI, 1, 5, 0.05, 1.25),
  row("gpt-6-luna", OPENAI, 0.1, 0.5, 0.01, 0.125),
  row("gpt-6-sol", OPENAI, 2, 10, 0.2, 2.5),
  row("gpt-5.6-sol", OPENAI, 5, 30, 0.5, 6.25),
  row("gpt-5.6-terra", OPENAI, 2, 12, 0.2, 2.5),
  row("gpt-5.6-luna", OPENAI, 0.2, 1.2, 0.02, 0.25),
  row("gpt-5.5", OPENAI, 5, 30, 0.5, 5), // <272K context
  row("gpt-5.4", OPENAI, 2.5, 15, 0.25, 2.5), // <272K context
  row("gpt-5.4-mini", OPENAI, 0.75, 4.5, 0.075, 0.75),
  row("gpt-5.2", OPENAI, 1.75, 14, 0.175, 1.75),
  row("gpt-5.1", OPENAI, 1.25, 10, 0.125, 1.25),
  row("gpt-5", OPENAI, 1.25, 10, 0.125, 1.25),
  row("gpt-5-mini", OPENAI, 0.25, 2, 0.025, 0.25),
  row("gpt-5-codex", OPENAI_GPT5_CODEX, 1.25, 10, 0.125, 1.25),

  // xAI, standard context (< 200k): input, output, cached input; no cache-write charge.
  row("grok-4.7", XAI, 2, 6, 0.5, 2),
  row("grok-4.7-latest", XAI, 2, 6, 0.5, 2),
  row("grok-4.6", XAI, 2, 6, 0.5, 2),
  row("grok-4.5", XAI, 2, 6, 0.3, 2),
  row("grok-4.3", XAI, 1.25, 2.5, 0.2, 1.25),

  // Google Gemini API, paid tier, text, base context: input, output (incl. thinking), context-cache read.
  row("gemini-4-carbon", GOOGLE, 4, 20, 0.2, 4),
  row("gemini-4-neon", GOOGLE, 3, 15, 0.15, 3),
  row("gemini-4-hydrogen", GOOGLE, 1.5, 7.5, 0.075, 1.5),
  row("gemini-4-argon", GOOGLE, 4, 20, 0.2, 4),
  row("gemini-3.8-flash", GOOGLE, 0.75, 3.75, 0.075, 0.75), // through 2026-12-31; doubles from 2027-01-01
  row("gemini-3.6-flash", GOOGLE, 0.75, 3.75, 0.075, 0.75), // through 2026-12-31; doubles from 2027-01-01
  row("gemini-3.5-flash-lite", GOOGLE, 0.3, 2.5, 0.03, 0.3),
  row("gemini-3.1-flash-lite", GOOGLE, 0.25, 1.5, 0.025, 0.25),
  row("gemini-3.1-pro-preview", GOOGLE, 2, 12, 0.2, 2), // prompts <= 200k
  row("gemini-3-flash-preview", GOOGLE, 0.5, 3, 0.05, 0.5),
  row("gemini-2.5-flash-lite", GOOGLE, 0.1, 0.4, 0.01, 0.1),
];
