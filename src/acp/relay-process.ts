/**
 * Runs an ACP agent behind the relay (relay.ts): this process takes the agent's place for the client, starts the real
 * agent and passes both directions line by line (ACP is newline-delimited JSON-RPC on stdin and stdout).
 *
 * - Client to agent: whole lines, in order. A complete line is shown to the relay before it is passed, so the relay can
 *   note where the agent's records stand before the agent sees the prompt. A line the relay does not change keeps its
 *   exact bytes (CRLF and invalid UTF-8 included); only the client's answer to a rewritten question form is replaced.
 * - Agent to client: one line at a time, in order. An unchanged line keeps its bytes. Each write is waited for, so
 *   nothing is still pending when this process ends (Bun drops pending stdout at `process.exit`).
 * - stderr is the agent's own: it goes on to this process's stderr unchanged, and a short tail is kept. Signals go to the
 *   agent's process group; this process ends with the agent's exit code.
 * - The agent runs in its own process group (`detached`), so a signal reaches what it started too (an MCP server, a shell
 *   script's child). If this process is killed without a chance to forward (SIGKILL), the agent sees its stdin close and
 *   ends by itself, and the scope the relay runs in (a systemd scope stop) still kills the whole group. Nothing in this
 *   process can handle SIGKILL, so that scope stop is the only backstop for a relay that is killed.
 * - After the agent's `exit` (and the short stdout drain) the relay sends SIGTERM to the agent's process group, on every exit
 *   path, so a helper the agent left behind (an MCP server that holds stdout) does not outlive the relay.
 * - When the agent ends (an exit code, a signal, or no end after a signal sent to this process) while a `session/prompt`
 *   is still open, each open request gets one JSON-RPC error that says why. Without it the client sees only a closed
 *   stream and shows its default text ("Provider turn failed."). A prompt the agent answered is never answered twice.
 *   The relay acts on the agent's `exit`, not on the close of all its streams: a process the agent started can keep
 *   stdout or stderr open for a long time. After `exit` it waits up to STDOUT_DRAIN_MS for the rest of stdout, never for
 *   stderr.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { basename } from "node:path";
import { redactText } from "../gateway/upstream-error.ts";
import { kimiAdapter, kimiHome } from "./kimi-turn.ts";
import { LimitSnoozer } from "./limit-snooze.ts";
import { agyAdapter, agyLogRoots } from "./agy-turn.ts";
import { AcpRelay, extractSessionConfigOptionEntries, extractSessionModel, extractSessionModelInfo, isPendingSessionId, isRecoverableConfigOption, KEEPALIVE_INTERVAL_MS, TURN_FAILED_CODE, type RelayAdapter, type RelayOptions } from "./relay.ts";

export { KEEPALIVE_INTERVAL_MS };

/** How often the in-turn limit watch reads the agent's log while a prompt is open. */
export const IN_TURN_WATCH_MS = 3000;
/** Brief settle delay after cancelling orphaned asks before sending the steering `session/prompt`. */
export const ORPHAN_CANCEL_SETTLE_MS = 150;
/** Maximum in-place respawns on unexpected exit 0 within `RESTART_WINDOW_MS`. */
export const MAX_UNEXPECTED_RESTARTS = 3;
/** Rolling window for counting unexpected exit-0 restarts. */
export const RESTART_WINDOW_MS = 60_000;
/** Initial backoff before respawning an agent that exited 0 unexpectedly (doubles per recent attempt). */
export const RESTART_BACKOFF_MS = 100;
/** Maximum time to wait for `initialize` + `authenticate` + `session/load` during in-place recovery. */
export const RECOVERY_TIMEOUT_MS = 15_000;
/** Default maximum byte length of a single line buffered by `LineSplitter` (40 MiB). */
export const MAX_LINE_BYTES = 40 * 1024 * 1024;
/** Default queued-byte high watermark at which child stdout is paused (4 MiB). */
export const STDOUT_HIGH_WATERMARK_BYTES = 4 * 1024 * 1024;
/** Default queued-byte low watermark below which paused child stdout is resumed (1 MiB). */
export const STDOUT_LOW_WATERMARK_BYTES = 1 * 1024 * 1024;

/** Minimal readable stream surface needed for stdout backpressure control. */
export interface PausableReadable {
  pause(): unknown;
  resume(): unknown;
  readonly destroyed?: boolean;
  readonly readableEnded?: boolean;
}

/**
 * Tracks queued stdout bytes in the async processing chain and applies high/low watermark
 * pause/resume backpressure to the child's stdout stream.
 */
export class StdoutBackpressure {
  private _queuedBytes = 0;
  private _paused = false;
  readonly highWatermarkBytes: number;
  readonly lowWatermarkBytes: number;
  private readonly onStateChange?: (paused: boolean, queuedBytes: number) => void;

  constructor(
    highWatermarkBytes: number = STDOUT_HIGH_WATERMARK_BYTES,
    lowWatermarkBytes: number = Math.min(STDOUT_LOW_WATERMARK_BYTES, highWatermarkBytes),
    onStateChange?: (paused: boolean, queuedBytes: number) => void,
  ) {
    if (!Number.isFinite(highWatermarkBytes) || highWatermarkBytes <= 0) {
      throw new RangeError(`highWatermarkBytes must be a positive finite number (got ${highWatermarkBytes})`);
    }
    if (!Number.isFinite(lowWatermarkBytes) || lowWatermarkBytes < 0 || lowWatermarkBytes > highWatermarkBytes) {
      throw new RangeError(`lowWatermarkBytes must be between 0 and highWatermarkBytes (${highWatermarkBytes}), got ${lowWatermarkBytes}`);
    }
    this.highWatermarkBytes = Math.floor(highWatermarkBytes);
    this.lowWatermarkBytes = Math.floor(lowWatermarkBytes);
    this.onStateChange = onStateChange;
  }

  get queuedBytes(): number {
    return this._queuedBytes;
  }

  get paused(): boolean {
    return this._paused;
  }

  /** Records `bytes` entering the processing queue and pauses `stream` if above the high watermark. */
  add(bytes: number, stream: PausableReadable | undefined, ended: boolean): void {
    if (bytes <= 0) return;
    this._queuedBytes += bytes;
    if (!this._paused && this._queuedBytes > this.highWatermarkBytes && stream && !ended && !stream.destroyed && !stream.readableEnded) {
      this._paused = true;
      stream.pause();
      this.onStateChange?.(true, this._queuedBytes);
    }
  }

  /** Releases `bytes` after processing finishes and resumes `stream` once below the low watermark. */
  release(bytes: number, stream: PausableReadable | undefined, ended: boolean): void {
    if (bytes <= 0) return;
    this._queuedBytes = Math.max(0, this._queuedBytes - bytes);
    if (!this._paused || this._queuedBytes >= this.lowWatermarkBytes) return;
    this._paused = false;
    if (stream && !ended && !stream.destroyed && !stream.readableEnded) {
      stream.resume();
      this.onStateChange?.(false, this._queuedBytes);
    }
  }

  /** Clears pause state (for example on child respawn or stream end). */
  resetPause(): void {
    this._paused = false;
  }
}

