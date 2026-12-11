import { appendFileSync, mkdirSync, mkdtempSync, opendirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeGrokSessionSourceFixture } from "@/lib/__tests__/fixtures/grok-session-source-fixture";
import type { ToolStepRow } from "@/types";
import { grokCtx, mapGrokTurns, type StepPatch } from "../grok-calls";

it("maps turns by end time, not by offset", () => {
  const ends = { "0": 10000, "1": 30000, "2": 50000, "3": 70000, "4": 90000 };
  const usageTurns = [
    { number: 1, endedAt: 10100 }, { number: 2, endedAt: 32000 },
    { number: 3, endedAt: 51000 }, { number: 6, endedAt: 70500 },
  ];
  expect([...mapGrokTurns(usageTurns, ends)]).toEqual([[1, 0], [2, 1], [3, 2], [6, 3]]);
  expect(mapGrokTurns([{ number: 1, endedAt: 1000 }, { number: 2, endedAt: 2000 }], { "0": 1500 }).size).toBe(0);
  expect(mapGrokTurns([{ number: 1, endedAt: 1000 }], { "0": 900, "1": 1100 }).size).toBe(0);
  expect([...mapGrokTurns([{ number: 1, endedAt: 15000 }], { "0": 10000, "1": 20001 })]).toEqual([[1, 0]]);
});

const NOW = 100;
const ctx = grokCtx("g1");
const turnId = "grok:g1:turn:3";
let db: Database.Database;
let dataDir: string;
let ingest: typeof import("../grok-ingest");

function step(id: string) {
  return db.prepare("SELECT * FROM tool_steps WHERE machine_id = 'local' AND provider = 'xai' AND step_id = ?")
    .get(id) as ToolStepRow & { sync_seq: number };
}

const poll = Date.UTC(2026, 11, 10, 12);
const day = 86_400_000;
const model = "grok-4.7-build";
const counts = { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 400, cacheCreationTokens: 0, reasoningTokens: 60 };

function line(row: unknown) {
  return JSON.stringify(row) + "\n";
}

function event(at: number, type: string, fields: object = {}) {
  return line({ type, ts: new Date(at).toISOString(), ...fields });
}

function completed(at: number, id: string) {
  return event(at, "tool_completed", { tool_name: "read_file", tool_call_id: id, duration_ms: 12, outcome: "success" });
}

function update(at: number, sessionUpdate: string, fields: object) {
  return line({ timestamp: at / 1000, params: { update: { sessionUpdate, ...fields } } });
}

function fixture(at = poll, session = "g1") {
  const root = join(dataDir, "sessions");
  vi.stubEnv("GROK_SESSIONS_DIR", root);
  const dir = { root, project: "proj%2Fdemo", session };
  const folder = join(root, dir.project, session);
  mkdirSync(folder, { recursive: true });
  const events = join(folder, "events.jsonl");
  const updates = join(folder, "updates.jsonl");
  const usage = join(folder, "usage.json");
  const first = update(at, "agent_message_chunk", { content: { type: "text", text: "Done. All set sk-ant-" + "X".repeat(24) } });
  const last = update(at, "agent_message_chunk", { content: { type: "text", text: "Y".repeat(24) } })
    + update(at, "turn_completed", { usage: { ...counts, apiDurationMs: 8200 } });
  const tool = update(at, "tool_call", { toolCallId: "t1", rawInput: { path: "/a" } })
    + update(at, "tool_call_update", { toolCallId: "t1", status: "completed", rawOutput: "OK" });
  const files = {
    "summary.json": line({ created_at: new Date(at - 12000).toISOString(), info: { cwd: "/work/demo" }, session_kind: "headless" }),
    "announcement_state.json": line({ announced_skill_names: ["a", "b"] }),
    "usage.json": line({ turns: [{ turnNumber: 1, endedAt: new Date(at).toISOString(), ...counts, modelCalls: 3,
      modelUsage: { [model]: counts } }] }),
    "events.jsonl": event(at - 10000, "turn_started", { turn_number: 0, model_id: model })
      + completed(at - 100, "t1") + completed(at - 50, "t2") + event(at, "turn_ended", { outcome: "completed" }),
    "updates.jsonl": tool + first + last,
  };
  for (const [name, contents] of Object.entries(files)) {
    const path = join(folder, name);
    writeFileSync(path, contents);
    utimesSync(path, new Date(at), new Date(at));
  }
  return { dir, events, updates, usage, first, last, tool };
}

