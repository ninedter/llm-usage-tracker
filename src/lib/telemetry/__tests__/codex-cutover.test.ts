import { zstdCompressSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_MACHINE_ID } from "@/lib/machine";
import type { AgentEvent } from "@/types";

const reads = vi.hoisted(() => ({ limit: Infinity, eof: Infinity }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
    const available = Math.min(length, reads.limit, reads.eof - position);
    return available > 0 ? fs.readSync(fd, buffer, offset, available, position) : 0;
  } };
});

const now = Date.parse("2026-12-10T12:00:00Z");
const timestamp = new Date(now).toISOString();
const opts = () => ({ root, origin: "live" as const, nowMs: now });
const readAuth = vi.hoisted(() => vi.fn(() => ({ accountId: "account", accessToken: "synthetic" })));
vi.mock("@/lib/providers/openai-client", () => ({ OpenAIClient: { readCodexAuth: readAuth } }));
let root: string;
let db: typeof import("@/lib/db");
let store: typeof import("../store");
let ingest: typeof import("@/lib/providers/codex-ingest");

async function reopen() {
  vi.resetModules();
  db = await import("@/lib/db");
  store = await import("../store");
  ingest = await import("@/lib/providers/codex-ingest");
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "cutover-"));
  vi.stubEnv("LLM_DATA_DIR", root);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  reads.limit = reads.eof = Infinity;
  readAuth.mockClear();
  await reopen();
});