/** Splits a byte stream into lines, keeping each line's bytes, up to `maxLineBytes` per line. */
export class LineSplitter {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private discarding = false;
  private _overflowCount = 0;
  readonly maxLineBytes: number;
  private readonly onOverflow?: (observedBytes: number, maxLineBytes: number) => void;

  constructor(maxLineBytes: number = MAX_LINE_BYTES, onOverflow?: (observedBytes: number, maxLineBytes: number) => void) {
    if (!Number.isFinite(maxLineBytes) || maxLineBytes <= 0) {
      throw new RangeError(`maxLineBytes must be a positive finite number (got ${maxLineBytes})`);
    }
    this.maxLineBytes = Math.floor(maxLineBytes);
    this.onOverflow = onOverflow;
  }

  get overflowCount(): number {
    return this._overflowCount;
  }

  /** The complete lines in `chunk` (with what was left before it), without their newline. */
  push(chunk: Buffer): Buffer[] {
    const out: Buffer[] = [];
    let start = 0;
    for (let nl = chunk.indexOf(0x0a, start); nl !== -1; nl = chunk.indexOf(0x0a, start)) {
      if (this.discarding) {
        this.discarding = false;
        start = nl + 1;
        continue;
      }
      const partLen = nl - start;
      const totalLen = this.pendingBytes + partLen;
      if (totalLen > this.maxLineBytes) {
        this.pending = [];
        this.pendingBytes = 0;
        this._overflowCount += 1;
        this.onOverflow?.(totalLen, this.maxLineBytes);
        start = nl + 1;
        continue;
      }
      const part = chunk.subarray(start, nl);
      out.push(this.pending.length > 0 ? Buffer.concat([...this.pending, part]) : part);
      this.pending = [];
      this.pendingBytes = 0;
      start = nl + 1;
    }
    if (start < chunk.length && !this.discarding) {
      const tailLen = chunk.length - start;
      const totalLen = this.pendingBytes + tailLen;
      if (totalLen > this.maxLineBytes) {
        this.pending = [];
        this.pendingBytes = 0;
        this.discarding = true;
        this._overflowCount += 1;
        this.onOverflow?.(totalLen, this.maxLineBytes);
      } else {
        this.pending.push(chunk.subarray(start));
        this.pendingBytes = totalLen;
      }
    }
    return out;
  }
  /** Whether part of a line is waiting for its newline. */
  midLine(): boolean {
    return this.pending.length > 0 || this.discarding;
  }
  /** What is left after the last newline. */
  rest(): Buffer {
    if (this.discarding) {
      this.discarding = false;
      this.pending = [];
      this.pendingBytes = 0;
      return Buffer.alloc(0);
    }
    const rest = Buffer.concat(this.pending);
    this.pending = [];
    this.pendingBytes = 0;
    return rest;
  }
}

/** The adapter for a registry agent id; agents without one get the protocol rules only. */
export function adapterFor(agentId: string, env: Record<string, string | undefined> = process.env, args: readonly string[] = []): RelayAdapter | undefined {
  if (agentId === "kimi-code") return kimiAdapter(kimiHome(env));
  if (agentId === "agy") return agyAdapter(agyLogRoots(args, env));
  return undefined;
}

/** The longest message the relay puts in an error it sends for an open prompt. */
export const END_MESSAGE_MAX = 4096;
/** How long the agent gets to end after a signal reached this process, before it is stopped and the prompts get their answer. */
export const SIGNAL_GRACE_MS = 3000;
/** How long the relay waits for the rest of the agent's stdout after the agent process ended. */
export const STDOUT_DRAIN_MS = 500;
/** How much of the agent's last stderr output is kept for the error message. */
const STDERR_KEEP = 4000;

export interface AgentEnd {
  agent: string;
  /** The exit code, when the agent ended by itself. */
  code: number | null;
  /** The signal that ended the agent, when it ended by one. */
  signal: NodeJS.Signals | null;
  /** The first signal this process received, when it did. */
  relaySignal?: NodeJS.Signals;
  /** The agent did not finish in `graceMs` after that signal and was stopped by the relay. */
  timedOut?: { graceMs: number };
  /** The agent process ended, but its stdout stayed open for `drainMs` after that, so the relay stopped waiting for it. */
  outputOpen?: { drainMs: number };
  /** The agent could not start. */
  startError?: string;
  /** The last agent stderr text (raw; redacted here). */
  stderrTail?: string;
  /** The start of `stderrTail` was cut off, so its first line may be partial. */
  stderrCut?: boolean;
}

/** The text a client shows for a turn that ended because the agent process ended. Under END_MESSAGE_MAX characters. */
export function agentEndMessage(e: AgentEnd): string {
  if (e.startError !== undefined) return redactText(`The ACP agent ${e.agent} could not start: ${e.startError}`, END_MESSAGE_MAX);
  const parts = [`The ACP agent ${e.agent} stopped during the turn:`];
  if (e.timedOut) {
    const secs = Number((e.timedOut.graceMs / 1000).toFixed(1));
    const span = `${secs} ${secs === 1 ? "second" : "seconds"}`;
    const signal = e.relaySignal ?? "a signal";
    parts.push(`it did not end within ${span} after the relay received ${signal}, so the relay stopped it.`);
  } else {
    if (e.signal) parts.push(`it was ended by ${e.signal}.`);
    else parts.push(e.code === 0 ? "it exited with code 0 before it answered." : `it exited with code ${e.code ?? "unknown"}.`);
    if (e.outputOpen) parts.push(`Its output stayed open for ${e.outputOpen.drainMs} ms after that, so the relay stopped waiting for it.`);
  }
  if (e.relaySignal) parts.push(`The relay received ${e.relaySignal} first, so something outside the agent stopped its process group or systemd scope.`);
  else if (e.signal) parts.push("The relay received no signal, so only the agent process was stopped.");
  const tailLines = (e.stderrTail ?? "").split(/\r?\n/);
  if (e.stderrCut) tailLines.shift(); // cut at an arbitrary character: the first line is partial
  const tail = tailLines
    .map((l) => redactText(l, 300))
    .filter((l) => l !== "")
    .slice(-5)
    .join(" | ");
  if (tail !== "") parts.push(`Last agent output: ${tail}`);
  return redactText(parts.join(" "), END_MESSAGE_MAX);
}

