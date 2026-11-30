import { afterEach, describe, expect, it, vi } from "vitest";
import { constants, mkdtempSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBoundedSnapshot } from "../antigravity-analytics";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, openSync: vi.fn(actual.openSync), readdirSync: vi.fn(actual.readdirSync) };
});

const directories: string[] = [];
const unreadable = "snapshot is unreadable";

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "antigravity-stale-dentry-"));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  vi.clearAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("readBoundedSnapshot stale directory entry", () => {
  it("retries once after ENOENT and reads the replaced file", () => {
    const directory = scratch();
    const path = join(directory, "quota.json");
    writeFileSync(path, '{"quota":42}');
    vi.mocked(openSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("stale entry"), { code: "ENOENT" });
    });

    expect(readBoundedSnapshot(path, 1024, unreadable)).toBe('{"quota":42}');
    expect(readdirSync).toHaveBeenCalledTimes(1);
    expect(readdirSync).toHaveBeenCalledWith(directory);
    expect(openSync).toHaveBeenCalledTimes(2);
    expect(openSync).toHaveBeenNthCalledWith(2, path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  });

  it("returns null when the file is still missing after the refresh", () => {
    const directory = scratch();
    const path = join(directory, "missing.json");

    expect(readBoundedSnapshot(path, 1024, unreadable)).toBeNull();
    expect(readdirSync).toHaveBeenCalledTimes(1);
    expect(readdirSync).toHaveBeenCalledWith(directory);
    expect(openSync).toHaveBeenCalledTimes(2);
  });

  it("a non-ENOENT open error still throws the unreadable error, without retry", () => {
    const path = join(scratch(), "quota.json");
    vi.mocked(openSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    });

    expect(() => readBoundedSnapshot(path, 1024, unreadable)).toThrow(unreadable);
    expect(readdirSync).not.toHaveBeenCalled();
    expect(openSync).toHaveBeenCalledTimes(1);
  });
});
