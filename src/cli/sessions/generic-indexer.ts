import { isReportableModel } from "../../shared/model-id.ts";
import { validProjectLabel } from "../../shared/project-label.ts";
import { metadataFromSystemText } from "../../gateway/session-key.ts";
import { checkChunk, label, projectFromCwd, type IndexChunk, type SessionIndexFields } from "./indexer-shared.ts";
import { parseTimestampMs, safeJsonParse, textFromBlocks } from "./shared.ts";

/**
 * Incremental indexer for non-Claude/Codex session transcripts (`gemini`, `kimi`, `grok`, `zai`, `opencode`, `subq`, `pi`).
 *
 * Extracts working directory (`cwd`), repository label (`project`), model, title, timestamps and message counts from
 * JSONL transcript payloads and path metadata (for example percent-encoded cwd segments in Grok session paths).
 */

export const GENERIC_INDEXED_KINDS = ["gemini", "kimi", "grok", "zai", "opencode", "subq", "pi"] as const;
export type GenericIndexedKind = (typeof GENERIC_INDEXED_KINDS)[number];

export interface GenericIndexState {
  v: 1;
  kind: GenericIndexedKind;
  relPath: string;
  bytes: number;
  lines: number;
  sessionId?: string;
  cwd?: string;
  project?: string;
  model?: string;
  title?: string;
  firstTs?: number;
  lastTs?: number;
  messageCount: number;
}

const CWD_KEYS = [
  "cwd",
  "workDir",
  "workdir",
  "workingDirectory",
  "working_directory",
  "workspace",
  "workspacePath",
  "workspace_path",
  "workspaceRoot",
  "workspace_root",
  "projectPath",
  "project_path",
  "projectRoot",
  "project_root",
  "repoRoot",
  "repo_root",
  "directory",
  "rootDir",
  "root_dir",
  "folder",
] as const;

const PROJECT_KEYS = ["project", "repo", "repository", "projectLabel", "project_label"] as const;
const NESTED_KEYS = ["info", "payload", "meta", "metadata", "session", "context", "environment", "event"] as const;
const MAX_CWD_LENGTH = 1024;
// Reject ASCII control characters (0x00-0x1F, 0x7F), including newlines and NUL.
const CONTROL_CHAR = /[\x00-\x1f\x7f]/u;

