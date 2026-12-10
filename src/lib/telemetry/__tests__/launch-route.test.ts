import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { DbProvider } from "@/types";

const T0 = 1_800_000_000_000;
const NOW = T0 + 60_000;

let root: string;
let db: typeof import("@/lib/db");
let launchRoute: typeof import("@/app/api/monitor/launch/route");
let eventsRoute: typeof import("@/app/api/monitor/events/route");
let clearRoute: typeof import("@/app/api/monitor/clear/route");

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "launch-route-"));
  vi.stubEnv("LLM_DATA_DIR", root);
  for (const key of ["ANTIGRAVITY_USAGE_DIR", "GROK_SESSIONS_DIR"]) {
    mkdirSync(join(root, key));
    vi.stubEnv(key, join(root, key));
  }
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  db = await import("@/lib/db");
  launchRoute = await import("@/app/api/monitor/launch/route");
  eventsRoute = await import("@/app/api/monitor/events/route");
  clearRoute = await import("@/app/api/monitor/clear/route");
});

beforeEach(() => {
  vi.setSystemTime(NOW);
  const database = db.getDb();
  database.exec("DELETE FROM agent_events; DELETE FROM agents; DELETE FROM sessions;");
  const pending = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'launch_pending'").get();
  if (pending) database.prepare("DELETE FROM launch_pending").run();
});

