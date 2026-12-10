import { readdirSync, readFileSync, statSync } from "fs";
import { dirname, isAbsolute, join, relative, sep } from "path";
import { maskSecrets } from "@/lib/telemetry/redact";

// Same shapes as the session-file patterns in src/lib/providers/claude-watcher.ts.
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SESSION_FILE_RE = new RegExp(`^(${UUID})\\.jsonl$`, "i");
const UUID_DIR_RE = new RegExp(`^${UUID}$`, "i");
const AGENT_FILE_RE = /^agent-(.+)\.jsonl$/;
// A meta's parentAgentId names a sibling file, so it must stay one path segment.
const FILE_ID_RE = /^[^/\\]+$/;
// Subagent ancestors a parent chain may have before it falls back to the session.
const MAX_PARENT_DEPTH = 4;
const DESCRIPTION_MAX = 200;

export interface ClaudeAgentRef {
  sessionId: string;
  agentId: string;
  sidechain: boolean;
  mainFile: string; // <projectsDir>/<slug>/<sessionId>.jsonl, whether or not it exists
  parentAgentId: string | null; // agents.parent_agent_id (same-session FK): null only for the main agent
  parentFile: string | null; // transcript path of the parent when the parent is itself a subagent
  linked: boolean; // the meta names the launching Agent/Task tool_use: the parent edge is exact
  hasMeta: boolean;
  transcriptAgentId: string | null; // the <id> of agent-<id>.jsonl; null for the main agent
  agentType: string | null;
  description: string;
}

type Meta = Record<string, unknown>;

/** The sibling `agent-<id>.meta.json`, or null when it is missing, unreadable or not a JSON object. */
function readMeta(dir: string, fileId: string): Meta | null {
  try {
    const meta: unknown = JSON.parse(readFileSync(join(dir, `agent-${fileId}.meta.json`), "utf8"));
    return meta !== null && typeof meta === "object" && !Array.isArray(meta) ? (meta as Meta) : null;
  } catch {
    return null;
  }
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parentFileId(meta: Meta): string | null {
  const id = nonEmpty(meta.parentAgentId);
  return id !== null && FILE_ID_RE.test(id) ? id : null;
}

/** Contract id: the launching tool_use id when the meta names it, else one derived from the file. */
function subagentId(sessionId: string, fileId: string, meta: Meta): string {
  return `${sessionId}:sub:${nonEmpty(meta.toolUseId) ?? `agent-${fileId}`}`;
}

/**
 * The parent a meta's `parentAgentId` names: the sibling `agent-<parentAgentId>` transcript,
 * identified by its own meta. Its ancestors are walked through their sibling metas, at most
 * MAX_PARENT_DEPTH levels, so following `parentFile` from any file always reaches the main
 * agent. A parent without a meta, or a chain that does not end within the bound (every cycle,
 * a self-reference included), yields null: the session is the parent.
 */
function resolveParent(dir: string, sessionId: string, parentId: string): { parentAgentId: string; parentFile: string } | null {
  const parentMeta = readMeta(dir, parentId);
  if (parentMeta === null) return null;
  let next = parentFileId(parentMeta);
  for (let depth = 2; next !== null; depth++) {
    if (depth > MAX_PARENT_DEPTH) return null;
    const meta = readMeta(dir, next);
    if (meta === null) break; // that ancestor's parent is the session: the chain ends here
    next = parentFileId(meta);
  }
  return { parentAgentId: subagentId(sessionId, parentId, parentMeta), parentFile: join(dir, `agent-${parentId}.jsonl`) };
}

/**
 * Who wrote a transcript, from its path under `projectsDir` and its subagent meta file:
 * `<slug>/<uuid>.jsonl` is the session's main agent, an `agent-<id>.jsonl` at any depth under
 * `<slug>/<uuid>/` a subagent, anything else null. Works whether or not the .jsonl exists.
 */
export function resolveClaudeAgent(filePath: string, projectsDir: string): ClaudeAgentRef | null {
  const rel = relative(projectsDir, filePath);
  if (rel === "" || isAbsolute(rel)) return null;
  const parts = rel.split(sep);
  if (parts[0] === ".." || parts.length < 2) return null;
  const [slug, second] = parts;

  if (parts.length === 2) {
    const uuid = SESSION_FILE_RE.exec(second)?.[1];
    if (uuid === undefined) return null;
    const sessionId = uuid.toLowerCase();
    return {
      sessionId, agentId: sessionId, sidechain: false, mainFile: join(projectsDir, slug, second),
      parentAgentId: null, parentFile: null, linked: false, hasMeta: false,
      transcriptAgentId: null, agentType: null, description: "",
    };
  }

  const fileId = AGENT_FILE_RE.exec(parts[parts.length - 1])?.[1];
  if (!UUID_DIR_RE.test(second) || fileId === undefined) return null;
  const sessionId = second.toLowerCase();
  const dir = dirname(filePath);
  const read = readMeta(dir, fileId);
  const meta = read ?? {};
  const toolUseId = nonEmpty(meta.toolUseId);
  const parentId = parentFileId(meta);
  const parent = parentId === null ? null : resolveParent(dir, sessionId, parentId);
  const description = typeof meta.description === "string" ? meta.description : "";
  return {
    sessionId,
    agentId: subagentId(sessionId, fileId, meta),
    sidechain: true,
    mainFile: join(projectsDir, slug, `${second}.jsonl`),
    parentAgentId: parent?.parentAgentId ?? sessionId,
    parentFile: parent?.parentFile ?? null,
    // A parent the meta names but this reader cannot resolve is not an exact edge.
    linked: toolUseId !== null && (parentId === null || parent !== null),
    hasMeta: read !== null,
    transcriptAgentId: fileId,
    agentType: nonEmpty(meta.agentType),
    description: maskSecrets(description).slice(0, DESCRIPTION_MAX),
  };
}

function agentFiles(dir: string, out: string[]): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out; // no session folder, or unreadable: no subagent files
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) agentFiles(full, out);
    else if (e.isFile() && AGENT_FILE_RE.test(e.name)) out.push(full);
  }
  return out;
}

/** The main transcript if it exists, then every agent-*.jsonl under its `<sessionId>/` folder, sorted. */
export function sessionGroupFiles(mainFile: string): string[] {
  let hasMain = false;
  try {
    hasMain = statSync(mainFile).isFile();
  } catch {
    // deleted before its subagents: the folder still names the session
  }
  const subagents = agentFiles(mainFile.replace(/\.jsonl$/, ""), []).sort();
  return hasMain ? [mainFile, ...subagents] : subagents;
}
