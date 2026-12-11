import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbProvider, ModelCallRow } from "@/types";
import { call } from "./fixtures/rows";

const tmp = (name: string) => mkdtempSync(join(tmpdir(), `prices-${name}-`));
process.env.LLM_DATA_DIR = tmp("db");
process.env.GROK_SESSIONS_DIR = tmp("grok");
process.env.ANTIGRAVITY_USAGE_DIR = tmp("agy");
process.env.CODEX_HOME = tmp("codex");
process.env.CLAUDE_PROJECTS_DIR = tmp("claude");

const NOW = 1_800_000_000_000;
let db: typeof import("@/lib/db");
let prices: typeof import("@/lib/telemetry/prices");
let seed: typeof import("@/lib/telemetry/price-seed");

beforeAll(async () => {
  vi.stubGlobal("fetch", () => { throw new Error("network disabled in prices tests"); });
  db = await import("@/lib/db");
  prices = await import("@/lib/telemetry/prices");
  seed = await import("@/lib/telemetry/price-seed");
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  db.getDb().prepare("DELETE FROM model_prices").run();
});

type Rates = { input: number; output: number; cache_read: number; cache_write: number; reasoning: number | null };
const rate = (model_pattern: string, r: Partial<Rates> = {}): import("@/lib/telemetry/prices").PriceRow => ({
  model_pattern, input_per_mtok: r.input ?? 0, output_per_mtok: r.output ?? 0, cache_read_per_mtok: r.cache_read ?? 0,
  cache_write_per_mtok: r.cache_write ?? 0, reasoning_per_mtok: r.reasoning ?? null,
  source: "synthetic test rate", as_of: "2026-12-11", updated_at: NOW,
});
function insert(...rows: import("@/lib/telemetry/prices").PriceRow[]) {
  const stmt = db.getDb().prepare(`INSERT INTO model_prices (model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok,
    cache_write_per_mtok, reasoning_per_mtok, source, as_of, updated_at) VALUES (@model_pattern, @input_per_mtok, @output_per_mtok,
    @cache_read_per_mtok, @cache_write_per_mtok, @reasoning_per_mtok, @source, @as_of, @updated_at)`);
  for (const row of rows) stmt.run(row);
}
const allPrices = () => db.getDb().prepare("SELECT * FROM model_prices ORDER BY model_pattern").all();

// Synthetic rates for the arithmetic: 1M fresh input, 1M cache read, 1M cache write and 2M output, 1M of it reasoning.
const FIVE = "synthetic-five-classes";
const fiveClasses: ModelCallRow = call({ model: FIVE, input_tokens: 1_000_000, cache_read_tokens: 1_000_000,
  cache_write_tokens: 1_000_000, output_tokens: 2_000_000, reasoning_tokens: 1_000_000 });
const fiveRates: Rates = { input: 2, cache_read: 0.2, cache_write: 2.5, output: 10, reasoning: null };

const grokTurn: ModelCallRow = call({ provider: "xai", call_id: "grok:s:turn:0", session_id: "grok:s", agent_id: "grok:s",
  turn_id: "grok:s:turn:0", granularity: "turn", request_count: 3,
  input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 250_000 });

