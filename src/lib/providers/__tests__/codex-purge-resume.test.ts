import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LOCAL_MACHINE_ID } from "@/lib/machine";

// Synthetic rollouts only. A purged Codex session stays purged for history,
// but bytes appended after the purge are new work and must be recorded.
const now = Date.parse("2026-12-10T12:00:00Z");
const later = now + 60_000;
vi.mock("@/lib/providers/openai-client", () => ({
  OpenAIClient: { readCodexAuth: () => ({ accountId: "account", accessToken: "synthetic" }) },
}));
let root: string;
let db: typeof import("@/lib/db");
let ingest: typeof import("@/lib/providers/codex-ingest");

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "codex-purge-"));
  vi.stubEnv("LLM_DATA_DIR", root);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.resetModules();
  db = await import("@/lib/db");
  ingest = await import("@/lib/providers/codex-ingest");
});

afterEach(() => {
  db.getDb().close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const at = (ms: number) => new Date(ms).toISOString();
const line = (type: string, payload: object, ms = now) =>
  JSON.stringify({ type, payload, ordinal: 10, timestamp: at(ms) }) + "\n";
const header = line("session_meta", { id: "c", cwd: "/synthetic/project" });
const usage = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 11, total_tokens: 111 };
const exact = (response: string, ms = now) =>
  line("token_usage_record", { thread_id: "c", session_id: "c", turn_id: response, response_id: response, usage }, ms);
const search = (id: string, ms = now) => line("event_msg", { type: "web_search_end", call_id: id, query: id }, ms);
const turn = (id: string, ms: number) =>
  line("event_msg", { type: "task_started", turn_id: id }, ms) + line("event_msg", { type: "task_complete", turn_id: id }, ms + 10);
const live = (nowMs = now) => ({ root, origin: "live" as const, nowMs });

const rows = (table: string, column: string) =>
  db.getDb().prepare(`SELECT ${column} FROM ${table} WHERE machine_id = ? ORDER BY rowid`).pluck().all(LOCAL_MACHINE_ID);
const calls = () => rows("model_calls", "call_id");
const turns = () => rows("turns", "turn_id") as string[];
const events = () => rows("agent_events", "source_id");

function seedHistory(file: string) {
  writeFileSync(file, header + turn("old-turn", now) + exact("old") + search("old"));
  ingest.ingestRolloutFile(file, undefined, live());
  expect(calls()).toEqual(["old"]);
  expect(events()).toEqual(["old-turn", "old:call"]);
  expect(db.getSession("codex:c", LOCAL_MACHINE_ID)).toBeTruthy();
}

function appendNewWork(file: string) {
  appendFileSync(file, turn("new-turn", later) + exact("new", later + 5) + search("new", later + 6));
}

function expectOnlyNewWork() {
  expect(db.getSession("codex:c", LOCAL_MACHINE_ID)).toMatchObject({ provider: "openai", started_at: later });
  expect(db.getAgent("codex:c", LOCAL_MACHINE_ID)).toMatchObject({ session_id: "codex:c", type: "main" });
  expect(calls()).toEqual(["new"]);
  expect(turns()).toHaveLength(1);
  expect(turns()[0]).toContain("new-turn");
  expect(events()).toEqual(["new-turn", "new:call"]);
  expect(db.getSessionTokenUsage("codex:c", LOCAL_MACHINE_ID)).toMatchObject([{ input_tokens: 60, output_tokens: 11 }]);
}

it("records a live append after the retention purge, with only the new work", () => {
  const file = join(root, "purged.jsonl");
  seedHistory(file);
  expect(db.deleteBefore(now + 1).sessions).toBe(1);
  const seen: string[] = [];
  appendNewWork(file);
  ingest.ingestRolloutFile(file, e => seen.push(e.source_id ?? ""), live(later + 10));
  expectOnlyNewWork();
  expect(seen).toEqual(["new-turn", "new:call"]);
  expect(db.getCodexIngest(file)?.byte_offset).toBe(Buffer.byteLength(
    header + turn("old-turn", now) + exact("old") + search("old") +
    turn("new-turn", later) + exact("new", later + 5) + search("new", later + 6)));
});

it("records a live append after Clear all monitor data, with only the new work", () => {
  const file = join(root, "cleared.jsonl");
  seedHistory(file);
  expect(db.clearAllMonitorData().sessions).toBe(1);
  appendNewWork(file);
  ingest.ingestRolloutFile(file, undefined, live(later + 10));
  expectOnlyNewWork();
});

it("keeps history purged: an idle pass, a backfill pass and history below the purge point stay skipped", () => {
  const file = join(root, "history.jsonl");
  seedHistory(file);
  expect(db.deleteBefore(now + 1).sessions).toBe(1);
  ingest.ingestRolloutFile(file, undefined, live());
  expect(db.getSession("codex:c", LOCAL_MACHINE_ID)).toBeFalsy();
  // An automatic backfill pass never resurrects a purged session.
  appendFileSync(file, exact("backfilled", later));
  ingest.ingestRolloutFile(file, undefined, { ...live(), origin: "backfill" });
  expect(db.getSession("codex:c", LOCAL_MACHINE_ID)).toBeFalsy();
  expect(calls()).toEqual([]);
  // Later live work comes back alone, without the backfilled or older bytes.
  appendNewWork(file);
  ingest.ingestRolloutFile(file, undefined, live(later + 10));
  expectOnlyNewWork();
});

it("is idempotent when the same appended bytes are read twice", () => {
  const file = join(root, "twice.jsonl");
  seedHistory(file);
  expect(db.deleteBefore(now + 1).sessions).toBe(1);
  const beforeAppend = db.getCodexIngest(file)!;
  appendNewWork(file);
  ingest.ingestRolloutFile(file, undefined, live(later + 10));
  const tables = ["sessions", "agents", "model_calls", "turns", "agent_events", "token_usage"];
  const dump = () => tables.map(t => db.getDb().prepare(`SELECT * FROM ${t} ORDER BY rowid`).all());
  const first = dump();
  ingest.ingestRolloutFile(file, undefined, live(later + 10));
  expect(dump()).toEqual(first);
  // Rewind the cursor to before the append and read the same bytes again.
  db.getDb().prepare("UPDATE codex_ingest SET byte_offset = ?, telemetry_state = ? WHERE file_path = ?")
    .run(beforeAppend.byte_offset, beforeAppend.telemetry_state, file);
  ingest.ingestRolloutFile(file, undefined, live(later + 10));
  expect(dump()).toEqual(first);
  expectOnlyNewWork();
});

it("publishes only the new cumulative tokens of a cumulative-only session after a purge", () => {
  const file = join(root, "cumulative.jsonl");
  const count = (input: number, output: number, ms: number) => line("event_msg", { type: "token_count",
    info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, total_tokens: input + output } } }, ms);
  writeFileSync(file, header + line("turn_context", { turn_id: "t", model: "model" }) + count(500, 50, now));
  ingest.ingestRolloutFile(file, undefined, live());
  expect(db.getSessionTokenUsage("codex:c", LOCAL_MACHINE_ID)).toMatchObject([{ model: "model", input_tokens: 500 }]);
  expect(db.deleteBefore(now + 1).sessions).toBe(1);
  appendFileSync(file, count(800, 70, later));
  ingest.ingestRolloutFile(file, undefined, live(later + 10));
  expect(db.getSessionTokenUsage("codex:c", LOCAL_MACHINE_ID))
    .toMatchObject([{ model: "model", input_tokens: 300, output_tokens: 20 }]);
});
