import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { legacyCodexTotals } from "@/lib/providers/codex-legacy-tokens";

vi.mock("@/lib/monitor/grok-live", () => ({ grokHookSessionIds: vi.fn(() => []) }));

const line = (type: string, payload: object) => JSON.stringify({ timestamp: "2026-12-01T00:00:00.000Z", type, payload });
const turn = (model: string) => line("turn_context", { model });
const usage = (input: number, cached: number, output: number) =>
  ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output });
// A token_count: cumulative thread total plus the latest response's own usage.
const count = (total: ReturnType<typeof usage>, last?: ReturnType<typeof usage>) =>
  line("event_msg", { type: "token_count", info: { total_token_usage: total, ...(last ? { last_token_usage: last } : {}) } });
const record = (thread: string, id: string, model: string, u: ReturnType<typeof usage>) =>
  line("token_usage_record", { thread_id: thread, response_id: id, model, usage: u });

describe("legacyCodexTotals", () => {
  it("sums each response once per model, ignoring a repeated token_count", () => {
    const text = [
      turn("gpt-6-sol"),
      count(usage(100, 40, 10), usage(100, 40, 10)),
      count(usage(100, 40, 10), usage(100, 40, 10)), // Codex re-emits an unchanged total
      turn("gpt-6.2-astra"),
      count(usage(250, 140, 30), usage(150, 100, 20)),
    ].join("\n");
    expect(legacyCodexTotals(text, "t")).toEqual([
      { model: "gpt-6-sol", input_tokens: 60, output_tokens: 10, cache_read_tokens: 40, cache_write_tokens: 0 },
      { model: "gpt-6.2-astra", input_tokens: 50, output_tokens: 20, cache_read_tokens: 100, cache_write_tokens: 0 },
    ]);
  });

  it("uses what the cumulative total grew by when a log has no last_token_usage", () => {
    const text = [turn("m"), count(usage(100, 40, 10)), count(usage(300, 200, 25))].join("\n");
    expect(legacyCodexTotals(text, "t")).toEqual([
      { model: "m", input_tokens: 100, output_tokens: 25, cache_read_tokens: 200, cache_write_tokens: 0 },
    ]);
  });

  it("prefers Codex's per-response records once they start, once per response_id, for this thread only", () => {
    const text = [
      turn("old"),
      count(usage(100, 0, 10), usage(100, 0, 10)), // before records: counted from token_count
      record("t", "resp_1", "new", usage(50, 20, 5)),
      record("t", "resp_1", "new", usage(50, 20, 5)), // duplicate response
      count(usage(9_999, 0, 999), usage(9_999, 0, 999)), // after records: ignored
      record("other-thread", "resp_2", "new", usage(1_000, 0, 1)),
    ].join("\n");
    expect(legacyCodexTotals(text, "t")).toEqual([
      { model: "old", input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0 },
      { model: "new", input_tokens: 30, output_tokens: 5, cache_read_tokens: 20, cache_write_tokens: 0 },
    ]);
  });
});

describe("legacyCodexTotals ownership", () => {
  const at = (ordinal: number, type: string, payload: object, extra: object = {}) =>
    JSON.stringify({ timestamp: "2026-12-01T00:00:00.000Z", ordinal, type, payload, ...extra });

  it("skips a subagent's copied parent history and records stamped with another thread", () => {
    const text = [
      at(0, "session_meta", { id: "child", subagent_history_start_ordinal: 3,
        source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } } }),
      at(1, "turn_context", { model: "m" }),
      at(2, "event_msg", { type: "token_count", info: { total_token_usage: usage(500, 0, 50), last_token_usage: usage(500, 0, 50) } }),
      at(3, "turn_context", { model: "m" }),
      at(4, "event_msg", { type: "token_count", info: { total_token_usage: usage(800, 0, 80), last_token_usage: usage(300, 0, 30) } }),
      at(5, "token_usage_record", { response_id: "r-parent", model: "m", usage: usage(999, 0, 9) }, { thread_id: "parent" }),
    ].join("\n");
    expect(legacyCodexTotals(text, "child")).toEqual([
      { model: "m", input_tokens: 300, output_tokens: 30, cache_read_tokens: 0, cache_write_tokens: 0 },
    ]);
  });
});

