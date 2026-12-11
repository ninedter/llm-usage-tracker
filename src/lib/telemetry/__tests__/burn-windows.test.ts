import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { MeasuredWindow } from "@/lib/telemetry/burn";
import type { ModelCallRow } from "@/types";
import { call, turn } from "./fixtures/rows";

const NOW = 400_000;
const RANGE = "from=0&to=1000";

let db: typeof import("@/lib/db");
let store: typeof import("@/lib/telemetry/store");
let burn: typeof import("@/lib/telemetry/burn");

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), "burn-windows-"));
  for (const [key, name] of [
    ["LLM_DATA_DIR", "data"],
    ["GROK_SESSIONS_DIR", "grok"],
    ["ANTIGRAVITY_USAGE_DIR", "agy"],
    ["CODEX_HOME", "codex"],
    ["CLAUDE_PROJECTS_DIR", "claude"],
  ] as const) {
    const dir = join(root, name);
    mkdirSync(dir);
    vi.stubEnv(key, dir);
  }
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.stubGlobal("fetch", () => {
    throw new Error("network disabled");
  });
  db = await import("@/lib/db");
  store = await import("@/lib/telemetry/store");
  burn = await import("@/lib/telemetry/burn");
});

afterAll(() => {
  db?.getDb().close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function insertRate(model: string): void {
  db.getDb().prepare(`INSERT INTO model_prices (model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok,
      cache_write_per_mtok, reasoning_per_mtok, source, as_of, updated_at)
    VALUES (?, 1, 0, 0, 0, NULL, 'synthetic test rate', '2026-12-11', ?)`).run(model, NOW);
}

function putCall(machineId: string, row: ModelCallRow): void {
  expect(store.upsertModelCall(row, machineId)).toBe(true);
}

function windowBy(windows: readonly MeasuredWindow[], account: string, key: string): MeasuredWindow {
  const found = windows.find(item => item.account_key === account && item.window_key === key);
  expect(found, `${account} ${key}`).toBeTruthy();
  return found!;
}

it("keeps account rises whole across filters and resets", async () => {
  expect(() => { void fetch("http://127.0.0.1/burn-windows"); }).toThrow(/network disabled/);

  const insertSample = db.getDb().prepare(`
    INSERT INTO quota_samples (machine_id, provider, account_key, window_key, used_percent, resets_at, observed_at, source, thread_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const samplesInArrivalOrder = [
    [100, 10, 60_000, "poll"], [200, 13, 61_000, "rollout"], [500, 1, 120_000, "poll"],
    [300, 13, 60_000, "poll"], [400, 15, 61_000, "rollout"], [600, 5, 121_000, "rollout"],
  ] as const;
  // Minute buckets in observation order: 1, 1, 1, 1, 2, 2. Arrival order is not that order.
  for (const [observedAt, usedPercent, resetsAt, source] of samplesInArrivalOrder) {
    insertSample.run(
      "obs", "openai", "acct-1", "codex:10080m", usedPercent, resetsAt, observedAt, source,
      source === "rollout" ? "thread-roll" : null,
    );
  }
  // Duplicate of the second observation, recorded by another machine.
  insertSample.run("obs-2", "openai", "acct-1", "codex:10080m", 13, 61_000, 200, "rollout", "thread-roll");
  // Endpoints outside [0, 1000) must not extend the series.
  insertSample.run("obs", "openai", "acct-1", "codex:10080m", 0, 60_000, -50, "poll", null);
  insertSample.run("obs", "openai", "acct-1", "codex:10080m", 90, 121_000, 1_000, "rollout", "thread-out");

  insertSample.run("obs", "openai", "acct-reset", "codex:10080m", 40, 60_000, 100, "poll", null);
  insertSample.run("obs", "openai", "acct-reset", "codex:10080m", 42, 120_000, 200, "poll", null);
  insertSample.run("obs", "openai", "acct-reset", "codex:10080m", 43, 121_000, 300, "poll", null);

  insertSample.run("obs", "openai", "acct-single", "codex:10080m", 8, 60_000, 150, "poll", null);
  insertSample.run("obs", "openai", "acct-flat", "codex:10080m", 20, 60_000, 100, "poll", null);
  insertSample.run("obs", "openai", "acct-flat", "codex:10080m", 20, 60_000, 250, "rollout", null);

  insertSample.run("obs", "openai", "acct-unknown", "codex:300m", 4, 60_000, 10, "poll", null);
  insertSample.run("obs", "openai", "acct-unknown", "codex:300m", 9, 60_000, 40, "poll", null);

  // Sides of a conflicting instant stay measurable; the instant itself is not a bridge.
  for (const [observedAt, usedPercent] of [[100, 10], [150, 12], [250, 30], [300, 34]] as const) {
    insertSample.run("obs", "openai", "acct-conflict", "codex:10080m", usedPercent, 60_000, observedAt, "poll", null);
  }
  insertSample.run("obs", "openai", "acct-conflict", "codex:10080m", 12, 60_000, 200, "poll", null);
  insertSample.run("obs-2", "openai", "acct-conflict", "codex:10080m", 30, 60_000, 200, "poll", null);

  insertSample.run("obs", "openai", "acct-jitter", "codex:300m", 10, 119_500, 100, "poll", null);
  insertSample.run("obs", "openai", "acct-jitter", "codex:300m", 13, 120_500, 200, "rollout", null);

  insertSample.run("obs", "anthropic", "acct-absent", "claude:5h", 5, null, 100, "poll", null);
  insertSample.run("obs", "anthropic", "acct-absent", "claude:5h", 8, null, 200, "poll", null);
  insertSample.run("obs", "anthropic", "acct-absent", "claude:5h", 8, null, 300, "poll", null);
  insertSample.run("obs", "anthropic", "acct-mixed", "claude:5h", 10, 60_000, 100, "poll", null);
  insertSample.run("obs", "anthropic", "acct-mixed", "claude:5h", 15, null, 200, "poll", null);

  // Same observation times and the same reset. Stored keys are the SHA-256 prefixes, not rehashed.
  const grokReset = 240_000;
  insertSample.run("obs", "xai", "259a048cadab", "grok:weekly", 2, grokReset, 700, "file", null);
  insertSample.run("obs", "xai", "259a048cadab", "grok:weekly", 5, grokReset, 800, "file", null);
  insertSample.run("obs", "xai", "5e1609025d5c", "grok:weekly", 40, grokReset, 700, "file", null);
  insertSample.run("obs", "xai", "5e1609025d5c", "grok:weekly", 41, grokReset, 800, "file", null);

  // Ends after the query, so the ranking predicate drops it, and the rise still sees it.
  insertSample.run("obs", "google", "acct-late", "antigravity:gemini-weekly", 1, 60_000, 900, "file", null);
  insertSample.run("obs", "google", "acct-late", "antigravity:gemini-weekly", 6, 60_000, 980, "file", null);

  insertRate("priced-openai");
  insertRate("priced-xai");
  putCall("A", call({
    provider: "openai", call_id: "a-outside", session_id: "s-a", agent_id: "a", model: "priced-openai",
    started_at: 210, ended_at: 280, input_tokens: 1_000_000, updated_at: NOW,
  }));
  putCall("B", call({
    provider: "openai", call_id: "b-overlap", session_id: "s-b", agent_id: "b", model: "priced-openai",
    started_at: 290, ended_at: 410, input_tokens: 1_000_000, updated_at: NOW,
  }));
  putCall("B", call({
    provider: "xai", call_id: "b-xai", session_id: "s-x", agent_id: "bx", model: "priced-xai",
    started_at: 610, ended_at: 690, input_tokens: 1_000_000, updated_at: NOW,
  }));
  putCall("Z", call({
    provider: "google", call_id: "unknown-start", session_id: "missing-session", agent_id: "ghost",
    turn_id: null, started_at: null, ended_at: 30, model: "no-price", updated_at: NOW,
  }));
  putCall("Z", call({
    provider: "google", call_id: "late-call", session_id: "missing-session", agent_id: "ghost",
    started_at: 910, ended_at: 5_000, model: "no-price", updated_at: NOW,
  }));

  const route = await import("@/app/api/analytics/burn/route");
  const get = (query: string) => route.GET(new NextRequest(`http://localhost/api/analytics/burn?${query}`));
  const allResponse = await get(`${RANGE}&group=provider`);
  const filteredResponse = await get(`${RANGE}&group=provider&machine=A`);
  const xaiResponse = await get(`${RANGE}&group=provider&provider=xai`);
  const invalidProvider = await get(`${RANGE}&group=provider&provider=nope`);
  const invalidRange = await get("from=1000&to=1000&group=provider");
  const invalidGroup = await get(`${RANGE}&group=rank`);
  const invalidMachine = await get(`${RANGE}&machine=bad%2Fid`);

  expect(allResponse.status).toBe(200);
  expect(filteredResponse.status).toBe(200);
  const all = (await allResponse.json()).data;
  const filtered = (await filteredResponse.json()).data;
  const xaiData = (await xaiResponse.json()).data;
  const accountWindow = windowBy(all.windows, "acct-1", "codex:10080m");
  const positiveResetWindow = windowBy(all.windows, "acct-reset", "codex:10080m");
  const singleton = windowBy(all.windows, "acct-single", "codex:10080m");
  const observedFlat = windowBy(all.windows, "acct-flat", "codex:10080m");
  const unknownStart = windowBy(all.windows, "acct-unknown", "codex:300m");
  const conflictWindow = windowBy(all.windows, "acct-conflict", "codex:10080m");
  const jitterWindow = windowBy(all.windows, "acct-jitter", "codex:300m");
  const absentResets = windowBy(all.windows, "acct-absent", "claude:5h");
  const mixedReset = windowBy(all.windows, "acct-mixed", "claude:5h");
  const lateWindow = windowBy(all.windows, "acct-late", "antigravity:gemini-weekly");

  expect(accountWindow.ticks.map(tick => [tick.observed_at, tick.used_percent])).toEqual([[200, 13], [400, 15], [600, 5]]);
  expect(positiveResetWindow.rise_points).toBe(1);
  expect(jitterWindow).toMatchObject({
    rise_points: 3, unattributed_min_points: 3, ticks: [{ observed_at: 200, used_percent: 13, thread_id: null }],
  });
  expect(accountWindow).toMatchObject({
    rise_points: 9, unattributed_min_points: 7, unattributed_label: "at least 7 points unattributed",
    label: "measured, whole account",
  });
  expect(filtered.windows).toEqual(all.windows);
  expect(filtered.rows).not.toEqual(all.rows);
  expect(all.rows.map((row: { key: string[] }) => row.key)).toEqual([["openai"], ["xai"]]);
  expect(filtered.rows.map((row: { key: string[] }) => row.key)).toEqual([["openai"]]);
  expect([singleton.rise_points, observedFlat.rise_points]).toEqual([null, 0]);
  expect(singleton.unattributed_min_points).toBeNull();
  expect(observedFlat).toMatchObject({ unattributed_min_points: 0, unattributed_label: null, ticks: [] });
  expect(unknownStart.unattributed_min_points).toBe(0);
  expect(conflictWindow.rise_points).toBe(6);
  expect(absentResets.rise_points).toBe(3);
  expect(mixedReset.rise_points).toBeNull();
  expect(lateWindow).toMatchObject({ rise_points: 5, unattributed_min_points: 0 });
  expect(burn.selectBurnCalls({ from: 0, to: 1_000 }).some(row => row.call_id === "late-call")).toBe(false);
  expect(accountWindow.ticks.every(tick => !("agent_id" in tick || "allocated_points" in tick))).toBe(true);
  expect(invalidRange.status).toBe(400);
  expect(invalidProvider.status).toBe(400);
  expect(await invalidProvider.json()).toMatchObject({ success: false, error: { code: "INVALID_INPUT" } });
  expect(invalidGroup.status).toBe(400);
  expect(await invalidGroup.json()).toMatchObject({ success: false, error: { code: "INVALID_INPUT" } });
  expect(invalidMachine.status).toBe(400);
  expect(await invalidMachine.json()).toMatchObject({ success: false, error: { code: "INVALID_MACHINE" } });
  expect(xaiResponse.status).toBe(200);
  expect(xaiData.rows.map((row: { key: string[] }) => row.key)).toEqual([["xai"]]);
  expect(xaiData.windows.map((item: MeasuredWindow) => [item.provider, item.account_key, item.window_key, item.rise_points]).sort()).toEqual([
    ["xai", "259a048cadab", "grok:weekly", 3], ["xai", "5e1609025d5c", "grok:weekly", 1],
  ]);

  for (const provider of ["anthropic", "openai", "xai", "google"] as const) {
    const response = await get(`${RANGE}&group=provider&provider=${provider}`);
    expect(response.status, provider).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data.windows.every((item: MeasuredWindow) => item.provider === provider)).toBe(true);
  }
  const unscoped = await get(`${RANGE}&group=provider&provider=all`);
  expect(unscoped.status).toBe(200);
  expect((await unscoped.json()).data.windows).toEqual(all.windows);
  const emptyProvider = await get(`${RANGE}&group=provider&provider=`);
  expect(emptyProvider.status).toBe(200);
  expect((await emptyProvider.json()).data.windows).toEqual(all.windows);

  expect(burn.readBurnQuery(new URL("http://localhost/api/analytics/burn"))).toMatchObject({
    from: 0, to: NOW, group: "agent",
  });
  expect(burn.openTurnBound({ status: "completed", ended_at: 150, updated_at: 350 }, NOW)).toEqual({
    status: "ended", ended_at: 150, outcome: null,
  });
  expect(burn.openTurnBound({ status: "active", ended_at: null, updated_at: 150 }, NOW)).toEqual({
    status: "ended", ended_at: 150, outcome: null,
  });
  expect(burn.openTurnBound({ status: "active", ended_at: null, updated_at: NOW }, NOW)).toEqual({
    status: "running", ended_at: null, outcome: "running",
  });

  const openCases = [
    { status: "completed", ended_at: 150, updated_at: 350 },
    { status: "active", ended_at: null, updated_at: 150 },
    { status: "active", ended_at: null, updated_at: NOW },
  ] as const;
  const openWindows: MeasuredWindow[] = [];
  for (const session of openCases) openWindows.push(await measureOpenTurn(session));
  const [completedWindow, staleWindow, freshWindow] = openWindows;
  expect([completedWindow, staleWindow, freshWindow].map(item => [item.rise_points, item.unattributed_min_points])).toEqual([
    [8, 5], [8, 5], [8, 0],
  ]);
});

it("reads only spans that can overlap the burn window", async () => {
  const from = 1_000;
  const to = 2_000;
  const root = mkdtempSync(join(tmpdir(), "burn-span-bound-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  vi.stubEnv("LLM_DATA_DIR", dataDir);
  vi.resetModules();
  const freshDb = await import("@/lib/db");
  const freshStore = await import("@/lib/telemetry/store");
  const freshBurn = await import("@/lib/telemetry/burn");
  const seen: { sql: string; args: unknown[]; ended: number[] }[] = [];
  try {
    freshDb.getDb().prepare(`
      INSERT INTO sessions (machine_id, id, status, project, cwd, entrypoint, provider, started_at, ended_at, updated_at)
      VALUES ('A', 'sess-run', 'active', 'fixture', '/fixture', 'cli', 'openai', 50, NULL, ?)
    `).run(NOW);
    expect(freshStore.upsertTurn(turn({
      provider: "openai", turn_id: "sess-run:t", session_id: "sess-run", agent_id: "agent-run",
      started_at: 40, ended_at: null, outcome: "running", updated_at: NOW,
    }), "A")).toBe(true);
    // Call ended before `from`. The turn is still running, so the span stays open across the window.
    expect(freshStore.upsertModelCall(call({
      provider: "openai", call_id: "running-old", session_id: "sess-run", agent_id: "agent-run",
      turn_id: "sess-run:t", started_at: 50, ended_at: 200, model: "priced-openai", updated_at: NOW,
    }), "A")).toBe(true);
    // Closed calls. `ended_at <= from` cannot overlap [from, to) and must not be read.
    expect(freshStore.upsertModelCall(call({
      provider: "openai", call_id: "closed-before", session_id: "s-before", agent_id: "a-before",
      turn_id: null, started_at: 10, ended_at: 100, model: "priced-openai", updated_at: NOW,
    }), "A")).toBe(true);
    expect(freshStore.upsertModelCall(call({
      provider: "openai", call_id: "closed-at-from", session_id: "s-at", agent_id: "a-at",
      turn_id: null, started_at: 20, ended_at: from, model: "priced-openai", updated_at: NOW,
    }), "A")).toBe(true);
    // Running outcome is not enough: a stored turn end drops the second clause.
    expect(freshStore.upsertTurn(turn({
      provider: "openai", turn_id: "sess-ended:t", session_id: "sess-ended", agent_id: "agent-ended",
      started_at: 30, ended_at: 900, outcome: "running", updated_at: NOW,
    }), "A")).toBe(true);
    expect(freshStore.upsertModelCall(call({
      provider: "openai", call_id: "running-but-ended", session_id: "sess-ended", agent_id: "agent-ended",
      turn_id: "sess-ended:t", started_at: 30, ended_at: 300, model: "priced-openai", updated_at: NOW,
    }), "A")).toBe(true);
    expect(freshStore.upsertModelCall(call({
      provider: "openai", call_id: "closed-after", session_id: "s-after", agent_id: "a-after",
      turn_id: null, started_at: 1_600, ended_at: 1_800, model: "priced-openai", updated_at: NOW,
    }), "A")).toBe(true);

    const database = freshDb.getDb();
    const prepare = database.prepare.bind(database);
    database.prepare = ((sql: string) => {
      const stmt = prepare(sql);
      if (!sql.includes("FROM model_calls c")) return stmt;
      const all = stmt.all.bind(stmt);
      stmt.all = (...args: unknown[]) => {
        const rows = all(...args) as { call_ended_at: number }[];
        seen.push({ sql, args, ended: rows.map(row => row.call_ended_at) });
        return rows;
      };
      return stmt;
    }) as typeof database.prepare;

    const insertSample = database.prepare(`
      INSERT INTO quota_samples (machine_id, provider, account_key, window_key, used_percent, resets_at, observed_at, source, thread_id)
      VALUES ('obs', 'openai', 'acct-span', 'codex:10080m', ?, ?, ?, 'poll', NULL)
    `);
    insertSample.run(10, 500_000, 1_100);
    insertSample.run(16, 500_000, 1_400);

    const measured = windowBy(freshBurn.measureWindows({ from, to }), "acct-span", "codex:10080m");
    expect(measured).toMatchObject({ rise_points: 6, unattributed_min_points: 0 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.sql).toContain("c.ended_at > ?");
    expect(seen[0]?.sql).toContain("t.outcome = 'running' AND t.ended_at IS NULL");
    expect(seen[0]?.args).toEqual([from]);
    expect([...(seen[0]?.ended ?? [])].sort((left, right) => left - right)).toEqual([200, 1_800]);
  } finally {
    freshDb.getDb().close();
  }
});

async function measureOpenTurn(session: { status: string; ended_at: number | null; updated_at: number }): Promise<MeasuredWindow> {
  const root = mkdtempSync(join(tmpdir(), "burn-open-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  vi.stubEnv("LLM_DATA_DIR", dataDir);
  vi.resetModules();
  const freshDb = await import("@/lib/db");
  const freshStore = await import("@/lib/telemetry/store");
  const freshBurn = await import("@/lib/telemetry/burn");
  try {
    freshDb.getDb().prepare(`
      INSERT INTO sessions (machine_id, id, status, project, cwd, entrypoint, provider, started_at, ended_at, updated_at)
      VALUES ('A', 'sess-open', ?, 'fixture', '/fixture', 'cli', 'openai', 250, ?, ?)
    `).run(session.status, session.ended_at, session.updated_at);
    expect(freshStore.upsertTurn(turn({
      provider: "openai", turn_id: "sess-open:t", session_id: "sess-open", agent_id: "agent-open",
      started_at: 50, ended_at: null, outcome: "running", updated_at: NOW,
    }), "A")).toBe(true);
    // started_at is missing and ended_at is a decoy past the session bound.
    expect(freshStore.upsertModelCall(call({
      provider: "openai", call_id: "open-call", session_id: "sess-open", agent_id: "agent-open",
      turn_id: "sess-open:t", started_at: null, ended_at: 280, model: "priced-openai", updated_at: NOW,
    }), "A")).toBe(true);
    const insertSample = freshDb.getDb().prepare(`
      INSERT INTO quota_samples (machine_id, provider, account_key, window_key, used_percent, resets_at, observed_at, source, thread_id)
      VALUES ('obs', 'openai', 'acct-open', 'codex:10080m', ?, ?, ?, 'poll', NULL)
    `);
    insertSample.run(10, 500_000, 100);
    insertSample.run(13, 500_000, 200);
    insertSample.run(18, 500_000, 300);
    const windows = freshBurn.measureWindows({ from: 0, to: 1_000 });
    return windowBy(windows, "acct-open", "codex:10080m");
  } finally {
    freshDb.getDb().close();
  }
}
