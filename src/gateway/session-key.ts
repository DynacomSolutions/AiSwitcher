import { projectFromCwd } from "../cli/sessions/indexer-shared.ts";
import { validProjectLabel } from "../shared/project-label.ts";

/**
 * The client's own session id, read from a gateway request, so the ledger can show which accounts one session used.
 * The id is whatever the tool already keeps for its session, so a console can match it to a running agent:
 *   - Claude Code sends `x-claude-code-session-id`, and the same id as `session_id` inside `metadata.user_id` of the body
 *     (a JSON string in current versions, a `..._session_<id>` suffix in older ones). The transcript file is named for it.
 *   - Codex sends `session-id` (also `thread-id`). The rollout file name ends with it. Its Responses body also holds the same
 *     conversation id as `prompt_cache_key`, near the end, so a request whose header a proxy dropped still gets an id.
 *   - OpenCode v2 sends `x-opencode-session-id` for the conversation. Its other headers can share a cache affinity ID across sessions.
 *     Older clients can still send `x-opencode-session` (required by OpenCode Go).
 *   - Grok sends `x-grok-conv-id`, one id per conversation.
 *   - The Antigravity CLI (agy 1.5.20, Code Assist) sends no header. Its generate body holds `request.sessionId` (camelCase). The Gemini CLI
 *     sends `request.session_id`, which the `session_id` pattern already reads. A body whose id lies before the tail is read by a parse
 *     of the whole buffered body (`sessionKeyFromGeminiBody`).
 *   - Tools that send neither (grok, kimi, zai chat clients) may still send `prompt_cache_key` in the body, the cache key of the
 *     conversation. A request with no readable id stays out of the session ledger. The console counts such an agent once per
 *     app and account from the request ledger (`server/gateway-agents.ts`).
 * Not every id is a conversation id. `prompt_cache_key` is chosen by the client: it can be one value per user or per project, so
 * several conversations can share one id (the ledger then shows them as one session), and a client may put a user name or user id in
 * it. The ledger stores the value and the console shows it as it is, so treat it as data about people, not as a random token. The id
 * is never a login or a provider credential. Values are shape-checked and length-bound before they reach the ledger.
 */

const OPENCODE_SESSION_ID_HEADER = "x-opencode-session-id";
const SESSION_HEADERS = [
  "x-claude-code-session-id",
  OPENCODE_SESSION_ID_HEADER,
  "x-ais-session",
  "x-ais-session-id",
  "session-id",
  "session_id",
  "thread-id",
  "x-thread-id",
  "x-session-id",
  "x-opencode-session",
  "x-grok-conv-id",
  "x-kimi-session-id",
  "x-conversation-id",
] as const;
const SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

/** True when a candidate string matches the bounded session key shape. */
export function isValidSessionKey(value: unknown): value is string {
  return typeof value === "string" && SHAPE.test(value);
}

/**
 * Extracts a bounded session id from a Gemini/Code Assist `user_prompt_id` / `userPromptId` field.
 * `agy` / Gemini CLI format `user_prompt_id` as `<session-uuid>########<turn>` (or a bare id);
 * strip any `#+...` turn suffix before validating against `SHAPE`.
 */
export function sessionKeyFromUserPromptId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  const hashIdx = trimmed.indexOf("#");
  const candidate = hashIdx >= 0 ? trimmed.slice(0, hashIdx).trim() : trimmed;
  return SHAPE.test(candidate) ? candidate : undefined;
}
/** How much of the end of a buffered body is searched for `metadata.user_id` (Claude Code puts `metadata` last). */
export const BODY_TAIL_BYTES = 4096;
const SESSION_ID_ALL = /\\?"session_id\\?"\s*:\s*\\?"([A-Za-z0-9][A-Za-z0-9._:-]{7,127})\\?"/g;
/** agy's `request.sessionId`: plain (unescaped) field only, the last one of the tail wins, so a copy quoted inside a message is skipped. */
const CAMEL_SESSION_ID = /"sessionId"\s*:\s*"([A-Za-z0-9][A-Za-z0-9._:-]{7,127})"/g;
/** Plain conversation id field at top-level or one level in (`conversation_id` / `conversationId`). */
const CONVERSATION_ID_FIELD = /"(?:conversation_id|conversationId)"\s*:\s*"([A-Za-z0-9][A-Za-z0-9._:-]{7,127})"/g;
const SESSION_SUFFIX_PATTERN = /_session_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/**
 * `prompt_cache_key` is a top-level field of the body. It is read only when written plain (no escaped quote), and the LAST match of the tail
 * wins: a copy inside a message (a quoted request in a chat, a tool result) is a JSON string with escaped quotes, or comes earlier in the text.
 */
