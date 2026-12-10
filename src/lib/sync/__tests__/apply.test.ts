import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { SyncBatch } from "@/lib/sync/types";

const broadcast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ws", () => ({ broadcastEvent: broadcast }));

const m = { id: "auriga-macmini", label: "Auriga Mac mini" };
const now = Date.now();
const session = { id: "shared", status: "active" as const, project: "collector", cwd: "/collector", entrypoint: "cli", provider: "anthropic" as const, started_at: now - 1000, ended_at: null, updated_at: now, metadata: null };
const agent = { id: "agent-1", session_id: "shared", parent_agent_id: null, type: "main", subagent_type: null, description: "agent", status: "working" as const, current_tool: null, started_at: now - 1000, ended_at: null, metadata: null, created_at: now - 1000 };
const event = (source_id: string) => ({ source_id, agent_id: "agent-1", session_id: "shared", provider: "anthropic" as const, event_type: "tool_call" as const, tool_name: "Read", summary: null, content: null, files_affected: null, timestamp: now });
const token = { session_id: "shared", model: "claude", provider: "anthropic" as const, input_tokens: 10, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0, cost: 1, updated_at: now };
const daily = { date: "2026-11-30", model: "claude", project: "collector", input_tokens: 10, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0, cost: 1, session_count: 1, tool_calls: 2, tool_failures: 0 };
const batch: SyncBatch = { machine_id: m.id, sessions: [session], agents: [agent], events: [event("e1"), event("e2")], token_usage: [token], daily_usage: [daily] };

let dir: string;
let db: typeof import("@/lib/db");
let applySyncBatch: typeof import("@/lib/sync/apply").applySyncBatch;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sync-apply-"));
  process.env.LLM_DATA_DIR = dir;
  vi.resetModules();
  broadcast.mockClear();
  db = await import("@/lib/db");
  ({ applySyncBatch } = await import("@/lib/sync/apply"));
});

