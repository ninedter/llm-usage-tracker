import { isDbProvider } from "@/lib/provider-param";

export const deletionKeyColumns = {
  token_usage: ["session_id", "model"],
  model_calls: ["provider", "call_id"],
  tool_steps: ["provider", "step_id"],
  turns: ["provider", "turn_id"],
} as const;

export type DeletionTable = keyof typeof deletionKeyColumns;

export function encodeDeletionKey(table: DeletionTable, key: unknown): string {
  if (!Object.hasOwn(deletionKeyColumns, table)) throw new TypeError("Invalid deletion table");
  if (!Array.isArray(key) || key.length !== 2 ||
      typeof key[0] !== "string" || key[0].length === 0 ||
      typeof key[1] !== "string" || key[1].length === 0 ||
      (table !== "token_usage" && !isDbProvider(key[0]))) {
    throw new TypeError(`Invalid deletion key for ${table}`);
  }
  return JSON.stringify([key[0], key[1]]);
}
