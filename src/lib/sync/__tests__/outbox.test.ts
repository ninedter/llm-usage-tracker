import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { call, sample, step, turn } from "@/lib/telemetry/__tests__/fixtures/rows";
import type { RowOrigin } from "@/types";

let store: typeof import("@/lib/telemetry/store");
let dir: string;
let db: typeof import("@/lib/db");
let outbox: typeof import("@/lib/sync/outbox");

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sync-outbox-"));
  process.env.LLM_DATA_DIR = dir;
  delete process.env.HUB_URL;
  delete process.env.MACHINE_ID;
  process.env.GROK_SESSIONS_DIR = join(dir, "grok");
  vi.resetModules();
  db = await import("@/lib/db");
  outbox = await import("@/lib/sync/outbox");
  store = await import("@/lib/telemetry/store");
});

afterEach(() => {
  db.getDb().close();
  delete process.env.LLM_DATA_DIR;
  delete process.env.HUB_URL;
  delete process.env.MACHINE_ID;
  delete process.env.GROK_SESSIONS_DIR;
  rmSync(dir, { recursive: true, force: true });
});

function session(id: string, machineId = "local") {
  db.getDb().prepare("INSERT INTO sessions (id, machine_id, started_at, updated_at) VALUES (?, ?, 1, 1)").run(id, machineId);
}

function agent(id: string, parent: string | null = null, machineId = "local") {
  db.getDb().prepare("INSERT INTO agents (id, machine_id, session_id, parent_agent_id, started_at, created_at) VALUES (?, ?, 's', ?, 1, 1)").run(id, machineId, parent);
}

function event(sourceId: string | null, machineId = "local") {
  db.getDb().prepare("INSERT INTO agent_events (agent_id, session_id, machine_id, source_id, event_type, timestamp, created_at) VALUES ('a', 's', ?, ?, 'tool_call', 1, 1)").run(machineId, sourceId);
}

async function restart() {
  db.getDb().close();
  vi.resetModules();
  db = await import("@/lib/db");
  outbox = await import("@/lib/sync/outbox");
  store = await import("@/lib/telemetry/store");
}

function grokHook() {
  const path = join(dir, "grok", "project", "hook-copy");
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "events.jsonl"), "{}\n");
}

const initial = { seq: -1, rowid: 0 };