const PROMPT_CACHE_KEY = /"prompt_cache_key"\s*:\s*"([A-Za-z0-9][A-Za-z0-9._:-]{7,127})"/g;

/** A header value that looks like a session id, or undefined. */
function readSessionHeader(headers: Pick<Headers, "get">, name: string): string | undefined {
  const value = headers.get(name)?.trim();
  return value && SHAPE.test(value) ? value : undefined;
}

export function openCodeSessionIdFromHeaders(headers: Pick<Headers, "get">): string | undefined {
  return readSessionHeader(headers, OPENCODE_SESSION_ID_HEADER);
}

export function sessionKeyFromHeaders(headers: Pick<Headers, "get">): string | undefined {
  for (const name of SESSION_HEADERS) {
    const value = readSessionHeader(headers, name);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Grok Build (`@cursor/sdk`) correlates `RunSSE` and `BidiAppend` with `x-request-id` (and optional `x-cursor-conversation-id`). */
export function grokbuildSessionKeyFromHeaders(headers: Pick<Headers, "get">): string | undefined {
  return readSessionHeader(headers, "x-cursor-conversation-id") ?? readSessionHeader(headers, "x-request-id");
}

/** The `metadata.user_id` field: a JSON string value (Claude Code writes its own JSON into it, so its quotes are escaped inside). */
const USER_ID_VALUE = /(?<!\\)"user_id"\s*:\s*"(?:[^"\\]|\\.)*"/g;

