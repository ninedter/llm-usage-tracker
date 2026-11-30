import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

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

describe("collector outbox", () => {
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
    expect(db.deleteBefore(Date.now())).toEqual({ sessions: 0, agents: 0, events: 0, token_usage: 0 });
    const page = outbox.readOutboxPage();
    outbox.commitOutboxPage(page);
    expect(db.deleteBefore(Date.now())).toEqual({ sessions: 1, agents: 1, events: 1, token_usage: 1 });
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
    const shipped = outbox.readOutboxPage();
    outbox.commitOutboxPage(shipped);
    agent("child", "parent");

    expect(db.deleteBefore(Date.now())).toEqual({ sessions: 0, agents: 0, events: 0, token_usage: 0 });
    expect((db.getDb().prepare("SELECT COUNT(*) n FROM agents").get() as { n: number }).n).toBe(2);
    expect(db.getSession("s", "local")).toBeTruthy();

    outbox.commitOutboxPage(outbox.readOutboxPage());
    expect(db.deleteBefore(Date.now())).toEqual({ sessions: 1, agents: 2, events: 0, token_usage: 0 });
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
    expect(db.previewPurge(cutoff)).toEqual({ sessions: 1, agents: 0, events: 1, token_usage: 1 });
    expect(db.deleteBefore(cutoff)).toEqual({ sessions: 1, agents: 0, events: 1, token_usage: 1 });
    expect(db.previewPurge(cutoff)).toEqual({ sessions: 0, agents: 0, events: 0, token_usage: 0 });

    outbox.commitOutboxPage(outbox.readOutboxPage());
    expect(db.previewPurge(cutoff)).toEqual(db.deleteBefore(cutoff));
  });

  it("retention outside collector mode keeps existing behavior", () => {
    session("s");
    agent("a");
    event(null);
    expect(outbox.isCollectorMode()).toBe(false);
    expect(db.deleteBefore(Date.now())).toEqual({ sessions: 1, agents: 1, events: 1, token_usage: 0 });
  });
});
