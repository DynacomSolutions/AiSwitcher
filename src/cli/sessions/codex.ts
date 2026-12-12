import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { Identity } from "../../identities/types.ts";
import { listRecentFilesAsync } from "../../shared/local-spend.ts";
import { labelFromRemoteUrl, validProjectLabel } from "../../shared/project-label.ts";
import { projectFromCwd } from "./indexer-shared.ts";
import { truncateLabel } from "../resume/label.ts";
import { type TranscriptDto, type TranscriptTurnDto, type TreeNodeDto } from "./types.ts";
import {
  argsPreviewFrom,
  clampText,
  findFirstLine,
  forEachLine,
  isCodexInjectedUserText,
  isoOrEpoch,
  isInProgress,
  mapPool,
  parseTimestampMs,
  readFirstLine,
  safeJsonParse,
  textFromBlocks,
  windowCutoffMs,
  type LineSource,
  type TranscriptOpts,
  type WindowOpts,
} from "./shared.ts";
import { TurnCollector } from "./turn-collector.ts";

/**
 * Codex session trees + normalized transcripts.
 *
 * Storage: `<configDir>/sessions/<YYYY>/<MM>/<DD>/rollout-<ts>-<uuid>.jsonl`
 * (see cli/resume/codex-resume.ts). Line 1 is always a `session_meta` event
 * carrying the thread id, cwd, `parent_thread_id`, `thread_source` and (for
 * codex's own multi-agent runs) `agent_nickname`/`agent_path`.
 *
 * Tree links: a rollout whose session_meta carries `parent_thread_id` is a
 * CHILD of that thread — codex writes every internal subagent thread
 * (`thread_source: "subagent"`, nicknamed agents) and safety-review thread
 * (`"guardian_review"`) as its own rollout file in the same dated tree, so
 * parent/child is a pure session_meta read (no body scan). Threads without
 * a parent are roots.
 *
 * Transcript normalization: `response_item` payloads only — `message`
 * (role user/assistant, content = input_text/output_text blocks) renders as
 * user/assistant turns; `function_call`/`custom_tool_call` render as tool
 * turns with their result filled from the matching
 * `function_call_output`/`custom_tool_call_output` via call_id. `reasoning`
 * payloads and `event_msg` duplicates (user_message/agent_message) are
 * skipped; token_count events carry per-request deltas rather than
 * per-turn totals, so codex turns have no tokens.
 */

interface CodexMeta {
  id?: string;
  cwd?: string;
  headerProject?: string | null;
  parentThreadId?: string;
  threadSource?: string;
  agentNickname?: string;
  startedAt?: number;
}

/** The native id is usable only when the aliases agree. */
export function codexSessionMetaId(payload: Record<string, unknown>): string | undefined {
  const { id, session_id: sessionId } = payload;
  if (id != null && sessionId != null && id !== sessionId) return undefined;
  const ref = id ?? sessionId;
  return typeof ref === "string" && ref.trim() !== "" ? ref : undefined;
}

