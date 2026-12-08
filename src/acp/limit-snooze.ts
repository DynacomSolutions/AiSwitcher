/**
 * Snooze and resume for ACP threads that hit a usage limit (board 5.246).
 *
 * T3 Code snoozes a Claude thread until the reset time of a limit and resumes it. Its generic ACP driver (Kimi) and its
 * Grok driver never read a reset time from a failure, so the relay does it through T3's own MCP tools:
 * - `t3_thread_organize` with `{ action: "snooze", snoozedUntil }` (the thread of the session; no thread id needed);
 * - `schedule_task` once at the reset time plus a short delay, bound to the same thread, which posts a short prompt.
 *
 * T3 gives each ACP session a `t3-code` MCP server in `session/new` (and `session/load`, `session/resume`): either a
 * stdio server (command `t3 acp-mcp-bridge`) whose `env` holds `T3_ACP_MCP_ENDPOINT` and `T3_ACP_MCP_AUTHORIZATION`, or,
 * when the agent supports it, an `http` server with `url` and an `Authorization` header. Both reach the same endpoint:
 * streamable HTTP MCP, one JSON-RPC message per POST, answered as JSON or as an event stream. The endpoint and its
 * authorization are kept in memory only and never logged.
 */

import { redactLinks, redactText } from "../gateway/upstream-error.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

export const MCP_SERVER_NAME = "t3-code";
export const RESUME_DELAY_MS = 30_000;
/** A reset at least this far away is a long usage-limit sleep, not a short burst retry. Two minutes. */
export const IN_TURN_LIMIT_MIN_MS = 120_000;
/** Tolerance window when deduplicating snoozes for the same session (covers retry-delay rounding and clock drift). */
export const SNOOZE_DEDUPE_WINDOW_MS = IN_TURN_LIMIT_MIN_MS;
/** A reset later than this is not trusted (a wrong clock or text): no snooze. */
export const MAX_RESET_MS = 8 * 24 * 3600_000;
export const RESUME_PROMPT = "The usage limit has reset. Continue the task from where you stopped.";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const MCP_TIMEOUT_MS = 20_000;
/** Maximum characters kept from an MCP tool error detail so structured messages such as OrchestratorMcpFailure are not cut off. */
const MCP_TOOL_ERROR_MAX = 500;
/** Maximum characters kept in `ownMessage` stderr logs (covers the prefix plus the full tool error detail). */
const OWN_MESSAGE_MAX = 560;
/** Maximum characters kept in a short user-facing snooze failure reason. */
const SHORT_REASON_MAX = 200;
/** Maximum time the relay waits for in-flight snooze/resume MCP calls before cancelling a turn or exiting. */
export const SNOOZE_FLUSH_TIMEOUT_MS = 8_000;

export type SnoozeOutcome =
  | { status: "snoozed" }
  | { status: "failed"; reason: string }
  | { status: "pending" };

export interface McpEndpoint {
  url: string;
  authorization: string;
}

/** Name and value pairs from an ACP `env` or `headers` list or plain object. */
function pairs(list: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (Array.isArray(list)) {
    for (const item of list) {
      const o = obj(item);
      const name = str(o?.name) ?? str(o?.key);
      const value = str(o?.value);
      if (name !== undefined && value !== undefined) out.set(name.toLowerCase(), value);
    }
    return out;
  }
  const record = obj(list);
  if (record) {
    for (const [k, v] of Object.entries(record)) {
      const name = str(k);
      const value = str(v);
      if (name !== undefined && value !== undefined) out.set(name.toLowerCase(), value);
    }
  }
  return out;
}

function endpointFromEntry(s: Json): McpEndpoint | undefined {
  const url = str(s.url) ?? str(s.httpUrl) ?? str(s.endpoint);
  if (url !== undefined) {
    const authorization = pairs(s.headers).get("authorization") ?? str(s.authorization);
    if (authorization !== undefined) return { url, authorization };
  }
  const env = pairs(s.env);
  const endpoint = env.get("t3_acp_mcp_endpoint");
  const authorization = env.get("t3_acp_mcp_authorization");
  if (endpoint !== undefined && authorization !== undefined) return { url: endpoint, authorization };
  return undefined;
}

