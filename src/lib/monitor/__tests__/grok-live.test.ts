import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readGrokLive } from "../grok-live";

const NOW = Date.parse("2026-11-29T12:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);
const callId = (sessionId: string, kind: string, at: number, tool = "") =>
  digest([sessionId, kind, at, tool].join(":") + ":0");
const event = (type: string, at: number, fields: Record<string, unknown> = {}) => ({ type, ts: iso(at), ...fields });

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  roots.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function fixture(project: string, session: string, events?: unknown[], files: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "grok-live-"));
  roots.push(root);
  vi.stubEnv("GROK_SESSIONS_DIR", root);
  const dir = join(root, project, session);
  mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
  }
  if (events) {
    const log = join(dir, "events.jsonl");
    writeFileSync(log, events.map((row) => JSON.stringify(row)).join("\n") + "\n");
    utimesSync(log, new Date(NOW), new Date(NOW));
  }
  return digest(`${project}\0${session}`);
}

describe("readGrokLive", () => {
  it("does not turn Gemini or other quota files into activity", () => {
    fixture("app", "quota-only", undefined, {
      "gemini-quota.json": { provider: "gemini", model: "gemini-2.5-pro", percentUsed: 12, type: "turn_started", prompt: "SECRET_QUOTA" },
      "quota.json": { provider: "openai", calls: [{ kind: "started", model: "gpt-5" }] },
      "usage.json": { weekly: { percentage: 40 }, type: "tool_started", tool_name: "read_file" },
    });
    expect(readGrokLive(NOW)).toEqual({ state: "missing", calls: [] });
  });

  it("reports the current unmatched turn", () => {
    const sessionId = fixture("secret-cwd", "secret-session", [
      event("turn_started", NOW - 10 * MIN, { model_id: "grok-4.7" }),
    ], { "gemini-quota.json": { model: "gemini-2.5-pro", prompt: "SECRET_QUOTA", type: "turn_started" } });
    const result = readGrokLive(NOW);
    expect(result).toEqual({
      state: "ready",
      calls: [{ id: callId(sessionId, "started", NOW - 10 * MIN), sessionId, model: "grok-4.7", kind: "started", at: NOW - 10 * MIN }],
    });
    expect(JSON.stringify(result)).not.toContain("SECRET_QUOTA");
    expect(JSON.stringify(result)).not.toContain("secret-session");
  });

  it("drops the active turn once it ends", () => {
    const sessionId = fixture("app", "done-turn", [
      event("turn_started", NOW - 4 * MIN, { model_id: "grok-4.7" }),
      event("turn_ended", NOW - MIN, { outcome: "completed" }),
    ]);
    expect(readGrokLive(NOW)).toEqual({
      state: "ready",
      calls: [{
        id: callId(sessionId, "completed", NOW - MIN),
        sessionId, model: "grok-4.7", kind: "completed", at: NOW - MIN, startedAt: NOW - 4 * MIN,
      }],
    });
  });

  it("keeps tool activity from the last 5 minutes", () => {
    const sessionId = fixture("app", "tools", [
      event("tool_started", NOW - 8 * MIN, { tool_name: "grep" }),
      event("tool_started", NOW - 2 * MIN, { tool_name: "read_file" }),
      event("tool_completed", NOW - 20_000, { tool_name: "read_file", outcome: "success" }),
    ]);
    expect(readGrokLive(NOW)).toEqual({
      state: "ready",
      calls: [
        { id: callId(sessionId, "tool_result", NOW - 20_000, "read_file"), sessionId, model: null, kind: "tool_result", at: NOW - 20_000, tool: "read_file" },
        { id: callId(sessionId, "tool_call", NOW - 2 * MIN, "read_file"), sessionId, model: null, kind: "tool_call", at: NOW - 2 * MIN, tool: "read_file" },
      ],
    });
  });

  it("drops turns outside the 30 minute source ttl and does not leave a finished turn active", () => {
    fixture("app", "stale", [
      event("turn_started", NOW - 31 * MIN, { model_id: "grok-4.7" }),
      event("turn_started", NOW - 20 * MIN, { model_id: "grok-4.7" }),
      event("turn_ended", NOW - 6 * MIN, { outcome: "completed" }),
      event("tool_started", NOW - 6 * MIN, { tool_name: "read_file" }),
    ]);
    expect(readGrokLive(NOW)).toEqual({ state: "ready", calls: [] });
  });

  it("rejects paths and omits private content", () => {
    const secret = "SECRET_PROMPT_TEXT";
    const sessionId = fixture("secret-cwd", "secret-session", [
      event("turn_started", NOW - 2 * MIN, { model_id: "/Users/private/.grok/auth.json", prompt: secret, thought: "hidden thought" }),
      event("turn_started", NOW - MIN, { model_id: "grok-4.7", prompt: secret + "x".repeat(9_000) }),
      event("tool_started", NOW - 40_000, { tool_name: "/Users/private/id_rsa", rawInput: { path: "/Users/private/notes" }, content: secret }),
      event("tool_completed", NOW - 20_000, { tool_name: "read_file", outcome: "success", rawOutput: secret }),
    ]);
    const result = readGrokLive(NOW);
    expect(result).toEqual({
      state: "ready",
      calls: [
        { id: callId(sessionId, "started", NOW - 2 * MIN), sessionId, model: null, kind: "started", at: NOW - 2 * MIN },
        { id: callId(sessionId, "tool_result", NOW - 20_000, "read_file"), sessionId, model: null, kind: "tool_result", at: NOW - 20_000, tool: "read_file" },
        { id: callId(sessionId, "tool_call", NOW - 40_000), sessionId, model: null, kind: "tool_call", at: NOW - 40_000 },
      ],
    });
    const text = JSON.stringify(result);
    for (const hidden of [secret, "hidden thought", "/Users/private", "auth.json", "id_rsa", "secret-session", "secret-cwd"]) {
      expect(text).not.toContain(hidden);
    }
  });
});