/** Null means the header names competing projects. Undefined means it gives no project. */
export function codexSessionMetaProject(payload: Record<string, unknown>, cwdProject: string | null): string | null | undefined {
  const git = payload.git;
  const fields = git && typeof git === "object" && !Array.isArray(git) ? git as Record<string, unknown> : undefined;
  const labels = new Set<string>();
  const explicit = validProjectLabel(payload.project);
  const cwd = validProjectLabel(cwdProject);
  if (cwd) labels.add(cwd);
  if (explicit) labels.add(explicit);
  for (const raw of [fields?.repository_url, fields?.url, payload.repository_url]) {
    if (typeof raw !== "string") continue;
    const url = raw.trim();
    if (url.includes("://") && !/^(?:https?|ssh|git):\/\//i.test(url)) continue;
    const project = labelFromRemoteUrl(url);
    if (project) labels.add(project);
  }
  return labels.size > 1 ? null : labels.values().next().value;
}

export function parseMetaLine(line: string | undefined): CodexMeta | undefined {
  if (!line) return undefined;
  const entry = safeJsonParse(line);
  if (!entry || entry.type !== "session_meta") return undefined;
  const payload = entry.payload as Record<string, unknown> | undefined;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const id = codexSessionMetaId(payload);
  const cwd = typeof payload.cwd === "string" ? payload.cwd : undefined;
  const headerProject = id === undefined ? undefined : codexSessionMetaProject(payload, projectFromCwd(cwd));
  return {
    ...(typeof id === "string" ? { id } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(headerProject !== undefined ? { headerProject } : {}),
    ...(typeof payload.parent_thread_id === "string" ? { parentThreadId: payload.parent_thread_id } : {}),
    ...(typeof payload.thread_source === "string" ? { threadSource: payload.thread_source } : {}),
    ...(typeof payload.agent_nickname === "string" ? { agentNickname: payload.agent_nickname } : {}),
    ...(parseTimestampMs(payload.timestamp) !== undefined ? { startedAt: parseTimestampMs(payload.timestamp) } : {}),
  };
}

/** The user-text source for titles: codex writes the real user prompt both
 * as an `event_msg` user_message and as a `response_item` user message, but
 * ALSO injects synthetic user messages (`# AGENTS.md instructions` and `<environment_context>` blocks, see isCodexInjectedUserText) that
 * must never become a title or a turn. Returns the first real user text in
 * the file. */
export function userTextFromLine(line: string): string | undefined {
  const entry = safeJsonParse(line);
  if (!entry) return undefined;
  const payload = entry.payload as Record<string, unknown> | undefined;
  if (!payload) return undefined;
  if (entry.type === "event_msg" && payload.type === "user_message" && typeof payload.message === "string") {
    return payload.message.trim() && !isCodexInjectedUserText(payload.message) ? payload.message : undefined;
  }
  if (entry.type === "response_item" && payload.type === "message" && payload.role === "user") {
    const text = textFromBlocks(payload.content);
    if (text?.trim() && !isCodexInjectedUserText(text)) return text;
  }
  return undefined;
}

/** Bounded scan for the first real user prompt (the title source); both
 * shapes codex writes appear within the first few lines, so this reads a
 * few KB at most. */
export async function firstUserMessage(source: LineSource): Promise<string | undefined> {
  const line = await findFirstLine(source, (candidate) => userTextFromLine(candidate) !== undefined);
  return line === undefined ? undefined : userTextFromLine(line);
}

/** The chat name of one Codex session, as the Sessions page shows it: the thread name set with /rename (session_index.jsonl), else the first prompt. */
export async function codexSessionTitle(configDir: string, id: string): Promise<string | undefined> {
  const named = await codexThreadName(configDir, id);
  if (named) return truncateLabel(named);
  const path = await locateCodexTranscript(configDir, id);
  const first = path ? await firstUserMessage(path) : undefined;
  return first ? truncateLabel(first) : undefined;
}

async function codexThreadName(configDir: string, id: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await Bun.file(join(configDir, "session_index.jsonl")).text();
  } catch {
    return undefined;
  }
  let name: string | undefined;
  for (const line of text.split("\n")) {
    const entry = safeJsonParse(line);
    if (entry && entry.id === id && typeof entry.thread_name === "string" && entry.thread_name.trim()) name = entry.thread_name;
  }
  return name;
}

export async function readCodexTree(identity: Identity, opts: WindowOpts = {}): Promise<TreeNodeDto[]> {
  const cutoffMs = windowCutoffMs(opts);
  const sessionsRoot = join(identity.configDir, "sessions");
  // listRecentFilesAsync does the path-date (YYYY/MM/DD) AND mtime pruning
  // shared with the Bedrock spend scanner; codex is the layout it was
  // written for.
  const { files } = await listRecentFilesAsync(sessionsRoot, new Date(cutoffMs), {}, true);

  const nodes = await mapPool(files, 16, async (filePath) => {
    const meta = parseMetaLine(await readFirstLine(filePath));
    if (!meta?.id) return undefined;
    // No parent and an explicitly non-user source: a thread kind we can't
    // place in the tree (none observed live); skip rather than guess.
    if (!meta.parentThreadId && meta.threadSource !== undefined && meta.threadSource !== "user") return undefined;

    let mtimeMs: number;
    try {
      mtimeMs = (await stat(filePath)).mtimeMs;
    } catch {
      return undefined;
    }
    if (mtimeMs < cutoffMs) return undefined;

    const isChild = meta.parentThreadId !== undefined;
    let title: string | undefined;
    if (isChild) {
      title = meta.agentNickname ?? (meta.threadSource === "guardian_review" ? "guardian review" : undefined);
    }
    if (!title) title = await firstUserMessage(filePath);
    if (!title) title = isChild ? (meta.threadSource ?? "(no summary)") : "(no summary)";

    const node: TreeNodeDto = {
      id: meta.id,
      tool: "codex",
      identity: identity.name,
      title: truncateLabel(title),
      cwd: meta.cwd ?? null,
      startedAt: isoOrEpoch(meta.startedAt ?? mtimeMs),
      updatedAt: isoOrEpoch(mtimeMs),
      inProgress: isInProgress(mtimeMs, opts),
      depth: 0, // recomputed by the tree dispatcher
      ...(isChild ? { parentId: meta.parentThreadId, ...(meta.agentNickname ? { agentName: meta.agentNickname } : {}) } : {}),
    };
    return node;
  });
  return nodes.filter((n): n is TreeNodeDto => n !== undefined);
}

/* ------------------------------- transcript ------------------------------- */

function pushCodexPayload(collector: TurnCollector, payload: Record<string, unknown>, atMs: number | undefined): void {
  const type = payload.type;
  if (type === "message") {
    const role = payload.role;
    if (role !== "user" && role !== "assistant") return; // developer/instructions noise
    const text = textFromBlocks(payload.content);
    if (text?.trim() && !(role === "user" && isCodexInjectedUserText(text))) {
      collector.push({ role, text: clampText(text), ...(atMs !== undefined ? { atMs } : {}) });
    }
    return;
  }
  if (type === "function_call" || type === "custom_tool_call") {
    if (typeof payload.name !== "string") return;
    const turn: TranscriptTurnDto = {
      role: "tool",
      text: "",
      toolName: payload.name,
      argsPreview: argsPreviewFrom(type === "function_call" ? payload.arguments : payload.input),
      ...(atMs !== undefined ? { atMs } : {}),
    };
    collector.push(turn);
    if (typeof payload.call_id === "string") collector.track(payload.call_id, turn);
    return;
  }
  if (type === "function_call_output" || type === "custom_tool_call_output") {
    if (typeof payload.call_id === "string") collector.fill(payload.call_id, toolOutputText(payload.output));
  }
}

function toolOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  // Some outputs arrive as {content: "..."} / {output: "..."} shapes.
  if (output && typeof output === "object") {
    const rec = output as Record<string, unknown>;
    for (const key of ["content", "output", "text"]) {
      if (typeof rec[key] === "string") return rec[key] as string;
    }
  }
  return "";
}

