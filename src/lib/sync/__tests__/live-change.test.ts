import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FrontierCall, FrontierSource } from "@/lib/monitor/frontier-types";
import type { MonitorLivePayload } from "../monitor-live";

const readers = vi.hoisted(() => ({ grok: vi.fn<() => FrontierSource>(), ag: vi.fn<() => FrontierSource>() }));
vi.mock("@/lib/monitor/grok-live", () => ({ readGrokLive: readers.grok, grokHookSessionIds: () => [] }));
vi.mock("@/lib/monitor/antigravity-live", () => ({ readAntigravityLive: readers.ag }));

let dir: string;
let db: typeof import("@/lib/db");
let live: typeof import("../live-change");

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sync-live-change-"));
  process.env.LLM_DATA_DIR = dir;
  vi.resetModules();
  readers.grok.mockReset();
  readers.ag.mockReset();
  db = await import("@/lib/db");
  live = await import("../live-change");
});

afterEach(() => {
  db.getDb().close();
  delete process.env.LLM_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

function payload(calls: Pick<FrontierCall, "id" | "kind">[], state: FrontierSource["state"] = "ready"): MonitorLivePayload {
  return {
    grok: { state, calls: calls.map((call, at) => ({ ...call, sessionId: "s", model: null, at })) },
    antigravity: null,
  };
}

it("moves the marker on a local row change and on a new event", () => {
  const a = live.readLocalChangeMarker();
  expect(a).toEqual({ seq: 0, eventId: 0 });
  db.createSession({ id: "s", project: "p", status: "active", cwd: "", entrypoint: "cli", started_at: 1, ended_at: null, metadata: null }, "anthropic");
  const b = live.readLocalChangeMarker();
  expect(live.sameMarker(a, b)).toBe(false);
  expect(b.seq).toBeGreaterThan(a.seq);
  db.createEvent({ session_id: "s", agent_id: "a", event_type: "tool_call", timestamp: 2, summary: null, content: null, tool_name: "Read", files_affected: null }, "anthropic");
  const c = live.readLocalChangeMarker();
  expect(c.eventId).toBeGreaterThan(b.eventId);
  expect(live.sameMarker(b, c)).toBe(false);
  expect(live.sameMarker(c, c)).toBe(true);
  expect(live.sameMarker(null, b)).toBe(false);
});

it("caps each source at 300 newest calls and warns on an unreadable reader", () => {
  readers.grok.mockReturnValue({ state: "ready", calls: Array.from({ length: 350 }, (_, i) => ({ id: `g${i}`, sessionId: "s", model: null, kind: "completed", at: i })) });
  readers.ag.mockImplementation(() => { throw new Error("private failure"); });
  const { snapshot, warning } = live.buildMonitorLive(1000);
  const p = snapshot!.payload as MonitorLivePayload;
  expect(p.grok!.calls).toHaveLength(300);
  expect(p.grok!.calls[0].id).toBe("g349");
  expect(p.grok!.calls.at(-1)!.id).toBe("g50");
  expect(p.antigravity).toBeNull();
  expect(snapshot!.generated_at).toBe(1000);
  expect(warning).toBe("antigravity live calls are unreadable");
});

it("sorts and caps both providers independently", () => {
  readers.grok.mockReturnValue({ state: "ready", calls: [{ id: "g1", sessionId: "s", model: null, kind: "started", at: 1 }, { id: "g2", sessionId: "s", model: null, kind: "completed", at: 3 }] });
  readers.ag.mockReturnValue({ state: "ready", calls: Array.from({ length: 301 }, (_, i) => ({ id: `a${i}`, sessionId: "s", model: null, kind: "completed", at: i })) });
  const { snapshot, warning } = live.buildMonitorLive(1000);
  const p = snapshot!.payload as MonitorLivePayload;
  expect(p.grok!.calls.map(call => call.id)).toEqual(["g2", "g1"]);
  expect(p.antigravity!.calls).toHaveLength(300);
  expect(p.antigravity!.calls[0].id).toBe("a300");
  expect(warning).toBeNull();
});

it("is due on new calls, pending changes and state changes, never on expiry alone", () => {
  const t = new live.MonitorLiveTracker();
  const two = payload([{ id: "a", kind: "completed" }, { id: "b", kind: "completed" }]);
  expect(t.due(two, 0)).toBe(true);
  expect(new live.MonitorLiveTracker().due(payload([]), 0)).toBe(false);
  t.acked(two, 0);
  expect(t.due(two, 1000)).toBe(false);
  expect(t.due(payload([{ id: "b", kind: "completed" }]), 1000)).toBe(false);
  expect(t.due(payload([{ id: "b", kind: "completed" }, { id: "c", kind: "tool_call" }]), 1000)).toBe(true);
  expect(t.due({ ...two, grok: { ...two.grok!, state: "error" } }, 1000)).toBe(true);
});

it("keeps a pending call alive every 60 s and notices when it resolves", () => {
  const t = new live.MonitorLiveTracker();
  const pending = payload([{ id: "p", kind: "started" }]);
  t.acked(pending, 0);
  expect(t.due(pending, 59_999)).toBe(false);
  expect(t.due(pending, live.MONITOR_LIVE_KEEPALIVE_MS)).toBe(true);
  t.acked(pending, 60_000);
  expect(t.due(pending, 60_001)).toBe(false);
  expect(t.due(payload([]), 1000)).toBe(true);
  expect(t.due(payload([{ id: "p", kind: "completed" }]), 1000)).toBe(true);
});

it("detects changes independently in the antigravity source", () => {
  const t = new live.MonitorLiveTracker();
  const empty = payload([]);
  t.acked(empty, 0);
  const withAg: MonitorLivePayload = { ...empty, antigravity: { state: "ready", calls: [{ id: "a", sessionId: "s", model: null, kind: "started", at: 1 }] } };
  expect(t.due(withAg, 1)).toBe(true);
  t.acked(withAg, 1);
  expect(t.due(withAg, 2)).toBe(false);
  expect(t.due({ ...withAg, antigravity: { state: "ready", calls: [] } }, 2)).toBe(true);
});