afterEach(() => {
  db.getDb().close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function line(type: string, payload: object, ordinal = 10) {
  return JSON.stringify({ type, payload, ordinal, timestamp }) + "\n";
}
const header = (id: string, extra = {}) => line("session_meta", { id, ...extra });
const usage = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 11, total_tokens: 111 };
const count = (total: typeof usage, last?: typeof usage) => line("event_msg", {
  type: "token_count", info: { total_token_usage: total, last_token_usage: last },
});
const exact = line("token_usage_record", { thread_id: "c", session_id: "p", turn_id: "t", response_id: "r", usage });
const events: AgentEvent[] = [];
const onEvent = (event: AgentEvent) => events.push(event);
function snapshot() {
  const tables = ["codex_ingest", "sessions", "agents", "model_calls", "turns", "tool_steps",
    "agent_events", "token_usage", "sync_deletions", "quota_samples", "sync_counter"];
  return [...tables.map(table => db.getDb().prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()), [...events]];
}

it.each(["work", "approval_review"])("replaces fallback totals and rolls back failed appends (%s)", async expectedKind => {
  events.length = 0;
  const file = join(root, "child.jsonl");
  const fallback = { ...usage, input_tokens: 900, total_tokens: 911 };
  const source = header("c", { parent_thread_id: "p", subagent_history_start_ordinal: 8,
    thread_source: expectedKind === "work" ? "subagent" : "guardian_review" }) +
    header("p") + line("event_msg", { type: "web_search_end", call_id: "copied" }, 1) +
    line("event_msg", { type: "web_search_end", thread_id: "p", call_id: "foreign" }) +
    line("turn_context", { turn_id: "t", model: "model" }) + count(fallback, fallback) +
    line("event_msg", { type: "item_completed", turn_id: "t", item: { type: "AgentMessage", id: "reply", text: "public reply" } });
  writeFileSync(file, source);
  db.upsertTokenUsage({ session_id: "codex:p", model: "parent", input_tokens: 21, output_tokens: 4,
    cache_read_tokens: 0, cache_write_tokens: 0, updated_at: now, cost: 0 }, "openai");
  const parentTotalBefore = db.getSessionTokenUsage("codex:p");
  db.getDb().prepare("INSERT INTO sessions (id,machine_id,provider,started_at,updated_at) VALUES ('codex:c','remote','openai',1,1)").run();
  db.getDb().prepare("INSERT INTO agents (id,session_id,machine_id,started_at,created_at) VALUES ('codex:c','codex:c','remote',1,1)").run();
  db.createEvent({ session_id: "codex:c", agent_id: "codex:c", event_type: "stop", tool_name: null, summary: "remote",
    content: null, files_affected: null, timestamp: now + 1000 }, "openai", "t", "remote");
  const remoteSession = db.getSession("codex:c", "remote");
  const remoteAgent = db.getAgent("codex:c", "remote");

  ingest.ingestRolloutFile(file, onEvent, opts());
  expect(db.getCodexIngest(file)?.telemetry_state).toEqual(expect.any(String));
  expect(db.getCodexIngest(file)?.telemetry_state).not.toContain("public reply");
  expect(events).toEqual([]);
  const [delta] = store.listSessionCalls("codex:c");
  expect(delta.usage_quality).toBe("delta");
  expect(db.getSessionTokenUsage("codex:c")).toMatchObject([{ model: "model", input_tokens: 860 }]);
  store.upsertModelCall(delta, "remote");
  const remoteCallBefore = store.listSessionCalls("codex:c", "remote");
  db.getDb().close();
  await reopen();

  appendFileSync(file, exact + line("event_msg", { type: "item_completed", turn_id: "t", item: {
    type: "CommandExecution", id: "cmd", command: "pwd", exit_code: 0 } }) +
    line("event_msg", { type: "task_complete", turn_id: "t", started_at: now / 1000 - 1, completed_at: now / 1000 }));
  const beforeAppend = snapshot();
  db.getDb().exec("CREATE TRIGGER fail_cursor BEFORE UPDATE ON codex_ingest BEGIN SELECT RAISE(ABORT,'fail cursor'); END");
  expect(() => ingest.ingestRolloutFile(file, onEvent, opts())).toThrow("fail cursor");
  expect(snapshot()).toEqual(beforeAppend);
  db.getDb().exec("DROP TRIGGER fail_cursor");
  expect(ingest.ingestRolloutFile(file, onEvent, opts()).inserted).toBe(1);
  expect(events.map(e => e.event_type)).toEqual(["stop"]);
  const calls = store.listSessionCalls("codex:c");
  expect(calls.map(r => [r.call_id, r.usage_quality])).toEqual([["r", "exact"]]);
  expect(calls[0].preview).toBe("public reply");
  const steps = store.listSessionSteps("codex:c");
  const turns = db.getDb().prepare("SELECT * FROM turns").all();
  expect(steps).toHaveLength(1);
  expect(turns).toMatchObject([{ outcome: "completed" }]);
  for (const row of [calls[0], steps[0], turns[0]]) {
    expect(row).toMatchObject({ session_id: "codex:c", agent_id: "codex:c", turn_id: "codex:c:turn:t" });
  }
  const tombstones = () => db.getDb().prepare("SELECT * FROM sync_deletions WHERE table_name='model_calls'").all();
  const callTombstones = tombstones();
  expect(callTombstones).toHaveLength(1);
  expect(callTombstones[0]).toMatchObject({ machine_id: LOCAL_MACHINE_ID, row_key: JSON.stringify(["openai", delta.call_id]) });
  expect(store.listSessionCalls("codex:c", "remote")).toEqual(remoteCallBefore);
  expect(db.getSessionTokenUsage("codex:c")).toMatchObject([{ session_id: "codex:c", input_tokens: 60, cache_read_tokens: 40, output_tokens: 11 }]);
  expect(db.getSessionTokenUsage("codex:p")).toEqual(parentTotalBefore);
  expect(db.getSession("codex:p")).toBeFalsy();
  const link = { link_parent_session_id: "codex:p", link_parent_agent_id: "codex:p", launch_method: "native_subagent" as const };
  expect(db.getAgent("codex:c", LOCAL_MACHINE_ID)).toMatchObject({ ...link, link_quality: "exact", kind: expectedKind, parent_agent_id: null });
  expect(store.setAgentLink("codex:c", { ...link, link_quality: "guess" })).toBe(false);
  expect(db.getAgent("codex:c", LOCAL_MACHINE_ID)?.link_quality).toBe("exact");
  const parentFile = join(root, "parent.jsonl");
  writeFileSync(parentFile, header("p"));
  ingest.ingestRolloutFile(parentFile, onEvent, opts());
  expect(db.getSession("codex:p", LOCAL_MACHINE_ID)?.provider).toBe("openai");
  expect(db.getSessionTokenUsage("codex:p")).toEqual(parentTotalBefore);
  const beforeReplay = snapshot().slice(1);
  appendFileSync(file, exact + count(fallback, fallback));
  expect(ingest.ingestRolloutFile(file, onEvent, opts()).inserted).toBe(0);
  expect(snapshot().slice(1)).toEqual(beforeReplay);
  expect(tombstones()).toEqual(callTombstones);
  rmSync(file);
  const frozenBefore = snapshot();
  ingest.ingestRolloutFile(file, onEvent, opts());
  expect(snapshot()).toEqual(frozenBefore);
  ingest.closeIdleCodexSessions(now + 600000);
  expect(db.getSession("codex:c", LOCAL_MACHINE_ID)?.ended_at).toBe(now);
  expect(db.getSession("codex:c", "remote")).toEqual(remoteSession);
  expect(db.getAgent("codex:c", "remote")).toEqual(remoteAgent);
});

it("preserves cumulative-only totals and the model across bounded reads", () => {
  const file = join(root, "legacy.jsonl");
  const prefix = header("legacy") + line("turn_context", { model: "legacy-model" });
  writeFileSync(file, prefix + count(usage));
  ingest.ingestRolloutFile(file, undefined, { ...opts(), untilByte: Buffer.byteLength(prefix) });
  expect(db.getSessionTokenUsage("codex:legacy")).toEqual([]);
  ingest.ingestRolloutFile(file, undefined, opts());
  expect(db.getSessionTokenUsage("codex:legacy")).toMatchObject([{ model: "legacy-model", input_tokens: 60 }]);
  expect(store.listSessionCalls("codex:legacy")).toEqual([]);
  const before = snapshot();
  ingest.ingestRolloutFile(file, onEvent, opts());
  expect(snapshot()).toEqual(before);
});

it("rejects symlinks outside the canonical root", () => {
  const target = join(root, "outside.jsonl");
  writeFileSync(target, header("escape"));
  const inner = mkdtempSync(join(root, "inside"));
  const file = join(inner, "escape.jsonl");
  symlinkSync(target, file);
  expect(() => ingest.ingestRolloutFile(file, undefined, { ...opts(), root: inner })).toThrow();
  expect(db.getCodexIngest(file)).toBeNull();
  expect(db.getSession("codex:escape")).toBeFalsy();
});

it("matches the cumulative view for a complete delta series and retains it across a gap", () => {
  const file = join(root, "series.jsonl");
  const twice = { input_tokens: 200, cached_input_tokens: 80, output_tokens: 22, total_tokens: 222 };
  const thrice = { input_tokens: 300, cached_input_tokens: 120, output_tokens: 33, total_tokens: 333 };
  writeFileSync(file, header("series") + line("turn_context", { model: "m" }) + count(usage, usage));
  ingest.ingestRolloutFile(file, undefined, opts());
  appendFileSync(file, count(twice, usage));
  ingest.ingestRolloutFile(file, undefined, opts());
  expect(store.listSessionCalls("codex:series")).toHaveLength(2);
  const totals = () => db.getSessionTokenUsage("codex:series", LOCAL_MACHINE_ID);
  expect(totals()).toMatchObject([{ model: "m", input_tokens: 120, output_tokens: 22, cache_read_tokens: 80 }]);
  appendFileSync(file, count(thrice));
  ingest.ingestRolloutFile(file, undefined, opts());
  expect(store.listSessionCalls("codex:series")).toHaveLength(2);
  expect(totals()).toMatchObject([{ model: "m", input_tokens: 180, output_tokens: 33, cache_read_tokens: 120 }]);
  appendFileSync(file, count({ input_tokens: 400, cached_input_tokens: 160, output_tokens: 44, total_tokens: 444 }, usage));
  ingest.ingestRolloutFile(file, undefined, opts());
  expect(store.listSessionCalls("codex:series")).toHaveLength(3);
  expect(totals()).toMatchObject([{ input_tokens: 240, output_tokens: 44, cache_read_tokens: 160 }]);
});

it("migrates a legacy watermark without re-emitting old events, and leaves purged sessions absent", () => {
  const file = join(root, "migrated.jsonl");
  const oldEvent = line("event_msg", { type: "web_search_end", call_id: "old", query: "existing" });
  const prefix = header("c", { parent_thread_id: "p" }) + oldEvent;
  const source = prefix + exact;
  writeFileSync(file, source);
  db.createSession({ id: "codex:c", status: "active", project: "p", cwd: "", entrypoint: "codex",
    started_at: now - 1, ended_at: null, metadata: null }, "openai");
  db.createAgent({ id: "codex:c", session_id: "codex:c", parent_agent_id: null, type: "main", subagent_type: "codex",
    description: "", status: "working", current_tool: null, started_at: now, ended_at: null, metadata: null });
  const old = db.createEvent({ session_id: "codex:c", agent_id: "codex:c", event_type: "tool_call", tool_name: "web_search",
    summary: "existing", content: null, files_affected: null, timestamp: now }, "openai", "old:call");
  expect(old.inserted).toBe(true);
  db.upsertCodexIngest({ file_path: file, byte_offset: Buffer.byteLength(source), thread_id: "c", last_seen_at: now, status: "done" });
  const callback = vi.fn();
  ingest.ingestRolloutFile(file, callback, { ...opts(), origin: "backfill", untilByte: Buffer.byteLength(prefix) });
  const saved = db.getCodexIngest(file)!;
  expect(saved.byte_offset).toBe(Buffer.byteLength(source));
  expect(saved.telemetry_state).toBeTruthy();
  expect(db.getAgent("codex:c", LOCAL_MACHINE_ID)).toMatchObject({ launch_method: "native_subagent", link_parent_agent_id: "codex:p" });
  const { telemetry_state, ...legacy } = saved;
  db.upsertCodexIngest(legacy);
  expect(db.getCodexIngest(file)?.telemetry_state).toBe(telemetry_state);
  appendFileSync(file, line("event_msg", { type: "web_search_end", call_id: "new", query: "new" }));
  ingest.ingestRolloutFile(file, callback, opts());
  expect(callback.mock.calls.map(([e]) => e.source_id)).toEqual(["new:call"]);
  expect(store.listSessionCalls("codex:c")).toMatchObject([{ call_id: "r", origin: "backfill" }]);
  expect(db.getDb().prepare("SELECT id,source_id,summary FROM agent_events ORDER BY id").all())
    .toMatchObject([{ id: old.id, source_id: "old:call", summary: "existing" }, { source_id: "new:call" }]);
  expect(db.deleteBefore(now).sessions).toBe(1);
  appendFileSync(file, exact);
  ingest.ingestRolloutFile(file, callback, { ...opts(), origin: "backfill" });
  expect(db.getSession("codex:c")).toBeFalsy();
  expect(store.listSessionCalls("codex:c")).toEqual([]);
});

it("uses one account lookup per pass and masks legacy event text and JSON paths", () => {
  const file = join(root, "quota.jsonl");
  const secret = "sk-synthetic0123456789abcdefghijklmnop";
  const quota = (percent: number, at: number) => JSON.stringify({ timestamp: new Date(at).toISOString(),
    type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: percent, window_minutes: 300 } } } }) + "\n";
  writeFileSync(file, header("q") + quota(40, now - 1) + quota(41, now) +
    line("event_msg", { type: "patch_apply_end", call_id: "patch", changes: { ["/public/" + secret]: {} } }) +
    line("response_item", { type: "custom_tool_call", call_id: "cmd", name: "exec", input: "public " + secret }));
  const callback = vi.fn();
  ingest.ingestRolloutFile(file, callback, opts());
  expect(readAuth).toHaveBeenCalledTimes(1);
  const quotaRows = db.getDb().prepare("SELECT * FROM quota_samples ORDER BY observed_at").all();
  expect(quotaRows).toMatchObject([40, 41].map(used_percent => ({ account_key: "account", used_percent, thread_id: "q", source: "rollout" })));
  const rows = db.getDb().prepare("SELECT * FROM agent_events ORDER BY id").all() as AgentEvent[];
  expect(rows).toHaveLength(3);
  expect(JSON.parse(rows[0].files_affected!)).toEqual(["/public/[REDACTED]"]);
  expect(rows[2].content).toContain("public");
  expect(JSON.stringify([rows, callback.mock.calls])).not.toContain(secret);
});

