/**
 * The rules of the AIS relay between an ACP client (T3 Code) and an ACP agent. It changes one thing only: how the end of
 * a `session/prompt` reaches the client when the turn failed.
 *
 * Measured 18 Nov 2026 against a stub provider (board 4.215):
 * - kimi-code answers a failed turn (provider 400, 429 or 5xx after its retries) with `stopReason: "end_turn"` and no
 *   text, so the client shows an empty, completed turn. The reason is only in the agent's own session log.
 * - grok-build and glm-acp-agent answer with a JSON-RPC error whose message is `Internal error`; the reason is in `data`.
 *   T3 Code shows the message, so the reason is lost.
 *
 * A JSON-RPC error on `session/prompt` is what the client shows as a failed turn, so:
 * - an answer `end_turn` for a turn the agent's own records say failed becomes a JSON-RPC error with the reason;
 * - an error whose message is generic gets the detail from its `data`;
 * - an `end_turn` after a turn with no output at all, when nothing is known about how the turn ended, is kept, preceded
 *   by a notice the user can see. A turn the agent's records say ended well is never given a notice. When the agent sent
 *   output while no prompt of the session was open (a turn it started itself), the notice says the agent is busy.
 *
 * Permission requests while no prompt of the session is open (measured 18 Nov 2026, kimi-code 2.5.2): an agent can
 * start a turn by itself (a finished background task wakes it). T3 Code has no run for that turn and answers its
 * `session/request_permission` by selecting the agent's reject option, so the agent tells the model "the user rejected
 * the approval request" although nobody was asked. Such a request never goes to the client. The relay answers it:
 * - with the client's own answer inside runs, when the client answered this session's last permission request with an
 *   allow option within `AUTO_ANSWER_MS` (no person answers that fast: the thread's mode approves by itself);
 * - otherwise `cancelled`, which agents report as a cancelled request, never as a user's rejection.
 *
 * A long usage-limit retry inside an open kimi turn was measured on 24 Nov 2026 and re-checked on kimi-code 2.9.0 on
 * 7 Dec 2026. kimi-code sleeps until the reset, and in 2.9.0 `turn.step.retrying` is non-durable (`durable = false`), so
 * it is never written to `wire.jsonl`. Instead kimi-code sends `session/update` with `sessionUpdate: "notice"` (`title`
 * and `description`, capped at 240 chars) when the client negotiates notices, or `agent_message_chunk` otherwise. While
 * a prompt is open the relay checks incoming `session/update` retry notices on the ACP stream and keeps local `wire.jsonl`
 * polling as a fallback for older builds. When a 429 retry reset is over two minutes away, it snoozes the thread, sends
 * the client a notice and cancels the turn.
 *
 * A question or permission card that T3 Code drops without an answer (agy, measured 2 Dec 2026): a delegated child ended while an
 * `elicitation/create` card was open. T3 closed the card in its UI and sent neither a response nor `session/cancel`. agy kept
 * waiting and rejected every later `session/prompt` with -32603 ("the running prompt is waiting for a permission or question
 * answer"), so the thread was stuck. With `cancelOrphanedAsks` the relay remembers each ask it passed to the client until the
 * client answers it, cancels the session or the prompt ends. When a new `session/prompt` arrives for a session that still has
 * unanswered asks, the relay answers each with a cancel before the prompt reaches the agent (without sending `session/cancel`,
 * which triggers agy's user force cancellation and exits 0 when background tasks or elicitations are open). A late client answer
 * to an ask the relay cancelled is dropped.
 *
 * Transient mid-stream `INVALID_ARGUMENT (code 400): Request contains an invalid argument.` (agy): Google occasionally terminates
 * a turn mid-stream with this generic 400 after the model has already produced output or tool calls. With
 * `recoverMidstreamInvalidArgument`, the relay re-prompts `"continue"` on the same session before answering the client's
 * `session/prompt`, up to `MAX_MIDSTREAM_INVALID_ARGUMENT_RETRIES` times per turn. Pre-model 400s and specific 400 errors fail
 * honestly without retry.
 *
 * Fail-fast `pending:` session IDs and bounded `session/load` / `session/resume` timeouts (mo-wxpkpd):
 * - A `session/load` or `session/resume` whose `params.sessionId` starts with `pending:` is a client placeholder that no
 *   ACP agent can resume. The relay rejects it immediately (0 ms) with a JSON-RPC error (`-32000`, `data.reason:
 *   "pending_session_id"`) and never forwards it to the agent, so the client falls back to `session/new` right away.
 * - Real `session/load` and `session/resume` requests are bounded by `sessionResumeTimeoutMs` (default 45 s). If the
 *   agent does not answer in time, the relay synthesizes a JSON-RPC error (`-32000`, `data.reason:
 *   "session_resume_timeout"`), drops any late response for that request id so the client is never answered twice, and
 *   leaves the child running so a subsequent `session/new` can succeed without a respawn.
 *
 * Transient `turn.agent_busy` retry on `session/prompt` (mo-1dbrbp):
 * - When a new `session/prompt` arrives immediately after the prior turn completed, an ACP child may reject it at entry
 *   with JSON-RPC error `data.code: "turn.agent_busy"` or message `"another turn is already in progress"` while its
 *   previous driver settles. For all ACP children whenever `toAgent` is wired, the relay suppresses that transient error
 *   and retries with bounded backoff (`DEFAULT_TURN_BUSY_RETRY_DELAYS_MS`) using a fresh internal request id mapped back
 *   to the client prompt key, preserving the original prompt params. Cancel, steer, child exit, or restart clears the
 *   pending timer cleanly; retry exhaustion surfaces the final error honestly.
 *
 * Explicit steer-consumption receipts (`_ais/steer_receipt`, ASTRA-14/15, mo-hz16wl):
 * - When a `session/prompt` steers an active session (arrives while another prompt is open on the same session, or carries
 *   explicit `_meta["ais/steer_correlation_id"]` / `_meta["ais/steer"]` metadata), the relay tracks it with a stable
 *   correlation ID and emits a JSON-RPC 2.0 extension notification (`method: "_ais/steer_receipt"`, no `id`) strictly
 *   before the turn-ending prompt response reaches T3.
 * - For `agy`, `agyAdapter.steerConsumed` verifies against the pod-local SQLite `steps` table (`step_type = 14` matching
 *   the exact normalized full steer text after the prompt baseline followed by `step_type = 15` with `status = 3`),
 *   claiming each `step_type = 14` index at most once so identical repeated steer text is never conflated. Non-text
 *   (e.g. image-only) steers or missing/unreadable DBs fail closed (`unconsumed_on_turn_end`).
 * - For other ACP children without a local session-log verifier, `consumed` requires `stopReason: "end_turn"` with real
 *   post-steer output; otherwise `unconsumed_on_turn_end` or `rejected` is emitted.
 *
 * Every other line passes unchanged, byte for byte. A line this code cannot read passes unchanged too.
 */
import { createHash } from "node:crypto";
import { redactText } from "../gateway/upstream-error.ts";
import { fromButtonAnswer, toButtonForm, type FormMap } from "./question-form.ts";
import { endpointFromServers, IN_TURN_LIMIT_MIN_MS, isLimitFailure, MAX_RESET_MS, resetFromRetryDelay, resetFromText, USAGE_LIMIT_RPC_CODE, type LimitSnoozer, type McpEndpoint } from "./limit-snooze.ts";

/** Explicit steer-consumption receipt notification method emitted on the ACP stdio stream (`ASTRA-14/15`, `mo-hz16wl`). */
export const STEER_RECEIPT_METHOD = "_ais/steer_receipt";
/** Schema version for `_ais/steer_receipt` notification payloads. */
export const STEER_RECEIPT_SCHEMA_VERSION = 1;
/** Final consumption states emitted on `_ais/steer_receipt`. */
export type SteerReceiptState = "consumed" | "unconsumed_on_turn_end" | "rejected";
/** How the relay determined a steer receipt state. */
export type SteerReceiptEvidenceSource = "session_log" | "acp_stream" | "rpc_response" | "relay_lifecycle";

/**
 * O(1) cryptographic fingerprint of a normalized full prompt text (all text blocks joined, no truncation).
 * Used to match `session/prompt` user text against local session logs (e.g. `agy` SQLite `step_type = 14`) without
 * storing unbounded prompt text in memory or truncating long steers.
 */
export interface SteerTextDigest {
  sha256: string;
  length: number;
}

/** Normalizes user prompt text for deterministic full-text equality matching (never substring). */
export function normalizeSteerText(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim().replace(/\s+/g, " ");
}

/** Computes the SHA-256 digest and normalized length for a canonicalized prompt text, or undefined if empty. */
export function digestSteerText(text: string): SteerTextDigest | undefined {
  const normalized = normalizeSteerText(text);
  if (normalized === "") return undefined;
  return {
    sha256: createHash("sha256").update(normalized).digest("hex"),
    length: normalized.length,
  };
}

/** Result returned by an adapter's `steerConsumed` probe against the child agent's local session log. */
export interface SteerConsumptionCheck {
  state: "consumed" | "unconsumed" | "unknown";
  evidence?: {
    dbAvailable?: boolean;
    userStepFound?: boolean;
    noVerifiableText?: boolean;
    userStepIdx?: number;
    plannerStepIdx?: number;
  };
}

/** Structured payload carried by `_ais/steer_receipt` notifications (`params`). */
export interface SteerReceiptParams {
  version: typeof STEER_RECEIPT_SCHEMA_VERSION;
  source: typeof ERROR_SOURCE;
  sessionId: string;
  /** Stable per-steer correlation ID: client-provided (`_meta["ais/steer_correlation_id"]` / `_meta["ais/steerId"]` / `_meta["ais/steer"].correlationId` / `messageId`) or deterministic relay fallback. */
  correlationId: string;
  /** JSON-RPC `id` of the steered `session/prompt` request. */
  promptRequestId: string | number;
  /** JSON-RPC `id` of the active `session/prompt` that was open when this steer arrived, if one was open. */
  supersededPromptRequestId?: string | number;
  state: SteerReceiptState;
  evidenceSource: SteerReceiptEvidenceSource;
  /** Machine-readable diagnostic reason (e.g. `session_log_verified`, `session_log_unmatched`, `planner_step_incomplete`, `session_log_unavailable`, `acp_output_and_end_turn`, `no_output_on_turn_end`, `cancelled`, `rpc_error`, `prompt_refusal`, `agent_ended`, `agent_restarted`). */
  reason: string;
  /** Child agent's stopReason when the prompt ended with a JSON-RPC result. */
  stopReason?: string;
  /** JSON-RPC error code or error data code when the prompt ended with a JSON-RPC error. */
  errorCode?: number | string;
  /** Session-log step indices when verified against the child's local SQLite steps table (`agy`). */
  userStepIdx?: number;
  plannerStepIdx?: number;
  /** Whether the child's local session log was readable with the required schema (`agy`). */
  dbAvailable?: boolean;
  /** Whether an unclaimed user input step matching the steer text was found in the session log (`agy`). */
  userStepFound?: boolean;
  emittedAtMs: number;
}

/** Why a turn failed, from the agent's own records. */
export interface TurnFailure {
  message: string;
  /** The agent's error code (`provider.api_error`). */
  code?: string;
  /** The provider's HTTP status. */
  status?: number;
  retryable?: boolean;
  /** The reset the provider named (ISO), when the agent's records hold one apart from the message text. */
  resetAt?: string;
}

/** How a turn ended by the agent's own records: its failure, "ok" (ended without one), or undefined when nothing is known. */
export type TurnOutcome = TurnFailure | "ok" | undefined;

/** What the relay knows about one agent beyond the protocol. */
export interface RelayAdapter {
  /** T3's Antigravity driver classifies a refusal as quota and hides JSON-RPC prompt errors. */
  nativeQuotaRefusal?: boolean;
  /**
   * Called for a prompt before it is passed to the agent. What it returns (a place in the agent's records) is given back
   * to `turnOutcome`, so the end of this turn is told apart from the end of an earlier one. Must be quick: it runs in
   * the path of the prompt.
   */
  promptStarting?(sessionId: string): unknown;
  /** The outcome of the turn in `sessionId` whose prompt gave `mark`. */
  turnOutcome?(sessionId: string, mark: unknown, expectFailure?: boolean): Promise<TurnOutcome>;
  /** A long usage-limit retry inside the open turn whose prompt gave `mark`, or undefined. Implemented for kimi only. */
  inTurnLimit?(sessionId: string, mark: unknown): Promise<TurnFailure | undefined>;
  /**
   * Reads any new live command/tool output written to the agent's local logs since the previous poll for the open prompt
   * whose `promptStarting` returned `mark`. Returns undefined when no new output is available. Must never throw.
   */
  pollToolOutput?(sessionId: string, mark: unknown): Promise<string | undefined>;
  /**
   * Default wait budget (ms) for `steerConsumed` polling when finalizing steers at turn end.
   */
  steerWaitMs?: number;
  /**
   * Creates a shared remaining-wait budget callback (`() => remainingMs`) using the adapter's own clock so multiple
   * unmatched steers at turn end share one bounded wait window instead of sleeping serially per steer.
   */
  createSteerWaitBudget?(): () => number;
  /**
   * Synchronous zero-wait variant of `steerConsumed` used when a prompt settles synchronously (e.g. cancel during
   * backoff, stale busy retry drop, or loopback error abort) so deferred steers still get verified and flushed cleanly.
   */
  steerConsumedSync?(
    sessionId: string,
    mark: unknown,
    textDigest: SteerTextDigest | undefined,
    opts?: { reserveOnly?: boolean },
  ): SteerConsumptionCheck;
  /**
   * Verifies against the agent's local session log whether a steered `session/prompt` (whose `promptStarting` returned
   * `mark`) was actually persisted and answered by the child agent. Each matched user step is claimed at most once so
   * identical repeated steer text cannot share a single proof. Must never throw.
   */
  steerConsumed?(
    sessionId: string,
    mark: unknown,
    textDigest: SteerTextDigest | undefined,
    opts?: { waitMs?: number; deadlineMs?: number; reserveOnly?: boolean },
  ): Promise<SteerConsumptionCheck>;
}

export interface RelayOptions {
  adapter?: RelayAdapter;
  /** One line per changed answer, for the agent's stderr log. Never carries prompt or reply text. */
  log?: (line: string) => void;
  /** Sends a line to the agent (the relay's own answer to a request the client does not get). */
  toAgent?: (line: string) => void;
  /** Sends a synthesized line to the client (e.g. fail-fast or timeout error for `session/load` / `session/resume`). */
  toClient?: (line: string) => void;
  /**
   * Maximum time (ms) to wait for a real (non-`pending:`) `session/load` or `session/resume` response before
   * returning a synthesized JSON-RPC error to the client. Default `DEFAULT_SESSION_RESUME_TIMEOUT_MS` (45_000).
   * Set to `0` to disable the timeout.
   */
  sessionResumeTimeoutMs?: number;
  /** The clock, for the time the client took to answer a permission request. */
  now?: () => number;
  /** Snoozes and resumes a thread whose turn failed on a usage limit (limit-snooze.ts). */
  limit?: LimitSnoozer;
  /**
   * Whether a permission request while no prompt is open is answered here (the Kimi rule above). Default true. Off for
   * agents where it was not measured, so their own wake turns and approval mode reach the client unchanged.
   */
  answerIdlePermissions?: boolean;
  /**
   * Whether an `elicitation/create` question form is rewritten into the shape T3 Code shows as option buttons, and the
   * answer mapped back (question-form.ts). On for ZCode and Kimi Code only.
   */
  questionForms?: boolean;
  /**
   * The `ais-browser` MCP server (HTTP, with the agent identity's own token) that is added to `mcpServers` of every
   * `session/new`, `session/load` and `session/resume` request, unless the request already names a server `ais-browser`.
   * Undefined result: no change. For Kimi Code, ZCode and glm-acp-agent (src/browser/clients.ts).
   */
  browserEntry?: (session: { cwd?: string }) => Record<string, unknown> | undefined;
  /**
   * The agent shows a usage limit as a chat message and ends the turn with `end_turn` (agy, measured 1 Dec 2026, 1.5.20:
   * `agent_message_chunk` "⚠ You've hit your usage limit (...). Resets at <ISO>Z." then `{"stopReason":"end_turn"}`).
   * The native adapter reports a refusal. Other adapters keep the JSON-RPC error and relay recovery path.
   */
  limitInMessage?: boolean;
  /**
   * An `elicitation/create` or `session/request_permission` request that the client never answers is cancelled towards the
   * agent when the next `session/prompt` of its session arrives (see the header). Needs `toAgent`. On for agy, zcode, and opencode.
   */
  cancelOrphanedAsks?: boolean;
  /**
   * Recover in-place from Google's transient mid-stream `INVALID_ARGUMENT (code 400): Request contains an invalid argument.`
   * after the turn has already emitted model output or tool calls by re-prompting `"continue"` on the same session. Needs
   * `toAgent`. On for agy only.
   */
  recoverMidstreamInvalidArgument?: boolean;
  /** Maximum in-place `"continue"` retries per turn for mid-stream generic 400 recovery. Default `MAX_MIDSTREAM_INVALID_ARGUMENT_RETRIES`. */
  maxMidstreamInvalidArgumentRetries?: number;
  /**
   * Backoff delays (ms) for retrying transient `turn.agent_busy` (`"another turn is already in progress"`) JSON-RPC
   * errors on `session/prompt` across all ACP children whenever `toAgent` is wired. Default
   * `DEFAULT_TURN_BUSY_RETRY_DELAYS_MS`. Pass `[]` to disable retries.
   */
  turnBusyRetryDelaysMs?: readonly number[];
  /**
   * Backoff delays (ms) for retrying transient loopback `ECONNREFUSED` failures (`127.0.0.1:<port>`, `localhost:<port>`,
   * `[::1]:<port>`) on `session/prompt` across all ACP children whenever `toAgent` is wired and no real assistant output
   * was already streamed to the client. Default `DEFAULT_LOOPBACK_RETRY_DELAYS_MS`. Pass `[]` to disable retries.
   */
  loopbackRetryDelaysMs?: readonly number[];
  /**
   * Whether the relay emits explicit `_ais/steer_receipt` JSON-RPC notifications when a steered `session/prompt`
   * settles (`consumed`, `unconsumed_on_turn_end`, or `rejected`). Default true for all ACP relays; set false only when
   * testing legacy non-receipt streams.
   */
  emitSteerReceipts?: boolean;
}

/** Default silence interval (ms) during an open `session/prompt` before emitting an ACP keepalive update. */
export const KEEPALIVE_INTERVAL_MS = 30_000;
/** Maximum length (chars) of a redacted live command output chunk emitted in a `tool_call_update` heartbeat. */
export const PROGRESS_TEXT_MAX = 4000;
/** Terminal `tool_call_update` statuses: once seen, a tool call is no longer considered active. */
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled", "canceled", "error"]);

/** An active (non-terminal) tool call observed on the ACP stream for a session. */
export interface ActiveToolCall {
  sessionId: string;
  toolCallId: string;
  title?: string;
  kind?: string;
  status: string;
  startedAt: number;
}

/** A candidate keepalive line with the prompt/tool identifiers needed to re-validate right before writing. */
export interface KeepaliveEntry {
  sessionId: string;
  promptKey: string;
  toolCallId?: string;
  toolStatus?: string;
  line: string;
}

interface TrackedToolCall extends ActiveToolCall {
  accumulatedOutput?: string;
}

/** Formats an elapsed duration in milliseconds as a concise human-readable string (e.g. `45s`, `1m 30s`, `1h 2m`). */
export function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) return sec > 0 ? `${totalMin}m ${sec}s` : `${totalMin}m`;
  const hr = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return min > 0 ? `${hr}h ${min}m` : `${hr}h`;
}

/** JSON-RPC "internal error": the code agents use for a failed provider call. */
export const TURN_FAILED_CODE = -32603;
/** JSON-RPC server error code for rejected `pending:` or timed-out `session/load` / `session/resume` requests. */
export const SESSION_RESUME_ERROR_CODE = -32000;
/** Prefix used by clients for placeholder session IDs that do not exist on the agent yet. */
export const PENDING_SESSION_PREFIX = "pending:";
/** Default timeout (ms) for real `session/load` and `session/resume` requests. */
export const DEFAULT_SESSION_RESUME_TIMEOUT_MS = 45_000;
export const ERROR_SOURCE = "ais-acp-relay";

/** Whether `sessionId` is a client placeholder (`pending:...`) that cannot be loaded or resumed. */
export function isPendingSessionId(sessionId: string): boolean {
  return sessionId.startsWith(PENDING_SESSION_PREFIX);
}
export const EMPTY_TURN_NOTICE = "[No reply: the agent ended this turn without any output and gave no reason.]";
export const BUSY_TURN_NOTICE =
  "[No reply: the agent is busy with a turn it started by itself (for example when background work ended). That turn's output does not reach this thread. Wait until it is done, then send the message again.]";