/** The T3 MCP endpoint from process env (`T3_ACP_MCP_ENDPOINT` and `T3_ACP_MCP_AUTHORIZATION`). */
export function endpointFromEnv(env: Record<string, string | undefined> | undefined): McpEndpoint | undefined {
  if (!env) return undefined;
  const url = str(env.T3_ACP_MCP_ENDPOINT);
  const authorization = str(env.T3_ACP_MCP_AUTHORIZATION);
  return url !== undefined && authorization !== undefined ? { url, authorization } : undefined;
}

/** The T3 MCP endpoint in the `mcpServers` of a `session/new`, `session/load`, `session/resume` or `session/fork` request. */
export function endpointFromServers(mcpServers: unknown): McpEndpoint | undefined {
  if (Array.isArray(mcpServers)) {
    for (const raw of mcpServers) {
      const s = obj(raw);
      if (!s || s.name !== MCP_SERVER_NAME) continue;
      const ep = endpointFromEntry(s);
      if (ep) return ep;
    }
    return undefined;
  }
  const record = obj(mcpServers);
  if (record) {
    const entry = obj(record[MCP_SERVER_NAME]);
    if (entry) return endpointFromEntry(entry);
  }
  return undefined;
}

/** The reset time in a limit text (`Resets at 2026-11-21T03:00:00Z.`) when it is later than `nowMs`. */
export function resetFromText(text: string, nowMs: number): Date | undefined {
  const m = /Resets at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z)/.exec(text);
  if (!m) return undefined;
  const at = new Date(m[1] as string);
  return Number.isNaN(at.getTime()) || at.getTime() <= nowMs || at.getTime() > nowMs + MAX_RESET_MS ? undefined : at;
}

/** Fallback reset time from a kimi-code retry notice (`in 302698s · ...`) when 240-char truncation clips `Resets at`. */
export function resetFromRetryDelay(text: string, nowMs: number): Date | undefined {
  const m = /(?:^|[\n·]\s*)in (\d+)s(?=\s*·)/.exec(text);
  if (!m) return undefined;
  const ms = Number(m[1]) * 1000;
  return !Number.isFinite(ms) || ms <= IN_TURN_LIMIT_MIN_MS || ms > MAX_RESET_MS ? undefined : new Date(nowMs + ms);
}

export interface LimitFailure {
  /** The text the client would show. */
  text: string;
  status?: number;
  /** Agent error code (`provider.rate_limit`) or the JSON-RPC error code as text. */
  code?: string;
  /** Explicit reset time when the agent truncated its trailing `Resets at <ISO>Z` text. */
  resetAt?: Date;
}