describe("legacyCodexTotals edge cases", () => {
  const at = (ordinal: number, type: string, payload: object) =>
    JSON.stringify({ timestamp: "2026-12-01T00:00:00.000Z", ordinal, type, payload });

  it("measures a subagent's first cumulative-only count from its copied parent total", () => {
    const text = [
      at(0, "session_meta", { id: "child", subagent_history_start_ordinal: 2 }),
      at(1, "event_msg", { type: "token_count", info: { total_token_usage: usage(500, 0, 50) } }),
      at(2, "turn_context", { model: "m" }),
      at(3, "event_msg", { type: "token_count", info: { total_token_usage: usage(800, 0, 80) } }),
    ].join("\n");
    expect(legacyCodexTotals(text, "child")).toEqual([
      { model: "m", input_tokens: 300, output_tokens: 30, cache_read_tokens: 0, cache_write_tokens: 0 },
    ]);
  });

  it("keeps counting token_count events after a malformed usage record", () => {
    const text = [
      turn("m"),
      line("token_usage_record", { response_id: "bad", model: "m" }), // no usage
      count(usage(100, 40, 10), usage(100, 40, 10)),
    ].join("\n");
    expect(legacyCodexTotals(text, "t")).toEqual([
      { model: "m", input_tokens: 60, output_tokens: 10, cache_read_tokens: 40, cache_write_tokens: 0 },
    ]);
  });
});