it("retries short reads without committing partial accounting or an incomplete last line", () => {
  const file = join(root, "short.jsonl");
  const prefix = header("c") + count(usage, usage);
  writeFileSync(file, prefix);
  ingest.ingestRolloutFile(file, undefined, opts());
  const before = snapshot();
  const partial = line("event_msg", { type: "web_search_end", query: "公開", call_id: "complete" }).trimEnd();
  appendFileSync(file, exact + partial);
  reads.limit = 7;
  reads.eof = Buffer.byteLength(prefix + exact) + 2;
  expect(() => ingest.ingestRolloutFile(file, onEvent, opts())).toThrow("shortened");
  expect(snapshot()).toEqual(before);
  reads.eof = Infinity;
  const committed = ingest.ingestRolloutFile(file, onEvent, opts());
  expect(committed.newByteOffset).toBe(Buffer.byteLength(prefix + exact));
  expect(store.listSessionCalls("codex:c")).toMatchObject([{ call_id: "r", usage_quality: "exact" }]);
  expect(db.getDb().prepare("SELECT count(*) FROM agent_events").pluck().get()).toBe(0);
  appendFileSync(file, "\n");
  expect(ingest.ingestRolloutFile(file, onEvent, opts()).inserted).toBe(1);
  expect(db.getDb().prepare("SELECT summary FROM agent_events").pluck().all()).toEqual(["公開"]);
});

