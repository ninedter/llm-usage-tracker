import { appendFileSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAppended } from "../tail";

const oversizedFixture = "a\n" + "x".repeat(100) + "\nb\n";

describe("readAppended", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "telemetry-tail-"));
    file = join(dir, "events.jsonl");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("skips an oversized record and resumes at the next line", () => {
    writeFileSync(file, oversizedFixture);
    const first = readAppended(file, 0, { maxBytes: 10 });
    expect(first).toEqual({
      text: "a\n", consumed: 2, size: 105, mtimeMs: statSync(file).mtimeMs, reset: false, skipped: false,
    });

    let slice = readAppended(file, 2, { maxBytes: 10 });
    expect(slice).toMatchObject({ text: "", skipped: true, consumed: 12 });

    while (slice.skipped) {
      const fromByte = slice.consumed;
      slice = readAppended(file, fromByte, { maxBytes: 10, skipPartial: true });
      if (slice.skipped) {
        expect(slice).toMatchObject({ text: "", consumed: fromByte + 10 });
        expect(slice.consumed).toBeLessThan(105);
      }
    }
    expect(slice).toMatchObject({ text: "b\n", consumed: 105, skipped: false });
  });

  it("stops before a half-written line", () => {
    writeFileSync(file, oversizedFixture);
    appendFileSync(file, '{"half');
    expect(readAppended(file, 105)).toMatchObject({ text: "", consumed: 105, skipped: false });

    appendFileSync(file, '":true}\n');
    expect(readAppended(file, 105)).toMatchObject({ text: '{"half":true}\n', consumed: 119 });
  });

  it("resets when the file shrinks", () => {
    writeFileSync(file, oversizedFixture);
    const { consumed } = readAppended(file, 0);
    writeFileSync(file, "z\n");
    expect(readAppended(file, consumed, { skipPartial: true })).toMatchObject({
      reset: true, text: "z\n", consumed: 2, skipped: false,
    });
  });

  it("returns a complete line when the byte limit ends at its newline", () => {
    writeFileSync(file, "貓\nb\n");
    expect(readAppended(file, 0, { maxBytes: 4 })).toMatchObject({
      text: "貓\n", consumed: 4, skipped: false,
    });
    expect(readAppended(file, 4)).toMatchObject({ text: "b\n", consumed: 6 });
  });

  it("rejects symbolic links and directories", () => {
    writeFileSync(file, "z\n");
    const link = join(dir, "link.jsonl");
    symlinkSync(file, link);
    expect(() => readAppended(link, 0)).toThrow();
    expect(() => readAppended(dir, 0)).toThrow();
  });
});