describe("collector outbox", () => {
  it("acknowledges live and backfill cursors independently", async () => {
    const liveRow = call({ call_id: "live", request_count: 2, cache_write_1h_tokens: 0,
      attribution_plugin: "demo", service_tier: "standard", speed: "fast" });
    const historyRow = call({ call_id: "history", origin: "backfill", request_count: 3, model: "mixed:a+b",
      model_usage: JSON.stringify(Object.fromEntries(["a", "b"].map(model =>
        [model, { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 }]))) });
    store.upsertModelCall(historyRow);
    store.upsertModelCall(liveRow);
    const live = outbox.readOutboxPage(1, ["model_calls"]);
    expect(live.batch.model_calls?.map(row => row.call_id)).toEqual(["live"]);
    expect(live.batch.model_calls).toEqual([liveRow]);
    expect(Object.keys(live.next)).toEqual(["model_calls"]);
    expect(outbox.readOutboxPage(1, ["model_calls_backfill", "model_calls"])).toEqual(live);
    outbox.commitOutboxPage(live);
    expect(db.getSyncCursor("model_calls_backfill")).toEqual(initial);
    await restart();
    const history = outbox.readOutboxPage(1, ["model_calls_backfill"]);
    expect(history.batch.model_calls).toEqual([historyRow]);
    expect(history.batch).not.toHaveProperty("model_calls_backfill");
    outbox.commitOutboxPage(history);
    expect(db.getSyncCursor("model_calls")).toEqual(live.next.model_calls);
    expect(db.getSyncCursor("model_calls_backfill")).toEqual(history.next.model_calls_backfill);
  });

  it.each(["model_calls", "tool_steps", "turns"] as const)(
    "resumes tied %s rows by origin and acknowledges filtered candidates", async table => {
      grokHook();
      const addSession = db.getDb().prepare("INSERT INTO sessions (id, provider, started_at, updated_at) VALUES (?, ?, 1, 1)");
      addSession.run("hook-copy", "anthropic");
      addSession.run("canonical-grok", "xai");
      const history = `${table}_backfill` as const;
      const seed = (id: string, origin: RowOrigin, sessionId: string, machineId = "local") => {
        const common = { origin, session_id: sessionId, provider: id === "canonical" ? "xai" as const : "anthropic" as const };
        if (table === "model_calls") store.upsertModelCall(call({ ...common, call_id: id }), machineId);
        if (table === "tool_steps") store.upsertToolStep(step({ ...common, step_id: id }), machineId);
        if (table === "turns") store.upsertTurn(turn({ ...common, turn_id: id }), machineId);
      };
      for (const origin of ["backfill", "live"] as const) {
        seed(`hidden-${origin}`, origin, "hook-copy");
        seed(`visible-${origin}`, origin, "normal");
        seed(`remote-${origin}`, origin, "normal", "remote");
      }
      seed("canonical", "live", "canonical-grok");
      db.getDb().prepare(`UPDATE ${table} SET sync_seq = 0`).run();
      for (const stream of [table, history]) {
        const filtered = outbox.readOutboxPage(1, [stream]);
        expect(filtered.batch[table]).toEqual([]);
        expect(filtered.more).toBe(true);
        expect(filtered.next[stream]).toMatchObject({ seq: 0 });
        expect(outbox.readOutboxPage(1, [stream])).toEqual(filtered);
        const visible = outbox.readOutboxPage(1, [stream], filtered.next);
        expect(visible.batch[table]).toMatchObject([{ session_id: "normal", origin: stream === table ? "live" : "backfill" }]);
        expect(visible.next[stream]!.rowid).toBeGreaterThan(filtered.next[stream]!.rowid);
        expect(db.getSyncCursor(stream)).toEqual(initial);
        outbox.commitOutboxPage(filtered);
        await restart();
        expect(outbox.readOutboxPage(1, [stream])).toEqual(visible);
        outbox.commitOutboxPage(visible);
      }
      const last = outbox.readOutboxPage(2, [history, table]);
      expect(last.batch[table]).toMatchObject([{ provider: "xai", session_id: "canonical-grok" }]);
      expect(last.more).toBe(false);
    });

  it("shares remaining wire capacity with history for each twin", () => {
    for (const [origin, ids] of [["live", ["l"]], ["backfill", ["a", "b"]]] as const) {
      for (const id of ids) {
        store.upsertModelCall(call({ origin, call_id: id }));
        store.upsertToolStep(step({ origin, step_id: id }));
        store.upsertTurn(turn({ origin, turn_id: id }));
      }
    }
    const monitor = outbox.readOutboxPage(2, outbox.MONITOR_STREAMS);
    expect(Object.keys(monitor.next).sort()).toEqual(["model_calls", "tool_steps", "turns"]);
    expect(monitor.more).toBe(false);
    const first = outbox.readOutboxPage(2);
    for (const table of ["model_calls", "tool_steps", "turns"] as const) {
      expect(first.batch[table]?.map(row => row.origin)).toEqual(["live", "backfill"]);
    }
    expect(first.more).toBe(true);
    outbox.commitOutboxPage(first);
    const second = outbox.readOutboxPage(2);
    expect(second.batch.model_calls).toEqual([call({ origin: "backfill", call_id: "b" })]);
    expect(second.batch.tool_steps).toEqual([step({ origin: "backfill", step_id: "b" })]);
    expect(second.batch.turns).toEqual([turn({ origin: "backfill", turn_id: "b" })]);
    expect(second.more).toBe(false);
  });

  it("pages only collector quota observations across acknowledgements and restarts", async () => {
    const insert = db.getDb().prepare(`INSERT INTO quota_samples
      (machine_id, provider, account_key, window_key, observed_at, resets_at, used_percent, source, thread_id)
      VALUES (?, @provider, @account_key, @window_key, @observed_at, @resets_at, @used_percent, @source, @thread_id)`);
    const file = sample({ observed_at: 3, source: "file" });
    const rollout = sample({ observed_at: 4 });
    for (const row of [sample({ observed_at: 1, source: "poll" }), sample({ observed_at: 2, source: "heartbeat" }), file, rollout]) {
      insert.run("local", row);
    }
    insert.run("remote", file);
    db.getDb().prepare("UPDATE quota_samples SET sync_seq = 0").run();
    expect(outbox.readOutboxPage(1, outbox.MONITOR_STREAMS).more).toBe(false);
    for (const expected of [[], [], [file], [rollout]]) {
      const page = outbox.readOutboxPage(1, ["quota_samples"]);
      expect(page.batch.quota_samples).toEqual(expected);
      expect(page.next.quota_samples!.seq).toBe(0);
      expect(outbox.readOutboxPage(1, ["quota_samples"])).toEqual(page);
      const next = outbox.readOutboxPage(1, ["quota_samples"], page.next);
      outbox.commitOutboxPage(page);
      await restart();
      expect(outbox.readOutboxPage(1, ["quota_samples"])).toEqual(next);
    }
    expect(outbox.readOutboxPage(1).more).toBe(false);
  });

  it("sends tied local deletions on monitor and full pages with a durable cursor", async () => {
    const insert = db.getDb().prepare("INSERT INTO sync_deletions (machine_id, table_name, row_key, deleted_at) VALUES (?, 'turns', ?, 20)");
    const expected = ["a", "b"].map(id => ({ table_name: "turns", row_key: JSON.stringify(["openai", id]), deleted_at: 20 }));
    const rowids = expected.map(row => Number(insert.run("local", row.row_key).lastInsertRowid));
    insert.run("remote", expected[0].row_key);
    db.getDb().prepare("UPDATE sync_deletions SET sync_seq = 0").run();
    for (const [index, row] of expected.entries()) {
      const page = outbox.readOutboxPage(1, ["deletions"]);
      expect(page.batch.deletions).toEqual([row]);
      expect(page.next).toEqual({ deletions: { seq: 0, rowid: rowids[index] } });
      for (const streams of [outbox.MONITOR_STREAMS, outbox.ALL_SYNC_STREAMS]) {
        const retry = outbox.readOutboxPage(1, streams);
        expect(retry.batch.deletions).toEqual([row]);
        expect(retry.next).toEqual(page.next);
      }
      const advanced = outbox.readOutboxPage(1, ["deletions"], page.next);
      expect(advanced.batch.deletions).toEqual(expected.slice(index + 1));
      expect(db.getSyncCursor("deletions")).toEqual(index ? { seq: 0, rowid: rowids[0] } : initial);
      outbox.commitOutboxPage(page);
      await restart();
      expect(db.getSyncCursor("deletions")).toEqual(page.next.deletions);
      expect(db.getSyncCursor("turns")).toEqual(initial);
    }
    expect(outbox.readOutboxPage(1).more).toBe(false);
  });

  it("remembers an excluded deletion after restart and forwards canonical Grok deletions", async () => {
    grokHook();
    for (const provider of ["anthropic", "xai"] as const) {
      store.upsertModelCall(call({ provider, session_id: "hook-copy" }));
      store.deleteSyncedRows("model_calls", [[provider, "c"]]);
    }
    rmSync(join(dir, "grok"), { recursive: true });
    await restart();
    const hidden = outbox.readOutboxPage(1, ["deletions"]);
    expect(hidden.batch.deletions).toEqual([]);
    expect(hidden.next.deletions).toBeDefined();
    outbox.commitOutboxPage(hidden);
    const visible = outbox.readOutboxPage(2, ["deletions"]);
    expect(visible.batch.deletions).toEqual([{ table_name: "model_calls", row_key: '["xai","c"]', deleted_at: expect.any(Number) }]);
    expect(visible.more).toBe(false);
  });

  it("expires live and historical previews at read time using one page cutoff", ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(100);
    const now = 30 * 86_400_000 + 100;
    for (const origin of ["live", "backfill"] as const) {
      store.upsertModelCall(call({ origin, call_id: origin, ended_at: 100, preview: "reply" }));
      for (const [i, timestamps] of [{ ended_at: 100, started_at: 1 }, { started_at: 100 }, { updated_at: 100 }].entries()) {
        store.upsertToolStep(step({ origin, step_id: origin + i, ...timestamps, input_preview: "input", result_preview: "result" }));
      }
    }
    for (const [time, expired] of [[now, false], [now + 1, true]] as const) {
      const page = outbox.readOutboxPage(10, outbox.ALL_SYNC_STREAMS, {}, time);
      expect(page.batch.model_calls?.map(row => row.preview)).toEqual(Array(2).fill(expired ? null : "reply"));
      expect(page.batch.tool_steps?.map(row => [row.input_preview, row.result_preview]))
        .toEqual(Array(6).fill(expired ? [null, null] : ["input", "result"]));
    }
  });

  it("preserves the eight agent fields on repeated parent rows", () => {
    session("s");
    agent("parent");
    const fields = { launch_method: "agent_tool", link_quality: "exact", link_parent_session_id: "s",
      link_parent_agent_id: "grandparent", transcript_agent_id: "t", herdr_terminal: "term", model: "m", kind: "worker" };
    db.getDb().prepare(`UPDATE agents SET ${Object.keys(fields).map(key => `${key} = @${key}`).join(", ")} WHERE id = 'parent'`).run(fields);
    const first = outbox.readOutboxPage();
    expect(first.batch.agents?.[0]).toMatchObject(fields);
    outbox.commitOutboxPage(first);
    agent("child", "parent");
    expect(outbox.readOutboxPage().batch.agents?.[1]).toMatchObject(fields);
  });
  it("reads only the Monitor streams when asked, and leaves other cursors alone", () => {
    session("s");
    agent("a");
    event("e");
    db.getDb().prepare("INSERT INTO token_usage (session_id, model, updated_at) VALUES ('s', 'model', 1)").run();
    db.getDb().prepare("INSERT INTO daily_usage (date, model) VALUES ('2026-11-30', 'model')").run();

    const prepare = vi.spyOn(db.getDb(), "prepare");
    const page = outbox.readOutboxPage(500, outbox.MONITOR_STREAMS);
    const queries = prepare.mock.calls.map(([sql]) => String(sql)).join("\n");
    prepare.mockRestore();
    expect(queries).not.toMatch(/FROM token_usage\b/i);
    expect(queries).not.toMatch(/FROM daily_usage\b/i);
    expect(page.batch.sessions).toHaveLength(1);
    expect(page.batch.agents).toHaveLength(1);
    expect(page.batch.events).toHaveLength(1);
    expect(page.batch.token_usage).toEqual([]);
    expect(page.batch.daily_usage).toEqual([]);
    expect(Object.keys(page.next).sort()).toEqual(["agents", "events", "sessions"]);
    outbox.commitOutboxPage(page);
    expect(db.getSyncCursor("token_usage")).toEqual({ seq: -1, rowid: 0 });
    expect(db.getSyncCursor("daily_usage")).toEqual({ seq: -1, rowid: 0 });

    const full = outbox.readOutboxPage(500);
    expect(full.batch.token_usage).toHaveLength(1);
    expect(full.batch.daily_usage).toHaveLength(1);
    expect(full.batch.sessions).toEqual([]);
    expect(full.batch.agents).toEqual([]);
    expect(full.batch.events).toEqual([]);
  });

  it("ignores unselected streams when deciding whether more rows remain", () => {
    db.getDb().prepare("INSERT INTO token_usage (session_id, model, updated_at) VALUES ('s', 'model', 1)").run();
    expect(outbox.readOutboxPage(1, outbox.MONITOR_STREAMS).more).toBe(false);
  });

  it("uses a temporary cursor override without changing durable or default reads", () => {
    session("first");
    session("second");
    const first = outbox.readOutboxPage(1, outbox.MONITOR_STREAMS);
    const advanced = outbox.readOutboxPage(1, outbox.MONITOR_STREAMS, first.next);
    expect(first.batch.sessions?.map(row => row.id)).toEqual(["first"]);
    expect(advanced.batch.sessions?.map(row => row.id)).toEqual(["second"]);
    expect(db.getSyncCursor("sessions")).toEqual({ seq: -1, rowid: 0 });
    expect(outbox.readOutboxPage(1, outbox.MONITOR_STREAMS).batch.sessions?.map(row => row.id)).toEqual(["first"]);
  });

  it("indexes the keyset columns", () => {
    const names = db.getDb().prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[];
    expect(names.map(row => row.name)).toEqual(expect.arrayContaining([
      "idx_sessions_sync", "idx_agents_sync", "idx_token_usage_sync", "idx_daily_usage_sync",
    ]));
  });

  it("seeks through the sync index for every keyed stream", () => {
    for (const table of ["sessions", "agents", "token_usage", "daily_usage"]) {
      const plan = db.getDb().prepare(`
        EXPLAIN QUERY PLAN SELECT rowid FROM ${table}
        WHERE machine_id = ? AND sync_seq >= ? AND (sync_seq > ? OR rowid > ?)
        ORDER BY sync_seq, rowid LIMIT ?
      `).all("local", 0, 0, 0, 500) as { detail: string }[];
      expect(plan.map(row => row.detail).join("\n")).toContain(`idx_${table}_sync`);
      expect(plan.map(row => row.detail).join("\n")).toContain("sync_seq>?");
    }
  });

  it("seeks by machine, origin and sequence past 100,000 earlier backfill rows", () => {
    db.getDb().exec(`WITH RECURSIVE history(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM history WHERE i<100000)
      INSERT INTO model_calls (provider, call_id, session_id, agent_id, model, ended_at, origin, row_hash, updated_at)
      SELECT 'openai', 'h' || i, 's', 'a', 'm', 1, 'backfill', 'hash', 1 FROM history`);
    store.upsertModelCall(call());
    const prepare = vi.spyOn(db.getDb(), "prepare");
    const page = outbox.readOutboxPage(1, ["model_calls", "tool_steps", "turns"]);
    const queries = prepare.mock.calls.map(([sql]) => String(sql));
    prepare.mockRestore();
    expect(page.batch.model_calls).toEqual([call()]);
    for (const table of ["model_calls", "tool_steps", "turns"]) {
      const sql = queries.find(query => new RegExp(`FROM ${table}\\b`).test(query));
      expect(sql).toBeDefined();
      const plan = db.getDb().prepare("EXPLAIN QUERY PLAN " + sql)
        .all({ machineId: "local", origin: "live", seq: -1, rowid: 0, limit: 1, cutoff: 0 }) as { detail: string }[];
      const detail = plan.map(row => row.detail).join("\n");
      expect(detail).toMatch(/SEARCH .*machine_id=\? AND origin=\? AND sync_seq>\?/);
      expect(detail).not.toMatch(/TEMP B-TREE/);
    }
  });

  it("keeps the Grok hook-session exclusion for a Monitor-only page", () => {
    const grokDir = join(dir, "grok", "project", "grok-hook");
    mkdirSync(grokDir, { recursive: true });
    writeFileSync(join(grokDir, "events.jsonl"), "{}\n");
    for (const id of ["grok-hook", "claude"]) {
      db.getDb().prepare("INSERT INTO sessions (id, provider, started_at, updated_at) VALUES (?, 'anthropic', 1, 1)").run(id);
      db.getDb().prepare("INSERT INTO agents (id, session_id, started_at, created_at) VALUES (?, ?, 1, 1)").run(`${id}-agent`, id);
      db.getDb().prepare("INSERT INTO agent_events (agent_id, session_id, source_id, event_type, timestamp, created_at) VALUES (?, ?, ?, 'tool_call', 1, 1)").run(`${id}-agent`, id, `${id}-event`);
    }

    const seen = { sessions: [] as string[], agents: [] as string[], events: [] as string[] };
    for (let i = 0; i < 3; i++) {
      const page = outbox.readOutboxPage(1, outbox.MONITOR_STREAMS);
      seen.sessions.push(...(page.batch.sessions ?? []).map(row => row.id));
      seen.agents.push(...(page.batch.agents ?? []).map(row => row.id));
      seen.events.push(...(page.batch.events ?? []).map(row => row.source_id));
      outbox.commitOutboxPage(page);
    }
    expect(seen).toEqual({ sessions: ["claude"], agents: ["claude-agent"], events: ["claude-event"] });
    expect(outbox.readOutboxPage(1, outbox.MONITOR_STREAMS).more).toBe(false);
  });

  it("skips Grok hook copies across pages while advancing every cursor", () => {
    const grokDir = join(dir, "grok", "project", "grok-hook");
    mkdirSync(grokDir, { recursive: true });
    writeFileSync(join(grokDir, "events.jsonl"), "{}\n");
    db.getDb().prepare("INSERT INTO sessions (id, provider, started_at, updated_at) VALUES (?, 'anthropic', 1, 1)").run("grok-hook");
    db.getDb().prepare("INSERT INTO sessions (id, provider, started_at, updated_at) VALUES (?, 'anthropic', 1, 1)").run("claude");
    for (const id of ["grok-hook", "claude"]) {
      db.getDb().prepare("INSERT INTO agents (id, session_id, started_at, created_at) VALUES (?, ?, 1, 1)").run(`${id}-agent`, id);
      db.getDb().prepare("INSERT INTO agent_events (agent_id, session_id, source_id, event_type, timestamp, created_at) VALUES (?, ?, ?, 'tool_call', 1, 1)").run(`${id}-agent`, id, `${id}-event`);
      db.getDb().prepare("INSERT INTO token_usage (session_id, model, provider, updated_at) VALUES (?, 'model', 'anthropic', 1)").run(id);
    }
    const seen = { sessions: [] as string[], agents: [] as string[], events: [] as string[], tokens: [] as string[] };
    for (let i = 0; i < 3; i++) {
      const page = outbox.readOutboxPage(1);
      seen.sessions.push(...(page.batch.sessions ?? []).map(row => row.id));
      seen.agents.push(...(page.batch.agents ?? []).map(row => row.id));
      seen.events.push(...(page.batch.events ?? []).map(row => row.source_id));
      seen.tokens.push(...(page.batch.token_usage ?? []).map(row => row.session_id));
      outbox.commitOutboxPage(page);
    }
    expect(seen).toEqual({ sessions: ["claude"], agents: ["claude-agent"], events: ["claude-event"], tokens: ["claude"] });
    expect(outbox.readOutboxPage(1).more).toBe(false);
  });
  it("pages a 1,200-row sync_seq=0 backfill in three pages", () => {
    session("s");
    const insert = db.getDb().prepare("INSERT INTO token_usage (session_id, model, updated_at) VALUES ('s', ?, 1)");
    const insertAll = db.getDb().transaction(() => {
      for (let i = 0; i < 1200; i++) insert.run(`model-${i}`);
    });
    insertAll();
    db.getDb().prepare("UPDATE token_usage SET sync_seq = 0").run();

    const sizes: number[] = [];
    const more: boolean[] = [];
    const models: string[] = [];
    for (let i = 0; i < 3; i++) {
      const page = outbox.readOutboxPage(500);
      sizes.push(page.batch.token_usage?.length ?? 0);
      more.push(page.more);
      models.push(...(page.batch.token_usage ?? []).map(row => row.model));
      outbox.commitOutboxPage(page);
    }
    expect(sizes).toEqual([500, 500, 200]);
    expect(more).toEqual([true, true, false]);
    expect(new Set(models).size).toBe(1200);
    expect(outbox.readOutboxPage(500).batch.token_usage).toEqual([]);
  });

  it("picks up updates after the cursor", () => {
    session("s");
    outbox.commitOutboxPage(outbox.readOutboxPage());
    expect(outbox.readOutboxPage().batch.sessions).toEqual([]);
    db.updateSession("s", { status: "completed" }, "local");
    expect(outbox.readOutboxPage().batch.sessions).toMatchObject([{ id: "s", status: "completed" }]);
  });

  it("includes missing parent agents in the page", () => {
    session("s");
    agent("parent");
    outbox.commitOutboxPage(outbox.readOutboxPage());
    agent("child", "parent");
    const page = outbox.readOutboxPage();
    expect(page.batch.agents?.map(row => row.id)).toEqual(["child", "parent"]);
    expect(page.next.agents).toBeDefined();
  });

  it("keeps parent closure inside the limit and resumes at the last kept child", () => {
    session("s");
    agent("parent");
    outbox.commitOutboxPage(outbox.readOutboxPage());
    for (let i = 0; i < 500; i++) agent(`child-${i}`, "parent");
    const first = outbox.readOutboxPage(500);
    expect(first.batch.agents).toHaveLength(500);
    expect(first.batch.agents?.filter(row => row.id.startsWith("child-"))).toHaveLength(499);
    expect(first.more).toBe(true);
    outbox.commitOutboxPage(first);
    const second = outbox.readOutboxPage(500);
    expect(second.batch.agents).toHaveLength(2);
    expect(second.batch.agents?.find(row => row.id.startsWith("child-"))?.id).toBe("child-499");
    outbox.commitOutboxPage(second);
    expect(outbox.readOutboxPage().batch.agents).toEqual([]);
  });

  it("never ships remote rows or internal columns", () => {
    session("s");
    agent("local-agent");
    event(null);
    db.getDb().prepare("INSERT INTO token_usage (session_id, model, updated_at) VALUES ('s', 'local-model', 1)").run();
    db.getDb().prepare("INSERT INTO daily_usage (date, model) VALUES ('2026-11-30', 'local-model')").run();
    session("remote", "auriga-macmini");
    agent("remote-agent", null, "auriga-macmini");
    event("remote-event", "auriga-macmini");
    db.getDb().prepare("INSERT INTO token_usage (machine_id, session_id, model, updated_at) VALUES ('auriga-macmini', 'remote', 'remote-model', 1)").run();
    db.getDb().prepare("INSERT INTO daily_usage (machine_id, date, model) VALUES ('auriga-macmini', '2026-11-30', 'remote-model')").run();
    const page = outbox.readOutboxPage();
    for (const rows of Object.values(page.batch)) {
      for (const row of rows) {
        for (const internal of ["machine_id", "machine_label", "sync_seq", "_rowid", "_seq"]) {
          expect(Object.keys(row)).not.toContain(internal);
        }
      }
    }
    expect(page.batch.sessions?.map(row => row.id)).toEqual(["s"]);
    expect(page.batch.agents?.map(row => row.id)).toEqual(["local-agent"]);
    expect(page.batch.events).toHaveLength(1);
    expect(page.batch.token_usage?.map(row => row.model)).toEqual(["local-model"]);
    expect(page.batch.daily_usage?.map(row => row.model)).toEqual(["local-model"]);
  });

  it("uses row:<id> when an event has no source_id", () => {
    event(null);
    const id = (db.getDb().prepare("SELECT id FROM agent_events").get() as { id: number }).id;
    const page = outbox.readOutboxPage();
    expect(page.batch.events?.[0].source_id).toBe(`row:${id}`);
    expect(page.next.events).toEqual({ seq: id, rowid: 0 });
  });

  it("retention keeps unshipped rows, then removes shipped rows", () => {
    process.env.HUB_URL = "https://hub.example";
    process.env.MACHINE_ID = "collector-1";
    session("s");
    agent("parent");
    event("e");
    db.getDb().prepare("INSERT INTO token_usage (session_id, model, updated_at) VALUES ('s', 'model', 1)").run();
    for (const stream of ["sessions", "agents", "events", "token_usage", "daily_usage"] as const) {
      db.setSyncCursor(stream, { seq: 0, rowid: 0 });
    }
    expect(outbox.isCollectorMode()).toBe(true);
    expect(db.deleteBefore(Date.now())).toEqual({ sessions: 0, agents: 0, events: 0, token_usage: 0, model_calls: 0, tool_steps: 0, turns: 0 });
    const page = outbox.readOutboxPage();
    outbox.commitOutboxPage(page);
    expect(db.deleteBefore(Date.now())).toEqual({ sessions: 1, agents: 1, events: 1, token_usage: 1, model_calls: 0, tool_steps: 0, turns: 0 });
  });

  it("retention uses the full keyset when rows share sync_seq", () => {
    process.env.HUB_URL = "https://hub.example";
    process.env.MACHINE_ID = "collector-1";
    session("one");
    session("two");
    db.getDb().prepare("UPDATE sessions SET sync_seq = 0").run();
    const first = db.getDb().prepare("SELECT rowid FROM sessions WHERE id = 'one'").get() as { rowid: number };
    db.setSyncCursor("sessions", { seq: 0, rowid: first.rowid });
    expect(db.deleteBefore(Date.now()).sessions).toBe(1);
    expect(db.getSession("one", "local")).toBeFalsy();
    expect(db.getSession("two", "local")).not.toBeNull();
  });

  it("does not cascade a shipped parent into an unshipped child", () => {
    process.env.HUB_URL = "https://hub.example";
    process.env.MACHINE_ID = "collector-1";
    session("s");
    agent("parent");
    store.upsertModelCall(call());
    store.upsertToolStep(step());
    store.upsertTurn(turn());
    const shipped = outbox.readOutboxPage();
    outbox.commitOutboxPage(shipped);
    agent("child", "parent");

    expect(db.previewPurge(Date.now())).toEqual({ sessions: 0, agents: 0, events: 0, token_usage: 0, model_calls: 0, tool_steps: 0, turns: 0 });
    expect(db.deleteBefore(Date.now())).toEqual({ sessions: 0, agents: 0, events: 0, token_usage: 0, model_calls: 0, tool_steps: 0, turns: 0 });
    expect((db.getDb().prepare("SELECT COUNT(*) n FROM agents").get() as { n: number }).n).toBe(2);
    for (const table of ["model_calls", "tool_steps", "turns"]) {
      expect(db.getDb().prepare(`SELECT session_id FROM ${table}`).pluck().all()).toEqual(["s"]);
    }
    expect(db.getSession("s", "local")).toBeTruthy();

    outbox.commitOutboxPage(outbox.readOutboxPage());
    expect(db.deleteBefore(Date.now())).toEqual({ sessions: 1, agents: 2, events: 0, token_usage: 0, model_calls: 1, tool_steps: 1, turns: 1 });
  });

  it("previews exactly the rows the collector retention guard deletes", () => {
    process.env.HUB_URL = "https://hub.example";
    process.env.MACHINE_ID = "collector-1";
    session("s");
    session("fully-shipped");
    agent("parent");
    event("shipped-event");
    db.getDb().prepare("INSERT INTO token_usage (session_id, model, updated_at) VALUES ('s', 'shipped-model', 1)").run();
    outbox.commitOutboxPage(outbox.readOutboxPage());

    agent("child", "parent");
    event("unshipped-event");
    db.getDb().prepare("INSERT INTO token_usage (session_id, model, updated_at) VALUES ('s', 'unshipped-model', 1)").run();
    session("unshipped-session");
    const cutoff = Date.now();
    expect(db.previewPurge(cutoff)).toEqual({ sessions: 1, agents: 0, events: 1, token_usage: 1, model_calls: 0, tool_steps: 0, turns: 0 });
    expect(db.deleteBefore(cutoff)).toEqual({ sessions: 1, agents: 0, events: 1, token_usage: 1, model_calls: 0, tool_steps: 0, turns: 0 });
    expect(db.previewPurge(cutoff)).toEqual({ sessions: 0, agents: 0, events: 0, token_usage: 0, model_calls: 0, tool_steps: 0, turns: 0 });

    outbox.commitOutboxPage(outbox.readOutboxPage());
    expect(db.previewPurge(cutoff)).toEqual(db.deleteBefore(cutoff));
  });

  it("retention outside collector mode keeps existing behavior", () => {
    session("s");
    agent("a");
    event(null);
    expect(outbox.isCollectorMode()).toBe(false);
    expect(db.deleteBefore(Date.now())).toEqual({ sessions: 1, agents: 1, events: 1, token_usage: 0, model_calls: 0, tool_steps: 0, turns: 0 });
  });
});