/** The notice a thread gets when a long usage-limit retry inside an open turn is stopped. */
export function inTurnLimitNotice(resetIso: string, snoozeError?: string): string {
  if (snoozeError !== undefined) {
    return `[Usage limit reached. The turn was stopped, but auto-snooze failed (${snoozeError}). Resets at ${resetIso}.]`;
  }
  return `[Usage limit reached. The turn was stopped and this thread is snoozed until the reset. Resets at ${resetIso}.]`;
}
/** A permission answer quicker than this came from the client's mode, not from a person. */
export const AUTO_ANSWER_MS = 250;
/** Maximum in-place `"continue"` retries per turn after a mid-stream generic INVALID_ARGUMENT (code 400). */
export const MAX_MIDSTREAM_INVALID_ARGUMENT_RETRIES = 3;
/** Default backoff delays (ms) for retrying transient `turn.agent_busy` errors on `session/prompt` (5 retries, ~5.25 s total). */
export const DEFAULT_TURN_BUSY_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 1500, 2000];
/** Default backoff delays (ms) for retrying transient loopback `ECONNREFUSED` failures on `session/prompt` (2 retries, 2 s total). */
export const DEFAULT_LOOPBACK_RETRY_DELAYS_MS: readonly number[] = [500, 1500];
const TURN_AGENT_BUSY_CODE = "turn.agent_busy";
const TURN_AGENT_BUSY_MSG = "another turn is already in progress";
const TURN_FAILED_PREFIX = "[Turn failed:";
const TURN_FAILED_SUFFIX_LEAD = "this reply was not completed";
const TURN_FAILED_SUFFIX_MID = "resolve the cause above,";
const TURN_FAILED_SUFFIX_TAIL = "then resend";
const WS_CHAR_RE = /\s/;
/** Longest `[Turn failed: ...]` notice held back (large enough for JSON provider error bodies). */
export const TURN_FAILED_HOLD_MAX = 8192;

function isWsChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) return true;
  return code >= 0x0b && (code <= 0x0c || code >= 0x80) && WS_CHAR_RE.test(ch);
}

/**
 * Linear-time matcher for the trailing `[Turn failed: ...]` boilerplate suffix:
 * `\s*\.?\s*This reply was not completed\s*[—–-]\s*resolve the cause above,\s*then resend\.?`
 * (optionally followed by `]` when `requireCloseBracket` is true, or trailing whitespace + end of string otherwise).
 * Returns the `[start, end)` range to strip (or where `end - 1` is the closing `]`), or undefined if absent.
 */
function findTurnFailedSuffix(s: string, requireCloseBracket: boolean): { start: number; end: number } | undefined {
  if (s.length === 0) return undefined;
  const lower = s.toLowerCase();
  let searchFrom = lower.length;
  while (searchFrom >= 0) {
    const idx = lower.lastIndexOf(TURN_FAILED_SUFFIX_LEAD, searchFrom);
    if (idx === -1) return undefined;
    let pos = idx + TURN_FAILED_SUFFIX_LEAD.length;
    while (pos < s.length && isWsChar(s[pos]!)) pos++;
    const dash = pos < s.length ? s[pos] : undefined;
    if (dash === "—" || dash === "–" || dash === "-") {
      pos++;
      while (pos < s.length && isWsChar(s[pos]!)) pos++;
      if (lower.startsWith(TURN_FAILED_SUFFIX_MID, pos)) {
        pos += TURN_FAILED_SUFFIX_MID.length;
        while (pos < s.length && isWsChar(s[pos]!)) pos++;
        if (lower.startsWith(TURN_FAILED_SUFFIX_TAIL, pos)) {
          pos += TURN_FAILED_SUFFIX_TAIL.length;
          if (pos < s.length && s[pos] === ".") pos++;
          let matched = false;
          if (requireCloseBracket) {
            if (pos < s.length && s[pos] === "]") {
              pos++;
              matched = true;
            }
          } else {
            while (pos < s.length && isWsChar(s[pos]!)) pos++;
            matched = pos === s.length;
          }
          if (matched) {
            let start = idx;
            while (start > 0 && isWsChar(s[start - 1]!)) start--;
            if (start > 0 && s[start - 1] === ".") {
              start--;
              while (start > 0 && isWsChar(s[start - 1]!)) start--;
            }
            return { start, end: pos };
          }
        }
      }
    }
    searchFrom = idx - 1;
  }
  return undefined;
}
const LOOPBACK_HOST_PORT = String.raw`(?:(?<![\w.])127\.0\.0\.1|(?<![\w.-])localhost|(?<![:\w])\[::1\]|(?<![:\w\[])::1):\d+(?!\d)`;
const LOOPBACK_ECONNREFUSED_RE = new RegExp(String.raw`\bECONNREFUSED\b[\s\S]*?${LOOPBACK_HOST_PORT}`, "i");
const LOOPBACK_ECONNREFUSED_REV_RE = new RegExp(String.raw`${LOOPBACK_HOST_PORT}[\s\S]*?\bECONNREFUSED\b`, "i");
const KNOWN_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "EADDRINUSE",
  "ECONNABORTED",
  "ABORT_ERR",
  "ERR_SOCKET_CLOSED",
  "ERR_CONNECTION_REFUSED",
  "ERR_CONNECTION_RESET",
  "ERR_STREAM_DESTROYED",
  "UNAVAILABLE",
  "DEADLINE_EXCEEDED",
  "RESOURCE_EXHAUSTED",
  "RATE_LIMIT_EXCEEDED",
  "INVALID_ARGUMENT",
  "PERMISSION_DENIED",
  "UNAUTHENTICATED",
  "INTERNAL",
]);

/**
 * Finds the index of the closing `]` that closes a `[Turn failed: ...]` notice.
 * Matches the known trailing suffix first when present, then tracks balanced brackets (skipping quoted literal
 * `'['`/`']'`/`"["`/`"]"` tokens), and falls back to the final `]` when an unbalanced inner `[` leaves the entire
 * message wrapped in `[Turn failed: ...]`. Returns -1 if unclosed.
 */
function findTurnFailedCloseBracket(s: string): number {
  if (s.length > TURN_FAILED_HOLD_MAX) return -1;
  const suffix = findTurnFailedSuffix(s, true);
  if (suffix) return suffix.end - 1;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch !== "[" && ch !== "]") continue;
    // Skip single- or double-quoted literal bracket tokens such as `Unexpected token ']' in JSON`.
    if (i > 0 && i + 1 < s.length) {
      const prev = s[i - 1];
      const next = s[i + 1];
      if ((prev === "'" && next === "'") || (prev === '"' && next === '"')) continue;
    }
    if (ch === "[") depth++;
    else {
      depth--;
      if (depth === 0) return i;
    }
  }
  const trimmedEnd = s.trimEnd();
  if (trimmedEnd.endsWith("]") && trimmedEnd.length > TURN_FAILED_PREFIX.length) {
    return trimmedEnd.length - 1;
  }
  return -1;
}

/**
 * Extracts the real failure reason from a standalone `[Turn failed: <reason>...]` assistant message notice emitted by
 * `zcode-acp-server` or similar ACP children. Balanced inner brackets (`[::1]:40429`, `tools[3].name`) are preserved.
 * Returns undefined for normal prose or text containing extra content outside the bracketed notice.
 */
export function extractTurnFailedNotice(text: string): string | undefined {
  if (text.length > TURN_FAILED_HOLD_MAX) return undefined;
  const trimmed = text.trim();
  if (!trimmed.startsWith(TURN_FAILED_PREFIX)) return undefined;
  const closeIdx = findTurnFailedCloseBracket(trimmed);
  if (closeIdx !== trimmed.length - 1) return undefined;
  const rawInner = trimmed.slice(TURN_FAILED_PREFIX.length, closeIdx);
  const suffix = findTurnFailedSuffix(rawInner, false);
  const inner = (suffix ? rawInner.slice(0, suffix.start) : rawInner).trim();
  return inner === "" ? undefined : inner;
}

/**
 * Whether `text` (accumulated from one or more `agent_message_chunk` updates) may still be a standalone
 * `[Turn failed: <reason>]` notice. When `requireSignal` is true (mid-message), holds only text starting with
 * `[Turn failed:` so normal prose is never delayed. Uses balanced bracket tracking so `[::1]:<port>` and inner
 * brackets like `tools[3]` stay held while trailing prose outside the closing `]` releases immediately.
 */
export function mayBeTurnFailedMessage(text: string, requireSignal = false): boolean {
  if (text.length > TURN_FAILED_HOLD_MAX) return false;
  const trimmedStart = text.trimStart();
  if (trimmedStart === "") {
    return !requireSignal && text.length <= 64;
  }
  if (!trimmedStart.startsWith("[")) return false;
  if (requireSignal && !trimmedStart.startsWith(TURN_FAILED_PREFIX)) return false;
  if (trimmedStart.length < TURN_FAILED_PREFIX.length) {
    return TURN_FAILED_PREFIX.startsWith(trimmedStart);
  }
  if (!trimmedStart.startsWith(TURN_FAILED_PREFIX)) return false;
  const closeIdx = findTurnFailedCloseBracket(trimmedStart);
  if (closeIdx !== -1 && trimmedStart.slice(closeIdx + 1).trim() !== "") return false;
  return true;
}

/** Whether `text` describes a transient loopback `ECONNREFUSED` error (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`). */
export function isLoopbackEconnrefused(text: string): boolean {
  return LOOPBACK_ECONNREFUSED_RE.test(text) || LOOPBACK_ECONNREFUSED_REV_RE.test(text);
}

/** Extracts an allowlisted leading error code token (e.g. `ECONNREFUSED`) from a failure reason, or undefined. */
function extractErrorCode(reason: string): string | undefined {
  if (/\bECONNREFUSED\b/i.test(reason)) return "ECONNREFUSED";
  const m = /^([A-Z][A-Z0-9_]{2,})\b/.exec(reason.trim());
  const token = m?.[1];
  return token !== undefined && KNOWN_ERROR_CODES.has(token) ? token : undefined;
}
const GENERIC_INVALID_ARGUMENT_MSG = /\brequest contains an invalid argument\b(?!\s*:)/i;
const GENERIC_INVALID_ARGUMENT_CODE = /\binvalid_argument\b|\bcode\s*400\b/i;
const INVALID_ARG_TEXT = "Request contains an invalid argument.";
const INVALID_ARG_FULL_TEXT = "INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
const INVALID_ARG_WARNING_LINE = /^\s*⚠\uFE0F?\s*(?:INVALID_ARGUMENT\s*\(code\s*400\)\s*:\s*)?Request contains an invalid argument\.?\s*$/iu;
const INVALID_ARG_FULL_LINE = /^\s*(?:⚠\uFE0F?\s*)?INVALID_ARGUMENT\s*\(code\s*400\)\s*:\s*Request contains an invalid argument\.?\s*$/iu;
const NETWORK_ISSUE_TEXT = "There was a network issue connecting to the server, please try again.";
const NETWORK_ISSUE_WARNING_LINE = /^\s*⚠\uFE0F?\s*There was a network issue connecting to the server, please try again\.?\s*$/iu;
const NETWORK_ISSUE_MSG = /\bthere was a network issue connecting to the server, please try again\b(?!\s*:)/i;

function matchesWarningTarget(norm: string, target: string): boolean {
  const lower = norm.toLowerCase();
  const t = target.toLowerCase();
  if (t.startsWith(lower)) return true;
  const trimmedEnd = lower.trimEnd();
  const tNoDot = t.endsWith(".") ? t.slice(0, -1) : t;
  return trimmedEnd === t || trimmedEnd === tNoDot;
}

/** Whether `text` is a standalone generic invalid-argument warning line emitted by `agy`. */
export function isInvalidArgWarningLine(text: string): boolean {
  return INVALID_ARG_WARNING_LINE.test(text) || INVALID_ARG_FULL_LINE.test(text);
}

/** Whether `text` is a standalone transient network-issue warning line emitted by `agy`. */
export function isNetworkIssueWarningLine(text: string): boolean {
  return NETWORK_ISSUE_WARNING_LINE.test(text);
}

/** Whether `text` is a transient network-issue error emitted by `agy` (as a warning line or JSON-RPC error). */
export function isTransientNetworkIssueError(text: string): boolean {
  return isNetworkIssueWarningLine(text) || NETWORK_ISSUE_MSG.test(text);
}

function isMidstreamWarningLine(text: string): boolean {
  return isInvalidArgWarningLine(text) || isNetworkIssueWarningLine(text);
}

function isSuppressedWarningLine(text: string): boolean {
  return isMidstreamWarningLine(text) || extractTurnFailedNotice(text) !== undefined;
}

/**
 * Whether `text` is Google's generic transient `INVALID_ARGUMENT (code 400): Request contains an invalid argument.` error,
 * either in a JSON-RPC error or as `agy`'s standalone `⚠ Request contains an invalid argument.` warning line.
 * Specific 400 errors (payload too large, invalid tool schema, unsupported mime type, etc.) return false so they fail honestly.
 */
export function isGenericMidstreamInvalidArgument(text: string): boolean {
  if (isInvalidArgWarningLine(text)) return true;
  return GENERIC_INVALID_ARGUMENT_MSG.test(text) && GENERIC_INVALID_ARGUMENT_CODE.test(text);
}

/**
 * Whether `text` (from one or more `agent_message_chunk` updates) may still be `agy`'s mid-stream generic
 * `⚠ Request contains an invalid argument.` or `INVALID_ARGUMENT (code 400): Request contains an invalid argument.` warning.
 * When `requireSignal` is true (mid-message), only text starting with `⚠` or `INVALID_ARGUMENT` is held so normal prose is never delayed.
 */
export function mayBeInvalidArgMessage(text: string, requireSignal = false): boolean {
  if (text.length > HOLD_MAX) return false;
  const hasWarn = /^\s*⚠/u.test(text);
  const norm = text.replace(/^\s*(?:⚠\uFE0F?\s*)?/u, "");
  if (norm === "") {
    if (requireSignal && !hasWarn) return false;
    return text.length <= 64;
  }
  if (requireSignal && !hasWarn && !norm.startsWith("INVALID_ARGUMENT")) return false;
  if (hasWarn && matchesWarningTarget(norm, INVALID_ARG_TEXT)) return true;
  if (matchesWarningTarget(norm, INVALID_ARG_FULL_TEXT)) return true;
  return false;
}

/**
 * Whether `text` (from one or more `agent_message_chunk` updates) may still be `agy`'s standalone
 * `⚠ There was a network issue connecting to the server, please try again.` warning.
 */
export function mayBeNetworkIssueMessage(text: string, requireSignal = false): boolean {
  if (text.length > HOLD_MAX) return false;
  const hasWarn = /^\s*⚠/u.test(text);
  const norm = text.replace(/^\s*(?:⚠\uFE0F?\s*)?/u, "");
  if (norm === "") {
    if (requireSignal && !hasWarn) return false;
    return text.length <= 64;
  }
  if (!hasWarn) return false;
  return matchesWarningTarget(norm, NETWORK_ISSUE_TEXT);
}