export interface RelayProcessOptions {
  command: string;
  args: string[];
  adapter?: RelayAdapter;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  /** Where relay notes go (the agent's stderr stream by default). */
  log?: (line: string) => void;
  /** Snooze and resume on a usage limit through the T3 MCP server of each session. On by default. */
  limit?: LimitSnoozer | false;
  /** See RelayOptions.answerIdlePermissions. */
  answerIdlePermissions?: boolean;
  /** See RelayOptions.questionForms. */
  questionForms?: boolean;
  /** See RelayOptions.browserEntry. */
  browserEntry?: RelayOptions["browserEntry"];
  /** See RelayOptions.limitInMessage. */
  limitInMessage?: boolean;
  /** See RelayOptions.cancelOrphanedAsks. */
  cancelOrphanedAsks?: boolean;
  /** See RelayOptions.recoverMidstreamInvalidArgument. */
  recoverMidstreamInvalidArgument?: boolean;
  /** See RelayOptions.maxMidstreamInvalidArgumentRetries. */
  maxMidstreamInvalidArgumentRetries?: number;
  /** See RelayOptions.sessionResumeTimeoutMs. */
  sessionResumeTimeoutMs?: number;
  /** See RelayOptions.turnBusyRetryDelaysMs. */
  turnBusyRetryDelaysMs?: readonly number[];
  /** See RelayOptions.emitSteerReceipts. */
  emitSteerReceipts?: boolean;
  /** The in-turn limit watch interval. Default IN_TURN_WATCH_MS. Only used when the adapter has inTurnLimit. */
  inTurnWatchMs?: number;
  /** Silence interval (ms) during an open `session/prompt` before sending a keepalive update. Default KEEPALIVE_INTERVAL_MS; 0 disables. */
  keepaliveIntervalMs?: number;
  /** The agent's name in error messages. Default: the executable's file name. */
  agentName?: string;
  /** Where the agent's stderr goes. Default process.stderr. */
  stderr?: NodeJS.WritableStream;
  /** See SIGNAL_GRACE_MS. */
  signalGraceMs?: number;
  /** See ORPHAN_CANCEL_SETTLE_MS. */
  orphanCancelSettleMs?: number;
  /**
   * When true (default), an unexpected child exit with code 0 after `initialize` while client stdin is still open
   * triggers an in-place respawn and `initialize` + `authenticate` + `session/load` replay instead of ending the relay.
   */
  recoverOnUnexpectedExit0?: boolean;
  /** See MAX_UNEXPECTED_RESTARTS. */
  maxRestarts?: number;
  /** See RESTART_WINDOW_MS. */
  restartWindowMs?: number;
  /** See RESTART_BACKOFF_MS. */
  restartBackoffMs?: number;
  /** See RECOVERY_TIMEOUT_MS. */
  recoveryTimeoutMs?: number;
  /** Maximum byte length of a single line on stdin or stdout. Default MAX_LINE_BYTES (40 MiB). */
  maxLineBytes?: number;
  /** Queued stdout bytes above which child stdout is paused. Default STDOUT_HIGH_WATERMARK_BYTES (4 MiB). */
  stdoutHighWatermarkBytes?: number;
  /** Queued stdout bytes below which paused child stdout is resumed. Default STDOUT_LOW_WATERMARK_BYTES (1 MiB). */
  stdoutLowWatermarkBytes?: number;
  /** Optional observer called when child stdout backpressure pauses or resumes the stream. */
  onStdoutBackpressure?: (paused: boolean, queuedBytes: number) => void;
  /** Optional monotonic origin timestamp used with `AIS_ACP_RELAY_PROFILE=1`. */
  profileStartNs?: bigint;
}

type Json = Record<string, unknown>;
const asObj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);
const asStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const idKey = (id: unknown): string | undefined => (typeof id === "number" || typeof id === "string" ? `${typeof id}:${id}` : undefined);

interface SessionSetup {
  cwd: string;
  mcpServers: unknown[];
}

interface ActiveSession extends SessionSetup {
  sessionId: string;
}

interface InFlightPrompt {
  id: string | number;
  line: Buffer;
}

/** Maximum delay (ms) allowed per entry in `AIS_ACP_RELAY_TURN_BUSY_RETRY_MS`. */
export const MAX_TURN_BUSY_RETRY_DELAY_MS = 30_000;
/** Maximum retry count allowed in `AIS_ACP_RELAY_TURN_BUSY_RETRY_MS`. */
export const MAX_TURN_BUSY_RETRIES = 10;

/** Parses `AIS_ACP_RELAY_TURN_BUSY_RETRY_MS` (comma-separated non-negative ms delays, or `off`/`none` to disable). */
export function parseTurnBusyRetryDelays(raw: string | undefined): readonly number[] | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") return undefined;
  if (trimmed === "off" || trimmed === "none") return [];
  const tokens = trimmed.split(",").map((p) => p.trim());
  if (tokens.length === 0 || tokens.length > MAX_TURN_BUSY_RETRIES || tokens.some((t) => t === "")) return undefined;
  const parts = tokens.map((t) => Number(t));
  if (parts.some((n) => !Number.isFinite(n) || n < 0 || n > MAX_TURN_BUSY_RETRY_DELAY_MS)) return undefined;
  return parts.map((n) => Math.floor(n));
}

