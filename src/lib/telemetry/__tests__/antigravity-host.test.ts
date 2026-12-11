import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const TEST_TIMEOUT_MS = 300_000;

function runPythonSuite(args: string[]): void {
  const result = spawnSync("python3", args, {
    cwd: repoRoot,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    encoding: "utf8",
    timeout: TEST_TIMEOUT_MS - 5_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
  expect(result.status, `python3 ${args.join(" ")} failed (signal=${result.signal ?? "none"}):\n${output}`).toBe(0);
}

describe("antigravity host Python suites", () => {
  it("collector suite", () => {
    runPythonSuite(["integrations/antigravity/test_collector.py", "-v"]);
  }, TEST_TIMEOUT_MS);

  it("hooks suites (invocation hook, launch info)", () => {
    runPythonSuite(["-m", "unittest", "discover", "-s", "hooks/tests", "-p", "test_*.py"]);
  }, TEST_TIMEOUT_MS);
});