function mayBeMidstreamWarningMessage(text: string, requireSignal = false): boolean {
  return mayBeInvalidArgMessage(text, requireSignal) || mayBeNetworkIssueMessage(text, requireSignal);
}
const MESSAGE_MAX = 500;
const MESSAGE_TAIL_MAX = 2000;
/** The last line of a turn's message text: an optional warning sign, the gateway's limit sentence and its reset. */
const LIMIT_LINE = /(?:^|\n)[ \t]*(?:⚠\uFE0F?[ \t]*)?(You['’]ve hit your [^\n]*\bResets at \d{4}-\d{2}-\d{2}T[\d:.]+Z\.)[ \t]*$/u;

/** The usage-limit sentence that ends `tail` (the message text of one turn), or undefined. */
export function limitTextAtEnd(tail: string | undefined): string | undefined {
  if (tail === undefined) return undefined;
  const m = LIMIT_LINE.exec(tail.trimEnd());
  const text = m?.[1];
  return text !== undefined && isLimitFailure({ text }) ? text : undefined;
}

const LIMIT_PREFIX = "You've hit your ";
const AGY_QUOTA_TEXT = "You have exhausted your quota on this model.";
const AGY_QUOTA_LINE = /^\s*⚠\uFE0F?\s*You have exhausted your quota on this model\.\s*$/u;
/** Longest text held back while it may still be the limit sentence (the real sentence is shorter). */
const HOLD_MAX = 1000;

/** Whether `rest` (the text after the prefix) can still become a limit kind: `usage`, `rate`, `weekly`, `<n>-hour`. */
function couldBeLimitKind(rest: string): boolean {
  if (["usage limit", "rate limit", "weekly limit"].some((k) => k.startsWith(rest))) return true;
  const n = /^(\d+(?:\.\d+)?)([\s\S]*)$/.exec(rest);
  return n !== null && ["-hour limit", " hour limit"].some((k) => k.startsWith(n[2] as string));
}

/**
 * Whether the text of one agent message, seen so far, may still be the gateway limit sentence (an optional warning sign, then
 * `You've hit your <kind> limit ... Resets at <ISO>Z.` on one line). True means the chunks are held back: either the text is a
 * prefix of the sentence, or it is the complete sentence (only white space may follow). Any other text is released at once.
 */
export function mayBeLimitMessage(text: string): boolean {
  if (text.length > HOLD_MAX) return false;
  const norm = text.replace(/^\s*(?:⚠\uFE0F?\s*)?/u, "").replace(/\u2019/g, "'");
  if (norm === "") return text.length <= 64;
  if (/^\s*⚠/u.test(text) && AGY_QUOTA_TEXT.startsWith(norm.trimEnd())) return true;
  if (LIMIT_PREFIX.startsWith(norm)) return true;
  if (!norm.startsWith(LIMIT_PREFIX)) return false;
  const rest = norm.slice(LIMIT_PREFIX.length);
  const kind = /^(?:\d+(?:\.\d+)?[- ]hour|weekly|usage|rate) limit/.exec(rest);
  if (!kind) return couldBeLimitKind(rest);
  const body = rest.slice(kind[0].length);
  if (/\bResets at \d{4}-\d{2}-\d{2}T[\d:.]+Z\.\s*$/.test(body)) return true;
  if (/\bResets at \d{4}-\d{2}-\d{2}T[\d:.]+Z\.\s*\S/.test(body)) return false;
  return !body.includes("\n");
}

/** Session updates that are output of the turn (text, thinking, tools, a plan). */
const OUTPUT_UPDATES = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);
/** Output updates where a usage-limit text can appear as normal prose unless it is an explicit retry notice. */
const RETRY_TEXT_ONLY_UPDATES = new Set(["agent_message_chunk", "agent_thought_chunk"]);
/** Updates that carry tool payloads, plans, user echoes or metadata, never an in-turn retry sleep notice. */
const NON_RETRY_UPDATES = new Set([
  "tool_call",
  "tool_call_update",
  "plan",
  "prompt_complete",
  "user_message_chunk",
  "session_info_update",
  "available_commands_update",
  "compaction_summary_chunk",
]);
const IN_TURN_RETRY_TEXT = /\bretrying\b/i;
const GENERIC_MESSAGE = /^(internal error|unknown error|error|request failed|provider turn failed)\.?$/i;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/** Collects text carried by a `session/update` payload for in-turn usage-limit retry detection. */
function updateText(update: Json | undefined): string {
  if (!update) return "";
  const parts: string[] = [];
  const push = (v: unknown): void => {
    const s = str(v);
    if (s !== undefined) parts.push(s);
  };
  const content = update.content;
  if (typeof content === "string") push(content);
  else if (Array.isArray(content)) {
    for (const item of content) push(obj(item)?.text);
  } else {
    const c = obj(content);
    if (c) {
      push(c.text);
      push(c.message);
    }
  }
  for (const key of ["title", "description", "message", "text", "detail", "details", "errorMessage", "reason"]) push(update[key]);
  for (const key of ["notice", "system_notice", "error", "data"]) {
    const v = update[key];
    if (typeof v === "string") push(v);
    else {
      const nested = obj(v);
      if (nested) {
        push(nested.title);
        push(nested.description);
        push(nested.text);
        push(nested.message);
        push(nested.detail);
        push(nested.details);
        push(nested.errorMessage);
      }
    }
  }
  return parts.join("\n");
}

interface Prompt {
  /** The JSON-RPC id of the request, as the client sent it. */
  id: string | number;
  sessionId: string;
  /** What the adapter returned before the prompt went to the agent. */
  mark: unknown;
  /** The session's output count when the prompt was sent. */
  outputAtStart: number;
  /** Timestamp (ms) when this prompt was tracked by the relay. */
  startedAt: number;
  /** Whether this turn has emitted real model output or tool calls (excluding held/standalone invalid-arg warning chunks). */
  hadRealOutput?: boolean;
  /** The client cancelled or steered the prompt, so an empty end is not a silent failure. */
  cancelled?: boolean;
  /** Number of in-place `"continue"` retries sent for mid-stream generic 400 errors in this turn. */
  midstream400Retries?: number;
  /** Original JSON-RPC `session/prompt` line as sent to the agent (for `turn.agent_busy` retries). */
  rawLine?: string;
  /** Number of `turn.agent_busy` retries scheduled so far for this prompt. */
  turnBusyRetries?: number;
  /** Active backoff timer while waiting to retry a `turn.agent_busy` error. */
  turnBusyTimer?: ReturnType<typeof setTimeout>;
  /** Source JSON-RPC line being retried on `turn.agent_busy` (original prompt or mid-stream `"continue"`). */
  turnBusyRetryLine?: string;
  /** Whether the pending `turn.agent_busy` retry is for a mid-stream `"continue"` prompt. */
  turnBusyIsContinue?: boolean;
  /** Captured reason from a suppressed standalone `[Turn failed: <reason>]` assistant notice in this turn. */
  turnFailedReason?: string;
  /** Number of transient loopback `ECONNREFUSED` retries scheduled so far for this prompt. */
  loopbackRetries?: number;
  /** Active backoff timer while waiting to retry a transient loopback `ECONNREFUSED` failure. */
  loopbackTimer?: ReturnType<typeof setTimeout>;
  /** Original error/reason saved when scheduling a loopback `ECONNREFUSED` retry, in case output arrives during backoff. */
  loopbackPendingError?: { msgError?: unknown; reason: string };
  /** SHA-256 digest and normalized length of the full user text from `params.prompt` (O(1) memory, never logged). */
  textDigest?: SteerTextDigest;
}

interface PendingSteer {
  promptKey: string;
  promptId: string | number;
  supersededPromptId?: string | number;
  sessionId: string;
  correlationId: string;
  mark: unknown;
  /** SHA-256 digest and normalized length of the full user text from `params.prompt` (O(1) memory, never logged or emitted). */
  textDigest?: SteerTextDigest;
  hadRealOutput: boolean;
  promptResponded: boolean;
  promptStopReason?: string;
  explicitlyCancelled: boolean;
}

const MAX_CORRELATION_ID_LEN = 256;

function safeCorrelationId(v: unknown): string | undefined {
  const s = str(v);
  if (s === undefined || s.length > MAX_CORRELATION_ID_LEN || /[\x00-\x1f\x7f]/.test(s)) return undefined;
  return s;
}

function extractSteerMeta(params: Json | undefined): { explicit: boolean; correlationId?: string } {
  const meta = obj(params?._meta);
  const steerMetaObj = obj(meta?.["ais/steer"]);
  const steerFlag = meta?.["ais/steer"] === true || steerMetaObj !== undefined;
  const explicitId =
    safeCorrelationId(meta?.["ais/steer_correlation_id"]) ??
    safeCorrelationId(meta?.["ais/steerId"]) ??
    safeCorrelationId(steerMetaObj?.correlationId) ??
    safeCorrelationId(steerMetaObj?.id) ??
    safeCorrelationId(steerMetaObj?.messageId);
  if (explicitId !== undefined) return { explicit: true, correlationId: explicitId };
  const fallbackId =
    safeCorrelationId(meta?.["ais/correlationId"]) ??
    safeCorrelationId(meta?.correlationId) ??
    safeCorrelationId(meta?.messageId) ??
    safeCorrelationId(params?.correlationId) ??
    safeCorrelationId(params?.messageId);
  return { explicit: steerFlag, ...(fallbackId !== undefined ? { correlationId: fallbackId } : {}) };
}

/**
 * Computes a streaming SHA-256 digest + normalized character length across ALL text blocks in `params.prompt` with no
 * length or block-count truncation, keeping per-prompt relay memory O(1) regardless of prompt size.
 */
function extractPromptTextDigest(promptField: unknown): SteerTextDigest | undefined {
  const hash = createHash("sha256");
  let length = 0;
  const push = (v: unknown): void => {
    if (typeof v !== "string") return;
    const normalized = normalizeSteerText(v);
    if (normalized === "") return;
    if (length > 0) {
      hash.update(" ");
      length += 1;
    }
    hash.update(normalized);
    length += normalized.length;
  };
  if (typeof promptField === "string") {
    push(promptField);
  } else if (Array.isArray(promptField)) {
    for (const item of promptField) {
      if (typeof item === "string") push(item);
      else {
        const b = obj(item);
        if (b && (b.type === undefined || b.type === "text")) push(b.text);
      }
    }
  }
  return length > 0 ? { sha256: hash.digest("hex"), length } : undefined;
}

/**
 * Whether a JSON-RPC `error` object on a `session/prompt` response is a transient `turn.agent_busy` rejection
 * (`data.code === "turn.agent_busy"` or `"another turn is already in progress"` in `message`/`data`).
 * Unrelated `-32600` invalid-request errors and permission-wait errors return false.
 */
export function isTurnAgentBusyError(error: unknown): boolean {
  const e = obj(error);
  if (!e) return false;
  const data = obj(e.data);
  if (typeof data?.code === "string" && data.code.trim().toLowerCase() === TURN_AGENT_BUSY_CODE) return true;
  const message = str(e.message);
  if (message !== undefined && message.toLowerCase().includes(TURN_AGENT_BUSY_MSG)) return true;
  const detail = errorDetail(e.data);
  if (detail !== undefined && detail.toLowerCase().includes(TURN_AGENT_BUSY_MSG)) return true;
  return false;
}

/** The detail an agent put in a JSON-RPC error's `data`: a string, or an object's message, details, detail or error text. */
function errorDetail(data: unknown): string | undefined {
  const s = str(data);
  if (s) return s;
  const d = obj(data);
  if (!d) return undefined;
  return str(d.message) ?? str(d.details) ?? str(d.detail) ?? str(d.error) ?? str(obj(d.error)?.message);
}

/**
 * A JSON-RPC error with the reason in its message: the detail from `data` replaces a generic message and is added to
 * any other message that does not already hold it. Undefined when there is nothing to add.
 */
export function describeError(error: unknown): Json | undefined {
  const e = obj(error);
  if (!e) return undefined;
  const detail = errorDetail(e.data);
  if (!detail) return undefined;
  const message = str(e.message) ?? "";
  if (message.includes(detail)) return undefined;
  const next = redactText(message === "" || GENERIC_MESSAGE.test(message) ? detail : `${message}: ${detail}`, MESSAGE_MAX);
  return next === "" || next === message ? undefined : { ...e, message: next };
}

/** The text the client shows for a failed turn. */
export function failureMessage(f: TurnFailure): string {
  const facts = [f.status !== undefined ? `HTTP ${f.status}` : undefined, f.code, f.retryable === true ? "the agent's retries ran out" : undefined].filter((x): x is string => x !== undefined);
  return redactText(`Turn failed: ${f.message}${facts.length > 0 ? ` (${facts.join(", ")})` : ""}`, MESSAGE_MAX);
}

const idKey = (id: unknown): string | undefined => (typeof id === "number" || typeof id === "string" ? `${typeof id}:${id}` : undefined);

/** An agent request (a question form or a permission request) that waits for the client's answer. */
interface PendingAsk {
  sessionId: string;
  kind: "elicitation" | "permission";
  /** The id as the agent sent it. */
  id: string | number;
}

/** Most late-answer ids kept. Older ones are forgotten. */
const STALE_ASKS_MAX = 200;
/** Most timed-out `session/load` / `session/resume` ids kept for late-response suppression. */
const STALE_SESSION_LOADS_MAX = 200;

/** Config option IDs (or categories) allowed to be cached and replayed on recovery. Never replay `mode` or permission options. */
const RECOVERABLE_MODEL_CONFIG_IDS = new Set(["model"]);
const RECOVERABLE_EFFORT_CONFIG_IDS = new Set(["effort", "reasoning_effort", "thought_level", "thinking_level"]);

/** Whether a config option id (or optional category) is a model option. */
export function isModelConfigOption(configId: string, category?: string): boolean {
  const normId = configId.trim().toLowerCase();
  const normCat = category?.trim().toLowerCase();
  if (normCat === "mode" || normId === "mode") return false;
  return normCat === "model" || RECOVERABLE_MODEL_CONFIG_IDS.has(normId);
}

/** Whether a config option id (or optional category) is a model or effort/thought-level option safe to replay on recovery. */
export function isRecoverableConfigOption(configId: string, category?: string): boolean {
  const normId = configId.trim().toLowerCase();
  const normCat = category?.trim().toLowerCase();
  // Explicitly reject mode/permission options even if mislabeled.
  if (normCat === "mode" || normId === "mode" || normId.includes("permission")) return false;
  if (isModelConfigOption(configId, category)) return true;
  return normCat === "thought_level" || normCat === "reasoning_effort" || normCat === "thinking_level" || normCat === "effort" || RECOVERABLE_EFFORT_CONFIG_IDS.has(normId);
}

export interface ParsedSessionConfigOption {
  id: string;
  currentValue: string;
  category?: string;
}

/** Extracts `configId -> { id, currentValue, category? }` entries from an ACP result's `configOptions` array. */
export function extractSessionConfigOptionEntries(result: unknown): Map<string, ParsedSessionConfigOption> {
  const out = new Map<string, ParsedSessionConfigOption>();
  const r = obj(result);
  const list = Array.isArray(r?.configOptions) ? r.configOptions : [];
  for (const entry of list) {
    const o = obj(entry);
    const id = str(o?.id);
    const currentValue = str(o?.currentValue);
    const category = str(o?.category);
    if (id !== undefined && currentValue !== undefined) {
      out.set(id, { id, currentValue, ...(category !== undefined ? { category } : {}) });
    }
  }
  return out;
}

/** Extracts `configId -> currentValue` from an ACP result's `configOptions` array. */
export function extractSessionConfigOptions(result: unknown): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, entry] of extractSessionConfigOptionEntries(result)) {
    out.set(id, entry.currentValue);
  }
  return out;
}

export type SessionModelRoute = { kind: "set_model" } | { kind: "set_config_option"; configId: string };

/** Extracts the direct model id (`models.currentModelId`, `currentModelId`, or `modelId`), ignoring `configOptions`. */
function extractDirectSessionModel(result: unknown): string | undefined {
  const r = obj(result);
  if (!r) return undefined;
  const models = obj(r.models);
  return str(models?.currentModelId) ?? str(r.currentModelId) ?? str(r.modelId);
}

/** Extracts the active model id from an ACP `session/new`, `session/load`, `session/resume`, or `session/set_model` result. */
export function extractSessionModel(result: unknown): string | undefined {
  const direct = extractDirectSessionModel(result);
  if (direct !== undefined) return direct;
  const r = obj(result);
  if (!r) return undefined;
  for (const entry of extractSessionConfigOptionEntries(r).values()) {
    if (isModelConfigOption(entry.id, entry.category)) return entry.currentValue;
  }
  return undefined;
}

/** Extracts the active model id and which RPC route manages it from an ACP result. */
export function extractSessionModelInfo(result: unknown): { modelId: string; route: SessionModelRoute } | undefined {
  const r = obj(result);
  if (!r) return undefined;
  for (const entry of extractSessionConfigOptionEntries(r).values()) {
    if (isModelConfigOption(entry.id, entry.category)) {
      return { modelId: entry.currentValue, route: { kind: "set_config_option", configId: entry.id } };
    }
  }
  const direct = extractDirectSessionModel(r);
  if (direct !== undefined) return { modelId: direct, route: { kind: "set_model" } };
  return undefined;
}

interface PendingSessionLoad {
  id: string | number;
  method: "session/load" | "session/resume";
  sessionId: string;
  timer: ReturnType<typeof setTimeout>;
}

interface SessionState {
  modelId?: string;
  modelRoute?: SessionModelRoute;
  /** Recoverable non-model config options only (effort/thought-level). Model lives in `modelId` + `modelRoute`. */
  configOptions: Map<string, string>;
}

export interface RememberedSessionState {
  modelId?: string;
  modelRoute?: SessionModelRoute;
  configOptions: ReadonlyMap<string, string>;
}

type PendingSessionMutation =
  | { kind: "set_model"; sessionId: string; modelId: string }
  | { kind: "set_config_option"; sessionId: string; configId: string; value: string };

interface PermissionAsked {
  sessionId: string;
  /** Option id -> kind (`allow_once`, `allow_always`, `reject_once`, ...). */
  kinds: Map<string, string>;
  at: number;
}

/** The options of a `session/request_permission` request, id -> kind. */
function optionKinds(params: Json | undefined): Map<string, string> {
  const kinds = new Map<string, string>();
  const options = Array.isArray(params?.options) ? params.options : [];
  for (const o of options) {
    const id = str(obj(o)?.optionId);
    if (id !== undefined) kinds.set(id, str(obj(o)?.kind) ?? "");
  }
  return kinds;
}

export class AcpRelay {
  private readonly prompts = new Map<string, Prompt>();
  /** Output updates seen per session. A prompt had output when the count grew after it was sent. */
  private readonly output = new Map<string, number>();
  /** Permission requests the client got and has not answered, by request id. */
  private readonly asked = new Map<string, PermissionAsked>();
  /** Per session: the option kind the client chose at once for its last permission request, or null when it did not. */
  private readonly autoAnswer = new Map<string, string | null>();
  /** Sessions that sent output while none of their prompts was open, and have not had a prompt with output since. */
  private readonly busyAlone = new Set<string>();
  /** The T3 MCP endpoint of a `session/new` request, until its answer gives the session id. */
  /** The latest `Resets at <ISO>Z` text seen in a session's message chunks (Grok shows its limit text there). */
  private readonly lastResetText = new Map<string, string>();
  /** The tail of the message text of each session's open prompt (`limitInMessage` only). */
  private readonly messageTail = new Map<string, string>();
  /** The chunks of a message that may be a limit or invalid-arg warning sentence, held back until it is clear. */
  private readonly held = new Map<string, { lines: string[]; text: string; promptKey?: string }>();
  /** Sessions in the middle of an agent message that was already let through. */
  private readonly inMessage = new Set<string>();
  /** Set by `answerPrompt` when it answered with a structured error that replaces the held warning chunks. */
  private suppressHeld = false;
  private readonly newSessions = new Map<string, McpEndpoint>();
  /** Question forms rewritten for the client, by request id, until the client answers. */
  private readonly forms = new Map<string, FormMap>();

  /** Agent requests the client got and has not answered (`cancelOrphanedAsks`), by request id. */
  private readonly pendingAsks = new Map<string, PendingAsk>();
  /** Ids of asks the relay cancelled itself: the client's late answer is dropped, once. */
  private readonly staleAsks = new Set<string>();
  /** Set when the last `fromClient` call cancelled orphaned asks before a new `session/prompt`. */
  private orphanCancelled = false;
  /** Internal `"continue"` prompt id keys mapped back to the client prompt key (`recoverMidstreamInvalidArgument`). */
  private readonly continueToPrompt = new Map<string, string>();
  private continueSeq = 0;
  /** Internal `turn.agent_busy` retry prompt id keys mapped back to the client prompt key. */
  private readonly busyRetryToPrompt = new Map<string, string>();
  private busyRetrySeq = 0;
  /** Internal loopback `ECONNREFUSED` retry prompt id keys mapped back to the client prompt key. */
  private readonly loopbackRetryToPrompt = new Map<string, string>();
  private loopbackRetrySeq = 0;
  /** Active (non-terminal) tool calls per session (`${sessionId}\0${toolCallId}` -> entry). */
  private readonly activeTools = new Map<string, TrackedToolCall>();
  /** Terminal tool call keys (`${sessionId}\0${toolCallId}`) observed in the current turn, so a late statusless update cannot reopen them. */
  private readonly finishedTools = new Set<string>();
  /** In-flight real `session/load` and `session/resume` requests awaiting a child response within the timeout. */
  private readonly pendingSessionLoads = new Map<string, PendingSessionLoad>();
  /** In-flight real `session/load` and `session/resume` requests tracked for model/effort read-back verification (even when timeout is disabled). */
  private readonly pendingSessionResumes = new Map<string, { method: "session/load" | "session/resume"; sessionId: string }>();
  /** In-flight `session/new` / `session/fork` ids whose responses carry initial recoverable model/effort state. */
  private readonly pendingNewSessionState = new Set<string>();
  /** In-flight `session/set_model` and `session/set_config_option` requests awaiting agent acknowledgement. */
  private readonly pendingSessionMutations = new Map<string, PendingSessionMutation>();
  /** Confirmed per-session model and config option choices (e.g. `thought_level` / `reasoning_effort`). */
  private readonly sessionStates = new Map<string, SessionState>();
  /** Ids of timed-out `session/load` / `session/resume` requests so a late child answer is dropped once. */
  private readonly timedOutSessionLoads = new Set<string>();
  /** Steered `session/prompt` entries awaiting a deterministic `_ais/steer_receipt` notification (FIFO order). */
  private readonly pendingSteers = new Map<string, PendingSteer>();
  /** Superseded non-steer prompts whose local log step should be reserved before matching same-text steers. */
  private readonly unclaimedSuperseded = new Map<string, Array<{ mark: unknown; textDigest: SteerTextDigest }>>();
  private steerReceiptSeq = 0;
  /** Synthesized client error lines emitted when `opts.toClient` is not supplied. */
  private readonly pendingClientLines: string[] = [];

  constructor(private readonly opts: RelayOptions = {}) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private promptOpen(sessionId: string): boolean {
    for (const p of this.prompts.values()) if (p.sessionId === sessionId) return true;
    return false;
  }

  /**
   * A line the client sends to the agent, seen before the agent gets it. It is unchanged, except the client's answer to
   * a rewritten question form, which is returned with the agent's own field names. A `session/prompt` request is
   * remembered, and the client's answer to a permission request is noted. Null means the line is dropped: it is the client's
   * late answer to an ask the relay already cancelled.
   */
  fromClient(line: string): string | null | undefined {
    if (this.noteClientAsk(line)) return null;
    if (this.handleSessionResumeRequest(line)) return null;
    if (this.forms.size > 0) {
      if (line.includes('"result"')) {
        const answer = this.formAnswer(line);
        if (answer !== undefined) return answer;
      }
      this.dropForm(line);
    }
    const injected = this.opts.browserEntry && /"session\/(new|load|resume)"/.test(line) ? this.injectBrowser(line, this.opts.browserEntry) : undefined;
    const rewrittenCancel = this.trackClient(injected ?? line);
    return rewrittenCancel ?? injected;
  }

  /** Emits a synthesized JSON-RPC line to the client, or buffers it when `opts.toClient` is not set. */
  private emitToClient(line: string): void {
    if (this.opts.toClient) this.opts.toClient(line);
    else this.pendingClientLines.push(line);
  }

  /** Returns and clears any synthesized client lines buffered without `opts.toClient`. */
  takeClientLines(): string[] {
    return this.pendingClientLines.splice(0);
  }

