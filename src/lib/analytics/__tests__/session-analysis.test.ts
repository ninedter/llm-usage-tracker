import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeGrokSessionSourceFixture } from "@/lib/__tests__/fixtures/grok-session-source-fixture";
import type { SessionQuery } from "../session-types";
import type { AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";

let root: string;
let db: typeof import("@/lib/db");
let sessionAnalysis: typeof import("../session-analysis").sessionAnalysis;
let loadGrokSessions: typeof import("../grok-sessions").loadGrokSessions;
let readGrokSessionSourceFrom: typeof import("../grok-sessions").readGrokSessionSourceFrom;
let getProviderActivity: typeof import("../provider-activity").getProviderActivity;
const query: SessionQuery = {
  from: new Date(2026, 10, 18).getTime(), to: new Date(2026, 10, 21).getTime(),
  tab: "sessions", sort: "time", order: "desc", limit: 50,
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "session-snapshot-"));
  mkdirSync(join(root, "grok"));
  mkdirSync(join(root, "antigravity"));
  process.env.LLM_DATA_DIR = root;
  process.env.GROK_SESSIONS_DIR = join(root, "grok");
  process.env.ANTIGRAVITY_USAGE_DIR = join(root, "antigravity");
  vi.resetModules();
  db = await import("@/lib/db");
  ({ sessionAnalysis } = await import("../session-analysis"));
  ({ loadGrokSessions, readGrokSessionSourceFrom } = await import("../grok-sessions"));
  ({ getProviderActivity } = await import("../provider-activity"));
});
afterEach(() => {
  db.getDb().close();
  delete process.env.LLM_DATA_DIR;
  delete process.env.GROK_SESSIONS_DIR;
  delete process.env.ANTIGRAVITY_USAGE_DIR;
  rmSync(root, { recursive: true, force: true });
});

it("session analysis shows a remote machine's Grok data", () => {
  writeGrokSessionSourceFixture(join(root, "grok"), (day, hour) => new Date(2026, 10, day, hour).getTime());
  const local = loadGrokSessions()!;
  const remote = loadGrokSessions("auriga-macmini")!;
  db.upsertMachineSnapshot({ id: "auriga-macmini" }, "grok_sessions", Date.now(), JSON.stringify(remote));
  const expected = readGrokSessionSourceFrom(remote, { ...query, machine: "auriga-macmini" });
  const remoteData = sessionAnalysis(["grok"], { ...query, machine: "auriga-macmini" }, 0);
  expect(remoteData.recordCount).toBe(expected.recordCount);
  expect(remoteData.activity[0].inputTokens).toBe(expected.activity.inputTokens);
  expect(remoteData.records.every(record => record.machine === "auriga-macmini")).toBe(true);
  expect(sessionAnalysis(["grok"], { ...query, machine: "local" }, 0).recordCount).toBe(expected.recordCount);
  expect(sessionAnalysis(["grok"], query, 0).recordCount).toBe(expected.recordCount + readGrokSessionSourceFrom(local, query).recordCount);
});

it("Antigravity merges per machine without duplicate model rows", () => {
  const analytics = JSON.parse(readFileSync(join(__dirname, "../../../../integrations/antigravity/fixtures/analytics.v1.json"), "utf8")) as AntigravityAnalytics;
  db.upsertMachineSnapshot({ id: "auriga-macmini" }, "antigravity", Date.now(), JSON.stringify({ analytics, invocations: [] }));
  db.upsertMachineSnapshot({ id: "other-mac" }, "antigravity", Date.now(), JSON.stringify({ analytics, invocations: [] }));
  const scoped = { ...query, from: 0, to: Date.parse("2026-12-01T00:00:00Z"), tab: "models" as const };
  const single = sessionAnalysis(["antigravity"], { ...scoped, machine: "auriga-macmini" }, 0);
  const merged = sessionAnalysis(["antigravity"], scoped, 0);
  expect(merged.activity[0].inputTokens).toBe((single.activity[0].inputTokens ?? 0) * 2);
  expect(merged.models).toHaveLength(single.models.length);
  expect(merged.models.find(model => model.model === "gemini-3-pro")?.input).toBe((single.models.find(model => model.model === "gemini-3-pro")?.input ?? 0) * 2);
});

