import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";

// getDb() reads LLM_DATA_DIR lazily, so set it before importing the route.
let dataDir: string;
let usageDir: string;
let grokDir: string;
let route: typeof import("@/app/api/analytics/provider-activity/route");

const T0 = Date.UTC(2026, 6, 1, 12);
const NULL_ROW = {
  sessions: null, inputTokens: null, outputTokens: null, costUsd: null,
  toolCalls: null, toolSuccessPercent: null, avgSessionMs: null, topModel: null,
};
// An existing but empty Grok session store: recorded zeros, not unknowns.
const EMPTY_GROK = { ...NULL_ROW, sessions: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0 };

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "provider-activity-route-"));
  process.env.LLM_DATA_DIR = dataDir;
  const db = await import("@/lib/db");
  route = await import("@/app/api/analytics/provider-activity/route");
  const base = { status: "completed" as const, project: "p", cwd: "/p", entrypoint: "cli", metadata: null };
  db.createSession({ ...base, id: "s1", started_at: T0, ended_at: T0 + 10_000 }, "anthropic", { id: "mini", label: null });
  db.createSession({ ...base, id: "s2", started_at: T0, ended_at: T0 + 30_000 }, "anthropic", { id: "laptop", label: null });
  db.upsertTokenUsage(
    { session_id: "s1", model: "claude-opus", input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, cost: 0, updated_at: T0 },
    "anthropic",
    "mini",
  );
});
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

beforeEach(() => {
  usageDir = mkdtempSync(join(tmpdir(), "provider-activity-ag-"));
  grokDir = mkdtempSync(join(tmpdir(), "provider-activity-grok-"));
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", usageDir);
  vi.stubEnv("GROK_SESSIONS_DIR", grokDir); // never this machine's real ~/.grok/sessions
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(usageDir, { recursive: true, force: true });
  rmSync(grokDir, { recursive: true, force: true });
});

const get = (qs: string) => route.GET(new NextRequest(`http://localhost/api/analytics/provider-activity?${qs}`));
const range = `from=${T0 - 1000}&to=${T0 + 86_400_000}`;

