import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NextRequest } from "next/server";
import { MAX_BATCH_SIZE } from "@/lib/machine";

let tmpDir: string;
let db: typeof import("@/lib/db");
let sync: typeof import("@/app/api/ingest/v1/sync/route");
let settings: typeof import("@/app/api/sync/settings/route");
let machines: typeof import("@/app/api/machines/route");
const TOKEN = "test-sync-token";
const streams = [
  "sessions", "agents", "events", "token_usage", "daily_usage", "snapshots",
  "model_calls", "tool_steps", "turns", "quota_samples", "deletions",
] as const;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "sync-route-test-"));
  process.env.LLM_DATA_DIR = tmpDir;
  process.env.INGEST_TOKEN = TOKEN;
  db = await import("@/lib/db");
  sync = await import("@/app/api/ingest/v1/sync/route");
  settings = await import("@/app/api/sync/settings/route");
  machines = await import("@/app/api/machines/route");
});

afterAll(() => {
  delete process.env.INGEST_TOKEN;
  rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.INGEST_TOKEN = TOKEN;
  db.setSyncIntervalMinutes("sync_interval_minutes", 10);
  const d = db.getDb();
  d.prepare("DELETE FROM app_settings WHERE key = 'live_monitor_enabled'").run();
  for (const table of ["agent_events", "agents", "token_usage", "sessions", "daily_usage", "machine_snapshots", "machine_sync"]) {
    d.prepare(`DELETE FROM ${table}`).run();
  }
});

function request(body: string, token: string | null = TOKEN): NextRequest {
  return new NextRequest("http://hub.local/api/ingest/v1/sync", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body,
  });
}

async function post(body: unknown, token: string | null = TOKEN) {
  const res = await sync.POST(request(JSON.stringify(body), token));
  return { status: res.status, json: await res.json() };
}

function jsonRequest(body: unknown): NextRequest {
  return new NextRequest("http://hub.local/api/sync/settings", {
    method: "PUT", body: JSON.stringify(body),
  });
}

function session() {
  return {
    id: "session-1", status: "completed", project: "proj", cwd: "/tmp", entrypoint: "cli",
    provider: "anthropic", started_at: 1000, ended_at: 2000, updated_at: 2000, metadata: null,
  };
}

