import { SwapLockError } from "../identities/claude-swap-lock.ts";
import { grantFingerprint, type OAuthGrant } from "../identities/oauth-reconcile.ts";
import { DEAD_REFRESH_CODES, OAuthRefreshError, readEffectiveGrant, type IdentityGrantRefresh, type RefreshableTool, type RefreshObserver } from "../identities/oauth-refresh.ts";
import type { Identity } from "../identities/types.ts";
import type { RefreshFn } from "./credentials.ts";

/**
 * Refresh-race guard for the cluster gateway (modelled on CLIProxyAPI's refresh journal).
 *
 * Providers rotate the refresh token on every refresh, so two refreshes of one account racing each other, or a
 * refresh replayed with an already rotated-out token, kill the login. The guard makes a refresh:
 *  1. exclusive per account across every gateway replica and process (a lock held by the backend, PostgreSQL in production);
 *  2. adopt-first: the latest stored grant is re-read under the lock and used as it is when another holder already refreshed it;
 *  3. journalled: a claim is written immediately before the token request (never for a pass that sends nothing) and
 *     resolved after it, as fingerprints only;
 *  4. fail-closed on a known-spent token: one the journal shows as rotated out, or as answered with a dead-grant code
 *     (outcome `dead`), is never sent again, on any replica. A token whose claim has no recorded result (a crash, or a
 *     request that timed out after it was sent) is ambiguous: the provider may have rotated it. It is flagged `at-risk`,
 *     logged loudly and never sent again either; only a new login (a different refresh token) clears it.
 *  5. traceable: every claim and result row carries the replica, the pod start time and a per-process sequence number.
 * When the database (or the guard) is unavailable, nothing refreshes: the current access token is served until it
 * expires. Only a gateway with no database (`fileLockFallback`) refreshes under AIS's own file lock and the
 * expectedAccessToken compare-and-swap, with an alert.
 */

export type JournalOutcome = "refreshed" | "failed" | "lost" | "interrupted" | "recovered" | "dead";

/** Who wrote a journal row: the replica, when its process started and its monotonic write counter (no token). */
export interface JournalOrigin {
  replica: string;
  podStartedAt: string;
  seq: number;
}

/** When this process started: one value for every row it writes. */
export const PROCESS_STARTED_AT = new Date().toISOString();
let processSeq = 0;

export interface JournalEntry {
  id: number;
  ts: string;
  provider: string;
  identity: string;
  holder: string;
  /** The attempt that wrote the claim (joins `gateway_refresh_attempts`). Absent on rows from older replicas. */
  attemptId?: string;
  /** The replica, pod start time and sequence of the claim write (absent on rows from older replicas). */
  replica?: string;
  podStartedAt?: string;
  seq?: number;
  /** The replica and sequence of the result write. */
  resolvedReplica?: string;
  resolvedSeq?: number;
  /** Fingerprint of the refresh token the claim was made for. */
  oldFp: string;
  /** Fingerprint of the refresh token the claim produced or found. */
  newFp?: string;
  /** Undefined while the claim is unresolved. */
  outcome?: JournalOutcome;
  /** The OAuth error code of a `dead` or `failed` answer (a short public name, never a token). */
  code?: string;
}

/** What the journal knows about one account, for the metrics seed and the admin renewal route. */
export interface RefreshSummaryRow {
  provider: string;
  identity: string;
  refreshed?: { id: number; ts: string; holder: string; newFp?: string };
  error?: { id: number; ts: string; holder: string; outcome: "failed" | "dead"; code?: string; oldFp: string };
  /** Newest `interrupted` row (a token whose result is unknown) while no later `refreshed` row exists. */
  atRisk?: { id: number; ts: string; holder: string; oldFp: string };
}

export interface RefreshAccount {
  provider: string;
  identity: string;
}

/** Journal operations for one account, valid while its lock is held (they run on the lock's own connection). */
export interface RefreshJournalOps {
  /** Every entry for this refresh-token fingerprint (indexed lookup). */
  findByOldFp(fp: string): Promise<JournalEntry[]>;
  /** Marks unresolved claims for any other fingerprint as recovered (the stores moved on). */
  closeStale(currentFp: string): Promise<number>;
  claim(oldFp: string, holder: string, origin?: JournalOrigin, attemptId?: string): Promise<number>;
  /** The recorded outcome of an attempt (`gateway_refresh_attempts`), when its row exists. Used to tell a claim that sent nothing from a crash. */
  attemptOutcome?(attemptId: string): Promise<string | undefined>;
  resolve(id: number, outcome: JournalOutcome, newFp?: string, code?: string, origin?: JournalOrigin): Promise<void>;
  /** Same write on a fresh connection, for retries after the lock's own connection failed. Defaults to `resolve`. */
  resolveFresh?(id: number, outcome: JournalOutcome, newFp?: string, code?: string, origin?: JournalOrigin): Promise<void>;
  /** Newest rows that name this fingerprint as the old or the new refresh token, newest first (forensics). */
  recentByFp?(fp: string, limit: number): Promise<JournalEntry[]>;
}

export interface RefreshLockHandle extends RefreshJournalOps {
  /** Milliseconds spent waiting for the lock. */
  waitedMs: number;
  /** True when the lock was held elsewhere on the first try. */
  contended: boolean;
  release(): Promise<void>;
}

/** Cross-process lock and durable journal behind the guard. */
export interface RefreshGuardBackend {
  /** Resolves once this caller is the only holder for the account; rejects with a timed-out SwapLockError. */
  acquire(account: RefreshAccount, timeoutMs: number): Promise<RefreshLockHandle>;
  /**
   * Deletes resolved journal rows older than `retentionMs`, always keeping the newest rows per account. Rows that are
   * rotated-out evidence (`refreshed`, `lost`, `interrupted`) are kept EVIDENCE_RETENTION_FACTOR times as long.
   */
  prune?(retentionMs: number): Promise<number>;
  /** Newest `refreshed` row and newest `failed` or `dead` row per account (no lock needed). */
  summary?(): Promise<RefreshSummaryRow[]>;
  /** Lock-free read of journal entries for one account and refresh-token fingerprint (no lock needed). */
  findByOldFp?(account: RefreshAccount, fp: string): Promise<JournalEntry[]>;
  /** Upserts the attempt row by id. Best effort: the guard never waits on it for long and never fails a refresh because of it. */
  recordAttempt?(rec: AttemptRecord): Promise<void>;
  /** Lock-free read of recent refresh attempts with non-secret columns only. */
  recentAttempts?(query?: RefreshAttemptQuery): Promise<RefreshAttemptDto[]>;
  close?(): Promise<void>;
}

