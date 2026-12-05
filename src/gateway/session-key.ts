/**
 * The client's own session id, read from a gateway request, so the ledger can show which accounts one session used.
 * The id is whatever the tool already keeps for its session, so a console can match it to a running agent:
 *   - Claude Code sends `x-claude-code-session-id`, and the same id as `session_id` inside `metadata.user_id` of the body
 *     (a JSON string in current versions, a `..._session_<id>` suffix in older ones). The transcript file is named for it.
 *   - Codex sends `session-id` (also `thread-id`). The rollout file name ends with it. Its Responses body also holds the same
 *     conversation id as `prompt_cache_key`, near the end, so a request whose header a proxy dropped still gets an id.
 *   - OpenCode sends `x-opencode-session`, one stable id per conversation (the OpenCode Go endpoint refuses a request without it).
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

const SESSION_HEADERS = ["x-claude-code-session-id", "session-id", "session_id", "x-session-id", "x-opencode-session", "x-grok-conv-id"] as const;
const SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
/** How much of the end of a buffered body is searched for `metadata.user_id` (Claude Code puts `metadata` last). */
export const BODY_TAIL_BYTES = 4096;
const SESSION_ID_PATTERN = /\\?"session_id\\?"\s*:\s*\\?"([A-Za-z0-9][A-Za-z0-9._:-]{7,127})\\?"/;
/** agy's `request.sessionId`: plain (unescaped) field only, the last one of the tail wins, so a copy quoted inside a message is skipped. */
const CAMEL_SESSION_ID = /"sessionId"\s*:\s*"([A-Za-z0-9][A-Za-z0-9._:-]{7,127})"/g;
const SESSION_SUFFIX_PATTERN = /_session_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/;
/**
 * `prompt_cache_key` is a top-level field of the body. It is read only when written plain (no escaped quote), and the LAST match of the tail
 * wins: a copy inside a message (a quoted request in a chat, a tool result) is a JSON string with escaped quotes, or comes earlier in the text.
 */
const PROMPT_CACHE_KEY = /"prompt_cache_key"\s*:\s*"([A-Za-z0-9][A-Za-z0-9._:-]{7,127})"/g;

/** A header value that looks like a session id, or undefined. */
export function sessionKeyFromHeaders(headers: Pick<Headers, "get">): string | undefined {
  for (const name of SESSION_HEADERS) {
    const v = headers.get(name)?.trim();
    if (v && SHAPE.test(v)) return v;
  }
  return undefined;
}

/** The `metadata.user_id` field: a JSON string value (Claude Code writes its own JSON into it, so its quotes are escaped inside). */
const USER_ID_VALUE = /"user_id"\s*:\s*"((?:[^"\\]|\\.)*)"/g;

/**
 * True when the session id matched as an ESCAPED field (`\"session_id\"`) that is not inside the `metadata.user_id` string. Such a match is
 * text inside a message (a quoted request, a tool result), not the client's own id. The ledger keeps reading it (a change would alter
 * recorded keys); pool affinity ignores it.
 */
function isQuotedSessionId(tail: string, matched: string, id: string): boolean {
  if (!matched.includes("\\")) return false;
  for (const m of tail.matchAll(USER_ID_VALUE)) if (m[1]!.includes(id)) return false;
  return true;
}

/**
 * The session id in the end of a buffered request body (Claude Code `metadata.user_id`), or undefined. Cheap: only the last bytes are decoded.
 * `cacheKey` is true when the id is a `prompt_cache_key`: the client chooses it, and it can be one value per user or per project, so
 * it is not known to name one conversation. Pool affinity (affinity.ts) takes it only for Codex, whose key is the conversation id.
 * `quoted` is true for an escaped `session_id` that is not inside `metadata.user_id`: text of a message, which affinity ignores.
 */
export function sessionKeyFromBodyTailWithSource(bytes: Uint8Array): { key: string; cacheKey: boolean; quoted: boolean } | undefined {
  if (bytes.length === 0) return undefined;
  const tail = new TextDecoder().decode(bytes.subarray(Math.max(0, bytes.length - BODY_TAIL_BYTES)));
  const sidMatch = SESSION_ID_PATTERN.exec(tail);
  const sid = sidMatch?.[1];
  if (sid && SHAPE.test(sid)) return { key: sid, cacheKey: false, quoted: isQuotedSessionId(tail, sidMatch[0], sid) };
  let camel: string | undefined;
  for (const m of tail.matchAll(CAMEL_SESSION_ID)) camel = m[1];
  if (camel !== undefined && SHAPE.test(camel)) return { key: camel, cacheKey: false, quoted: false };
  let key: string | undefined;
  for (const m of tail.matchAll(PROMPT_CACHE_KEY)) key = m[1];
  if (key !== undefined && SHAPE.test(key)) return { key, cacheKey: true, quoted: false };
  const suffix = SESSION_SUFFIX_PATTERN.exec(tail)?.[1];
  return suffix && SHAPE.test(suffix) ? { key: suffix, cacheKey: false, quoted: false } : undefined;
}

/** The session id in the end of a buffered request body, or undefined (see `sessionKeyFromBodyTailWithSource`). */
export function sessionKeyFromBodyTail(bytes: Uint8Array): string | undefined {
  return sessionKeyFromBodyTailWithSource(bytes)?.key;
}

/**
 * The session id of a Code Assist generate body (`request.sessionId` or `request.session_id`), by a parse of the whole buffered body.
 * Used only when the tail holds no id (a long conversation can put the field before the last 4 KiB). Never throws.
 */
export function sessionKeyFromGeminiBody(bytes: Uint8Array): string | undefined {
  if (bytes.length === 0) return undefined;
  try {
    const body = JSON.parse(new TextDecoder().decode(bytes)) as { request?: { sessionId?: unknown; session_id?: unknown } };
    for (const v of [body.request?.sessionId, body.request?.session_id]) if (typeof v === "string" && SHAPE.test(v)) return v;
  } catch {
    // Not JSON: no id.
  }
  return undefined;
}

/** The tool family in a user agent, for example `claude-cli` from `claude-cli/2.1.321 (...)`, lower case, or undefined. */
export function clientFamily(userAgent: string | null | undefined): string | undefined {
  const m = /^\s*([A-Za-z][A-Za-z0-9._-]{0,39})/.exec(userAgent ?? "");
  return m ? m[1]!.toLowerCase() : undefined;
}