it("keeps the existing total while rebuilding delta history up to an old cursor", () => {
  const file = join(root, "old-delta.jsonl");
  const prefix = header("c") + count(usage, usage);
  const source = prefix + count({ input_tokens: 200, cached_input_tokens: 80, output_tokens: 22, total_tokens: 222 }, usage);
  writeFileSync(file, source);
  db.createSession({ id: "codex:c", status: "active", project: "", cwd: "", entrypoint: "codex",
    started_at: now, ended_at: null, metadata: null }, "openai");
  db.upsertTokenUsage({ session_id: "codex:c", model: "codex", input_tokens: 120, output_tokens: 22,
    cache_read_tokens: 80, cache_write_tokens: 0, updated_at: now, cost: 0 }, "openai");
  db.upsertCodexIngest({ file_path: file, byte_offset: Buffer.byteLength(source), thread_id: "c", last_seen_at: now, status: "done" });
  const before = db.getSessionTokenUsage("codex:c");
  ingest.ingestRolloutFile(file, undefined, { ...opts(), untilByte: Buffer.byteLength(prefix) });
  expect(store.listSessionCalls("codex:c")).toHaveLength(1);
  expect(db.getSessionTokenUsage("codex:c")).toEqual(before);
  ingest.ingestRolloutFile(file, undefined, opts());
  expect(store.listSessionCalls("codex:c")).toHaveLength(2);
  expect(db.getSessionTokenUsage("codex:c")).toEqual(before);
});