/** Per-account counters, exposed with the gateway's metrics. */
export interface RefreshGuardMetrics {
  refreshGuard(event: "attempt" | "success" | "failure" | "lock_wait" | "degraded", provider: string, identity: string, seconds?: number): void;
  /** One finished attempt that reached the claim step: its outcome and the seconds from claim to outcome. */
  refreshAttempt?(provider: string, outcome: string, seconds: number): void;
  /** A token that was not sent again, with the reason (dead, rotated-out, ambiguous, shutdown). */
  refreshRefused?(provider: string, reason: string): void;
  /** A write of the attempt row failed (the refresh itself is never held up by it). */
  attemptWriteFailed?(): void;
}

/** One refresh attempt as stored in `gateway_refresh_attempts`: ids, times, status codes and fingerprint prefixes only. */
export interface AttemptRecord {
  attemptId: string;
  provider: string;
  identity: string;
  replica: string;
  podStartedAt: string;
  claimTs?: string;
  sendTs?: string;
  responseTs?: string;
  status?: number;
  code?: string;
  outcome?: string;
  reason?: string;
  oldFp?: string;
  newFp?: string;
  durationMs?: number;
}

export interface RefreshAttemptQuery {
  provider?: string;
  identity?: string;
  limit?: number;
}

/** Non-secret diagnostic projection of `gateway_refresh_attempts` (8-char fingerprint prefixes only). */
export interface RefreshAttemptDto {
  provider: string;
  identity: string;
  replica: string;
  claimTs: string | null;
  outcome: string | null;
  status: number | null;
  code: string | null;
  reason: string | null;
  oldFpPrefix: string | null;
  newFpPrefix: string | null;
  durationMs: number | null;
}

export const fpPrefix8 = (fp: string | null | undefined): string | null =>
  typeof fp === "string" && fp.length > 0 ? fp.slice(0, 8) : null;

/** A guard failure that a later attempt can succeed at: never a reason to tell the owner a login is dead. */
export class RefreshGuardRetryable extends Error {
  constructor(message: string, readonly why: "retryable" | "shutdown" = "retryable") {
    super(message);
    this.name = "RefreshGuardRetryable";
  }
}

/** The journal proves, or cannot rule out, that this refresh token is spent. `kind` says why: a dead answer, a rotated-out token, or an ambiguous earlier request (`at-risk`). */
export class RefreshRefused extends OAuthRefreshError {
  constructor(message: string, revoked: boolean, refreshFingerprint?: string, oauthCode?: string, readonly kind: "dead" | "rotated-out" | "at-risk" = "rotated-out") {
    super(message, revoked, refreshFingerprint, oauthCode);
    this.name = "RefreshRefused";
  }
}

/** The dead-grant OAuth code of an error, when the token endpoint's own answer says only a new login helps. */
export function deadCodeOf(err: unknown): string | undefined {
  return err instanceof OAuthRefreshError && err.revoked && err.oauthCode !== undefined && DEAD_REFRESH_CODES.has(err.oauthCode) ? err.oauthCode : undefined;
}

/** A short code for a failed (not dead) answer, for the journal and the admin route: never a message, never a token. */
function failureCodeOf(err: unknown): string {
  if (err instanceof OAuthRefreshError) {
    if (err.oauthCode !== undefined) return err.oauthCode.slice(0, 64);
    return err.message.startsWith("token endpoint unreachable") ? "transport" : "other";
  }
  return "other";
}

/** OpenAI single-use refresh errors that may indicate another holder rotated the grant just before this request. */
const REPULL_ADOPT_DEAD_CODES: ReadonlySet<string> = new Set(["refresh_token_reused", "refresh_token_invalidated"]);

/** Attempt outcomes that prove no token request went out (or that the provider answered with a plain refusal): the claim is closed as failed. */
const NOT_SENT_OUTCOMES = new Set(["failed", "retryable", "aborted-by-shutdown", "refused-dead", "refused-ambiguous", "refused-rotated-out"]);

export const JOURNAL_RETENTION_MS = 30 * 24 * 3_600_000;
/** Rotated-out evidence outlives other rows by this factor (30 days x 12 = a year). */
export const EVIDENCE_RETENTION_FACTOR = 12;
export const DEFAULT_LOCK_TIMEOUT_MS = 60_000;
export const BACKEND_CALL_TIMEOUT_MS = 5_000;
/**
 * An unresolved claim younger than this is a refresh that may still run on another holder (its lock can be lost to a
 * database failover while the request is out): token request timeout (15 s) + store push bounds + margin.
 */
export const CLAIM_IN_FLIGHT_MS = 120_000;
/** Resolved rows kept per account whatever their age. */
export const JOURNAL_KEEP_PER_ACCOUNT = 50;

/** In-process backend: tests, and any run without a database. */
export class MemoryRefreshBackend implements RefreshGuardBackend {
  readonly entries: JournalEntry[] = [];
  private nextId = 1;
  private readonly tails = new Map<string, Promise<void>>();
  private readonly queued = new Map<string, number>();
  acquires = 0;
  /** Attempt rows as the attempts table would hold them (shared by every guard that uses this backend). */
  readonly attempts = new Map<string, AttemptRecord>();

  async recordAttempt(rec: AttemptRecord): Promise<void> {
    const have = this.attempts.get(rec.attemptId) ?? ({} as AttemptRecord);
    const merged = { ...have };
    for (const [k, v] of Object.entries(rec)) if (v !== undefined) (merged as Record<string, unknown>)[k] = v;
    this.attempts.set(rec.attemptId, merged);
  }

