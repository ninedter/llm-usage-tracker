import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PriceRow } from "@/lib/telemetry/prices";
import { call } from "./fixtures/rows";

const tmp = (name: string) => mkdtempSync(join(tmpdir(), `price-settings-${name}-`));
process.env.LLM_DATA_DIR = tmp("db");
process.env.GROK_SESSIONS_DIR = tmp("grok");
process.env.ANTIGRAVITY_USAGE_DIR = tmp("agy");
process.env.CODEX_HOME = tmp("codex");
process.env.CLAUDE_PROJECTS_DIR = tmp("claude");

const SEED_NOW = 1_800_000_000_000;
const EDIT_NOW = SEED_NOW + 60_000;
type PriceDraft = Omit<PriceRow, "updated_at">;

let db: typeof import("@/lib/db");
let prices: typeof import("@/lib/telemetry/prices");
let route: typeof import("@/app/api/settings/prices/route");

beforeAll(async () => {
  vi.stubGlobal("fetch", () => { throw new Error("network disabled in price-settings tests"); });
  vi.stubEnv("HUB_URL", "");
  vi.stubEnv("MACHINE_ID", "");
  vi.spyOn(Date, "now").mockReturnValue(SEED_NOW);
  db = await import("@/lib/db");
  prices = await import("@/lib/telemetry/prices");
  route = await import("@/app/api/settings/prices/route");
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(SEED_NOW);
  vi.stubEnv("HUB_URL", "");
  vi.stubEnv("MACHINE_ID", "");
  db.getDb().prepare("DELETE FROM model_prices").run();
  prices.seedPrices();
});

const draft = (model_pattern: string, overrides: Partial<PriceDraft> = {}): PriceDraft => ({
  model_pattern,
  input_per_mtok: 0,
  output_per_mtok: 0,
  cache_read_per_mtok: 0,
  cache_write_per_mtok: 0,
  reasoning_per_mtok: null,
  source: "https://example.com/synthetic-prices",
  as_of: "2026-12-11",
  ...overrides,
});

const put = (body: unknown) => route.PUT(new NextRequest("http://hub.local/api/settings/prices", {
  method: "PUT",
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
}));

const rawPut = (body: string) => route.PUT(new NextRequest("http://hub.local/api/settings/prices", {
  method: "PUT",
  body,
  headers: { "content-type": "application/json" },
}));

function without<T extends object, K extends keyof T>(row: T, key: K): Omit<T, K> {
  const copy = { ...row };
  delete copy[key];
  return copy;
}

describe("price settings", () => {
  it("edits hub prices atomically and preserves other rows", async () => {
    const otherModelBefore = prices.listPrices().find(row => row.model_pattern === "claude-fable-5");
    expect(otherModelBefore?.updated_at).toBe(SEED_NOW);

    vi.spyOn(Date, "now").mockReturnValue(EDIT_NOW);
    const edits = [
      draft("claude-opus-4-8", {
        input_per_mtok: 3, output_per_mtok: 10, reasoning_per_mtok: null, source: "https://example.com/synthetic-prices",
      }),
      draft("zz-settings-*", {
        output_per_mtok: 8, reasoning_per_mtok: 4, source: "http://example.com/synthetic-prices", as_of: "2024-02-29",
      }),
    ];
    const saved = await put({ prices: edits });
    expect(saved.status).toBe(200);
    const fetched = await route.GET();
    expect(await fetched.json()).toEqual(await saved.json());

    const after = prices.listPrices();
    const otherModelAfter = after.find(row => row.model_pattern === "claude-fable-5");
    expect(otherModelAfter).toEqual(otherModelBefore);
    expect(after.map(row => row.model_pattern)).toEqual([...after.map(row => row.model_pattern)].sort());
    expect(after.find(row => row.model_pattern === "claude-opus-4-8")).toMatchObject({
      input_per_mtok: 3, output_per_mtok: 10, reasoning_per_mtok: null, updated_at: EDIT_NOW,
      source: "https://example.com/synthetic-prices", as_of: "2026-12-11",
    });
    expect(after.find(row => row.model_pattern === "zz-settings-*")).toMatchObject({
      output_per_mtok: 8, reasoning_per_mtok: 4, updated_at: EDIT_NOW, as_of: "2024-02-29",
    });
    expect(prices.weightUsd(call({
      model: "claude-opus-4-8", input_tokens: 1_000_000, output_tokens: 2_000_000, reasoning_tokens: 1_000_000,
    }))).toBe(23);
    expect(prices.weightUsd(call({
      model: "zz-settings-b", input_tokens: 0, output_tokens: 1_000_000, reasoning_tokens: 250_000,
    }))).toBe(7);

    const beforeInvalid = await route.GET();
    const changed = draft("claude-opus-4-8", { input_per_mtok: 99 });
    const nonfinite = JSON.stringify({
      prices: [changed, draft("zz-inf", { input_per_mtok: 123456789 })],
    }).replace("123456789", "1e309");
    const cases: [string, () => Promise<Response>][] = [
      ["embedded wildcard", () => put({ prices: [changed, draft("zz-set*ings")] })],
      ["bare star", () => put({ prices: [changed, draft("*")] })],
      ["negative rate", () => put({ prices: [changed, draft("zz-neg", { input_per_mtok: -1 })] })],
      ["nonfinite rate", () => rawPut(nonfinite)],
      ["duplicate pattern", () => put({ prices: [draft("zz-dup"), draft("zz-dup", { input_per_mtok: 1 })] })],
      ["malformed JSON", () => rawPut("{")],
      ["invalid date", () => put({ prices: [changed, draft("zz-date", { as_of: "2026-02-31" })] })],
      ["missing source", () => put({ prices: [changed, without(draft("zz-nosource"), "source")] })],
      ["empty batch", () => put({ prices: [] })],
      ["client updated_at", () => put({ prices: [{ ...draft("zz-extra"), updated_at: 1 }] })],
    ];
    for (const [label, send] of cases) {
      const invalid = await send();
      expect(invalid.status, label).toBe(400);
      expect((await invalid.json()).error.code, label).toBe("INVALID_INPUT");
    }
    expect(() => prices.putPrices([draft("zz-nan", { input_per_mtok: Number.NaN })]))
      .toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    const afterInvalid = await route.GET();
    const afterInvalidBody = afterInvalid.clone();
    expect(await afterInvalid.json()).toEqual(await beforeInvalid.json());

    vi.stubEnv("HUB_URL", "https://hub.example");
    vi.stubEnv("MACHINE_ID", "collector-1");
    expect(prices.weightUsd(call({
      model: "claude-opus-4-8", input_tokens: 1_000_000, output_tokens: 2_000_000, reasoning_tokens: 1_000_000,
    }))).toBe(23);
    expect(() => prices.putPrices([changed])).toThrow(expect.objectContaining({ code: "HUB_ONLY" }));
    const collectorGet = await route.GET();
    const collectorPut = await put({ prices: [changed] });
    expect([collectorGet.status, collectorPut.status]).toEqual([409, 409]);
    expect((await collectorGet.json()).error.code).toBe("HUB_ONLY");
    expect((await collectorPut.json()).error.code).toBe("HUB_ONLY");

    vi.stubEnv("HUB_URL", "");
    vi.stubEnv("MACHINE_ID", "");
    const still = await route.GET();
    expect(await still.json()).toEqual(await afterInvalidBody.json());
  });
});