it("keeps the captured backfill boundary when live bytes already exist on disk", () => {
  const file = join(root, "cutoff.jsonl");
  const prefix = header("c") + exact;
  writeFileSync(file, prefix + line("token_usage_record", { thread_id: "c", response_id: "live", usage }));
  ingest.ingestRolloutFile(file, undefined, { ...opts(), origin: "backfill", untilByte: Buffer.byteLength(prefix) });
  expect(store.listSessionCalls("codex:c")).toMatchObject([{ call_id: "r", origin: "backfill" }]);
  ingest.ingestRolloutFile(file, undefined, opts());
  expect(Object.fromEntries(store.listSessionCalls("codex:c").map(row => [row.call_id, row.origin])))
    .toEqual({ r: "backfill", live: "live" });
});

it("masks complete legacy text before its display boundary can split a credential", () => {
  const file = join(root, "public.jsonl");
  writeFileSync(file, header("q") + line("event_msg", { type: "web_search_end", call_id: "w",
    query: "a".repeat(179) + " " + "ghp_abcdefghijklmnopqrstuvwx0123456789" }));
  ingest.ingestRolloutFile(file, undefined, opts());
  const summary = db.getDb().prepare("SELECT summary FROM agent_events").pluck().get();
  expect(summary).toBe("a".repeat(179) + " [REDACTED]");
});

it("assigns a trailing partial history record to the live pass that completes it", () => {
  const file = join(root, "partial.jsonl");
  writeFileSync(file, header("c") + exact.trimEnd());
  ingest.ingestRolloutFile(file, undefined, { ...opts(), origin: "backfill" });
  expect(store.listSessionCalls("codex:c")).toEqual([]);
  appendFileSync(file, "\n");
  ingest.ingestRolloutFile(file, undefined, opts());
  expect(store.listSessionCalls("codex:c")).toMatchObject([{ call_id: "r", origin: "live" }]);
});