  async recentAttempts(query: RefreshAttemptQuery = {}): Promise<RefreshAttemptDto[]> {
    const limit = Math.max(1, Math.min(200, Math.trunc(query.limit ?? 50)));
    const provider = query.provider?.trim() || undefined;
    const identity = query.identity?.trim() || undefined;
    const tsOf = (r: AttemptRecord): string => r.responseTs ?? r.claimTs ?? r.sendTs ?? r.podStartedAt ?? "";
    return [...this.attempts.values()]
      .filter((r) => (!provider || r.provider === provider) && (!identity || r.identity === identity))
      .sort((a, b) => tsOf(b).localeCompare(tsOf(a)))
      .slice(0, limit)
      .map((r) => ({
        provider: r.provider,
        identity: r.identity,
        replica: r.replica,
        claimTs: r.claimTs ?? null,
        outcome: r.outcome ?? null,
        status: r.status ?? null,
        code: r.code ?? null,
        reason: r.reason ? r.reason.slice(0, 120) : null,
        oldFpPrefix: fpPrefix8(r.oldFp),
        newFpPrefix: fpPrefix8(r.newFp),
        durationMs: r.durationMs ?? null,
      }));
  }

  async acquire(account: RefreshAccount, timeoutMs: number): Promise<RefreshLockHandle> {
    this.acquires += 1;
    const key = `${account.provider}\u0000${account.identity}`;
    const started = Date.now();
    const contended = (this.queued.get(key) ?? 0) > 0;
    this.queued.set(key, (this.queued.get(key) ?? 0) + 1);
    const leave = (): void => void this.queued.set(key, (this.queued.get(key) ?? 1) - 1);
    const prev = this.tails.get(key) ?? Promise.resolve();
    let open!: () => void;
    const mine = new Promise<void>((resolve) => {
      open = resolve;
    });
    this.tails.set(key, prev.then(() => mine));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    const got = await Promise.race([prev.then(() => "got" as const), timedOut]);
    clearTimeout(timer);
    if (got === "timeout") {
      void prev.then(open);
      leave();
      throw new SwapLockError(`refresh lock for ${account.provider}/${account.identity} busy for ${timeoutMs} ms`, key, true);
    }
    const mineRows = (): JournalEntry[] => this.entries.filter((e) => e.provider === account.provider && e.identity === account.identity);
    return {
      waitedMs: Date.now() - started,
      contended,
      release: async () => {
        leave();
        open();
      },
      findByOldFp: async (fp) => mineRows().filter((e) => e.oldFp === fp).sort((a, b) => b.id - a.id),
      closeStale: async (currentFp) => {
        const stale = mineRows().filter((e) => e.outcome === undefined && e.oldFp !== currentFp);
        for (const e of stale) {
          e.outcome = "recovered";
          e.newFp = currentFp;
        }
        return stale.length;
      },
      claim: async (oldFp, holder, origin, attemptId) => {
        const id = this.nextId++;
        this.entries.push({ id, ts: new Date().toISOString(), ...account, holder, oldFp, ...(attemptId ? { attemptId } : {}), ...(origin ? { replica: origin.replica, podStartedAt: origin.podStartedAt, seq: origin.seq } : {}) });
        return id;
      },
      resolve: async (id, outcome, newFp, code, origin) => {
        const e = this.entries.find((x) => x.id === id);
        if (!e) return;
        e.outcome = outcome;
        if (newFp !== undefined) e.newFp = newFp;
        if (code !== undefined) e.code = code;
        if (origin) {
          e.resolvedReplica = origin.replica;
          e.resolvedSeq = origin.seq;
        }
      },
      attemptOutcome: async (attemptId) => this.attempts.get(attemptId)?.outcome,
      recentByFp: async (fp, limit) =>
        mineRows()
          .filter((e) => e.oldFp === fp || e.newFp === fp)
          .sort((a, b) => b.id - a.id)
          .slice(0, limit),
    };
  }

  async findByOldFp(account: RefreshAccount, fp: string): Promise<JournalEntry[]> {
    return this.entries
      .filter((e) => e.provider === account.provider && e.identity === account.identity && e.oldFp === fp)
      .sort((a, b) => b.id - a.id);
  }

  async summary(): Promise<RefreshSummaryRow[]> {
    const rows = new Map<string, RefreshSummaryRow>();
    for (const e of [...this.entries].sort((a, b) => a.id - b.id)) {
      const key = `${e.provider}\u0000${e.identity}`;
      const row = rows.get(key) ?? { provider: e.provider, identity: e.identity };
      if (e.outcome === "refreshed") row.refreshed = { id: e.id, ts: e.ts, holder: e.holder, ...(e.newFp !== undefined ? { newFp: e.newFp } : {}) };
      else if (e.outcome === "failed" || e.outcome === "dead") row.error = { id: e.id, ts: e.ts, holder: e.holder, outcome: e.outcome, oldFp: e.oldFp, ...(e.code !== undefined ? { code: e.code } : {}) };
      else if (e.outcome === "interrupted") row.atRisk = { id: e.id, ts: e.ts, holder: e.holder, oldFp: e.oldFp };
      rows.set(key, row);
    }
    return [...rows.values()];
  }

  async prune(retentionMs: number): Promise<number> {
    const cutoff = Date.now() - retentionMs;
    const keep = new Set<number>();
    const perAccount = new Map<string, JournalEntry[]>();
    for (const e of this.entries) perAccount.set(`${e.provider}\u0000${e.identity}`, [...(perAccount.get(`${e.provider}\u0000${e.identity}`) ?? []), e]);
    for (const rows of perAccount.values()) for (const e of rows.sort((a, b) => b.id - a.id).slice(0, JOURNAL_KEEP_PER_ACCOUNT)) keep.add(e.id);
    const before = this.entries.length;
    const evidenceCutoff = Date.now() - retentionMs * EVIDENCE_RETENTION_FACTOR;
    const evidence = (e: JournalEntry): boolean => e.outcome === "refreshed" || e.outcome === "lost" || e.outcome === "interrupted" || e.outcome === "dead";
    const kept = this.entries.filter((e) => keep.has(e.id) || e.outcome === undefined || Date.parse(e.ts) >= (evidence(e) ? evidenceCutoff : cutoff));
    this.entries.length = 0;
    this.entries.push(...kept);
    return before - kept.length;
  }
}

