import { describe, expect, it } from "vitest";
import { call, sample, step } from "@/lib/telemetry/__tests__/fixtures/rows";
import { checkSyncBounds, SYNC_LIMITS } from "@/lib/sync/types";

const bytes = (value: string) => Buffer.byteLength(value, "utf8");
const codePoints = (value: string) => Array.from(value).length;
// "é" is two UTF-8 bytes, so 257 of them is 514 bytes in 257 UTF-16 units.
const over = (limit: number) => "é".repeat(Math.floor(limit / 2) + 1);
const at = (limit: number) => "é".repeat(limit / 2);

describe("checkSyncBounds", () => {
  it("publishes the agreed limits", () => {
    expect(SYNC_LIMITS).toEqual({ idBytes: 512, nameBytes: 256, pathBytes: 4096, previewCodePoints: 2000, textBytes: 65536, listEntries: 1000 });
  });

  it.each([
    ["sessions", { id: over(512) }, "id"],
    ["agents", { id: "a", parent_agent_id: over(512) }, "parent_agent_id"],
    ["agents", { id: "a", herdr_terminal: over(512) }, "herdr_terminal"],
    ["events", { source_id: over(512) }, "source_id"],
    ["model_calls", call({ call_id: over(512) }), "call_id"],
    ["tool_steps", step({ child_agent_id: over(512) }), "child_agent_id"],
    ["turns", { turn_id: over(512) }, "turn_id"],
    ["quota_samples", sample({ account_key: over(512) }), "account_key"],
    ["quota_samples", sample({ window_key: over(512) }), "window_key"],
    ["model_calls", call({ model: over(256) }), "model"],
    ["tool_steps", step({ tool_name: over(256) }), "tool_name"],
    ["token_usage", { model: over(256) }, "model"],
    ["events", { tool_name: over(256) }, "tool_name"],
    ["sessions", { cwd: over(4096) }, "cwd"],
    ["daily_usage", { project: over(4096) }, "project"],
  ])("rejects an oversized %s field (%#)", (stream, row, field) => {
    const error = checkSyncBounds({ [stream]: [{}, row] }, 5005);
    expect(error).toMatchObject({ status: 400, code: "INVALID_INPUT" });
    expect(error?.message).toContain(`${stream}[1].${field}`);
  });

  it("accepts identity, name and path fields exactly at their byte limits", () => {
    const payload = {
      sessions: [{ id: at(512), cwd: at(4096) }],
      model_calls: [call({ call_id: at(512), model: at(256), source_ref: JSON.stringify({ path: at(4096), offset: 0, line: 1 }) })],
    };
    expect(checkSyncBounds(payload, 5005)).toBeNull();
    expect(payload.sessions[0].id).toBe(at(512));
  });

  it("rejects an oversized deletion key part and source_ref path", () => {
    expect(checkSyncBounds({ deletions: [{ table_name: "model_calls", row_key: JSON.stringify(["anthropic", over(512)]), deleted_at: 1 }] }, 5005))
      .toMatchObject({ status: 400, message: expect.stringContaining("deletions[0].row_key") });
    expect(checkSyncBounds({ tool_steps: [step({ source_ref: JSON.stringify({ path: over(4096), offset: 0, line: 1 }) })] }, 5005))
      .toMatchObject({ status: 400, message: expect.stringContaining("tool_steps[0].source_ref") });
  });

  it("keeps the first 1,000 file-list entries instead of rejecting a long list, and truncates long entries", () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => `src/f${i}.ts`);
    const files = (n: number) => JSON.stringify(list(n));
    const longStep = step({ files_affected: JSON.stringify([...list(1000), "y".repeat(5000)].reverse()) });
    const longEvent = { files_affected: files(1001) };
    expect(checkSyncBounds({ tool_steps: [longStep], events: [longEvent] }, 5005)).toBeNull();
    const stepFiles: string[] = JSON.parse(longStep.files_affected!);
    expect(stepFiles).toHaveLength(1000);
    expect(bytes(stepFiles[0])).toBe(4096);
    expect(stepFiles.slice(1)).toEqual(list(1000).reverse().slice(0, 999));
    expect(JSON.parse(longEvent.files_affected)).toEqual(list(1000));
    const longEntry = { files_affected: JSON.stringify(["a.ts", "x".repeat(5000)]) };
    const ok = step(longEntry);
    expect(checkSyncBounds({ tool_steps: [ok, step({ files_affected: files(1000) })] }, 5005)).toBeNull();
    const stored: string[] = JSON.parse(ok.files_affected!);
    expect(stored[0]).toBe("a.ts");
    expect(bytes(stored[1])).toBe(4096);
  });

  it("truncates free text instead of rejecting it", () => {
    const astral = "😀".repeat(2500);
    const big = "é".repeat(40_000); // 80,000 bytes
    const callRow = call({ preview: astral, stop_reason: big });
    const stepRow = step({ input_preview: astral, result_preview: "short" });
    const session = { id: "s", metadata: big };
    const agent = { id: "a", description: big, metadata: big };
    const event = { source_id: "e", summary: big, content: big, files_affected: big };
    expect(checkSyncBounds({ sessions: [session], agents: [agent], events: [event], model_calls: [callRow], tool_steps: [stepRow] }, 5005)).toBeNull();
    expect(codePoints(callRow.preview!)).toBe(2000);
    expect(callRow.preview).toBe("😀".repeat(2000));
    expect(codePoints(stepRow.input_preview!)).toBe(2000);
    expect(stepRow.result_preview).toBe("short");
    for (const value of [callRow.stop_reason!, session.metadata, agent.description, agent.metadata, event.summary, event.content, event.files_affected]) {
      expect(bytes(value)).toBeLessThanOrEqual(65536);
      expect(bytes(value)).toBeGreaterThan(65530);
      expect(value).not.toContain("�");
    }
  });

  it("caps the total rows across all streams in one request", () => {
    const rows = (n: number) => Array.from({ length: n }, () => ({}));
    expect(checkSyncBounds({ sessions: rows(3), events: rows(2) }, 5)).toBeNull();
    expect(checkSyncBounds({ sessions: rows(3), events: rows(2), snapshots: rows(1) }, 5))
      .toMatchObject({ status: 413, code: "BATCH_TOO_LARGE" });
  });
});
