import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { projectSyncDeletion, validateSyncRow, type SyncAgentRow } from "@/lib/sync/types";
import type { SyncStream } from "@/types";
import { call, sample, step, turn } from "./fixtures/rows";

const providers = ["anthropic", "openai", "xai", "google"];
const badCounts = [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "7"];
// Quota epochs are milliseconds; the wire rejects anything below 1e12.
const EPOCH = 1_800_000_000_000;
const agent: SyncAgentRow = {
  id: "a", session_id: "s", parent_agent_id: null, type: "main", subagent_type: null,
  description: "", status: "working", current_tool: null, started_at: 0, ended_at: null,
  metadata: null, created_at: 0,
};

function check(stream: SyncStream, row: object, field: string, valid: unknown[], invalid: unknown[]) {
  for (const value of valid) {
    expect(validateSyncRow(stream, { ...row, [field]: value }), `${stream}.${field} = ${JSON.stringify(value)}`).toBeNull();
  }
  for (const value of invalid) {
    expect(validateSyncRow(stream, { ...row, [field]: value }), `${stream}.${field} = ${JSON.stringify(value)}`).toBe(`invalid ${field}`);
  }
}

const recordStreams = [
  ["model_calls", "model_calls_backfill", call()],
  ["tool_steps", "tool_steps_backfill", step()],
  ["turns", "turns_backfill", turn()],
] as const;