describe("POST /api/ingest/v1/sync", () => {
  it("tells collectors whether live Monitor relay is on, defaulting to on", async () => {
    const first = await post({ machine_id: "edge" });
    expect(first.json.data.config).toEqual({ sync_interval_minutes: 10, live_monitor_enabled: true });
    db.setLiveMonitorEnabled("live_monitor_enabled", false);
    const second = await post({ machine_id: "edge" });
    expect(second.json.data.config.live_monitor_enabled).toBe(false);
  });

  it("rejects oversized content-length and actual bodies before parsing", async () => {
    const short = request("{invalid");
    short.headers.set("content-length", String(64 * 1024 * 1024 + 1));
    const declared = await sync.POST(short);
    expect(declared.status).toBe(413);
    expect((await declared.json()).error.code).toBe("PAYLOAD_TOO_LARGE");

    const actual = await sync.POST(request("x".repeat(64 * 1024 * 1024 + 1)));
    expect(actual.status).toBe(413);
    expect((await actual.json()).error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it.each([
    [[{ kind: "grok_sessions" }, { kind: "grok_sessions" }]],
    [[{ kind: "unsupported" }]],
    [[{ kind: "grok_sessions" }, { kind: "antigravity" }, { kind: "grok_usage" }, { kind: "antigravity_usage" }, { kind: "grok_sessions" }]],
  ])("rejects duplicate, unsupported or excessive snapshots", async snapshots => {
    const { status, json } = await post({ machine_id: "auriga-macmini", snapshots });
    expect(status).toBe(400);
    expect(json.error.code).toBe("INVALID_INPUT");
  });
  it("accepts all four distinct snapshot kinds", async () => {
    const kinds = ["grok_sessions", "antigravity", "grok_usage", "antigravity_usage"];
    const { status, json } = await post({ machine_id: "auriga-macmini", snapshots: kinds.map(kind => ({ kind, generated_at: 1, payload: {} })) });
    expect(status).toBe(200);
    expect(json.data.accepted.snapshots).toBe(4);
    expect(json.data.rejected).toEqual([]);
  });
  it("returns 503 INGEST_DISABLED when INGEST_TOKEN is unset", async () => {
    delete process.env.INGEST_TOKEN;
    const { status, json } = await post({ machine_id: "auriga-macmini" });
    expect(status).toBe(503);
    expect(json.error.code).toBe("INGEST_DISABLED");
  });

  it("returns 401 UNAUTHORIZED for missing or wrong bearer tokens", async () => {
    for (const token of [null, "wrong-token"]) {
      const { status, json } = await post({ machine_id: "auriga-macmini" }, token);
      expect(status).toBe(401);
      expect(json.error.code).toBe("UNAUTHORIZED");
    }
  });

  it.each([undefined, "bad id/../x", "local"])("returns 400 INVALID_INPUT for machine_id %s", async machine_id => {
    const { status, json } = await post({ machine_id, sessions: [session()] });
    expect(status).toBe(400);
    expect(json.error.code).toBe("INVALID_INPUT");
    expect((db.getDb().prepare("SELECT COUNT(*) n FROM sessions").get() as { n: number }).n).toBe(0);
  });

  it.each(streams)("returns 400 BATCH_TOO_LARGE for 501 %s rows", async stream => {
    const { status, json } = await post({ machine_id: "auriga-macmini", sessions: [session()], [stream]: Array(MAX_BATCH_SIZE + 1).fill({}) });
    expect(status).toBe(400);
    expect(json.error.code).toBe("BATCH_TOO_LARGE");
    expect(db.getDb().prepare("SELECT COUNT(*) FROM sessions").pluck().get()).toBe(0);
    expect((await (await machines.GET()).json()).data).toEqual([]);
  });

  it("accepts the largest page a collector can send: 500 rows in each of ten streams plus every snapshot kind", async () => {
    const rows = Array.from({ length: MAX_BATCH_SIZE }, () => ({}));
    const page = Object.fromEntries(streams.filter(stream => stream !== "snapshots").map(stream => [stream, rows]));
    const snapshots = ["grok_sessions", "antigravity", "grok_usage", "antigravity_usage", "monitor_live"].map(kind => ({ kind, generated_at: 1, payload: {} }));
    const { status, json } = await post({ machine_id: "auriga-macmini", ...page, snapshots });
    expect(status).toBe(200);
    expect(json.data.rejected).toHaveLength(10 * MAX_BATCH_SIZE + 1);
  });

  it("rejects an oversized identity field with 400 and writes nothing", async () => {
    const { status, json } = await post({ machine_id: "auriga-macmini", sessions: [session(), { ...session(), id: "é".repeat(257) }] });
    expect(status).toBe(400);
    expect(json.error).toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining("sessions[1].id") });
    expect(db.getDb().prepare("SELECT COUNT(*) FROM sessions").pluck().get()).toBe(0);
  });

  it("truncates oversized session metadata to 65,536 bytes before storing it", async () => {
    const { status } = await post({ machine_id: "auriga-macmini", sessions: [{ ...session(), metadata: "m".repeat(70_000) }] });
    expect(status).toBe(200);
    const stored = db.getDb().prepare("SELECT metadata FROM sessions WHERE machine_id = ? AND id = ?").pluck().get("auriga-macmini", "session-1") as string;
    expect(stored.length).toBe(65_536);
  });

  it("returns 400 INVALID_INPUT when the body is not JSON", async () => {
    const res = await sync.POST(request("{bad-json"));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("INVALID_INPUT");
  });

  it.each(streams)("returns 400 INVALID_INPUT when %s is present but is not an array", async stream => {
    const { status, json } = await post({ machine_id: "auriga-macmini", sessions: [session()], [stream]: {} });
    expect(status).toBe(400);
    expect(json.error.code).toBe("INVALID_INPUT");
    expect(db.getDb().prepare("SELECT COUNT(*) FROM sessions").pluck().get()).toBe(0);
    expect((await (await machines.GET()).json()).data).toEqual([]);
  });

  it("validates the full request before writing any stream", async () => {
    const { status } = await post({ machine_id: "auriga-macmini", sessions: [session()], snapshots: {} });
    expect(status).toBe(400);
    expect((db.getDb().prepare("SELECT COUNT(*) n FROM sessions").get() as { n: number }).n).toBe(0);
  });

  it("accepts a valid batch and lists the synced machine with its label", async () => {
    const { status, json } = await post({ machine_id: "auriga-macmini", label: "Auriga Mac mini", sessions: [session()] });
    expect(status).toBe(200);
    expect(json).toEqual({ success: true, data: {
      machine_id: "auriga-macmini",
      accepted: {
        sessions: 1, agents: 0, events: 0, token_usage: 0, daily_usage: 0, snapshots: 0,
        model_calls: 0, model_calls_backfill: 0, tool_steps: 0, tool_steps_backfill: 0,
        turns: 0, turns_backfill: 0, quota_samples: 0, deletions: 0,
      },
      duplicates: 0, rejected: [], config: { sync_interval_minutes: 10, live_monitor_enabled: true },
    } });
    const list = await (await machines.GET()).json();
    expect(list.data).toMatchObject([{ id: "auriga-macmini", label: "Auriga Mac mini" }]);
  });

  it("accepts and rounds fractional session timestamps through the ingest route", async () => {
    const { status, json } = await post({ machine_id: "auriga-macmini", sessions: [{
      ...session(), ended_at: 1793321264273.7271, updated_at: 1793512625821.4729,
    }] });
    expect(status).toBe(200);
    expect(json.data.rejected).toEqual([]);
    expect(json.data.accepted.sessions).toBe(1);
    expect(db.getDb().prepare("SELECT ended_at, updated_at FROM sessions WHERE machine_id = ? AND id = ?").get("auriga-macmini", "session-1"))
      .toEqual({ ended_at: 1793321264274, updated_at: 1793512625821 });
  });

  it("lets applySyncBatch reject malformed rows while accepting valid rows", async () => {
    const { status, json } = await post({ machine_id: "auriga-macmini", sessions: [session(), { ...session(), id: "invalid", started_at: "wrong" }] });
    expect(status).toBe(200);
    expect(json.data.accepted.sessions).toBe(1);
    expect(json.data.rejected).toMatchObject([{ stream: "sessions", key: "invalid", reason: "invalid started_at" }]);
  });
});

describe("/api/sync/settings", () => {
  it("reads and updates live_monitor_enabled through /api/sync/settings", async () => {
    expect((await (await settings.GET()).json()).data).toMatchObject({ sync_interval_minutes: 10, live_monitor_enabled: true });
    const res = await settings.PUT(jsonRequest({ live_monitor_enabled: false }));
    expect((await res.json()).data.live_monitor_enabled).toBe(false);
    expect(db.getSetting("live_monitor_enabled")).toBe("0");
    const invalidSwitch = await settings.PUT(jsonRequest({ live_monitor_enabled: "no" }));
    expect(invalidSwitch.status).toBe(400);
    expect((await invalidSwitch.json()).error.code).toBe("INVALID_INPUT");
    expect((await settings.PUT(jsonRequest({}))).status).toBe(400);
    const invalidPair = await settings.PUT(jsonRequest({ sync_interval_minutes: 5, live_monitor_enabled: "no" }));
    expect(invalidPair.status).toBe(400);
    expect(db.getSyncIntervalMinutes("sync_interval_minutes")).toBe(10);
    expect(db.getLiveMonitorEnabled("live_monitor_enabled")).toBe(false);
    const both = await (await settings.PUT(jsonRequest({ sync_interval_minutes: 5 }))).json();
    expect(both.data).toMatchObject({ sync_interval_minutes: 5, live_monitor_enabled: false });
    expect((await (await settings.PUT(jsonRequest({ live_monitor_enabled: true }))).json()).data.live_monitor_enabled).toBe(true);
    expect(db.getSetting("live_monitor_enabled")).toBe("1");
  });

  it("returns the hub interval and presets, then reflects a valid PUT in the next sync", async () => {
    const initial = await settings.GET();
    expect(initial.status).toBe(200);
    expect((await initial.json()).data).toEqual({ sync_interval_minutes: 10, live_monitor_enabled: true, presets: [1, 5, 10, 15, 30, 60] });

    const put = await settings.PUT(new NextRequest("http://hub.local/api/sync/settings", {
      method: "PUT", body: JSON.stringify({ sync_interval_minutes: 30 }),
    }));
    expect(put.status).toBe(200);
    expect((await put.json()).data).toEqual({ sync_interval_minutes: 30, live_monitor_enabled: true, presets: [1, 5, 10, 15, 30, 60] });

    const { json } = await post({ machine_id: "auriga-macmini" });
    expect(json.data.config.sync_interval_minutes).toBe(30);
  });

  it.each([7, "30", null, undefined])("returns 400 INVALID_INPUT for an unsupported interval %s", async value => {
    const put = await settings.PUT(new NextRequest("http://hub.local/api/sync/settings", {
      method: "PUT", body: JSON.stringify({ sync_interval_minutes: value }),
    }));
    expect(put.status).toBe(400);
    expect((await put.json()).error.code).toBe("INVALID_INPUT");
    expect(db.getSyncIntervalMinutes("sync_interval_minutes")).toBe(10);
  });
});