// ---- fixture inventory (ruling F20: read from the fixture files, never hand-copied) ----
const REPO = resolve(__dirname, "../../../..");
const CLAUDE_FILES = ["src/lib/telemetry/__tests__/fixtures/claude-lines.ts", "src/lib/telemetry/__tests__/claude-ingest.test.ts"];
const INVENTORY_FILES = [
  ...CLAUDE_FILES,
  "src/lib/telemetry/__tests__/claude-calls.test.ts",
  "src/lib/__tests__/codex-ingest.test.ts",
  "src/lib/__tests__/codex-rollout.test.ts",
  "src/lib/telemetry/__tests__/codex-calls.test.ts",
  "src/lib/__tests__/fixtures/grok-session-source-fixture.ts",
  "src/lib/monitor/__tests__/grok-live.test.ts",
  "src/lib/telemetry/__tests__/grok-calls.test.ts",
  "src/lib/telemetry/__tests__/grok-ingest.test.ts",
  "src/lib/telemetry/__tests__/grok-sync.test.ts",
  "src/lib/telemetry/__tests__/grok-watcher.test.ts",
  "src/lib/telemetry/__tests__/session-rows.test.ts",
  "src/lib/telemetry/__tests__/antigravity-host.test.ts",
  "integrations/antigravity/fixtures/analytics.v1.json",
  "hooks/tests/fixtures/antigravity-invocation.json",
  // Model lists in the shared provider tests (gpt-5-codex, the bare family labels, Grok 4).
  "src/lib/__tests__/provider-activity.test.ts",
  "src/lib/analytics/__tests__/reader-split.test.ts",
];
const MODEL_LITERAL = /["'`]((?:claude|gpt|grok|gemini)-[A-Za-z0-9._-]*|(?:Claude|GPT|Grok|Gemini) \d[A-Za-z0-9. ]*)["'`]/g;
function modelIds(files: readonly string[]): string[] {
  const ids = new Set<string>();
  for (const file of files) {
    for (const [, id] of readFileSync(join(REPO, file), "utf8").matchAll(MODEL_LITERAL)) {
      if (id.endsWith("-") || id.includes(".json")) continue; // temp-dir prefixes and file names
      ids.add(id);
    }
  }
  return [...ids].sort();
}
/** Labels that look like model ids but name something else in their fixture. */
const NOT_MODELS: Record<string, string> = {
  "claude-live": "session id in codex-ingest.test.ts",
  "claude-main": "agent id in session-rows.test.ts",
  "claude-session": "session id in session-rows.test.ts",
  "claude-stale": "session id in session-rows.test.ts",
};
/** Model ids with no verified first-party price: they stay `no price` until someone adds a sourced row. */
const UNPRICED: Record<string, string> = {
  "claude-old": "synthetic placeholder (claude-ingest legacy token rows)",
  "claude-x": "synthetic placeholder (claude-ingest legacy token rows)",
  "claude-haiku-4": "synthetic; no Claude API id claude-haiku-4 (Haiku 4.5 is claude-haiku-4-5-20251001)",
  "claude-opus": "bare family label; family guesses are not prices",
  "claude-sonnet": "bare family label; family guesses are not prices",
  "claude-haiku": "bare family label; family guesses are not prices",
  "grok-4": "not on the xAI pricing page (grok-4.3 and later only)",
  "grok-4.3-fast": "Grok session label; no grok-4.3-fast API model on the xAI pricing page",
  "grok-4.3-heavy": "Grok session label; no grok-4.3-heavy API model on the xAI pricing page",
  "grok-4.7-build": "synthetic Grok Build label; no API model",
  "grok-4.7-fast": "Grok 4.7 Fast is Grok Build only and billed through the plan; no documented API model id",
  "gemini-2.5-pro": "not on the current Gemini API pricing page",
  "gemini-3-pro": "not on the current Gemini API pricing page (only gemini-3-pro-image, gemini-3.1-pro-preview)",
  "Gemini 3 Pro": "display form of gemini-3-pro, which has no current price",
  "gemini-3-flash": "the pricing page lists gemini-3-flash-preview only; no documented alias",
};

describe("model prices", () => {
  it("matches verified rates and prices each token once", () => {
    // --- seeding is idempotent and never overwrites a user edit ---
    prices.seedPrices();
    const firstSeed = allPrices();
    expect(firstSeed).toHaveLength(seed.PRICE_SEED.length);
    expect(firstSeed.every(r => (r as { updated_at: number }).updated_at === NOW)).toBe(true);
    db.getDb().prepare("UPDATE model_prices SET input_per_mtok = 99, source = 'user edit', updated_at = ? WHERE model_pattern = 'claude-fable-5'")
      .run(NOW + 1);
    const afterUserEdit = allPrices();
    prices.seedPrices();
    const afterSecondSeed = allPrices();
    expect(afterSecondSeed).toEqual(afterUserEdit);
    expect(prices.listPrices().find(r => r.model_pattern === "claude-fable-5")).toMatchObject({ input_per_mtok: 99, source: "user edit" });

    // --- the Token convention, identically for every provider ---
    insert(rate(FIVE, fiveRates));
    for (const provider of ["anthropic", "openai", "xai", "google"] as const satisfies readonly DbProvider[]) {
      expect(prices.weightUsd({ ...fiveClasses, provider })).toBeCloseTo(24.7);
    }
    const explicitReasoningRate3 = [rate(FIVE, { ...fiveRates, reasoning: 3 })];
    expect(prices.makeWeigher(explicitReasoningRate3)(fiveClasses)).toBeCloseTo(17.7);
    expect(fiveClasses).toMatchObject({ output_tokens: 2_000_000, reasoning_tokens: 1_000_000 }); // raw counters untouched

    // --- a mixed Grok turn: each component at its own model's rate, summed once ---
    const split = {
      "grok-a": { input: 1_000_000, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
      "grok-b": { input: 0, output: 1_000_000, cache_read: 0, cache_write: 0, reasoning: 250_000 },
    };
    const mixed: ModelCallRow = { ...grokTurn, model: "mixed:grok-a+grok-b", model_usage: JSON.stringify(split) };
    insert(rate("grok-a", { input: 2 }), rate("grok-b", { output: 10, reasoning: 4 }),
      rate("mixed:grok-a+grok-b", { input: 1000, output: 1000 }), rate("unsplit", { input: 1000, output: 1000 }));
    expect(prices.weightUsd(mixed)).toBeCloseTo(10.5); // 2 + (0.75 × 10 + 0.25 × 4)
    const pricesWithoutGrokB = prices.listPrices().filter(r => r.model_pattern !== "grok-b");
    expect(prices.makeWeigher(pricesWithoutGrokB)(mixed)).toBeNull();
    for (const model_usage of [null, "{}", "invalid JSON", "[]", JSON.stringify({ "grok-a": { input: 1 } })]) {
      expect(prices.weightUsd({ ...mixed, model_usage })).toBeNull();
    }
    expect(prices.weightUsd({ ...mixed, model: "unsplit", model_usage: null })).toBeNull();

    // --- the component view (ruling F6): weightUsd is its sum ---
    const components = prices.makeWeigher(prices.listPrices()).components(mixed);
    expect(components?.map(c => [c.model, c.tokens.output, c.tokens.reasoning])).toEqual([["grok-a", 0, 0], ["grok-b", 1_000_000, 250_000]]);
    expect(components?.[0].weight_usd).toBeCloseTo(2);
    expect(components?.[1].weight_usd).toBeCloseTo(8.5);
    expect(prices.makeWeigher(prices.listPrices()).components(fiveClasses)).toEqual([{ model: FIVE, weight_usd: expect.closeTo(24.7),
      tokens: { input: 1_000_000, output: 2_000_000, cache_read: 1_000_000, cache_write: 1_000_000, reasoning: 1_000_000 } }]);

    // --- exact before longest literal prefix; `_` and `%` are not wildcards ---
    const matching = prices.makeWeigher([rate("acme-x1", { input: 9 }), rate("acme-x1*", { input: 7 }), rate("acme-*", { input: 1 }),
      rate("acme-x*", { input: 4 }), rate("lit_a%*", { input: 5 })]);
    const oneMillionInput = (model: string) => matching(call({ model, input_tokens: 1_000_000 }));
    const [exactMatch, longestPrefix, literalMismatch] = [oneMillionInput("acme-x1"), oneMillionInput("acme-x2"), oneMillionInput("litXaY-2")];
    expect([exactMatch, longestPrefix, literalMismatch]).toEqual([9, 4, null]);
    expect(oneMillionInput("lit_a%-2")).toBe(5);

    // --- unpriced and zero activity ---
    const missingPrice = call({ model: "no-such-model", input_tokens: 10 });
    const noSplit = call({ model: "mixed:grok-a+grok-b", model_usage: null, input_tokens: 10 });
    const pricedZero = call({ model: FIVE });
    expect([prices.weightUsd(missingPrice), prices.weightUsd(noSplit), prices.weightUsd(pricedZero)]).toEqual([null, null, 0]);
    expect(prices.weightUsd({ ...fiveClasses, usage_quality: "none" })).toBeNull();
    expect(prices.weightUsd({ ...fiveClasses, usage_quality: "delta" })).toBeCloseTo(24.7);

    // --- coverage of every model id in the tracked fixtures ---
    const claudeInventory = modelIds(CLAUDE_FILES);
    expect(claudeInventory).toEqual(expect.arrayContaining(["claude-fable-5", "claude-sonnet-5"]));
    const verified = prices.makeWeigher(seed.PRICE_SEED.map(r => ({ ...r, updated_at: NOW })));
    const isPriced = (model: string) => verified(call({ model, input_tokens: 1 })) !== null;
    expect(isPriced("claude-fable-5") && isPriced("claude-sonnet-5")).toBe(true);
    const inventory = modelIds(INVENTORY_FILES);
    const idsWithoutVerifiedPriceOrDocumentedException = inventory.filter(id => !isPriced(id) && !(id in UNPRICED) && !(id in NOT_MODELS));
    expect(idsWithoutVerifiedPriceOrDocumentedException).toEqual([]);
    // No stale or contradictory exception entries.
    expect(Object.keys({ ...UNPRICED, ...NOT_MODELS }).filter(id => !inventory.includes(id) || isPriced(id))).toEqual([]);
  });

  it("prices an Antigravity thinking-level label at its Gemini base row", () => {
    const weigher = prices.makeWeigher([
      ...seed.PRICE_SEED.map(r => ({ ...r, updated_at: NOW })),
      rate("gemini-x", { input: 1 }), rate("gemini-x-high", { input: 3 }),
    ]);
    const base = (id: string) => seed.PRICE_SEED.find(r => r.model_pattern === id)!.input_per_mtok;
    const oneMillionInput = (model: string) => weigher(call({ model, input_tokens: 1_000_000 }));
    expect(oneMillionInput("gemini-4-neon-xhigh")).toBeCloseTo(base("gemini-4-neon"));
    expect(oneMillionInput("gemini-3.6-flash-medium")).toBeCloseTo(base("gemini-3.6-flash"));
    expect(weigher.components(call({ model: "gemini-3.6-flash-medium", input_tokens: 1 }))?.[0].model).toBe("gemini-3.6-flash-medium");
    expect([oneMillionInput("gemini-unknown-high"), oneMillionInput("grok-4.7-build")]).toEqual([null, null]);
    expect(oneMillionInput("gemini-x-high")).toBe(3); // its own exact row wins over the base
  });

  it("seeds only sourced, dated, well-formed rows", () => {
    const patterns = seed.PRICE_SEED.map(r => r.model_pattern);
    expect(new Set(patterns).size).toBe(patterns.length);
    for (const row of seed.PRICE_SEED) {
      expect(row.source).toMatch(/^https:\/\/(platform\.claude\.com|developers\.openai\.com|docs\.grok\.com|aistudio\.google\.com)\//);
      expect(row.as_of).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      for (const value of [row.input_per_mtok, row.output_per_mtok, row.cache_read_per_mtok, row.cache_write_per_mtok]) {
        expect(Number.isFinite(value) && value >= 0).toBe(true);
      }
      expect(row.model_pattern.endsWith("*")).toBe(false); // exact SKUs only: no verified family shares one rate
    }
    expect(seed.PRICE_SEED.find(r => r.model_pattern === "claude-fable-5")).toMatchObject({
      input_per_mtok: 10, output_per_mtok: 50, cache_read_per_mtok: 1, cache_write_per_mtok: 12.5, reasoning_per_mtok: null });
  });

  it("clamps reasoning tokens to output before weighing a cheaper reasoning rate", () => {
    const handEdited = rate("hand-edited-reason", { output: 10, reasoning: 1 });
    const weigher = prices.makeWeigher([handEdited]);
    const broken = call({
      model: "hand-edited-reason", input_tokens: 0, output_tokens: 1_000_000, reasoning_tokens: 3_000_000,
    });
    // Unclamped, (output - reasoning) is negative and the $1 reasoning rate under-weights the call to -17.
    expect(weigher(broken)).toBe(1);
    expect(weigher.components(broken)).toEqual([{
      model: "hand-edited-reason", weight_usd: 1,
      tokens: { input: 0, output: 1_000_000, cache_read: 0, cache_write: 0, reasoning: 3_000_000 },
    }]);
    expect(broken).toMatchObject({ output_tokens: 1_000_000, reasoning_tokens: 3_000_000 });

    const expensive = prices.makeWeigher([rate("hand-edited-reason", { output: 10, reasoning: 40 })]);
    expect(expensive(broken)).toBe(40);

    const subset = call({
      model: "hand-edited-reason", input_tokens: 0, output_tokens: 2_000_000, reasoning_tokens: 500_000,
    });
    expect(weigher(subset)).toBe(15.5);

    const mapped = call({
      model: "hand-edited-reason",
      model_usage: JSON.stringify({
        "hand-edited-reason": { input: 0, output: 1, cache_read: 0, cache_write: 0, reasoning: 5 },
      }),
    });
    expect(weigher(mapped)).toBeNull();
  });

  it("seeds on first price use (any machine, ruling F12)", async () => {
    vi.resetModules();
    const fresh = await import("@/lib/telemetry/prices");
    expect(allPrices()).toEqual([]);
    expect(fresh.listPrices().map(r => r.model_pattern)).toEqual(seed.PRICE_SEED.map(r => r.model_pattern).sort());
  });
});
