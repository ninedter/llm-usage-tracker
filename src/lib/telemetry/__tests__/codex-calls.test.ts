import { expect, it } from "vitest";
import { ownsCodexRecord, readCodexLines, readSessionInfo } from "@/lib/providers/codex-rollout";

const path = "sessions/test.jsonl";
const header = (payload: object) => ({ type: "session_meta", ordinal: 0, payload });
const usage = (ordinal: number, thread_id: string) => ({
  type: "token_usage_record", ordinal, payload: { thread_id, session_id: "p" },
});

it.each([
  ["subagent", "work"],
  ["guardian_review", "approval_review"],
])("keeps the owner across copied metadata (%s)", (thread_source, expectedKind) => {
  const owner = header({
    id: "c", parent_thread_id: "p", session_id: "p", subagent_history_start_ordinal: 5,
    cwd: "/tmp/專案", thread_source, source: { subagent: { other: "synthetic" } },
  });
  const prefix = [
    JSON.stringify(owner),
    JSON.stringify(header({ id: "p", thread_source: "user" })),
    "",
    "malformed",
    JSON.stringify(usage(4, "c")),
    "",
  ].join("\n");
  const text = prefix + JSON.stringify(usage(5, "c")) + "\n";
  const entries = readCodexLines(text, path, 0, 1);
  const info = readSessionInfo(entries.map(({ record }) => record));
  expect(info).toMatchObject({
    thread_id: "c", parent_thread_id: "p", history_start_ordinal: 5, kind: expectedKind,
  });
  const owned = entries.filter(({ record }) => ownsCodexRecord(record, info!.thread_id, info!.history_start_ordinal));
  expect(owned.map(({ record }) => record)).toEqual([usage(5, "c")]);
  expect(owned[0].ref).toEqual({ path, offset: Buffer.byteLength(prefix), line: 6 });
});

it("frames split UTF-8 on original bytes and counts a skipped physical line", () => {
  const prefix = Buffer.concat([Buffer.from([0xff]), Buffer.from("\r\n")]);
  const record = { id: "synthetic", text: "貓" };
  const bytes = Buffer.concat([prefix, Buffer.from(JSON.stringify(record) + "\n{}\n")]);
  const split = bytes.indexOf("貓") + 1;
  expect(readCodexLines([bytes.subarray(0, split), bytes.subarray(split)], path, 37, 8)).toEqual([
    { record, ref: { path, offset: 37 + prefix.length, line: 9 } },
    { record: {}, ref: { path, offset: 37 + bytes.length - 3, line: 10 } },
  ]);
});

it("skips headers, foreign threads and ambiguous ordinals at an ownership boundary", () => {
  expect(ownsCodexRecord(header({ id: "c" }), "c", null)).toBe(false);
  expect(ownsCodexRecord(usage(5, "p"), "c", 5)).toBe(false);
  expect(ownsCodexRecord({ ...usage(5, "c"), thread_id: "p" }, "c", 5)).toBe(false);
  const legacy = { type: "event_msg", payload: { type: "token_count" } };
  expect(ownsCodexRecord(legacy, "c", 0)).toBe(false);
  expect(ownsCodexRecord(legacy, "c", null)).toBe(true);
  expect(ownsCodexRecord({ ...legacy, ordinal: 0 }, "c", 0)).toBe(true);
});

it("uses nested spawn evidence for the parent and ignores the session group for linkage", () => {
  const payload = { id: "c", session_id: "group" };
  expect(readSessionInfo([header(payload)])).toMatchObject({
    thread_id: "c", root_id: "c", parent_thread_id: null, history_start_ordinal: null, kind: "work",
  });
  expect(readSessionInfo([header({
    ...payload, source: { subagent: { thread_spawn: { parent_thread_id: "p" } } },
  })])).toMatchObject({ root_id: "p", parent_thread_id: "p", is_subagent: true });
});
