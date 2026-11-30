import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadGrokSessions, readGrokActivity, readGrokActivityFrom,
  readGrokSessionSource, readGrokSessionSourceFrom, scanGrokInputs,
} from "@/lib/analytics/grok-sessions";
import { readAntigravitySessionSourceFrom } from "@/lib/analytics/antigravity-session-source";
import type { SessionQuery } from "@/lib/analytics/session-types";
import type { AntigravityAnalytics } from "@/lib/providers/antigravity-analytics";
import { writeGrokSessionSourceFixture } from "@/lib/__tests__/fixtures/grok-session-source-fixture";

const at = Date.parse("2026-11-20T10:00:00.000Z");
const range = { from: at - 1000, to: at + 60_000 };
const query: SessionQuery = { ...range, tab: "sessions", sort: "time", order: "desc", limit: 50 };
const roots: string[] = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "grok-reader-split-"));
  roots.push(root);
  vi.stubEnv("GROK_SESSIONS_DIR", root);
  const dir = join(root, "private-project", "private-session-id");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "summary.json"), JSON.stringify({ created_at: new Date(at).toISOString(), session_summary: "SECRET PROMPT" }));
  writeFileSync(join(dir, "usage.json"), JSON.stringify({ turns: [{
    turnNumber: 1, endedAt: new Date(at + 1000).toISOString(), inputTokens: 20,
    cachedReadTokens: 5, outputTokens: 3, prompt: "SECRET PROMPT",
    modelUsage: { "grok-4": { inputTokens: 20, cachedReadTokens: 5, outputTokens: 3, modelCalls: 1 } },
  }], session: { inputTokens: 20, outputTokens: 3 } }));
  writeFileSync(join(dir, "events.jsonl"), JSON.stringify({
    type: "tool_started", ts: new Date(at + 2000).toISOString(), tool_name: "read_file", prompt: "SECRET PROMPT",
  }) + "\n");
}

function multiSessionFixture(): SessionQuery {
  const root = mkdtempSync(join(tmpdir(), "grok-reader-split-multi-"));
  roots.push(root);
  vi.stubEnv("GROK_SESSIONS_DIR", root);
  writeGrokSessionSourceFixture(root, (day, hour) => new Date(2026, 10, day, hour).getTime());
  return {
    from: new Date(2026, 10, 18).getTime(), to: new Date(2026, 10, 21).getTime(),
    tab: "sessions", sort: "time", order: "desc", limit: 50,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

describe("reader load and compute split", () => {
  it("scanGrokInputs over loaded inputs equals the file-based result", () => {
    const multiQuery = multiSessionFixture();
    const inputs = loadGrokSessions()!;
    const multiRange = { from: multiQuery.from, to: multiQuery.to };
    expect(inputs).toHaveLength(3);
    expect(scanGrokInputs(inputs, multiRange).activity).toEqual(readGrokActivity(multiRange));
    expect(readGrokActivityFrom(inputs, multiRange)).toEqual(readGrokActivity(multiRange));
    expect(readGrokSessionSourceFrom(inputs, multiQuery)).toEqual(readGrokSessionSource(multiQuery));
    expect(readGrokSessionSource(multiQuery).recordCount).toBe(2);
  });

  it("inputs survive a JSON round trip", () => {
    fixture();
    const inputs = loadGrokSessions()!;
    const roundTripped = JSON.parse(JSON.stringify(inputs));
    expect(readGrokSessionSourceFrom(roundTripped, query)).toEqual(readGrokSessionSourceFrom(inputs, query));
  });

  it("loaded Grok records carry their source machine", () => {
    fixture();
    const inputs = loadGrokSessions("remote-host")!;
    const source = readGrokSessionSourceFrom(inputs, { ...query, machine: "remote-host" });
    expect(source.recordCount).toBe(1);
    expect(source.records[0].machine).toBe("remote-host");
    expect(readGrokSessionSourceFrom(inputs, { ...query, machine: "local" }).recordCount).toBe(0);
  });

  it("inputs carry no text", () => {
    fixture();
    const inputs = loadGrokSessions()!;
    const serialized = JSON.stringify(inputs);
    expect(serialized).not.toContain("SECRET PROMPT");
    expect(serialized).not.toContain("private-project");
    expect(serialized).not.toContain("private-session-id");
    expect(JSON.parse(serialized)).toEqual(inputs);
    const strings: string[] = [];
    const visit = (value: unknown): void => {
      if (typeof value === "string") strings.push(value);
      else if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") Object.values(value).forEach(visit);
    };
    visit(inputs);
    expect(strings.every((value) => value.length <= 128)).toBe(true);
  });

  it("readAntigravitySessionSourceFrom tags records with the machine passed", () => {
    const analytics = JSON.parse(readFileSync(join(__dirname, "../../../../integrations/antigravity/fixtures/analytics.v1.json"), "utf8")) as AntigravityAnalytics;
    const calls = [{ model: "gemini-3-pro", completedAt: new Date(at).toISOString(), durationMs: 100 }];
    const source = readAntigravitySessionSourceFrom(analytics, calls, { ...query, from: 0, to: Date.parse("2026-12-01T00:00:00.000Z") }, "remote-host");
    expect(source.records.length).toBeGreaterThan(0);
    expect(source.records.every((record) => record.machine === "remote-host")).toBe(true);
  });
});