describe("validates all telemetry wire fields before SQLite coercion", () => {
  for (const [base, alias, fixture] of recordStreams) {
    it(`accepts either origin on ${base} and only backfill on ${alias}`, () => {
      check(base, fixture, "origin", ["live", "backfill"], ["other", null]);
      check(alias, fixture, "origin", ["backfill"], ["live", "other", null]);
    });
  }

  const streams = [
    ...recordStreams.flatMap(([base, alias, row]) => [
      [base, row] as const, [alias, { ...row, origin: "backfill" }] as const,
    ]),
    ["quota_samples", sample({ observed_at: EPOCH })] as const,
  ];
  it.each(streams)("checks required fields and all providers on %s", (stream, row) => {
    expect(validateSyncRow(stream, row)).toBeNull();
    for (const bad of [null, [], "bad"]) expect(validateSyncRow(stream, bad)).toBe("row must be an object");
    for (const [field, value] of Object.entries(row)) {
      const incomplete: Record<string, unknown> = { ...row };
      delete incomplete[field];
      expect(validateSyncRow(stream, incomplete)).toBe(`invalid ${field}`);
      check(stream, row, field, [], value === null ? [false] : [false, null]);
    }
    check(stream, row, "provider", providers, ["claude", ""]);
  });

  for (const stream of ["model_calls", "model_calls_backfill"] as const) {
    const row = call({ origin: stream === "model_calls" ? "live" : "backfill", cache_write_tokens: 3, output_tokens: 3 });
    it(`checks call columns and token subsets on ${stream}`, () => {
      for (const field of ["call_id", "session_id", "agent_id", "model"]) check(stream, row, field, ["a"], [""]);
      for (const field of ["turn_id", "stop_reason", "skill", "preview", "attribution_plugin", "service_tier", "speed"])
        check(stream, row, field, [null, "reported"], [17]);
      check(stream, row, "granularity", ["call", "turn"], ["step"]);
      check(stream, row, "usage_quality", ["exact", "delta", "none"], ["estimate"]);
      check(stream, row, "latency_source", [null, "api_request", "turn_api_duration", "hook"], ["native"]);
      for (const field of ["started_at", "request_count", "cache_write_1h_tokens", "latency_ms", "context_tokens", "context_window"])
        check(stream, row, field, [null, 0, 3], badCounts);
      for (const field of ["ended_at", "updated_at", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens"])
        check(stream, row, field, [0, 2], badCounts);
      for (const [output_tokens, reasoning_tokens, reason] of [[0, 0, null], [2, 1, null], [2, 2, null], [1, 2, "invalid reasoning_tokens"]] as const)
        expect(validateSyncRow(stream, { ...row, output_tokens, reasoning_tokens })).toBe(reason);
      for (const [cache_write_tokens, cache_write_1h_tokens, reason] of [[0, null, null], [0, 0, null], [2, 1, null], [2, 2, null], [0, 1, "invalid cache_write_1h_tokens"]] as const)
        expect(validateSyncRow(stream, { ...row, cache_write_tokens, cache_write_1h_tokens })).toBe(reason);
    });

    it(`matches split model keys and validates each entry on ${stream}`, () => {
      const entry = { input: 0, output: 1, cache_read: 0, cache_write: 0, reasoning: 1 };
      const split = { b: entry, a: entry };
      const mixed = { ...row, model: "mixed:a+b", output_tokens: 2, reasoning_tokens: 2 };
      check(stream, mixed, "model_usage",
        [JSON.stringify(split), JSON.stringify({ ...split, b: { ...entry, reasoning: 0 } })],
        [null, "{", ...[{}, { a: entry }, { a: entry, c: entry }, { ...split, c: entry }, [], { ...split, b: null },
          { ...split, b: { ...entry, reasoning: 2 } }].map(value => JSON.stringify(value))]);
      for (const field of Object.keys(entry)) {
        for (const value of [...badCounts, null, undefined]) {
          check(stream, mixed, "model_usage", [], [JSON.stringify({ ...split, b: { ...entry, [field]: value } })]);
        }
      }
      check(stream, { ...mixed, model: "mixed:a" }, "model_usage", [], [JSON.stringify({ a: entry })]);
      check(stream, { ...mixed, model: "mixed:b+a" }, "model_usage", [], [JSON.stringify(split)]);
      for (const model of ["a", "unsplit"]) check(stream, { ...row, model }, "model_usage", [null], [JSON.stringify(split)]);
    });
  }

  for (const stream of ["tool_steps", "tool_steps_backfill"] as const) {
    const row = step({ origin: stream === "tool_steps" ? "live" : "backfill" });
    it(`checks tool columns on ${stream}`, () => {
      for (const field of ["step_id", "session_id", "agent_id", "tool_name"]) check(stream, row, field, ["a"], [""]);
      for (const field of ["call_id", "turn_id", "mcp_server", "skill", "child_agent_id", "input_preview", "result_preview"])
        check(stream, row, field, [null, "text"], [1]);
      for (const field of ["started_at", "ended_at", "duration_ms", "input_bytes", "result_bytes"])
        check(stream, row, field, [null, 0, 3], badCounts);
      check(stream, row, "updated_at", [0, 3], badCounts);
      check(stream, row, "duration_source", [null, "timestamps", "native", "hook"], ["clock"]);
      check(stream, row, "outcome", ["ok", "error", "cancelled", "running", "unknown"], ["idle"]);
      check(stream, row, "exit_code", [null, -1, 0, 127], [0.5, "0", Number.MAX_SAFE_INTEGER + 1]);
      check(stream, row, "files_affected", [null, "[]", '["a","b"]'], [[], "{", "null", "{}", '["a",1]']);
    });
  }

  for (const [stream, row] of streams) {
    if (!("source_ref" in row)) continue;
    it(`requires a provider-relative source reference on ${stream}`, () => {
      const ref = { path: "sessions/a.jsonl", offset: 0, line: 0 };
      check(stream, row, "source_ref", [null, JSON.stringify(ref)], ["{", "null", "[]", "{}",
        ...["", "/absolute", "../outside", "dir/../outside", "C:\\outside", "\\\\host\\file"]
          .map(path => JSON.stringify({ ...ref, path })),
        ...["offset", "line"].flatMap(field => [...badCounts, null, undefined]
          .map(value => JSON.stringify({ ...ref, [field]: value }))),
      ]);
    });
  }

  for (const stream of ["turns", "turns_backfill"] as const) {
    const row = turn({ origin: stream === "turns" ? "live" : "backfill" });
    it(`checks turn columns on ${stream}`, () => {
      for (const field of ["turn_id", "session_id", "agent_id"]) check(stream, row, field, ["a"], [""]);
      for (const field of ["started_at", "updated_at"]) check(stream, row, field, [0, 3], badCounts);
      for (const field of ["ended_at", "duration_ms", "ttft_ms", "compact_pre_tokens", "compact_post_tokens", "hook_ms", "tracker_hook_ms"])
        check(stream, row, field, [null, 0, 3], badCounts);
      check(stream, row, "outcome", ["running", "completed", "aborted", "error"], ["idle"]);
    });
  }

  it("checks quota percentages, epochs and sources", () => {
    const row = sample({ observed_at: EPOCH });
    for (const field of ["account_key", "window_key"]) check("quota_samples", row, field, ["a"], [""]);
    check("quota_samples", row, "used_percent", [0, 12.5, 100], [-0.1, 100.1, NaN, Infinity, "3"]);
    check("quota_samples", row, "resets_at", [null, EPOCH, EPOCH + 3], badCounts);
    check("quota_samples", row, "observed_at", [EPOCH, EPOCH + 3], badCounts);
    check("quota_samples", row, "thread_id", [null, "thread"], [2]);
    check("quota_samples", row, "source", ["poll", "heartbeat", "rollout", "file"], ["unknown"]);
  });

  it("accepts old agent rows and checks each optional column when supplied", () => {
    expect(validateSyncRow("agents", agent)).toBeNull();
    for (const field of ["link_parent_session_id", "link_parent_agent_id", "transcript_agent_id", "herdr_terminal", "model"])
      check("agents", agent, field, [null, "a"], [0]);
    check("agents", agent, "launch_method", [null, "agent_tool", "native_subagent", "exec_child", "herdr_child", "unknown"], ["other", 1]);
    check("agents", agent, "link_quality", [null, "exact", "strong", "guess"], ["other", 1]);
    check("agents", agent, "kind", [null, "work", "approval_review"], ["other", 1]);
  });

  it("checks deletion tables, versions and the two key components", () => {
    for (const table_name of ["token_usage", "model_calls", "tool_steps", "turns"]) {
      const first = table_name === "token_usage" ? "s" : "openai";
      const row = { table_name, row_key: JSON.stringify([first, "old"]), deleted_at: 200 };
      check("deletions", row, "table_name", [table_name], ["agents", "__proto__", null, undefined]);
      check("deletions", row, "deleted_at", [0, 200], [...badCounts, null, undefined]);
      check("deletions", row, "row_key", [row.row_key, JSON.stringify([first, "old"], null, 2)], [
        null, undefined, "{", "null", "{}", "[]", ...[[first], ["edge", first, "c"], [null, "id"],
          [first, null], [0, "id"], [first, 0], ["", "id"], [first, ""]].map(key => JSON.stringify(key)),
      ]);
      if (table_name !== "token_usage") check("deletions", row, "row_key",
        providers.map(provider => JSON.stringify([provider, "id"])), ['["session","id"]']);
    }
  });

  it("projects only public deletion fields and resolves whitespace variants to one stored tombstone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wire-tombstone-"));
    vi.stubEnv("LLM_DATA_DIR", dir);
    try {
      const { getDb } = await import("@/lib/db");
      const { applyDeletionTombstone } = await import("../store");
      const db = getDb();
      try {
        for (const [deleted_at, row_key] of [[200, '["s","old"]'], [201, '[ "s", "old" ]']] as const) {
          const row = projectSyncDeletion({ table_name: "token_usage", row_key, deleted_at, machine_id: "other" });
          expect(row).toEqual({ table_name: "token_usage", row_key: '["s","old"]', deleted_at });
          if (typeof row === "string") throw Error(row);
          applyDeletionTombstone(row.table_name, JSON.parse(row.row_key), row.deleted_at, "edge");
        }
        expect(db.prepare("SELECT machine_id,row_key,deleted_at FROM sync_deletions").all())
          .toEqual([{ machine_id: "edge", row_key: '["s","old"]', deleted_at: 201 }]);
      } finally { db.close(); }
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