export async function locateCodexTranscript(configDir: string, id: string): Promise<string | undefined> {
  // Generous fixed window (transcripts are reachable from a tree that only
  // shows the recent window, but a slightly stale UI should still resolve).
  const { files } = await listRecentFilesAsync(join(configDir, "sessions"), new Date(Date.now() - 365 * 86_400_000), {}, true);
  // Rollout file names end with the thread id: check those few files first instead of reading the first line of every rollout.
  for (const filePath of files.filter((f) => f.endsWith(`-${id}.jsonl`))) {
    if (parseMetaLine(await readFirstLine(filePath))?.id === id) return filePath;
  }
  const found = await mapPool(files, 16, async (filePath) => {
    const meta = parseMetaLine(await readFirstLine(filePath));
    return meta?.id === id ? filePath : undefined;
  });
  return found.find((f): f is string => f !== undefined);
}

export async function readCodexTranscript(
  identity: Identity,
  id: string,
  opts: TranscriptOpts & WindowOpts = {},
): Promise<TranscriptDto | undefined> {
  const filePath = await locateCodexTranscript(identity.configDir, id);
  if (!filePath) return undefined;
  return codexTranscriptFromLines(identity, id, filePath, async () => {
    try {
      return (await stat(filePath)).mtimeMs;
    } catch {
      return undefined; // vanished mid-read
    }
  }, opts);
}

/**
 * The transcript of one Codex session from any line source (a path, or lines
 * from decrypted object parts). The first line is the session_meta peek.
 * `mtime` runs after the lines are read and gives the source's last write
 * time, or undefined when unknown.
 */
export async function codexTranscriptFromLines(
  identity: Identity,
  id: string,
  source: LineSource,
  mtime: () => Promise<number | undefined>,
  opts: TranscriptOpts & WindowOpts = {},
): Promise<TranscriptDto> {
  let meta = undefined as CodexMeta | undefined;
  let firstLine = true;
  const collector = new TurnCollector(opts.tail);
  let title: string | undefined;
  let lastTs: number | undefined;
  await forEachLine(source, (line) => {
    if (firstLine) {
      firstLine = false;
      meta = parseMetaLine(line);
    }
    const entry = safeJsonParse(line);
    if (!entry) return;
    if (meta === undefined && entry.type === "session_meta") meta = parseMetaLine(line);
    const atMs = parseTimestampMs(entry.timestamp);
    if (atMs !== undefined) lastTs = atMs;
    if (entry.type === "event_msg") {
      return; // event_msg duplicates response_items; never turns
    }
    if (title === undefined) {
      const userText = userTextFromLine(line);
      if (userText !== undefined) title = userText;
    }
    const payload = entry.payload;
    if (payload && typeof payload === "object") {
      pushCodexPayload(collector, payload as Record<string, unknown>, atMs);
    }
  });

  const mtimeMs = await mtime();

  const resolvedTitle = title ?? (meta?.threadSource && meta.threadSource !== "user" ? meta.threadSource : undefined);
  return {
    session: {
      id,
      tool: "codex",
      identity: identity.name,
      ...(resolvedTitle ? { title: truncateLabel(resolvedTitle) } : {}),
      ...(meta?.cwd !== undefined ? { cwd: meta.cwd } : {}),
      ...(meta?.startedAt !== undefined ? { startedAt: new Date(meta.startedAt).toISOString() } : {}),
      ...(lastTs !== undefined || mtimeMs !== undefined ? { updatedAt: isoOrEpoch(lastTs ?? mtimeMs) } : {}),
    },
    turns: collector.turns,
    totalTurns: collector.total,
    truncated: collector.truncated,
    inProgress: mtimeMs !== undefined ? isInProgress(mtimeMs, opts) : false,
  };
}
