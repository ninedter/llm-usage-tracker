import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGrokActivity, readGrokSessionSource } from "@/lib/analytics/grok-sessions";
import { emptySessionSource, type SessionQuery } from "@/lib/analytics/session-types";

const HOUR = 3_600_000;
const T = Date.parse("2026-11-20T10:00:00.000Z");
const RANGE = { from: T - HOUR, to: T + 24 * HOUR };
const SECRETS = ["SECRET-SESSION-ID", "secret-project", "/Users/secret/cwd", "SECRET SUMMARY", "SECRET PROMPT"];
const ROW_KEYS = ["avgSessionMs", "costUsd", "inputTokens", "outputTokens", "sessions", "toolCalls", "toolSuccessPercent", "topModel"];
const MODEL = "grok-4.3-heavy";

// Grok's own formats: microsecond Z for summaries, +00:00 for turns, ms Z for events.
const createdAt = (ms: number) => new Date(ms).toISOString().replace("Z", "000Z");
const endedAt = (ms: number) => new Date(ms).toISOString().replace("Z", "000+00:00");

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  roots.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function store(): string {
  const root = mkdtempSync(join(tmpdir(), "grok-sessions-"));
  roots.push(root);
  vi.stubEnv("GROK_SESSIONS_DIR", root);
  return root;
}

/** A Grok token block. Like Grok, inputTokens includes the cached reads. */
function tokens(input: number, output: number, cached = 0) {
  return { inputTokens: input, outputTokens: output, cachedReadTokens: cached, cacheCreationTokens: 0,
    reasoningTokens: Math.floor(output / 2), totalTokens: input + output, modelCalls: 1, costUsdTicks: 123_456 };
}

function turn(turnNumber: number, at: number, input: number, output: number, model = MODEL, cached = 0) {
  return { turnNumber, endedAt: endedAt(at), ...tokens(input, output, cached), turnCount: 1, primaryModelId: model,
    modelUsage: { [model]: tokens(input, output, cached) } };
}

/** usage.json with a session aggregate that equals the sum of its turns, as Grok writes it. */
function usage(turns: ReturnType<typeof turn>[]) {
  const sum = (key: "inputTokens" | "outputTokens" | "cachedReadTokens") => turns.reduce((a, t) => a + t[key], 0);
  const total = tokens(sum("inputTokens"), sum("outputTokens"), sum("cachedReadTokens"));
  return { sessionId: "SECRET-SESSION-ID", updatedAt: endedAt(T), turns,
    session: { ...total, turnCount: turns.length, primaryModelId: MODEL, modelUsage: { [MODEL]: total } } };
}

function summary(created: number | null, extra: Record<string, unknown> = {}) {
  return { info: { id: "SECRET-SESSION-ID", cwd: "/Users/secret/cwd" }, session_summary: "SECRET SUMMARY",
    ...(created === null ? {} : { created_at: createdAt(created) }), updated_at: createdAt(created ?? T), num_messages: 3, ...extra };
}

const ev = (type: string, at: number, fields: Record<string, unknown> = {}) => JSON.stringify({ type, ts: new Date(at).toISOString(), ...fields });

function session(root: string, name: string, files: Record<string, unknown>, project = "secret-project") {
  const dir = join(root, project, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, value] of Object.entries(files)) {
    writeFileSync(join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
  }
  return dir;
}

const toolLog = (at: number) => [
  ev("phase_changed", at, { phase: "thinking" }),
  ev("turn_started", at, { model_id: MODEL, session_id: "SECRET-SESSION-ID" }),
  ev("tool_started", at + 1, { tool_name: "read_file" }),
  ev("tool_completed", at + 2, { tool_name: "read_file", tool_call_id: "c1", outcome: "success", duration_ms: 5 }),
  ev("tool_started", at + 3, { tool_name: "run_command" }),
  ev("tool_completed", at + 4, { tool_name: "run_command", tool_call_id: "c2", outcome: "error", duration_ms: 5 }),
  ev("tool_completed", at + 4, { tool_name: "run_command", tool_call_id: "c2", outcome: "error", duration_ms: 5 }), // replay
  ev("tool_started", at + 5, { tool_name: "edit_file" }),
  ev("tool_completed", at + 6, { tool_name: "edit_file", tool_call_id: "c3", outcome: "success", duration_ms: 5 }),
  ev("turn_ended", at + 7, { outcome: "completed" }),
].join("\n") + "\n";

