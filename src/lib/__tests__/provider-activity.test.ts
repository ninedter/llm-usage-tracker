import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

beforeAll(() => {
  process.env.LLM_DATA_DIR = mkdtempSync(join(tmpdir(), "provider-activity-"));
  // Hermetic: never read this machine's real ~/.grok/sessions.
  process.env.GROK_SESSIONS_DIR = mkdtempSync(join(tmpdir(), "provider-activity-grok-"));
});

import { createEvent, createSession, upsertTokenUsage } from "@/lib/db";
import { readDbSessionSource } from "@/lib/analytics/db-session-source";
import type { SessionQuery } from "@/lib/analytics/session-types";
import {
  ACTIVITY_PROVIDERS,
  antigravityActivity,
  dbProviderActivity,
  emptyActivityRow,
  getProviderActivity,
  parseProviderActivityQuery,
  type ProviderActivityRow,
} from "@/lib/analytics/provider-activity";
import type { AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import type { AgentEventType, DbProvider } from "@/types";

const ROW_KEYS = [
  "avgSessionMs", "costUsd", "inputTokens", "outputTokens", "sessions", "toolCalls", "toolSuccessPercent", "topModel",
];
const DAY = 86_400_000;
const A = Date.UTC(2026, 5, 1, 12); // full data
const B = A + 10 * DAY; // missing vs zero
const C = A + 20 * DAY; // recorded cost, placeholder model
const D = A + 30 * DAY; // tool calls without (all) results
const E = A + 35 * DAY; // Grok hook copies
const END = A + 40 * DAY;

function session(id: string, provider: DbProvider, startedAt: number, durationMs: number, machine = "local") {
  createSession(
    { id, status: "completed", project: "p", cwd: "/p", entrypoint: "cli", started_at: startedAt, ended_at: startedAt + durationMs, metadata: null },
    provider,
    { id: machine, label: null },
  );
}

function event(sessionId: string, provider: DbProvider, type: AgentEventType, at: number, summary = "ok", machine = "local") {
  createEvent(
    { agent_id: `${sessionId}-main`, session_id: sessionId, event_type: type, tool_name: type.startsWith("tool") ? "Bash" : null, summary, content: null, files_affected: null, timestamp: at },
    provider,
    null,
    machine,
  );
}

function tokens(sessionId: string, provider: DbProvider, model: string, input: number, output: number, cost = 0, machine = "local") {
  upsertTokenUsage(
    { session_id: sessionId, model, input_tokens: input, output_tokens: output, cache_read_tokens: 0, cache_write_tokens: 0, cost, updated_at: A },
    provider,
    machine,
  );
}

beforeAll(() => {
  // A: both providers, two machines for anthropic (comparison is hub-wide).
  session("a1", "anthropic", A, 60_000);
  session("a2", "anthropic", A + 1000, 180_000, "laptop");
  tokens("a1", "anthropic", "claude-opus", 100, 50);
  tokens("a2", "anthropic", "claude-sonnet", 300, 100, 0, "laptop");
  for (let i = 0; i < 4; i++) {
    event("a1", "anthropic", "tool_call", A + i * 10);
    event("a1", "anthropic", "tool_result", A + i * 10 + 5, i === 3 ? "command failed with error" : "ok");
  }
  session("o1", "openai", A + 2000, 30_000);
  tokens("o1", "openai", "gpt-5-codex", 1000, 200);
  event("o1", "openai", "tool_call", A + 2000);
  event("o1", "openai", "tool_result", A + 2001);
  event("o1", "openai", "tool_call", A + 2002);
  event("o1", "openai", "tool_result", A + 2003);

  // B: an anthropic session with no token rows and no captured events, and an
  // openai session whose recorded tokens and tool calls really are zero.
  session("b1", "anthropic", B, 5000);
  session("b2", "openai", B, 7000);
  tokens("b2", "openai", "gpt-5", 0, 0);
  event("b2", "openai", "status_change", B + 1);

  // C: a positive recorded cost (on the smaller model), and an openai period
  // dominated by codex-rollout's "codex" placeholder model.
  session("c1", "anthropic", C, 1000);
  tokens("c1", "anthropic", "claude-haiku", 10, 10, 2.5);
  tokens("c1", "anthropic", "claude-opus", 500, 500, 0);
  session("c2", "openai", C, 1000);
  tokens("c2", "openai", "codex", 900, 100);
  tokens("c2", "openai", "gpt-5", 10, 10);

  // D: Codex capture with tool calls only, and Claude with fewer results than calls.
  session("d1", "openai", D, 1000);
  for (let i = 0; i < 3; i++) event("d1", "openai", "tool_call", D + i);
  session("d2", "anthropic", D, 1000);
  for (let i = 0; i < 4; i++) event("d2", "anthropic", "tool_call", D + i);
  event("d2", "anthropic", "tool_result", D + 10, "ok");
  event("d2", "anthropic", "tool_result", D + 11, "Error: exit 1");

  // E: a Grok session that also ran the Claude-compatible hook on this machine.
  const grokSession = join(process.env.GROK_SESSIONS_DIR!, "project", "g-copy");
  mkdirSync(grokSession, { recursive: true });
  writeFileSync(join(grokSession, "events.jsonl"), "");
  session("g-copy", "anthropic", E, 1000);
  tokens("g-copy", "anthropic", "grok-4.3-heavy", 9999, 999);
  event("g-copy", "anthropic", "tool_call", E);
  event("g-copy", "anthropic", "tool_call", E + 1);
  session("g-copy", "anthropic", E, 1000, "laptop");
  tokens("g-copy", "anthropic", "claude-opus", 5, 1, 0, "laptop");
  event("g-copy", "anthropic", "tool_call", E, "ok", "laptop");
});

const window = (start: number) => ({ from: start - 1000, to: start + DAY });

it("reconciles legacy token rows to their owning session across totals, models and history", () => {
  const at = END + DAY;
  session("legacy-provider", "openai", at, 1000);
  // Older token rows can retain the column's default provider after session attribution.
  tokens("legacy-provider", "anthropic", "model-a", 30, 5, 1);
  tokens("legacy-provider", "openai", "model-b", 20, 4, 2);
  session("uncosted", "openai", at + 1, 100);
  const query: SessionQuery = { ...window(at), tab: "models", machine: "local", limit: 10, sort: "cost", order: "desc" };
  const modelView = readDbSessionSource("openai", query);
  expect(modelView.activity).toMatchObject({ sessions: 2, inputTokens: 50, outputTokens: 9, costUsd: 3 });
  expect(modelView.days).toMatchObject([{ sessions: 2, input: 50, output: 9 }]);
  expect(modelView.models.map(m => [m.model, m.daily?.[0].input])).toEqual([["model-a", 30], ["model-b", 20]]);
  const history = readDbSessionSource("openai", { ...query, tab: "sessions" });
  expect(history.records.map(r => [r.input, r.output, r.cost])).toEqual([[50, 9, 3], [null, null, null]]);
});

describe("parseProviderActivityQuery", () => {
  const parse = (qs: string) => parseProviderActivityQuery(new URL(`http://hub/api/analytics/provider-activity?${qs}`));

  it("accepts a range and defaults to every provider in a fixed order", () => {
    expect(parse("from=0&to=1000")).toEqual({ ok: true, range: { from: 0, to: 1000 }, providers: [...ACTIVITY_PROVIDERS] });
    expect(parse("from=5&to=6&provider=all")).toMatchObject({ ok: true, providers: ["anthropic", "openai", "grok", "antigravity"] });
    expect(parse("from=5&to=6&provider=grok")).toMatchObject({ ok: true, providers: ["grok"] });
    expect(parse("from=5&to=6&machine=all")).toMatchObject({ ok: true });
  });

  it.each([
    "", "to=1000", "from=0", "from=&to=1", "from=-1&to=5", "from=1.5&to=5", "from=1e3&to=5000", "from=0x10&to=99",
    "from=5&to=5", "from=6&to=5", "from=0&to=9999999999999999", "from=0&to=253402300800000", "from= 1&to=5",
  ])("rejects range %j", (qs) => {
    expect(parse(qs)).toMatchObject({ ok: false, code: "INVALID_RANGE" });
  });

  it.each(["", "ALL", "claude", "anthropic,openai", "Grok"])("rejects provider %j", (provider) => {
    expect(parse(`from=0&to=5&provider=${provider}`)).toMatchObject({ ok: false, code: "INVALID_PROVIDER" });
  });

  it("refuses a machine scope because the comparison is hub-wide", () => {
    expect(parse("from=0&to=5&machine=laptop")).toMatchObject({ ok: false, code: "INVALID_SCOPE" });
  });
});

describe("dbProviderActivity (Claude and OpenAI from the hub DB)", () => {
  it("scopes each provider explicitly and spans every machine", () => {
    expect(dbProviderActivity(window(A), "anthropic")).toEqual({
      sessions: 2, inputTokens: 400, outputTokens: 150, costUsd: null, toolCalls: 4,
      toolSuccessPercent: 75, avgSessionMs: 120_000, topModel: "claude-sonnet",
    });
    expect(dbProviderActivity(window(A), "openai")).toEqual({
      sessions: 1, inputTokens: 1000, outputTokens: 200, costUsd: null, toolCalls: 2,
      toolSuccessPercent: 100, avgSessionMs: 30_000, topModel: "gpt-5-codex",
    });
  });

  it("reports missing token and tool capture as null, not 0", () => {
    expect(dbProviderActivity(window(B), "anthropic")).toEqual({
      sessions: 1, inputTokens: null, outputTokens: null, costUsd: null, toolCalls: null,
      toolSuccessPercent: null, avgSessionMs: 5000, topModel: null,
    });
  });

  it("keeps recorded zeros as 0 and never invents a success rate", () => {
    expect(dbProviderActivity(window(B), "openai")).toEqual({
      sessions: 1, inputTokens: 0, outputTokens: 0, costUsd: null, toolCalls: 0,
      toolSuccessPercent: null, avgSessionMs: 7000, topModel: null,
    });
    // A range with no activity at all: counts are a true zero, averages are undefined.
    expect(dbProviderActivity(window(B + 5 * DAY), "anthropic")).toEqual({
      sessions: 0, inputTokens: 0, outputTokens: 0, costUsd: null, toolCalls: 0,
      toolSuccessPercent: null, avgSessionMs: null, topModel: null,
    });
  });

  it("reports cost only when recorded and ranks the top model by tokens, not cost", () => {
    const row = dbProviderActivity(window(C), "anthropic");
    expect(row.costUsd).toBe(2.5);
    expect(row.topModel).toBe("claude-opus");
  });

  it("returns an unknown top model when a placeholder dominates", () => {
    expect(dbProviderActivity(window(C), "openai").topModel).toBeNull();
  });

  it("derives success only from recorded tool results", () => {
    // Codex hooks that record calls but no results: no success figure at all.
    const codex = dbProviderActivity(window(D), "openai");
    expect([codex.toolCalls, codex.toolSuccessPercent]).toEqual([3, null]);
    // 4 calls but only 2 results, 1 failing: 50%, not (4 - 1) / 4 = 75%.
    const claude = dbProviderActivity(window(D), "anthropic");
    expect([claude.toolCalls, claude.toolSuccessPercent]).toEqual([4, 50]);
  });

  it("excludes Grok's local Claude-hook copies from the anthropic row", () => {
    // The local g-copy is Grok's own session (Grok reports it). The laptop row
    // with the same id is a real Claude session on another machine.
    expect(dbProviderActivity(window(E), "anthropic")).toEqual({
      sessions: 1, inputTokens: 5, outputTokens: 1, costUsd: null, toolCalls: 1,
      toolSuccessPercent: null, avgSessionMs: 1000, topModel: "claude-opus",
    });
  });

  it("treats from=0 as all time", () => {
    const row = dbProviderActivity({ from: 0, to: END }, "anthropic");
    expect(row.sessions).toBe(6);
    expect(row.costUsd).toBe(2.5);
    expect(row.topModel).toBe("claude-opus");
  });
});

// --- Antigravity -------------------------------------------------------------

/** Local-calendar helpers so these tests hold in any TZ. */
const local = (y: number, m: number, d: number, h = 0) => new Date(y, m - 1, d, h).getTime();
const iso = (ms: number) => new Date(ms).toISOString();
/** The canonical exclusive end of local day y-m-d: the next local midnight. */
const nextMidnight = (y: number, m: number, d: number) => local(y, m, d + 1);

// generatedAt is days after lastObservedAt on purpose: it must play no part.
function snapshot(overrides: Partial<NonNullable<AntigravityAnalytics["cli"]>> = {}, generatedAt = local(2026, 11, 25, 18)): AntigravityAnalytics {
  return {
    schemaVersion: 1,
    generatedAt: iso(generatedAt),
    dayBoundary: "host-local",
    history: {
      trackingSince: iso(local(2026, 1, 1)), lastActivity: null, conversations: 40, steps: 9000, surfaces: [],
      daily: [{ date: "2026-11-12", observedSteps: 500, baselineSteps: 0, activeConversations: 9 }],
    },
    cli: {
      trackingSince: iso(local(2026, 11, 10, 9)),
      lastObservedAt: iso(local(2026, 11, 20, 17)),
      sessions: 3,
      totals: { inputTokens: 1600, outputTokens: 160 },
      byModel: [
        { model: "gemini-3-pro", inputTokens: 1000, outputTokens: 100, sessions: 2 },
        { model: "gemini-3-flash", inputTokens: 500, outputTokens: 50, sessions: 1 },
      ],
      unattributed: { inputTokens: 100, outputTokens: 10 },
      daily: [
        { date: "2026-11-10", inputTokens: 600, outputTokens: 60, unattributed: { inputTokens: 100, outputTokens: 10 },
          models: [{ model: "gemini-3-pro", inputTokens: 500, outputTokens: 50 }] },
        { date: "2026-11-12", inputTokens: 500, outputTokens: 50, unattributed: { inputTokens: 0, outputTokens: 0 },
          models: [{ model: "gemini-3-flash", inputTokens: 500, outputTokens: 50 }] },
        { date: "2026-11-20", inputTokens: 500, outputTokens: 50, unattributed: { inputTokens: 0, outputTokens: 0 },
          models: [{ model: "gemini-3-pro", inputTokens: 500, outputTokens: 50 }] },
      ],
      lastCall: null,
      context: null,
      estimatedCostUsd: 4.2,
      quality: { statuslinesProcessed: 9, duplicatesIgnored: 0, replaysIgnored: 0, resetsDetected: 0, untrackedPayloads: 0 },
      ...overrides,
    },
    limitations: [],
    warnings: [],
  };
}

describe("antigravityActivity", () => {
  it("is all null without a snapshot or without CLI token data", () => {
    expect(antigravityActivity({ from: 0, to: Date.now() }, null)).toEqual(emptyActivityRow());
    const historyOnly = { ...snapshot(), cli: null };
    expect(antigravityActivity({ from: 0, to: Date.now() }, historyOnly)).toEqual(emptyActivityRow());
  });

  it("uses exact all-time totals, sessions and model split for a lifetime selection", () => {
    const lifetime = {
      sessions: 3, inputTokens: 1600, outputTokens: 160, costUsd: null, toolCalls: null,
      toolSuccessPercent: null, avgSessionMs: null, topModel: "gemini-3-pro",
    };
    expect(antigravityActivity({ from: 0, to: local(2026, 11, 29) }, snapshot())).toEqual(lifetime);
    // The horizon is lastObservedAt (Nov 20 17:00), not generatedAt (Nov 25).
    expect(antigravityActivity({ from: 0, to: local(2026, 11, 21) }, snapshot())).toEqual(lifetime);
  });

  it("never counts session starts in a date slice, even one spanning the whole tracked period", () => {
    // CLI sessions are dated by first sight, which can come after they started.
    expect(antigravityActivity({ from: local(2026, 11, 1), to: nextMidnight(2026, 11, 20) }, snapshot())).toEqual({
      sessions: null, inputTokens: 1600, outputTokens: 160, costUsd: null, toolCalls: null,
      toolSuccessPercent: null, avgSessionMs: null, topModel: "gemini-3-pro",
    });
    // from=0 with an end before lastObservedAt is a slice too.
    const early = antigravityActivity({ from: 0, to: nextMidnight(2026, 11, 12) }, snapshot());
    expect([early.sessions, early.inputTokens, early.outputTokens]).toEqual([null, 1100, 110]);
  });

  it("sums complete local days of [from, to) with to as the exclusive next midnight", () => {
    // Nov 11-14 holds only the Nov 12 bucket.
    expect(antigravityActivity({ from: local(2026, 11, 11), to: nextMidnight(2026, 11, 14) }, snapshot())).toEqual({
      sessions: null, inputTokens: 500, outputTokens: 50, costUsd: null, toolCalls: null,
      toolSuccessPercent: null, avgSessionMs: null, topModel: "gemini-3-flash",
    });
    expect(antigravityActivity({ from: local(2026, 11, 12), to: nextMidnight(2026, 11, 12) }, snapshot()).inputTokens).toBe(500);
    // Exclusive end: 23:59:59.999 does not complete Nov 12.
    expect(antigravityActivity({ from: local(2026, 11, 12), to: nextMidnight(2026, 11, 12) - 1 }, snapshot()).inputTokens).toBeNull();
    // Starting mid-day drops that partial day (the Nov 10 bucket).
    expect(antigravityActivity({ from: local(2026, 11, 10, 12), to: nextMidnight(2026, 11, 12) }, snapshot()).inputTokens).toBe(500);
    // No complete day at all: unknown, not 0.
    expect(antigravityActivity({ from: local(2026, 11, 12, 1), to: local(2026, 11, 12, 23) }, snapshot()).inputTokens).toBeNull();
  });

  it("returns null for a slice with no observed bucket, but 0 for an explicit zero bucket", () => {
    // Nov 15-18 has no bucket ("No observation" in History): not an invented 0.
    const unobserved = antigravityActivity({ from: local(2026, 11, 15), to: nextMidnight(2026, 11, 18) }, snapshot());
    expect([unobserved.inputTokens, unobserved.outputTokens, unobserved.topModel]).toEqual([null, null, null]);
    const withZero = snapshot();
    withZero.cli!.daily.push({ date: "2026-11-16", inputTokens: 0, outputTokens: 0, unattributed: { inputTokens: 0, outputTokens: 0 }, models: [] });
    const zero = antigravityActivity({ from: local(2026, 11, 15), to: nextMidnight(2026, 11, 18) }, withZero);
    expect([zero.inputTokens, zero.outputTokens, zero.topModel]).toEqual([0, 0, null]);
  });

  it("returns null before tracking and after the last observation", () => {
    const beforeTracking = antigravityActivity({ from: local(2026, 10, 1), to: nextMidnight(2026, 11, 9) }, snapshot());
    expect([beforeTracking.inputTokens, beforeTracking.outputTokens]).toEqual([null, null]);
    // Nov 21-24 lies before generatedAt but after lastObservedAt.
    expect(antigravityActivity({ from: local(2026, 11, 21), to: nextMidnight(2026, 11, 24) }, snapshot()).inputTokens).toBeNull();
  });

  it("counts only observed buckets when a slice starts before tracking, with a deterministic top-model tie", () => {
    // Nov 5-15: buckets Nov 10 and 12. pro and flash tie at 550, so the name decides.
    const row = antigravityActivity({ from: local(2026, 11, 5), to: nextMidnight(2026, 11, 15) }, snapshot());
    expect([row.inputTokens, row.outputTokens, row.sessions, row.topModel]).toEqual([1100, 110, null, "gemini-3-flash"]);
  });

  it("returns null instead of an undercount when tracked days fell out of the 90-day series", () => {
    const old = snapshot({
      trackingSince: iso(local(2026, 1, 5)),
      daily: [{ date: "2026-11-20", inputTokens: 5, outputTokens: 1, unattributed: { inputTokens: 0, outputTokens: 0 }, models: [] }],
    });
    // The series now starts Aug 23 (Nov 20 - 89 days); Jan 5 - Aug 22 is no longer exported.
    expect(antigravityActivity({ from: local(2026, 8, 1), to: nextMidnight(2026, 11, 20) }, old).inputTokens).toBeNull();
    expect(antigravityActivity({ from: local(2026, 8, 23), to: nextMidnight(2026, 11, 20) }, old).inputTokens).toBe(5);
    // Unattributed tokens count toward totals but never name a top model.
    expect(antigravityActivity({ from: local(2026, 8, 23), to: nextMidnight(2026, 11, 20) }, old).topModel).toBeNull();
  });

  it("never reports the latest-session cost estimate, conversations or steps", () => {
    for (const range of [{ from: 0, to: local(2026, 11, 29) }, { from: local(2026, 11, 11), to: nextMidnight(2026, 11, 14) }]) {
      const row = antigravityActivity(range, snapshot());
      expect([row.costUsd, row.toolCalls, row.toolSuccessPercent, row.avgSessionMs]).toEqual([null, null, null, null]);
      expect(row.sessions).not.toBe(40); // conversations
    }
  });
});

describe("getProviderActivity", () => {
  const keysOf = (row: ProviderActivityRow | undefined) => Object.keys(row ?? {}).sort();

  const grokRow: ProviderActivityRow = {
    sessions: 2, inputTokens: 300, outputTokens: 30, costUsd: null, toolCalls: 4,
    toolSuccessPercent: 75, avgSessionMs: null, topModel: "grok-4.3-heavy",
  };

  it("returns one same-shaped row per requested provider and nothing else", () => {
    const grok = vi.fn(() => grokRow);
    const rows = getProviderActivity(window(A), ACTIVITY_PROVIDERS, {
      db: dbProviderActivity,
      antigravity: () => snapshot(),
      grok,
    });
    expect(Object.keys(rows)).toEqual(["anthropic", "openai", "grok", "antigravity"]);
    for (const provider of ACTIVITY_PROVIDERS) expect(keysOf(rows[provider])).toEqual(ROW_KEYS);
    // Grok is read for the same requested range, not assumed empty.
    expect(rows.grok).toEqual(grokRow);
    expect(grok).toHaveBeenCalledWith(window(A));

    const one = getProviderActivity(window(A), ["openai"], { db: dbProviderActivity, antigravity: () => snapshot(), grok });
    expect(Object.keys(one)).toEqual(["openai"]);
    expect(grok).toHaveBeenCalledTimes(1);
  });

  it("keeps the other providers when one source fails", () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const range = { from: 0, to: local(2026, 11, 29) };
    const brokenAntigravity = getProviderActivity(range, ACTIVITY_PROVIDERS, {
      db: dbProviderActivity,
      antigravity: () => { throw new Error("Antigravity analytics snapshot is unreadable"); },
      grok: () => grokRow,
    });
    expect(brokenAntigravity.antigravity).toEqual(emptyActivityRow());
    expect(brokenAntigravity.anthropic?.sessions).toBe(6);
    expect(brokenAntigravity.grok).toEqual(grokRow);

    const brokenDb = getProviderActivity(range, ACTIVITY_PROVIDERS, {
      db: () => { throw new Error("SQLITE_CORRUPT"); },
      antigravity: () => snapshot(),
      grok: () => grokRow,
    });
    expect(brokenDb.anthropic).toEqual(emptyActivityRow());
    expect(brokenDb.openai).toEqual(emptyActivityRow());
    expect(brokenDb.antigravity?.inputTokens).toBe(1600);

    const brokenGrok = getProviderActivity(range, ACTIVITY_PROVIDERS, {
      db: dbProviderActivity,
      antigravity: () => snapshot(),
      grok: () => { throw new Error("Grok session data is unreadable"); },
    });
    expect(brokenGrok.grok).toEqual(emptyActivityRow());
    expect(brokenGrok.anthropic?.sessions).toBe(6);
    expect(brokenGrok.antigravity?.inputTokens).toBe(1600);
    expect(quiet).toHaveBeenCalledTimes(4);
    quiet.mockRestore();
  });
});