describe("GET /api/analytics/provider-activity", () => {
  it.each([
    ["to=5", "INVALID_RANGE"],
    ["from=10&to=10", "INVALID_RANGE"],
    ["from=abc&to=10", "INVALID_RANGE"],
    [`${range}&provider=claude`, "INVALID_PROVIDER"],
    [`${range}&provider=`, "INVALID_PROVIDER"],
    [`${range}&machine=mini`, "INVALID_SCOPE"],
  ])("rejects %s with a 400 %s", async (qs, code) => {
    const response = await get(qs);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ success: false, error: { code } });
  });

  it("returns every provider by default, hub-wide, in the standard envelope", async () => {
    const response = await get(range);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(Object.keys(body.data)).toEqual(["rows"]);
    expect(Object.keys(body.data.rows)).toEqual(["anthropic", "openai", "grok", "antigravity"]);
    // Both machines' sessions count; nothing is machine-scoped.
    expect(body.data.rows.anthropic).toEqual({
      sessions: 2, inputTokens: 10, outputTokens: 5, costUsd: null, toolCalls: null,
      toolSuccessPercent: null, avgSessionMs: 20_000, topModel: "claude-opus",
    });
    expect(body.data.rows.openai).toEqual({ ...NULL_ROW, sessions: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0 });
    expect(body.data.rows.grok).toEqual(EMPTY_GROK);
    expect(body.data.rows.antigravity).toEqual(NULL_ROW); // no collector snapshot
  });

  it("returns only the selected provider", async () => {
    const body = await (await get(`${range}&provider=grok`)).json();
    expect(body.data.rows).toEqual({ grok: EMPTY_GROK });
  });

  it("reports Grok Build history from the session store without private data", async () => {
    const dir = join(grokDir, "secret-project", "SECRET-GROK-SESSION");
    mkdirSync(dir, { recursive: true });
    const created = new Date(T0).toISOString().replace("Z", "000Z");
    const ended = new Date(T0 + 60_000).toISOString().replace("Z", "000+00:00");
    const split = { inputTokens: 40, cachedReadTokens: 10, outputTokens: 4 }; // 30 fresh input
    writeFileSync(join(dir, "summary.json"), JSON.stringify({
      info: { id: "SECRET-GROK-SESSION", cwd: "/Users/secret/cwd" }, session_summary: "SECRET SUMMARY", created_at: created,
    }));
    writeFileSync(join(dir, "usage.json"), JSON.stringify({
      sessionId: "SECRET-GROK-SESSION", session: split,
      turns: [{ turnNumber: 1, endedAt: ended, ...split, costUsdTicks: 5, modelUsage: { "grok-4.3-heavy": split } }],
    }));
    writeFileSync(join(dir, "events.jsonl"), [
      { type: "tool_started", ts: new Date(T0 + 1000).toISOString(), tool_name: "read_file" },
      { type: "tool_completed", ts: new Date(T0 + 2000).toISOString(), tool_call_id: "c1", outcome: "success" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");

    const response = await get(`${range}&provider=grok`);
    const text = await response.text();
    expect(JSON.parse(text).data.rows).toEqual({
      grok: { ...NULL_ROW, sessions: 1, inputTokens: 30, outputTokens: 4, toolCalls: 1, toolSuccessPercent: 100, topModel: "grok-4.3-heavy" },
    });
    for (const secret of ["SECRET-GROK-SESSION", "secret-project", "/Users/secret/cwd", "SECRET SUMMARY", grokDir]) {
      expect(text).not.toContain(secret);
    }
  });

  it("keeps other providers visible when the Grok store is unreadable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const file = join(grokDir, "store-is-a-file");
    writeFileSync(file, "x");
    vi.stubEnv("GROK_SESSIONS_DIR", file);
    const body = await (await get(range)).json();
    expect(body.data.rows.grok).toEqual(NULL_ROW);
    expect(body.data.rows.anthropic.sessions).toBe(2);
  });

  it("accepts from=0 as all time and the explicit 'all' provider", async () => {
    const body = await (await get(`from=0&to=${T0 + 86_400_000}&provider=all&machine=all`)).json();
    expect(body.data.rows.anthropic.sessions).toBe(2);
  });

  it("keeps other providers visible when the Antigravity snapshot is unreadable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(join(usageDir, "analytics.json"), "{not json");
    let body = await (await get(range)).json();
    expect(body.success).toBe(true);
    expect(body.data.rows.antigravity).toEqual(NULL_ROW);
    expect(body.data.rows.anthropic.sessions).toBe(2);

    rmSync(join(usageDir, "analytics.json"));
    mkdirSync(join(usageDir, "analytics.json")); // not a regular file
    body = await (await get(range)).json();
    expect(body.data.rows.antigravity).toEqual(NULL_ROW);
    expect(body.data.rows.anthropic.sessions).toBe(2);
  });

  it("reads Antigravity lifetime totals from the collector snapshot", async () => {
    const at = new Date(T0).toISOString();
    writeFileSync(join(usageDir, "analytics.json"), JSON.stringify({
      schemaVersion: 1, generatedAt: at, dayBoundary: "host-local", history: null, warnings: [],
      cli: {
        trackingSince: at, lastObservedAt: at, sessions: 2,
        totals: { inputTokens: 70, outputTokens: 7 },
        byModel: [{ model: "gemini-3-pro", inputTokens: 70, outputTokens: 7, sessions: 2 }],
        unattributed: { inputTokens: 0, outputTokens: 0 }, daily: [],
        lastCall: null, context: null, estimatedCostUsd: 9.99,
        quality: { statuslinesProcessed: 1, duplicatesIgnored: 0, replaysIgnored: 0, resetsDetected: 0, untrackedPayloads: 0 },
      },
    }));
    const body = await (await get(`from=0&to=${T0 + 1}&provider=antigravity`)).json();
    expect(body.data.rows).toEqual({
      antigravity: { ...NULL_ROW, sessions: 2, inputTokens: 70, outputTokens: 7, topModel: "gemini-3-pro" },
    });
  });
});