/** The deepest level of JSON nesting where a plain id field is the client's own: top level, or one level in (`request.session_id`). */
const OWN_FIELD_DEPTH = 2;
const METADATA_OPEN = /(?<!\\)"metadata"\s*:\s*\{/g;

/**
 * The nesting depth of each key that starts at one of the given tail positions (1 = a key of the top-level object, 2 = a key of an object
 * inside it, and so on). One pass, string aware. Each position is the opening quote of a plain key, so the scan state is known there. The
 * body ends at the end of the tail, so every container that holds the key closes after it: the depth is the count of closers left over.
 */
function depthsAt(tail: string, positions: number[]): Map<number, number> {
  const out = new Map<number, number>();
  if (positions.length === 0) return out;
  const sorted = [...new Set(positions)].sort((x, y) => x - y);
  const before: number[] = [];
  let net = 0;
  let next = 0;
  let inString = false;
  for (let i = sorted[0]!; i < tail.length; i++) {
    while (next < sorted.length && sorted[next] === i) {
      before.push(net);
      next++;
    }
    const c = tail.charCodeAt(i);
    if (inString) {
      if (c === 92) i++;
      else if (c === 34) inString = false;
    } else if (c === 34) inString = true;
    else if (c === 123 || c === 91) net++;
    else if (c === 125 || c === 93) net--;
  }
  sorted.forEach((pos, k) => out.set(pos, before[k] === undefined ? Number.POSITIVE_INFINITY : before[k]! - net));
  return out;
}

const lastOf = <T>(list: T[], test: (v: T) => boolean): T | undefined => {
  for (let i = list.length - 1; i >= 0; i--) if (test(list[i]!)) return list[i];
  return undefined;
};

/** Scan backwards from the known JSON end state to find metadata and any string cut by the tail boundary. */
function scanTail(tail: string, truncated: boolean): { metadata?: { start: number; end: number }; cutStringEnd: number } {
  const starts = new Set(Array.from(tail.matchAll(METADATA_OPEN))
    .filter((m) => !truncated || m.index > 0)
    .map((m) => m.index + m[0].length - 1));
  if (!truncated && starts.size === 0) return { cutStringEnd: 0 };
  let metadata: { start: number; end: number } | undefined;
  let depth = 0;
  let end = 0;
  let firstQuote = 0;
  let inString = false;
  for (let i = tail.length - 1; i >= 0; i--) {
    const c = tail[i];
    if (c === '"') {
      let before = i - 1;
      while (tail[before] === "\\") before--;
      if (truncated && before < 0) break;
      if ((i - 1 - before) % 2 === 0) {
        inString = !inString;
        firstQuote = i;
      }
      continue;
    }
    if (inString) continue;
    if (c === "}" || c === "]") {
      depth++;
      if (depth === 2) end = i + 1;
    } else if (c === "{" || c === "[") {
      if (!metadata && depth === 2 && starts.has(i)) {
        metadata = { start: i, end };
        if (!truncated) break;
      }
      depth--;
    }
  }
  return { metadata, cutStringEnd: truncated && inString ? firstQuote + 1 : 0 };
}

function claudeMetadataSession(metadata: string): string | undefined {
  try {
    const { user_id: userId } = JSON.parse(metadata) as { user_id?: unknown };
    if (typeof userId !== "string") return undefined;
    const suffix = SESSION_SUFFIX_PATTERN.exec(userId)?.[1];
    if (suffix) return suffix;
    const user = JSON.parse(userId) as { session_id?: unknown } | null;
    const id = user?.session_id;
    return typeof id === "string" && SHAPE.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The session id in the end of a buffered request body (Claude Code `metadata.user_id`), or undefined. Cheap: only the last bytes are decoded.
 * `cacheKey` is true when the id is a `prompt_cache_key`: the client chooses it, and it can be one value per user or per project, so
 * it is not known to name one conversation. Pool affinity (affinity.ts) takes it only for Codex, whose key is the conversation id.
 * `quoted` is true for an id that the client did not write as its own field: an escaped `session_id` in message text, or a field nested
 * deeper than the request (a tool input or function call that the model wrote). Affinity ignores it. It is the last choice: it is used
 * only when the tail holds no other id.
 *
 * Order of choice (a plain field counts only at top level or one level in, so a model cannot replace the real id):
 * the `session_id` or legacy `_session_` suffix inside `metadata.user_id`, the last plain `session_id`,
 * the last `request.sessionId`, `prompt_cache_key`, the last plain `conversation_id`/`conversationId`,
 * and at the end a quoted or nested `session_id` or `sessionId`.
 * Claude's `user_id` must be a direct field of the top-level `metadata` object.
 */
export function sessionKeyFromBodyTailWithSource(bytes: Uint8Array): { key: string; cacheKey: boolean; quoted: boolean } | undefined {
  if (bytes.length === 0) return undefined;
  const tail = new TextDecoder().decode(bytes.subarray(Math.max(0, bytes.length - BODY_TAIL_BYTES)));
  const { metadata, cutStringEnd } = scanTail(tail, bytes.length > BODY_TAIL_BYTES);
  if (metadata) {
    const key = claudeMetadataSession(tail.slice(metadata.start, metadata.end));
    if (key) return { key, cacheKey: false, quoted: false };
  }
  // Exclude session-like text inside user_id strings and fields inside metadata from the generic fallback.
  const userKeys = [...tail.matchAll(USER_ID_VALUE)];
  const eligible = (index: number): boolean => index >= cutStringEnd && (!metadata || index < metadata.start || index >= metadata.end);
  const sidAll = [...tail.matchAll(SESSION_ID_ALL)].filter((m) => SHAPE.test(m[1]!) && eligible(m.index)
    && !userKeys.some((user) => m.index > user.index && m.index < user.index + user[0].length));
  const camelAll = [...tail.matchAll(CAMEL_SESSION_ID)].filter((m) => SHAPE.test(m[1]!) && eligible(m.index));
  const convAll = [...tail.matchAll(CONVERSATION_ID_FIELD)].filter((m) => SHAPE.test(m[1]!) && eligible(m.index));
  const depth = depthsAt(tail, [
    ...sidAll.filter((m) => !m[0].includes("\\")).map((m) => m.index),
    ...camelAll.map((m) => m.index),
    ...convAll.map((m) => m.index),
  ]);
  const own = (index: number): boolean => (depth.get(index) ?? Number.POSITIVE_INFINITY) <= OWN_FIELD_DEPTH;
  const plain = lastOf(sidAll, (m) => !m[0].includes("\\") && own(m.index));
  if (plain) return { key: plain[1]!, cacheKey: false, quoted: false };
  const camel = lastOf(camelAll, (m) => own(m.index));
  if (camel) return { key: camel[1]!, cacheKey: false, quoted: false };
  let key: string | undefined;
  for (const m of tail.matchAll(PROMPT_CACHE_KEY)) if (eligible(m.index)) key = m[1];
  if (key !== undefined && SHAPE.test(key)) return { key, cacheKey: true, quoted: false };
  const conv = lastOf(convAll, (m) => own(m.index));
  if (conv) return { key: conv[1]!, cacheKey: false, quoted: false };
  const other = sidAll.at(-1)?.[1] ?? camelAll.at(-1)?.[1];
  return other !== undefined ? { key: other, cacheKey: false, quoted: true } : undefined;
}

/** The session id in the end of a buffered request body, or undefined (see `sessionKeyFromBodyTailWithSource`). */
export function sessionKeyFromBodyTail(bytes: Uint8Array): string | undefined {
  return sessionKeyFromBodyTailWithSource(bytes)?.key;
}

export interface GeminiBodyMetadata {
  sessionKey?: string;
  project?: string;
}

const MAX_USER_INFO_SCAN_CHARS = 64 * 1024;
const MAX_CAPTURED_PATH_CHARS = 1024;
const USER_INFO_OPEN = "<user_information>";
const USER_INFO_CLOSE = "</user_information>";
const TRAILING_PUNCT = new Set([".", ",", ";", ":", "`", '"', "'"]);
const CMD_WORKING_DIR = /^[ \t]{0,64}(?:[-*][ \t]{1,32})?(?:(?:Command |Current |Primary |Project )?(?:Working )?Directory|cwd):[ \t]{0,32}[`"']?(\/[^\r\n`"']{1,1024})/imu;
const PROSE_WORKING_DIR = /(?:The )?(?:user's )?(?:current )?working directory is:?[ \t]{0,32}[`"']?(\/[^\r\n`"']{1,1024})/iu;
const WORKSPACE_DIR = /^[ \t]{0,64}(?:[-*][ \t]{1,32})?(?:Workspace(?: Root| Path| Directory)?|Project Root|Repository Root|Root Directory|Repo Root):[ \t]{0,32}[`"']?(\/[^\r\n`"']{1,1024})/imu;
const XML_CWD = /<(?:cwd|working_directory|workspace)>[\s`"']{0,32}(\/[^<\r\n]{1,1024})<\/(?:cwd|working_directory|workspace)>/iu;
const ACTIVE_WORKSPACE_FIRST = /^[ \t]{0,64}(?:[-*][ \t]{1,32})?Active Workspaces:[ \t]{0,32}\r?\n[ \t]{0,64}-[ \t]{0,32}[`"']?(\/[^\r\n`"']{1,1024})/imu;
const REPO_LINE = /^[ \t]{0,64}(?:[-*][ \t]{1,32})?(?:Repo|Repository|Project):[ \t]{0,32}[`"']?([^\s()`"']{1,1024})/imu;
const RULE_OR_MD_PATH = /(?:<RULE\[|Contents of |# AGENTS\.md instructions for )[`"']?(\/[^\]\r\n"']{1,1024})/iu;
const CONVERSATION_ID = /^[ \t]{0,64}(?:[-*][ \t]{1,32})?Conversation ID:[ \t]{0,32}([A-Za-z0-9][A-Za-z0-9._:-]{7,127})\b/im;

function trimTrailingPunct(raw: string): string {
  let end = Math.min(raw.length, MAX_CAPTURED_PATH_CHARS);
  while (end > 0 && TRAILING_PUNCT.has(raw[end - 1]!)) end -= 1;
  return raw.slice(0, end);
}

function cleanCapturedPath(raw: string): string {
  let s = raw.slice(0, MAX_CAPTURED_PATH_CHARS).trim();
  for (let i = 1; i < s.length; i += 1) {
    if (s[i] === "(" && /\s/u.test(s[i - 1]!)) {
      s = s.slice(0, i).trimEnd();
      break;
    }
  }
  return trimTrailingPunct(s).trim();
}

function textFromContent(container: unknown): string {
  if (typeof container === "string") return container;
  if (Array.isArray(container)) {
    const chunks: string[] = [];
    for (const part of container) {
      if (typeof part === "string") chunks.push(part);
      else if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        chunks.push((part as { text: string }).text);
      }
    }
    return chunks.join("\n");
  }
  if (!container || typeof container !== "object") return "";
  const obj = container as { parts?: unknown; text?: unknown };
  if (typeof obj.text === "string") return obj.text;
  if (Array.isArray(obj.parts)) return textFromContent(obj.parts);
  return "";
}

function projectFromSystemScope(scope: string): string | undefined {
  for (const re of [CMD_WORKING_DIR, PROSE_WORKING_DIR, WORKSPACE_DIR, XML_CWD, ACTIVE_WORKSPACE_FIRST, RULE_OR_MD_PATH]) {
    const m = re.exec(scope)?.[1];
    if (!m) continue;
    const proj = validProjectLabel(projectFromCwd(cleanCapturedPath(m)));
    if (proj) return proj;
  }
  const repo = REPO_LINE.exec(scope)?.[1];
  if (repo) {
    const proj = validProjectLabel(trimTrailingPunct(repo));
    if (proj) return proj;
  }
  return undefined;
}

function extractUserInfoBlock(text: string): string | undefined {
  const openIdx = text.indexOf(USER_INFO_OPEN);
  if (openIdx === -1) return undefined;
  const contentStart = openIdx + USER_INFO_OPEN.length;
  const closeIdx = text.indexOf(USER_INFO_CLOSE, contentStart);
  if (closeIdx === -1) return undefined;
  const end = Math.min(closeIdx, contentStart + MAX_USER_INFO_SCAN_CHARS);
  return text.slice(contentStart, end);
}

/** Extracts project label and optional conversation id from client-generated system/developer instruction text. */
export function metadataFromSystemText(text: string): GeminiBodyMetadata {
  if (!text) return {};
  const infoBlock = extractUserInfoBlock(text);
  const project = (infoBlock ? projectFromSystemScope(infoBlock) : undefined) ?? projectFromSystemScope(text);
  let sessionKey: string | undefined;
  if (infoBlock) {
    const cid = CONVERSATION_ID.exec(infoBlock)?.[1]?.trim();
    if (cid && SHAPE.test(cid)) sessionKey = cid;
  }
  return { ...(sessionKey ? { sessionKey } : {}), ...(project ? { project } : {}) };
}

/**
 * Session id and project label from a buffered Gemini request body (both Code Assist `v1internal` envelopes and public `v1beta`
 * generate payloads). Only `request`/`body` session fields and `systemInstruction` text are read (never user `contents`), so
 * message text cannot spoof either field. Never throws.
 */
export function geminiBodyMetadata(bytes: Uint8Array): GeminiBodyMetadata {
  if (bytes.length === 0) return {};
  try {
    interface GeminiSessionBag {
      sessionId?: unknown;
      session_id?: unknown;
      conversationId?: unknown;
      conversation_id?: unknown;
      userPromptId?: unknown;
      user_prompt_id?: unknown;
    }
    const body = JSON.parse(new TextDecoder().decode(bytes)) as GeminiSessionBag & {
      metadata?: GeminiSessionBag;
      systemInstruction?: unknown;
      system_instruction?: unknown;
      request?: GeminiSessionBag & {
        metadata?: GeminiSessionBag;
        systemInstruction?: unknown;
        system_instruction?: unknown;
      };
    };
    let sessionKey: string | undefined;
    for (const v of [
      body.request?.sessionId,
      body.request?.session_id,
      body.sessionId,
      body.session_id,
      body.request?.conversationId,
      body.request?.conversation_id,
      body.conversationId,
      body.conversation_id,
      body.request?.metadata?.sessionId,
      body.request?.metadata?.session_id,
      body.metadata?.sessionId,
      body.metadata?.session_id,
      body.request?.metadata?.conversationId,
      body.request?.metadata?.conversation_id,
      body.metadata?.conversationId,
      body.metadata?.conversation_id,
    ]) {
      if (isValidSessionKey(v)) {
        sessionKey = v;
        break;
      }
    }
    const sysText = textFromContent(
      body.request?.systemInstruction ?? body.request?.system_instruction ?? body.systemInstruction ?? body.system_instruction,
    );
    const fromSys = metadataFromSystemText(sysText);
    let fallbackPromptSession: string | undefined;
    if (!sessionKey && !fromSys.sessionKey) {
      for (const v of [
        body.request?.userPromptId,
        body.request?.user_prompt_id,
        body.userPromptId,
        body.user_prompt_id,
        body.request?.metadata?.userPromptId,
        body.request?.metadata?.user_prompt_id,
        body.metadata?.userPromptId,
        body.metadata?.user_prompt_id,
      ]) {
        const parsed = sessionKeyFromUserPromptId(v);
        if (parsed !== undefined) {
          fallbackPromptSession = parsed;
          break;
        }
      }
    }
    const resolvedSession = sessionKey ?? fromSys.sessionKey ?? fallbackPromptSession;
    return {
      ...(resolvedSession ? { sessionKey: resolvedSession } : {}),
      ...(fromSys.project ? { project: fromSys.project } : {}),
    };
  } catch {
    // Not JSON: no metadata.
    return {};
  }
}

function unescapeJsonSlice(slice: string): string {
  return slice
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\//g, "/")
    .replace(/\\\\/g, "\\")
    .replace(/:\s*"/g, ":\n")
    .replace(/"(?=\s*[,}\]])/g, "\n");
}

/**
 * Best-effort metadata from the leading bytes (`head`) of a streamed Gemini body that exceeded the replay cap.
 * Reads only `systemInstruction` and top-level/request session fields before any `contents` field. Never throws.
 */
export function geminiHeadMetadata(head: Uint8Array): GeminiBodyMetadata {
  if (head.length === 0) return {};
  const raw = new TextDecoder().decode(head);
  const contentsIdx = raw.search(/"contents"\s*:/);
  const beforeContents = contentsIdx >= 0 ? raw.slice(0, contentsIdx) : raw;
  let sessionKey: string | undefined;
  const sidMatch = /"(?:sessionId|session_id|conversationId|conversation_id)"\s*:\s*"([A-Za-z0-9][A-Za-z0-9._:-]{7,127})"/.exec(beforeContents);
  if (sidMatch && SHAPE.test(sidMatch[1]!)) sessionKey = sidMatch[1];
  const sysIdx = beforeContents.search(/"system(?:Instruction|_instruction)"\s*:/);
  const fromSys = sysIdx >= 0 ? metadataFromSystemText(unescapeJsonSlice(beforeContents.slice(sysIdx))) : {};
  let fallbackPromptSession: string | undefined;
  if (!sessionKey && !fromSys.sessionKey) {
    const upidMatch = /"(?:userPromptId|user_prompt_id)"\s*:\s*"([^"\\]{8,192})"/.exec(beforeContents);
    if (upidMatch) fallbackPromptSession = sessionKeyFromUserPromptId(upidMatch[1]);
  }
  const resolvedSession = sessionKey ?? fromSys.sessionKey ?? fallbackPromptSession;
  return {
    ...(resolvedSession ? { sessionKey: resolvedSession } : {}),
    ...(fromSys.project ? { project: fromSys.project } : {}),
  };
}

/**
 * Project label from client-generated system/developer instructions in a buffered request body
 * (Anthropic `system`, OpenAI Responses `instructions` + `input` system/developer items, OpenAI Chat `messages`
 * system/developer items, or Gemini `systemInstruction`). Never reads user/assistant/tool messages. Never throws.
 */
export function systemProjectFromBody(bytes: Uint8Array): string | undefined {
  if (bytes.length === 0) return undefined;
  try {
    const body = JSON.parse(new TextDecoder().decode(bytes)) as {
      system?: unknown;
      system_prompt?: unknown;
      systemPrompt?: unknown;
      instructions?: unknown;
      systemInstruction?: unknown;
      system_instruction?: unknown;
      messages?: unknown;
      input?: unknown;
      request?: { systemInstruction?: unknown; system_instruction?: unknown };
    };
    const chunks: string[] = [];
    for (const candidate of [
      body.system,
      body.system_prompt,
      body.systemPrompt,
      body.instructions,
      body.request?.systemInstruction,
      body.request?.system_instruction,
      body.systemInstruction,
      body.system_instruction,
    ]) {
      const t = textFromContent(candidate);
      if (t) chunks.push(t);
    }
    for (const list of [body.messages, body.input]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const role = (item as { role?: unknown }).role;
        if (role !== "system" && role !== "developer") continue;
        const rec = item as { content?: unknown; parts?: unknown };
        const t = textFromContent(rec.content ?? rec.parts);
        if (t) chunks.push(t);
      }
    }
    if (chunks.length === 0) return undefined;
    return metadataFromSystemText(chunks.join("\n")).project;
  } catch {
    return undefined;
  }
}

/** Reads a JSON string token starting at `raw[pos] === '"'`, returning its decoded value and next index, or undefined if truncated/invalid. */
function readJsonStringToken(raw: string, pos: number): { value: string; end: number } | undefined {
  if (raw[pos] !== '"') return undefined;
  let i = pos + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') {
      try {
        return { value: JSON.parse(raw.slice(pos, i + 1)) as string, end: i + 1 };
      } catch {
        return undefined;
      }
    }
    i++;
  }
  return undefined;
}

/** Reads the top-level `"role"` property of a truncated JSON object slice, or undefined when unknown or nested. */
function topLevelRoleOfTruncatedObject(slice: string): string | undefined {
  let i = 1;
  const skipWs = () => {
    while (i < slice.length && (slice[i] === " " || slice[i] === "\t" || slice[i] === "\r" || slice[i] === "\n")) i++;
  };
  while (i < slice.length) {
    skipWs();
    if (i >= slice.length || slice[i] === "}") return undefined;
    const key = readJsonStringToken(slice, i);
    if (!key) return undefined;
    i = key.end;
    skipWs();
    if (slice[i] !== ":") return undefined;
    i++;
    skipWs();
    if (i >= slice.length) return undefined;
    if (key.value === "role") {
      return readJsonStringToken(slice, i)?.value;
    }
    const c = slice[i];
    if (c === '"') {
      const str = readJsonStringToken(slice, i);
      if (!str) return undefined;
      i = str.end;
    } else if (c === "{" || c === "[") {
      let depth = 0;
      let inStr = false;
      while (i < slice.length) {
        const ch = slice[i];
        if (inStr) {
          if (ch === "\\") {
            i += 2;
            continue;
          }
          if (ch === '"') inStr = false;
        } else if (ch === '"') {
          inStr = true;
        } else if (ch === "{" || ch === "[") {
          depth++;
        } else if (ch === "}" || ch === "]") {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        i++;
      }
      if (depth !== 0) return undefined;
    } else {
      while (i < slice.length && slice[i] !== "," && slice[i] !== "}") i++;
    }
    skipWs();
    if (slice[i] === ",") {
      i++;
      continue;
    }
    return undefined;
  }
  return undefined;
}

/**
 * Extracts project text only from leading `"role": "system"|"developer"` objects in `"messages"` / `"input"`.
 * Stops immediately on any non-system/developer object, non-object item, parse error, or truncated object whose top-level role is unknown.
 */
function leadingSystemProjectFromMessages(raw: string): string | undefined {
  const m = /"(?:messages|input)"\s*:\s*\[/.exec(raw);
  if (!m) return undefined;
  let i = m.index + m[0].length;
  const skipWs = () => {
    while (i < raw.length && (raw[i] === " " || raw[i] === "\t" || raw[i] === "\r" || raw[i] === "\n")) i++;
  };
  const chunks: string[] = [];
  while (i < raw.length) {
    skipWs();
    if (i >= raw.length || raw[i] === "]") break;
    if (raw[i] !== "{") break;
    const objStart = i;
    let depth = 0;
    let inStr = false;
    while (i < raw.length) {
      const ch = raw[i];
      if (inStr) {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
      i++;
    }
    const objSlice = raw.slice(objStart, i);
    if (depth === 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(objSlice);
      } catch {
        break;
      }
      if (!parsed || typeof parsed !== "object") break;
      const role = (parsed as { role?: unknown }).role;
      if (role !== "system" && role !== "developer") break;
      const rec = parsed as { content?: unknown; parts?: unknown };
      const t = textFromContent(rec.content ?? rec.parts);
      if (t) chunks.push(t);
    } else {
      const role = topLevelRoleOfTruncatedObject(objSlice);
      if (role === "system" || role === "developer") {
        chunks.push(unescapeJsonSlice(objSlice));
      }
      break;
    }
    skipWs();
    if (raw[i] === ",") {
      i++;
      continue;
    }
    break;
  }
  if (chunks.length === 0) return undefined;
  return metadataFromSystemText(chunks.join("\n")).project;
}

/**
 * Best-effort project label from the leading bytes (`head`) of a streamed request body.
 * Reads `"system"` / `"system_prompt"` / `"systemPrompt"` / `"instructions"` before `"messages"` / `"input"` / `"contents"`,
 * or leading `"role": "system"|"developer"` items inside `"messages"` / `"input"` strictly before any user/assistant/tool item.
 * Never throws.
 */
export function systemProjectFromHead(head: Uint8Array): string | undefined {
  if (head.length === 0) return undefined;
  const raw = new TextDecoder().decode(head);
  const stopIdx = raw.search(/"(?:messages|input|contents)"\s*:/);
  const before = stopIdx >= 0 ? raw.slice(0, stopIdx) : raw;
  const sysIdx = before.search(/"(?:system|system_prompt|systemPrompt|instructions)"\s*:/);
  if (sysIdx >= 0) {
    const found = metadataFromSystemText(unescapeJsonSlice(before.slice(sysIdx))).project;
    if (found) return found;
  }
  return leadingSystemProjectFromMessages(raw);
}

/**
 * The session id of a Gemini generate body (`request.sessionId`, `request.session_id`, top-level `sessionId`/`session_id`,
 * or `<user_information>` `Conversation ID` inside `systemInstruction`), by a parse of the whole buffered body.
 * Used when the tail holds no id (a long conversation can put the field before the last 4 KiB), and when the tail holds only a quoted or
 * nested one (`quoted: true`). Never throws.
 */
export function sessionKeyFromGeminiBody(bytes: Uint8Array): string | undefined {
  return geminiBodyMetadata(bytes).sessionKey;
}

/** The tool family in a user agent, for example `claude-cli` from `claude-cli/2.1.321 (...)`, lower case, or undefined. */
export function clientFamily(userAgent: string | null | undefined): string | undefined {
  const m = /^\s*([A-Za-z][A-Za-z0-9._-]{0,39})/.exec(userAgent ?? "");
  return m ? m[1]!.toLowerCase() : undefined;
}
