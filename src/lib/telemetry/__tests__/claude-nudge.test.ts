import { homedir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeProjectsRoot, claudeTranscriptSession, drainNudgedTranscripts, nudgeClaudeTranscript, resolveTranscriptPath }
  from "@/lib/telemetry/claude-calls";
import { SID } from "./fixtures/claude-lines";

describe("transcript nudge", () => {
  const savedDir = process.env.CLAUDE_PROJECTS_DIR;
  beforeEach(() => { drainNudgedTranscripts(); });
  afterEach(() => {
    if (savedDir === undefined) delete process.env.CLAUDE_PROJECTS_DIR; else process.env.CLAUDE_PROJECTS_DIR = savedDir;
    drainNudgedTranscripts();
  });

  it("maps a host transcript path into the projects dir and ignores everything else", () => {
    const D = "/claude-projects", F = `-Users-me-myproj/${SID}.jsonl`;
    expect(resolveTranscriptPath(`/Users/me/.claude/projects/${F}`, D)).toBe(`${D}/${F}`);          // Docker: host path → mount
    expect(resolveTranscriptPath(`${D}/${F}`, D)).toBe(`${D}/${F}`);                                // next dev: already inside
    for (const bad of [`/Users/me/.grok/sessions/x/${SID}.jsonl`, `/Users/me/.claude/projects/../../etc/passwd`,
      `/Users/me/.claude/projects/-p/../../x/${SID}.jsonl`, `/Users/me/.claude/projects/-p/${SID}/subagents/agent-a1.jsonl`,
      `/Users/me/.claude/projects/-p/notes.jsonl`, "", "x".repeat(2000), 42, null]) expect(resolveTranscriptPath(bad, D)).toBeNull();
    process.env.CLAUDE_PROJECTS_DIR = D;
    expect(claudeTranscriptSession(`/Users/me/.claude/projects/-Users-me-myproj/${SID.toUpperCase()}.jsonl`)).toBe(SID);
    expect(claudeTranscriptSession(`/Users/me/.grok/sessions/x/${SID}.jsonl`)).toBeNull();
    nudgeClaudeTranscript(`/Users/me/.claude/projects/${F}`); nudgeClaudeTranscript(`/Users/me/.claude/projects/${F}`);
    nudgeClaudeTranscript("/etc/passwd");
    expect(drainNudgedTranscripts()).toEqual([`${D}/${F}`]);
    expect(drainNudgedTranscripts()).toEqual([]);
  });

  it("shares the nudge registry between separately loaded copies of the module", async () => {
    process.env.CLAUDE_PROJECTS_DIR = "/claude-projects";
    const a = await import("@/lib/telemetry/claude-calls"); vi.resetModules(); const b = await import("@/lib/telemetry/claude-calls");
    expect(a.nudgeClaudeTranscript).not.toBe(b.nudgeClaudeTranscript);                              // two instances, as a route bundle and instrumentation can be
    a.nudgeClaudeTranscript(`/Users/me/.claude/projects/-Users-me-myproj/${SID}.jsonl`);
    expect(b.drainNudgedTranscripts()).toEqual([`/claude-projects/-Users-me-myproj/${SID}.jsonl`]);
  });

  it("keeps the newest 256 nudges, rejects NUL bytes and falls back to ~/.claude/projects", () => {
    delete process.env.CLAUDE_PROJECTS_DIR;
    const root = join(homedir(), ".claude", "projects");
    expect(claudeProjectsRoot()).toBe(root);
    expect(resolveTranscriptPath(`${root}/-p/${SID}.jsonl\0`, root)).toBeNull();
    const file = (i: number) => `-p${i}/${SID}.jsonl`;
    for (let i = 0; i < 300; i++) nudgeClaudeTranscript(`/Users/me/.claude/projects/${file(i)}`);
    nudgeClaudeTranscript(`/Users/me/.claude/projects/${file(44)}`);                                // a repeat counts as the newest
    expect(drainNudgedTranscripts()).toEqual([...Array.from({ length: 255 }, (_, k) => `${root}/${file(45 + k)}`), `${root}/${file(44)}`]);
  });
});