describe("readGrokActivity", () => {
  it("is all null when the session store does not exist", () => {
    vi.stubEnv("GROK_SESSIONS_DIR", join(tmpdir(), "grok-sessions-does-not-exist"));
    expect(readGrokActivity(RANGE)).toEqual(Object.fromEntries(ROW_KEYS.map((k) => [k, null])));
  });

  it("throws a sanitized error when the store is not a directory", () => {
    const root = store();
    const file = join(root, "not-a-dir");
    writeFileSync(file, "x");
    vi.stubEnv("GROK_SESSIONS_DIR", file);
    expect(() => readGrokActivity(RANGE)).toThrow("Grok session data is unreadable");
    try { readGrokActivity(RANGE); } catch (e) { expect(String(e)).not.toContain(root); }
  });

  it("reports observed sessions, turn tokens, tools and model without private data", () => {
    const root = store();
    session(root, "SECRET-SESSION-ID", {
      "summary.json": summary(T),
      "usage.json": usage([turn(2, T + HOUR, 1000, 100), turn(5, T + 2 * HOUR, 3000, 300)]),
      "events.jsonl": toolLog(T + HOUR),
      "chat_history.jsonl": JSON.stringify({ role: "user", content: "SECRET PROMPT" }),
    });
    const row = readGrokActivity(RANGE);
    expect(row).toEqual({
      sessions: 1, inputTokens: 4000, outputTokens: 400, costUsd: null, toolCalls: 3,
      toolSuccessPercent: 66.7, avgSessionMs: null, topModel: MODEL,
    });
    expect(Object.keys(row).sort()).toEqual(ROW_KEYS);
    for (const secret of SECRETS) expect(JSON.stringify(row)).not.toContain(secret);
  });

  it("uses the half-open range for session starts, turns and tool markers", () => {
    const root = store();
    session(root, "a", {
      "summary.json": summary(RANGE.from), // start exactly at from: counted
      "usage.json": usage([turn(1, RANGE.from, 10, 1), turn(2, RANGE.to, 500, 50)]), // turn at to: excluded
      "events.jsonl": [ev("tool_started", RANGE.from), ev("tool_started", RANGE.to)].join("\n"),
    });
    session(root, "b", { "summary.json": summary(RANGE.to) }); // starts at to: not counted
    expect(readGrokActivity(RANGE)).toMatchObject({ sessions: 1, inputTokens: 10, outputTokens: 1, toolCalls: 1 });
  });

  it("dates tokens by turn end, so an older session's in-range turns count without counting its start", () => {
    const root = store();
    session(root, "older", {
      "summary.json": summary(T - 48 * HOUR),
      "usage.json": usage([turn(1, T - 47 * HOUR, 900, 90), turn(2, T + HOUR, 20, 2)]),
    });
    expect(readGrokActivity(RANGE)).toMatchObject({ sessions: 0, inputTokens: 20, outputTokens: 2, topModel: MODEL });
  });

  it("reports fresh input, excluding cache reads, like the Claude and OpenAI rows", () => {
    const root = store();
    session(root, "a", {
      "summary.json": summary(T),
      // grok-a: 1000 input of which 990 cached → 10 fresh + 1 output = 11.
      // grok-b: 50 fresh + 0 output = 50, so it is the top model by comparable tokens.
      "usage.json": usage([turn(1, T, 1000, 1, "grok-a", 990), turn(2, T + 1, 50, 0, "grok-b")]),
    });
    expect(readGrokActivity(RANGE)).toMatchObject({ inputTokens: 60, outputTokens: 1, topModel: "grok-b" });
  });

  it("never adds the cumulative session aggregate on top of the turns", () => {
    const root = store();
    session(root, "a", { "summary.json": summary(T), "usage.json": usage([turn(1, T, 100, 10), turn(2, T + 1, 100, 10)]) });
    expect(readGrokActivity({ from: 0, to: T + 24 * HOUR })).toMatchObject({ inputTokens: 200, outputTokens: 20 });
  });

  it("preserves genuine zeros: a session without usage.json had no completed turn", () => {
    const root = store();
    session(root, "opened-only", { "summary.json": summary(T), "events.jsonl": ev("phase_changed", T, { phase: "idle" }) });
    expect(readGrokActivity(RANGE)).toEqual({
      sessions: 1, inputTokens: 0, outputTokens: 0, costUsd: null, toolCalls: 0,
      toolSuccessPercent: null, avgSessionMs: null, topModel: null,
    });
    // An empty store is a recorded zero, too.
    store();
    expect(readGrokActivity(RANGE)).toMatchObject({ sessions: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0, topModel: null });
  });

  it("returns null tokens for inconsistent or malformed usage of a relevant session", () => {
    const cases: Record<string, unknown> = {
      "turns exceed the aggregate": { ...usage([turn(1, T, 100, 10)]), session: { ...tokens(50, 5) } },
      "duplicate turn number": usage([turn(1, T, 100, 10), turn(1, T + 1, 100, 10)]),
      "negative tokens": usage([{ ...turn(1, T, 100, 10), inputTokens: -1 }]),
      "unparseable endedAt": usage([{ ...turn(1, T, 100, 10), endedAt: "yesterday" }]),
      "cache reads exceed input": usage([turn(1, T, 100, 10, MODEL, 101)]),
      "no cache field to derive fresh input": usage([{ ...turn(1, T, 100, 10), cachedReadTokens: undefined as unknown as number }]),
      "not an object": [1, 2, 3],
      "not JSON": "{oops",
    };
    for (const [label, doc] of Object.entries(cases)) {
      const root = store();
      session(root, "bad", { "summary.json": summary(T), "usage.json": doc, "events.jsonl": toolLog(T) });
      session(root, "good", { "summary.json": summary(T), "usage.json": usage([turn(1, T, 7, 1)]) });
      const row = readGrokActivity(RANGE);
      expect([row.inputTokens, row.outputTokens, row.topModel], label).toEqual([null, null, null]);
      expect([row.sessions, row.toolCalls], label).toEqual([2, 3]); // other metrics stay
    }
  });

  it("ignores unreadable data of a session that provably lies outside the range", () => {
    const root = store();
    const old = T - 30 * 24 * HOUR;
    const dir = session(root, "old", {
      "summary.json": { ...summary(null), updated_at: createdAt(old) }, // no created_at
      "usage.json": "{oops",
      "events.jsonl": "{oops\n" + ev("tool_started", old),
    });
    for (const file of ["summary.json", "usage.json", "events.jsonl"]) utimesSync(join(dir, file), new Date(old), new Date(old));
    expect(readGrokActivity(RANGE)).toMatchObject({ sessions: 0, inputTokens: 0, toolCalls: 0 });
    // The same files, recently written, make the affected metrics unknown.
    utimesSync(join(dir, "usage.json"), new Date(T), new Date(T));
    expect(readGrokActivity(RANGE)).toMatchObject({ sessions: null, inputTokens: null, outputTokens: null });
  });

  it("counts sessions only with a reliable start time", () => {
    const root = store();
    session(root, "a", { "summary.json": summary(T) });
    session(root, "no-start", { "summary.json": summary(null) });
    expect(readGrokActivity(RANGE).sessions).toBeNull();
    rmSync(join(root, "secret-project", "no-start"), { recursive: true });
    session(root, "garbled", { "summary.json": "{oops" });
    expect(readGrokActivity(RANGE).sessions).toBeNull();
  });

  it("does not follow symlinks or read non-regular files", () => {
    const root = store();
    const outside = mkdtempSync(join(tmpdir(), "grok-outside-"));
    roots.push(outside);
    writeFileSync(join(outside, "usage.json"), JSON.stringify(usage([turn(1, T, 999_999, 1)])));
    const dir = session(root, "a", { "summary.json": summary(T) });
    symlinkSync(join(outside, "usage.json"), join(dir, "usage.json"));
    expect(readGrokActivity(RANGE).inputTokens).toBeNull();
    // A symlinked session directory is not a session.
    mkdirSync(join(outside, "linked"));
    writeFileSync(join(outside, "linked", "summary.json"), JSON.stringify(summary(T)));
    symlinkSync(join(outside, "linked"), join(root, "secret-project", "linked"));
    rmSync(join(dir, "usage.json"));
    mkdirSync(join(dir, "usage.json")); // a directory where a file belongs
    const row = readGrokActivity(RANGE);
    expect([row.sessions, row.inputTokens]).toEqual([1, null]);
  });

  it("derives success only from verified tool outcomes", () => {
    const root = store();
    session(root, "a", {
      "summary.json": summary(T),
      "events.jsonl": [
        ev("tool_started", T), ev("tool_completed", T + 1, { tool_call_id: "x", outcome: "unknown_state" }),
        ev("tool_started", T + 2), // no result yet
      ].join("\n") + "\n" + '{"type":"tool_completed","ts":"2026-11-20T10:00:0', // half-written last line
    });
    expect(readGrokActivity(RANGE)).toMatchObject({ toolCalls: 2, toolSuccessPercent: null });
  });

  it("returns null tool counts when a relevant event log is corrupt mid-file", () => {
    const root = store();
    session(root, "a", { "summary.json": summary(T), "events.jsonl": '{"type":"tool_started",oops\n' + ev("tool_started", T) + "\n" });
    expect(readGrokActivity(RANGE)).toMatchObject({ toolCalls: null, toolSuccessPercent: null, sessions: 1 });
  });

  it("only names safe model labels and ranks by turn tokens", () => {
    const root = store();
    session(root, "a", {
      "summary.json": summary(T),
      "usage.json": usage([turn(1, T, 10, 1, "grok-4.3-fast"), turn(2, T + 1, 5000, 1, "/Users/secret/cwd"), turn(3, T + 2, 20, 2, "grok-4.3-heavy")]),
    });
    const row = readGrokActivity(RANGE);
    expect(row.topModel).toBe("grok-4.3-heavy");
    expect(row.inputTokens).toBe(5030); // the unnamed turn still counts toward totals
  });
});

