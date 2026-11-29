import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GET as usage } from "@/app/api/usage/antigravity/route";
import { GET as timings } from "@/app/api/usage/antigravity/invocations/route";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ag-api-"));
  vi.stubEnv("ANTIGRAVITY_USAGE_DIR", dir);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

describe("Antigravity timing routes", () => {
  it("reports missing sources and supports running only the invocation hooks", async () => {
    expect((await usage()).status).toBe(404);
    expect((await timings()).status).toBe(404);
    const completedAt = "2026-10-02T09:00:00.000Z";
    const calls = [100, 200, 300, 400].map(durationMs => ({ durationMs, model: null, completedAt, lastUserInput: "private" }));
    writeFileSync(join(dir, "invocations.json"), JSON.stringify({ version: 1, calls }));
    const response = await (await usage()).json();
    expect(response.data.invocationSummary).toEqual({ calls: 4, medianMs: 250, p95Ms: 400, lastCompletedAt: completedAt });
    expect(await (await timings()).text()).not.toContain("private");
  });

  it("preserves readable history when timing data is malformed", async () => {
    writeFileSync(join(dir, "invocations.json"), "{}");
    expect((await timings()).status).toBe(502);
    expect((await usage()).status).toBe(502);
    writeFileSync(join(dir, "history.json"), JSON.stringify({
      conversations: 2, steps: 11, lastActivity: null, observedAt: "2026-10-02T09:00:00Z",
    }));
    const { data } = await (await usage()).json();
    expect(data.history.steps).toBe(11);
    expect(data.warnings.join(" ")).toMatch(/invocation timing/);
  });
});