afterEach(() => {
  db.getDb().close();
  delete process.env.LLM_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe("applySyncBatch", () => {
  it("accepts fractional epoch milliseconds and stores rounded timestamps", () => {
    const fractionalSession = { ...session, started_at: 1793321264273.25, ended_at: 1793321264273.7271, updated_at: 1793512625821.4729 };
    const fractionalAgent = { ...agent, started_at: 1793321264273.25, ended_at: 1793321264273.7271, created_at: 1793321264273.75 };
    const result = applySyncBatch(m, {
      machine_id: m.id, sessions: [fractionalSession], agents: [fractionalAgent],
      events: [{ ...event("fractional-event"), timestamp: 1793321264273.7271 }],
      token_usage: [{ ...token, updated_at: 1793512625821.4729 }],
    });
    expect(result.rejected).toEqual([]);
    expect(result.accepted).toMatchObject({ sessions: 1, agents: 1, events: 1, token_usage: 1 });
    const d = db.getDb();
    expect(d.prepare("SELECT started_at, ended_at, updated_at, typeof(ended_at) AS stored_type FROM sessions WHERE machine_id = ? AND id = ?").get(m.id, session.id))
      .toEqual({ started_at: 1793321264273, ended_at: 1793321264274, updated_at: 1793512625821, stored_type: "integer" });
    expect(d.prepare("SELECT started_at, ended_at, created_at, typeof(ended_at) AS stored_type FROM agents WHERE machine_id = ? AND id = ?").get(m.id, agent.id))
      .toEqual({ started_at: 1793321264273, ended_at: 1793321264274, created_at: 1793321264274, stored_type: "integer" });
    expect(d.prepare("SELECT timestamp, typeof(timestamp) AS stored_type FROM agent_events WHERE machine_id = ? AND source_id = ?").get(m.id, "fractional-event"))
      .toEqual({ timestamp: 1793321264274, stored_type: "integer" });
    expect(d.prepare("SELECT updated_at, typeof(updated_at) AS stored_type FROM token_usage WHERE machine_id = ? AND session_id = ?").get(m.id, session.id))
      .toEqual({ updated_at: 1793512625821, stored_type: "integer" });
  });

  it.each([NaN, Infinity, -1, "1793321264273.7271"])("rejects invalid timestamp %s", value => {
    const badTimestamp = value as number;
    const result = applySyncBatch(m, { machine_id: m.id, sessions: [
      { ...session, id: "bad-start", started_at: badTimestamp },
      { ...session, id: "bad-end", ended_at: badTimestamp },
    ], agents: [{ ...agent, ended_at: badTimestamp }] });
    expect(result.rejected).toEqual([
      { stream: "sessions", key: "bad-start", reason: "invalid started_at" },
      { stream: "sessions", key: "bad-end", reason: "invalid ended_at" },
      { stream: "agents", key: agent.id, reason: "invalid ended_at" },
    ]);
  });

  it("keeps integer-only validation for counters", () => {
    const result = applySyncBatch(m, { machine_id: m.id, token_usage: [{ ...token, input_tokens: 1.5 }] });
    expect(result.rejected).toEqual([{ stream: "token_usage", key: "shared:claude", reason: "invalid input_tokens" }]);
  });

  it("stores rows under the collector's machine id", () => {
    const result = applySyncBatch(m, batch);
    expect(db.getSession("shared", m.id)).toMatchObject({ machine_id: m.id, machine_label: m.label, project: "collector" });
    expect(db.getSessionTokenUsage("shared", m.id)).toHaveLength(1);
    expect(result.accepted).toEqual({
      sessions: 1, agents: 1, events: 2, token_usage: 1, daily_usage: 1, snapshots: 0,
      model_calls: 0, model_calls_backfill: 0, tool_steps: 0, tool_steps_backfill: 0,
      turns: 0, turns_backfill: 0, quota_samples: 0, deletions: 0,
    });
    expect(result.rejected).toEqual([]);
  });

  it("is idempotent on replay", () => {
    applySyncBatch(m, batch);
    const result = applySyncBatch(m, batch);
    expect(result.duplicates).toBe(2);
    expect((db.getDb().prepare("SELECT COUNT(*) n FROM agent_events WHERE machine_id = ?").get(m.id) as { n: number }).n).toBe(2);
    expect(db.getSessionTokenUsage("shared", m.id)[0].input_tokens).toBe(10);
  });

  it("applies agents parents-first", () => {
    const child = { ...agent, id: "child", parent_agent_id: "agent-1" };
    const result = applySyncBatch(m, { machine_id: m.id, sessions: [session], agents: [child, agent] });
    expect(result.rejected).toEqual([]);
    expect(db.getSessionAgents("shared", m.id)).toHaveLength(2);
  });

  it("keeps later agent rows after a foreign-key rejection", () => {
    const result = applySyncBatch(m, { machine_id: m.id, sessions: [session], agents: [
      { ...agent, id: "orphan", parent_agent_id: "missing" }, agent,
    ] });
    expect(result.rejected).toEqual([expect.objectContaining({ stream: "agents", key: "orphan" })]);
    expect(db.getSessionAgents("shared", m.id)).toHaveLength(1);
  });

  it("rejects bad rows without dropping good ones", () => {
    const result = applySyncBatch(m, { machine_id: m.id, token_usage: [{ ...token, input_tokens: -1 }, token] });
    expect(result.rejected).toEqual([expect.objectContaining({ stream: "token_usage" })]);
    expect(db.getSessionTokenUsage("shared", m.id)).toHaveLength(1);
  });

  it("rejects null entries in every stream and commits valid rows", () => {
    const bad = <T>(valid: T): T[] => [null as unknown as T, valid];
    const result = applySyncBatch(m, {
      machine_id: m.id,
      sessions: bad(session), agents: bad(agent), events: bad(event("valid-event")),
      token_usage: bad(token), daily_usage: bad(daily),
      snapshots: bad({ kind: "grok_sessions" as const, generated_at: now, payload: { count: 1 } }),
    });
    expect(result.accepted).toEqual({
      sessions: 1, agents: 1, events: 1, token_usage: 1, daily_usage: 1, snapshots: 1,
      model_calls: 0, model_calls_backfill: 0, tool_steps: 0, tool_steps_backfill: 0,
      turns: 0, turns_backfill: 0, quota_samples: 0, deletions: 0,
    });
    expect(result.rejected).toEqual(["sessions", "agents", "events", "token_usage", "daily_usage", "snapshots"].map(stream =>
      expect.objectContaining({ stream, key: "?", reason: expect.any(String) })
    ));
    expect(db.getSession("shared", m.id)).not.toBeNull();
    expect(db.getSessionTokenUsage("shared", m.id)).toHaveLength(1);
    expect(db.listMachineSnapshots("grok_sessions", m.id)).toHaveLength(1);
  });

  it("preserves synced daily totals when a later batch has partial raw rows", () => {
    const started = new Date();
    const date = `${started.getFullYear()}-${String(started.getMonth() + 1).padStart(2, "0")}-${String(started.getDate()).padStart(2, "0")}`;
    const sourceDaily = { ...daily, date, input_tokens: 100, output_tokens: 20 };
    applySyncBatch(m, { machine_id: m.id, daily_usage: [sourceDaily] });
    applySyncBatch(m, { machine_id: m.id, sessions: [session], token_usage: [token] });
    const stored = db.getDb().prepare("SELECT input_tokens, output_tokens FROM daily_usage WHERE machine_id = ? AND date = ? AND model = ? AND project = ?").get(m.id, date, daily.model, daily.project);
    expect(stored).toEqual({ input_tokens: 100, output_tokens: 20 });
  });

  it("does not touch local rows", () => {
    db.createSession({ ...session, project: "local" }, "anthropic");
    applySyncBatch(m, { machine_id: m.id, sessions: [session] });
    expect(db.getSession("shared", "local")?.project).toBe("local");
    expect(db.getSession("shared", m.id)?.project).toBe("collector");
  });

  it("stores snapshots and refuses oversized ones", () => {
    const result = applySyncBatch(m, { machine_id: m.id, snapshots: [
      { kind: "grok_sessions", generated_at: now, payload: { count: 1 } },
      { kind: "antigravity", generated_at: now, payload: "x".repeat(4 * 1024 * 1024) },
    ] });
    expect(db.listMachineSnapshots("grok_sessions", m.id)[0].payload).toEqual({ count: 1 });
    expect(result.rejected).toContainEqual({ stream: "snapshots", key: "antigravity", reason: "snapshot too large" });
  });

  it("stores a valid monitor_live snapshot", () => {
    const payload = { grok: { state: "ready", calls: [
      { id: "c1", sessionId: "s1", model: "grok", kind: "started", at: now },
    ] }, antigravity: null };
    const result = applySyncBatch({ id: "edge" }, {
      machine_id: "edge", snapshots: [{ kind: "monitor_live", generated_at: now, payload }],
    });
    expect(result.accepted.snapshots).toBe(1);
    expect(result.rejected).toEqual([]);
    expect(db.listMachineSnapshots("monitor_live", "edge")[0].payload).toEqual(payload);
  });

  it("rejects an invalid monitor_live payload without storing it", () => {
    const result = applySyncBatch({ id: "edge" }, {
      machine_id: "edge", snapshots: [{ kind: "monitor_live", generated_at: now, payload: { grok: null } }],
    });
    expect(result.rejected).toEqual([{ stream: "snapshots", key: "monitor_live", reason: "invalid monitor_live payload" }]);
    expect(db.listMachineSnapshots("monitor_live", "edge")).toEqual([]);
  });

  it("rejects an unserializable snapshot without losing a valid one", () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    const result = applySyncBatch(m, { machine_id: m.id, snapshots: [
      { kind: "antigravity", generated_at: now, payload: cyclic },
      { kind: "grok_sessions", generated_at: now, payload: { count: 1 } },
    ] });
    expect(result.rejected).toEqual([{ stream: "snapshots", key: "antigravity", reason: "invalid snapshot payload" }]);
    expect(db.listMachineSnapshots("grok_sessions", m.id)).toHaveLength(1);
  });

  it("broadcasts only newly inserted events", () => {
    applySyncBatch(m, batch);
    expect(broadcast).toHaveBeenCalledTimes(2);
    applySyncBatch(m, batch);
    expect(broadcast).toHaveBeenCalledTimes(2);
  });

  it("an empty batch still records the sync", () => {
    applySyncBatch(m, { machine_id: m.id });
    expect(db.listMachines()).toEqual(expect.arrayContaining([expect.objectContaining({ id: m.id, label: m.label, last_sync_at: expect.any(Number) })]));
  });
});