/** Starts the agent and relays until it exits. Resolves with the exit code this process should end with. */
export function runAcpRelay(opts: RelayProcessOptions): Promise<number> {
  const stdin: NodeJS.ReadableStream = opts.stdin ?? process.stdin;
  const stdout: NodeJS.WritableStream = opts.stdout ?? process.stdout;
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const stderr: NodeJS.WritableStream = opts.stderr ?? process.stderr;
  const agentName = opts.agentName ?? basename(opts.command);
  const graceMs = opts.signalGraceMs ?? SIGNAL_GRACE_MS;
  const settleMs = opts.orphanCancelSettleMs ?? ORPHAN_CANCEL_SETTLE_MS;
  const allowRecovery = opts.recoverOnUnexpectedExit0 !== false;
  const maxRestarts = opts.maxRestarts ?? MAX_UNEXPECTED_RESTARTS;
  const restartWindowMs = opts.restartWindowMs ?? RESTART_WINDOW_MS;
  const restartBackoffMs = opts.restartBackoffMs ?? RESTART_BACKOFF_MS;
  const recoveryTimeoutMs = opts.recoveryTimeoutMs ?? RECOVERY_TIMEOUT_MS;
  const maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES;
  const stdoutHighWatermarkBytes = opts.stdoutHighWatermarkBytes ?? STDOUT_HIGH_WATERMARK_BYTES;
  const stdoutLowWatermarkBytes = opts.stdoutLowWatermarkBytes ?? Math.min(STDOUT_LOW_WATERMARK_BYTES, stdoutHighWatermarkBytes);
  const stdoutBackpressure = new StdoutBackpressure(stdoutHighWatermarkBytes, stdoutLowWatermarkBytes, opts.onStdoutBackpressure);

  const NEWLINE = Buffer.from("\n");
  stderr.on("error", () => {});

  const profileEnabled = (opts.env ?? process.env).AIS_ACP_RELAY_PROFILE === "1";
  const profileOriginNs = opts.profileStartNs ?? process.hrtime.bigint();
  let profileLastNs = profileOriginNs;
  const profilePendingRpcs = new Map<string, string>();
  const profileMark = (event: string, extra?: string): void => {
    if (!profileEnabled) return;
    const now = process.hrtime.bigint();
    const totalMs = Number(now - profileOriginNs) / 1e6;
    const deltaMs = Number(now - profileLastNs) / 1e6;
    profileLastNs = now;
    stderr.write(`acp-relay-profile: agent=${agentName} event=${event} elapsedMs=${totalMs.toFixed(2)} deltaMs=${deltaMs.toFixed(2)}${extra ? ` ${extra}` : ""}\n`);
  };

  const makeAgentSplitter = () =>
    new LineSplitter(maxLineBytes, (observedBytes, limit) => {
      log(`acp-relay: discarded agent stdout line exceeding ${limit} bytes (observed ${observedBytes} bytes)`);
    });

  // The relay's own lines to the agent go between the client's lines, never inside one.
  const fromClient = new LineSplitter(maxLineBytes, (observedBytes, limit) => {
    log(`acp-relay: discarded client stdin line exceeding ${limit} bytes (observed ${observedBytes} bytes)`);
  });
  let held: string[] = [];
  let capturePreLines: string[] | null = null;

  let currentGen = 0;
  let child!: ChildProcessWithoutNullStreams;
  let stderrTail = "";
  let stderrCut = false;
  let stdoutEnded = false;
  let agentExited = false;
  let fromAgent = makeAgentSplitter();

  let recovering = false;
  let recoveryLineHandler: ((line: Buffer) => void) | undefined;
  let recoveryExitHandler: ((code: number | null, signal: NodeJS.Signals | null, startError?: string) => void) | undefined;
  let recoveryAbort: (() => void) | undefined;
  const recoveryQueue: Buffer[] = [];
  const restartTimes: number[] = [];

  // Cached handshake + session state for Layer 2 in-place recovery (kept in memory only, never logged).
  let cachedInitParams: unknown;
  let hasCachedInit = false;
  let cachedAuthParams: unknown;
  let hasCachedAuth = false;
  const pendingSessionSetups = new Map<string, SessionSetup>();
  let activeSession: ActiveSession | undefined;
  const inFlightPrompts = new Map<string, InFlightPrompt>();

  // Layer 1 settle queue: defers a steering `session/prompt` briefly after cancelling orphaned asks.
  let settleQueue: Buffer[] = [];
  let settleTimer: ReturnType<typeof setTimeout> | undefined;

  const killGroup = (proc: ChildProcessWithoutNullStreams | undefined, signal: NodeJS.Signals): void => {
    if (!proc) return;
    if (proc.pid !== undefined && process.platform !== "win32") {
      try {
        process.kill(-proc.pid, signal);
        return;
      } catch {
        // the group is gone or not ours: signal the process itself
      }
    }
    try {
      proc.kill(signal);
    } catch {
      // already gone
    }
  };

  /** Signals the current agent's process group, or the agent alone when that fails. */
  const signalAgent = (signal: NodeJS.Signals): void => killGroup(child, signal);

  const flushHeld = () => {
    if (recovering || held.length === 0 || fromClient.midLine() || !child?.stdin.writable) return;
    const active = held.filter((l) => !relay.isStaleBusyRetryLine(l));
    held = [];
    if (active.length > 0) child.stdin.write(active.map((l) => `${l}\n`).join(""));
  };
  const toAgent = (line: string) => {
    if (capturePreLines !== null) {
      capturePreLines.push(line);
      return;
    }
    if (recovering) return;
    held.push(line);
    flushHeld();
  };
  const envTurnBusyDelays = parseTurnBusyRetryDelays((opts.env ?? process.env).AIS_ACP_RELAY_TURN_BUSY_RETRY_MS);
  const turnBusyRetryDelaysMs = opts.turnBusyRetryDelaysMs ?? envTurnBusyDelays;
  const limit = opts.limit === false ? undefined : (opts.limit ?? new LimitSnoozer({ log, env: opts.env ?? process.env }));
  let emitToClient = (_line: string): void => {};
  const relay = new AcpRelay({ ...(opts.adapter ? { adapter: opts.adapter } : {}), log, toAgent, toClient: (line) => emitToClient(line), ...(limit ? { limit } : {}), ...(opts.answerIdlePermissions === false ? { answerIdlePermissions: false } : {}), ...(opts.questionForms ? { questionForms: true } : {}), ...(opts.browserEntry ? { browserEntry: opts.browserEntry } : {}), ...(opts.limitInMessage ? { limitInMessage: true } : {}), ...(opts.cancelOrphanedAsks ? { cancelOrphanedAsks: true } : {}), ...(opts.recoverMidstreamInvalidArgument ? { recoverMidstreamInvalidArgument: true } : {}), ...(opts.maxMidstreamInvalidArgumentRetries !== undefined ? { maxMidstreamInvalidArgumentRetries: opts.maxMidstreamInvalidArgumentRetries } : {}), ...(opts.sessionResumeTimeoutMs !== undefined ? { sessionResumeTimeoutMs: opts.sessionResumeTimeoutMs } : {}), ...(turnBusyRetryDelaysMs !== undefined ? { turnBusyRetryDelaysMs } : {}), ...(opts.emitSteerReceipts !== undefined ? { emitSteerReceipts: opts.emitSteerReceipts } : {}) });

  return new Promise<number>((resolve) => {
    let done = false;
    let watchTimer: ReturnType<typeof setTimeout> | undefined;
    let watchBusy = false;
    let keepaliveTimer: ReturnType<typeof setTimeout> | undefined;
    let keepaliveBusy = false;
    const keepaliveMs = opts.keepaliveIntervalMs ?? KEEPALIVE_INTERVAL_MS;
    const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
    let relaySignal: NodeJS.Signals | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let ending = false;
    let sealed = false; // the open prompts were answered: nothing more goes to the client
    let agentClosed = false; // the agent is gone: no more of its lines are taken
    let clientStdinEnded = false;
    let clientGone = false;

    const clearSettle = () => {
      if (settleTimer !== undefined) {
        clearTimeout(settleTimer);
        settleTimer = undefined;
      }
      settleQueue = [];
    };

    const flushSettleQueue = () => {
      if (settleTimer !== undefined) {
        clearTimeout(settleTimer);
        settleTimer = undefined;
      }
      if (settleQueue.length === 0) return;
      const queued = settleQueue;
      settleQueue = [];
      if (!recovering && child?.stdin.writable) child.stdin.write(Buffer.concat(queued));
      flushHeld();
    };

    const forward = (signal: NodeJS.Signals) => {
      relaySignal ??= signal;
      recoveryAbort?.();
      signalAgent(signal);
      // The agent gets a short moment to end. If it does not, its group is stopped and its open prompts are answered here.
      graceTimer ??= setTimeout(() => {
        if (agentExited && !recovering) return; // the agent ended inside the grace time: its exit handler ends the relay after the short drain
        signalAgent("SIGKILL");
        void end({ agent: agentName, code: null, signal: null, ...(relaySignal ? { relaySignal } : {}), timedOut: { graceMs }, stderrTail, ...(stderrCut ? { stderrCut } : {}) }, 128 + (signalNumber(relaySignal ?? "SIGTERM") ?? 15));
      }, graceMs);
    };
    const handlers = signals.map((s) => [s, () => forward(s)] as const);
    for (const [s, h] of handlers) process.on(s, h);
    const finish = (code: number) => {
      if (done) return;
      done = true;
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      clearSettle();
      stopWatch();
      stopKeepalive();
      relay.clearForms();
      relay.clearSessionLoadTimers();
      relay.clearTurnBusyTimers();
      for (const [s, h] of handlers) process.off(s, h);
      resolve(code);
    };

    /** Records handshake, session setup and in-flight prompts from a client-to-agent JSON-RPC line. */
    const cacheClientLine = (text: string, wireLine: Buffer): void => {
      if (!text.includes('"method"')) return;
      let msg: Json | undefined;
      try {
        msg = asObj(JSON.parse(text));
      } catch {
        return;
      }
      if (!msg || typeof msg.method !== "string") return;
      const params = asObj(msg.params);
      if (msg.method === "initialize") {
        cachedInitParams = msg.params ?? {};
        hasCachedInit = true;
        if (profileEnabled) {
          profileMark("rpc_initialize_req");
          const key = idKey(msg.id);
          if (key !== undefined) profilePendingRpcs.set(key, "initialize");
        }
      } else if (msg.method === "authenticate") {
        cachedAuthParams = msg.params ?? {};
        hasCachedAuth = true;
      } else if (msg.method === "session/new") {
        const key = idKey(msg.id);
        if (profileEnabled) {
          profileMark("rpc_session_new_req");
          if (key !== undefined) profilePendingRpcs.set(key, "session_new");
        }
        if (key !== undefined) {
          pendingSessionSetups.set(key, {
            cwd: asStr(params?.cwd) ?? process.cwd(),
            mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : [],
          });
        }
      } else if (msg.method === "session/fork") {
        const key = idKey(msg.id);
        if (key !== undefined) {
          pendingSessionSetups.set(key, {
            cwd: asStr(params?.cwd) ?? activeSession?.cwd ?? process.cwd(),
            mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : (activeSession?.mcpServers ?? []),
          });
        }
      } else if (msg.method === "session/load" || msg.method === "session/resume") {
        const sessionId = asStr(params?.sessionId);
        if (sessionId !== undefined && !isPendingSessionId(sessionId)) {
          activeSession = {
            sessionId,
            cwd: asStr(params?.cwd) ?? activeSession?.cwd ?? process.cwd(),
            mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers : (activeSession?.mcpServers ?? []),
          };
        }
      } else if (msg.method === "session/prompt") {
        const key = idKey(msg.id);
        const sessionId = asStr(params?.sessionId);
        if (sessionId !== undefined && (!activeSession || activeSession.sessionId !== sessionId)) {
          activeSession = {
            sessionId,
            cwd: activeSession?.cwd ?? process.cwd(),
            mcpServers: activeSession?.mcpServers ?? [],
          };
        }
        if (key !== undefined && (typeof msg.id === "string" || typeof msg.id === "number")) {
          inFlightPrompts.set(key, { id: msg.id, line: wireLine });
        }
      }
    };

    /** Records session ids returned by `session/new` / `session/fork` responses. */
    const cacheAgentLine = (text: string): void => {
      if (pendingSessionSetups.size === 0 && profilePendingRpcs.size === 0) return;
      if (profilePendingRpcs.size === 0 ? !text.includes('"sessionId"') : !text.includes('"id"') && !text.includes('"sessionId"')) return;
      let msg: Json | undefined;
      try {
        msg = asObj(JSON.parse(text));
      } catch {
        return;
      }
      if (!msg || msg.method !== undefined) return;
      const key = idKey(msg.id);
      if (key === undefined) return;
      if (profileEnabled) {
        const rpc = profilePendingRpcs.get(key);
        if (rpc !== undefined) {
          profilePendingRpcs.delete(key);
          profileMark(`rpc_${rpc}_res`);
        }
      }
      const setup = pendingSessionSetups.get(key);
      if (!setup) return;
      pendingSessionSetups.delete(key);
      const sessionId = asStr(asObj(msg.result)?.sessionId);
      if (sessionId !== undefined) activeSession = { sessionId, ...setup };
    };

    /** Processes one complete client line: runs relay hooks, preserves strict pre-line ordering, and applies settle delay when needed. */
    const handleClientLine = (line: Buffer): void => {
      if (recovering) {
        recoveryQueue.push(line);
        return;
      }
      const text = line.toString("utf8");
      let changed: string | null | undefined;
      capturePreLines = [];
      try {
        changed = relay.fromClient(text);
      } catch {
        // Tracking a prompt must never stop it from being sent.
      }
      const preLines = capturePreLines;
      capturePreLines = null;
      const orphanCancelled = relay.consumeOrphanCancelled();

      if (preLines.length > 0 && child?.stdin.writable) {
        // Pre-lines (such as orphaned ask cancel responses) are always written strictly before the triggering client line.
        child.stdin.write(preLines.map((l) => `${l}\n`).join(""));
      }
      if (changed === null) {
        scheduleWatch();
        scheduleKeepalive();
        flushHeld();
        return; // a late answer to an ask the relay cancelled: the agent already got its answer
      }
      const wireLine = changed !== undefined ? Buffer.from(`${changed}\n`) : Buffer.concat([line, NEWLINE]);
      cacheClientLine(changed ?? text, wireLine);
      pruneInFlightPrompts();
      if (relay.hasOpenPrompts()) {
        scheduleWatch(); // a prompt may have opened
        scheduleKeepalive(); // start silence timer when a prompt opens
      } else {
        stopWatch();
        stopKeepalive();
      }

      if ((orphanCancelled && settleMs > 0) || settleQueue.length > 0) {
        settleQueue.push(wireLine);
        if (settleTimer === undefined) settleTimer = setTimeout(flushSettleQueue, settleMs);
      } else if (child?.stdin.writable) {
        child.stdin.write(wireLine);
      }
      flushHeld();
    };

    // Client to agent.
    stdin.on("data", (chunk: Buffer | string) => {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      for (const line of fromClient.push(bytes)) handleClientLine(line);
      flushHeld();
    });
    stdin.on("end", () => {
      clientStdinEnded = true;
      if (recovering) {
        recoveryAbort?.();
        return;
      }
      flushSettleQueue();
      const rest = fromClient.rest(); // a last line with no newline
      if (rest.length > 0 && child?.stdin.writable) child.stdin.write(rest);
      child?.stdin.end();
    });

    // Agent to client, in order.
    let chain: Promise<void> = Promise.resolve();
    /** Resolves when the bytes are written (or the client is gone). */
    const write = (bytes: Buffer): Promise<void> =>
      new Promise<void>((doneWrite) => {
        if (clientGone || sealed) return doneWrite();
        stdout.write(bytes, () => doneWrite());
      });
    const pruneInFlightPrompts = () => {
      for (const [key, entry] of inFlightPrompts) {
        if (!relay.hasPrompt(entry.id)) inFlightPrompts.delete(key);
      }
    };
    emitToClient = (line: string): void => {
      pruneInFlightPrompts();
      if ((line.includes('"session_resume_timeout"') || line.includes('"agent_restarted"')) && activeSession) {
        try {
          const parsed = asObj(JSON.parse(line));
          const failedSid = asStr(asObj(asObj(parsed?.error)?.data)?.sessionId);
          if (failedSid !== undefined && activeSession.sessionId === failedSid) activeSession = undefined;
        } catch {
          // ignore unparseable line
        }
      }
      chain = chain.then(() => write(Buffer.from(`${line}\n`, "utf8")));
    };
    const pass = (line: Buffer): void => {
      if (agentClosed) return; // the agent's end was taken: no agent line follows the error answer
      const queuedSize = line.length + 1;
      const sourceStdout = child?.stdout;
      stdoutBackpressure.add(queuedSize, sourceStdout, stdoutEnded);
      chain = chain.then(async () => {
        try {
          let out: string[] | undefined;
          const text = line.toString("utf8");
          cacheAgentLine(text);
          const beforePrompts = inFlightPrompts.size;
          try {
            out = await relay.fromAgent(text);
          } catch {
            out = undefined;
          }
          pruneInFlightPrompts();
          if (!out || (out.length === 1 && out[0] === text)) await write(Buffer.concat([line, NEWLINE]));
          else if (out.length > 0) await write(Buffer.from(out.map((o) => `${o}\n`).join(""), "utf8"));
          // If a prior prompt finished while a steering prompt is waiting in the settle queue, flush it right away.
          if (inFlightPrompts.size < beforePrompts && settleQueue.length > 0) flushSettleQueue();
          if (relay.hasOpenPrompts()) {
            scheduleWatch();
            resetKeepalive(); // real child output arrived: reset silence timer
          } else {
            stopWatch(); // the last prompt was answered: no poll work
            stopKeepalive();
          }
        } finally {
          stdoutBackpressure.release(queuedSize, sourceStdout, stdoutEnded || sourceStdout !== child?.stdout);
        }
      });
    };
    stdout.on("error", () => {
      clientGone = true; // nothing more can be written
      recoveryAbort?.();
      signalAgent("SIGTERM");
    });

    // In-turn limit watch: read the agent's log only while a prompt is open. kimi-code sleeps through a long limit retry.
    const watchMs = opts.inTurnWatchMs ?? IN_TURN_WATCH_MS;
    function stopWatch(): void {
      if (watchTimer !== undefined) {
        clearTimeout(watchTimer);
        watchTimer = undefined;
      }
    }
    function scheduleWatch(): void {
      if (done || recovering || watchBusy || watchTimer !== undefined || !opts.adapter?.inTurnLimit || !relay.hasOpenPrompts()) return;
      watchTimer = setTimeout(() => {
        watchTimer = undefined;
        if (!done && !recovering && relay.hasOpenPrompts()) void watchPass();
      }, watchMs);
    }
    async function watchPass(): Promise<void> {
      watchBusy = true;
      try {
        const lines = await relay.watchInTurnLimits();
        if (lines.length > 0) chain = chain.then(() => write(Buffer.from(lines.map((l) => `${l}\n`).join(""), "utf8")));
      } catch {
        // the watch never breaks the relay
      }
      watchBusy = false;
      scheduleWatch();
    }

    // Silence keepalive / active-tool progress heartbeat: active for all ACP agents while a prompt is open.
    function stopKeepalive(): void {
      if (keepaliveTimer !== undefined) {
        clearTimeout(keepaliveTimer);
        keepaliveTimer = undefined;
      }
    }
    function scheduleKeepalive(): void {
      if (done || ending || sealed || recovering || keepaliveBusy || keepaliveMs <= 0 || keepaliveTimer !== undefined || !relay.hasOpenPrompts()) return;
      keepaliveTimer = setTimeout(() => {
        keepaliveTimer = undefined;
        if (!done && !ending && !sealed && !recovering && relay.hasOpenPrompts()) void keepalivePass();
      }, keepaliveMs);
    }
    function resetKeepalive(): void {
      stopKeepalive();
      scheduleKeepalive();
    }
    async function keepalivePass(): Promise<void> {
      keepaliveBusy = true;
      try {
        const entries = await relay.buildKeepaliveEntries();
        if (entries.length > 0 && !done && !ending && !sealed && !recovering && relay.hasOpenPrompts()) {
          chain = chain.then(() => {
            if (done || ending || sealed || recovering) return undefined;
            const valid = relay.filterValidKeepalives(entries);
            if (valid.length === 0) return undefined;
            return write(Buffer.from(valid.map((l) => `${l}\n`).join(""), "utf8"));
          });
        }
      } catch {
        // keepalive never breaks the relay
      }
      keepaliveBusy = false;
      scheduleKeepalive();
    }

    /** Collects open prompt ids from both `relay` and any unparsed `session/prompt` lines still in `recoveryQueue`. */
    function allOpenPromptIds(): Array<string | number> {
      const ids = relay.openPromptIds();
      const seen = new Set(ids.map((id) => idKey(id)));
      for (const line of recoveryQueue) {
        const text = line.toString("utf8");
        if (!text.includes('"session/prompt"')) continue;
        try {
          const msg = asObj(JSON.parse(text));
          const key = idKey(msg?.id);
          if (msg?.method === "session/prompt" && key !== undefined && !seen.has(key)) {
            seen.add(key);
            ids.push(msg.id as string | number);
          }
        } catch {
          // ignore unparseable line
        }
      }
      return ids;
    }

    /**
     * The agent is gone. Each prompt it did not answer gets one error that says why, written and flushed before this
     * process ends. Runs once. A prompt the agent answered is not open any more, so it is never answered twice.
     */
    async function end(why: AgentEnd, code: number): Promise<void> {
      if (ending) return;
      ending = true;
      agentClosed = true; // before the wait: a line the agent writes now must not follow the answer
      stopKeepalive();
      stopWatch();
      clearSettle();
      relay.clearTurnBusyTimers();
      await chain;
      const heldLines = relay.takeHeldLines();
      if (heldLines.length > 0) await write(Buffer.from(heldLines.map((l) => `${l}\n`).join(""), "utf8"));
      const steerReceipts = relay.takeEndSteerReceipts("agent_ended");
      if (steerReceipts.length > 0) await write(Buffer.from(steerReceipts.map((l) => `${l}\n`).join(""), "utf8"));
      const ids = allOpenPromptIds();
      if (ids.length > 0) {
        const message = agentEndMessage(why);
        const data = { source: "ais-acp-relay", reason: "agent_ended", ...(why.code !== null ? { exitCode: why.code } : {}), ...(why.signal ? { signal: why.signal } : {}), ...(why.relaySignal ? { relaySignal: why.relaySignal } : {}) };
        log(`acp-relay: the agent ended with ${ids.length} prompt(s) open; each was answered with an error`);
        await write(Buffer.from(ids.map((id) => `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: TURN_FAILED_CODE, message, data } })}\n`).join(""), "utf8"));
      }
      sealed = true;
      await limit?.flush();
      finish(code);
    }

    /**
     * Layer 2: transparent in-place recovery when the child exits 0 unexpectedly while client stdin is still open.
     * Respawns the child, replays `initialize` + `authenticate` (if sent) + `session/load` (suppressing all handshake
     * responses and history-replay updates), then replays uncancelled in-flight prompts and flushes queued client lines.
     */
    async function recoverInPlace(why: AgentEnd): Promise<void> {
      if (clientStdinEnded || clientGone || relaySignal || ending) {
        void end(why, relaySignal ? 128 + (signalNumber(relaySignal) ?? 15) : 0);
        return;
      }
      recovering = true;
      stopWatch();
      stopKeepalive();
      clearSettle();
      held = [];

      // Finish any already-cancelled prompts cleanly before respawning so we never replay a cancelled turn.
      // Route cancelled responses through `chain` AFTER `takeCancelledPrompts()` and `resetAfterAgentRestart()` queue
      // their `_ais/steer_receipt` notifications so every receipt strictly precedes its prompt response on stdout.
      const cancelledIds = relay.takeCancelledPrompts();
      for (const id of cancelledIds) {
        const key = idKey(id);
        if (key !== undefined) inFlightPrompts.delete(key);
      }

      // Drop pending asks / forms / partial turn state from the dead child so no dangling IDs remain, and queue any
      // settled-steer receipts before writing the cancelled prompt responses.
      relay.resetAfterAgentRestart();

      if (cancelledIds.length > 0) {
        const cancelledBytes = Buffer.from(
          cancelledIds.map((id) => `${JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } })}\n`).join(""),
          "utf8",
        );
        chain = chain.then(() => write(cancelledBytes));
      }
      await chain;

      const attempt = restartTimes.length;
      const delayMs = restartBackoffMs * 2 ** (attempt - 1);
      log(`acp-relay: ${agentName} exited with code 0 while client stdin is open; respawning in-place (attempt ${attempt}/${maxRestarts})`);

      const waitBackoff = async (): Promise<boolean> => {
        if (delayMs <= 0) return !clientStdinEnded && !clientGone && !relaySignal && !ending;
        return new Promise<boolean>((res) => {
          const t = setTimeout(() => {
            recoveryAbort = undefined;
            res(!clientStdinEnded && !clientGone && !relaySignal && !ending);
          }, delayMs);
          recoveryAbort = () => {
            clearTimeout(t);
            recoveryAbort = undefined;
            res(false);
          };
        });
      };

      if (!(await waitBackoff())) {
        recovering = false;
        if (relaySignal) void end({ ...why, relaySignal }, 128 + (signalNumber(relaySignal) ?? 15));
        else void end(why, 0);
        return;
      }

      const gen = spawnChild();
      let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
      let failExitCode = 0;

      const sendAndWait = (reqId: string, method: string, params: unknown): Promise<unknown> =>
        new Promise<unknown>((res, rej) => {
          let settled = false;
          const finishStep = (err?: Error, result?: unknown) => {
            if (settled) return;
            settled = true;
            recoveryLineHandler = undefined;
            recoveryExitHandler = undefined;
            recoveryAbort = undefined;
            if (err) rej(err);
            else res(result);
          };
          recoveryLineHandler = (line: Buffer) => {
            let msg: Json | undefined;
            try {
              msg = asObj(JSON.parse(line.toString("utf8")));
            } catch {
              return;
            }
            // Suppress all notifications (including `session/load` history replay) and unrelated lines during recovery.
            if (!msg || msg.method !== undefined || msg.id !== reqId) return;
            if (msg.error !== undefined) {
              const errObj = asObj(msg.error);
              const detail = asStr(errObj?.message) ?? "JSON-RPC error";
              finishStep(new Error(`${method} failed: ${redactText(detail, 200)}`));
              return;
            }
            finishStep(undefined, msg.result);
          };
          recoveryExitHandler = (code, signal, startError) => {
            failExitCode = code ?? (signal ? 128 + (signalNumber(signal) ?? 15) : startError ? 127 : 1);
            finishStep(new Error(startError ? `cannot start: ${startError}` : signal ? `exited by ${signal}` : `exited with code ${code ?? "unknown"}`));
          };
          recoveryAbort = () => finishStep(new Error("aborted"));
          if (agentExited || !child.stdin.writable) {
            finishStep(new Error(`${method}: child exited before handshake completed`));
            return;
          }
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: reqId, method, params })}\n`);
        });

      const timeoutPromise = new Promise<never>((_, rej) => {
        handshakeTimer = setTimeout(() => {
          recoveryAbort?.();
          rej(new Error(`recovery handshake timed out after ${recoveryTimeoutMs} ms`));
        }, recoveryTimeoutMs);
      });

      try {
        await Promise.race([
          (async () => {
            await sendAndWait(`__ais_relay_recover_${gen}_init`, "initialize", cachedInitParams);
            if (hasCachedAuth) await sendAndWait(`__ais_relay_recover_${gen}_auth`, "authenticate", cachedAuthParams);
            if (activeSession) {
              const remembered = relay.rememberedSessionState(activeSession.sessionId);
              const loadResult = await sendAndWait(`__ais_relay_recover_${gen}_load`, "session/load", {
                sessionId: activeSession.sessionId,
                cwd: activeSession.cwd,
                mcpServers: activeSession.mcpServers,
              });
              if (remembered) {
                const loadedModelInfo = extractSessionModelInfo(loadResult);
                const loadedModel = loadedModelInfo?.modelId;
                let currentEntries = extractSessionConfigOptionEntries(loadResult);
                if (remembered.modelId !== undefined && loadedModel !== remembered.modelId) {
                  // Restore through the same RPC route that set the model (preferring `set_config_option` for
                  // configOptions-only agents such as ZCode/OpenCode that do not implement `session/set_model`).
                  const route = remembered.modelRoute ?? (loadedModelInfo?.route ?? { kind: "set_model" as const });
                  if (route.kind === "set_config_option") {
                    const setModelResult = await sendAndWait(`__ais_relay_recover_${gen}_model`, "session/set_config_option", {
                      sessionId: activeSession.sessionId,
                      configId: route.configId,
                      value: remembered.modelId,
                    });
                    const afterModelEntries = extractSessionConfigOptionEntries(setModelResult);
                    if (afterModelEntries.size > 0) currentEntries = afterModelEntries;
                    const confirmedModel = afterModelEntries.get(route.configId)?.currentValue ?? extractSessionModel(setModelResult);
                    if (confirmedModel !== undefined && confirmedModel !== remembered.modelId) {
                      throw new Error(`session/set_config_option read-back mismatch after recovery (${route.configId}): requested ${remembered.modelId}, got ${confirmedModel}`);
                    }
                  } else {
                    const setModelResult = await sendAndWait(`__ais_relay_recover_${gen}_model`, "session/set_model", {
                      sessionId: activeSession.sessionId,
                      modelId: remembered.modelId,
                    });
                    const confirmedModel = extractSessionModel(setModelResult);
                    if (confirmedModel !== undefined && confirmedModel !== remembered.modelId) {
                      throw new Error(`session/set_model read-back mismatch after recovery: requested ${remembered.modelId}, got ${confirmedModel}`);
                    }
                  }
                }
                let optSeq = 0;
                for (const [configId, value] of remembered.configOptions) {
                  const loadedEntry = currentEntries.get(configId);
                  if (!isRecoverableConfigOption(configId, loadedEntry?.category)) continue;
                  if (loadedEntry?.currentValue === value) continue;
                  const setOptResult = await sendAndWait(`__ais_relay_recover_${gen}_opt_${++optSeq}`, "session/set_config_option", {
                    sessionId: activeSession.sessionId,
                    configId,
                    value,
                  });
                  const confirmedEntries = extractSessionConfigOptionEntries(setOptResult);
                  for (const [id, entry] of confirmedEntries) currentEntries.set(id, entry);
                  const confirmedVal = confirmedEntries.get(configId)?.currentValue;
                  if (confirmedVal !== undefined && confirmedVal !== value) {
                    throw new Error(`session/set_config_option read-back mismatch after recovery (${configId}): requested ${value}, got ${confirmedVal}`);
                  }
                }
              }
            }
          })(),
          timeoutPromise,
        ]);
      } catch (err) {
        if (handshakeTimer !== undefined) clearTimeout(handshakeTimer);
        recoveryLineHandler = undefined;
        recoveryExitHandler = undefined;
        recoveryAbort = undefined;
        recovering = false;
        killGroup(child, "SIGTERM");
        if (clientStdinEnded) {
          void end(why, 0);
          return;
        }
        if (relaySignal) {
          void end({ ...why, relaySignal }, 128 + (signalNumber(relaySignal) ?? 15));
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        log(`acp-relay: in-place recovery of ${agentName} failed: ${redactText(msg, 300)}`);
        void end({ ...why, stderrTail, ...(stderrCut ? { stderrCut } : {}) }, failExitCode);
        return;
      }

      if (handshakeTimer !== undefined) clearTimeout(handshakeTimer);
      recoveryLineHandler = undefined;
      recoveryExitHandler = undefined;
      recoveryAbort = undefined;
      recovering = false;
      log(`acp-relay: ${agentName} recovered in-place${activeSession ? ` (session ${activeSession.sessionId})` : ""}`);

      // Replay any uncancelled in-flight prompts in original order.
      for (const entry of inFlightPrompts.values()) {
        if (child.stdin.writable) child.stdin.write(entry.line);
      }

      // Flush client lines that arrived while recovery was in progress.
      const queued = recoveryQueue.splice(0);
      for (const line of queued) handleClientLine(line);

      scheduleWatch();
      scheduleKeepalive();
      if (clientStdinEnded) {
        flushSettleQueue();
        const rest = fromClient.rest();
        if (rest.length > 0 && child.stdin.writable) child.stdin.write(rest);
        child.stdin.end();
      }
    }

    function spawnChild(): number {
      const gen = ++currentGen;
      // Own process group (not on Windows): a signal then reaches what the agent started too.
      const proc = spawn(opts.command, opts.args, { stdio: ["pipe", "pipe", "pipe"], env: opts.env ?? process.env, detached: process.platform !== "win32" });
      child = proc;
      profileMark("child_spawned", `pid=${proc.pid ?? "none"}`);
      stderrTail = "";
      stderrCut = false;
      stdoutEnded = false;
      stdoutBackpressure.resetPause();
      agentExited = false;
      let sawFirstStdout = false;
      fromAgent = makeAgentSplitter();

      // The agent's stderr goes on unchanged (the client logs it); a short tail is kept for the error message.
      proc.stderr.on("data", (chunk: Buffer) => {
        if (gen !== currentGen) return;
        const joined = stderrTail + chunk.toString("utf8");
        if (joined.length > STDERR_KEEP) stderrCut = true;
        stderrTail = joined.slice(-STDERR_KEEP);
        stderr.write(chunk);
      });
      proc.stderr.on("error", () => {});
      proc.stdin.on("error", () => {}); // the agent closed its stdin: nothing more to send

      proc.stdout.on("data", (chunk: Buffer) => {
        if (gen !== currentGen) return;
        if (!sawFirstStdout && chunk.length > 0) {
          sawFirstStdout = true;
          profileMark("first_stdout");
        }
        for (const line of fromAgent.push(chunk)) {
          if (recovering) recoveryLineHandler?.(line);
          else pass(line);
        }
      });
      proc.stdout.on("end", () => {
        if (gen !== currentGen) return;
        stdoutEnded = true;
        stdoutBackpressure.resetPause();
      });
      proc.stdout.on("error", () => {
        if (gen !== currentGen) return;
        stdoutEnded = true;
        stdoutBackpressure.resetPause();
      });

      proc.on("error", (err) => {
        if (gen !== currentGen) return;
        agentExited = true;
        if (recovering) {
          recoveryExitHandler?.(null, null, err.message);
          return;
        }
        log(`acp-relay: cannot start ${opts.command}: ${err.message}`);
        void end({ agent: agentName, code: null, signal: null, startError: err.message }, 127);
      });

      // Act on the agent's exit, not on the close of its streams: a process it started can hold stdout or stderr open.
      proc.on("exit", (code, signal) => {
        if (gen !== currentGen) return;
        agentExited = true;
        if (recovering) {
          killGroup(proc, "SIGTERM");
          recoveryExitHandler?.(code, signal);
          return;
        }
        let proceeded = false;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        const proceed = (drainTimedOut = false) => {
          if (proceeded || gen !== currentGen) return;
          proceeded = true;
          if (drainTimer !== undefined) clearTimeout(drainTimer);
          // Nothing the agent started stays behind: stop the rest of its process group (ESRCH: it is already empty).
          killGroup(proc, "SIGTERM");
          const why: AgentEnd = { agent: agentName, code, signal, ...(relaySignal ? { relaySignal } : {}), ...(drainTimedOut ? { outputOpen: { drainMs: STDOUT_DRAIN_MS } } : {}), stderrTail, ...(stderrCut ? { stderrCut } : {}) };
          const shouldTryRecover = allowRecovery && code === 0 && signal === null && hasCachedInit && !clientStdinEnded && !clientGone && !relaySignal && !ending;
          if (shouldTryRecover) {
            const now = Date.now();
            while (restartTimes.length > 0 && now - restartTimes[0]! > restartWindowMs) restartTimes.shift();
            if (restartTimes.length < maxRestarts) {
              restartTimes.push(now);
              // Drain all already-queued agent lines before inspecting open/cancelled prompts for recovery.
              void chain.then(() => {
                if (gen !== currentGen || ending) return;
                void recoverInPlace(why);
              });
              return;
            }
            log(`acp-relay: ${agentName} exited with code 0 (${restartTimes.length} restarts in ${Math.round(restartWindowMs / 1000)}s); giving up`);
          }
          const rest = fromAgent.rest();
          chain = chain.then(() => (rest.length > 0 ? write(rest) : undefined));
          void end(why, code ?? (signal ? 128 + (signalNumber(signal) ?? 15) : 1));
        };
        if (stdoutEnded) return proceed();
        // The last bytes of stdout can arrive after `exit`: wait for them, but only a short time.
        drainTimer = setTimeout(() => proceed(true), STDOUT_DRAIN_MS);
        proc.stdout.once("end", () => proceed());
        proc.stdout.once("error", () => proceed());
      });

      return gen;
    }

    spawnChild();
  });
}

function signalNumber(signal: NodeJS.Signals): number | undefined {
  return ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal];
}
