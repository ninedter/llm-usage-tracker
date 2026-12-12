import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "llm-usage-tracker-token-repair-"));
  process.env.LLM_DATA_DIR = tmpDir;
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

import { getDb, repairCodexTokenSnapshots } from "@/lib/db";

// Rows the old watcher left behind: each one a snapshot of the session's
// cumulative total, so summing them counted the same tokens more than once.
describe("repairCodexTokenSnapshots", () => {
  const insert = (machine: string, session: string, model: string, provider: string, i: number, o: number, c: number) =>
    getDb().prepare(`
      INSERT INTO token_usage (machine_id, session_id, model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 1)
    `).run(machine, session, model, provider, i, o, c);

  const total = (machine: string, session: string) =>
    getDb().prepare(`
      SELECT SUM(input_tokens) AS i, SUM(output_tokens) AS o, SUM(cache_read_tokens) AS c, COUNT(*) AS n
      FROM token_usage WHERE machine_id = ? AND session_id = ?
    `).get(machine, session) as { i: number; o: number; c: number; n: number };

  it("makes each session add up to its latest Codex total, keeps every row, and runs only once", () => {
    const d = getDb();
    d.prepare("DELETE FROM app_settings WHERE key = 'migration:codex_token_deltas_v1'").run();

    insert("local", "codex:a", "codex", "openai", 1_204_745, 143_250, 39_606_144);
    insert("local", "codex:a", "gpt-6.2-astra", "openai", 651_765, 84_798, 20_410_240);
    insert("mac-2", "codex:b", "gpt-6-sol", "openai", 100, 10, 50);
    insert("mac-2", "codex:b", "gpt-6.1-sol", "openai", 180, 25, 90);
    insert("local", "codex:single", "gpt-6.2-astra", "openai", 7, 1, 3);
    insert("local", "claude:x", "claude-opus-5-5", "anthropic", 10, 1, 0);
    insert("local", "claude:x", "claude-fable-5-2", "anthropic", 20, 2, 0);

    const seqBefore = (d.prepare("SELECT sync_seq FROM token_usage WHERE session_id = 'codex:a' AND model = 'codex'").get() as { sync_seq: number }).sync_seq;

    expect(repairCodexTokenSnapshots(d)).toBe(4);

    expect(total("local", "codex:a")).toEqual({ i: 1_204_745, o: 143_250, c: 39_606_144, n: 2 });
    expect(total("mac-2", "codex:b")).toEqual({ i: 180, o: 25, c: 90, n: 2 });
    expect(total("local", "codex:single")).toEqual({ i: 7, o: 1, c: 3, n: 1 });
    expect(total("local", "claude:x")).toEqual({ i: 30, o: 3, c: 0, n: 2 }); // Claude rows are not snapshots

    const astra = d.prepare("SELECT input_tokens FROM token_usage WHERE session_id = 'codex:a' AND model = 'gpt-6.2-astra'").get() as { input_tokens: number };
    expect(astra.input_tokens).toBe(1_204_745); // the placeholder's growth went to the model before it

    // An updated row gets a new sync_seq, which is what re-sends it to the hub.
    const seqAfter = (d.prepare("SELECT sync_seq FROM token_usage WHERE session_id = 'codex:a' AND model = 'codex'").get() as { sync_seq: number }).sync_seq;
    expect(seqAfter).toBeGreaterThan(seqBefore);

    // Already-repaired rows are increments now; a second pass would corrupt them.
    expect(repairCodexTokenSnapshots(d)).toBe(0);
    expect(total("local", "codex:a")).toEqual({ i: 1_204_745, o: 143_250, c: 39_606_144, n: 2 });
  });
});
