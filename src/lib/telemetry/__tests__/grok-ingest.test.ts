import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

describe("Grok step ingestion", () => {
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