const USAGE_LIMIT_TEXT = /(?:you['’]ve hit your (?:\d+(?:\.\d+)?[- ]hour|weekly|usage|rate) limit|usage limit (?:reached|exhausted)|subscription (?:usage )?limit (?:reached|exhausted))/i;
/** T3 Code maps this ACP error code to a usage limit. */
export const USAGE_LIMIT_RPC_CODE = "-32003";

/** Whether a failure is a usage or rate limit (not any other provider error). */
export function isLimitFailure(f: LimitFailure): boolean {
  return f.code === USAGE_LIMIT_RPC_CODE || USAGE_LIMIT_TEXT.test(f.text);
}

export type McpFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<Response>;

export interface McpCaller {
  /** Calls one tool and gives its data (structured content, or the JSON text of the first text part). */
  call(endpoint: McpEndpoint, tool: string, args: Json): Promise<Json>;
}

/** The data object of a `tools/call` result. */
export function toolData(result: Json | undefined): Json {
  const structured = obj(result?.structuredContent);
  if (structured) return structured;
  const parts = Array.isArray(result?.content) ? result.content : [];
  for (const part of parts) {
    const text = str(obj(part)?.text);
    if (text === undefined) continue;
    try {
      const o = obj(JSON.parse(text));
      if (o) return o;
    } catch {
      // not JSON
    }
  }
  return {};
}

/** The first string stored under `key` in `data` or nested objects up to `depth` levels deep. */
function findString(data: Json, key: string, depth = 4): string | undefined {
  const direct = str(data[key]);
  if (direct !== undefined) return direct;
  if (depth <= 0) return undefined;
  for (const v of Object.values(data)) {
    const nestedObj = obj(v);
    if (!nestedObj) continue;
    const nested = findString(nestedObj, key, depth - 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/** The first value (any type, not null) stored under `key` in `data` or nested objects up to `depth` levels deep. */
function findValue(data: Json, key: string, depth = 4): unknown {
  if (data[key] !== undefined && data[key] !== null) return data[key];
  if (depth <= 0) return undefined;
  for (const v of Object.values(data)) {
    const nestedObj = obj(v);
    if (!nestedObj) continue;
    const nested = findValue(nestedObj, key, depth - 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/** The JSON-RPC answer in a response that is JSON or an event stream (`data:` lines). */
async function readAnswer(res: Response, id: number): Promise<Json | undefined> {
  const text = await res.text();
  const candidates = (res.headers.get("content-type") ?? "").includes("text/event-stream")
    ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim())
    : [text];
  for (const c of candidates) {
    try {
      const o = obj(JSON.parse(c));
      if (o && o.id === id) return o;
    } catch {
      // not a JSON line
    }
  }
  return undefined;
}

function toolErrorText(result: Json | undefined): string | undefined {
  const parts = Array.isArray(result?.content) ? result.content : [];
  for (const part of parts) {
    const text = str(obj(part)?.text);
    if (text !== undefined) return text;
  }
  return undefined;
}

const DEFERRED_TOOL_ERROR = /(?:unknown tool|tool\b.*\bnot found|not registered|deferred|tool_call|tool_search)/i;

function isDeferredToolError(code: unknown, message: string | undefined): boolean {
  return code === -32601 || code === -32602 || (message !== undefined && DEFERRED_TOOL_ERROR.test(message));
}

class McpRpcError extends Error {
  constructor(
    readonly code: unknown,
    readonly rpcMessage: string | undefined,
  ) {
    super(rpcMessage ? `MCP error ${String(code)}: ${redactText(redactLinks(rpcMessage), MCP_TOOL_ERROR_MAX)}` : `MCP error ${String(code)}`);
  }
}

/** A small MCP client over streamable HTTP: initialize, initialized, one tool call (with `tool_call` fallback for deferred T3 tools). Throws on any failure. */
export function mcpCaller(fetchImpl: McpFetch = fetch as unknown as McpFetch): McpCaller {
  return {
    async call(endpoint, tool, args) {
      let sessionId: string | undefined;
      let nextId = 0;
      const post = async (message: Json, id?: number): Promise<Json | undefined> => {
        const res = await fetchImpl(endpoint.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: endpoint.authorization,
            ...(sessionId ? { "mcp-session-id": sessionId } : {}),
            ...(sessionId ? { "mcp-protocol-version": MCP_PROTOCOL_VERSION } : {}),
          },
          body: JSON.stringify(message),
          signal: AbortSignal.timeout(MCP_TIMEOUT_MS),
        });
        sessionId = res.headers.get("mcp-session-id") ?? sessionId;
        if (!res.ok) {
          await res.text().catch(() => "");
          throw new Error(`MCP endpoint answered HTTP ${res.status}`);
        }
        if (id === undefined) {
          await res.text().catch(() => "");
          return undefined;
        }
        const answer = await readAnswer(res, id);
        if (!answer) throw new Error("MCP endpoint gave no answer");
        const error = obj(answer.error);
        if (error) throw new McpRpcError(error.code, str(error.message));
        return answer;
      };
      const request = (method: string, params: Json) => {
        const id = nextId++;
        return post({ jsonrpc: "2.0", id, method, params }, id);
      };
      const callViaDeferred = async (): Promise<Json> => {
        const fallback = obj((await request("tools/call", { name: "tool_call", arguments: { name: tool, arguments: args } }))?.result);
        if (fallback?.isError === true) {
          const detail = toolErrorText(fallback);
          throw new Error(detail ? `tool ${tool} reported an error: ${redactText(redactLinks(detail), MCP_TOOL_ERROR_MAX)}` : `tool ${tool} reported an error`);
        }
        return toolData(fallback);
      };
      await request("initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "ais-acp-relay", version: "1" } });
      await post({ jsonrpc: "2.0", method: "notifications/initialized" });
      let result: Json | undefined;
      try {
        result = obj((await request("tools/call", { name: tool, arguments: args }))?.result);
      } catch (err) {
        if (tool !== "tool_call" && err instanceof McpRpcError && isDeferredToolError(err.code, err.rpcMessage)) {
          return callViaDeferred();
        }
        throw err;
      }
      if (result?.isError === true) {
        const detail = toolErrorText(result);
        if (tool !== "tool_call" && isDeferredToolError(undefined, detail)) {
          return callViaDeferred();
        }
        throw new Error(detail ? `tool ${tool} reported an error: ${redactText(redactLinks(detail), MCP_TOOL_ERROR_MAX)}` : `tool ${tool} reported an error`);
      }
      return toolData(result);
    },
  };
}

export interface LimitSnoozerOptions {
  caller?: McpCaller;
  now?: () => number;
  log?: (line: string) => void;
  /** Process environment fallback (`T3_ACP_MCP_ENDPOINT`, `T3_ACP_MCP_AUTHORIZATION`) when a session setup omits `t3-code`. */
  env?: Record<string, string | undefined>;
  /** Maximum milliseconds `flush` / `flushSession` waits for in-flight MCP calls. Default SNOOZE_FLUSH_TIMEOUT_MS. */
  flushTimeoutMs?: number;
}

interface Scheduled {
  taskId: string;
  runAtMs: number;
  endpoint: McpEndpoint;
}

interface ActiveSnooze {
  resetMs: number;
  clearOnSuccess: boolean;
}

async function waitBounded(promises: Promise<void>[], timeoutMs: number): Promise<void> {
  if (promises.length === 0) return;
  if (timeoutMs <= 0) {
    await Promise.allSettled(promises);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(promises),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Keeps the MCP endpoint of each session and snoozes plus schedules a resume once per failure. */
export class LimitSnoozer {
  private readonly endpoints = new Map<string, McpEndpoint>();
  private readonly fallbackEndpoint: McpEndpoint | undefined;
  private readonly flushTimeoutMs: number;
  /** The active snooze per session so shifted retry delays and exact turn-end resets do not double-snooze. */
  private readonly activeSnooze = new Map<string, ActiveSnooze>();
  /** The outcome of the latest snooze attempt per session. */
  private readonly lastOutcome = new Map<string, SnoozeOutcome>();
  /** The resume task of each session, until it runs or a prompt succeeds first. */
  private readonly scheduled = new Map<string, Scheduled>();
  private readonly pending = new Set<Promise<void>>();
  private readonly pendingBySession = new Map<string, Set<Promise<void>>>();
  private readonly caller: McpCaller;

  constructor(private readonly opts: LimitSnoozerOptions = {}) {
    this.caller = opts.caller ?? mcpCaller();
    this.fallbackEndpoint = endpointFromEnv(opts.env);
    this.flushTimeoutMs = opts.flushTimeoutMs ?? SNOOZE_FLUSH_TIMEOUT_MS;
  }

  private nowMs(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private resolveEndpoint(sessionId: string): McpEndpoint | undefined {
    return this.endpoints.get(sessionId) ?? this.fallbackEndpoint;
  }

  private track(sessionId: string | undefined, work: Promise<void>): void {
    this.pending.add(work);
    let sessionSet: Set<Promise<void>> | undefined;
    if (sessionId !== undefined) {
      sessionSet = this.pendingBySession.get(sessionId);
      if (!sessionSet) {
        sessionSet = new Set();
        this.pendingBySession.set(sessionId, sessionSet);
      }
      sessionSet.add(work);
    }
    void work.finally(() => {
      this.pending.delete(work);
      if (sessionSet && sessionId !== undefined) {
        sessionSet.delete(work);
        if (sessionSet.size === 0) this.pendingBySession.delete(sessionId);
      }
    });
  }

  /** Waits up to `timeoutMs` for in-flight snooze/resume MCP calls of `sessionId` to complete. Never throws. */
  async flushSession(sessionId: string, timeoutMs = this.flushTimeoutMs): Promise<void> {
    const set = this.pendingBySession.get(sessionId);
    if (!set || set.size === 0) return;
    await waitBounded([...set], timeoutMs);
  }

  /** Waits up to `timeoutMs` for all in-flight MCP calls to complete before relay exit. Never throws. */
  async flush(timeoutMs = this.flushTimeoutMs): Promise<void> {
    if (this.pending.size === 0) return;
    await waitBounded([...this.pending], timeoutMs);
  }

  /** True when `sessionId` already has a future snooze that covers `resetMs` within the dedupe window. */
  private isDuplicateSnooze(sessionId: string, resetMs: number, nowMs: number): boolean {
    const active = this.activeSnooze.get(sessionId);
    return active !== undefined && active.resetMs > nowMs && resetMs <= active.resetMs + SNOOZE_DEDUPE_WINDOW_MS;
  }

  setEndpoint(sessionId: string, endpoint: McpEndpoint): void {
    this.endpoints.set(sessionId, endpoint);
  }

  getEndpoint(sessionId: string): McpEndpoint | undefined {
    return this.resolveEndpoint(sessionId);
  }

  /** Outcome of the latest snooze attempt for `sessionId`, or undefined if none started. */
  lastSnoozeOutcome(sessionId: string): SnoozeOutcome | undefined {
    return this.lastOutcome.get(sessionId);
  }

  /** Never throws; starts the snooze and resume calls, which the caller can await via `flushSession` / `flush`. */
  onFailure(sessionId: string, failure: LimitFailure): void {
    try {
      if (!isLimitFailure(failure)) return;
      const nowMs = this.nowMs();
      const reset = resetFromText(failure.text, nowMs);
      if (!reset) return;
      const endpoint = this.resolveEndpoint(sessionId);
      if (!endpoint) {
        this.opts.log?.("acp-relay: usage limit with a reset time, but no T3 MCP server known for this session");
        return;
      }
      const resetMs = reset.getTime();
      if (this.isDuplicateSnooze(sessionId, resetMs, nowMs)) return;
      this.activeSnooze.set(sessionId, { resetMs, clearOnSuccess: true });
      this.lastOutcome.set(sessionId, { status: "pending" });
      this.track(sessionId, this.run(sessionId, endpoint, reset, true));
    } catch {
      // never changes the answer
    }
  }

  /**
   * A long usage-limit retry inside an open prompt. The agent sleeps until the reset, so the turn never ends on its own.
   * Snooze the thread and schedule the resume. The resume is not registered for `onSuccess` deletion: the cancelled turn
   * ends "ok" and must not delete it. Returns true only for the first snooze of this session and reset. Never throws.
   */
  onInTurnLimit(sessionId: string, failure: LimitFailure): boolean {
    try {
      if (!isLimitFailure(failure)) return false;
      const nowMs = this.nowMs();
      const reset =
        resetFromText(failure.text, nowMs) ??
        (failure.resetAt && !Number.isNaN(failure.resetAt.getTime()) && failure.resetAt.getTime() > nowMs && failure.resetAt.getTime() <= nowMs + MAX_RESET_MS
          ? failure.resetAt
          : undefined);
      if (!reset || reset.getTime() - nowMs <= IN_TURN_LIMIT_MIN_MS) return false;
      const endpoint = this.resolveEndpoint(sessionId);
      if (!endpoint) {
        this.opts.log?.("acp-relay: in-turn usage limit with a reset time, but no T3 MCP server known for this session");
        return false;
      }
      const resetMs = reset.getTime();
      if (this.isDuplicateSnooze(sessionId, resetMs, nowMs)) return false;
      this.activeSnooze.set(sessionId, { resetMs, clearOnSuccess: false });
      this.lastOutcome.set(sessionId, { status: "pending" });
      this.track(sessionId, this.run(sessionId, endpoint, reset, false));
      return true;
    } catch {
      // never changes the answer
      return false;
    }
  }

  /**
   * A prompt of the session ended well. When it did so before the resume task ran, the task would start a second turn,
   * so it is deleted. Never throws and never waits.
   */
  onSuccess(sessionId: string): void {
    try {
      const active = this.activeSnooze.get(sessionId);
      if (active?.clearOnSuccess) this.activeSnooze.delete(sessionId);
      const task = this.scheduled.get(sessionId);
      if (!task) return;
      this.scheduled.delete(sessionId);
      if (this.nowMs() >= task.runAtMs) return;
      const work = this.caller
        .call(task.endpoint, "delete_scheduled_task", { scheduledTaskId: task.taskId })
        .then(() => this.opts.log?.("acp-relay: a prompt ended well before the reset, resume task deleted"))
        .catch((err) => this.opts.log?.(`acp-relay: resume task not deleted: ${ownMessage(err)}`));
      this.track(undefined, work);
    } catch {
      // never changes the answer
    }
  }

  /** `registerResume` false keeps the resume task out of the map `onSuccess` deletes from (an in-turn limit). */
  private async run(sessionId: string, endpoint: McpEndpoint, reset: Date, registerResume: boolean): Promise<void> {
    const resetIso = reset.toISOString();
    try {
      await this.caller.call(endpoint, "t3_thread_organize", { action: "snooze", snoozedUntil: resetIso });
      this.lastOutcome.set(sessionId, { status: "snoozed" });
    } catch (err) {
      if (this.activeSnooze.get(sessionId)?.resetMs === reset.getTime()) this.activeSnooze.delete(sessionId);
      this.lastOutcome.set(sessionId, { status: "failed", reason: shortSnoozeReason(err) });
      this.opts.log?.(`acp-relay: snooze failed (t3_thread_organize): ${ownMessage(err)}`);
      return;
    }
    try {
      const runAtMs = reset.getTime() + RESUME_DELAY_MS;
      const data = await this.caller.call(endpoint, "schedule_task", {
        prompt: RESUME_PROMPT,
        schedule: { type: "once", runAt: new Date(runAtMs).toISOString() },
        bindToCurrentThread: true,
        title: "Resume after usage limit",
      });
      const taskId = findString(data, "scheduledTaskId");
      // A provider-native subagent (made by the agent itself) is never resumed here: it would wake the parent. A child that a
      // person or a coordinator started (`delegate_task`, `delegatedFrom`) is a thread of its own: its resume goes to the child.
      const threadId = findString(data, "boundThreadId") ?? findString(data, "threadId");
      if (taskId !== undefined && threadId !== undefined && (await this.isNativeSubagent(endpoint, threadId).catch(() => false))) {
        await this.caller.call(endpoint, "delete_scheduled_task", { scheduledTaskId: taskId });
        this.opts.log?.(`acp-relay: thread snoozed until ${resetIso}; no resume for a provider-native subagent thread`);
        return;
      }
      if (taskId !== undefined && registerResume) this.scheduled.set(sessionId, { taskId, runAtMs, endpoint });
      this.opts.log?.(`acp-relay: thread snoozed until ${resetIso}, resume scheduled`);
    } catch (err) {
      this.opts.log?.(`acp-relay: thread snoozed until ${resetIso}, resume schedule failed (schedule_task): ${ownMessage(err)}`);
    }
  }

  /** A subagent that the provider made itself: `relationshipToParent` subagent, made by the provider, and not delegated. */
  private async isNativeSubagent(endpoint: McpEndpoint, threadId: string): Promise<boolean> {
    const data = await this.caller.call(endpoint, "t3_thread_read", { threadId, limit: 1, runLimit: 1, maxCharsPerItem: 1 });
    if (findString(data, "relationshipToParent") !== "subagent") return false;
    if (findValue(data, "delegatedFrom") !== undefined) return false;
    return findString(data, "creationSource") === "provider";
  }
}

/** Only our own messages are logged: a network error text can name the endpoint or credentials. */
function ownMessage(err: unknown): string {
  if (!(err instanceof Error)) return "request failed";
  if (err.name === "TimeoutError" || err.name === "AbortError") return "request timed out";
  return /^(MCP|tool )/.test(err.message) ? redactText(redactLinks(err.message), OWN_MESSAGE_MAX) : "request failed";
}

function parseJsonErrorMessage(detail: string): string | undefined {
  if (!detail.startsWith("{")) return undefined;
  try {
    const parsed = obj(JSON.parse(detail));
    if (!parsed) return undefined;
    return str(parsed.message) ?? str(parsed.error) ?? str(obj(parsed.error)?.message);
  } catch {
    return undefined;
  }
}

/** A short, redacted failure reason for a user-facing notice when `t3_thread_organize` fails. */
function shortSnoozeReason(err: unknown): string {
  const own = ownMessage(err);
  const prefix = /^tool \S+ reported an error:\s*/.exec(own);
  const raw = prefix ? own.slice(prefix[0].length).trim() : own;
  const extracted = parseJsonErrorMessage(raw) ?? raw;
  const trimmed = redactText(redactLinks(extracted), SHORT_REASON_MAX).replace(/\.+$/, "");
  return trimmed !== "" ? trimmed : "request failed";
}