it("usage comparison sums remote Grok", () => {
  writeGrokSessionSourceFixture(join(root, "grok"), (day, hour) => new Date(2026, 10, day, hour).getTime());
  const local = loadGrokSessions()!;
  db.upsertMachineSnapshot({ id: "auriga-macmini" }, "grok_sessions", Date.now(), JSON.stringify(loadGrokSessions("auriga-macmini")));
  const range = { from: query.from, to: query.to };
  const baseline = grokActivity(local, range);
  const merged = getProviderActivity(range, ["grok"]);
  expect(merged.grok?.inputTokens).toBe((baseline.inputTokens ?? 0) * 2);
  expect(merged.grok?.sessions).toBe((baseline.sessions ?? 0) * 2);
});

function grokActivity(inputs: NonNullable<ReturnType<typeof loadGrokSessions>>, range: { from: number; to: number }) {
  return readGrokSessionSourceFrom(inputs, { ...query, ...range }).activity;
}

it("usage comparison sums remote Antigravity", () => {
  const analytics = JSON.parse(readFileSync(join(__dirname, "../../../../integrations/antigravity/fixtures/analytics.v1.json"), "utf8")) as AntigravityAnalytics;
  for (const id of ["auriga-macmini", "other-mac"]) {
    db.upsertMachineSnapshot({ id }, "antigravity", Date.now(), JSON.stringify({ analytics, invocations: null }));
  }
  const row = getProviderActivity({ from: 0, to: Date.parse("2026-12-01T00:00:00Z") }, ["antigravity"]).antigravity;
  expect(row?.inputTokens).toBe(analytics.cli!.totals.inputTokens * 2);
  expect(row?.outputTokens).toBe(analytics.cli!.totals.outputTokens * 2);
});

it("usage comparison ranks Antigravity models across machines", () => {
  const analytics = JSON.parse(readFileSync(join(__dirname, "../../../../integrations/antigravity/fixtures/analytics.v1.json"), "utf8")) as AntigravityAnalytics;
  const second = structuredClone(analytics);
  second.cli!.byModel = [{ model: "gemini-3-flash", inputTokens: 300_000, outputTokens: 10_000, sessions: 1 }];
  second.cli!.totals = { inputTokens: 300_000, outputTokens: 10_000 };
  db.upsertMachineSnapshot({ id: "auriga-macmini" }, "antigravity", Date.now(), JSON.stringify({ analytics, invocations: null }));
  db.upsertMachineSnapshot({ id: "other-mac" }, "antigravity", Date.now(), JSON.stringify({ analytics: second, invocations: null }));
  const row = getProviderActivity({ from: 0, to: Date.parse("2026-12-01T00:00:00Z") }, ["antigravity"]).antigravity;
  expect(row?.topModel).toBe("gemini-3-flash");
});

it("session analysis ranks Antigravity top model on sessions and tools tabs", () => {
  const analytics = JSON.parse(readFileSync(join(__dirname, "../../../../integrations/antigravity/fixtures/analytics.v1.json"), "utf8")) as AntigravityAnalytics;
  const second = structuredClone(analytics);
  second.cli!.byModel = [{ model: "gemini-3-flash", inputTokens: 300_000, outputTokens: 10_000, sessions: 1 }];
  second.cli!.totals = { inputTokens: 300_000, outputTokens: 10_000 };
  db.upsertMachineSnapshot({ id: "auriga-macmini" }, "antigravity", Date.now(), JSON.stringify({ analytics, invocations: [] }));
  db.upsertMachineSnapshot({ id: "other-mac" }, "antigravity", Date.now(), JSON.stringify({ analytics: second, invocations: [] }));
  for (const tab of ["sessions", "tools"] as const) {
    const data = sessionAnalysis(["antigravity"], { ...query, from: 0, to: Date.parse("2026-12-01T00:00:00Z"), tab }, 0);
    expect(data.activity[0].topModel).toBe("gemini-3-flash");
  }
});

it("recomputes Antigravity model latency from calls across machines", () => {
  const completedAt = "2026-11-29T10:00:00.000Z";
  db.upsertMachineSnapshot({ id: "auriga-macmini" }, "antigravity", Date.now(), JSON.stringify({ analytics: null, invocations: [{ model: "gemini", completedAt, durationMs: 100 }] }));
  db.upsertMachineSnapshot({ id: "other-mac" }, "antigravity", Date.now(), JSON.stringify({ analytics: null, invocations: [{ model: "gemini", completedAt, durationMs: 300 }] }));
  const data = sessionAnalysis(["antigravity"], { ...query, from: 0, to: Date.parse("2026-12-01T00:00:00Z"), tab: "models" }, 0);
  expect(data.models).toEqual([expect.objectContaining({ model: "gemini", calls: 2, medianMs: 200, p95Ms: 300 })]);
});