export interface GuardDeps {
  backend: RefreshGuardBackend;
  metrics: RefreshGuardMetrics;
  /** Test hook: defaults to the read-only freshest-grant read the refresh itself uses. */
  readGrant?: (tool: RefreshableTool, identity: Identity, claudeRegistryPath?: string) => Promise<OAuthGrant | undefined>;
  holder?: string;
  /** How long to wait for the account lock; must outlast one refresh (its token request times out at 15 s). */
  lockTimeoutMs?: number;
  /** Bound on every other backend call. */
  callTimeoutMs?: number;
  /** An unresolved claim younger than this counts as a refresh in flight elsewhere (default CLAIM_IN_FLIGHT_MS). */
  inFlightMs?: number;
  /**
   * Only for a gateway with no database: when the guard cannot run, refresh on AIS's file lock and compare-and-swap alone.
   * Default false: with a database backend a guard failure (lock timeout, connection error, journal error) never refreshes.
   */
  fileLockFallback?: boolean;
  /** The guard could not run for this account (and nothing was refreshed, unless `fileLockFallback` is set). */
  onDegraded?(account: RefreshAccount, reason: string): void;
  /**
   * The token endpoint answered a dead-grant code for the refresh token `fingerprint` (`fresh`), or the journal showed that
   * answer and the token was refused (`fresh` false). Raised at the first dead answer, on whichever replica sent it.
   */
  onDead?(account: RefreshAccount, info: { fingerprint: string; code: string; fresh: boolean }): void;
  /** The fingerprint of the stored refresh token, read under the lock: a changed value means a new login landed. */
  onGrantSeen?(account: RefreshAccount, fingerprint: string): void;
  /** Consecutive interrupted attempts with the current refresh token (0 once it is cleared). Kept for the alert; `onAtRisk` is the stop. */
  onInterrupted?(account: RefreshAccount, count: number): void;
  /**
   * The outcome of an earlier request with this refresh token is unknown (it timed out after it was sent, or its claim never got a
   * result): the provider may have rotated it. The token is never sent again. `fresh` is true at the moment the ambiguity is
   * recorded, false when a later attempt (on any replica) is refused because of it.
   */
  onAtRisk?(account: RefreshAccount, info: { fingerprint: string; reason: "timeout" | "unresolved-claim" | "interrupted"; fresh: boolean }): void;
  /** True while the process stops (SIGTERM): no new refresh starts, one already past its token request finishes. */
  isStopping?(): boolean;
  /** This process's replica name and start time, written into every journal row (defaults: HOSTNAME and the process start). */
  replica?: string;
  podStartedAt?: string;
  /** One `refresh_forensics` JSON line per login that turns dead or at-risk (default: console.warn). */
  forensics?(line: string): void;
  /** The lifecycle lines `refresh_claim`, `refresh_send`, `refresh_response`, `refresh_persist`, `refresh_outcome`, `refresh_retry_refused` (default: console.info). */
  log?(line: string): void;
  /** A refresh's result could not be written to the credential store (after retries); the local file stays ahead for the background pass. */
  onStoreWriteFailed?(account: RefreshAccount): void;
  /** The guard worked again for this account. */
  onHealthy?(account: RefreshAccount): void;
  warn?(message: string): void;
  /**
   * The PostgreSQL credential store (home-mirror.ts), when the gateway runs on it. `run` serialises the whole refresh with
   * this process's other work on the account; `pull` brings the store's copy into the local files once the lock is held
   * (so adopt-first and the journal see the store), and `push` writes what the refresh changed back before the lock goes.
   */
  sync?: GuardSync;
}

export interface GuardSync {
  run<T>(account: RefreshAccount, fn: () => Promise<T>): Promise<T>;
  pull(tool: RefreshableTool, identity: Identity): Promise<void>;
  push(tool: RefreshableTool, identity: Identity, written: string[]): Promise<void>;
}

const defaultReadGrant = async (tool: RefreshableTool, identity: Identity, claudeRegistryPath?: string): Promise<OAuthGrant | undefined> =>
  (await readEffectiveGrant(tool, identity, claudeRegistryPath ? { claudeRegistryPath } : {}))?.grant;

/**
 * Why the guard is unavailable, for an alert. A PostgresError yields only its name, code, SQLSTATE and the server's own message.
 * Any other error is masked first: URLs, `user:pw@host`, secret-looking keys (also JSON-quoted) and every quoted value. Short.
 */