  /**
   * Fails fast (0 ms) on `session/load` or `session/resume` with a `pending:` placeholder `sessionId`, and starts a
   * bounded timeout timer for real `session/load` / `session/resume` requests. Returns true when the request must not
   * be forwarded to the agent.
   */
  private handleSessionResumeRequest(line: string): boolean {
    if (!line.includes('"session/load"') && !line.includes('"session/resume"')) return false;
    let msg: Json | undefined;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      return false;
    }
    if (!msg || (msg.method !== "session/load" && msg.method !== "session/resume")) return false;
    const method = msg.method;
    const sessionId = str(obj(msg.params)?.sessionId);
    if (sessionId === undefined) return false;
    const id = msg.id;
    const key = idKey(id);
    if (isPendingSessionId(sessionId)) {
      if (key !== undefined) {
        this.emitToClient(
          JSON.stringify({
            jsonrpc: "2.0",
            id: id as string | number,
            error: {
              code: SESSION_RESUME_ERROR_CODE,
              message: "Session not found: placeholder pending sessionId cannot be resumed",
              data: { source: ERROR_SOURCE, reason: "pending_session_id", method, sessionId },
            },
          }),
        );
      }
      this.opts.log?.(`acp-relay: rejected ${method} for placeholder sessionId ${sessionId} (0 ms fail-fast)`);
      return true;
    }
    if (key !== undefined) {
      this.pendingSessionResumes.set(key, { method, sessionId });
    }
    const timeoutMs = this.opts.sessionResumeTimeoutMs ?? DEFAULT_SESSION_RESUME_TIMEOUT_MS;
    if (key !== undefined && timeoutMs > 0) {
      this.timedOutSessionLoads.delete(key);
      const prev = this.pendingSessionLoads.get(key);
      if (prev) clearTimeout(prev.timer);
      const timer = setTimeout(() => this.onSessionLoadTimeout(key, timeoutMs), timeoutMs);
      this.pendingSessionLoads.set(key, { id: id as string | number, method, sessionId, timer });
    }
    return false;
  }

  private onSessionLoadTimeout(key: string, timeoutMs: number): void {
    const entry = this.pendingSessionLoads.get(key);
    if (!entry) return;
    this.pendingSessionLoads.delete(key);
    this.pendingSessionResumes.delete(key);
    this.timedOutSessionLoads.add(key);
    if (this.timedOutSessionLoads.size > STALE_SESSION_LOADS_MAX) {
      this.timedOutSessionLoads.delete(this.timedOutSessionLoads.values().next().value as string);
    }
    const secs = Number((timeoutMs / 1000).toFixed(timeoutMs % 1000 === 0 ? 0 : 1));
    this.opts.log?.(`acp-relay: ${entry.method} for session ${entry.sessionId} timed out after ${secs}s; returning error to client`);
    this.emitToClient(
      JSON.stringify({
        jsonrpc: "2.0",
        id: entry.id,
        error: {
          code: SESSION_RESUME_ERROR_CODE,
          message: `${entry.method} timed out after ${secs}s for session ${entry.sessionId}`,
          data: { source: ERROR_SOURCE, reason: "session_resume_timeout", method: entry.method, sessionId: entry.sessionId, timeoutMs },
        },
      }),
    );
  }

  /** Clears all pending `session/load` / `session/resume` timeout timers. */
  clearSessionLoadTimers(): void {
    for (const entry of this.pendingSessionLoads.values()) clearTimeout(entry.timer);
    this.pendingSessionLoads.clear();
    this.pendingSessionResumes.clear();
    this.pendingNewSessionState.clear();
    this.pendingSessionMutations.clear();
  }

  /**
   * `cancelOrphanedAsks`: notes the client's answer to a pending ask, or a cancel of its request or its session. Returns true
   * for a late answer to an ask the relay cancelled itself: that line must not reach the agent, which already got its answer.
   */
  private noteClientAsk(line: string): boolean {
    if (this.pendingAsks.size === 0 && this.staleAsks.size === 0) return false;
    if (!line.includes('"result"') && !line.includes('"error"') && !line.includes("cancel")) return false;
    let msg: Json | undefined;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      return false;
    }
    if (!msg) return false;
    if (msg.method === undefined) {
      const key = idKey(msg.id);
      if (key === undefined || (msg.result === undefined && msg.error === undefined)) return false;
      this.pendingAsks.delete(key);
      return this.staleAsks.delete(key);
    }
    if (msg.method === "session/cancel") {
      const sessionId = str(obj(msg.params)?.sessionId);
      if (sessionId !== undefined) this.dropPendingAsks(sessionId);
    } else if (msg.method === "$/cancel_request" || msg.method === "$/cancelRequest") {
      const params = obj(msg.params);
      const key = idKey(params?.requestId ?? params?.id);
      if (key !== undefined) this.pendingAsks.delete(key);
    }
    return false;
  }

  private dropPendingAsks(sessionId: string): void {
    for (const [key, ask] of this.pendingAsks) if (ask.sessionId === sessionId) this.pendingAsks.delete(key);
  }

  private addStaleAsk(key: string): void {
    this.staleAsks.add(key);
    if (this.staleAsks.size > STALE_ASKS_MAX) this.staleAsks.delete(this.staleAsks.values().next().value as string);
  }

  /**
   * A new prompt for `sessionId` while the client left asks of an earlier prompt unanswered: each ask is answered with a cancel
   * before the new prompt is passed, without sending `session/cancel` (which triggers user force cancellation in agy when
   * background tasks or elicitations are open).
   */
  private cancelOrphans(sessionId: string): void {
    const toAgent = this.opts.toAgent;
    if (this.pendingAsks.size === 0 || !toAgent) return;
    const orphans = [...this.pendingAsks].filter(([, ask]) => ask.sessionId === sessionId);
    if (orphans.length === 0) return;
    for (const [key, ask] of orphans) {
      this.pendingAsks.delete(key);
      this.forms.delete(key);
      this.asked.delete(key);
      this.addStaleAsk(key);
      const result = ask.kind === "elicitation" ? { action: "cancel" } : { outcome: { outcome: "cancelled" } };
      toAgent(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result }));
      this.opts.log?.(`acp-relay: cancelled orphaned ${ask.kind === "elicitation" ? "elicitation" : "permission request"} ${String(ask.id)} of session ${sessionId} before new prompt`);
    }
    this.orphanCancelled = true;
  }

  /** Returns true once when the preceding `fromClient` call cancelled orphaned asks before a new `session/prompt`. */
  consumeOrphanCancelled(): boolean {
    const was = this.orphanCancelled;
    this.orphanCancelled = false;
    return was;
  }

  /** Remembers an ask passed to the client (`cancelOrphanedAsks`) and clears any stale entry for a reused request id. */
  private trackAsk(msg: Json, kind: PendingAsk["kind"], sessionId: string | undefined): void {
    const key = idKey(msg.id);
    if (key === undefined) return;
    // Clear any stale entry for a reused JSON-RPC request id (ACP SDK ids restart at 0 after respawn).
    this.staleAsks.delete(key);
    if (!this.opts.cancelOrphanedAsks || !this.opts.toAgent) return;
    let sid = sessionId;
    if (sid === undefined) {
      // An elicitation may name no session: with exactly one open prompt it belongs to that prompt's session.
      const sessions = new Set([...this.prompts.values()].map((p) => p.sessionId));
      if (sessions.size === 1) sid = [...sessions][0];
    }
    if (sid !== undefined) this.pendingAsks.set(key, { sessionId: sid, kind, id: msg.id as string | number });
  }

  /** The setup request with the browser server added to its `mcpServers`, or undefined when nothing changes. */
  private injectBrowser(line: string, entry: NonNullable<RelayOptions["browserEntry"]>): string | undefined {
    let msg: Json | undefined;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      return undefined;
    }
    const params = obj(msg?.params);
    if (!msg || !params || (msg.method !== "session/new" && msg.method !== "session/load" && msg.method !== "session/resume")) return undefined;
    const servers = params.mcpServers === undefined ? [] : Array.isArray(params.mcpServers) ? params.mcpServers : undefined;
    if (!servers || servers.some((s) => obj(s)?.name === "ais-browser")) return undefined;
    let added: Record<string, unknown> | undefined;
    try {
      added = entry({ ...(str(params.cwd) !== undefined ? { cwd: str(params.cwd)! } : {}) });
    } catch {
      return undefined;
    }
    if (!added) return undefined;
    this.opts.log?.(`acp-relay: ais-browser server added to ${String(msg.method)}`);
    return JSON.stringify({ ...msg, params: { ...params, mcpServers: [...servers, added] } });
  }

  /** A client error answer or a cancel request ends a form: its map is no longer needed. */
  private dropForm(line: string): void {
    if (!line.includes('"error"') && !line.includes("cancel_request") && !line.includes("cancelRequest")) return;
    let msg: Json | undefined;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      return;
    }
    if (!msg) return;
    const params = obj(msg.params);
    const key = msg.method === "$/cancel_request" || msg.method === "$/cancelRequest" ? idKey(params?.requestId ?? params?.id) : msg.method === undefined && msg.error !== undefined ? idKey(msg.id) : undefined;
    if (key !== undefined) this.forms.delete(key);
  }

  /** The session ended: no rewritten form can be answered any more. */
  clearForms(): void {
    this.forms.clear();
  }

  private formAnswer(line: string): string | undefined {
    let msg: Json | undefined;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      return undefined;
    }
    if (!msg || msg.method !== undefined) return undefined;
    const key = idKey(msg.id);
    const map = key !== undefined ? this.forms.get(key) : undefined;
    const result = obj(msg.result);
    if (key === undefined || !map || !result) return undefined;
    this.forms.delete(key);
    return JSON.stringify({ ...msg, result: fromButtonAnswer(result, map, () => this.opts.log?.("acp-relay: a typed question answer matches no option, so the agent gets it as typed"), (action) => this.opts.log?.(`acp-relay: question form closed with action ${action}`)) });
  }

  private getOrCreateSessionState(sessionId: string): SessionState {
    let state = this.sessionStates.get(sessionId);
    if (!state) {
      state = { configOptions: new Map<string, string>() };
      this.sessionStates.set(sessionId, state);
    }
    return state;
  }

  /** Returns the last confirmed model, its RPC route, and recoverable effort/thought-level options for `sessionId`, if any. */
  rememberedSessionState(sessionId: string): RememberedSessionState | undefined {
    const state = this.sessionStates.get(sessionId);
    if (!state || (state.modelId === undefined && state.configOptions.size === 0)) return undefined;
    return {
      ...(state.modelId !== undefined ? { modelId: state.modelId } : {}),
      ...(state.modelRoute !== undefined ? { modelRoute: state.modelRoute } : {}),
      configOptions: new Map(state.configOptions),
    };
  }

  /**
   * Applies the recoverable config options returned by an agent (`session/new`, `session/load`, `session/resume`,
   * `session/set_config_option`, or `session/update` `config_option_update`) to `state`: updates unified model state
   * (when a model option is present) and updates recoverable effort/thought-level options while never storing `mode`
   * or permission options.
   */
  private applyReturnedConfigOptions(
    state: SessionState,
    entries: ReadonlyMap<string, ParsedSessionConfigOption>,
    replaceAllRecoverable: boolean,
  ): void {
    if (entries.size === 0) return;
    if (replaceAllRecoverable) state.configOptions.clear();
    for (const entry of entries.values()) {
      if (isModelConfigOption(entry.id, entry.category)) {
        state.modelId = entry.currentValue;
        if (state.modelRoute?.kind !== "set_model") {
          state.modelRoute = { kind: "set_config_option", configId: entry.id };
        }
      } else if (isRecoverableConfigOption(entry.id, entry.category)) {
        state.configOptions.set(entry.id, entry.currentValue);
      }
    }
  }

  private noteSessionMutation(line: string): void {
    if (
      !line.includes('"session/set_model"') &&
      !line.includes('"session/set_config_option"') &&
      !line.includes('"session/new"') &&
      !line.includes('"session/fork"')
    ) return;
    let msg: Json | undefined;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      return;
    }
    if (!msg) return;
    const key = idKey(msg.id);
    if (key === undefined) return;
    if (msg.method === "session/new" || msg.method === "session/fork") {
      this.pendingNewSessionState.add(key);
      return;
    }
    const params = obj(msg.params);
    const sessionId = str(params?.sessionId);
    if (sessionId === undefined) return;
    if (msg.method === "session/set_model") {
      const modelId = str(params?.modelId);
      if (modelId !== undefined) this.pendingSessionMutations.set(key, { kind: "set_model", sessionId, modelId });
    } else if (msg.method === "session/set_config_option") {
      const configId = str(params?.configId);
      const value = str(params?.value);
      if (configId !== undefined && value !== undefined) {
        this.pendingSessionMutations.set(key, { kind: "set_config_option", sessionId, configId, value });
      }
    }
  }

  private verifyResumeReadBack(method: "session/load" | "session/resume", sessionId: string, result: unknown): void {
    const actualModelInfo = extractSessionModelInfo(result);
    const actualModel = actualModelInfo?.modelId;
    const actualEntries = extractSessionConfigOptionEntries(result);
    const remembered = this.sessionStates.get(sessionId);
    if (remembered) {
      if (remembered.modelId !== undefined && actualModel !== remembered.modelId) {
        this.opts.log?.(
          `acp-relay: ${method} read-back mismatch for session ${sessionId} (model: expected ${remembered.modelId}, got ${actualModel ?? "unset"})`,
        );
      }
      for (const [cid, expectedVal] of remembered.configOptions) {
        const actualVal = actualEntries.get(cid)?.currentValue;
        if (actualVal !== expectedVal) {
          this.opts.log?.(
            `acp-relay: ${method} read-back mismatch for session ${sessionId} (${cid}: expected ${expectedVal}, got ${actualVal ?? "unset"})`,
          );
        }
      }
    }
    if (actualModelInfo !== undefined || actualEntries.size > 0) {
      const state = this.getOrCreateSessionState(sessionId);
      if (actualModelInfo !== undefined) {
        state.modelId = actualModelInfo.modelId;
        if (state.modelRoute?.kind !== "set_model" || extractDirectSessionModel(result) === undefined) {
          state.modelRoute = actualModelInfo.route;
        }
      }
      this.applyReturnedConfigOptions(state, actualEntries, actualEntries.size > 0);
    }
  }

  private trackClient(line: string): string | undefined {
    if (this.asked.size > 0 && line.includes('"outcome"')) this.notePermissionAnswer(line);
    if (this.opts.limit && /"session\/(new|load|resume|fork)"/.test(line)) this.noteSessionSetup(line);
    this.noteSessionMutation(line);
    if (this.prompts.size > 0 && (line.includes('"session/cancel"') || line.includes('"$/cancelRequest"') || line.includes('"$/cancel_request"'))) {
      const rewritten = this.noteCancel(line);
      if (rewritten !== undefined) return rewritten;
    }
    if (!line.includes('"session/prompt"')) return;
    let msg: Json | undefined;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      return;
    }
    if (!msg || msg.method !== "session/prompt") return;
    const key = idKey(msg.id);
    const params = obj(msg.params);
    const sessionId = str(params?.sessionId);
    if (key === undefined || sessionId === undefined) return;
    this.cancelOrphans(sessionId);
    let supersededPromptId: string | number | undefined;
    for (const [pk, p] of this.prompts) {
      if (p.sessionId === sessionId) {
        if (!p.cancelled && supersededPromptId === undefined) supersededPromptId = p.id;
        this.cancelPrompt(pk, p, "superseded"); // a steer ends the open prompt
      }
    }
    if (supersededPromptId === undefined) {
      for (const p of this.prompts.values()) {
        if (p.sessionId === sessionId) {
          supersededPromptId = p.id;
          break;
        }
      }
    }
    // A new prompt (including a steer) starts a fresh turn: retire the previous turn's open tools into `finishedTools`
    // (preserving already-finished keys) so late `tool_call_update` frames from turn 1 cannot reopen old/completed cards.
    const prefix = `${sessionId}\0`;
    for (const toolKey of [...this.activeTools.keys()]) {
      if (!toolKey.startsWith(prefix)) continue;
      this.activeTools.delete(toolKey);
      this.finishedTools.add(toolKey);
    }
    let mark: unknown;
    try {
      mark = this.opts.adapter?.promptStarting?.(sessionId);
    } catch {
      mark = undefined;
    }
    this.messageTail.delete(sessionId);
    const promptId = msg.id as string | number;
    const textDigest = extractPromptTextDigest(params?.prompt);
    this.prompts.set(key, {
      id: promptId,
      sessionId,
      mark,
      outputAtStart: this.output.get(sessionId) ?? 0,
      startedAt: this.now(),
      rawLine: line,
      ...(textDigest !== undefined ? { textDigest } : {}),
    });
    const steerMeta = extractSteerMeta(params);
    if (this.opts.emitSteerReceipts !== false && (supersededPromptId !== undefined || steerMeta.explicit)) {
      const correlationId = steerMeta.correlationId ?? `ais-steer:${sessionId}:${String(promptId)}:${++this.steerReceiptSeq}`;
      this.pendingSteers.set(key, {
        promptKey: key,
        promptId,
        ...(supersededPromptId !== undefined ? { supersededPromptId } : {}),
        sessionId,
        correlationId,
        mark,
        ...(textDigest !== undefined ? { textDigest } : {}),
        hadRealOutput: false,
        promptResponded: false,
        explicitlyCancelled: false,
      });
    }
    return undefined;
  }

  private dropBusyRetryMappings(promptKey: string): void {
    for (const [rk, pk] of this.busyRetryToPrompt) {
      if (pk === promptKey) this.busyRetryToPrompt.delete(rk);
    }
    for (const [rk, pk] of this.loopbackRetryToPrompt) {
      if (pk === promptKey) this.loopbackRetryToPrompt.delete(rk);
    }
  }

  /** Returns the active synthetic `__ais_relay_busy_*` or `__ais_relay_loopback_*` request id sent for `promptKey`, if any. */
  private activeBusyRetryId(promptKey: string): string | undefined {
    for (const [rk, pk] of this.busyRetryToPrompt) {
      if (pk === promptKey && rk.startsWith("string:")) return rk.slice("string:".length);
    }
    for (const [rk, pk] of this.loopbackRetryToPrompt) {
      if (pk === promptKey && rk.startsWith("string:")) return rk.slice("string:".length);
    }
    return undefined;
  }

  /**
   * Whether a queued relay-originated line is a stale `turn.agent_busy` (`__ais_relay_busy_*`) or loopback
   * `ECONNREFUSED` (`__ais_relay_loopback_*`) retry whose prompt was cancelled, steered, or already replaced before
   * the held queue flushed to the child. When the retry is dropped before reaching the child for a still-open
   * cancelled prompt, that prompt is settled immediately with `stopReason: "cancelled"` so the client does not hang
   * waiting for a child that never received the retry.
   * Non-retry lines always return false (never dropped).
   */
  isStaleBusyRetryLine(line: string): boolean {
    const isBusy = line.includes('"__ais_relay_busy_');
    const isLoopback = !isBusy && line.includes('"__ais_relay_loopback_');
    if (!isBusy && !isLoopback) return false;
    let msg: Json | undefined;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      return false;
    }
    if (typeof msg?.id !== "string") return false;
    const isBusyId = msg.id.startsWith("__ais_relay_busy_");
    const isLoopbackId = msg.id.startsWith("__ais_relay_loopback_");
    if (!isBusyId && !isLoopbackId) return false;
    const retryKey = idKey(msg.id);
    if (retryKey === undefined) return false;
    const retryMap = isBusyId ? this.busyRetryToPrompt : this.loopbackRetryToPrompt;
    const promptKey = retryMap.get(retryKey);
    if (promptKey === undefined) return true;
    const p = this.prompts.get(promptKey);
    if (!p) {
      retryMap.delete(retryKey);
      return true;
    }
    if (p.cancelled) {
      this.clearPromptBusyRetry(promptKey, p);
      this.prompts.delete(promptKey);
      if (!this.promptOpen(p.sessionId)) {
        this.dropPendingAsks(p.sessionId);
        this.dropActiveTools(p.sessionId);
      }
      this.recordSupersededForReserveSync(promptKey, p);
      const steer = this.pendingSteers.get(promptKey);
      if (steer) this.pendingSteers.delete(promptKey);
      for (const receipt of this.flushPendingSteersOnLastPromptSettledSync(p.sessionId)) {
        this.emitToClient(receipt);
      }
      if (steer && this.opts.emitSteerReceipts !== false) {
        this.emitToClient(
          this.formatSteerReceipt(steer, {
            state: "rejected",
            evidenceSource: "relay_lifecycle",
            reason: steer.explicitlyCancelled ? "cancelled" : "superseded_before_dispatch",
            stopReason: "cancelled",
          }),
        );
      }
      this.emitToClient(JSON.stringify({ jsonrpc: "2.0", id: p.id, result: { stopReason: "cancelled" } }));
      this.opts.log?.(
        isBusyId
          ? "acp-relay: dropped held turn.agent_busy retry after prompt cancel; returning cancelled"
          : "acp-relay: dropped held loopback ECONNREFUSED retry after prompt cancel; returning cancelled",
      );
      return true;
    }
    return false;
  }

  private clearPromptBusyRetry(promptKey: string, p: Prompt): void {
    if (p.turnBusyTimer !== undefined) {
      clearTimeout(p.turnBusyTimer);
      p.turnBusyTimer = undefined;
    }
    if (p.loopbackTimer !== undefined) {
      clearTimeout(p.loopbackTimer);
      p.loopbackTimer = undefined;
    }
    p.loopbackPendingError = undefined;
    p.turnBusyRetryLine = undefined;
    p.turnBusyIsContinue = undefined;
    this.dropBusyRetryMappings(promptKey);
  }

  /**
   * Marks an open prompt cancelled. If the prompt is currently waiting in `turn.agent_busy` or loopback `ECONNREFUSED`
   * backoff (already rejected by the child), the timer is cancelled and a synthetic `stopReason: "cancelled"` response is
   * emitted immediately so the client does not hang waiting for a child that will never answer.
   */
  private cancelPrompt(promptKey: string, p: Prompt, cause: "client_cancel" | "superseded" | "in_turn_limit" = "client_cancel"): void {
    p.cancelled = true;
    if (cause !== "superseded") {
      const steer = this.pendingSteers.get(promptKey);
      if (steer) steer.explicitlyCancelled = true;
    }
    const hadBusyTimer = p.turnBusyTimer !== undefined;
    const hadLoopbackTimer = p.loopbackTimer !== undefined;
    if (hadBusyTimer || hadLoopbackTimer) {
      if (p.turnBusyTimer !== undefined) {
        clearTimeout(p.turnBusyTimer);
        p.turnBusyTimer = undefined;
      }
      if (p.loopbackTimer !== undefined) {
        clearTimeout(p.loopbackTimer);
        p.loopbackTimer = undefined;
      }
      p.loopbackPendingError = undefined;
      p.turnBusyRetryLine = undefined;
      p.turnBusyIsContinue = undefined;
      this.dropBusyRetryMappings(promptKey);
      this.prompts.delete(promptKey);
      if (!this.promptOpen(p.sessionId)) {
        this.dropPendingAsks(p.sessionId);
        this.dropActiveTools(p.sessionId);
      }
      this.recordSupersededForReserveSync(promptKey, p);
      const steer = this.pendingSteers.get(promptKey);
      if (steer) this.pendingSteers.delete(promptKey);
      for (const receipt of this.flushPendingSteersOnLastPromptSettledSync(p.sessionId)) {
        this.emitToClient(receipt);
      }
      if (steer && this.opts.emitSteerReceipts !== false) {
        this.emitToClient(
          this.formatSteerReceipt(steer, {
            state: "rejected",
            evidenceSource: "relay_lifecycle",
            reason: cause === "in_turn_limit" ? "in_turn_limit_cancelled" : cause === "superseded" ? "superseded_during_backoff" : "cancelled",
            stopReason: "cancelled",
          }),
        );
      }
      this.emitToClient(JSON.stringify({ jsonrpc: "2.0", id: p.id, result: { stopReason: "cancelled" } }));
      this.opts.log?.(
        hadBusyTimer
          ? "acp-relay: cancelled pending turn.agent_busy retry on session/prompt"
          : "acp-relay: cancelled pending loopback ECONNREFUSED retry on session/prompt",
      );
    }
  }

  /** Clears all pending `turn.agent_busy` and loopback `ECONNREFUSED` retry timers and synthetic retry id mappings. */
  clearTurnBusyTimers(): void {
    for (const p of this.prompts.values()) {
      if (p.turnBusyTimer !== undefined) {
        clearTimeout(p.turnBusyTimer);
        p.turnBusyTimer = undefined;
      }
      if (p.loopbackTimer !== undefined) {
        clearTimeout(p.loopbackTimer);
        p.loopbackTimer = undefined;
      }
      p.loopbackPendingError = undefined;
      p.turnBusyRetryLine = undefined;
      p.turnBusyIsContinue = undefined;
    }
    this.busyRetryToPrompt.clear();
    this.loopbackRetryToPrompt.clear();
  }

  /**
   * `session/cancel`, `$/cancelRequest`, or `$/cancel_request` from the client: matching open prompts are marked
   * cancelled. For request-level cancels targeting a prompt whose `turn.agent_busy` retry is already in flight on the
   * child, returns the line rewritten with the active `__ais_relay_busy_*` request id so the child receives the cancel
   * for the id it knows.
   */
  private noteCancel(line: string): string | undefined {
    let msg: Json | undefined;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      return undefined;
    }
    const params = obj(msg?.params);
    if (msg?.method === "session/cancel") {
      const sessionId = str(params?.sessionId);
      for (const [pk, p] of this.prompts) {
        if (sessionId !== undefined && p.sessionId === sessionId) this.cancelPrompt(pk, p);
      }
      return undefined;
    }
    if (msg?.method === "$/cancelRequest" || msg?.method === "$/cancel_request") {
      const idField = msg.method === "$/cancel_request" && params?.requestId !== undefined ? "requestId" : "id";
      const targetId = params?.[idField];
      const key = idKey(targetId);
      const p = key !== undefined ? this.prompts.get(key) : undefined;
      if (!p || key === undefined) return undefined;
      const activeRetryId = this.activeBusyRetryId(key);
      this.cancelPrompt(key, p);
      if (activeRetryId !== undefined && params) {
        return JSON.stringify({ ...msg, params: { ...params, [idField]: activeRetryId } });
      }
    }
    return undefined;
  }

  /** The T3 MCP server of a session setup request, kept in memory for the limit snooze. */
  private noteSessionSetup(line: string): void {
    let msg: Json | undefined;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      return;
    }
    const params = obj(msg?.params);
    if (!msg) return;
    const parentId = msg.method === "session/fork" ? str(params?.sessionId) : undefined;
    const endpoint = endpointFromServers(params?.mcpServers) ?? (parentId !== undefined ? this.opts.limit?.getEndpoint(parentId) : undefined);
    if (!endpoint) return;
    if (msg.method === "session/new" || msg.method === "session/fork") {
      const key = idKey(msg.id);
      if (key !== undefined) this.newSessions.set(key, endpoint);
    } else if (msg.method === "session/load" || msg.method === "session/resume") {
      const sessionId = str(params?.sessionId);
      if (sessionId !== undefined) this.opts.limit?.setEndpoint(sessionId, endpoint);
    }
  }

  /**
   * Native Grok ends a limited turn with an `_x.ai/session/prompt_complete` notification (or a session update of that
   * kind) whose stop reason is `rate_limit`; T3 turns it into error -32003. The reset time is in `agentResult`, or in the
   * last message chunk of the session.
   */
  private async xaiPromptComplete(msg: Json): Promise<void> {
    const params = obj(msg.params);
    const update = obj(params?.update);
    if (msg.method === "session/update" && update?.sessionUpdate !== "prompt_complete") return;
    const stop = str(params?.stopReason) ?? str(update?.stopReason) ?? str(update?.stop_reason);
    const sessionId = str(params?.sessionId);
    if (sessionId === undefined) return;
    if (stop === "rate_limit") {
      const result = params?.agentResult ?? update?.agent_result;
      const own = typeof result === "string" ? result : result === undefined || result === null ? "" : JSON.stringify(result);
      this.limitFailure(sessionId, `${own} ${this.lastResetText.get(sessionId) ?? ""}`.trim(), undefined, "-32003");
      await this.opts.limit?.flushSession(sessionId);
    } else if (stop === "end_turn") this.opts.limit?.onSuccess(sessionId);
  }

  /** A failed prompt: a usage limit with a reset time snoozes the thread. Fire and forget. */
  private limitFailure(sessionId: string, text: string, status?: number, code?: string): void {
    this.opts.limit?.onFailure(sessionId, { text, ...(status !== undefined ? { status } : {}), ...(code !== undefined ? { code } : {}) });
  }

  /** The JSON-RPC ids of the prompts the agent has not answered. The process answers them itself when the agent ends. */
  openPromptIds(): Array<string | number> {
    return [...this.prompts.values()].map((p) => p.id);
  }

  /** Whether the prompt with `id` is still open. */
  hasPrompt(id: string | number): boolean {
    const key = idKey(id);
    return key !== undefined && this.prompts.has(key);
  }

  /**
   * Resolves and cleans up any pending relay state (open prompt, session setup/load/resume/mutation, or retry mapping)
   * when an oversized agent response for `id` was discarded by `LineSplitter`.
   * Returns the client-facing `id` to answer (resolving synthetic retry ids back to the client prompt id), or
   * `undefined` if the response belongs to an already-timed-out session load whose late answer should be dropped.
   */
  discardOversizedAgentResponse(id: string | number): { clientId: string | number; preLines: string[] } | undefined {
    const key = idKey(id);
    if (key === undefined) return { clientId: id, preLines: [] };

    if (this.timedOutSessionLoads.delete(key)) {
      this.opts.log?.(`acp-relay: dropped oversized late response to timed-out session request ${String(id)}`);
      return undefined;
    }

    this.newSessions.delete(key);
    this.pendingNewSessionState.delete(key);
    this.pendingSessionMutations.delete(key);
    const pendingLoad = this.pendingSessionLoads.get(key);
    if (pendingLoad) {
      clearTimeout(pendingLoad.timer);
      this.pendingSessionLoads.delete(key);
    }
    this.pendingSessionResumes.delete(key);

    const continueMappedKey = this.continueToPrompt.get(key);
    if (continueMappedKey !== undefined) this.continueToPrompt.delete(key);
    const busyMappedKey = continueMappedKey === undefined ? this.busyRetryToPrompt.get(key) : undefined;
    if (busyMappedKey !== undefined) this.busyRetryToPrompt.delete(key);
    const loopbackMappedKey = continueMappedKey === undefined && busyMappedKey === undefined ? this.loopbackRetryToPrompt.get(key) : undefined;
    if (loopbackMappedKey !== undefined) this.loopbackRetryToPrompt.delete(key);

    const promptKey = continueMappedKey ?? busyMappedKey ?? loopbackMappedKey ?? key;
    const isSyntheticRetry = continueMappedKey !== undefined || busyMappedKey !== undefined || loopbackMappedKey !== undefined;
    const prompt = this.prompts.get(promptKey);
    if (!prompt) {
      return isSyntheticRetry ? undefined : { clientId: id, preLines: [] };
    }

    this.clearPromptBusyRetry(promptKey, prompt);
    this.prompts.delete(promptKey);

    const preLines: string[] = [];
    const heldEntry = this.held.get(prompt.sessionId);
    if (heldEntry && heldEntry.promptKey === promptKey) {
      this.held.delete(prompt.sessionId);
      preLines.push(...heldEntry.lines);
    }

    if (!this.promptOpen(prompt.sessionId)) {
      this.dropPendingAsks(prompt.sessionId);
      this.dropActiveTools(prompt.sessionId);
      this.messageTail.delete(prompt.sessionId);
      this.inMessage.delete(prompt.sessionId);
      this.output.delete(prompt.sessionId);
    }

    const ownSteer = this.pendingSteers.get(promptKey);
    if (ownSteer) {
      this.pendingSteers.delete(promptKey);
      if (this.opts.emitSteerReceipts !== false) {
        preLines.push(
          this.formatSteerReceipt(ownSteer, {
            state: "rejected",
            evidenceSource: "rpc_response",
            reason: "oversized_response",
          }),
        );
      }
    }
    preLines.push(...this.flushPendingSteersOnLastPromptSettledSync(prompt.sessionId));

    return { clientId: prompt.id, preLines };
  }

  /** Removes and returns the ids of open prompts already marked cancelled (for example by a steer or `session/cancel`). */
  takeCancelledPrompts(): Array<string | number> {
    const ids: Array<string | number> = [];
    const affectedSessions = new Set<string>();
    const cancelledPrompts: Array<{ key: string; prompt: Prompt }> = [];
    for (const [key, p] of this.prompts) {
      if (!p.cancelled) continue;
      this.clearPromptBusyRetry(key, p);
      ids.push(p.id);
      affectedSessions.add(p.sessionId);
      cancelledPrompts.push({ key, prompt: p });
      this.prompts.delete(key);
    }
    const ownReceipts: string[] = [];
    for (const { key, prompt } of cancelledPrompts) {
      this.recordSupersededForReserveSync(key, prompt);
      const steer = this.pendingSteers.get(key);
      if (steer) {
        this.pendingSteers.delete(key);
        if (this.opts.emitSteerReceipts !== false) {
          ownReceipts.push(
            this.formatSteerReceipt(steer, {
              state: "rejected",
              evidenceSource: "relay_lifecycle",
              reason: steer.explicitlyCancelled ? "cancelled" : "agent_restarted",
              stopReason: "cancelled",
            }),
          );
        }
      }
    }
    for (const sessionId of affectedSessions) {
      if (!this.promptOpen(sessionId)) {
        this.dropPendingAsks(sessionId);
        this.dropActiveTools(sessionId);
      }
      for (const receipt of this.flushPendingSteersOnLastPromptSettledSync(sessionId)) {
        this.emitToClient(receipt);
      }
    }
    for (const receipt of ownReceipts) {
      this.emitToClient(receipt);
    }
    return ids;
  }

  /**
   * Formats one `_ais/steer_receipt` JSON-RPC notification line. Uses an underscore-prefixed extension notification
   * method (ACP extension namespace) with no `id` so standard ACP parsers safely ignore it while T3's steer tracker
   * can consume deterministic per-steer receipts.
   */
  private formatSteerReceipt(
    steer: PendingSteer,
    detail: {
      state: SteerReceiptState;
      evidenceSource: SteerReceiptEvidenceSource;
      reason: string;
      stopReason?: string;
      errorCode?: number | string;
      userStepIdx?: number;
      plannerStepIdx?: number;
      dbAvailable?: boolean;
      userStepFound?: boolean;
    },
  ): string {
    const params: SteerReceiptParams = {
      version: STEER_RECEIPT_SCHEMA_VERSION,
      source: ERROR_SOURCE,
      sessionId: steer.sessionId,
      correlationId: steer.correlationId,
      promptRequestId: steer.promptId,
      ...(steer.supersededPromptId !== undefined ? { supersededPromptRequestId: steer.supersededPromptId } : {}),
      state: detail.state,
      evidenceSource: detail.evidenceSource,
      reason: detail.reason,
      ...(detail.stopReason !== undefined ? { stopReason: detail.stopReason } : {}),
      ...(detail.errorCode !== undefined ? { errorCode: detail.errorCode } : {}),
      ...(detail.userStepIdx !== undefined ? { userStepIdx: detail.userStepIdx } : {}),
      ...(detail.plannerStepIdx !== undefined ? { plannerStepIdx: detail.plannerStepIdx } : {}),
      ...(detail.dbAvailable !== undefined ? { dbAvailable: detail.dbAvailable } : {}),
      ...(detail.userStepFound !== undefined ? { userStepFound: detail.userStepFound } : {}),
      emittedAtMs: this.now(),
    };
    return JSON.stringify({ jsonrpc: "2.0", method: STEER_RECEIPT_METHOD, params });
  }

  private hasPendingSteerForSession(sessionId: string, excludeKey?: string): boolean {
    for (const [pk, s] of this.pendingSteers) {
      if (pk !== excludeKey && s.sessionId === sessionId) return true;
    }
    return false;
  }

  /**
   * Reserves a settled prompt's user step synchronously (when the adapter supports synchronous log checks) or records
   * it in `unclaimedSuperseded` so a subsequent dropped steer with identical text cannot claim the superseded prompt's
   * step on ANY prompt exit (including `cancelled`, RPC errors, or backoff cancellations).
   */
  private recordSupersededForReserveSync(promptKey: string, prompt: Prompt): void {
    const adapter = this.opts.adapter;
    if ((!adapter?.steerConsumed && !adapter?.steerConsumedSync) || !this.hasPendingSteerForSession(prompt.sessionId, promptKey)) return;
    const textDigest = prompt.textDigest;
    if (textDigest === undefined) return;
    let claimed = false;
    if (adapter.steerConsumedSync) {
      try {
        claimed = adapter.steerConsumedSync(prompt.sessionId, prompt.mark, textDigest, { reserveOnly: true }).state === "consumed";
      } catch {
        claimed = false;
      }
    }
    if (!claimed) {
      const list = this.unclaimedSuperseded.get(prompt.sessionId) ?? [];
      list.push({ mark: prompt.mark, textDigest });
      this.unclaimedSuperseded.set(prompt.sessionId, list);
    }
  }

  /** Async equivalent of `recordSupersededForReserveSync` for `fromAgent` prompt settlement paths. */
  private async recordSupersededForReserveAsync(promptKey: string, prompt: Prompt): Promise<void> {
    const adapter = this.opts.adapter;
    if ((!adapter?.steerConsumed && !adapter?.steerConsumedSync) || !this.hasPendingSteerForSession(prompt.sessionId, promptKey)) return;
    const textDigest = prompt.textDigest;
    if (textDigest === undefined) return;
    let claimed = false;
    if (adapter.steerConsumedSync) {
      try {
        claimed = adapter.steerConsumedSync(prompt.sessionId, prompt.mark, textDigest, { reserveOnly: true }).state === "consumed";
      } catch {
        claimed = false;
      }
    } else if (adapter.steerConsumed) {
      try {
        claimed = (await adapter.steerConsumed(prompt.sessionId, prompt.mark, textDigest, { waitMs: 0, reserveOnly: true })).state === "consumed";
      } catch {
        claimed = false;
      }
    }
    if (!claimed) {
      const list = this.unclaimedSuperseded.get(prompt.sessionId) ?? [];
      list.push({ mark: prompt.mark, textDigest });
      this.unclaimedSuperseded.set(prompt.sessionId, list);
    }
  }

  private formatSessionLogSteerReceipt(
    steer: PendingSteer,
    check: SteerConsumptionCheck,
    deferIfUnconfirmed: boolean,
  ): string | undefined {
    if (check.state === "consumed") {
      return this.formatSteerReceipt(steer, {
        state: "consumed",
        evidenceSource: "session_log",
        reason: "session_log_verified",
        ...(steer.promptStopReason !== undefined ? { stopReason: steer.promptStopReason } : {}),
        ...(check.evidence?.userStepIdx !== undefined ? { userStepIdx: check.evidence.userStepIdx } : {}),
        ...(check.evidence?.plannerStepIdx !== undefined ? { plannerStepIdx: check.evidence.plannerStepIdx } : {}),
        dbAvailable: true,
      });
    }
    if (deferIfUnconfirmed) return undefined;
    if (check.state === "unconsumed") {
      return this.formatSteerReceipt(steer, {
        state: "unconsumed_on_turn_end",
        evidenceSource: "session_log",
        reason: check.evidence?.userStepFound ? "planner_step_incomplete" : "session_log_unmatched",
        ...(steer.promptStopReason !== undefined ? { stopReason: steer.promptStopReason } : {}),
        dbAvailable: true,
        userStepFound: Boolean(check.evidence?.userStepFound),
      });
    }
    if (check.evidence?.noVerifiableText) {
      return this.formatSteerReceipt(steer, {
        state: "unconsumed_on_turn_end",
        evidenceSource: "session_log",
        reason: "steer_text_unavailable",
        ...(steer.promptStopReason !== undefined ? { stopReason: steer.promptStopReason } : {}),
        ...(check.evidence?.dbAvailable !== undefined ? { dbAvailable: check.evidence.dbAvailable } : {}),
      });
    }
    // Fail-closed: when a session-log verifier is configured (agy) and the DB is unavailable or unreadable, never
    // fabricate `consumed` from attempted dispatch alone.
    return this.formatSteerReceipt(steer, {
      state: "unconsumed_on_turn_end",
      evidenceSource: "session_log",
      reason: "session_log_unavailable",
      ...(steer.promptStopReason !== undefined ? { stopReason: steer.promptStopReason } : {}),
      dbAvailable: false,
    });
  }

  private formatGenericSteerReceipt(steer: PendingSteer, deferIfUnconfirmed: boolean): string | undefined {
    // Generic ACP child (no local session-log verifier, e.g. kimi-code, zcode, grok-build): require an accepted
    // `end_turn` plus real post-steer output before declaring `consumed`. Never accept `turnOutcome === "ok"` alone
    // because adapters like `kimi-turn.ts` return `"ok"` for any non-failed `turn.ended` (including a superseded
    // cancelled prompt).
    if (steer.promptStopReason === "end_turn" && steer.hadRealOutput) {
      return this.formatSteerReceipt(steer, {
        state: "consumed",
        evidenceSource: "acp_stream",
        reason: "acp_output_and_end_turn",
        stopReason: steer.promptStopReason,
      });
    }
    if (deferIfUnconfirmed) return undefined;
    return this.formatSteerReceipt(steer, {
      state: "unconsumed_on_turn_end",
      evidenceSource: "acp_stream",
      reason: steer.promptStopReason === "end_turn" ? "no_output_on_turn_end" : "unconfirmed_on_turn_end",
      ...(steer.promptStopReason !== undefined ? { stopReason: steer.promptStopReason } : {}),
    });
  }

  /**
   * Evaluates one pending steer against either the adapter's local session-log verifier (`steerConsumed`, e.g. `agy`
   * SQLite `steps`) or the ACP wire evidence (`hadRealOutput` + `stopReason: "end_turn"`).
   * Returns a formatted `_ais/steer_receipt` line, or `undefined` if `deferIfUnconfirmed` is true and the steer is not
   * yet proven consumed while other prompts remain open on the session.
   */
  private async evaluateSteerReceipt(
    steer: PendingSteer,
    opts: { deferIfUnconfirmed: boolean; waitMs?: number },
  ): Promise<string | undefined> {
    if (steer.explicitlyCancelled) {
      return this.formatSteerReceipt(steer, {
        state: "rejected",
        evidenceSource: "rpc_response",
        reason: "cancelled",
        ...(steer.promptStopReason !== undefined ? { stopReason: steer.promptStopReason } : {}),
      });
    }
    const verify = this.opts.adapter?.steerConsumed?.bind(this.opts.adapter);
    if (verify) {
      let check: SteerConsumptionCheck;
      try {
        check = await verify(
          steer.sessionId,
          steer.mark,
          steer.textDigest,
          opts.waitMs !== undefined ? { waitMs: opts.waitMs } : undefined,
        );
      } catch {
        check = { state: "unknown", evidence: { dbAvailable: false } };
      }
      return this.formatSessionLogSteerReceipt(steer, check, opts.deferIfUnconfirmed);
    }
    return this.formatGenericSteerReceipt(steer, opts.deferIfUnconfirmed);
  }

  /** Synchronous steer evaluation used when the last open prompt of a session settles synchronously. */
  private evaluateSteerReceiptSync(steer: PendingSteer): string {
    if (steer.explicitlyCancelled) {
      return this.formatSteerReceipt(steer, {
        state: "rejected",
        evidenceSource: "rpc_response",
        reason: "cancelled",
        ...(steer.promptStopReason !== undefined ? { stopReason: steer.promptStopReason } : {}),
      });
    }
    const adapter = this.opts.adapter;
    if (adapter?.steerConsumedSync) {
      let check: SteerConsumptionCheck;
      try {
        check = adapter.steerConsumedSync(steer.sessionId, steer.mark, steer.textDigest);
      } catch {
        check = { state: "unknown", evidence: { dbAvailable: false } };
      }
      return this.formatSessionLogSteerReceipt(steer, check, false)!;
    }
    if (adapter?.steerConsumed) {
      return this.formatSessionLogSteerReceipt(steer, { state: "unknown", evidence: { dbAvailable: false } }, false)!;
    }
    return this.formatGenericSteerReceipt(steer, false)!;
  }

  /**
   * Shared synchronous "last prompt settled" flush helper used on every synchronous prompt settlement path
   * (cancel-during-backoff, `isStaleBusyRetryLine`, loopback backoff error exit, and `takeCancelledPrompts`) so
   * deferred steers never remain orphaned in `pendingSteers` after the last open prompt of a session settles.
   */
  private flushPendingSteersOnLastPromptSettledSync(sessionId: string): string[] {
    if (this.promptOpen(sessionId)) return [];
    const unclaimed = this.unclaimedSuperseded.get(sessionId);
    if (unclaimed) {
      this.unclaimedSuperseded.delete(sessionId);
      const verifySync = this.opts.adapter?.steerConsumedSync?.bind(this.opts.adapter);
      if (verifySync && this.hasPendingSteerForSession(sessionId)) {
        for (const prev of unclaimed) {
          try {
            verifySync(sessionId, prev.mark, prev.textDigest, { reserveOnly: true });
          } catch {
            // ignore claim errors; fail-closed verification continues
          }
        }
      }
    }
    const remaining = [...this.pendingSteers.values()].filter((s) => s.sessionId === sessionId);
    if (remaining.length === 0) return [];
    const receipts: string[] = [];
    for (const steer of remaining) {
      this.pendingSteers.delete(steer.promptKey);
      if (this.opts.emitSteerReceipts !== false) {
        receipts.push(this.evaluateSteerReceiptSync(steer));
      }
    }
    return receipts;
  }

  /**
   * Shared async "last prompt settled" flush helper used on async `fromAgent` settlement paths. Claims any deferred
   * superseded prompt steps first, then evaluates all remaining pending steers in FIFO order sharing ONE common
   * deadline across unmatched session-log probes instead of sleeping serially per steer.
   */
  private async flushPendingSteersOnLastPromptSettled(sessionId: string): Promise<string[]> {
    if (this.promptOpen(sessionId)) return [];
    const adapter = this.opts.adapter;
    const unclaimed = this.unclaimedSuperseded.get(sessionId);
    if (unclaimed) {
      this.unclaimedSuperseded.delete(sessionId);
      if ((adapter?.steerConsumedSync || adapter?.steerConsumed) && this.hasPendingSteerForSession(sessionId)) {
        for (const prev of unclaimed) {
          try {
            if (adapter.steerConsumedSync) {
              adapter.steerConsumedSync(sessionId, prev.mark, prev.textDigest, { reserveOnly: true });
            } else if (adapter.steerConsumed) {
              await adapter.steerConsumed(sessionId, prev.mark, prev.textDigest, { waitMs: 0, reserveOnly: true });
            }
          } catch {
            // ignore claim errors; fail-closed verification continues
          }
        }
      }
    }
    const remaining = [...this.pendingSteers.values()].filter((s) => s.sessionId === sessionId);
    if (remaining.length === 0) return [];
    const receipts: string[] = [];
    // Share one bounded deadline across all remaining session-log checks on this turn end.
    let remainingWaitMs: (() => number) | undefined;
    if (adapter?.createSteerWaitBudget) {
      remainingWaitMs = adapter.createSteerWaitBudget();
    } else if (adapter?.steerWaitMs !== undefined) {
      const deadline = this.now() + adapter.steerWaitMs;
      remainingWaitMs = () => Math.max(0, deadline - this.now());
    }
    for (const steer of remaining) {
      this.pendingSteers.delete(steer.promptKey);
      if (this.opts.emitSteerReceipts === false) continue;
      const waitMs = remainingWaitMs ? remainingWaitMs() : undefined;
      const receipt = await this.evaluateSteerReceipt(steer, {
        deferIfUnconfirmed: false,
        ...(waitMs !== undefined ? { waitMs } : {}),
      });
      if (receipt !== undefined) receipts.push(receipt);
    }
    return receipts;
  }

  /**
   * Produces `_ais/steer_receipt` notification lines for steers whose prompt ended or whose session turn is now ending.
   * Returned lines are placed strictly BEFORE the triggering prompt's JSON-RPC response so T3 sees the receipt before
   * running turn-end `requeueUnreadSteers`.
   */
  private async resolveSteerReceiptsAfterAnswer(
    promptKey: string,
    prompt: Prompt,
    answer: readonly string[],
  ): Promise<string[]> {
    if (this.opts.emitSteerReceipts === false) return [];
    const receipts: string[] = [];
    const sessionId = prompt.sessionId;
    const sessionStillOpen = this.promptOpen(sessionId);

    const ownSteer = this.pendingSteers.get(promptKey);
    // Inspect the final JSON-RPC response line we are returning to the client for this prompt.
    const finalLine = answer[answer.length - 1];
    let finalMsg: Json | undefined;
    if (finalLine !== undefined) {
      try {
        finalMsg = obj(JSON.parse(finalLine));
      } catch {
        finalMsg = undefined;
      }
    }
    const rpcError = obj(finalMsg?.error);
    const stopReason = str(obj(finalMsg?.result)?.stopReason);

    // Reserve a superseded non-steer prompt's step on EVERY way it can end (including `cancelled`, RPC error, refusal,
    // or `end_turn`) while a steer is pending on the same session so a dropped steer with identical text cannot claim
    // the superseded prompt's step.
    if (!ownSteer) {
      await this.recordSupersededForReserveAsync(promptKey, prompt);
    }

    if (ownSteer) {
      ownSteer.promptResponded = true;
      ownSteer.promptStopReason = stopReason;

      if (rpcError !== undefined) {
        this.pendingSteers.delete(promptKey);
        await this.recordSupersededForReserveAsync(promptKey, prompt);
        const dataCode = str(obj(rpcError.data)?.code);
        const errorCode = dataCode ?? (typeof rpcError.code === "number" ? rpcError.code : undefined);
        receipts.push(
          this.formatSteerReceipt(ownSteer, {
            state: "rejected",
            evidenceSource: "rpc_response",
            reason: dataCode === "usage_limit" ? "usage_limit" : "rpc_error",
            ...(errorCode !== undefined ? { errorCode } : {}),
          }),
        );
      } else if (stopReason === "cancelled" || ownSteer.explicitlyCancelled) {
        this.pendingSteers.delete(promptKey);
        await this.recordSupersededForReserveAsync(promptKey, prompt);
        receipts.push(
          this.formatSteerReceipt(ownSteer, {
            state: "rejected",
            evidenceSource: "rpc_response",
            reason: "cancelled",
            ...(stopReason !== undefined ? { stopReason } : {}),
          }),
        );
      } else if (stopReason !== undefined && stopReason !== "end_turn") {
        this.pendingSteers.delete(promptKey);
        await this.recordSupersededForReserveAsync(promptKey, prompt);
        receipts.push(
          this.formatSteerReceipt(ownSteer, {
            state: "rejected",
            evidenceSource: "rpc_response",
            reason: stopReason === "refusal" ? "prompt_refusal" : `stop_reason_${stopReason}`,
            stopReason,
          }),
        );
      } else if (sessionStillOpen) {
        // Another prompt is still open on this session (for example, the superseded prompt that had not settled yet,
        // or a subsequent steer). Only probe early if the superseded prompt itself has already settled so we never
        // claim the superseded prompt's step before it reserves its own.
        const supersededStillOpen =
          ownSteer.supersededPromptId !== undefined && this.hasPrompt(ownSteer.supersededPromptId);
        if (!supersededStillOpen) {
          const receipt = await this.evaluateSteerReceipt(ownSteer, { deferIfUnconfirmed: true, waitMs: 0 });
          if (receipt !== undefined) {
            this.pendingSteers.delete(promptKey);
            receipts.push(receipt);
          }
        }
      }
    }

    // When the last open prompt of this session finishes, flush all remaining pending steers before the turn-ending reply.
    if (!sessionStillOpen) {
      receipts.push(...(await this.flushPendingSteersOnLastPromptSettled(sessionId)));
    }

    return receipts;
  }

  /**
   * Produces terminal `unconsumed_on_turn_end` receipts for any still-pending steers when the child ACP process exits
   * unexpectedly (called by `relay-process.ts` in `end()` before sending open-prompt errors).
   */
  takeEndSteerReceipts(reason = "agent_ended"): string[] {
    if (this.opts.emitSteerReceipts === false || this.pendingSteers.size === 0) {
      this.pendingSteers.clear();
      return [];
    }
    const out: string[] = [];
    for (const steer of this.pendingSteers.values()) {
      out.push(
        this.formatSteerReceipt(steer, {
          state: steer.explicitlyCancelled ? "rejected" : "unconsumed_on_turn_end",
          evidenceSource: "relay_lifecycle",
          reason: steer.explicitlyCancelled ? "cancelled" : reason,
        }),
      );
    }
    this.pendingSteers.clear();
    this.unclaimedSuperseded.clear();
    return out;
  }

  /**
   * Clears pending server-to-client requests and partial turn buffers from a dead agent process before an in-place respawn.
   * Dead-child ask ids are remembered in `staleAsks` so late client responses are dropped instead of reaching the new child.
   */
  resetAfterAgentRestart(): void {
    for (const key of this.pendingAsks.keys()) this.addStaleAsk(key);
    for (const key of this.forms.keys()) this.addStaleAsk(key);
    for (const key of this.asked.keys()) this.addStaleAsk(key);
    this.pendingAsks.clear();
    this.forms.clear();
    this.asked.clear();
    this.held.clear();
    this.inMessage.clear();
    this.messageTail.clear();
    this.busyAlone.clear();
    this.orphanCancelled = false;
    this.continueToPrompt.clear();
    this.clearTurnBusyTimers();
    for (const p of this.prompts.values()) {
      p.turnFailedReason = undefined;
    }
    // Any pending steer whose prompt already responded on the dead child without being proven consumed cannot
    // be replayed after restart; emit its terminal receipt now while keeping in-flight steers that will replay.
    for (const [pk, steer] of this.pendingSteers) {
      if (this.prompts.has(pk)) continue;
      this.pendingSteers.delete(pk);
      if (this.opts.emitSteerReceipts !== false) {
        this.emitToClient(
          this.formatSteerReceipt(steer, {
            state: steer.explicitlyCancelled ? "rejected" : "unconsumed_on_turn_end",
            evidenceSource: "relay_lifecycle",
            reason: steer.explicitlyCancelled ? "cancelled" : "agent_restarted",
          }),
        );
      }
    }
    this.activeTools.clear();
    this.finishedTools.clear();
    this.unclaimedSuperseded.clear();
    for (const entry of this.pendingSessionLoads.values()) {
      clearTimeout(entry.timer);
      this.opts.log?.(`acp-relay: ${entry.method} for session ${entry.sessionId} aborted because agent process restarted; returning error to client`);
      this.emitToClient(
        JSON.stringify({
          jsonrpc: "2.0",
          id: entry.id,
          error: {
            code: SESSION_RESUME_ERROR_CODE,
            message: `${entry.method} aborted: agent process restarted while loading session ${entry.sessionId}`,
            data: { source: ERROR_SOURCE, reason: "agent_restarted", method: entry.method, sessionId: entry.sessionId },
          },
        }),
      );
    }
    this.pendingSessionLoads.clear();
    this.pendingSessionResumes.clear();
    this.pendingNewSessionState.clear();
    this.pendingSessionMutations.clear();
  }

  /** Whether any prompt is open. The process runs the in-turn limit watch only while one is. */
  hasOpenPrompts(): boolean {
    return this.prompts.size > 0;
  }

  /** Returns active (non-terminal) tool calls, optionally filtered to a single session. */
  activeToolCalls(sessionId?: string): ActiveToolCall[] {
    const out: ActiveToolCall[] = [];
    for (const tool of this.activeTools.values()) {
      if (sessionId === undefined || tool.sessionId === sessionId) {
        const { accumulatedOutput: _ignored, ...pub } = tool;
        out.push(pub);
      }
    }
    return out;
  }

  private isPromptActive(promptKey: string, sessionId: string): boolean {
    const p = this.prompts.get(promptKey);
    return p !== undefined && !p.cancelled && p.sessionId === sessionId;
  }

  /**
   * Filters prebuilt keepalive entries against current prompt and tool state right before writing to the client.
   * Ensures a keepalive never lands after a prompt ended/cancelled or reopens a tool call that completed while queued.
   */
  filterValidKeepalives(entries: readonly KeepaliveEntry[]): string[] {
    const out: string[] = [];
    for (const entry of entries) {
      if (!this.isPromptActive(entry.promptKey, entry.sessionId)) continue;
      if (entry.toolCallId !== undefined) {
        const current = this.activeTools.get(`${entry.sessionId}\0${entry.toolCallId}`);
        if (!current) continue;
        if (entry.toolStatus !== undefined && current.status !== entry.toolStatus) continue;
      }
      out.push(entry.line);
    }
    return out;
  }

  private redactProgressLines(raw: string): string {
    const redactedLines = raw
      .split(/\r?\n/)
      .map((line) => (line.trim() === "" ? "" : redactText(line, PROGRESS_TEXT_MAX)))
      .filter((line) => line !== "");
    return redactedLines.join("\n");
  }

  private trackToolUpdate(sessionId: string, kind: unknown, update: Json | undefined): void {
    if (kind !== "tool_call" && kind !== "tool_call_update") return;
    const toolCallId = str(update?.toolCallId);
    if (toolCallId === undefined) return;
    const key = `${sessionId}\0${toolCallId}`;
    const status = str(update?.status);
    if (status !== undefined && TERMINAL_TOOL_STATUSES.has(status.toLowerCase())) {
      this.activeTools.delete(key);
      this.finishedTools.add(key);
      return;
    }
    if (kind === "tool_call") {
      this.finishedTools.delete(key);
    } else if (this.finishedTools.has(key)) {
      // Ignore late statusless/non-terminal `tool_call_update` after a terminal status so a finished tool card cannot reopen.
      return;
    }
    const existing = this.activeTools.get(key);
    const title = str(update?.title) ?? existing?.title;
    const toolKind = str(update?.kind) ?? existing?.kind;
    this.activeTools.set(key, {
      sessionId,
      toolCallId,
      ...(title !== undefined ? { title } : {}),
      ...(toolKind !== undefined ? { kind: toolKind } : {}),
      status: status ?? existing?.status ?? (kind === "tool_call" ? "pending" : "in_progress"),
      startedAt: existing?.startedAt ?? this.now(),
      ...(existing?.accumulatedOutput !== undefined ? { accumulatedOutput: existing.accumulatedOutput } : {}),
    });
  }

  private dropActiveTools(sessionId: string): void {
    const prefix = `${sessionId}\0`;
    for (const key of this.activeTools.keys()) {
      if (key.startsWith(prefix)) this.activeTools.delete(key);
    }
    for (const key of this.finishedTools) {
      if (key.startsWith(prefix)) this.finishedTools.delete(key);
    }
  }

  /**
   * Builds ACP `session/update` keepalive / progress entries for every session with an active (non-cancelled) `session/prompt`.
   * - When a tool call is open: emits `tool_call_update` preserving the tracked `status`, keeping elapsed time in `_meta`
   *   (never mutating `title`), and when `pollToolOutput` provides new complete lines, sending the accumulated redacted tail.
   * - When no tool call is open: emits a non-polluting `agent_thought_chunk` with empty text and `_meta` heartbeat fields.
   * Never modifies `this.output`, `hadRealOutput`, or `held`. Never throws.
   */
  async buildKeepaliveEntries(): Promise<KeepaliveEntry[]> {
    if (this.prompts.size === 0) return [];
    const out: KeepaliveEntry[] = [];
    const seen = new Set<string>();
    const pollToolOutput = this.opts.adapter?.pollToolOutput?.bind(this.opts.adapter);
    const nowMs = this.now();
    for (const [promptKey, p] of this.prompts.entries()) {
      if (p.cancelled || seen.has(p.sessionId)) continue;
      seen.add(p.sessionId);

      // Prefer the most recently started `in_progress` tool call, else the most recently started open tool call.
      let activeTool: TrackedToolCall | undefined;
      for (const tool of this.activeTools.values()) {
        if (tool.sessionId !== p.sessionId) continue;
        if (!activeTool) activeTool = tool;
        else {
          const toolActive = tool.status === "in_progress";
          const curActive = activeTool.status === "in_progress";
          if ((toolActive && !curActive) || (toolActive === curActive && tool.startedAt >= activeTool.startedAt)) {
            activeTool = tool;
          }
        }
      }

      if (activeTool) {
        const toolKey = `${p.sessionId}\0${activeTool.toolCallId}`;
        let liveOutput: string | undefined;
        if (pollToolOutput) {
          try {
            const raw = await pollToolOutput(p.sessionId, p.mark);
            if (typeof raw === "string" && raw.trim() !== "") {
              const redacted = this.redactProgressLines(raw);
              if (redacted !== "") liveOutput = redacted;
            }
          } catch {
            liveOutput = undefined;
          }
        }
        // Re-check after await so we never emit stray updates after a prompt finished/cancelled or after the tool completed.
        if (!this.isPromptActive(promptKey, p.sessionId)) continue;
        const currentTool = this.activeTools.get(toolKey);
        if (!currentTool) continue;

        let accumulated: string | undefined;
        if (liveOutput !== undefined) {
          const combined = currentTool.accumulatedOutput ? `${currentTool.accumulatedOutput}\n${liveOutput}` : liveOutput;
          accumulated = combined.length > PROGRESS_TEXT_MAX ? `…${combined.slice(-(PROGRESS_TEXT_MAX - 1))}` : combined;
          currentTool.accumulatedOutput = accumulated;
        }
        const elapsedMs = Math.max(0, nowMs - currentTool.startedAt);
        const update: Json = {
          sessionUpdate: "tool_call_update",
          toolCallId: currentTool.toolCallId,
          status: currentTool.status,
          ...(accumulated !== undefined
            ? { content: [{ type: "content", content: { type: "text", text: accumulated } }] }
            : {}),
          _meta: { "ais/keepalive": true, elapsedMs },
        };
        out.push({
          sessionId: p.sessionId,
          promptKey,
          toolCallId: currentTool.toolCallId,
          toolStatus: currentTool.status,
          line: JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: p.sessionId, update } }),
        });
      } else {
        const elapsedMs = Math.max(0, nowMs - p.startedAt);
        const update: Json = {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "" },
          _meta: { "ais/keepalive": true, elapsedMs },
        };
        out.push({
          sessionId: p.sessionId,
          promptKey,
          line: JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: p.sessionId, update } }),
        });
      }
    }
    return out;
  }

  /** Convenience wrapper returning only the serialized JSON-RPC keepalive lines. */
  async buildKeepaliveLines(): Promise<string[]> {
    return (await this.buildKeepaliveEntries()).map((e) => e.line);
  }

  /**
   * Snoozes the thread, waits (bounded) for the MCP snooze and resume calls to complete, marks open prompts cancelled,
   * cancels the sleeping turn and returns the client notice line when `failure` is a long usage limit (> IN_TURN_LIMIT_MIN_MS
   * away) not yet snoozed for this session and reset.
   */
  private async triggerInTurnLimit(sessionId: string, failure: TurnFailure, fallbackReset?: Date): Promise<string | undefined> {
    const limit = this.opts.limit;
    if (!limit) return undefined;
    const nowMs = this.now();
    const exactReset = resetFromText(failure.message, nowMs);
    const reset = exactReset ?? fallbackReset;
    if (!reset || reset.getTime() - nowMs <= IN_TURN_LIMIT_MIN_MS || reset.getTime() - nowMs > MAX_RESET_MS) return undefined;
    const info = {
      text: failure.message,
      ...(failure.status !== undefined ? { status: failure.status } : {}),
      ...(failure.code !== undefined ? { code: failure.code } : {}),
      ...(exactReset === undefined ? { resetAt: reset } : {}),
    };
    if (!isLimitFailure(info)) return undefined;
    if (!limit.onInTurnLimit(sessionId, info)) return undefined;
    const pendingBusy: Array<[string, Prompt]> = [];
    for (const [pk, p] of this.prompts) {
      if (p.sessionId !== sessionId) continue;
      if (p.turnBusyTimer !== undefined || p.loopbackTimer !== undefined) pendingBusy.push([pk, p]);
      else {
        p.cancelled = true;
        const steer = this.pendingSteers.get(pk);
        if (steer) steer.explicitlyCancelled = true;
      }
    }
    for (const [pk, p] of pendingBusy) this.cancelPrompt(pk, p, "in_turn_limit");
    await limit.flushSession(sessionId);
    const resetIso = reset.toISOString();
    const outcome = limit.lastSnoozeOutcome(sessionId);
    const snoozed = outcome?.status === "snoozed";
    const failReason = outcome?.status === "failed" ? outcome.reason : "snooze timed out";
    this.opts.log?.(
      snoozed
        ? `acp-relay: in-turn usage limit, thread snoozed until ${resetIso}, turn cancelled`
        : `acp-relay: in-turn usage limit, auto-snooze failed (${failReason}), turn cancelled`,
    );
    this.opts.toAgent?.(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }));
    return JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: inTurnLimitNotice(resetIso, snoozed ? undefined : failReason) },
        },
      },
    });
  }

  /**
   * Checks an agent-to-client `session/update` during an open prompt for a long usage-limit retry. Handles both ACP
   * `notice` updates (`title` + `description`, as kimi-code 2.9.0 sends when notices are negotiated) and text chunks.
   */
  private async inTurnLimitFromUpdate(sessionId: string, kind: unknown, update: Json | undefined): Promise<string | undefined> {
    if (!this.opts.limit || !this.promptOpen(sessionId)) return undefined;
    if (typeof kind === "string" && NON_RETRY_UPDATES.has(kind)) return undefined;
    const text = updateText(update);
    if (text === "") return undefined;
    const isRetry = IN_TURN_RETRY_TEXT.test(text);
    if (typeof kind === "string" && RETRY_TEXT_ONLY_UPDATES.has(kind) && !isRetry) return undefined;
    if (!text.includes("Resets at ") && !isRetry) return undefined;
    const fallbackReset = isRetry ? resetFromRetryDelay(text, this.now()) : undefined;
    return this.triggerInTurnLimit(sessionId, { message: text }, fallbackReset);
  }

  /**
   * One pass of the in-turn limit watch. For each open prompt it asks the adapter for a long usage-limit retry. The first
   * one for a session and reset snoozes the thread, gives the client a notice and cancels the sleeping turn. It returns
   * the notice lines for the process to write to the client. The snoozer dedupes, so a later pass sends nothing. Never
   * throws.
   */
  async watchInTurnLimits(): Promise<string[]> {
    const out: string[] = [];
    const adapter = this.opts.adapter;
    if (!this.opts.limit || !adapter?.inTurnLimit || this.prompts.size === 0) return out;
    const inTurnLimit = adapter.inTurnLimit.bind(adapter);
    const seen = new Set<string>();
    for (const p of this.prompts.values()) {
      if (seen.has(p.sessionId)) continue;
      seen.add(p.sessionId);
      let failure: TurnFailure | undefined;
      try {
        failure = await inTurnLimit(p.sessionId, p.mark);
      } catch {
        continue;
      }
      if (!failure) continue;
      const notice = await this.triggerInTurnLimit(p.sessionId, failure);
      if (notice !== undefined) out.push(notice);
    }
    return out;
  }

  /** A line the agent sent. Returns the lines the client gets: the same line, or the changed answer to a prompt. */
  async fromAgent(line: string): Promise<string[]> {
    if (this.prompts.size === 0 && this.newSessions.size === 0 && this.pendingSessionLoads.size === 0 && this.pendingSessionResumes.size === 0 && this.pendingNewSessionState.size === 0 && this.pendingSessionMutations.size === 0 && this.timedOutSessionLoads.size === 0 && !line.includes('session/') && !((this.opts.questionForms || this.opts.cancelOrphanedAsks) && line.includes('"elicitation/create"'))) return [line];
    let msg: Json | undefined;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      return [line];
    }
    if (!msg) return [line];
    if (msg.method === "session/update") {
      const params = obj(msg.params);
      const update = obj(params?.update);
      const kind = update?.sessionUpdate;
      const sessionId = str(params?.sessionId);
      if (sessionId !== undefined && kind === "config_option_update") {
        const updatedEntries = extractSessionConfigOptionEntries(update);
        if (updatedEntries.size > 0) {
          this.applyReturnedConfigOptions(this.getOrCreateSessionState(sessionId), updatedEntries, true);
        }
      }
      if (this.opts.limitInMessage && sessionId !== undefined && kind === "agent_message_chunk" && this.promptOpen(sessionId)) {
        const chunk = obj(update?.content)?.text;
        if (typeof chunk === "string") this.messageTail.set(sessionId, ((this.messageTail.get(sessionId) ?? "") + chunk).slice(-MESSAGE_TAIL_MAX));
      }
      if (this.opts.limit && sessionId !== undefined && kind === "agent_message_chunk") {
        const text = str(obj(update?.content)?.text);
        const found = text !== undefined ? /Resets at \d{4}-\d{2}-\d{2}T[\d:.]+Z/.exec(text)?.[0] : undefined;
        if (found !== undefined) this.lastResetText.set(sessionId, found);
      }
      if (sessionId !== undefined && typeof kind === "string" && OUTPUT_UPDATES.has(kind)) {
        if (this.promptOpen(sessionId)) {
          this.output.set(sessionId, (this.output.get(sessionId) ?? 0) + 1);
          const lateFinishedToolUpdate =
            kind === "tool_call_update" &&
            (() => {
              const toolCallId = str(update?.toolCallId);
              return toolCallId !== undefined && this.finishedTools.has(`${sessionId}\0${toolCallId}`);
            })();
          if (kind !== "agent_message_chunk") {
            this.markRealOutput(sessionId, kind === "tool_call", !lateFinishedToolUpdate);
          }
          this.trackToolUpdate(sessionId, kind, update);
        } else if (!this.busyAlone.has(sessionId)) {
          this.busyAlone.add(sessionId);
          this.opts.log?.("acp-relay: the agent sent output with no prompt open (a turn it started itself)");
        }
      }
      const notice = sessionId !== undefined ? await this.inTurnLimitFromUpdate(sessionId, kind, update) : undefined;
      const currentHeld = sessionId !== undefined && kind === "agent_message_chunk" ? this.held.get(sessionId) : undefined;
      const activeKey = sessionId !== undefined ? this.activePromptKey(sessionId) : undefined;
      const prevHeldText = currentHeld !== undefined && currentHeld.promptKey === activeKey ? currentHeld.text : undefined;
      const lines = this.holdLimitChunks(sessionId, kind, params, line);
      if (sessionId !== undefined && kind === "agent_message_chunk" && lines.length > 0 && this.promptOpen(sessionId)) {
        const chunkText = obj(update?.content)?.text;
        const releasedText = typeof chunkText === "string" ? `${prevHeldText ?? ""}${chunkText}` : undefined;
        const clearTurnFailed =
          releasedText !== undefined &&
          releasedText.trim() !== "" &&
          extractTurnFailedNotice(releasedText) === undefined &&
          !isSuppressedWarningLine(releasedText);
        if (releasedText === undefined || !isSuppressedWarningLine(releasedText)) this.markRealOutput(sessionId, clearTurnFailed);
      }
      return notice !== undefined ? [...lines, notice] : lines;
    }
    if (typeof msg.method === "string" && /(^|\/)session\/prompt_complete$|session_notification$|session\/update$/.test(msg.method) && this.opts.limit) await this.xaiPromptComplete(msg);
    if (msg.method === "session/request_permission") return this.permissionRequest(msg, line);
    if (msg.method === "elicitation/create") this.trackAsk(msg, "elicitation", str(obj(msg.params)?.sessionId));
    if (msg.method === "elicitation/create" && this.opts.questionForms) {
      const key = idKey(msg.id);
      const form = key !== undefined ? toButtonForm(obj(msg.params) ?? {}) : undefined;
      if (key === undefined || !form) return [line];
      this.forms.set(key, form.map);
      this.opts.log?.("acp-relay: a question form was rewritten so the client shows its options");
      return [JSON.stringify({ ...msg, params: form.params })];
    }
    if (msg.method !== undefined) return [line];
    const key = idKey(msg.id);
    const setup = key !== undefined ? this.newSessions.get(key) : undefined;
    const pendingNew = key !== undefined && this.pendingNewSessionState.delete(key);
    if (key !== undefined && (setup || pendingNew)) {
      if (setup) this.newSessions.delete(key);
      const sessionId = str(obj(msg.result)?.sessionId);
      if (sessionId !== undefined) {
        if (setup) this.opts.limit?.setEndpoint(sessionId, setup);
        if (pendingNew && msg.error === undefined) {
          const actualModelInfo = extractSessionModelInfo(msg.result);
          const actualEntries = extractSessionConfigOptionEntries(msg.result);
          if (actualModelInfo !== undefined || actualEntries.size > 0) {
            const state = this.getOrCreateSessionState(sessionId);
            if (actualModelInfo !== undefined) {
              state.modelId = actualModelInfo.modelId;
              state.modelRoute = actualModelInfo.route;
            }
            this.applyReturnedConfigOptions(state, actualEntries, actualEntries.size > 0);
          }
        }
      }
      return [line];
    }
    if (key === undefined) return [line];
    if (this.timedOutSessionLoads.delete(key)) {
      this.opts.log?.(`acp-relay: dropped late response to timed-out session request ${String(msg.id)}`);
      return [];
    }
    const pendingMut = this.pendingSessionMutations.get(key);
    if (pendingMut) {
      this.pendingSessionMutations.delete(key);
      if (msg.error !== undefined) {
        const rpcName = pendingMut.kind === "set_model" ? "session/set_model" : "session/set_config_option";
        this.opts.log?.(`acp-relay: ${rpcName} rejected for session ${pendingMut.sessionId}; remembered choice unchanged`);
        return [line];
      }
      const state = this.getOrCreateSessionState(pendingMut.sessionId);
      if (pendingMut.kind === "set_model") {
        const actual = extractSessionModel(msg.result);
        state.modelRoute = { kind: "set_model" };
        if (actual !== undefined && actual !== pendingMut.modelId) {
          this.opts.log?.(
            `acp-relay: session/set_model read-back mismatch for session ${pendingMut.sessionId} (requested ${pendingMut.modelId}, got ${actual})`,
          );
          state.modelId = actual;
        } else {
          state.modelId = pendingMut.modelId;
        }
      } else {
        const actualEntries = extractSessionConfigOptionEntries(msg.result);
        const actualEntry = actualEntries.get(pendingMut.configId);
        const actual = actualEntry?.currentValue;
        const isModelOpt = isModelConfigOption(pendingMut.configId, actualEntry?.category);
        const isRecoverable = isRecoverableConfigOption(pendingMut.configId, actualEntry?.category);
        if (actual !== undefined && actual !== pendingMut.value) {
          this.opts.log?.(
            `acp-relay: session/set_config_option read-back mismatch for session ${pendingMut.sessionId} (${pendingMut.configId}: requested ${pendingMut.value}, got ${actual})`,
          );
        }
        // When the response returns the full `configOptions` list, refresh all recoverable options (e.g. changing
        // model can change valid effort levels) while never storing `mode` or permission options.
        if (actualEntries.size > 0) {
          this.applyReturnedConfigOptions(state, actualEntries, isModelOpt);
        }
        const effectiveVal = actual ?? pendingMut.value;
        if (isModelOpt) {
          state.modelId = effectiveVal;
          state.modelRoute = { kind: "set_config_option", configId: pendingMut.configId };
        } else if (isRecoverable) {
          state.configOptions.set(pendingMut.configId, effectiveVal);
        }
      }
      return [line];
    }
    const pendingLoad = this.pendingSessionLoads.get(key);
    const pendingResume = this.pendingSessionResumes.get(key);
    if (pendingLoad || pendingResume) {
      if (pendingLoad) {
        clearTimeout(pendingLoad.timer);
        this.pendingSessionLoads.delete(key);
      }
      if (pendingResume) this.pendingSessionResumes.delete(key);
      const entry = pendingResume ?? pendingLoad;
      if (entry && msg.error === undefined) {
        this.verifyResumeReadBack(entry.method, entry.sessionId, msg.result);
      }
      return [line];
    }
    const continueMappedKey = this.continueToPrompt.get(key);
    if (continueMappedKey !== undefined) this.continueToPrompt.delete(key);
    const busyMappedKey = continueMappedKey === undefined ? this.busyRetryToPrompt.get(key) : undefined;
    if (busyMappedKey !== undefined) this.busyRetryToPrompt.delete(key);
    const loopbackMappedKey = continueMappedKey === undefined && busyMappedKey === undefined ? this.loopbackRetryToPrompt.get(key) : undefined;
    if (loopbackMappedKey !== undefined) this.loopbackRetryToPrompt.delete(key);
    const promptKey = continueMappedKey ?? busyMappedKey ?? loopbackMappedKey ?? key;
    const isSyntheticRetry = continueMappedKey !== undefined || busyMappedKey !== undefined || loopbackMappedKey !== undefined;
    const prompt = this.prompts.get(promptKey);
    if (!prompt) return isSyntheticRetry ? [] : [line];
    const clientMsg = isSyntheticRetry ? { ...msg, id: prompt.id } : msg;
    const clientLine = isSyntheticRetry ? JSON.stringify(clientMsg) : line;

    const busyIsContinue = continueMappedKey !== undefined || (busyMappedKey !== undefined && prompt.turnBusyIsContinue === true);
    const busySourceLine =
      continueMappedKey !== undefined
        ? prompt.turnBusyRetryLine
        : busyMappedKey !== undefined
          ? prompt.turnBusyRetryLine ?? prompt.rawLine
          : prompt.rawLine;
    if (prompt.cancelled && clientMsg.error !== undefined && isTurnAgentBusyError(clientMsg.error)) {
      this.clearPromptBusyRetry(promptKey, prompt);
      this.prompts.delete(promptKey);
      if (!this.promptOpen(prompt.sessionId)) {
        this.dropPendingAsks(prompt.sessionId);
        this.dropActiveTools(prompt.sessionId);
      }
      this.clearHeldForPrompt(prompt.sessionId, promptKey);
      this.opts.log?.("acp-relay: suppressed turn.agent_busy error after prompt cancel; returning cancelled");
      const cancelledLine = JSON.stringify({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "cancelled" } });
      const receipts = await this.resolveSteerReceiptsAfterAnswer(promptKey, prompt, [cancelledLine]);
      return [...receipts, cancelledLine];
    }
    if (this.maybeRetryTurnBusy(clientMsg, prompt, promptKey, busySourceLine, busyIsContinue)) {
      return [];
    }

    const rawHeld = this.held.get(prompt.sessionId);
    const ownsHeld = rawHeld !== undefined && rawHeld.promptKey === promptKey;
    const held = ownsHeld ? rawHeld : undefined;
    if (ownsHeld) {
      this.held.delete(prompt.sessionId);
    }
    if (ownsHeld || rawHeld === undefined) {
      this.inMessage.delete(prompt.sessionId);
    }

    const turnFailedReason = prompt.cancelled
      ? undefined
      : extractTurnFailedNotice(held?.text ?? "") ?? prompt.turnFailedReason;
    if (this.maybeRetryLoopbackEconnrefused(clientMsg, prompt, promptKey, turnFailedReason)) {
      return [];
    }

    if (this.maybeRecoverMidstream400(clientMsg, prompt, promptKey, held?.text)) {
      const dropHeld = held !== undefined && (isSuppressedWarningLine(held.text) || mayBeMidstreamWarningMessage(held.text, true) || mayBeTurnFailedMessage(held.text, true));
      return held && !dropHeld ? held.lines : [];
    }

    this.clearPromptBusyRetry(promptKey, prompt);
    this.prompts.delete(promptKey);
    if (!this.promptOpen(prompt.sessionId)) {
      this.dropPendingAsks(prompt.sessionId);
      this.dropActiveTools(prompt.sessionId);
      this.held.delete(prompt.sessionId);
      this.inMessage.delete(prompt.sessionId);
    }
    this.suppressHeld = false;
    const answer = await this.answerPrompt(clientMsg, prompt, clientLine, held?.text, turnFailedReason);
    const receipts = await this.resolveSteerReceiptsAfterAnswer(promptKey, prompt, answer);
    // Held chunks are dropped when the turn is answered with a structured error that replaces them.
    const prefix = held && !this.suppressHeld ? held.lines : [];
    // Place steer receipts strictly before the final prompt response line (after any streamed notice/held chunks)
    // so T3 observes the deterministic receipt before running turn-end `requeueUnreadSteers`.
    if (receipts.length === 0) return [...prefix, ...answer];
    if (answer.length <= 1) return [...prefix, ...receipts, ...answer];
    return [...prefix, ...answer.slice(0, -1), ...receipts, answer[answer.length - 1]!];
  }

  private markRealOutput(sessionId: string, clearTurnFailed = false, countForSteer = true): void {
    let openOnSession = 0;
    for (const p of this.prompts.values()) {
      if (p.sessionId === sessionId) openOnSession++;
    }
    for (const [pk, p] of this.prompts) {
      if (p.sessionId === sessionId) {
        p.hadRealOutput = true;
        if (clearTurnFailed && !p.cancelled) p.turnFailedReason = undefined;
        const steer = this.pendingSteers.get(pk);
        if (steer && countForSteer && !p.cancelled && openOnSession === 1) steer.hadRealOutput = true;
      }
    }
  }

  /** Returns the promptKey of the active (non-cancelled) prompt on `sessionId`, if any. */
  private activePromptKey(sessionId: string): string | undefined {
    for (const [pk, p] of this.prompts) {
      if (p.sessionId === sessionId && !p.cancelled) return pk;
    }
    return undefined;
  }

  /** Clears held chunks and `inMessage` when they belong to `promptKey` or no prompt remains open on `sessionId`. */
  private clearHeldForPrompt(sessionId: string, promptKey: string): void {
    const held = this.held.get(sessionId);
    if (!this.promptOpen(sessionId)) {
      this.held.delete(sessionId);
      this.inMessage.delete(sessionId);
    } else if (held === undefined || held.promptKey === promptKey) {
      if (held !== undefined) this.held.delete(sessionId);
      this.inMessage.delete(sessionId);
    }
  }

  /**
   * Attributes a `[Turn failed: <reason>]` notice captured during a non-message update to the prompt that owned the
   * held notice, refusing to attribute it to a different or cancelled prompt after a steer.
   */
  private recordTurnFailedReason(sessionId: string, reason: string, ownerPromptKey?: string): void {
    if (ownerPromptKey === undefined) return;
    const p = this.prompts.get(ownerPromptKey);
    if (!p || p.sessionId !== sessionId || p.cancelled) return;
    p.turnFailedReason = reason;
  }

  /**
   * Retries a transient `turn.agent_busy` (`"another turn is already in progress"`) rejection on `session/prompt`
   * with bounded backoff across all ACP children whenever `toAgent` is wired. Uses a fresh internal request id
   * mapped back to `promptKey` while preserving the original prompt params.
   */
  private maybeRetryTurnBusy(
    msg: Json,
    prompt: Prompt,
    promptKey: string,
    sourceLine: string | undefined,
    isContinue: boolean,
  ): boolean {
    if (!this.opts.toAgent || prompt.cancelled || msg.error === undefined) return false;
    if (!isTurnAgentBusyError(msg.error)) return false;
    if (sourceLine === undefined) return false;
    const delays = this.opts.turnBusyRetryDelaysMs ?? DEFAULT_TURN_BUSY_RETRY_DELAYS_MS;
    const retries = prompt.turnBusyRetries ?? 0;
    if (retries >= delays.length) {
      if (retries > 0) this.opts.log?.(`acp-relay: turn.agent_busy persisted after ${retries} retries; failing turn`);
      return false;
    }
    let parsed: Json | undefined;
    try {
      parsed = obj(JSON.parse(sourceLine));
    } catch {
      return false;
    }
    if (!parsed) return false;
    const delayMs = Math.max(0, delays[retries]!);
    const attempt = retries + 1;
    prompt.turnBusyRetries = attempt;
    prompt.turnBusyRetryLine = sourceLine;
    prompt.turnBusyIsContinue = isContinue;
    if (prompt.turnBusyTimer !== undefined) {
      clearTimeout(prompt.turnBusyTimer);
      prompt.turnBusyTimer = undefined;
    }
    this.opts.log?.(`acp-relay: turn.agent_busy on session/prompt; retrying in ${delayMs}ms (attempt ${attempt}/${delays.length})`);
    prompt.turnBusyTimer = setTimeout(() => {
      prompt.turnBusyTimer = undefined;
      const current = this.prompts.get(promptKey);
      if (!current || current !== prompt || current.cancelled || !this.opts.toAgent) return;
      const retryId = `__ais_relay_busy_${++this.busyRetrySeq}`;
      const retryKey = idKey(retryId);
      if (retryKey === undefined) return;
      try {
        current.mark = this.opts.adapter?.promptStarting?.(current.sessionId);
      } catch {
        current.mark = undefined;
      }
      const steer = this.pendingSteers.get(promptKey);
      if (steer && !isContinue) steer.mark = current.mark;
      if (!isContinue) current.outputAtStart = this.output.get(current.sessionId) ?? 0;
      this.busyRetryToPrompt.set(retryKey, promptKey);
      this.opts.toAgent(JSON.stringify({ ...parsed, id: retryId }));
    }, delayMs);
    return true;
  }

  /**
   * Retries a transient loopback `ECONNREFUSED` failure (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`) on
   * `session/prompt` with bounded backoff across all ACP children whenever `toAgent` is wired and no real assistant
   * output has already been streamed to the client.
   */
  private maybeRetryLoopbackEconnrefused(
    msg: Json,
    prompt: Prompt,
    promptKey: string,
    turnFailedReason: string | undefined,
  ): boolean {
    if (!this.opts.toAgent || prompt.cancelled || prompt.hadRealOutput) return false;
    const sourceLine = prompt.rawLine;
    if (sourceLine === undefined) return false;
    let reason: string | undefined;
    if (turnFailedReason !== undefined && isLoopbackEconnrefused(turnFailedReason)) {
      reason = turnFailedReason;
    } else if (msg.error !== undefined) {
      const described = describeError(msg.error);
      const err = obj(msg.error);
      const errText = `${str(described?.message) ?? str(err?.message) ?? ""} ${errorDetail(err?.data) ?? ""}`.trim();
      if (isLoopbackEconnrefused(errText)) reason = errText;
    }
    if (reason === undefined) return false;
    const delays = this.opts.loopbackRetryDelaysMs ?? DEFAULT_LOOPBACK_RETRY_DELAYS_MS;
    const retries = prompt.loopbackRetries ?? 0;
    if (retries >= delays.length) {
      if (retries > 0) this.opts.log?.(`acp-relay: loopback ECONNREFUSED persisted after ${retries} retries; failing turn`);
      return false;
    }
    let parsed: Json | undefined;
    try {
      parsed = obj(JSON.parse(sourceLine));
    } catch {
      return false;
    }
    if (!parsed) return false;
    const delayMs = Math.max(0, delays[retries]!);
    const attempt = retries + 1;
    prompt.loopbackRetries = attempt;
    prompt.loopbackPendingError = { msgError: msg.error, reason };
    prompt.turnFailedReason = undefined;
    if (prompt.loopbackTimer !== undefined) {
      clearTimeout(prompt.loopbackTimer);
      prompt.loopbackTimer = undefined;
    }
    this.opts.log?.(`acp-relay: transient loopback ECONNREFUSED on session/prompt; retrying in ${delayMs}ms (attempt ${attempt}/${delays.length})`);
    prompt.loopbackTimer = setTimeout(() => {
      prompt.loopbackTimer = undefined;
      const current = this.prompts.get(promptKey);
      if (!current || current !== prompt || current.cancelled || !this.opts.toAgent) return;
      if (current.hadRealOutput) {
        const pending = current.loopbackPendingError;
        this.clearPromptBusyRetry(promptKey, current);
        this.prompts.delete(promptKey);
        if (!this.promptOpen(current.sessionId)) {
          this.dropPendingAsks(current.sessionId);
          this.dropActiveTools(current.sessionId);
        }
        this.clearHeldForPrompt(current.sessionId, promptKey);
        const turnFailedReason = pending?.reason;
        let errPayload: unknown;
        if (pending?.msgError !== undefined) {
          const resolved = this.resolvePromptError(pending.msgError, current.sessionId, turnFailedReason);
          if (resolved.limitText !== undefined) {
            this.limitFailure(current.sessionId, resolved.limitText, undefined, resolved.limitCode);
            void this.opts.limit?.flushSession(current.sessionId);
          }
          errPayload = resolved.error;
        } else {
          const reason = turnFailedReason ?? "Loopback ECONNREFUSED";
          const code = extractErrorCode(reason) ?? "ECONNREFUSED";
          errPayload = {
            code: TURN_FAILED_CODE,
            message: redactText(reason, MESSAGE_MAX),
            data: { source: ERROR_SOURCE, code, retryable: true },
          };
          this.limitFailure(current.sessionId, reason, undefined, code);
          void this.opts.limit?.flushSession(current.sessionId);
        }
        const steer = this.pendingSteers.get(promptKey);
        this.recordSupersededForReserveSync(promptKey, current);
        if (steer) this.pendingSteers.delete(promptKey);
        for (const receipt of this.flushPendingSteersOnLastPromptSettledSync(current.sessionId)) {
          this.emitToClient(receipt);
        }
        if (steer && this.opts.emitSteerReceipts !== false) {
          const errObj = obj(errPayload);
          const dataCode = str(obj(errObj?.data)?.code);
          const errorCode = dataCode ?? (typeof errObj?.code === "number" ? errObj.code : undefined);
          this.emitToClient(
            this.formatSteerReceipt(steer, {
              state: "rejected",
              evidenceSource: "rpc_response",
              reason: "rpc_error",
              ...(errorCode !== undefined ? { errorCode } : {}),
            }),
          );
        }
        this.emitToClient(JSON.stringify({ jsonrpc: "2.0", id: current.id, error: errPayload }));
        this.opts.log?.("acp-relay: cancelled pending loopback ECONNREFUSED retry because real output arrived during backoff; returning original error");
        return;
      }
      current.loopbackPendingError = undefined;
      const retryId = `__ais_relay_loopback_${++this.loopbackRetrySeq}`;
      const retryKey = idKey(retryId);
      if (retryKey === undefined) return;
      try {
        current.mark = this.opts.adapter?.promptStarting?.(current.sessionId);
      } catch {
        current.mark = undefined;
      }
      const steer = this.pendingSteers.get(promptKey);
      if (steer) steer.mark = current.mark;
      current.outputAtStart = this.output.get(current.sessionId) ?? 0;
      current.hadRealOutput = undefined;
      this.loopbackRetryToPrompt.set(retryKey, promptKey);
      this.opts.toAgent(JSON.stringify({ ...parsed, id: retryId }));
    }, delayMs);
    return true;
  }

  /**
   * Recovers in-place from transient mid-stream failures after the turn already produced model output or tool calls:
   * Google's generic `INVALID_ARGUMENT (code 400)` and `agy`'s transient network-issue disconnect warning.
   * Re-prompts `"continue"` on the same session within the retry bound.
   * Handles both JSON-RPC errors and `agy`'s `end_turn` preceded by a standalone warning chunk.
   */
  private maybeRecoverMidstream400(msg: Json, prompt: Prompt, promptKey: string, heldText?: string): boolean {
    if (!this.opts.recoverMidstreamInvalidArgument || !this.opts.toAgent || prompt.cancelled) return false;
    if (!prompt.hadRealOutput) return false;
    let kind: "invalid_argument" | "network_issue" | undefined;
    if (msg.error !== undefined) {
      const described = describeError(msg.error);
      const err = obj(msg.error);
      const errText = `${str(described?.message) ?? str(err?.message) ?? ""} ${errorDetail(err?.data) ?? ""}`.trim();
      if (isGenericMidstreamInvalidArgument(errText)) kind = "invalid_argument";
      else if (isTransientNetworkIssueError(errText)) kind = "network_issue";
    } else if (obj(msg.result)?.stopReason === "end_turn" && heldText !== undefined) {
      if (isInvalidArgWarningLine(heldText)) kind = "invalid_argument";
      else if (isNetworkIssueWarningLine(heldText)) kind = "network_issue";
    }
    if (kind === undefined) return false;
    const label = kind === "network_issue" ? "transient network issue" : "INVALID_ARGUMENT (code 400)";
    const maxRetries = this.opts.maxMidstreamInvalidArgumentRetries ?? MAX_MIDSTREAM_INVALID_ARGUMENT_RETRIES;
    const retries = prompt.midstream400Retries ?? 0;
    if (retries >= maxRetries) {
      this.opts.log?.(`acp-relay: mid-stream ${label} persisted after ${retries} retries; failing turn`);
      return false;
    }
    prompt.midstream400Retries = retries + 1;
    const retryId = `__ais_relay_continue_${++this.continueSeq}`;
    const retryKey = idKey(retryId);
    if (retryKey === undefined) return false;
    const continueLine = JSON.stringify({
      jsonrpc: "2.0",
      id: retryId,
      method: "session/prompt",
      params: { sessionId: prompt.sessionId, prompt: [{ type: "text", text: "continue" }] },
    });
    this.continueToPrompt.set(retryKey, promptKey);
    prompt.turnBusyRetryLine = continueLine;
    prompt.turnBusyIsContinue = true;
    this.messageTail.delete(prompt.sessionId);
    this.opts.log?.(`acp-relay: mid-stream ${label} after model output; retrying in-place with "continue" (attempt ${prompt.midstream400Retries}/${maxRetries})`);
    this.opts.toAgent(continueLine);
    return true;
  }

  /**
   * Holds back `agent_message_chunk` lines while they may still be a gateway usage-limit sentence (`limitInMessage`),
   * `agy`'s standalone `⚠` warning line (`recoverMidstreamInvalidArgument`), or a standalone `[Turn failed: <reason>]`
   * notice emitted by `zcode-acp-server` / ACP children, so recovered or converted notices never leak into the client's
   * chat UI. Other text is released at once, in order.
   */
  private holdLimitChunks(sessionId: string | undefined, kind: unknown, params: Json | undefined, line: string): string[] {
    if (sessionId === undefined || !this.promptOpen(sessionId)) return [line];
    const checkLimit = Boolean(this.opts.limitInMessage);
    const checkInvalidArg = Boolean(this.opts.recoverMidstreamInvalidArgument);
    const held = this.held.get(sessionId);
    if (kind !== "agent_message_chunk") {
      // Any other update ends the message: if what was held is a standalone [Turn failed: ...] notice, record it on the
      // prompt that owned the held chunks (skipping cancelled/steered prompts).
      this.held.delete(sessionId);
      this.inMessage.delete(sessionId);
      if (held) {
        const reason = extractTurnFailedNotice(held.text);
        if (reason !== undefined) {
          // Only a new tool_call represents genuine recovery that clears a held notice;
          // tool_call_update (e.g. status: "failed"), agent_thought_chunk, usage_update, etc. must preserve it.
          if (kind !== "tool_call") {
            this.recordTurnFailedReason(sessionId, reason, held.promptKey);
          }
          return [line];
        }
        return [...held.lines, line];
      }
      return [line];
    }
    const chunk = obj(obj(params?.update)?.content)?.text;
    if (typeof chunk !== "string") return held ? [...held.lines, line] : [line];
    const currentKey = this.activePromptKey(sessionId);
    let prefixLines: string[] = [];
    let activeHeld = held;
    if (activeHeld && activeHeld.promptKey !== currentKey) {
      // A steer switched the active prompt while chunks were held: do not merge or attribute old prompt's held text.
      this.held.delete(sessionId);
      this.inMessage.delete(sessionId);
      const oldReason = extractTurnFailedNotice(activeHeld.text);
      if (oldReason !== undefined) {
        this.recordTurnFailedReason(sessionId, oldReason, activeHeld.promptKey);
      } else {
        prefixLines = activeHeld.lines;
      }
      activeHeld = undefined;
    }
    const shouldHold = (text: string, midMessage: boolean): boolean =>
      mayBeTurnFailedMessage(text, midMessage) ||
      (!midMessage && checkLimit && mayBeLimitMessage(text)) ||
      (checkInvalidArg && mayBeMidstreamWarningMessage(text, midMessage));
    if (activeHeld) {
      activeHeld.lines.push(line);
      activeHeld.text += chunk;
      const midMessage = this.inMessage.has(sessionId);
      const maxHold = mayBeTurnFailedMessage(activeHeld.text, midMessage) ? TURN_FAILED_HOLD_MAX : HOLD_MAX;
      if (activeHeld.lines.length <= maxHold && shouldHold(activeHeld.text, midMessage)) return prefixLines;
      this.held.delete(sessionId);
      this.inMessage.add(sessionId);
      return [...prefixLines, ...activeHeld.lines];
    }
    const midMessage = this.inMessage.has(sessionId);
    if (shouldHold(chunk, midMessage)) {
      this.held.set(sessionId, { lines: [line], text: chunk, promptKey: currentKey });
      return prefixLines;
    }
    this.inMessage.add(sessionId);
    return [...prefixLines, line];
  }

  /** The lines held back for every session: the process writes them when the agent ends, before it answers the open prompts. */
  takeHeldLines(): string[] {
    const out = [...this.held.values()].flatMap((h) => h.lines);
    this.held.clear();
    return out;
  }

  /** The failure the agent's own records hold for this turn (the adapter), or undefined. Never throws. */
  private async loggedFailure(prompt: Prompt): Promise<TurnFailure | undefined> {
    try {
      const outcome = await this.opts.adapter?.turnOutcome?.(prompt.sessionId, prompt.mark, true);
      return outcome !== undefined && outcome !== "ok" ? outcome : undefined;
    } catch {
      return undefined;
    }
  }

  /** Only the typed refusal crosses ACP. T3 owns user feedback and recovery. */
  private quotaRefusal(msg: Json, prompt: Prompt, reason: string, stamp?: string): string[] {
    const now = this.now();
    const reset = resetFromText(reason, now) ?? (stamp ? resetFromText(`Resets at ${stamp}`, now) : undefined);
    this.suppressHeld = true;
    const result = obj(msg.result);
    const quota = { sessionId: prompt.sessionId, resetAt: reset?.toISOString() };
    return [JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {
      ...result, stopReason: "refusal", _meta: { ...obj(result?._meta), "ais/usage_limit": quota },
    } })];
  }

  /**
   * Resolves a JSON-RPC prompt error together with any captured `[Turn failed: ...]` notice reason using the same
   * promotion / append / `describeError` rules for both `answerPrompt` and loopback backoff aborts.
   */
  private resolvePromptError(
    msgError: unknown,
    _sessionId: string,
    turnFailedReason: string | undefined,
  ): {
    error: unknown;
    described: boolean;
    suppressHeld: boolean;
    logMessage?: string;
    limitText?: string;
    limitCode?: string;
  } {
    const described = describeError(msgError);
    const err = obj(msgError);
    const errMessage = str(err?.message) ?? "";
    const baseMessage = str(described?.message) ?? errMessage;
    const errText = `${baseMessage} ${errorDetail(err?.data) ?? ""}`.trim();
    const data = obj(err?.data);
    if (turnFailedReason !== undefined) {
      if (baseMessage === "" || GENERIC_MESSAGE.test(baseMessage)) {
        const retryable = isLoopbackEconnrefused(turnFailedReason);
        const code = extractErrorCode(turnFailedReason) ?? "turn_failed";
        const promotedData = { ...data, source: ERROR_SOURCE, code, retryable };
        return {
          error: { code: TURN_FAILED_CODE, message: redactText(turnFailedReason, MESSAGE_MAX), data: promotedData },
          described: true,
          suppressHeld: true,
          logMessage: `acp-relay: promoted Turn failed notice into prompt error (${redactText(code, 64)})`,
          limitText: turnFailedReason,
          limitCode: code,
        };
      }
      if (errText.includes(turnFailedReason)) {
        return {
          error: described ?? msgError,
          described: described !== undefined,
          suppressHeld: true,
          limitText: errText,
          limitCode: err?.code !== undefined ? String(err.code) : undefined,
        };
      }
      const retryable = isLoopbackEconnrefused(turnFailedReason);
      const code = extractErrorCode(turnFailedReason);
      const combinedMsg = redactText(`${baseMessage}: ${turnFailedReason}`, MESSAGE_MAX);
      const mergedData = {
        ...data,
        ...(code !== undefined && data?.code === undefined ? { code } : {}),
        ...(data?.retryable === undefined ? { retryable } : {}),
      };
      return {
        error: { ...err, code: described?.code ?? err?.code ?? TURN_FAILED_CODE, message: combinedMsg, data: mergedData },
        described: true,
        suppressHeld: true,
        logMessage: `acp-relay: appended Turn failed notice reason to prompt error${code !== undefined ? ` (${redactText(code, 64)})` : ""}`,
        limitText: combinedMsg,
        limitCode: err?.code !== undefined ? String(err.code) : undefined,
      };
    }
    return {
      error: described ?? msgError,
      described: described !== undefined,
      suppressHeld: false,
      limitText: errText,
      limitCode: err?.code !== undefined ? String(err.code) : undefined,
    };
  }

  private async answerPrompt(msg: Json, prompt: Prompt, line: string, heldText?: string, turnFailedReason?: string): Promise<string[]> {
    const hadOutput = (this.output.get(prompt.sessionId) ?? 0) > prompt.outputAtStart;
    if (!this.promptOpen(prompt.sessionId)) this.output.delete(prompt.sessionId);
    if (hadOutput) this.busyAlone.delete(prompt.sessionId);

    const nativeQuota = this.opts.adapter?.nativeQuotaRefusal && !prompt.cancelled;
    if (msg.error !== undefined) {
      const err = obj(msg.error);
      const data = obj(err?.data);
      const described = describeError(msg.error);
      const baseMessage = str(described?.message) ?? str(err?.message) ?? "";
      const errText = `${baseMessage} ${errorDetail(err?.data) ?? ""}`.trim();
      if (nativeQuota && turnFailedReason === undefined && (data?.code === "usage_limit" || isLimitFailure({ text: errText, code: String(err?.code) }))) {
        return this.quotaRefusal(msg, prompt, errText, str(data?.resetAt));
      }
      const effectiveReason = prompt.cancelled ? undefined : turnFailedReason;
      const resolved = this.resolvePromptError(msg.error, prompt.sessionId, effectiveReason);
      if (resolved.suppressHeld) this.suppressHeld = true;
      if (effectiveReason !== undefined && resolved.logMessage !== undefined) {
        this.limitFailure(prompt.sessionId, resolved.limitText ?? errText, undefined, resolved.limitCode);
        await this.opts.limit?.flushSession(prompt.sessionId);
        this.opts.log?.(resolved.logMessage);
        return [JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: resolved.error })];
      }
      if (nativeQuota && (data?.code === "usage_limit" || isLimitFailure({ text: errText, code: String(err?.code) }))) {
        return this.quotaRefusal(msg, prompt, errText, str(data?.resetAt));
      }
      this.limitFailure(prompt.sessionId, errText, undefined, err?.code !== undefined ? String(err.code) : undefined);
      await this.opts.limit?.flushSession(prompt.sessionId);
      if (!resolved.described) return [line];
      this.opts.log?.(`acp-relay: prompt error given its reason (code ${String(obj(resolved.error)?.code)})`);
      return [JSON.stringify({ ...msg, error: resolved.error })];
    }
    const tail = this.messageTail.get(prompt.sessionId);
    if (!this.promptOpen(prompt.sessionId)) this.messageTail.delete(prompt.sessionId);
    if (nativeQuota && obj(msg.result)?.stopReason === "refusal") {
      const logged = await this.loggedFailure(prompt);
      return this.quotaRefusal(msg, prompt, logged?.message ?? AGY_QUOTA_TEXT, logged?.resetAt);
    }
    if (obj(msg.result)?.stopReason !== "end_turn") {
      await this.opts.limit?.flushSession(prompt.sessionId);
      // Keep held notice visible when returning a non-error, non-end_turn stopReason (e.g. refusal) without promoting.
      if (turnFailedReason !== undefined && !prompt.cancelled && heldText === undefined) {
        const noticeLine = JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: prompt.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `[Turn failed: ${redactText(turnFailedReason, MESSAGE_MAX)}]` } },
          },
        });
        return [noticeLine, line];
      }
      return [line];
    }
    if (turnFailedReason !== undefined) {
      this.suppressHeld = true;
      if (!prompt.cancelled) {
        const retryable = isLoopbackEconnrefused(turnFailedReason);
        const code = extractErrorCode(turnFailedReason) ?? "turn_failed";
        const data = { source: ERROR_SOURCE, code, retryable };
        this.limitFailure(prompt.sessionId, turnFailedReason, undefined, code);
        await this.opts.limit?.flushSession(prompt.sessionId);
        this.opts.log?.(`acp-relay: Turn failed notice shown as final message; reported as error (${redactText(code, 64)})`);
        return [JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: TURN_FAILED_CODE, message: redactText(turnFailedReason, MESSAGE_MAX), data } })];
      }
    }

    const strippedQuota = heldText !== undefined && AGY_QUOTA_LINE.test(heldText);
    // agy keeps the gateway's own 429 text (with its reset) only in its session log, not in the chat (agy-turn.ts).
    const logged = strippedQuota && !prompt.cancelled ? await this.loggedFailure(prompt) : undefined;
    const limitText = prompt.cancelled ? undefined : strippedQuota ? logged?.message ?? AGY_QUOTA_TEXT : this.opts.limitInMessage ? limitTextAtEnd(tail) : undefined;
    if (limitText !== undefined) {
      if (nativeQuota) return this.quotaRefusal(msg, prompt, limitText, logged?.resetAt);
      const nowMs = this.now();
      const reset = resetFromText(limitText, nowMs) ?? (logged?.resetAt !== undefined ? resetFromText(`Resets at ${logged.resetAt}`, nowMs) : undefined);
      const resetAt = reset?.toISOString();
      const failureText = !strippedQuota || /\bResets at \d{4}-/.test(limitText)
        ? limitText
        : `${limitText} ${resetAt === undefined ? "Reset time is unavailable." : `Resets at ${resetAt}.`}`;
      this.limitFailure(prompt.sessionId, failureText, 429, USAGE_LIMIT_RPC_CODE);
      await this.opts.limit?.flushSession(prompt.sessionId);
      this.suppressHeld = true;
      this.opts.log?.("acp-relay: a usage limit shown as the final message, the turn is reported as an error");
      const data = { source: ERROR_SOURCE, code: "usage_limit", status: 429, retryable: true, ...(resetAt !== undefined ? { resetAt } : {}) };
      return [JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: TURN_FAILED_CODE, message: redactText(failureText, MESSAGE_MAX), data } })];
    }

    if (this.opts.recoverMidstreamInvalidArgument && !prompt.cancelled && heldText !== undefined) {
      if (isInvalidArgWarningLine(heldText)) {
        this.suppressHeld = true;
        this.opts.log?.("acp-relay: invalid-argument warning shown as the final message, the turn is reported as an error");
        const data = { source: ERROR_SOURCE, code: "invalid_argument", status: 400 };
        return [JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: TURN_FAILED_CODE, message: INVALID_ARG_FULL_TEXT, data } })];
      }
      if (isNetworkIssueWarningLine(heldText)) {
        this.suppressHeld = true;
        this.opts.log?.("acp-relay: network-issue warning shown as the final message, the turn is reported as an error");
        const data = { source: ERROR_SOURCE, code: "network_issue", retryable: true };
        return [JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: TURN_FAILED_CODE, message: NETWORK_ISSUE_TEXT, data } })];
      }
    }

    let outcome: TurnOutcome;
    try {
      outcome = await this.opts.adapter?.turnOutcome?.(prompt.sessionId, prompt.mark);
    } catch {
      outcome = undefined;
    }
    if (outcome === "ok") {
      this.opts.limit?.onSuccess(prompt.sessionId);
      return [line];
    }
    const failure = outcome;
    if (failure) {
      if (nativeQuota && (failure.status === 429 || failure.code === "RESOURCE_EXHAUSTED" || isLimitFailure({ text: failure.message }))) {
        return this.quotaRefusal(msg, prompt, failure.message, failure.resetAt);
      }
      this.limitFailure(prompt.sessionId, failure.message, failure.status, failure.code);
      await this.opts.limit?.flushSession(prompt.sessionId);
      this.opts.log?.(`acp-relay: failed turn reported as an error (${failure.code ?? "no code"}${failure.status !== undefined ? `, HTTP ${failure.status}` : ""})`);
      const data = { source: ERROR_SOURCE, ...(failure.code !== undefined ? { code: failure.code } : {}), ...(failure.status !== undefined ? { status: failure.status } : {}), ...(failure.retryable !== undefined ? { retryable: failure.retryable } : {}), ...(failure.resetAt !== undefined ? { resetAt: failure.resetAt } : {}) };
      return [JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: TURN_FAILED_CODE, message: failureMessage(failure), data } })];
    }
    if (!hadOutput && prompt.cancelled) {
      this.opts.log?.("acp-relay: empty turn ended by a client cancel or steer, no notice added");
      return [line];
    }
    if (!hadOutput) {
      const busy = this.busyAlone.has(prompt.sessionId);
      this.opts.log?.(busy ? "acp-relay: empty turn while the agent is busy on its own, notice added" : "acp-relay: empty turn, notice added");
      const text = busy ? BUSY_TURN_NOTICE : EMPTY_TURN_NOTICE;
      const notice = { jsonrpc: "2.0", method: "session/update", params: { sessionId: prompt.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } };
      return [JSON.stringify(notice), line];
    }
    this.opts.limit?.onSuccess(prompt.sessionId);
    return [line];
  }

  /** A permission request from the agent: to the client inside a prompt, answered here outside one. */
  private permissionRequest(msg: Json, line: string): string[] {
    const params = obj(msg.params);
    const sessionId = str(params?.sessionId);
    const key = idKey(msg.id);
    if (sessionId === undefined || key === undefined) return [line];
    const kinds = optionKinds(params);
    if (this.promptOpen(sessionId) || !this.opts.toAgent || this.opts.answerIdlePermissions === false) {
      this.asked.set(key, { sessionId, kinds, at: this.now() });
      this.trackAsk(msg, "permission", sessionId);
      return [line];
    }
    const want = this.autoAnswer.get(sessionId);
    const optionId = want ? [...kinds].find(([, k]) => k === want)?.[0] ?? [...kinds].find(([, k]) => k.startsWith("allow"))?.[0] : undefined;
    const outcome = optionId !== undefined ? { outcome: "selected", optionId } : { outcome: "cancelled" };
    this.opts.log?.(
      optionId !== undefined
        ? `acp-relay: permission asked with no prompt open, approved as the client approves this session (${want})`
        : "acp-relay: permission asked with no prompt open, nobody can answer: cancelled",
    );
    this.opts.toAgent(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome } }));
    return [];
  }

  /** The client's answer to a permission request: notes whether this session's mode approves by itself. */
  private notePermissionAnswer(line: string): void {
    let msg: Json | undefined;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      return;
    }
    if (!msg || msg.method !== undefined) return;
    const key = idKey(msg.id);
    const asked = key !== undefined ? this.asked.get(key) : undefined;
    if (key === undefined || !asked) return;
    this.asked.delete(key);
    const outcome = obj(obj(msg.result)?.outcome);
    const optionId = str(outcome?.optionId);
    const kind = outcome?.outcome === "selected" && optionId !== undefined ? asked.kinds.get(optionId) : undefined;
    const quick = this.now() - asked.at <= AUTO_ANSWER_MS;
    this.autoAnswer.set(asked.sessionId, kind !== undefined && kind.startsWith("allow") && quick ? kind : null);
  }
}