describe("Grok ingestion", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    dataDir = mkdtempSync(join(tmpdir(), "grok-ingest-"));
    vi.stubEnv("LLM_DATA_DIR", dataDir);
    vi.resetModules();
    db = (await import("@/lib/db")).getDb();
    ingest = await import("../grok-ingest");
  });

  afterEach(() => {
    if (db?.open) db.close();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it.each([20, 40])("ingests a session once, resumes, and backfills previews for old activity (%i days)", async days => {
    const { dir, events, tool } = fixture(poll - days * day);
    vi.setSystemTime(poll);
    const { listSessionCalls } = await import("../store");
    const { getSession, getAgent } = await import("@/lib/db");
    expect(ingest.ingestGrokSession(dir, { now: poll })).toEqual({ calls: 1, steps: 2, turns: 1, done: true });
    const changes = db.prepare("SELECT total_changes()").pluck();
    const beforeReplay = changes.get();
    expect(ingest.ingestGrokSession(dir, { now: poll })).toEqual({ calls: 0, steps: 0, turns: 0, done: true });
    expect(changes.get()).toBe(beforeReplay);
    const [call] = listSessionCalls(ctx.sessionId);
    expect(call).toMatchObject({ turn_id: "grok:g1:turn:0", latency_ms: 8200,
      preview: days === 20 ? "Done. All set [REDACTED]" : null, input_tokens: 600, origin: "backfill", updated_at: poll });
    expect(JSON.parse(call.source_ref!)).toEqual({ path: "proj%2Fdemo/g1/updates.jsonl",
      offset: Buffer.byteLength(tool), line: 3 });
    expect(step("t1")).toMatchObject({ call_id: "grok:g1:turn:0", input_preview: days === 20 ? '{"path":"/a"}' : null,
      result_preview: days === 20 ? "OK" : null, outcome: "ok", origin: "backfill" });
    const session = getSession(ctx.sessionId, "local")!;
    expect(session).toMatchObject({ provider: "xai", project: "demo", cwd: "/work/demo", entrypoint: "headless",
      started_at: poll - days * day - 12000, ended_at: poll - days * day });
    expect(JSON.parse(session.metadata!).announced_skill_names).toEqual(["a", "b"]);
    expect(getAgent(ctx.agentId, "local")).toMatchObject({ model, status: "completed" });
    vi.setSystemTime(poll + 1);
    appendFileSync(events, completed(poll + 1, "t3"));
    expect(ingest.ingestGrokSession(dir, { now: poll + 1 }).steps).toBe(1);
    expect(step("t3")).toMatchObject({ origin: "live", updated_at: poll + 1 });
    expect(db.prepare("SELECT COUNT(*) FROM token_usage WHERE provider='xai'").pluck().get()).toBe(0);
  });

  it.each([false, true])("matches the snapshot reader for the same fixture files (mixed = %s)", async mixed => {
    vi.setSystemTime(poll);
    const root = join(dataDir, "sessions");
    vi.stubEnv("GROK_SESSIONS_DIR", root);
    writeGrokSessionSourceFixture(root, (day, hour) => Date.UTC(2026, 10, day, hour));
    if (mixed) {
      const path = join(root, "secret-project", "SECRET-SESSION-ID", "usage.json");
      const usage = JSON.parse(readFileSync(path, "utf8"));
      const turn = usage.turns[0];
      const half = { inputTokens: 500, outputTokens: 50, cachedReadTokens: 200, cacheCreationTokens: 2,
        reasoningTokens: 25, totalTokens: 550, modelCalls: 1 };
      Object.assign(turn, { modelCalls: 2, cacheCreationTokens: 4,
        modelUsage: { "grok-4.3-heavy": half, "grok-4.3-fast": half } });
      writeFileSync(path, JSON.stringify(usage));
    }
    const { loadGrokSessions, scanGrokInputs } = await import("@/lib/analytics/grok-sessions");
    const scan = scanGrokInputs(loadGrokSessions()!, { from: 0, to: 8.64e15 });
    const run = () => ingest.pollGrokSessions({ now: poll });
    let result = run();
    for (let attempt = 0; result.pending && attempt < 10; attempt++) result = run();
    expect(result.pending).toBe(0);
    expect(run()).toEqual({ sessions: 0, pending: 0, calls: 0, steps: 0, turns: 0 });
    const fromCalls = " FROM model_calls WHERE provider = 'xai'";
    expect(db.prepare("SELECT count(*)" + fromCalls).pluck().get()).toBe(5);
    expect(db.prepare("SELECT count(*) FROM sessions WHERE provider = 'xai'").pluck().get()).toBe(3);
    expect(db.prepare("SELECT sum(request_count)" + fromCalls).pluck().get())
      .toBe(scan.models.reduce((total, m) => total + (m.calls ?? 0), 0));
    expect(db.prepare("SELECT sum(input_tokens) AS i, sum(output_tokens) AS o" + fromCalls).get())
      .toEqual({ i: scan.activity.inputTokens, o: scan.activity.outputTokens });
    const modelTotals = db.prepare(`
      WITH contributions(model, i, o, r, w) AS (
        SELECT model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
        FROM model_calls WHERE provider = 'xai' AND model_usage IS NULL
        UNION ALL
        SELECT part.key, part.value ->> '$.input', part.value ->> '$.output',
               part.value ->> '$.cache_read', part.value ->> '$.cache_write'
        FROM model_calls, json_each(model_usage) AS part WHERE provider = 'xai'
      )
      SELECT sum(i) AS i, sum(o) AS o, sum(r) AS r, sum(w) AS w FROM contributions WHERE model = ?
    `);
    for (const m of scan.models) {
      expect(modelTotals.get(m.model)).toEqual({ i: m.input, o: m.output, r: m.cacheRead, w: m.cacheWrite });
    }
    const count = db.prepare("SELECT count(*) FROM tool_steps WHERE provider = 'xai' AND tool_name = ? AND outcome = ?").pluck();
    for (const t of scan.tools.filter(t => t.success !== null)) {
      expect([count.get(t.name, "ok"), count.get(t.name, "error")]).toEqual([t.success, t.failed]);
    }
  });

  it("serves dirty live sessions first within the budget", () => {
    vi.setSystemTime(poll);
    const root = join(dataDir, "sessions");
    vi.stubEnv("GROK_SESSIONS_DIR", root);
    for (let i = 0; i < 400; i++) {
      const dir = join(root, "project", String(i));
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "events.jsonl");
      writeFileSync(path, "");
      utimesSync(path, new Date(poll - day), new Date(poll - day));
    }
    const recent = join(root, "project", "317", "events.jsonl");
    appendFileSync(recent, completed(poll, "recent"));
    utimesSync(recent, new Date(poll), new Date(poll));
    const result = ingest.pollGrokSessions({ now: poll, budgetMs: 0.01 });
    expect(result.pending).toBeGreaterThan(0);
    expect(result.pending + result.sessions).toBe(400);
    expect(result.steps).toBe(1);
    expect(step("recent").session_id).toBe("grok:317");
  });

  it("ingests a symlinked sessions root and still skips symlinked children", () => {
    vi.setSystemTime(poll);
    const built = fixture();
    const link = join(dataDir, "sessions-link");
    symlinkSync(built.dir.root, link);
    vi.stubEnv("GROK_SESSIONS_DIR", link);
    const outside = join(dataDir, "outside");
    mkdirSync(join(outside, "foreign"), { recursive: true });
    writeFileSync(join(outside, "foreign", "events.jsonl"), completed(poll, "foreign"));
    symlinkSync(outside, join(built.dir.root, "linked-project"));
    expect(ingest.pollGrokSessions({ now: poll, budgetMs: Infinity }))
      .toMatchObject({ sessions: 1, calls: 1, pending: 0 });
    expect(step("t1").session_id).toBe("grok:g1");
    expect(step("foreign")).toBeUndefined();
  });

  it("visits sessions beyond 5,000 directories and skips linked directories", () => {
    vi.setSystemTime(poll);
    const root = join(dataDir, "sessions");
    const project = join(root, "project");
    vi.stubEnv("GROK_SESSIONS_DIR", root);
    mkdirSync(project, { recursive: true });
    for (let i = 0; i <= 5000; i++) mkdirSync(join(project, String(i)));
    const dir = opendirSync(project);
    let last = "";
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) last = entry.name;
    } finally { dir.closeSync(); }
    writeFileSync(join(project, last, "events.jsonl"), completed(poll, "last"));
    const outside = join(dataDir, "outside");
    mkdirSync(join(outside, "foreign"), { recursive: true });
    writeFileSync(join(outside, "foreign", "events.jsonl"), completed(poll, "foreign"));
    symlinkSync(outside, join(root, "linked-project"));
    symlinkSync(join(outside, "foreign"), join(project, "linked-session"));
    expect(ingest.pollGrokSessions({ now: poll })).toMatchObject({ pending: 0, steps: 1 });
    expect(step("last").session_id).toBe("grok:" + last);
    expect(step("foreign")).toBeUndefined();
  });

  it("skips a linked event file while ingesting a regular usage file in the same session", () => {
    vi.setSystemTime(poll);
    const { dir, usage } = fixture();
    const sibling = join(dir.root, dir.project, "sibling");
    mkdirSync(sibling);
    writeFileSync(join(sibling, "usage.json"), readFileSync(usage));
    const outside = join(dataDir, "outside.jsonl");
    writeFileSync(outside, completed(poll, "foreign"));
    symlinkSync(outside, join(sibling, "events.jsonl"));
    expect(ingest.pollGrokSessions({ now: poll, budgetMs: Infinity }))
      .toMatchObject({ sessions: 2, pending: 0, calls: 2 });
    expect(step("foreign")).toBeUndefined();
  });

  it("keeps unfinished sessions dirty and records a live append during oversized-line catch-up", () => {
    vi.setSystemTime(poll);
    const { events } = fixture();
    writeFileSync(events, "x".repeat(700) + "\n" + completed(poll, "historical"));
    const run = () => ingest.pollGrokSessions({ now: poll, maxBytes: 240 });
    let result = run();
    expect(result.pending).toBe(1);
    appendFileSync(events, completed(poll, "live"));
    for (let n = 0; n < 20 && result.pending; n++) result = run();
    expect(result.pending).toBe(0);
    expect(step("historical").origin).toBe("backfill");
    expect(step("live").origin).toBe("live");
  });

  it("logs a failed session and continues processing its siblings", () => {
    vi.setSystemTime(poll);
    fixture(poll - day, "healthy");
    const broken = fixture(poll, "broken");
    writeFileSync(broken.usage, "{");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(ingest.pollGrokSessions({ now: poll, budgetMs: Infinity })).toMatchObject({ sessions: 1, calls: 1 });
      expect(warn.mock.calls.flat().join(" ")).toContain("[grok-telemetry]");
      expect(step("t1").session_id).toBe("grok:healthy");
    } finally { warn.mockRestore(); }
  });

  it("resumes a text-free cursor mid-reply and masks a credential across chunks exactly as in one pass", async () => {
    vi.setSystemTime(poll);
    const { listSessionCalls, getFileIngest } = await import("../store");
    const single = fixture(poll, "one");
    ingest.ingestGrokSession(single.dir, { now: poll });
    const baseline = listSessionCalls("grok:one")[0];
    expect(baseline.preview).toBe("Done. All set [REDACTED]");
    const { dir, updates, first, last } = fixture();
    writeFileSync(updates, first);
    ingest.ingestGrokSession(dir, { now: poll });
    const cursor = () => getFileIngest("xai", "proj%2Fdemo/g1/updates.jsonl")!.state!;
    expect(JSON.parse(cursor()).reply).toEqual({ offset: 0, line: 1, bytes: Buffer.byteLength("Done. All set sk-ant-") + 24 });
    expect(cursor()).not.toMatch(/Done|All set|sk-ant|XXXXX/);
    appendFileSync(updates, last);
    ingest.ingestGrokSession(dir, { now: poll });
    expect(listSessionCalls(ctx.sessionId)[0].preview).toEqual(baseline.preview);
    expect(cursor()).not.toMatch(/Done|All set|sk-ant|XXXXX|YYYYY|REDACTED/);
    expect(listSessionCalls(ctx.sessionId)[0].source_ref).toBe(JSON.stringify({ path: "proj%2Fdemo/g1/updates.jsonl", offset: 0, line: 1 }));
  });

  it("drains bounded chunks, ignores a partial final line, and resumes after shrink", async () => {
    vi.setSystemTime(poll);
    const { dir, events } = fixture();
    const { listSessionCalls, listSessionSteps } = await import("../store");
    const rows = () => ({
      calls: listSessionCalls(ctx.sessionId),
      steps: listSessionSteps(ctx.sessionId).filter(s => s.step_id !== "live"),
      turns: db.prepare("SELECT turn_id, outcome, started_at, ended_at, origin, updated_at FROM turns").all(),
    });
    writeFileSync(events, event(poll - 15000, "phase_changed").repeat(10) + readFileSync(events, "utf8"));
    db.exec("SAVEPOINT single_pass");
    ingest.ingestGrokSession(dir, { now: poll });
    const single = rows();
    db.exec("ROLLBACK TO single_pass");
    db.exec("RELEASE single_pass");
    const next = () => ingest.ingestGrokSession(dir, { now: poll, maxBytes: 240 });
    expect(next().done).toBe(false);
    // Arrives between bounded polls, after the first-seen event high-water mark.
    appendFileSync(events, completed(poll, "live"));
    let done = false;
    for (let n = 0; n < 20 && !done; n++) done = next().done;
    expect(done).toBe(true);
    expect(rows()).toEqual(single);
    expect(step("t1")).toMatchObject({ origin: "backfill", call_id: "grok:g1:turn:0" });
    expect(step("live").origin).toBe("live");
    expect(listSessionCalls(ctx.sessionId)).toMatchObject([{ call_id: "grok:g1:turn:0", preview: "Done. All set [REDACTED]" }]);
    const partial = completed(poll, "partial");
    appendFileSync(events, partial.trimEnd());
    expect(next()).toMatchObject({ steps: 0, done: false });
    expect(step("partial")).toBeUndefined();
    appendFileSync(events, "\n");
    expect(next()).toMatchObject({ steps: 1, done: true });
    writeFileSync(events, partial);
    expect(next()).toEqual({ steps: 0, turns: 0, calls: 0, done: true });
  });

  it("joins a late tool completion across polls and tracks working, idle and completed states", async () => {
    vi.setSystemTime(poll);
    const { dir, events, updates } = fixture();
    const { getAgent } = await import("@/lib/db");
    const status = () => getAgent(ctx.agentId, "local")?.status;
    const run = (now = poll) => {
      // The fixture's filesystem clock follows its event clock, including after append.
      for (const path of [events, updates]) utimesSync(path, new Date(poll), new Date(poll));
      vi.setSystemTime(now);
      return ingest.ingestGrokSession(dir, { now });
    };
    run();
    expect(status()).toBe("idle");
    appendFileSync(events, event(poll, "turn_started", { turn_number: 1 }));
    run();
    expect(status()).toBe("working");
    appendFileSync(events, event(poll, "turn_ended", { turn_number: 1, outcome: "completed" }));
    appendFileSync(updates, update(poll, "tool_call", { toolCallId: "late", rawInput: "original" }));
    run();
    appendFileSync(events, completed(poll, "intervening"));
    run();
    expect(status()).toBe("working");
    appendFileSync(events, completed(poll, "late"));
    run();
    expect(step("late")).toMatchObject({ input_preview: "original", outcome: "ok", duration_ms: 12 });
    expect(status()).toBe("idle");
    run(poll + 300001);
    expect(status()).toBe("completed");
  });

  it("resumes past an oversized record and keeps byte and line references in sync", async () => {
    vi.setSystemTime(poll);
    const { dir, updates, first, last } = fixture();
    const oversize = line({ ignored: "界".repeat(600) });
    writeFileSync(updates, oversize + first + last);
    const { getFileIngest, listSessionCalls } = await import("../store");
    const next = () => ingest.ingestGrokSession(dir, { now: poll, maxBytes: 240 });
    expect(next().done).toBe(false);
    const cursor = () => JSON.parse(getFileIngest("xai", "proj%2Fdemo/g1/updates.jsonl")!.state!);
    let sawSkip = false;
    let done = false;
    for (let n = 0; n < 20 && !done; n++) {
      done = next().done;
      sawSkip ||= cursor().skipPartial;
    }
    expect(sawSkip).toBe(true);
    expect(done).toBe(true);
    const [call] = listSessionCalls(ctx.sessionId);
    expect(call.preview).toBe("Done. All set [REDACTED]");
    expect(JSON.parse(call.source_ref!)).toEqual({ path: "proj%2Fdemo/g1/updates.jsonl", offset: Buffer.byteLength(oversize), line: 2 });
  });

  it("uses the first event and decoded project when the summary is missing, and preserves the usage first-seen clock", async () => {
    vi.setSystemTime(poll);
    const { dir, events, usage } = fixture();
    const { getSession } = await import("@/lib/db");
    const { listSessionCalls } = await import("../store");
    rmSync(join(dir.root, dir.project, dir.session, "summary.json"));
    writeFileSync(events, event(poll - 24000, "phase_changed") + readFileSync(events, "utf8"));
    ingest.ingestGrokSession(dir, { now: poll });
    expect(getSession(ctx.sessionId, "local")).toMatchObject({ started_at: poll - 24000, cwd: "proj/demo", project: "demo", entrypoint: "cli" });
    const input = JSON.parse(readFileSync(usage, "utf8"));
    const end = poll + 20000;
    input.turns.push({ ...input.turns[0], turnNumber: 2, endedAt: new Date(end).toISOString() });
    writeFileSync(usage, JSON.stringify(input));
    vi.setSystemTime(end);
    ingest.ingestGrokSession(dir, { now: end });
    expect(listSessionCalls(ctx.sessionId)).toMatchObject([
      { call_id: "grok:g1:turn:0", origin: "backfill", updated_at: poll },
      { call_id: "grok:g1:turn:u2", turn_id: null, origin: "live", updated_at: end },
    ]);
    appendFileSync(events, event(end - 1, "turn_started", { turn_number: 9 })
      + event(end, "turn_ended", { outcome: "completed" }));
    ingest.ingestGrokSession(dir, { now: end });
    expect(listSessionCalls(ctx.sessionId).map(r => r.call_id)).toEqual(["grok:g1:turn:0", "grok:g1:turn:9"]);
  });

  it("rolls back rows and cursors together and retries the same bytes", async () => {
    vi.setSystemTime(poll);
    const { dir } = fixture();
    db.exec("CREATE TEMP TRIGGER fail_call BEFORE INSERT ON model_calls BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    expect(() => ingest.ingestGrokSession(dir, { now: poll })).toThrow("injected failure");
    for (const table of ["file_ingest", "tool_steps", "turns", "sessions"]) {
      expect(db.prepare("SELECT count(*) FROM " + table).pluck().get()).toBe(0);
    }
    db.exec("DROP TRIGGER fail_call");
    expect(ingest.ingestGrokSession(dir, { now: poll })).toEqual({ calls: 1, steps: 2, turns: 1, done: true });
  });

  it("joins all completions from the current poll before trimming the persisted API history", async () => {
    vi.setSystemTime(poll);
    const { dir, updates, first, last } = fixture();
    const older = update(poll - day, "turn_completed", { usage: { ...counts, apiDurationMs: 1 } });
    writeFileSync(updates, first + last + older.repeat(500));
    ingest.ingestGrokSession(dir, { now: poll });
    const { listSessionCalls } = await import("../store");
    expect(listSessionCalls(ctx.sessionId)[0]).toMatchObject({ latency_ms: 8200, preview: "Done. All set [REDACTED]" });
  });

  it("stores a masked preview and updates reference when the fresh span exceeds one MiB", async () => {
    vi.setSystemTime(poll);
    const { dir, updates, first, last } = fixture();
    const api = update(poll - day, "turn_completed", { usage: { ...counts, apiDurationMs: 1 } });
    const prefix = api.repeat(501);
    writeFileSync(updates, prefix + first + line({ ignored: "x".repeat(1024 * 1024) }) + last);
    ingest.ingestGrokSession(dir, { now: poll });
    const { getFileIngest, listSessionCalls } = await import("../store");
    const state = getFileIngest("xai", "proj%2Fdemo/g1/updates.jsonl")!.state!;
    expect(JSON.parse(state).api).toHaveLength(500);
    expect(state).not.toContain("Done.");
    expect(state).not.toMatch(/All set|sk-ant|REDACTED|XXXXX|YYYYY/);
    const [call] = listSessionCalls(ctx.sessionId);
    expect(call).toMatchObject({ latency_ms: 8200, preview: "Done. All set [REDACTED]" });
    expect(JSON.parse(call.source_ref!)).toEqual({ path: "proj%2Fdemo/g1/updates.jsonl",
      offset: Buffer.byteLength(prefix), line: 502 });
  });

  it("nulls a replayed preview after 40 days, keeps the updates reference, and stores no reply text", async () => {
    vi.setSystemTime(poll);
    const { dir, usage } = fixture(poll);
    ingest.ingestGrokSession(dir, { now: poll });
    const { getFileIngest, listSessionCalls } = await import("../store");
    const call = () => listSessionCalls(ctx.sessionId)[0];
    const ref = JSON.parse(call().source_ref!);
    expect(call().preview).toBe("Done. All set [REDACTED]");
    expect(ref.path).toBe("proj%2Fdemo/g1/updates.jsonl");

    const later = poll + 40 * day;
    vi.setSystemTime(later);
    writeFileSync(usage, readFileSync(usage));
    utimesSync(usage, new Date(later), new Date(later));
    ingest.ingestGrokSession(dir, { now: later });

    expect(call().preview).toBeNull();
    expect(JSON.parse(call().source_ref!)).toEqual(ref);
    const cursor = getFileIngest("xai", "proj%2Fdemo/g1/updates.jsonl")!.state!;
    expect(cursor).not.toMatch(/Done|All set|sk-ant|XXXXX|YYYYY|REDACTED/);
  });

  it("does not downgrade an updates reference when usage.json is rewritten while the match is cached", async () => {
    vi.setSystemTime(poll);
    const { dir, updates, usage, first, last } = fixture();
    writeFileSync(updates, first + line({ ignored: "x".repeat(1024 * 1024) }) + last);
    ingest.ingestGrokSession(dir, { now: poll });
    const { listSessionCalls } = await import("../store");
    const before = listSessionCalls(ctx.sessionId)[0];
    expect(before.preview).toBe("Done. All set [REDACTED]");
    const ref = JSON.parse(before.source_ref!);
    expect(ref.path).toBe("proj%2Fdemo/g1/updates.jsonl");

    writeFileSync(usage, readFileSync(usage, "utf8").replace('"modelCalls":3', '"modelCalls":4'));
    utimesSync(usage, new Date(poll + 1000), new Date(poll + 1000));
    vi.setSystemTime(poll + 1000);
    ingest.ingestGrokSession(dir, { now: poll + 1000 });
    const after = listSessionCalls(ctx.sessionId)[0];
    expect(after.request_count).toBe(4);
    expect(after.preview).toBe(before.preview);
    expect(JSON.parse(after.source_ref!)).toEqual(ref);
  });

  it.each(["missing", "shorter", "changed"])("omits a preview when its stored source range is %s", async kind => {
    vi.setSystemTime(poll);
    const { dir, usage, updates, first } = fixture();
    const original = readFileSync(usage);
    rmSync(usage);
    ingest.ingestGrokSession(dir, { now: poll });
    if (kind === "missing") rmSync(updates);
    else if (kind === "shorter") writeFileSync(updates, first);
    else writeFileSync(updates, readFileSync(updates, "utf8").replace("Done.", "Oops."));
    writeFileSync(usage, original);
    ingest.ingestGrokSession(dir, { now: poll });
    const { listSessionCalls } = await import("../store");
    expect(listSessionCalls(ctx.sessionId)[0]).toMatchObject({ input_tokens: 600, preview: null });
  });

  it.each([false, true])("merges the halves of a step in either order (events first = %s)", eventsFirst => {
    const start: StepPatch = { step_id: "t1", input_preview: "{}", started_at: 5, outcome: "running",
      ended_at: null, result_preview: null };
    const event: StepPatch = { step_id: "t1", ended_at: 9, duration_ms: 4, outcome: "error", turn_id: turnId };
    for (const patch of eventsFirst ? [event, start] : [start, event]) {
      expect(ingest.mergeGrokStep(patch, ctx, NOW, "live")).toBe(true);
    }
    expect(step("t1")).toMatchObject({ input_preview: "{}", started_at: 5, ended_at: 9,
      outcome: "error", duration_ms: 4, turn_id: turnId, tool_name: "other", updated_at: NOW });
    const stored = step("t1");
    expect(ingest.mergeGrokStep({ step_id: "t1", outcome: "ok" }, ctx, NOW + 1, "live")).toBe(false);
    expect(ingest.mergeGrokStep(event, ctx, NOW + 1, "live")).toBe(false);
    expect(step("t1")).toEqual(stored);

    expect(ingest.linkGrokSteps(ctx, new Map([[6, 3]]), NOW + 2)).toBe(1);
    expect(step("t1")).toMatchObject({ call_id: turnId, updated_at: NOW + 2 });
    expect(ingest.linkGrokSteps(ctx, new Map([[6, 3]]), NOW + 3)).toBe(0);
  });

  it("links only mapped steps in the local Grok session and preserves their origin", async () => {
    const { upsertToolStep } = await import("../store");
    ingest.mergeGrokStep({ step_id: "mapped", turn_id: turnId }, ctx, NOW, "backfill");
    ingest.mergeGrokStep({ step_id: "unmapped", turn_id: "grok:g1:turn:6" }, ctx, NOW, "live");
    ingest.mergeGrokStep({ step_id: "foreign", turn_id: turnId }, grokCtx("g2"), NOW, "live");
    const mapped = step("mapped");
    upsertToolStep(mapped, "remote");
    upsertToolStep({ ...mapped, provider: "openai" });
    expect(ingest.linkGrokSteps(ctx, new Map([[6, 3]]), NOW + 1)).toBe(1);
    expect(step("mapped")).toMatchObject({ call_id: turnId, origin: "backfill" });
    expect(db.prepare("SELECT count(*) FROM tool_steps WHERE call_id IS NULL").pluck().get()).toBe(4);
  });

  it("retains recent previews and drops expired text while keeping step measurements", () => {
    const poll = Date.UTC(2026, 11, 10);
    vi.setSystemTime(poll);
    for (const days of [20, 40]) {
      const ended = poll - days * 86_400_000;
      const id = String(days);
      ingest.mergeGrokStep({ step_id: id, ended_at: ended, input_preview: "in", result_preview: "out",
        input_bytes: 2, result_bytes: 3, outcome: "ok" }, ctx, poll, "backfill");
      expect(step(id)).toMatchObject({ input_preview: days === 20 ? "in" : null,
        result_preview: days === 20 ? "out" : null, input_bytes: 2, result_bytes: 3,
        ended_at: ended, outcome: "ok", updated_at: poll });
    }
  });

  it.each(["error", "cancelled"] as const)("keeps the original start and an event's %s outcome", outcome => {
    const start: StepPatch = { step_id: "t1", started_at: 5, input_preview: "{}", input_bytes: 2,
      source_ref: "start", mcp_server: "original", tool_name: "other", outcome: "running" };
    const completion: StepPatch = { step_id: "t1", started_at: 8, input_preview: "later", input_bytes: 5,
      source_ref: "later", mcp_server: "later", tool_name: "read", ended_at: 9, result_preview: "ok",
      result_bytes: 2, outcome: "ok" };
    ingest.mergeGrokStep(start, ctx, NOW, "backfill");
    ingest.mergeGrokStep(completion, ctx, NOW + 1, "live");
    ingest.mergeGrokStep({ step_id: "t1", turn_id: turnId, tool_name: "different", outcome,
      ended_at: 10, duration_ms: 5, duration_source: "native" }, ctx, NOW + 2, "live");
    expect(step("t1")).toMatchObject({ started_at: 5, input_preview: "{}", input_bytes: 2, source_ref: "start",
      mcp_server: "original", tool_name: "read", ended_at: 10, result_preview: "ok", result_bytes: 2,
      outcome, duration_ms: 5, duration_source: "native", turn_id: turnId, origin: "live", updated_at: NOW + 2 });
    ingest.mergeGrokStep({ step_id: "t1", outcome: "ok", result_preview: null, result_bytes: 0 }, ctx, NOW + 3, "live");
    expect(step("t1")).toMatchObject({ outcome, result_preview: null, result_bytes: 0 });
  });
});