describe("repairLegacyCodexTokenUsage", () => {
  let d: Database.Database;
  let dir: string;
  let root: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "codex-legacy-repair-"));
    root = join(dir, "codex");
    vi.stubEnv("LLM_DATA_DIR", dir);
    vi.resetModules();
    d = (await import("@/lib/db")).getDb();
  });

  afterEach(() => {
    if (d?.open) d.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const tokenRow = (session: string, model: string, input: number, output: number, cached: number, provider = "openai") =>
    d.prepare(`INSERT INTO token_usage (machine_id, session_id, model, provider, input_tokens, output_tokens,
      cache_read_tokens, cache_write_tokens, cost, updated_at) VALUES ('local', ?, ?, ?, ?, ?, ?, 0, 0, 1)`)
      .run(session, model, provider, input, output, cached);
  const rows = (session: string) => d.prepare(`SELECT model, input_tokens, output_tokens, cache_read_tokens
    FROM token_usage WHERE session_id = ? ORDER BY model`).all(session);
  const log = (rel: string, text: string, compress = false) => {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, compress ? zstdCompressSync(Buffer.from(text)) : text);
  };

  it("recomputes legacy sessions from their logs, including .jsonl.zst, and leaves per-call sessions alone", async () => {
    const a = "01a23463-c497-75c1-8fa3-fb6cd180b08c";
    const b = "01a260b5-bedf-7bd2-b3a5-f3548bb62175";
    const c = "01a1a377-039b-7610-8ae3-816b017d4b60";

    // A: the old watcher's double count — a stale snapshot plus a placeholder
    // row holding the later cumulative total. Its log is compressed in place.
    tokenRow(`codex:${a}`, "gpt-6.2-astra", 60, 9, 40);
    tokenRow(`codex:${a}`, "codex", 150, 30, 100);
    log(`sessions/2026/12/02/rollout-2026-12-02T09-34-43-${a}.jsonl.zst`, [
      turn("gpt-6.2-astra"),
      count(usage(100, 40, 9), usage(100, 40, 9)),
      count(usage(250, 100, 30), usage(150, 60, 21)),
    ].join("\n"), true);

    // B: already decoded per call — its rows are right and must not move,
    // even though its log would compute something else.
    tokenRow(`codex:${b}`, "gpt-daybreak-blue-latest", 272_489, 170_432, 26_547_456);
    d.prepare(`INSERT INTO model_calls (provider, call_id, session_id, agent_id, model, ended_at, row_hash, updated_at)
      VALUES ('openai', 'resp_x', ?, ?, 'gpt-daybreak-blue-latest', 1, 'h', 1)`).run(`codex:${b}`, `codex:${b}`);
    log(`sessions/2026/12/11/rollout-2026-12-11T00-07-33-${b}.jsonl`, [turn("m"), count(usage(5, 0, 1), usage(5, 0, 1))].join("\n"));

    // C: no log left on disk — nothing to recompute from.
    tokenRow(`codex:${c}`, "gpt-6-sol", 572_821, 1_566, 131_328);
    tokenRow("claude-1", "claude-opus-5-5", 10, 1, 0, "anthropic");

    const { repairLegacyCodexTokenUsage, LEGACY_REPAIR_KEY } = await import("@/lib/providers/codex-legacy-tokens");
    const summary = await repairLegacyCodexTokenUsage(root, { nowMs: Date.now() + 3_600_000 });

    expect(summary).toMatchObject({ sessions: 2, repaired: 1, noLog: 1 });
    expect(rows(`codex:${a}`)).toEqual([
      { model: "gpt-6.2-astra", input_tokens: 150, output_tokens: 30, cache_read_tokens: 100 },
    ]);
    // The placeholder row is deleted with a tombstone, so the hub drops it too.
    const tomb = d.prepare("SELECT row_key FROM sync_deletions WHERE table_name = 'token_usage'").pluck().all();
    expect(tomb).toEqual([JSON.stringify([`codex:${a}`, "codex"])]);

    expect(rows(`codex:${b}`)).toEqual([
      { model: "gpt-daybreak-blue-latest", input_tokens: 272_489, output_tokens: 170_432, cache_read_tokens: 26_547_456 },
    ]);
    expect(rows(`codex:${c}`)).toEqual([{ model: "gpt-6-sol", input_tokens: 572_821, output_tokens: 1_566, cache_read_tokens: 131_328 }]);
    expect(rows("claude-1")).toEqual([{ model: "claude-opus-5-5", input_tokens: 10, output_tokens: 1, cache_read_tokens: 0 }]);

    expect(JSON.parse(d.prepare("SELECT value FROM app_settings WHERE key = ?").pluck().get(LEGACY_REPAIR_KEY) as string))
      .toMatchObject({ repaired: 1 });
    expect(await repairLegacyCodexTokenUsage(root)).toBeNull(); // once per database
  });

  it("removes rows a subagent only inherited, when its log has no usage of its own", async () => {
    const id = "01a1fb73-6dc7-7880-83fd-519433352eab";
    tokenRow(`codex:${id}`, "codex-auto-review", 57_144, 1_182, 297_600);
    const at = (ordinal: number, type: string, payload: object) =>
      JSON.stringify({ timestamp: "2026-11-21T00:00:00.000Z", ordinal, type, payload });
    log(`sessions/2026/11/21/rollout-2026-11-21T08-13-28-${id}.jsonl.zst`, [
      at(0, "session_meta", { id, subagent_history_start_ordinal: 5 }),
      at(3, "turn_context", { model: "codex-auto-review" }),
      at(4, "event_msg", { type: "token_count", info: { total_token_usage: usage(354_744, 297_600, 1_182), last_token_usage: usage(354_744, 297_600, 1_182) } }),
      at(8, "turn_context", { model: "codex-auto-review" }),
      at(11, "event_msg", { type: "turn_aborted" }),
    ].join("\n"), true);
    const { repairLegacyCodexTokenUsage } = await import("@/lib/providers/codex-legacy-tokens");
    expect(await repairLegacyCodexTokenUsage(root, { nowMs: Date.now() + 3_600_000 })).toMatchObject({ repaired: 1 });
    expect(rows(`codex:${id}`)).toEqual([]);
    expect(d.prepare("SELECT row_key FROM sync_deletions WHERE table_name = 'token_usage'").pluck().all())
      .toEqual([JSON.stringify([`codex:${id}`, "codex-auto-review"])]);
  });

  it("does not bring back rows purged while the repair was running", async () => {
    const { replaceLegacyCodexTokenUsage } = await import("@/lib/telemetry/store");
    const total = { model: "m", input_tokens: 5, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 };
    expect(replaceLegacyCodexTokenUsage("codex:purged-meanwhile", [total], 1_000)).toBe(0);
    expect(rows("codex:purged-meanwhile")).toEqual([]);
  });

  it("leaves rows alone when a compressed log is truncated", async () => {
    const id = "01a26884-0000-7000-8000-000000000003";
    tokenRow(`codex:${id}`, "m", 7, 7, 7);
    // Several Zstd blocks of real records, then the archive loses its last byte.
    const body = [turn("m"), ...Array.from({ length: 4000 }, (_, i) =>
      count(usage(1_000 * (i + 1), 0, i + 1), usage(1_000, 0, 1)))].join("\n");
    const zst = zstdCompressSync(Buffer.from(body));
    const rel = `sessions/2026/12/01/rollout-2026-12-01T00-00-00-${id}.jsonl.zst`;
    mkdirSync(join(root, "sessions/2026/12/01"), { recursive: true });
    writeFileSync(join(root, rel), zst.subarray(0, zst.length - 1));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { repairLegacyCodexTokenUsage } = await import("@/lib/providers/codex-legacy-tokens");
    expect(await repairLegacyCodexTokenUsage(root, { nowMs: Date.now() + 3_600_000 })).toMatchObject({ failed: 1, repaired: 0 });
    expect(rows(`codex:${id}`)).toEqual([{ model: "m", input_tokens: 7, output_tokens: 7, cache_read_tokens: 7 }]);
  });

  it("leaves a purged-and-resumed session on its post-purge baseline", async () => {
    const id = "01a26884-0000-7000-8000-000000000002";
    tokenRow(`codex:${id}`, "m", 300, 30, 0);
    const path = join(root, `sessions/2026/12/01/rollout-2026-12-01T00-00-00-${id}.jsonl`);
    log(`sessions/2026/12/01/rollout-2026-12-01T00-00-00-${id}.jsonl`,
      [turn("m"), count(usage(500, 0, 50), usage(500, 0, 50)), count(usage(800, 0, 80), usage(300, 0, 30))].join("\n"));
    d.prepare(`INSERT INTO codex_ingest (file_path, byte_offset, thread_id, last_seen_at, status, telemetry_state)
      VALUES (?, 0, ?, 1, 'done', ?)`).run(path, id, JSON.stringify({ version: 1, purgedTotals: { model: "m", input_tokens: 500 } }));
    const { repairLegacyCodexTokenUsage } = await import("@/lib/providers/codex-legacy-tokens");
    expect(await repairLegacyCodexTokenUsage(root, { nowMs: Date.now() + 3_600_000 })).toMatchObject({ purged: 1, repaired: 0 });
    expect(rows(`codex:${id}`)).toEqual([{ model: "m", input_tokens: 300, output_tokens: 30, cache_read_tokens: 0 }]);
  });

  it("leaves a log that is still being written to the watcher", async () => {
    const id = "01a26884-0000-7000-8000-000000000001";
    tokenRow(`codex:${id}`, "codex", 1, 1, 1);
    log(`sessions/2026/12/12/rollout-2026-12-12T12-00-00-${id}.jsonl`, [turn("m"), count(usage(5, 0, 1), usage(5, 0, 1))].join("\n"));
    const { repairLegacyCodexTokenUsage } = await import("@/lib/providers/codex-legacy-tokens");
    expect(await repairLegacyCodexTokenUsage(root, { nowMs: Date.now() })).toMatchObject({ live: 1, repaired: 0 });
    expect(rows(`codex:${id}`)).toEqual([{ model: "codex", input_tokens: 1, output_tokens: 1, cache_read_tokens: 1 }]);
  });
});