it("keeps healthy Grok and Antigravity machines when another snapshot is malformed", () => {
  writeGrokSessionSourceFixture(join(root, "grok"), (day, hour) => new Date(2026, 10, day, hour).getTime());
  const healthy = loadGrokSessions("healthy")!;
  db.upsertMachineSnapshot({ id: "healthy" }, "grok_sessions", Date.now(), JSON.stringify(healthy));
  db.upsertMachineSnapshot({ id: "broken" }, "grok_sessions", Date.now(), JSON.stringify([{ ...healthy[0], turns: [{ at: 1, models: null }] }]));
  const grok = sessionAnalysis(["grok"], { ...query, machine: undefined }, 0);
  expect(grok.unavailable).toEqual([]);
  expect(grok.recordCount).toBeGreaterThan(0);
  expect(grok.records.some(record => record.machine === "healthy")).toBe(true);
  expect(grok.records.some(record => record.machine === "broken")).toBe(false);
  expect(getProviderActivity({ from: query.from, to: query.to }, ["grok"]).grok?.inputTokens).toBeGreaterThan(0);

  const analytics = JSON.parse(readFileSync(join(__dirname, "../../../../integrations/antigravity/fixtures/analytics.v1.json"), "utf8")) as AntigravityAnalytics;
  db.upsertMachineSnapshot({ id: "healthy" }, "antigravity", Date.now(), JSON.stringify({ analytics, invocations: [] }));
  db.upsertMachineSnapshot({ id: "broken" }, "antigravity", Date.now(), JSON.stringify({ analytics: { cli: { daily: [null] } }, invocations: [] }));
  const ag = sessionAnalysis(["antigravity"], { ...query, from: 0, to: Date.parse("2026-12-01T00:00:00Z"), tab: "models" }, 0);
  expect(ag.unavailable).toEqual([]);
  expect(ag.activity[0].inputTokens).toBe(analytics.cli!.totals.inputTokens);
  expect(ag.models.some(model => model.model === "gemini-3-pro")).toBe(true);
  expect(getProviderActivity({ from: 0, to: Date.parse("2026-12-01T00:00:00Z") }, ["antigravity"]).antigravity?.inputTokens).toBe(analytics.cli!.totals.inputTokens);
});

it("skips invalid-JSON snapshot rows without hiding healthy machines", () => {
  const now = Date.now();
  const invalidRow = db.getDb().prepare(`
    INSERT INTO machine_snapshots (machine_id, kind, generated_at, received_at, label, payload)
    VALUES (?, ?, ?, ?, NULL, ?)
  `);
  writeGrokSessionSourceFixture(join(root, "grok"), (day, hour) => new Date(2026, 10, day, hour).getTime());
  const healthyGrok = loadGrokSessions("healthy")!;
  db.upsertMachineSnapshot({ id: "healthy" }, "grok_sessions", now, JSON.stringify(healthyGrok));
  invalidRow.run("broken", "grok_sessions", now, now + 1, "{invalid JSON");
  expect(db.listMachineSnapshots("grok_sessions").map(row => row.machine_id)).toEqual(["healthy"]);
  const grok = sessionAnalysis(["grok"], query, 0);
  expect(grok.unavailable).toEqual([]);
  expect(grok.records.some(record => record.machine === "healthy")).toBe(true);
  expect(getProviderActivity({ from: query.from, to: query.to }, ["grok"]).grok?.inputTokens).toBeGreaterThan(0);

  const analytics = JSON.parse(readFileSync(join(__dirname, "../../../../integrations/antigravity/fixtures/analytics.v1.json"), "utf8")) as AntigravityAnalytics;
  db.upsertMachineSnapshot({ id: "healthy" }, "antigravity", now, JSON.stringify({ analytics, invocations: [] }));
  invalidRow.run("broken", "antigravity", now, now + 1, "{invalid JSON");
  expect(db.listMachineSnapshots("antigravity").map(row => row.machine_id)).toEqual(["healthy"]);
  const agQuery = { ...query, from: 0, to: Date.parse("2026-12-01T00:00:00Z"), tab: "models" as const };
  const ag = sessionAnalysis(["antigravity"], agQuery, 0);
  expect(ag.unavailable).toEqual([]);
  expect(ag.activity[0].inputTokens).toBe(analytics.cli!.totals.inputTokens);
  expect(getProviderActivity({ from: agQuery.from, to: agQuery.to }, ["antigravity"]).antigravity?.inputTokens).toBe(analytics.cli!.totals.inputTokens);
});