function asObject(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function validCwd(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  if (!trimmed.startsWith("/") || trimmed.length > MAX_CWD_LENGTH || CONTROL_CHAR.test(trimmed)) return undefined;
  return trimmed;
}

function cwdFromObject(obj: Record<string, unknown>): string | undefined {
  for (const key of CWD_KEYS) {
    const cwd = validCwd(obj[key]);
    if (cwd) return cwd;
  }
  return undefined;
}

function projectFromObject(obj: Record<string, unknown>): { project?: string; cwd?: string } {
  for (const key of PROJECT_KEYS) {
    const val = obj[key];
    if (typeof val !== "string") continue;
    const trimmed = val.trim();
    if (trimmed === "") continue;
    if (trimmed.startsWith("/")) {
      const cwd = validCwd(trimmed);
      if (!cwd) continue;
      const fromPath = projectFromCwd(cwd);
      if (fromPath) return { project: validProjectLabel(fromPath), cwd };
    } else {
      const valid = validProjectLabel(trimmed);
      if (valid) return { project: valid };
    }
  }
  return {};
}

function extractCwdAndProject(entry: Record<string, unknown>): { cwd?: string; project?: string } {
  let cwd = cwdFromObject(entry);
  let project = projectFromObject(entry).project;
  if (!cwd) cwd = projectFromObject(entry).cwd;
  const agentsMd = asObject(entry.agentsMdFiles);
  if (agentsMd && (!cwd || !project)) {
    for (const filePath of Object.keys(agentsMd)) {
      const valid = validCwd(filePath);
      if (!valid) continue;
      const fromPath = validProjectLabel(projectFromCwd(valid));
      if (fromPath) {
        if (!cwd) cwd = valid;
        if (!project) project = fromPath;
        break;
      }
    }
  }
  if (!project && typeof entry.systemPrompt === "string" && entry.systemPrompt.length > 0) {
    const fromHeader = metadataFromSystemText(entry.systemPrompt).project;
    if (fromHeader) project = fromHeader;
  }
  if (cwd && project) return { cwd, project };
  for (const nestedKey of NESTED_KEYS) {
    const nested = asObject(entry[nestedKey]);
    if (!nested) continue;
    if (!cwd) cwd = cwdFromObject(nested);
    if (!project) {
      const found = projectFromObject(nested);
      if (found.project) project = found.project;
      if (!cwd && found.cwd) cwd = found.cwd;
    }
    if (cwd && project) break;
  }
  return { ...(cwd ? { cwd } : {}), ...(project ? { project } : {}) };
}

/** Extracts a percent-encoded absolute cwd from a session path bucket (for example Grok `sessions/%2Fsrv%2F.../id/chat_history.jsonl`). */
export function cwdFromRelPath(relPath: string): string | undefined {
  const parts = relPath.split("/").filter((part) => part !== "");
  const sessionsIdx = parts.indexOf("sessions");
  if (sessionsIdx === -1 || sessionsIdx + 1 >= parts.length) return undefined;
  const bucket = parts[sessionsIdx + 1]!;
  if (!bucket.includes("%2f") && !bucket.includes("%2F")) return undefined;
  try {
    return validCwd(decodeURIComponent(bucket));
  } catch {
    return undefined;
  }
}

const TOOL_PATH_ARG_KEYS = ["Path", "DirectoryPath", "SearchPath", "TargetFile", "Cwd", "AbsolutePath", "cwd", "path", "file_path", "directory"] as const;

function unquotePathArg(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let v = raw.trim();
  if (v.length >= 2 && v.startsWith("\"") && v.endsWith("\"")) {
    try {
      const parsed = JSON.parse(v);
      if (typeof parsed === "string") v = parsed.trim();
    } catch {
      v = v.slice(1, -1).trim();
    }
  }
  return validCwd(v);
}

function extractGeminiAgyCwdAndProject(entry: Record<string, unknown>): { cwd?: string; project?: string } {
  if (typeof entry.content === "string" && entry.content.length > 0) {
    const fromHeader = metadataFromSystemText(entry.content).project;
    if (fromHeader) return { project: fromHeader };
  }
  if (Array.isArray(entry.tool_calls)) {
    for (const tc of entry.tool_calls) {
      const rec = asObject(asObject(tc)?.args);
      if (!rec) continue;
      for (const k of TOOL_PATH_ARG_KEYS) {
        const pth = unquotePathArg(rec[k]);
        if (!pth) continue;
        const proj = validProjectLabel(projectFromCwd(pth));
        if (proj) return { cwd: pth, project: proj };
      }
    }
  }
  return {};
}

function genericRefFromPath(relPath: string): string {
  const parts = relPath.split("/").filter((part) => part !== "");
  const base = parts[parts.length - 1] ?? relPath;
  if (base === "chat_history.jsonl" && parts.length >= 2) return parts[parts.length - 2]!;
  if (base === "wire.jsonl" && parts.length >= 4 && parts[parts.length - 3] === "agents") {
    return parts[parts.length - 4]!;
  }
  if (base === "transcript.jsonl" && parts.length >= 4 && parts[parts.length - 2] === "logs" && parts[parts.length - 3] === ".system_generated") {
    return parts[parts.length - 4]!;
  }
  return base.endsWith(".jsonl") ? base.slice(0, -".jsonl".length) : base;
}

function extractTitle(entry: Record<string, unknown>): string | undefined {
  for (const key of ["title", "session_summary", "generated_title"]) {
    const v = entry[key];
    if (typeof v === "string" && v.trim() !== "") return label(v);
  }
  const msg = asObject(entry.message);
  const role = typeof entry.role === "string" ? entry.role : typeof msg?.role === "string" ? msg.role : undefined;
  if (role === "user" || entry.type === "turn.prompt" || entry.type === "USER_INPUT") {
    const raw = entry.type === "turn.prompt" ? entry.input : (msg?.content ?? entry.content);
    const text = typeof raw === "string" ? raw : textFromBlocks(raw);
    if (text && text.trim() !== "") return label(text);
  }
  return undefined;
}

function isMessageEntry(entry: Record<string, unknown>): boolean {
  const msg = asObject(entry.message);
  const role = typeof entry.role === "string" ? entry.role : typeof msg?.role === "string" ? msg.role : undefined;
  if (role === "user" || role === "assistant") return true;
  return entry.type === "user" || entry.type === "assistant" || entry.type === "turn.prompt" || entry.type === "USER_INPUT" || entry.type === "PLANNER_RESPONSE";
}

function extractModel(entry: Record<string, unknown>): string | undefined {
  const candidates = [
    entry.model,
    asObject(entry.message)?.model,
    asObject(entry.payload)?.model,
    asObject(entry.metadata)?.model,
  ];
  for (const c of candidates) {
    if (isReportableModel(c)) return c;
  }
  return undefined;
}

function extractTs(entry: Record<string, unknown>): number | undefined {
  for (const key of ["timestamp", "updatedAt", "updated_at", "createdAt", "created_at", "ts", "time"]) {
    const ms = parseTimestampMs(entry[key]);
    if (ms !== undefined) return ms;
  }
  return undefined;
}

export function newGenericIndexState(kind: GenericIndexedKind, relPath: string): GenericIndexState {
  return { v: 1, kind, relPath, bytes: 0, lines: 0, messageCount: 0 };
}

/** Takes the next lines of a generic session transcript. Returns a new state; `prev` is not changed. */
export function advanceGenericIndex(
  kind: GenericIndexedKind,
  prev: GenericIndexState | null,
  chunk: IndexChunk,
  relPath: string,
): GenericIndexState {
  if (prev && (prev.relPath !== relPath || prev.kind !== kind)) throw new Error("index state belongs to another file");
  const s: GenericIndexState = { ...(prev ?? newGenericIndexState(kind, relPath)) };
  checkChunk(s.bytes, chunk);
  for (const line of chunk.lines) {
    s.lines += 1;
    const entry = safeJsonParse(line);
    if (!entry) continue;
    if (s.sessionId === undefined) {
      const info = asObject(entry.info);
      const id = entry.sessionId ?? entry.session_id ?? info?.id ?? (entry.type === "session" ? entry.id : undefined);
      if (typeof id === "string" && id.trim() !== "") s.sessionId = id.trim();
    }
    if (s.cwd === undefined) {
      const found = extractCwdAndProject(entry);
      if (found.cwd) s.cwd = found.cwd;
      if (s.project === undefined) {
        const derived = s.cwd ? validProjectLabel(projectFromCwd(s.cwd)) : undefined;
        if (derived) s.project = derived;
        else if (found.project) s.project = found.project;
      }
      if (kind === "gemini" && s.cwd === undefined && s.project === undefined) {
        const agy = extractGeminiAgyCwdAndProject(entry);
        if (agy.cwd) s.cwd = agy.cwd;
        if (agy.project) s.project = agy.project;
      }
    }
    if (s.title === undefined) {
      const t = extractTitle(entry);
      if (t !== undefined && t !== "") s.title = t;
    }
    const model = extractModel(entry);
    if (model !== undefined) s.model = model;
    if (isMessageEntry(entry)) s.messageCount += 1;
    const ts = extractTs(entry);
    if (ts !== undefined) {
      if (s.firstTs === undefined) s.firstTs = ts;
      s.lastTs = ts;
    }
  }
  s.bytes = chunk.endOffset;
  return s;
}

export function genericIndexFields(s: GenericIndexState): SessionIndexFields {
  const cwd = s.cwd ?? cwdFromRelPath(s.relPath) ?? null;
  const project = s.project ?? projectFromCwd(cwd);
  return {
    sessionRef: s.sessionId ?? genericRefFromPath(s.relPath),
    parentRef: null,
    agentName: null,
    title: s.title && s.title !== "" ? s.title : null,
    cwd,
    project: validProjectLabel(project) ?? null,
    model: s.model ?? null,
    startedAt: s.firstTs ?? null,
    updatedAt: s.lastTs ?? null,
    messageCount: s.messageCount,
    indexedBytes: s.bytes,
    indexedLines: s.lines,
  };
}
