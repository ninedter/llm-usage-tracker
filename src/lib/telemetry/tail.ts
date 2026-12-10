import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const NEWLINE = 0x0a;

export interface Appended {
  text: string;
  consumed: number;
  size: number;
  mtimeMs: number;
  reset: boolean;
  skipped: boolean;
}

export function readAppended(
  path: string,
  fromByte: number,
  opts?: { maxBytes?: number; skipPartial?: boolean },
): Appended {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Expected a regular telemetry file");

    const { size, mtimeMs } = stat;
    const reset = size < fromByte;
    const offset = reset ? 0 : fromByte;
    const skipPartial = !reset && opts?.skipPartial === true;
    const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_BYTES;
    const buffer = Buffer.allocUnsafe(Math.min(size - offset, maxBytes));
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, offset + length);
      if (count === 0) break;
      length += count;
    }

    const bytes = buffer.subarray(0, length);
    const start = skipPartial ? bytes.indexOf(NEWLINE) + 1 : 0;
    const end = bytes.lastIndexOf(NEWLINE) + 1;
    if (end === 0 && (skipPartial || (length > 0 && length === maxBytes))) {
      return { text: "", consumed: offset + length, size, mtimeMs, reset, skipped: true };
    }
    return {
      text: bytes.toString("utf8", start, end),
      consumed: offset + end,
      size,
      mtimeMs,
      reset,
      skipped: false,
    };
  } finally {
    closeSync(fd);
  }
}
