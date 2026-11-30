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
