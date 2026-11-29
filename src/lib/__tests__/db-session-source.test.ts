import { beforeAll, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

beforeAll(() => {
  process.env.LLM_DATA_DIR = mkdtempSync(join(tmpdir(), "db-session-source-"));
  // Hermetic: the analytics views exclude local Claude-hook copies of these ids.
  process.env.GROK_SESSIONS_DIR = mkdtempSync(join(tmpdir(), "db-session-source-grok-"));
});

import { createEvent, createSession, getAnalyticsDb, upsertTokenUsage } from "@/lib/db";
import { readDbSessionSource } from "@/lib/analytics/db-session-source";
import { dbProviderActivity } from "@/lib/analytics/provider-activity";
import { compareSessionRecords, type SessionQuery, type SessionRecord, type SessionSource } from "@/lib/analytics/session-types";
import type { AgentEventType, DbProvider, SessionRecord as DbSession } from "@/types";

/** Local calendar helpers so day keys match SQLite `localtime` in any timezone. */
const at = (y: number, m: number, d: number, h = 12, min = 0, s = 0) => new Date(y, m - 1, d, h, min, s).getTime();
const dayKey = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const FROM = at(2026, 6, 2, 0); // 2026-06-02 local midnight, inclusive
const TO = at(2026, 6, 4, 0); // 2026-06-04 local midnight, exclusive
const WIDE_TO = at(2026, 6, 6, 0);
const JUNE2 = at(2026, 6, 2);
const JUNE3 = at(2026, 6, 3);
const JUNE5 = at(2026, 6, 5);

function session(id: string, provider: DbProvider, startedAt: number, durationMs: number | null, machine = "local", project = id, entrypoint = "cli", status: DbSession["status"] = "completed") {
  createSession(
    {
      id, status, project, cwd: `/${project}`, entrypoint,
      started_at: startedAt,
      ended_at: durationMs === null ? null : startedAt + durationMs,
      metadata: null,
    },
    provider,
    { id: machine, label: null },
  );
}

function event(sessionId: string, provider: DbProvider, type: AgentEventType, timestamp: number, summary = "ok", machine = "local", tool: string | null = type.startsWith("tool") ? "Bash" : null) {
  createEvent(
    { agent_id: `${sessionId}-main`, session_id: sessionId, event_type: type, tool_name: tool, summary, content: null, files_affected: null, timestamp },
    provider,
    null,
    machine,
  );
}

/** `updatedAt` defaults outside the window so a reader cannot attribute tokens by that column. */
function tokens(sessionId: string, provider: DbProvider, model: string, input: number, output: number, extra: { cost?: number; cacheRead?: number; cacheWrite?: number; machine?: string; updatedAt?: number } = {}) {
  upsertTokenUsage(
    {
      session_id: sessionId, model, input_tokens: input, output_tokens: output,
      cache_read_tokens: extra.cacheRead ?? 0, cache_write_tokens: extra.cacheWrite ?? 0,
      cost: extra.cost ?? 0, updated_at: extra.updatedAt ?? 0,
    },
    provider,
    extra.machine ?? "local",
  );
}

beforeAll(() => {
  const grokCopy = join(process.env.GROK_SESSIONS_DIR!, "project", "g-copy");
  mkdirSync(grokCopy, { recursive: true });
  writeFileSync(join(grokCopy, "events.jsonl"), "");

  // Started exactly at `from`. Two tools; Slow's result is 301s later and must not get a duration.
  session("edge", "anthropic", FROM, 1_000, "local", "edge", "cli");
  tokens("edge", "anthropic", "claude-opus", 1, 1);
  event("edge", "anthropic", "tool_call", FROM + 10);
  event("edge", "anthropic", "tool_result", FROM + 50, "ok");
  event("edge", "anthropic", "tool_call", FROM + 100, "ok", "local", "Slow");
  event("edge", "anthropic", "tool_result", FROM + 100 + 301_000, "ok", "local", "Slow");

  // Two models, calls inside and outside the window, one failing result, one unnamed call.
  session("alpha", "anthropic", JUNE2, 120_000, "local", "alpha", "cli");
  tokens("alpha", "anthropic", "claude-opus", 100, 40, { cacheRead: 7, cacheWrite: 3 });
  tokens("alpha", "anthropic", "claude-haiku", 10, 5, { cacheRead: 1, cacheWrite: 2, cost: 1.25 });
  event("alpha", "anthropic", "tool_call", FROM - 5_000); // before the window; still this session's call
  event("alpha", "anthropic", "tool_call", JUNE2);
  event("alpha", "anthropic", "tool_result", JUNE2 + 100, "ok");
  event("alpha", "anthropic", "tool_call", JUNE2 + 200);
  event("alpha", "anthropic", "tool_result", JUNE2 + 250, "Error: boom");
  event("alpha", "anthropic", "tool_call", JUNE2 + 300, "ok", "local", null);
  event("alpha", "anthropic", "status_change", JUNE2 + 400, "working", "local", null);
  event("alpha", "anthropic", "tool_call", TO); // exactly `to`: outside the event window

  // Recorded zero tokens, no captured events, other machine.
  session("beta", "anthropic", JUNE2 + 1_000, 10_000, "laptop", "beta", "ide");
  tokens("beta", "anthropic", "claude-sonnet", 0, 0, { machine: "laptop" });

  // Same local day as the tokened sessions, but nothing was measured for it.
  session("bare", "anthropic", JUNE2 + 2_000, 1_000, "local", "bare", "cli");

  // Next day: events but no tool calls, so the tool count is a recorded 0.
  session("gamma", "anthropic", JUNE3, 5_000, "local", "gamma", "hook");
  event("gamma", "anthropic", "status_change", JUNE3 + 1, "idle", "local", null);

  // Open session: duration and tools were not recorded.
  session("open", "anthropic", JUNE3 + 1_000, null, "local", "open", "", "active");

  // Same timestamp, so record order falls through to key.
  session("tie-a", "anthropic", JUNE3 + 5_000, 2_000, "local", "tie-a", "cli");
  session("tie-b", "anthropic", JUNE3 + 5_000, 2_000, "local", "tie-b", "cli");

  // Started before the window. Its in-window tool call counts; its tokens must not
  // (updated_at is inside the window, started_at is not).
  session("before", "anthropic", FROM - 86_400_000, 1_000, "local", "before", "cli");
  tokens("before", "anthropic", "claude-out", 999, 999, { updatedAt: JUNE2 });
  event("before", "anthropic", "tool_call", JUNE2 + 500);

  // Local hook copy of a Grok session, plus a real Claude session with the same id.
  session("g-copy", "anthropic", JUNE2, 1_000, "local", "grok-hook", "cli");
  tokens("g-copy", "anthropic", "grok-4", 9_999, 999);
  event("g-copy", "anthropic", "tool_call", JUNE2 + 1);
  event("g-copy", "anthropic", "tool_call", JUNE2 + 2);
  session("g-copy", "anthropic", JUNE2 + 500, 1_000, "laptop", "g-copy", "cli");
  tokens("g-copy", "anthropic", "claude-opus", 5, 1, { machine: "laptop" });
  event("g-copy", "anthropic", "tool_call", JUNE2 + 800, "ok", "laptop");
  event("g-copy", "anthropic", "tool_result", JUNE2 + 850, "ok", "laptop");

  // Later days prove the reader does not invent the empty day between them.
  session("far", "anthropic", JUNE5, 1_000, "local", "far", "cli");
  tokens("far", "anthropic", "claude-opus", 2, 2);
  session("cutoff", "anthropic", WIDE_TO, 1_000, "local", "cutoff", "cli");
  tokens("cutoff", "anthropic", "claude-opus", 50_000, 50_000);

  // Placeholder model "codex" dominates. Calls have no results. Daily splits a model over two days.
  session("o1", "openai", JUNE2 + 2_000, 30_000, "local", "codex-app", "codex");
  tokens("o1", "openai", "codex", 900, 100);
  tokens("o1", "openai", "gpt-5", 50, 20, { cacheRead: 4 });
  for (let i = 0; i < 3; i++) event("o1", "openai", "tool_call", JUNE2 + 2_100 + i, "ok", "local", "Read");
  session("o2", "openai", JUNE3, 1_000, "local", "codex-app", "codex");
  tokens("o2", "openai", "gpt-5", 1, 1);

  getAnalyticsDb();
});

function ask(provider: "anthropic" | "openai", over: Partial<SessionQuery> = {}): SessionSource {
  return readDbSessionSource(provider, {
    from: FROM, to: TO, tab: "insights", sort: "time", order: "desc", limit: 20, ...over,
  });
}

function one(source: SessionSource, model: string) {
  const found = source.models.filter((row) => row.model === model);
  expect(found, model).toHaveLength(1);
  return found[0];
}

function onDay(source: SessionSource, date: string) {
  const found = source.days.filter((row) => row.date === date);
  expect(found, date).toHaveLength(1);
  return found[0];
}

const dated = <T extends { date: string }>(rows: T[]) => [...rows].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

const fixtureId = (row: SessionRecord) => row.machine + ":" + row.label;

function record(source: SessionSource, key: string): SessionRecord {
  const found = source.records.filter((row) => fixtureId(row) === key);
  expect(found, key).toHaveLength(1);
  return found[0];
}

/** Count statement executions during one read. A per-session or per-day loop would exceed the cap. */
function executions(run: () => void): number {
  const original = Database.prototype.prepare;
  let calls = 0;
  Database.prototype.prepare = function (this: Database.Database, sql: string) {
    const statement = original.call(this, sql);
    for (const name of ["all", "get", "run"] as const) {
      const method = statement[name] as (...args: unknown[]) => unknown;
      (statement[name] as (...args: unknown[]) => unknown) = (...args: unknown[]) => {
        calls += 1;
        return method.apply(statement, args);
      };
    }
    return statement;
  } as typeof original;
  try {
    run();
    return calls;
  } finally {
    Database.prototype.prepare = original;
  }
}

describe("readDbSessionSource days and models", () => {
  it("attributes fresh tokens to the local day a session started and does not fill empty days", () => {
    const source = ask("anthropic");
    expect(source.days.map((row) => row.date)).toEqual([dayKey(JUNE2), dayKey(JUNE3)]);
    // Five starts. alpha's two models count once. The bare session contributes no tokens.
    expect(onDay(source, dayKey(JUNE2))).toEqual({ date: dayKey(JUNE2), input: 116, output: 47, sessions: 5 });
    // Starts were recorded and no token row exists for any of them.
    expect(onDay(source, dayKey(JUNE3))).toEqual({ date: dayKey(JUNE3), input: null, output: null, sessions: 4 });

    const wide = ask("anthropic", { to: WIDE_TO });
    expect(wide.days.map((row) => row.date)).toEqual([dayKey(JUNE2), dayKey(JUNE3), dayKey(JUNE5)]);
    expect(onDay(wide, dayKey(JUNE5))).toEqual({ date: dayKey(JUNE5), input: 2, output: 2, sessions: 1 });
    expect(wide.models.some((row) => row.model === "claude-out")).toBe(false);
  });

  it("reports per-model tokens, cache, cost, and daily history without inventing latency", () => {
    const source = ask("anthropic", { tab: "models" });
    expect(source.models.map((row) => row.model).sort()).toEqual(["claude-haiku", "claude-opus", "claude-sonnet"]);

    const opus = one(source, "claude-opus");
    expect(opus).toMatchObject({ input: 106, output: 42, calls: null, medianMs: null, p95Ms: null, cacheRead: 7, cacheWrite: 3, cost: null });
    expect(dated(opus.daily ?? [])).toEqual([{ date: dayKey(JUNE2), input: 106, output: 42 }]);

    const haiku = one(source, "claude-haiku");
    expect(haiku).toMatchObject({ input: 10, output: 5, calls: null, medianMs: null, p95Ms: null, cacheRead: 1, cacheWrite: 2, cost: 1.25 });
    expect(dated(haiku.daily ?? [])).toEqual([{ date: dayKey(JUNE2), input: 10, output: 5 }]);

    // A recorded 0 is kept. Daily values are numbers, so the zero row is present.
    const sonnet = one(source, "claude-sonnet");
    expect(sonnet).toMatchObject({ input: 0, output: 0, calls: null, medianMs: null, p95Ms: null, cacheRead: 0, cacheWrite: 0, cost: null });
    expect(dated(sonnet.daily ?? [])).toEqual([{ date: dayKey(JUNE2), input: 0, output: 0 }]);

    const openai = ask("openai", { tab: "models" });
    expect(openai.activity.topModel).toBeNull();
    expect(one(openai, "codex")).toMatchObject({ input: 900, output: 100, calls: null, medianMs: null, p95Ms: null, cost: null });
    expect(dated(one(openai, "codex").daily ?? [])).toEqual([{ date: dayKey(JUNE2), input: 900, output: 100 }]);
    expect(one(openai, "gpt-5")).toMatchObject({ input: 51, output: 21, cacheRead: 4, cacheWrite: 0, cost: null });
    expect(dated(one(openai, "gpt-5").daily ?? [])).toEqual([
      { date: dayKey(JUNE2), input: 50, output: 20 },
      { date: dayKey(JUNE3), input: 1, output: 1 },
    ]);
    // The model chart's days add up to the model totals, and those add up to the day totals.
    const dayInput = source.days.reduce((sum, row) => sum + (row.input ?? 0), 0);
    const modelInput = source.models.reduce((sum, row) => sum + (row.input ?? 0), 0);
    expect(modelInput).toBe(dayInput);
  });
});

describe("readDbSessionSource tools", () => {
  it("counts calls, results, and failures from the event window", () => {
    const source = ask("anthropic", { tab: "tools" });
    expect(source.tools.map((row) => row.name).sort()).toEqual(["Bash", "Slow"]);

    const bash = source.tools.find((row) => row.name === "Bash");
    expect(bash).toEqual({ name: "Bash", calls: 5, success: 3, failed: 1, averageMs: 60 });
    // The only pair is 301s apart, past the 300s pairing window.
    expect(source.tools.find((row) => row.name === "Slow")).toEqual({ name: "Slow", calls: 1, success: 1, failed: 0, averageMs: null });

    const openai = ask("openai", { tab: "tools" });
    expect(openai.tools).toEqual([{ name: "Read", calls: 3, success: null, failed: null, averageMs: null }]);
  });
});

describe("readDbSessionSource records", () => {
  const keys = (sort: SessionQuery["sort"], order: SessionQuery["order"]) =>
    ask("anthropic", { tab: "sessions", sort, order, limit: 100 }).records.map(fixtureId);

  it("returns project, entrypoint, machine, status, and session-scoped tool counts", () => {
    const source = ask("anthropic", { tab: "sessions", sort: "time", order: "desc", limit: 100 });
    expect(source.recordCount).toBe(9);
    expect(source.records).toHaveLength(9);
    expect(record(source, "local:alpha")).toMatchObject({
      at: JUNE2, kind: "session", label: "alpha", detail: "cli", machine: "local",
      input: 110, output: 45, durationMs: 120_000, tools: 3, status: "completed",
    });
    expect(record(source, "laptop:beta")).toMatchObject({
      at: JUNE2 + 1_000, kind: "session", label: "beta", detail: "ide", machine: "laptop",
      input: 0, output: 0, durationMs: 10_000, tools: null, status: "completed",
    });
    expect(record(source, "local:gamma")).toMatchObject({ input: null, output: null, durationMs: 5_000, tools: 0, status: "completed", detail: "hook" });
    const open = record(source, "local:open");
    expect(open).toMatchObject({ at: JUNE3 + 1_000, kind: "session", label: "open", machine: "local", input: null, output: null, durationMs: null, tools: null, status: "active" });
    expect(open.detail ?? "").toBe("");
    expect(record(source, "local:bare")).toMatchObject({ input: null, output: null, tools: null });

    expect(source.records.map(fixtureId)).not.toEqual(expect.arrayContaining(["local:before", "local:cutoff", "local:g-copy", "local:far"]));
    expect(source.records.map(fixtureId)).toEqual(expect.arrayContaining(["local:edge", "laptop:g-copy"]));
  });

  it("sorts with nulls last and pages without changing the total", () => {
    expect(keys("tokens", "desc")).toEqual([
      "local:alpha", "laptop:g-copy", "local:edge", "laptop:beta",
      "local:tie-a", "local:tie-b", "local:open", "local:gamma", "local:bare",
    ]);
    expect(keys("tokens", "asc")).toEqual([
      "laptop:beta", "local:edge", "laptop:g-copy", "local:alpha",
      "local:tie-a", "local:tie-b", "local:open", "local:gamma", "local:bare",
    ]);
    expect(keys("duration", "desc")).toEqual([
      "local:alpha", "laptop:beta", "local:gamma", "local:tie-a", "local:tie-b",
      "local:bare", "laptop:g-copy", "local:edge", "local:open",
    ]);
    expect(keys("tools", "desc")).toEqual([
      "local:alpha", "local:edge", "laptop:g-copy", "local:gamma",
      "local:tie-a", "local:tie-b", "local:open", "local:bare", "laptop:beta",
    ]);
    expect(keys("time", "desc")).toEqual([
      "local:tie-a", "local:tie-b", "local:open", "local:gamma", "local:bare",
      "laptop:beta", "laptop:g-copy", "local:alpha", "local:edge",
    ]);
    expect(keys("time", "asc")).toEqual([
      "local:edge", "local:alpha", "laptop:g-copy", "laptop:beta", "local:bare",
      "local:gamma", "local:open", "local:tie-a", "local:tie-b",
    ]);

    const page = ask("anthropic", { tab: "sessions", sort: "tokens", order: "desc", limit: 2 });
    expect(page.recordCount).toBe(9);
    expect(page.records.map(fixtureId)).toEqual(["local:alpha", "laptop:g-copy"]);
    const ordered = [...page.records].sort((a, b) => compareSessionRecords(a, b, "tokens", "desc"));
    expect(page.records).toEqual(ordered);
    expect(ask("anthropic", { tab: "sessions", limit: 0 })).toMatchObject({ records: [], recordCount: 9 });
  });
});

describe("readDbSessionSource coverage", () => {
  it("matches dbProviderActivity and keeps a recorded zero distinct from an unknown", () => {
    const range = { from: FROM, to: TO };
    const source = ask("anthropic");
    const activity = dbProviderActivity(range, "anthropic");
    expect(source.provider).toBe("anthropic");
    expect({ ...source.activity, avgSessionMs: activity.avgSessionMs }).toEqual(activity);
    expect(source.activity).toMatchObject({
      sessions: 9, inputTokens: 116, outputTokens: 47, costUsd: 1.25, toolCalls: 7, toolSuccessPercent: 80, topModel: "claude-opus",
    });

    // Sessions started, and none of them has a token row.
    const missing = ask("anthropic", { from: JUNE3, to: TO });
    expect(missing.activity).toMatchObject({ sessions: 4, inputTokens: null, outputTokens: null, costUsd: null, toolCalls: 0, toolSuccessPercent: null, topModel: null });
    // Sessions started, and no events were captured at all.
    const silent = ask("anthropic", { from: JUNE3 + 1_000, to: TO });
    expect(silent.activity).toMatchObject({ sessions: 3, inputTokens: null, outputTokens: null, toolCalls: null, toolSuccessPercent: null });

    const empty = ask("anthropic", { from: at(2026, 1, 1), to: at(2026, 1, 2) });
    expect(empty.activity).toEqual({
      sessions: 0, inputTokens: 0, outputTokens: 0, costUsd: null, toolCalls: 0, toolSuccessPercent: null, avgSessionMs: null, topModel: null,
    });
    expect(empty.days).toEqual([]);

    // Started exactly at `to` is outside. Started exactly at `from` is inside.
    const boundary = ask("anthropic", { from: WIDE_TO, to: WIDE_TO + 1_000, tab: "sessions", limit: 10 });
    expect(boundary.records.map(fixtureId)).toEqual(["local:cutoff"]);
    expect(ask("anthropic", { to: WIDE_TO, tab: "sessions", limit: 100 }).records.map(fixtureId)).not.toContain("local:cutoff");
  });

  it("drops a local Grok hook copy and narrows every aggregate to the requested machine", () => {
    const laptop = ask("anthropic", { machine: "laptop", tab: "models" });
    expect(laptop.activity).toMatchObject({
      sessions: 2, inputTokens: 5, outputTokens: 1, costUsd: null, toolCalls: 1, toolSuccessPercent: 100, avgSessionMs: 5_500, topModel: "claude-opus",
    });
    expect(laptop.days).toEqual([{ date: dayKey(JUNE2), input: 5, output: 1, sessions: 2 }]);
    expect(laptop.models.map((row) => row.model).sort()).toEqual(["claude-opus", "claude-sonnet"]);
    expect(one(laptop, "claude-opus")).toMatchObject({ input: 5, output: 1 });
    expect(dated(one(laptop, "claude-opus").daily ?? [])).toEqual([{ date: dayKey(JUNE2), input: 5, output: 1 }]);

    const local = ask("anthropic", { machine: "local", tab: "sessions", limit: 100 });
    expect(local.activity).toMatchObject({ sessions: 7, inputTokens: 111, outputTokens: 46, costUsd: 1.25, toolCalls: 6, toolSuccessPercent: 75, topModel: "claude-opus" });
    expect(local.records.map(fixtureId)).not.toEqual(expect.arrayContaining(["laptop:beta", "laptop:g-copy", "local:g-copy"]));
    expect(local.recordCount).toBe(7);

    expect(ask("anthropic").models.map((row) => row.model)).not.toContain("grok-4");
  });
});

describe("readDbSessionSource tabs", () => {
  it("returns only the slices that tab renders", () => {
    const files = ask("anthropic", { tab: "files" });
    expect(files).toMatchObject({ days: [], models: [], records: [], recordCount: 0, tools: [] });
    expect(files.activity.sessions).toBe(9);

    const sessions = ask("anthropic", { tab: "sessions", limit: 2 });
    expect(sessions.days).toEqual([]);
    expect(sessions.models).toEqual([]);
    expect(sessions.tools).toEqual([]);
    expect(sessions.records.length).toBeGreaterThan(0);

    const tools = ask("anthropic", { tab: "tools" });
    expect(tools).toMatchObject({ days: [], models: [], records: [], recordCount: 0 });
    expect(tools.tools.length).toBeGreaterThan(0);

    const insights = ask("anthropic", { tab: "insights" });
    const models = ask("anthropic", { tab: "models" });
    expect(insights.records).toEqual([]);
    expect(insights.tools).toEqual([]);
    expect(insights.recordCount).toBe(0);
    expect(models.days).toEqual(insights.days);
    expect(models.models.map(({ daily, ...metrics }) => ({ ...metrics, hasHistory: !!daily?.length })))
      .toEqual(insights.models.map(metrics => ({ ...metrics, hasHistory: true })));
    expect(models.models.every((row) => (row.daily?.length ?? 0) > 0)).toBe(true);
  });

  it("answers an all-time range with a fixed number of queries", () => {
    const allTime = { from: 0, to: WIDE_TO, sort: "time" as const, order: "desc" as const, limit: 2 };
    getAnalyticsDb();
    expect(executions(() => readDbSessionSource("anthropic", { ...allTime, tab: "files" }))).toBeLessThanOrEqual(4);
    expect(executions(() => readDbSessionSource("anthropic", { ...allTime, tab: "sessions" }))).toBeLessThanOrEqual(6);
    expect(executions(() => readDbSessionSource("anthropic", { ...allTime, tab: "tools" }))).toBeLessThanOrEqual(7);
    expect(executions(() => {
      const source = readDbSessionSource("anthropic", { ...allTime, tab: "models" });
      expect(source.days.length).toBeGreaterThan(0);
      expect(source.recordCount).toBe(0);
    })).toBeLessThanOrEqual(6);

    const page = readDbSessionSource("anthropic", { ...allTime, tab: "sessions" });
    expect(page.recordCount).toBeGreaterThan(page.records.length);
    expect(page.records).toHaveLength(2);
  });
});