afterAll(() => {
  db?.getDb().close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

type PendingRow = {
  machine_id: string;
  session_id: string;
  provider: string;
  launches: string;
  received_at: number;
};

function rawPendingRows(): PendingRow[] {
  const database = db.getDb();
  const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'launch_pending'").get();
  if (!exists) return [];
  return database.prepare(
    "SELECT machine_id, session_id, provider, launches, received_at FROM launch_pending ORDER BY session_id"
  ).all() as PendingRow[];
}

const req = (body: unknown) => new NextRequest("http://hub.local/api/monitor/launch", {
  method: "POST",
  body: JSON.stringify(body),
});

const launchPost = (request: NextRequest) => launchRoute.POST(request);
const eventsPost = (request: NextRequest) => eventsRoute.POST(request);

function session(id: string, provider: DbProvider) {
  db.createSession({
    id, status: "active", project: "demo", cwd: "/work/demo", entrypoint: "cli",
    started_at: T0, ended_at: null, metadata: null,
  }, provider);
}

function grokLaunchStays() {
  expect(JSON.parse(db.getSession("g1", "local")!.metadata!).launch.started_at).toBe(T0);
  expect(db.getSession("g1", "local")!.provider).toBe("anthropic");
  expect(db.getSession("grok:g1", "local")).toBeFalsy();
  expect(rawPendingRows()).toEqual([]);
}

it("stores launch info and drops unknown keys", async () => {
  const res = await launchPost(req({
    provider: "openai", session_id: "codex:c1",
    launch: { started_at: T0, hc_terminal_id: "t1", CLAUDE_CODE_MESSAGING_TOKEN: "SEKRET" },
  }));
  expect(res.status).toBe(201);
  const json = await res.json();
  expect(json.success).toBe(true);
  expect(json.data.result).toBe("parked");
  const rows = rawPendingRows();
  expect(JSON.stringify(rows)).not.toContain("SEKRET");
  expect(rows).toEqual([{
    machine_id: "local", session_id: "codex:c1", provider: "openai",
    launches: JSON.stringify([{ started_at: T0, hc_terminal_id: "t1" }]),
    received_at: NOW,
  }]);

  session("s-store", "anthropic");
  const stored = await launchPost(req({
    provider: "anthropic", session_id: "s-store", launch: { started_at: T0, hc_terminal_id: "t1" },
  }));
  expect(stored.status).toBe(201);
  expect((await stored.json()).data.result).toBe("stored");
  expect(JSON.parse(db.getSession("s-store", "local")!.metadata!).launch).toEqual({ started_at: T0, hc_terminal_id: "t1" });

  const again = await launchPost(req({
    provider: "anthropic", session_id: "s-store", launch: { started_at: T0, hc_terminal_id: "t1" },
  }));
  expect(again.status).toBe(201);
  expect((await again.json()).data.result).toBe("unchanged");
  expect(JSON.parse(db.getSession("s-store", "local")!.metadata!).launch).toEqual({ started_at: T0, hc_terminal_id: "t1" });
});

it("rejects unknown provider, empty or oversized session id, missing launch, fractional started_at", async () => {
  const cases = [
    { provider: "claude", session_id: "s", launch: { started_at: T0 } },
    { provider: "openai", session_id: "", launch: { started_at: T0 } },
    { provider: "openai", session_id: "x".repeat(201), launch: { started_at: T0 } },
    { provider: "openai", session_id: "s" },
    { provider: "openai", session_id: "s", launch: { started_at: T0 + 0.5 } },
  ];
  for (const body of cases) {
    const res = await launchPost(req(body));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.success).toBe(false);
    expect(json.error.code).toBe("INVALID_INPUT");
    expect(json.error.message.length).toBeGreaterThan(0);
  }
  expect(rawPendingRows()).toEqual([]);
});

it("answers 409 PROVIDER_MISMATCH when the session exists under another provider", async () => {
  session("s2", "anthropic");
  const res = await launchPost(req({ provider: "openai", session_id: "s2", launch: { started_at: T0, claude_pid: 700 } }));
  expect(res.status).toBe(409);
  const json = await res.json();
  expect(json.success).toBe(false);
  expect(json.error.code).toBe("PROVIDER_MISMATCH");
  expect(json.error.message.length).toBeGreaterThan(0);
  expect(db.getSession("s2", "local")!.metadata).toBeNull();
  expect(rawPendingRows()).toEqual([]);
});

it("session_start with launch records it on the session the event created", async () => {
  const res = await eventsPost(req({
    agent_id: "s1", session_id: "s1", event_type: "session_start",
    launch: { started_at: T0, claude_pid: 700 },
  }));
  expect(res.status).toBe(201);
  expect(db.getSession("s1", "local")!.provider).toBe("anthropic");
  expect(JSON.parse(db.getSession("s1", "local")!.metadata!).launch).toEqual({ started_at: T0, claude_pid: 700 });

  const codex = await eventsPost(req({
    agent_id: "c1", session_id: "codex:c1", provider: "openai", event_type: "session_start",
    launch: { started_at: T0, claude_pid: 701 },
  }));
  expect(codex.status).toBe(201);
  const row = db.getSession("codex:c1", "local")!;
  expect(row.provider).toBe("openai");
  expect(JSON.parse(row.metadata!).launch).toEqual({ started_at: T0, claude_pid: 701 });
});

it("a Grok hook copy's launch stays on the raw-id session whatever the roster says", async () => {
  const post = () => eventsPost(req({
    agent_id: "g1", session_id: "g1", event_type: "session_start", launch: { started_at: T0 },
  }));

  await post();
  grokLaunchStays();

  db.getDb().exec("DELETE FROM agent_events; DELETE FROM agents; DELETE FROM sessions;");
  const roster = join(process.env.GROK_SESSIONS_DIR!, "proj", "g1");
  mkdirSync(roster, { recursive: true });
  writeFileSync(join(roster, "events.jsonl"), "{\"type\":\"phase_changed\"}\n");
  await post();
  grokLaunchStays();
});

it("a malformed launch never fails the event", async () => {
  const res = await eventsPost(req({
    agent_id: "m1", session_id: "m1", event_type: "session_start",
    launch: { started_at: T0 + 0.5, CLAUDE_CODE_MESSAGING_TOKEN: "SEKRET" },
  }));
  expect(res.status).toBe(201);
  const json = await res.json();
  expect(json.success).toBe(true);
  expect(json.data.event_type).toBe("session_start");
  expect(json.data.session_id).toBe("m1");
  const stored = db.getDb().prepare(
    "SELECT event_type, session_id FROM agent_events WHERE session_id = ?"
  ).get("m1");
  expect(stored).toEqual({ event_type: "session_start", session_id: "m1" });
  expect(db.getSession("m1", "local")!.metadata).toBeNull();
  expect(JSON.stringify(rawPendingRows())).not.toContain("SEKRET");
});

it("DELETE /api/monitor/clear drops parked launches", async () => {
  const parked = await launchPost(req({
    provider: "openai", session_id: "codex:parked", launch: { started_at: T0, hc_terminal_id: "t2" },
  }));
  expect(parked.status).toBe(201);
  expect((await parked.json()).data.result).toBe("parked");
  expect(rawPendingRows()).toHaveLength(1);

  const res = await clearRoute.DELETE();
  expect(res.status).toBe(200);
  expect((await res.json()).success).toBe(true);
  expect(rawPendingRows()).toEqual([]);
});
