import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The Grok session-source fixture shared by the existing reader tests and the split test. */
export function writeGrokSessionSourceFixture(root: string, at: (day: number, hour: number) => number): void {
  const model = "grok-4.3-heavy";
  const fixedTime = Date.parse("2026-11-20T10:00:00.000Z");
  const createdAt = (ms: number) => new Date(ms).toISOString().replace("Z", "000Z");
  const endedAt = (ms: number) => new Date(ms).toISOString().replace("Z", "000+00:00");
  const tokenBlock = (inputTokens: number, outputTokens: number, cachedReadTokens = 0) =>
    ({ inputTokens, outputTokens, cachedReadTokens, cacheCreationTokens: 0,
      reasoningTokens: Math.floor(outputTokens / 2), totalTokens: inputTokens + outputTokens,
      modelCalls: 1, costUsdTicks: 123_456 });
  const turn = (turnNumber: number, ms: number, input: number, output: number, name = model, cached = 0) => ({
    turnNumber, endedAt: endedAt(ms), ...tokenBlock(input, output, cached), turnCount: 1, primaryModelId: name,
    modelUsage: { [name]: tokenBlock(input, output, cached) },
  });
  const usage = (turns: ReturnType<typeof turn>[]) => {
    const total = tokenBlock(
      turns.reduce((sum, entry) => sum + entry.inputTokens, 0),
      turns.reduce((sum, entry) => sum + entry.outputTokens, 0),
      turns.reduce((sum, entry) => sum + entry.cachedReadTokens, 0),
    );
    return { sessionId: "SECRET-SESSION-ID", updatedAt: endedAt(fixedTime), turns,
      session: { ...total, turnCount: turns.length, primaryModelId: model, modelUsage: { [model]: total } } };
  };
  const summary = (ms: number, headless = false) => ({
    info: { id: "SECRET-SESSION-ID", cwd: "/Users/secret/cwd" }, session_summary: "SECRET SUMMARY",
    created_at: createdAt(ms), updated_at: createdAt(ms), num_messages: 3,
    ...(headless && { session_kind: "headless" }),
  });
  const event = (type: string, ms: number, fields: Record<string, unknown> = {}) =>
    JSON.stringify({ type, ts: new Date(ms).toISOString(), ...fields });
  const session = (name: string, files: Record<string, unknown>) => {
    const dir = join(root, "secret-project", name);
    mkdirSync(dir, { recursive: true });
    for (const [file, value] of Object.entries(files)) {
      writeFileSync(join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
    }
  };

  session("SECRET-SESSION-ID", {
    "summary.json": summary(at(19, 9), true),
    "usage.json": usage([turn(1, at(19, 10), 1000, 100, model, 400), turn(2, at(20, 11), 50, 5, "grok-4.3-fast")]),
    "events.jsonl": [
      event("tool_started", at(19, 10), { tool_name: "read_file" }),
      event("tool_completed", at(19, 10) + 1, { tool_name: "read_file", tool_call_id: "a", outcome: "success", duration_ms: 30 }),
      event("tool_started", at(19, 11), { tool_name: "run_command" }),
      event("tool_completed", at(19, 11) + 1, { tool_name: "run_command", tool_call_id: "b", outcome: "error", duration_ms: 90 }),
      event("tool_started", at(19, 12), { tool_name: "read_file" }),
      event("tool_completed", at(19, 12) + 1, { tool_name: "read_file", tool_call_id: "c", outcome: "success", duration_ms: 10 }),
      event("tool_started", at(19, 13), { tool_name: "/Users/secret/cwd" }),
    ].join("\n") + "\n",
  });
  session("older", {
    "summary.json": summary(at(10, 9)),
    "usage.json": usage([turn(1, at(10, 10), 7000, 700), turn(2, at(18, 8), 20, 2)]),
  });
  session("before-range", {
    "summary.json": summary(at(1, 9)),
    "usage.json": usage([turn(1, at(1, 10), 999, 99)]),
  });
}