describe("readGrokSessionSource", () => {
  // Local wall-clock instants, so day keys hold in any TZ.
  const at = (d: number, h: number) => new Date(2026, 10, d, h).getTime();
  const FROM = new Date(2026, 10, 18).getTime(); // Nov 18 local midnight
  const TO = new Date(2026, 10, 21).getTime(); // exclusive: Nov 18-20
  const query = (overrides: Partial<SessionQuery> = {}): SessionQuery => ({
    from: FROM, to: TO, tab: "sessions", sort: "time", order: "desc", limit: 50, ...overrides,
  });

  /** Three sessions: one inside the range, one older with in-range turns, one entirely before the range. */
  function fixture() {
    const root = store();
    session(root, "SECRET-SESSION-ID", {
      "summary.json": summary(at(19, 9), { session_kind: "headless" }),
      "usage.json": usage([turn(1, at(19, 10), 1000, 100, "grok-4.3-heavy", 400), turn(2, at(20, 11), 50, 5, "grok-4.3-fast")]),
      "events.jsonl": [
        ev("tool_started", at(19, 10), { tool_name: "read_file" }),
        ev("tool_completed", at(19, 10) + 1, { tool_name: "read_file", tool_call_id: "a", outcome: "success", duration_ms: 30 }),
        ev("tool_started", at(19, 11), { tool_name: "run_command" }),
        ev("tool_completed", at(19, 11) + 1, { tool_name: "run_command", tool_call_id: "b", outcome: "error", duration_ms: 90 }),
        ev("tool_started", at(19, 12), { tool_name: "read_file" }),
        ev("tool_completed", at(19, 12) + 1, { tool_name: "read_file", tool_call_id: "c", outcome: "success", duration_ms: 10 }),
        ev("tool_started", at(19, 13), { tool_name: "/Users/secret/cwd" }), // unsafe name
      ].join("\n") + "\n",
    });
    session(root, "older", {
      "summary.json": summary(at(10, 9)),
      "usage.json": usage([turn(1, at(10, 10), 7000, 700), turn(2, at(18, 8), 20, 2, "grok-4.3-heavy")]),
    });
    session(root, "before-range", {
      "summary.json": summary(at(1, 9)),
      "usage.json": usage([turn(1, at(1, 10), 999, 99)]),
    });
    return root;
  }

  it("returns an empty source for another machine or a missing store", () => {
    fixture();
    expect(readGrokSessionSource(query({ machine: "laptop" }))).toEqual(emptySessionSource("grok"));
    expect(readGrokSessionSource(query({ machine: "local" })).recordCount).toBe(2);
    vi.stubEnv("GROK_SESSIONS_DIR", join(tmpdir(), "grok-sessions-does-not-exist"));
    expect(readGrokSessionSource(query())).toEqual(emptySessionSource("grok"));
  });

  it("always fills the activity row from the same pass, and only the requested tab's parts", () => {
    fixture();
    const activity = readGrokActivity({ from: FROM, to: TO });
    expect(activity).toMatchObject({ sessions: 1, inputTokens: 600 + 50 + 20, outputTokens: 107, toolCalls: 4, toolSuccessPercent: 66.7 });
    const parts = (tab: SessionQuery["tab"]) => {
      const s = readGrokSessionSource(query({ tab }));
      expect(s.activity).toEqual(activity);
      return [s.records.length > 0, s.tools.length > 0, s.days.length > 0, s.models.length > 0];
    };
    expect(parts("sessions")).toEqual([true, false, false, false]);
    expect(parts("tools")).toEqual([false, true, false, false]);
    expect(parts("insights")).toEqual([false, false, true, true]);
    expect(parts("models")).toEqual([false, false, true, true]);
    expect(parts("files")).toEqual([false, false, false, false]);
  });

  it("lists anonymized per-session rows with per-range measures, including older sessions with in-range turns", () => {
    fixture();
    const source = readGrokSessionSource(query());
    expect(source.recordCount).toBe(2);
    const [newer, older] = source.records; // time, desc
    expect(newer).toEqual({
      key: expect.stringMatching(/^grok:session:[0-9a-f]{24}$/), at: at(19, 9), kind: "headless_session", label: "grok-4.3-heavy",
      input: 650, output: 105, durationMs: null, tools: 4, status: null, machine: "local",
      detail: "Headless · 2 completed turns in range",
    });
    expect(older).toMatchObject({
      // Started Nov 10, before the filter: placed at its first in-range turn (Nov 18 08:00).
      at: at(18, 8), kind: "session", input: 20, output: 2, tools: 0, label: "grok-4.3-heavy",
      detail: "Started before this range · 1 completed turn in range",
    });
    const text = JSON.stringify(source);
    for (const secret of [...SECRETS, "older", "before-range"]) expect(text).not.toContain(secret);
    // Keys are stable across reads.
    expect(readGrokSessionSource(query()).records.map((r) => r.key)).toEqual(source.records.map((r) => r.key));
  });

  it("interleaves older sessions by their first in-range activity, never a time outside the filter", () => {
    const root = fixture();
    // Started Nov 2; first active in range on Nov 20 at 12:00 (a tool call), then a turn at 14:00.
    session(root, "older-late", {
      "summary.json": summary(at(2, 9)),
      "usage.json": usage([turn(1, at(2, 10), 500, 50), turn(2, at(20, 14), 30, 3)]),
      "events.jsonl": [ev("tool_started", at(2, 11)), ev("tool_started", at(20, 12))].join("\n") + "\n",
    });
    const { records } = readGrokSessionSource(query());
    expect(records.map((r) => [r.at, r.detail])).toEqual([
      [at(20, 12), "Started before this range · 1 completed turn in range"],
      [at(19, 9), "Headless · 2 completed turns in range"], // starts in range: its start time
      [at(18, 8), "Started before this range · 1 completed turn in range"],
    ]);
    expect(records.every((r) => r.at >= FROM && r.at < TO)).toBe(true);
  });

  it("sorts with compareSessionRecords and reports recordCount before the limit", () => {
    fixture();
    const byTokens = readGrokSessionSource(query({ sort: "tokens", order: "asc", limit: 1 }));
    expect(byTokens.recordCount).toBe(2);
    expect(byTokens.records.map((r) => r.input! + r.output!)).toEqual([22]);
    const byTools = readGrokSessionSource(query({ sort: "tools", order: "desc" }));
    expect(byTools.records.map((r) => r.tools)).toEqual([4, 0]);
    expect(readGrokSessionSource(query({ limit: 0 }))).toMatchObject({ records: [], recordCount: 2 });
  });

  it("keeps unknown per-session measures null and places a session without a start at its first in-range activity", () => {
    const root = store();
    session(root, "no-start", {
      "summary.json": summary(null),
      "usage.json": "{oops",
      "events.jsonl": ev("tool_started", at(19, 15), { tool_name: "read_file" }) + "\n",
    });
    const source = readGrokSessionSource(query());
    expect(source.records).toEqual([expect.objectContaining({
      at: at(19, 15), input: null, output: null, tools: 1, label: "Grok session", detail: "Start time not recorded",
    })]);
    expect(source.activity).toMatchObject({ sessions: null, inputTokens: null, toolCalls: 1 });
  });

  it("buckets tokens by turn-end day and starts by start day, sparse and ascending", () => {
    const root = fixture();
    session(root, "started-only", { "summary.json": summary(at(20, 9)) });
    session(root, "quiet-day", { "summary.json": summary(at(22, 9)) }); // outside [FROM, TO)
    const { days } = readGrokSessionSource(query({ tab: "insights" }));
    expect(days).toEqual([
      { date: "2026-11-18", input: 20, output: 2, sessions: 0 }, // only the older session's turn
      { date: "2026-11-19", input: 600, output: 100, sessions: 1 },
      { date: "2026-11-20", input: 50, output: 5, sessions: 1 },
    ]);
    const sum = days.reduce((a, d) => a + d.input!, 0);
    expect(sum).toBe(readGrokActivity({ from: FROM, to: TO }).inputTokens);
    // A day with a session start but no completed turn has a recorded 0, not null.
    const quiet = readGrokSessionSource(query({ tab: "insights", from: new Date(2026, 10, 22).getTime(), to: new Date(2026, 10, 23).getTime() }));
    expect(quiet.days).toEqual([{ date: "2026-11-22", input: 0, output: 0, sessions: 1 }]);
  });

  it("nulls day tokens and model numbers when a relevant session's usage is unknown", () => {
    const root = fixture();
    session(root, "broken", { "summary.json": summary(at(19, 20)), "usage.json": "{oops" });
    const { days, models } = readGrokSessionSource(query({ tab: "models" }));
    expect(days.every((d) => d.input === null && d.output === null && d.sessions !== null)).toBe(true);
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((m) => m.input === null && m.output === null && m.calls === null && m.cacheRead === null)).toBe(true);
    expect(models.every((m) => m.daily === undefined)).toBe(true); // daily values can't be null, so they are omitted
  });

  it("reports per-model fresh input, output, calls and cache tokens without invented latency or cost", () => {
    fixture();
    const { models } = readGrokSessionSource(query({ tab: "models" }));
    expect(models).toEqual([
      {
        model: "grok-4.3-heavy", input: 600 + 20, output: 102, calls: 2, medianMs: null, p95Ms: null, cacheRead: 400, cacheWrite: 0, cost: null,
        // By local day of each turn's end, with the same fresh input (1000 - 400 cached on Nov 19).
        daily: [{ date: "2026-11-18", input: 20, output: 2 }, { date: "2026-11-19", input: 600, output: 100 }],
      },
      {
        model: "grok-4.3-fast", input: 50, output: 5, calls: 1, medianMs: null, p95Ms: null, cacheRead: 0, cacheWrite: 0, cost: null,
        daily: [{ date: "2026-11-20", input: 50, output: 5 }],
      },
    ]);
  });

  it("keeps per-model daily tokens consistent with the day totals, and starts only from created_at", () => {
    const root = fixture();
    // No created_at: its in-range turn and tool call add tokens but never a session start.
    session(root, "no-start", {
      "summary.json": summary(null),
      "usage.json": usage([turn(1, at(20, 15), 8, 1, "grok-4.3-fast")]),
      "events.jsonl": ev("tool_started", at(20, 15), { tool_name: "grep" }) + "\n",
    });
    const { days, models } = readGrokSessionSource(query({ tab: "models" }));
    for (const d of days) {
      const fromModels = models.flatMap((m) => m.daily ?? []).filter((x) => x.date === d.date);
      expect(fromModels.reduce((a, x) => a + x.input, 0), d.date).toBe(d.input);
      expect(fromModels.reduce((a, x) => a + x.output, 0), d.date).toBe(d.output);
    }
    // A start of unknown date makes every day's start count unknown, not 0 or 1.
    expect(days.map((d) => d.sessions)).toEqual([null, null, null]);
    rmSync(join(root, "secret-project", "no-start"), { recursive: true });
    expect(readGrokSessionSource(query({ tab: "models" })).days.map((d) => d.sessions)).toEqual([0, 1, 0]);
  });

  it("reports tools by safe name with recorded outcomes and average durations", () => {
    fixture();
    const { tools, activity } = readGrokSessionSource(query({ tab: "tools" }));
    expect(tools).toEqual([
      { name: "read_file", calls: 2, success: 2, failed: 0, averageMs: 20 },
      { name: "other", calls: 1, success: null, failed: null, averageMs: null },
      { name: "run_command", calls: 1, success: 0, failed: 1, averageMs: 90 },
    ]);
    expect(tools.reduce((a, t) => a + t.calls, 0)).toBe(activity.toolCalls);
  });

  it("returns no tool list when a relevant event log is unreadable, rather than undercounting", () => {
    const root = fixture();
    session(root, "corrupt-log", { "summary.json": summary(at(19, 20)), "events.jsonl": '{"type":"tool_started",oops\n' + ev("tool_started", at(19, 21)) + "\n" });
    const source = readGrokSessionSource(query({ tab: "tools" }));
    expect(source.tools).toEqual([]);
    expect(source.activity.toolCalls).toBeNull();
  });
});