vi.mock("@/lib/ws", () => ({ broadcastEvent: vi.fn() }));
describe("watcher cutover", () => {
  const DAY = 86400000;
  let watcher: typeof import("@/lib/providers/codex-watcher");
  let broadcastEvent: typeof import("@/lib/ws").broadcastEvent;
  let stop: (() => void) | undefined;
  beforeEach(async () => {
    vi.stubEnv("CODEX_HOME", root);
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(now);
    watcher = await import("@/lib/providers/codex-watcher");
    ({ broadcastEvent } = await import("@/lib/ws"));
    vi.mocked(broadcastEvent).mockClear();
  });
  afterEach(() => { stop?.(); stop = undefined; });

  function line(type: string, payload: object, at = now) {
    return JSON.stringify({ type, timestamp: new Date(at).toISOString(), payload }) + "\n";
  }
  const header = (id: string, at = now) => line("session_meta", { id, cwd: "/合成" }, at);
  const exact = (id: string, at = now) => line("token_usage_record", {
    response_id: id, turn_id: "t", model: "合成模型", usage: { input_tokens: 10, output_tokens: 4, cached_input_tokens: 0 },
  }, at);
  const reply = (id: string, at = now) => line("event_msg", { type: "item_completed", turn_id: "t",
    item: { type: "AgentMessage", response_id: id, text: "公開 " + id } }, at);
  const calls = (id: string) => db.getDb().prepare("SELECT * FROM model_calls WHERE call_id = ?").all(id) as
    { call_id: string; origin: string; source_ref: string; sync_seq: number; preview: string | null }[];
  async function until(check: () => boolean) {
    for (let i = 0; i < 500 && !check(); i++) await delay(5);
    expect(check()).toBe(true);
  }

  it("backfills past legacy EOF then tails an append once", async () => {
    const sessions = join(root, "sessions");
    mkdirSync(sessions);
    const path = join(sessions, "rollout-legacy.jsonl");
    const legacy = header("legacy", now - 91 * DAY) +
      line("event_msg", { type: "web_search_end", call_id: "legacy-search", query: "prior" }, now - 91 * DAY);
    writeFileSync(path, legacy);
    const { ingestRolloutFile } = ingest;
    expect(ingestRolloutFile(path).inserted).toBe(1);
    const events = () => db.getDb().prepare("SELECT * FROM agent_events WHERE session_id='codex:legacy'").all();
    const priorEvents = events();
    expect(priorEvents).toHaveLength(1);
    const boundary = now - 30 * DAY;
    const history = legacy + reply("expired", boundary - 1) + exact("expired", boundary - 1) +
      reply("boundary", boundary) + exact("boundary", boundary);
    const split = Buffer.from(exact("追加"));
    const index = split.indexOf(Buffer.from("追")) + 1;
    writeFileSync(path, Buffer.concat([Buffer.from(history), split.subarray(0, index)]));
    db.getDb().prepare("UPDATE codex_ingest SET byte_offset=?, telemetry_state=NULL WHERE file_path=?")
      .run(Buffer.byteLength(history), path);
    const oldPath = join(sessions, "rollout-ancient.jsonl");
    writeFileSync(oldPath, header("ancient", now - 91 * DAY) + exact("old", now - 91 * DAY));
    const oldTime = new Date(now - 91 * DAY);
    utimesSync(oldPath, oldTime, oldTime);
    const missing = join(sessions, "rollout-frozen.jsonl");
    writeFileSync(missing, header("frozen") + exact("frozen-call"));
    ingestRolloutFile(missing);
    rmSync(missing);
    const frozen = () => db.getDb().prepare("SELECT * FROM token_usage WHERE session_id='codex:frozen'").all();
    const frozenBefore = frozen();
    expect(frozenBefore).toHaveLength(1);

    stop = watcher.startCodexWatcher();
    await until(() => calls("boundary").length === 1 && calls("old").length === 1);
    expect(calls("old")[0]).toMatchObject({ origin: "backfill", preview: null });
    expect(calls("boundary")[0].preview).toBe("公開 boundary");
    expect(calls("expired")[0].preview).toBeNull();
    expect(events()).toEqual(priorEvents);
    expect(vi.mocked(broadcastEvent).mock.calls.filter(([e]) => e.type === "event_created")).toHaveLength(0);
    expect(calls("追加")).toHaveLength(0);
    const firstSeq = calls("boundary")[0].sync_seq;
    stop();
    appendFileSync(path, split.subarray(index));
    stop = watcher.startCodexWatcher();
    vi.advanceTimersByTime(4000);
    expect(calls("追加").map(c => c.origin)).toEqual(["live"]);
    expect(calls("追加")[0]).toMatchObject({ call_id: "追加", model: "合成模型", input_tokens: 10, output_tokens: 4 });
    expect(JSON.parse(calls("追加")[0].source_ref)).toEqual({
      path: "sessions/rollout-legacy.jsonl", offset: Buffer.byteLength(history), line: 7,
    });
    vi.advanceTimersByTime(4000);
    expect(calls("追加")).toHaveLength(1);
    expect(calls("boundary")[0].sync_seq).toBe(firstSeq);
    expect(frozen()).toEqual(frozenBefore);
  });

  it("polls only the requested files and counts newly inserted events once", () => {
    const dir = join(root, "sessions");
    mkdirSync(dir);
    const files = ["selected", "other"].map(id => {
      const path = join(dir, `rollout-${id}.jsonl`);
      writeFileSync(path, header(id) + line("event_msg", { type: "web_search_end", query: id, call_id: id }) + exact(id));
      return path;
    });
    const selection = { files: [files[0]], broadcast: true };
    expect(watcher.pollOnce(dir, 0, selection)).toBe(1);
    expect(calls("selected")).toMatchObject([{ origin: "backfill" }]);
    expect(db.getCodexIngest(files[1])).toBeNull();
    expect(broadcastEvent).not.toHaveBeenCalled();
    appendFileSync(files[0], line("event_msg", { type: "web_search_end", query: "appended", call_id: "new" }));
    expect(watcher.pollOnce(dir, 0, selection)).toBe(1);
    expect(watcher.pollOnce(dir, 0, selection)).toBe(0);
    expect(broadcastEvent).toHaveBeenCalledTimes(1);
  });

  it("preserves pending boundaries on restart while another session tails live", async () => {
    const dir = join(root, "sessions");
    mkdirSync(dir);
    const busy = join(dir, "rollout-a.jsonl");
    const peer = join(dir, "rollout-peer.jsonl");
    const prefix = header("busy") + "\n".repeat(180_000) + exact("before-stop");
    writeFileSync(busy, prefix);
    writeFileSync(peer, header("peer"));
    ingest.ingestRolloutFile(peer, undefined, opts());
    stop = watcher.startCodexWatcher();
    vi.advanceTimersByTime(4000); // Only one bounded batch of the large file.
    const saved = JSON.parse(db.getCodexIngest(busy)!.telemetry_state!);
    expect(saved.byteOffset).toBeGreaterThan(0);
    expect(saved.byteOffset).toBeLessThan(saved.cutoff);
    expect(saved.cutoff).toBe(Buffer.byteLength(prefix));
    stop();
    appendFileSync(busy, exact("after-stop", now + 1));
    appendFileSync(peer, exact("peer-live", now + 1));
    stop = watcher.startCodexWatcher();
    vi.advanceTimersByTime(4000);
    expect(calls("peer-live")).toMatchObject([{ origin: "live" }]);
    expect(calls("after-stop")).toEqual([]);
    await until(() => calls("after-stop").length === 1);
    expect(calls("before-stop")).toMatchObject([{ origin: "backfill" }]);
    expect(calls("after-stop")).toMatchObject([{ origin: "live" }]);
  });

  it("discovers restored history at 60 seconds and respects an explicit lookback", async () => {
    const dir = join(root, "sessions");
    mkdirSync(dir);
    const old = join(dir, "rollout-excluded.jsonl");
    writeFileSync(old, header("excluded") + exact("excluded"));
    utimesSync(old, new Date(now - 3 * DAY), new Date(now - 3 * DAY));
    stop = watcher.startCodexWatcher({ backfillDays: 1 });
    expect(db.getCodexIngest(old)).toBeNull();
    const restored = join(dir, "rollout-restored.jsonl");
    writeFileSync(restored, header("restored", now - DAY) + exact("restored", now - DAY) +
      line("event_msg", { type: "web_search_end", query: "historic", call_id: "historic" }, now - DAY) +
      exact("current", now + 10) + line("event_msg", { type: "web_search_end", query: "live", call_id: "live" }, now + 10));
    utimesSync(restored, new Date(now + 20), new Date(now + 20));
    vi.advanceTimersByTime(56_000);
    expect(db.getCodexIngest(restored)).toBeNull();
    vi.advanceTimersByTime(4000);
    expect(calls("restored")).toMatchObject([{ origin: "backfill" }]);
    expect(calls("current")).toMatchObject([{ origin: "live" }]);
    expect(vi.mocked(broadcastEvent).mock.calls.filter(([e]) => e.type === "event_created"))
      .toMatchObject([[{ data: { summary: "live" } }]]);
    expect(db.getCodexIngest(old)).toBeNull();
    expect(db.deleteBefore(now).sessions).toBe(1);
    stop();
    const archives = join(root, "archived_sessions");
    mkdirSync(archives);
    const archived = join(archives, "rollout-restored.jsonl.zst");
    writeFileSync(archived, zstdCompressSync(header("restored", now - DAY) + exact("purged")));
    stop = watcher.startCodexWatcher();
    await until(() => db.getCodexIngest(archived)?.status === "done");
    expect(db.getSession("codex:restored", LOCAL_MACHINE_ID)).toBeFalsy();
    expect(calls("purged")).toEqual([]);
  });

  it("reconstructs a split UTF-8 archive reply from a committed decompressed prefix", async () => {
    const dir = join(root, "archived_sessions");
    mkdirSync(dir);
    const path = join(dir, "rollout-split.jsonl.zst");
    const message = reply("split");
    const beforeText = Buffer.byteLength(header("split") + message.split("公開")[0]);
    const padding = "\n".repeat(16383 - beforeText);
    const prefix = header("split") + padding;
    const committed = prefix + message + "\n".repeat(18000);
    const first = zstdCompressSync(committed);
    const last = zstdCompressSync(exact("split"));
    writeFileSync(path, Buffer.concat([first, last.subarray(0, 2)]));
    await expect(ingest.ingestArchivedRollout(path, root, now)).rejects.toThrow();
    const partial = db.getCodexIngest(path)!;
    expect(partial.status).toBe("active");
    expect(partial.byte_offset).toBeGreaterThan(Buffer.byteLength(prefix + message));
    expect(partial.telemetry_state).not.toContain("公開");
    expect(calls("split")).toEqual([]);
    appendFileSync(path, last.subarray(2));
    await ingest.ingestArchivedRollout(path, root, now);
    expect(db.getCodexIngest(path)?.status).toBe("done");
    expect(calls("split")).toMatchObject([{ origin: "backfill", preview: "公開 split" }]);
    expect(JSON.parse(calls("split")[0].source_ref)).toEqual({ path: "archived_sessions/rollout-split.jsonl.zst",
      offset: Buffer.byteLength(prefix), line: padding.length + 2 });
  });

  it("resumes archive-only discovery and retries a truncated frame after repair", async () => {
    const dir = join(root, "archived_sessions");
    mkdirSync(dir);
    const path = join(dir, "rollout-sample.jsonl.zst");
    const prefix = header("archive");
    writeFileSync(path, zstdCompressSync(prefix + exact("archive-r")));
    stop = watcher.startCodexWatcher();
    await until(() => db.getCodexIngest(path)?.status === "done");
    const completed = db.getCodexIngest(path);
    const rows = calls("archive-r");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ call_id: "archive-r", origin: "backfill" });
    expect(JSON.parse(rows[0].source_ref)).toEqual({
      path: "archived_sessions/rollout-sample.jsonl.zst", offset: Buffer.byteLength(prefix), line: 2,
    });
    stop();
    stop = watcher.startCodexWatcher();
    const badPath = join(dir, "rollout-truncated.jsonl.zst");
    // A complete first frame commits a batch even if the next frame is truncated.
    const good = Buffer.concat([zstdCompressSync(header("repair") + reply("repair-r") + exact("repair-r") +
      "\n".repeat(70000)), zstdCompressSync("\n".repeat(8000))]);
    writeFileSync(badPath, good.subarray(0, -2));
    const failure = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.advanceTimersByTime(60_000);
      await until(() => failure.mock.calls.some(args => args.join(" ").includes(badPath)));
      const partial = db.getCodexIngest(badPath);
      expect(partial?.status).toBe("active");
      expect(partial!.byte_offset).toBeGreaterThan(0);
      expect(calls("repair-r")).toHaveLength(1);
      const partialSeq = calls("repair-r")[0].sync_seq;
      const repaired = join(dir, "repair.tmp");
      writeFileSync(repaired, good);
      renameSync(repaired, badPath);
      vi.advanceTimersByTime(60_000);
      await until(() => db.getCodexIngest(badPath)?.status === "done");
      expect(calls("repair-r")).toHaveLength(1);
      expect(calls("repair-r")[0]).toMatchObject({ preview: "公開 repair-r", origin: "backfill", sync_seq: partialSeq });
      expect(calls("archive-r")).toEqual(rows);
      expect(db.getCodexIngest(path)).toEqual(completed);
    } finally { failure.mockRestore(); }
  });
});
