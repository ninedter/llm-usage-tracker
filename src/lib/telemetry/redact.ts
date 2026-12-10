import secretPatterns from "../../../hooks/secret-patterns.json";

export const DROP_FIELDS = ["session-owner", "session_context", "instructions", "wireToolInputs"] as const;
export const ENV_ALLOWLIST = [
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_PID",
  "HC_TERMINAL_ID",
  "CLAUDE_CODE_ENTRYPOINT",
] as const;

const droppedFields = new Set<string>(DROP_FIELDS);
const allowedEnvKeys = new Set<string>(ENV_ALLOWLIST);
const envFields = new Set(["env", "environment", "envVars"]);
const patterns = secretPatterns.map(({ pattern, flags, replacement }) => ({
  regex: new RegExp(pattern, flags),
  replacement,
}));

export function maskSecrets(text: string): string {
  for (const { regex, replacement } of patterns) {
    text = text.replace(regex, replacement);
  }
  return text;
}

function redactValue(value: unknown, key?: string): unknown {
  if (typeof value === "string") {
    // Match credential assignments whose names and values are separate JSON fields.
    if (key !== undefined && maskSecrets(JSON.stringify(key) + ":" + JSON.stringify(value)) === "[REDACTED]") {
      return "[REDACTED]";
    }
    return maskSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (value !== null && typeof value === "object") {
    const filtered = Object.create(null) as Record<string, unknown>;
    const isEnv = key !== undefined && envFields.has(key);
    for (const [name, item] of Object.entries(value)) {
      if (!droppedFields.has(name) && (!isEnv || allowedEnvKeys.has(name))) {
        filtered[maskSecrets(name)] = redactValue(item, name);
      }
    }
    return filtered;
  }
  return value;
}

export function toPreview(value: unknown, max = 2000): { preview: string | null; bytes: number | null } {
  if (value == null) return { preview: null, bytes: null };

  try {
    const original = typeof value === "string" ? value : JSON.stringify(value);
    if (original === undefined) return { preview: null, bytes: null };

    const masked = typeof value === "string"
      ? maskSecrets(original)
      : JSON.stringify(redactValue(JSON.parse(original)));
    let preview = masked;
    if (masked.length > max) {
      let end = 0;
      let remaining = max;
      for (const char of masked) {
        if (remaining-- <= 0) break;
        end += char.length;
      }
      preview = masked.slice(0, end);
    }
    return { preview, bytes: Buffer.byteLength(original) };
  } catch {
    return { preview: null, bytes: null };
  }
}