const reason = (err: unknown): string => {
  if (!(err instanceof Error)) return "Error";
  const code = (err as { code?: unknown }).code;
  const codeText = typeof code === "string" ? code : undefined;
  if (err.name === "PostgresError") {
    const sqlstate = (err as { errno?: unknown }).errno;
    const message = err.message.replace(/\s+/g, " ").slice(0, 160);
    return [err.name, codeText, typeof sqlstate === "string" ? sqlstate : undefined, message ? `- ${message}` : undefined].filter(Boolean).join(" ");
  }
  const message = err.message
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/[^\s:@/'"]+:[^\s@/'"]+@\S*/g, "<credentials>@")
    .replace(/"(password|passwd|pwd|token|secret|authorization|api[_-]?key)"\s*:\s*"[^"]*"/gi, '"$1":"<hidden>"')
    .replace(/(password|passwd|pwd|token|secret)\s*[=:]\s*\S+/gi, "$1=<hidden>")
    .replace(/"[^"]*"|'[^']*'/g, "<value>")
    .replace(/\s+/g, " ")
    .slice(0, 160);
  return [err.name, codeText, message ? `- ${message}` : undefined].filter(Boolean).join(" ");
};

/** Rejects when `p` takes longer than `ms`; the call itself may still finish later. */
export function bounded<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function adopted(tool: RefreshableTool, identity: Identity, fp: string): IdentityGrantRefresh {
  return { tool, identity: identity.name, outcome: "skipped-fresh", detail: "adopted the grant another holder already refreshed - no token request made", written: [], writeFailures: [], beforeFingerprint: fp, afterFingerprint: fp };
}

/** Wraps a refresh function with the cross-replica lock, adopt-first re-read, journal and rotated-out refusal. */
export function guardRefresh(refresh: RefreshFn, deps: GuardDeps): RefreshFn {
  const holder = deps.holder ?? `${process.env.HOSTNAME ?? "gateway"}:${process.pid}`;
  const replica = deps.replica ?? process.env.HOSTNAME ?? "gateway";
  const podStartedAt = deps.podStartedAt ?? PROCESS_STARTED_AT;
  const origin = (): JournalOrigin => ({ replica, podStartedAt, seq: ++processSeq });
  const stopping = (): boolean => deps.isStopping?.() === true;
  const emitForensics = deps.forensics ?? ((line: string) => console.warn(line));
  const emitLog = deps.log ?? ((line: string) => console.info(line));
  const lockTimeoutMs = deps.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const callMs = deps.callTimeoutMs ?? BACKEND_CALL_TIMEOUT_MS;
  const read = deps.readGrant ?? defaultReadGrant;
  const warn = deps.warn ?? ((m: string) => console.warn(`gateway: ${m}`));
  /** Refresh tokens this process saw rotated out (bounded), for the stretches when the journal cannot be read. */
  const rotatedOut = new Set<string>();
  const markRotatedOut = (key: string): void => {
    rotatedOut.add(key);
    if (rotatedOut.size > 2000) rotatedOut.delete(rotatedOut.values().next().value as string);
  };
  /** Refresh tokens this process saw answered with a dead-grant code, with the code (same reason as `rotatedOut`). */
  const deadOut = new Map<string, string>();
  const markDead = (key: string, code: string): void => {
    deadOut.set(key, code);
    if (deadOut.size > 2000) deadOut.delete(deadOut.keys().next().value as string);
  };
  const failClosed = deps.fileLockFallback !== true;
  const inFlightMs = deps.inFlightMs ?? CLAIM_IN_FLIGHT_MS;
  /** Journal ids of this process's claims whose attempt is still running. */
  const openClaims = new Set<number>();
  /**
   * Claims of this process whose attempt ended with an answer we know sent nothing that could spend the token (a refusal, a plain
   * failure), when the journal write that says so failed. Without this record such a claim looks like a crash: ambiguous.
   */
  const settledLocally = new Set<number>();
  const markSettled = (id: number | undefined): void => {
    if (id === undefined) return;
    settledLocally.add(id);
    if (settledLocally.size > 500) settledLocally.delete(settledLocally.values().next().value as number);
  };
  const refusedDead = (fingerprint: string, code: string): RefreshRefused => new RefreshRefused(`refresh refused: the journal shows the token endpoint answered ${code} for this refresh token; it is not sent again, re-login required`, true, fingerprint, code, "dead");
  const ROTATED_OUT_MESSAGE = "refresh refused: this refresh token was already rotated out (journal) and is not sent again; the newer grant is missing from the stores";

  /** Pushes what a refresh wrote; retried, then left to the store's background pass (the local file stays ahead). */
  const pushBack = async (tool: RefreshableTool, identity: Identity, written: string[]): Promise<boolean> => {
    if (!deps.sync) return true;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await bounded(deps.sync.push(tool, identity, written), callMs * 2, "credential store write");
        return true;
      } catch (err) {
        if (attempt >= 2) {
          warn(`credential store write for ${tool}/${identity.name} failed (${reason(err)}); retried in the background`);
          deps.onStoreWriteFailed?.({ provider: tool, identity: identity.name });
          return false;
        }
        await sleep(200 * (attempt + 1));
      }
    }
  };

  const guarded = (async (tool, identity, opts) => {
    const account: RefreshAccount = { provider: tool, identity: identity.name };
    const count = (event: Parameters<RefreshGuardMetrics["refreshGuard"]>[0], seconds?: number): void => deps.metrics.refreshGuard(event, tool, identity.name, seconds);
    const settle = (res: IdentityGrantRefresh): IdentityGrantRefresh => {
      count(res.outcome === "refreshed" || res.outcome === "skipped-fresh" ? "success" : "failure");
      return res;
    };
    count("attempt");
    // A stopping process starts nothing: the next replica refreshes. Checked again after the lock wait, right before the claim.
    if (stopping()) {
      count("failure");
      // Nothing is claimed or sent: two lines and the counters say so.
      const attemptId = crypto.randomUUID();
      const base = { attemptId, provider: tool, identity: identity.name, replica, podStartedAt };
      emitLog(JSON.stringify({ event: "refresh_retry_refused", ...base, why: "shutdown", detail: "the gateway is stopping; no new refresh starts", fingerprint: null }));
      emitLog(JSON.stringify({ event: "refresh_outcome", ...base, outcome: "aborted-by-shutdown", reason: "the gateway is stopping", fingerprint: null, durationMs: 0 }));
      deps.metrics.refreshRefused?.(tool, "shutdown");
      deps.metrics.refreshAttempt?.(tool, "aborted-by-shutdown", 0);
      throw new RefreshGuardRetryable("the gateway is stopping; no new refresh starts", "shutdown");
    }

    // What the caller saw before it queued: a grant that differs once the lock is ours was refreshed by another holder.
    const before = await read(tool, identity, opts?.claudeRegistryPath).catch(() => undefined);

    let lock: RefreshLockHandle;
    const acquiring = deps.backend.acquire(account, lockTimeoutMs);
    try {
      lock = await bounded(acquiring, lockTimeoutMs + callMs, "refresh lock");
    } catch (err) {
      // A handle that arrives after the outer bound is nobody's: release it, or the account stays locked for good.
      acquiring.then((late) => late.release().catch(() => undefined), () => undefined);
      if (err instanceof SwapLockError) {
        count("failure");
        throw err;
      }
      if (deps.sync || failClosed) {
        // Each replica's file lock is local: refreshing here could send the same single-use refresh token as another replica.
        count("failure");
        deps.onDegraded?.(account, reason(err));
        throw new RefreshGuardRetryable(`refresh lock unavailable (${reason(err)}); not refreshing without it, the current access token is served until it expires`);
      }
      // The guard cannot run. Refreshing still goes ahead under AIS's file lock and the expectedAccessToken compare-and-swap.
      count("degraded");
      deps.onDegraded?.(account, reason(err));
      // No journal here, but a token this process itself saw rotated out is still never sent again.
      const guardLocal = async ({ fingerprint }: { fingerprint: string }): Promise<void> => {
        if (rotatedOut.has(`${tool}\u0000${identity.name}\u0000${fingerprint}`)) throw new RefreshRefused(ROTATED_OUT_MESSAGE, false);
      };
      const res = await refresh(tool, identity, { ...opts, beforePost: guardLocal });
      await pushBack(tool, identity, res.written ?? []);
      return settle(res);
    }
    deps.onHealthy?.(account);
    if (lock.contended) count("lock_wait", lock.waitedMs / 1000);

    let claim: number | undefined;
    let degraded = false;
    /** One attempt: the id ties the log lines, the journal rows and the `gateway_refresh_attempts` row together. */
    const attempt: { id: string; old?: string; claimAt?: number; rec: AttemptRecord; responseOk?: boolean; rotated?: boolean; status?: number; code?: string; timedOut?: boolean; durationMs?: number; finished?: boolean } = {
      id: crypto.randomUUID(),
      rec: { attemptId: "", provider: tool, identity: identity.name, replica, podStartedAt },
    };
    attempt.rec.attemptId = attempt.id;
    const pendingWrites: Promise<unknown>[] = [];
    /** A lifecycle line: ids, outcome, codes and fingerprint prefixes only. */
    const line = (event: string, fields: Record<string, unknown>): void => {
      try {
        emitLog(JSON.stringify({ event, attemptId: attempt.id, provider: tool, identity: identity.name, replica, podStartedAt, ...fields }));
      } catch {
        // a logger that throws never stops a refresh
      }
    };
    /** Merges `patch` into the attempt row and writes it (best effort, never awaited by the refresh path). */
    const track = (patch: Partial<AttemptRecord>): void => {
      Object.assign(attempt.rec, patch);
      if (!deps.backend.recordAttempt) return;
      const write = bounded(deps.backend.recordAttempt({ ...attempt.rec }), callMs, "refresh attempt write").catch((e) => {
        deps.metrics.attemptWriteFailed?.();
        warn(`refresh attempt write failed (${reason(e)})`);
      });
      pendingWrites.push(write);
    };
    const finish = (outcome: string, why: string, extra: Record<string, unknown> = {}): void => {
      // A pass that never reached the token request step (nothing due, no grant) is no attempt.
      if (attempt.finished || attempt.old === undefined) return;
      attempt.finished = true;
      const seconds = attempt.claimAt !== undefined ? (Date.now() - attempt.claimAt) / 1000 : 0;
      line("refresh_outcome", { outcome, reason: why, fingerprint: attempt.old ?? null, durationMs: Math.round(seconds * 1000), ...extra });
      track({ outcome, reason: why, responseTs: attempt.rec.responseTs });
      deps.metrics.refreshAttempt?.(tool, outcome, seconds);
    };
    /** A token that is not sent again: one line, one counter, with the reason. */
    const refused = (why: "dead" | "rotated-out" | "ambiguous" | "shutdown", detail: string): void => {
      line("refresh_retry_refused", { why, detail, fingerprint: attempt.old ?? null });
      deps.metrics.refreshRefused?.(tool, why);
    };
    const observer: RefreshObserver = {
      onSend: ({ timeoutMs }) => {
        const at = new Date().toISOString();
        line("refresh_send", { endpoint: `${tool}-token-endpoint`, timeoutMs });
        track({ sendTs: at });
      },
      onResponse: ({ durationMs, ok, status, code, timedOut, rotated }) => {
        attempt.responseOk = ok;
        attempt.rotated = rotated;
        attempt.durationMs = durationMs;
        const at = new Date().toISOString();
        line("refresh_response", { ok, status: status ?? (ok ? 200 : null), code: code ?? null, timedOut, durationMs, newRefreshToken: rotated });
        track({ responseTs: at, durationMs, ...(status !== undefined ? { status } : ok ? { status: 200 } : {}), ...(code !== undefined ? { code } : {}) });
      },
    };
    const degrade = (err: unknown): void => {
      degraded = true;
      count("degraded");
      deps.onDegraded?.(account, reason(err));
    };
    /** Resolve writes: the first on the lock's connection, the retries on a fresh pool connection (the lock's may be the broken one). */
    const resolveClaim = async (id: number, outcome: JournalOutcome, newFp?: string, code?: string): Promise<void> => {
      let attempt = 0;
      const by = origin();
      await journal(() => {
        const fresh = attempt++ > 0 && lock.resolveFresh;
        return fresh ? lock.resolveFresh!(id, outcome, newFp, code, by) : lock.resolve(id, outcome, newFp, code, by);
      });
    };
    /** One `refresh_forensics` line: the last 5 journal rows that name this refresh token. Fingerprints are the existing 8-character prefix. Never throws. */
    const forensics = async (state: "dead" | "at-risk", fingerprint: string, why: string): Promise<void> => {
      let rows: JournalEntry[] = [];
      try {
        rows = (await bounded(lock.recentByFp?.(fingerprint, 5) ?? Promise.resolve([]), callMs, "refresh journal")).slice(0, 3);
      } catch {
        // the line is still written, with no rows
      }
      emitForensics(
        JSON.stringify({
          event: "refresh_forensics",
          provider: tool,
          identity: identity.name,
          state,
          reason: why,
          fingerprint,
          thisReplica: replica,
          thisPodStartedAt: podStartedAt,
          rows: rows.map((e) => ({ id: e.id, ts: e.ts, replica: e.replica ?? e.holder.split(":")[0] ?? null, podStartedAt: e.podStartedAt ?? null, seq: e.seq ?? null, outcome: e.outcome ?? "unresolved", code: e.code ?? null, resolvedReplica: e.resolvedReplica ?? null, resolvedSeq: e.resolvedSeq ?? null, oldFp: e.oldFp, newFp: e.newFp ?? null })),
        }),
      );
    };
    const journal = async (fn: () => Promise<void>): Promise<void> => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await bounded(fn(), callMs, "refresh journal write");
          return;
        } catch (err) {
          if (attempt >= 2) throw err;
          await sleep(100 * (attempt + 1));
        }
      }
    };

    let lastFp: string | undefined;
    try {
      let latest: OAuthGrant | undefined;
      try {
        if (deps.sync) await bounded(deps.sync.pull(tool, identity), callMs * 2, "credential store read");
        latest = await read(tool, identity, opts?.claudeRegistryPath);
      } catch (err) {
        // A transient read error must neither send the token request unseen nor report a dead login.
        count("failure");
        throw new RefreshGuardRetryable(`stored grant unreadable (${reason(err)}); retry`);
      }
      if (latest?.refresh_token) {
        const cur = grantFingerprint(latest);
        lastFp = cur;
        deps.onGrantSeen?.(account, cur);
        // Adopt-first: another holder already refreshed this account while we waited.
        const moved =
          (before?.refresh_token !== undefined && grantFingerprint(before) !== cur) ||
          (before?.expires_at !== undefined && latest.expires_at !== undefined && latest.expires_at > before.expires_at) ||
          (opts?.expectedAccessToken !== undefined && opts.expectedAccessToken !== latest.access_token);
        if (moved) return settle(adopted(tool, identity, cur));
      }

      // The claim is written by the refresher itself, under its file locks, immediately before the token request.
      const refuseIfRotatedOut = (fingerprint: string): void => {
        refuseIfDead(fingerprint);
        if (rotatedOut.has(`${tool}\u0000${identity.name}\u0000${fingerprint}`)) throw new RefreshRefused(ROTATED_OUT_MESSAGE, false);
      };
      const refuseIfDead = (fingerprint: string): void => {
        const code = deadOut.get(`${tool}\u0000${identity.name}\u0000${fingerprint}`);
        if (code === undefined) return;
        deps.onDead?.(account, { fingerprint, code, fresh: false });
        throw refusedDead(fingerprint, code);
      };
      const beforePost = async ({ fingerprint }: { fingerprint: string }): Promise<void> => {
        attempt.old = fingerprint;
        if (stopping()) throw new RefreshGuardRetryable("the gateway is stopping; no new refresh starts", "shutdown");
        let rows: JournalEntry[];
        try {
          await bounded(lock.closeStale(fingerprint), callMs, "refresh journal");
          rows = await bounded(lock.findByOldFp(fingerprint), callMs, "refresh journal");
        } catch (err) {
          degrade(err);
          refuseIfRotatedOut(fingerprint);
          if (failClosed) throw new RefreshGuardRetryable(`refresh journal unreadable (${reason(err)}); not refreshing without it`);
          return;
        }
        // `lost` is rotated out too: the provider issued a new token and spent this one, even though no store kept the new one.
        for (const e of rows) if ((e.outcome === "refreshed" || e.outcome === "lost") && e.newFp !== undefined && e.newFp !== e.oldFp) markRotatedOut(`${tool}\u0000${identity.name}\u0000${e.oldFp}`);
        const deadRow = rows.find((e) => e.outcome === "dead");
        if (deadRow) markDead(`${tool}\u0000${identity.name}\u0000${fingerprint}`, deadRow.code ?? "invalid_grant");
        refuseIfDead(fingerprint);
        if (rotatedOut.has(`${tool}\u0000${identity.name}\u0000${fingerprint}`)) throw new RefreshRefused(ROTATED_OUT_MESSAGE, false);
        // A young claim may be a request in flight on another holder whose lock was lost (a database failover): sending the
        // same token now could rotate it twice. Wait for it; only an older claim counts as unresolved.
        const nowMs = Date.now();
        // An open claim of this process counts only while its attempt still runs (openClaims); one whose attempt already returned
        // (for example its resolve write failed) is stale at once.
        if (rows.some((x) => x.outcome === undefined && (openClaims.has(x.id) || (x.holder !== holder && nowMs - Date.parse(x.ts) < inFlightMs)))) {
          throw new RefreshGuardRetryable("a refresh of this login may still be running on another holder (open journal claim); not sending the same token now");
        }
        // An earlier request with this very token has no recorded result (a crash, a kill, a lost answer, a timeout after the send):
        // the provider may have rotated the token. Sending it again would meet a spent token (invalid_grant, and a provider with
        // reuse detection may revoke the whole token family). It is never sent again; only a new login clears it.
        // An open claim whose attempt is recorded as ended without a send (a refusal, a plain failure, a claim whose INSERT only committed
        // after its client timeout) sent nothing: it is closed as failed on any replica, not marked at-risk.
        const unresolved: JournalEntry[] = [];
        for (const e of rows.filter((x) => x.outcome === undefined)) {
          const recorded = e.attemptId && lock.attemptOutcome ? await bounded(lock.attemptOutcome(e.attemptId), callMs, "refresh journal").catch(() => undefined) : undefined;
          if (settledLocally.has(e.id) || (recorded !== undefined && NOT_SENT_OUTCOMES.has(recorded))) {
            await resolveClaim(e.id, "failed", undefined, "no-rotation").catch(() => undefined);
            continue;
          }
          unresolved.push(e);
        }
        const interruptedRows = rows.filter((x) => x.outcome === "interrupted");
        if (unresolved.length > 0 || interruptedRows.length > 0) {
          const why = unresolved.length > 0 ? "unresolved-claim" : interruptedRows.some((x) => x.code === "timeout") ? "timeout" : "interrupted";
          try {
            for (const e of unresolved) await resolveClaim(e.id, "interrupted", undefined, "unresolved");
          } catch (err) {
            warn(`refresh journal write failed (${reason(err)})`);
          }
          // One forensics line when the ambiguity is first found; a repeat refusal is quiet.
          if (unresolved.length > 0) await forensics("at-risk", fingerprint, why);
          deps.onAtRisk?.(account, { fingerprint, reason: why, fresh: unresolved.length > 0 });
          throw new RefreshRefused(`refresh refused: an earlier request for this refresh token has an unknown outcome (${why}), so the provider may have rotated it; it is not sent again, re-login required`, false, fingerprint, undefined, "at-risk");
        }
        deps.onInterrupted?.(account, 0);
        try {
          const by = origin();
          claim = await bounded(lock.claim(fingerprint, holder, by, attempt.id), callMs, "refresh journal");
          openClaims.add(claim);
          attempt.claimAt = Date.now();
          line("refresh_claim", { fingerprint, journalId: claim, seq: by.seq, leaseExpiresAt: new Date(attempt.claimAt + inFlightMs).toISOString() });
          track({ claimTs: new Date(attempt.claimAt).toISOString(), oldFp: fingerprint });
        } catch (err) {
          degrade(err);
          if (failClosed) throw new RefreshGuardRetryable(`refresh journal claim failed (${reason(err)}); not refreshing without it`);
        }
      };

      /** Records a dead-grant answer: journal row, in-process memory and the owner callback, at the first answer. */
      const recordDead = async (fingerprint: string, code: string): Promise<void> => {
        markDead(`${tool}\u0000${identity.name}\u0000${fingerprint}`, code);
        if (claim !== undefined) await resolveClaim(claim, "dead", undefined, code).catch((e) => warn(`refresh journal write failed (${reason(e)})`));
        await forensics("dead", fingerprint, code);
        deps.onDead?.(account, { fingerprint, code, fresh: true });
      };

      let res: IdentityGrantRefresh;
      try {
        res = await refresh(tool, identity, { ...opts, beforePost, observer });
      } catch (err) {
        const dead = deadCodeOf(err);
        // The provider answered with a new refresh token but this process could not keep it (a store error after the answer):
        // the old token is spent and the new one is gone. Closed as interrupted, so the old token is never sent again.
        const persistFailed = attempt.responseOk === true && attempt.rotated === true && claim !== undefined;
        if (persistFailed) {
          await resolveClaim(claim!, "interrupted", undefined, "persist-failed").catch((e) => warn(`refresh journal write failed (${reason(e)})`));
          line("refresh_persist", { storeWrite: "failed", journalWrite: "interrupted", ms: 0 });
          const fp = attempt.old ?? lastFp;
          if (fp) {
            await forensics("at-risk", fp, "persist-failed");
            deps.onAtRisk?.(account, { fingerprint: fp, reason: "interrupted", fresh: true });
          }
          finish("interrupted", "persist-failed");
        } else if (err instanceof RefreshRefused || err instanceof RefreshGuardRetryable) {
          // Refused before any request: nothing was sent. A claim made before such an error is closed as failed.
          markSettled(claim);
          if (claim !== undefined) await resolveClaim(claim, "failed", undefined, "other").catch((e) => warn(`refresh journal write failed (${reason(e)})`));
          const msg = (err as Error).message;
          if (err instanceof RefreshGuardRetryable) {
            if (err.why === "shutdown") {
              refused("shutdown", msg);
              finish("aborted-by-shutdown", "the gateway is stopping");
            } else finish("retryable", msg);
          } else {
            const kind = (err as RefreshRefused).kind;
            const name = kind === "at-risk" ? "ambiguous" : kind;
            refused(name, msg);
            finish(`refused-${name}`, msg);
          }
        } else if (dead !== undefined) {
          const failedFp = (err as OAuthRefreshError).refreshFingerprint ?? attempt.old ?? lastFp ?? "";
          if (REPULL_ADOPT_DEAD_CODES.has(dead)) {
            if (deps.sync) await bounded(deps.sync.pull(tool, identity), callMs * 2, "credential store read").catch(() => undefined);
            const reread = await read(tool, identity, opts?.claudeRegistryPath).catch(() => undefined);
            const rereadFp = reread?.refresh_token ? grantFingerprint(reread) : undefined;
            if (rereadFp !== undefined && rereadFp !== failedFp) {
              if (claim !== undefined) {
                await resolveClaim(claim, "recovered", rereadFp, dead).catch((e) => warn(`refresh journal write failed (${reason(e)})`));
              }
              deps.onGrantSeen?.(account, rereadFp);
              track({ newFp: rereadFp });
              finish("adopted", dead, { oldFingerprint: failedFp || null, newFingerprint: rereadFp });
              if (!degraded) deps.onHealthy?.(account);
              return settle(adopted(tool, identity, rereadFp));
            }
          }
          await recordDead(failedFp, dead);
          finish("dead", dead);
        } else if (claim !== undefined && err instanceof OAuthRefreshError && err.timedOut) {
          // The request was sent and no usable answer came: the provider may have rotated the token. Closed as interrupted; the token is never sent again.
          const kind = (err as OAuthRefreshError).unknownKind ?? "timeout";
          const fp = attempt.old ?? lastFp;
          await resolveClaim(claim, "interrupted", undefined, kind).catch((e) => warn(`refresh journal write failed (${reason(e)})`));
          if (fp) await forensics("at-risk", fp, kind);
          if (fp) deps.onAtRisk?.(account, { fingerprint: fp, reason: kind === "timeout" ? "timeout" : "interrupted", fresh: true });
          finish("interrupted", kind);
        } else if (claim !== undefined) {
          markSettled(claim);
          await resolveClaim(claim, "failed", undefined, failureCodeOf(err)).catch((e) => warn(`refresh journal write failed (${reason(e)})`));
          finish("failed", failureCodeOf(err));
        } else finish("failed", failureCodeOf(err));
        await pushBack(tool, identity, []);
        count("failure");
        throw err;
      }
      // Under the lock, before the journal resolves: another replica must never pull the spent grant once the lock is free.
      const persistStarted = Date.now();
      const stored = await pushBack(tool, identity, res.written ?? []);
      if (res.outcome === "refreshed" && res.beforeFingerprint && res.afterFingerprint && res.beforeFingerprint !== res.afterFingerprint) {
        markRotatedOut(`${tool}\u0000${identity.name}\u0000${res.beforeFingerprint}`);
        deps.onInterrupted?.(account, 0);
      }
      if (claim !== undefined) {
        const lost = res.outcome === "failed" && res.afterFingerprint !== undefined;
        const outcome: JournalOutcome = res.outcome === "refreshed" ? "refreshed" : lost ? "lost" : res.outcome === "failed" ? "failed" : "recovered";
        const id = claim;
        if (lost && res.beforeFingerprint) markRotatedOut(`${tool}\u0000${identity.name}\u0000${res.beforeFingerprint}`);
        let journalWrite = "ok";
        await resolveClaim(id, outcome, outcome === "refreshed" || lost ? res.afterFingerprint : undefined, !stored && outcome === "refreshed" ? "store-unsynced" : undefined).catch((e) => {
          journalWrite = "failed";
          warn(`refresh journal write failed (${reason(e)})`);
        });
        line("refresh_persist", { storeWrite: deps.sync ? (stored ? "ok" : "failed") : "n/a", journalWrite, ms: Date.now() - persistStarted });
        track({ ...(res.afterFingerprint ? { newFp: res.afterFingerprint } : {}) });
        // A fixed code, never `res.detail`: it can hold store paths and raw store error text.
        finish(outcome, outcome === "lost" ? "no-store-written" : outcome, { oldFingerprint: res.beforeFingerprint ?? null, newFingerprint: res.afterFingerprint ?? null });
      }
      if (!degraded) deps.onHealthy?.(account);
      return settle(res);
    } finally {
      if (claim !== undefined) openClaims.delete(claim);
      await bounded(lock.release(), callMs, "refresh lock release").catch((e) => warn(`refresh lock release failed (${reason(e)})`));
      // The attempt rows are written best effort; the refresh itself never waited for them.
      await Promise.race([Promise.allSettled(pendingWrites), sleep(2_000)]);
    }
  }) as RefreshFn;
  if (!deps.sync) return guarded;
  const sync = deps.sync;
  return ((tool, identity, opts) => sync.run({ provider: tool, identity: identity.name }, () => guarded(tool, identity, opts))) as RefreshFn;
}
