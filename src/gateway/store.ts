import { projectReportDates } from "./project-report-dates.ts";
import type { CostBackfillSummary } from "./cost-backfill-pg.ts";
import type { AgentTokenRecord, BrowserBinding, BrowserPairing } from "../browser/types.ts";
import type { DeviceBinding, DevicePairing } from "./device/types.ts";
import type { AgyTelemetryIngestResult, AgyTelemetryStoreEntry, GatewayApp, IdentityUsageRow, InflightRequestRow, ModelDailyUsageRow, ToolsDailyFilter, ToolsDailyView, ToolsRevision, ModelUsageRow, SessionIdentityUsageRow, TokenRecord, UsageHistoryFilter, UsageHistoryRow, UsageHistoryStored, UsageRow } from "./types.ts";
import { priceNullCostGroup } from "./usage.ts";
import { addDays, attributeShapes, capNewestDays, foldApps, parseToolNames, TOOLS_DAILY_MAX_ROWS, type ToolShape } from "./tools-rollup.ts";
import type { RollupToolsArgs, RollupToolsResult } from "./tools-rollup-pg.ts";
import { projectLabelFromSession, PROJECT_SESSION_EVIDENCE_PREVIOUS_DAYS, PROJECT_SESSION_EVIDENCE_NEXT_DAYS, type RollupProjectsArgs, type RollupProjectsResult } from "./projects-rollup-pg.ts";
import { HISTORICAL_INGEST_APP } from "./historical-ingest.ts";
import { ARCHIVE_PROJECT_TOOLS, decodeProjectKey, resolveWindowProjects, type WindowActivity, type WindowBucket } from "./transcript-project.ts";
import type { ProjectSessionsFilter, ProjectSessionsView, ProjectsDailyFilter, ProjectsDailyRow, ProjectsDailyView, ProjectsDiagnostics, RetainedSessionPreview } from "./types.ts";
import {
  CONCURRENCY_SAMPLE_PRUNE_INTERVAL_MS,
  CONCURRENCY_SAMPLE_RETENTION_MS,
  mergeSessionRequestIntervals,
  noSessionIntervalKey,
  SESSION_INTERVAL_LOOKBACK_MS,
  truncateConcurrencySampleTime,
  type ConcurrencySampleInput,
  type SessionActivityIntervalsResult,
  type SessionRequestSample,
} from "./concurrency.ts";

/** The message for any attempt to reuse or extend a revoked app. */
export function revokedMessage(name: string): string {
  return `app "${name}" is revoked; a revoked app stays revoked and its tokens never work again. Register a new name.`;
}

/** Thrown by a store when a write would revive or extend a revoked (or missing) app. A revoked app is final. */
export class AppRevokedError extends Error {
  constructor(readonly app: string) {
    super(revokedMessage(app));
    this.name = "AppRevokedError";
  }
}

/** Narrows a session read. `sessionKeys` limits it to those sessions (an empty list means all). */
export interface SessionUsageFilter {
  provider?: string;
  app?: string;
  sessionKeys?: string[];
  /** Keeps only sessions whose key starts with this text (plain prefix, never a pattern). Empty means no limit. */
  sessionPrefix?: string;
  /**
   * Also returns the groups with no served request (only rejected, failed or aborted ones) as rows with `turns` 0. Their first and last time are
   * those of their failed requests. Off by default: a session list shows served requests only. The console reads them to explain the failed requests
   * of the request ledger.
   */
  includeFailedOnly?: boolean;
}

export interface GatewayStore {
  getApp(name: string): Promise<GatewayApp | undefined>;
  listApps(): Promise<GatewayApp[]>;
  /** Creates or updates an app. Throws AppRevokedError when the stored app is revoked (a revoked app is never changed). */
  putApp(app: GatewayApp): Promise<void>;
  /**
   * Sets ONLY the default project (`org/repo`, or null to clear) of an existing app, whatever its state: a revoked app stays revoked.
   * False, and no change, when the app does not exist.
   */
  setAppDefaultProject(name: string, defaultProject: string | null): Promise<boolean>;
  /** Creates an app only when its name is free (active or revoked). False, and no change, when any app already holds the name. */
  createApp(app: GatewayApp): Promise<boolean>;
  /** Adds a token only to an existing active app; throws AppRevokedError otherwise. */
  addToken(rec: TokenRecord): Promise<void>;
  tokensFor(app: string): Promise<TokenRecord[]>;
  expireTokens(app: string, at: string): Promise<void>;
  /** Caps the expiry of every token of the app whose prefix starts with `mark` (no expiry, or one after `at`) to `at`. */
  capMarkedTokens(app: string, mark: string, at: string): Promise<void>;
  /** Deletes the tokens of the app whose prefix starts with `mark` and whose expiry is before `before`. */
  pruneMarkedTokens(app: string, mark: string, before: string): Promise<void>;
  /**
   * Caps the expiry (no expiry, or one after `at`) to `at` for every device-minted token (record with `device` set) that matches the
   * filter: one app, one device, or both. An empty filter matches every device token.
   */
  capDeviceTokens(filter: { app?: string; device?: string }, at: string): Promise<void>;
  /** Deletes the device-minted tokens of the app whose expiry is before `before`. */
  pruneDeviceTokens(app: string, before: string): Promise<void>;
  /** Marks the app revoked and stops every token of it now (expiresAt set to the revoke time). */
  revokeApp(name: string): Promise<void>;
  /** Calls `onApp` with the app name whenever any replica changes an app or its tokens. Returns an unlisten function. Optional: a store without it relies on the periodic refresh. */
  listenAppChanges?(onApp: (name: string) => void): Promise<() => Promise<void>>;
  /** Sends a control notice on the app-change channel (payload starts with "!", so no app name can equal it). A cache uses it to check that its subscription is alive. */
  pingAppChanges?(payload: string): Promise<void>;
  appendUsage(rows: UsageRow[]): Promise<void>;
  /**
   * Atomically deduplicates and records out-of-band `agy` telemetry events into `gateway_usage`.
   * Duplicate `eventKey`s are skipped and counted in `duplicates`.
   */
  ingestAgyTelemetry(entries: readonly AgyTelemetryStoreEntry[]): Promise<AgyTelemetryIngestResult>;
  /**
   * Served requests (status ok) that carry a session key, per session key, provider, app and account, for rows at or after
   * `since` (before `until` when given). A session that changed account has one row per account.
   */
  usageBySession(since: Date, until?: Date, filter?: SessionUsageFilter): Promise<SessionIdentityUsageRow[]>;
  /**
   * The prompt token count (input plus cache read) of the newest served model request of one conversation on one model, for rows at or
   * after `since`. Undefined when the ledger holds none. Read only on a Google generic 400, never on the hot path.
   */
  lastPromptTokens(app: string, sessionKey: string, model: string, since: Date): Promise<number | undefined>;
  usageSince(app: string, since: Date): Promise<number>;
  /** usageSince for every app at once (one ledger scan), keyed by app; apps with no rows are absent. */
  usageTotalsSince(since: Date): Promise<Map<string, number>>;
  /** The newest ledger row time (ISO) per app for rows at or after `since`; apps with no rows are absent. */
  lastUsedSince(since: Date): Promise<Map<string, string>>;
  /** Counts one side or served request for the app on `day` (YYYY-MM-DD, Bangkok day) and returns the day's count so far. Shared by every replica. */
  bumpSideCount(app: string, day: string, signal?: AbortSignal): Promise<number>;
  /** Ledger totals per provider and identity for rows at or after `since` (before `until` when given). */
  usageByIdentity(since: Date, until?: Date): Promise<IdentityUsageRow[]>;
  /** Ledger totals per provider, identity, app and model for rows at or after `since` (before `until` when given). `byRouteKind` also splits by `routeKind`. */
  usageByModel(since: Date, until?: Date, opts?: { byRouteKind?: boolean }): Promise<ModelUsageRow[]>;
  /** Ledger totals per day (bucketed in the IANA zone `tz`), provider, identity and model; apps are summed, or kept apart when `byApp` is true. Same window as usageByModel. */
  usageByModelDaily(since: Date, until: Date | undefined, tz: string, byApp?: boolean): Promise<ModelDailyUsageRow[]>;
  /** Rolls the ledger up into the daily tool rollup (idempotent; safe on every replica; see tools-rollup-pg.ts). The memory store has no rollup and computes on read. */
  rollupToolsDaily(zone: string, opts?: RollupToolsArgs): Promise<RollupToolsResult>;
  /** The daily tool rollup rows, or undefined when the rollup has never run. `zone` names the day zone the caller expects; the memory store cuts days in it. */
  usageToolsDaily(filter: ToolsDailyFilter, zone: string, maxRows?: number): Promise<ToolsDailyView | undefined>;
  /** The cheap revision of the served rollup (one row read), or undefined when the rollup has never run. */
  usageToolsRevision(zone: string): Promise<ToolsRevision | undefined>;
  /** Rolls the ledger up into the daily project rollup (idempotent; safe on every replica; see projects-rollup-pg.ts). The memory store computes on read. */
  rollupProjectsDaily(zone: string, opts?: RollupProjectsArgs): Promise<RollupProjectsResult>;
  /** Prices stored rows that have tokens and no cost, a bounded part per call (cost-backfill-pg.ts). The memory store has nothing to do. */
  backfillCosts(opts?: { wide?: boolean; now?: Date; ready?: () => boolean }): Promise<CostBackfillSummary>;
  /** The daily project rollup rows, or undefined when the rollup has never run. */
  usageProjectSessions(filter: ProjectSessionsFilter, zone: string): Promise<ProjectSessionsView | undefined>;
  usageProjectsDaily(filter: ProjectsDailyFilter, zone: string, maxRows?: number): Promise<ProjectsDailyView | undefined>;
  /** Read-only counts that show where unattributed usage comes from. Undefined when the store has no database (the memory store). */
  usageRetainedSessions(): Promise<RetainedSessionPreview | undefined>;
  usageProjectsDiagnostics(): Promise<ProjectsDiagnostics | undefined>;
  /**
   * Imports history rows by source, generation, provider, identity, day and model.
   * Host snapshots keep the accepted row when a reimport reduces usage or narrows coverage.
   * A new generation adds rows.
   */
  upsertUsageHistory(rows: UsageHistoryRow[]): Promise<void>;
  /** History rows, by default the latest generation of each source, optionally for one source, provider, identity or generation, sorted by provider, identity, day, model. */
  usageHistory(filter?: UsageHistoryFilter): Promise<UsageHistoryStored[]>;
  putBrowserBinding(b: BrowserBinding): Promise<void>;
  getBrowserBinding(name: string): Promise<BrowserBinding | undefined>;
  listBrowserBindings(): Promise<BrowserBinding[]>;
  revokeBrowserBinding(name: string): Promise<void>;
  /** Records the last time a browser authenticated; changes nothing else (so it cannot undo a revoke). */
  touchBrowserBinding(name: string, at: string): Promise<void>;
  /** Stores only the hash; the binding name goes in the `app` field of the returned records. */
  addBrowserToken(binding: string, prefix: string, hash: string): Promise<void>;
  /** Drops every browser token issued for a binding (used when a revoked name is reused). */
  deleteBrowserTokens(binding: string): Promise<void>;
  /** The browser token with this prefix (binding name in `app`), or undefined. */
  browserTokenByPrefix(prefix: string): Promise<TokenRecord | undefined>;
  putPairing(p: BrowserPairing): Promise<void>;
  /** Returns expired pairings too; the caller enforces expiry. */
  getPairing(code: string): Promise<BrowserPairing | undefined>;
  deletePairing(code: string): Promise<void>;
  /** Removes every pairing whose expiry is at or before `now`. */
  deleteExpiredPairings(now: Date): Promise<void>;
  /** Atomically deletes the pairing and returns it; undefined if it was already gone (so only one caller wins). */
  claimPairing(code: string): Promise<BrowserPairing | undefined>;
  addAgentToken(r: AgentTokenRecord): Promise<void>;
  /** Returns undefined once the token is revoked. A token stored with no provider comes back with none. */
  agentTokenByPrefix(prefix: string): Promise<AgentTokenRecord | undefined>;
  /** Revokes the agent tokens of one (provider, identity). Without `provider`: those of the identity under every provider, and those with no provider. */
  revokeAgentTokens(identity: string, provider?: string): Promise<void>;
  /** Revokes only the agent tokens of the identity that have no provider (stored before tokens were per provider). */
  revokeUnscopedAgentTokens(identity: string): Promise<void>;
  putDeviceBinding(b: DeviceBinding): Promise<void>;
  getDeviceBinding(name: string): Promise<DeviceBinding | undefined>;
  /** The device whose token has this prefix (any state), or undefined. */
  deviceBindingByPrefix(prefix: string): Promise<DeviceBinding | undefined>;
  listDeviceBindings(): Promise<DeviceBinding[]>;
  /** Marks the device revoked. Its token and every later app token request stop at once. */
  revokeDeviceBinding(name: string): Promise<void>;
  /** Records the last time a device authenticated; changes nothing else (so it cannot undo a revoke). */
  touchDeviceBinding(name: string, at: string): Promise<void>;
  putDevicePairing(p: DevicePairing): Promise<void>;
  /** Returns expired pairings too; the caller enforces expiry. */
  getDevicePairing(id: string): Promise<DevicePairing | undefined>;
  /** Attaches the sealed grant and the binding to a pairing that is not yet approved and not expired. False, and no change, otherwise (so only one approval wins). */
  approveDevicePairing(id: string, binding: string, sealed: string, now: Date): Promise<boolean>;
  /** Atomically deletes an approved, unexpired pairing and returns it; undefined otherwise (so only one poll gets the grant). */
  claimDevicePairing(id: string, now: Date): Promise<DevicePairing | undefined>;
  deleteDevicePairing(id: string): Promise<void>;
  /** Deletes the expired pairings. Returns the device bindings that expired approved grants named (never collected), so the caller can revoke them. */
  deleteExpiredDevicePairings(now: Date): Promise<string[]>;
  /** How many pairings the table holds, expired ones included (call deleteExpiredDevicePairings first). */
  countDevicePairings(): Promise<number>;
  /** Registers or updates a live in-flight model request (upsert). */
  recordInflightStart(row: InflightRequestRow): Promise<void>;
  /** Refreshes `heartbeatAt` for active in-flight requests so long streams stay live past the stale TTL. */
  touchInflight(requestIds: readonly string[], now: Date): Promise<void>;
  /** Removes an in-flight request when its response or stream finishes or aborts. */
  recordInflightEnd(requestId: string): Promise<void>;
  /** Lists live in-flight requests (`heartbeatAt >= staleBefore`) and opportunistically deletes stale rows older than `staleBefore`. */
  listInflight(staleBefore: Date): Promise<InflightRequestRow[]>;
  /**
   * Reads bounded active session intervals overlapping `[since, until)` for peak concurrency
   * sweep-line calculation, splitting on idle gaps > `AGENT_ACTIVE_WINDOW_MS` (10 min).
   * Orders newest first so row-cap truncation always preserves the most recent buckets.
   * Uses `SET LOCAL statement_timeout` on Postgres and stays transaction-pooler safe.
   */
  sessionActivityIntervals(
    since: Date,
    until: Date,
    opts?: { provider?: string; maxRows?: number; clipEnd?: Date },
  ): Promise<SessionActivityIntervalsResult>;
  /**
   * Upserts a live-parity running-agent concurrency snapshot truncated to the 30 s boundary.
   * Uses `GREATEST` on conflict so HA replicas never lower a recorded peak.
   * Stores `provider = ''` for `total` plus one row per non-empty provider in `byProvider`.
   */
  recordConcurrencySample(sample: ConcurrencySampleInput): Promise<void>;
  /**
   * Returns a map of bucket start epoch ms -> max `running_count` within `[since, until)`
   * for `opts.provider ?? ''`.
   */
  concurrencySamplePeaks(
    since: Date,
    until: Date,
    bucketMs: number,
    opts?: { provider?: string },
  ): Promise<Map<number, number>>;
}

export class MemoryGatewayStore implements GatewayStore {
  private apps = new Map<string, GatewayApp>();
  private tokens: TokenRecord[] = [];
  private usage: UsageRow[] = [];
  private agyTelemetryKeys = new Set<string>();
  private inflight = new Map<string, InflightRequestRow>();
  private bindings = new Map<string, BrowserBinding>();
  private browserTokens: TokenRecord[] = [];
  private pairings = new Map<string, BrowserPairing>();
  private agentTokens: AgentTokenRecord[] = [];
  private deviceBindings = new Map<string, DeviceBinding>();
  private devicePairings = new Map<string, DevicePairing>();
  private concurrencySamples = new Map<string, { sampledAtMs: number; provider: string; runningCount: number }>();
  private lastConcurrencyPruneMs = 0;

  constructor(private readonly now: () => number = Date.now) {}

  async getApp(name: string): Promise<GatewayApp | undefined> {
    const app = this.apps.get(name);
    return app ? { ...app } : undefined;
  }

  async listApps(): Promise<GatewayApp[]> {
    return [...this.apps.values()].map((a) => ({ ...a }));
  }

  private appListeners = new Set<(name: string) => void>();

  private changed(name: string): void {
    for (const l of [...this.appListeners]) {
      try {
        l(name);
      } catch {
        // a failing listener must not fail the write
      }
    }
  }

  async listenAppChanges(onApp: (name: string) => void): Promise<() => Promise<void>> {
    this.appListeners.add(onApp);
    return async () => {
      this.appListeners.delete(onApp);
    };
  }

  async pingAppChanges(payload: string): Promise<void> {
    this.changed(payload);
  }

  /** Drops every listener without telling it, as a lost database connection would (for tests). */
  dropListeners(): void {
    this.appListeners.clear();
  }

  async putApp(app: GatewayApp): Promise<void> {
    if (this.apps.get(app.name)?.state === "revoked") throw new AppRevokedError(app.name);
    this.apps.set(app.name, { ...app });
    this.changed(app.name);
  }

  async setAppDefaultProject(name: string, defaultProject: string | null): Promise<boolean> {
    const cur = this.apps.get(name);
    if (!cur) return false;
    const { defaultProject: _prev, ...rest } = cur;
    this.apps.set(name, defaultProject === null ? rest : { ...rest, defaultProject });
    this.changed(name);
    return true;
  }

  async createApp(app: GatewayApp): Promise<boolean> {
    if (this.apps.has(app.name)) return false;
    this.apps.set(app.name, { ...app });
    this.changed(app.name);
    return true;
  }

  async addToken(rec: TokenRecord): Promise<void> {
    if (this.apps.get(rec.app)?.state !== "active") throw new AppRevokedError(rec.app);
    this.tokens.push({ ...rec });
    this.changed(rec.app);
  }

  async tokensFor(app: string): Promise<TokenRecord[]> {
    return this.tokens.filter((t) => t.app === app).map((t) => ({ ...t }));
  }

  /** Sets expiresAt on every token of the app that has no expiry yet. */
  async expireTokens(app: string, at: string): Promise<void> {
    for (const t of this.tokens) {
      if (t.app === app && t.expiresAt === undefined) t.expiresAt = at;
    }
    this.changed(app);
  }

  async capMarkedTokens(app: string, mark: string, at: string): Promise<void> {
    for (const t of this.tokens) {
      if (t.app === app && t.prefix.startsWith(mark) && (t.expiresAt === undefined || Date.parse(t.expiresAt) > Date.parse(at))) t.expiresAt = at;
    }
    this.changed(app);
  }

  async pruneMarkedTokens(app: string, mark: string, before: string): Promise<void> {
    const keep = this.tokens.filter((t) => !(t.app === app && t.prefix.startsWith(mark) && t.expiresAt !== undefined && Date.parse(t.expiresAt) < Date.parse(before)));
    if (keep.length === this.tokens.length) return;
    this.tokens.length = 0;
    this.tokens.push(...keep);
    this.changed(app);
  }

  async capDeviceTokens(filter: { app?: string; device?: string }, at: string): Promise<void> {
    const apps = new Set<string>();
    for (const t of this.tokens) {
      if (t.device === undefined || (filter.app !== undefined && t.app !== filter.app) || (filter.device !== undefined && t.device !== filter.device)) continue;
      if (t.expiresAt === undefined || Date.parse(t.expiresAt) > Date.parse(at)) {
        t.expiresAt = at;
        apps.add(t.app);
      }
    }
    for (const a of apps) this.changed(a);
  }

  async pruneDeviceTokens(app: string, before: string): Promise<void> {
    const keep = this.tokens.filter((t) => !(t.app === app && t.device !== undefined && t.expiresAt !== undefined && Date.parse(t.expiresAt) < Date.parse(before)));
    if (keep.length === this.tokens.length) return;
    this.tokens.length = 0;
    this.tokens.push(...keep);
    this.changed(app);
  }

  async revokeApp(name: string): Promise<void> {
    const app = this.apps.get(name);
    if (!app) return;
    app.state = "revoked";
    const at = new Date().toISOString();
    for (const t of this.tokens) {
      if (t.app === name && (t.expiresAt === undefined || Date.parse(t.expiresAt) > Date.parse(at))) t.expiresAt = at;
    }
    this.changed(name);
  }

  async appendUsage(rows: UsageRow[]): Promise<void> {
    for (const r of rows) this.usage.push({ ...r });
  }

  async ingestAgyTelemetry(entries: readonly AgyTelemetryStoreEntry[]): Promise<AgyTelemetryIngestResult> {
    let accepted = 0;
    let duplicates = 0;
    const acceptedKeys: string[] = [];
    for (const entry of entries) {
      if (this.agyTelemetryKeys.has(entry.eventKey)) {
        duplicates += 1;
        continue;
      }
      this.agyTelemetryKeys.add(entry.eventKey);
      this.usage.push({ ...entry.row });
      accepted += 1;
      acceptedKeys.push(entry.eventKey);
    }
    return { accepted, duplicates, acceptedKeys };
  }

  private sideCounts = new Map<string, number>();

  async bumpSideCount(app: string, day: string, _signal?: AbortSignal): Promise<number> {
    const key = `${app}\u0000${day}`;
    const n = (this.sideCounts.get(key) ?? 0) + 1;
    this.sideCounts.set(key, n);
    return n;
  }

  async lastPromptTokens(app: string, sessionKey: string, model: string, since: Date): Promise<number | undefined> {
    const from = since.getTime();
    let best: UsageRow | undefined;
    for (const r of this.usage) {
      if (r.app !== app || r.sessionKey !== sessionKey || r.status !== "ok" || (r.routeKind !== undefined && r.routeKind !== "model")) continue;
      if (r.model !== model && r.requestedModel !== model) continue;
      if (Date.parse(r.ts) < from || (best && Date.parse(r.ts) < Date.parse(best.ts))) continue;
      best = r;
    }
    return best ? best.inputTokens + best.cacheReadTokens : undefined;
  }

  /** Sum of input, output and cache-write tokens for the app at or after `since` (the daily-cap rule). */
  async usageSince(app: string, since: Date): Promise<number> {
    const cutoff = since.getTime();
    let total = 0;
    for (const r of this.usage) {
      if (r.app === app && Date.parse(r.ts) >= cutoff) total += r.inputTokens + r.outputTokens + r.cacheWriteTokens;
    }
    return total;
  }

  async usageTotalsSince(since: Date): Promise<Map<string, number>> {
    const cutoff = since.getTime();
    const out = new Map<string, number>();
    for (const r of this.usage) {
      if (r.app === HISTORICAL_INGEST_APP) continue;
      if (Date.parse(r.ts) >= cutoff) out.set(r.app, (out.get(r.app) ?? 0) + r.inputTokens + r.outputTokens + r.cacheWriteTokens);
    }
    return out;
  }

  async lastUsedSince(since: Date): Promise<Map<string, string>> {
    const cutoff = since.getTime();
    const out = new Map<string, string>();
    for (const r of this.usage) {
      if (r.app === HISTORICAL_INGEST_APP) continue;
      const t = Date.parse(r.ts);
      if (t >= cutoff && (out.get(r.app) === undefined || t > Date.parse(out.get(r.app)!))) out.set(r.app, new Date(t).toISOString());
    }
    return out;
  }

  async usageBySession(since: Date, until?: Date, filter: SessionUsageFilter = {}): Promise<SessionIdentityUsageRow[]> {
    const from = since.getTime();
    const to = until?.getTime() ?? Infinity;
    const keys = filter.sessionKeys && filter.sessionKeys.length > 0 ? new Set(filter.sessionKeys) : undefined;
    const by = new Map<string, SessionIdentityUsageRow>();
    const projectAt = new Map<string, number>();
    const failed = new Map<string, { n: number; first: number; last: number; firstTs: string; lastTs: string; app: string; project?: string; projectAt: number }>();
    for (const r of this.usage) {
      if (r.app === HISTORICAL_INGEST_APP) continue;
      const t = Date.parse(r.ts);
      if (t < from || t >= to || !r.sessionKey || r.identity === "-") continue;
      // Meta rows written before 5 Dec 2026 (model lists, usage reads) carry a session key but are not agent turns.
      if (r.routeKind === "side" || r.routeKind === "account") continue;
      if ((filter.provider && r.provider !== filter.provider) || (filter.app && r.app !== filter.app) || (keys && !keys.has(r.sessionKey))) continue;
      if (filter.sessionPrefix && !r.sessionKey.startsWith(filter.sessionPrefix)) continue;
      const key = `${r.sessionKey}\u0000${r.provider}\u0000${r.app}\u0000${r.identity}`;
      const rowProject = typeof r.project === "string" && r.project.trim() !== "" ? r.project.trim() : undefined;
      if (r.status !== "ok") {
        const f = failed.get(key) ?? { n: 0, first: t, last: t, firstTs: r.ts, lastTs: r.ts, app: r.app, projectAt: -Infinity };
        f.n += 1;
        if (t < f.first) {
          f.first = t;
          f.firstTs = r.ts;
        }
        if (t > f.last) {
          f.last = t;
          f.lastTs = r.ts;
        }
        if (rowProject && t >= f.projectAt) {
          f.project = rowProject;
          f.projectAt = t;
        }
        failed.set(key, f);
        continue;
      }
      let a = by.get(key);
      if (!a) {
        a = { sessionKey: r.sessionKey, provider: r.provider, app: r.app, client: r.client ?? null, identity: r.identity, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, failedRequests: 0, toolCalls: 0, toolErrors: 0, models: [], firstTs: r.ts, lastTs: r.ts };
        by.set(key, a);
      }
      if (rowProject && t >= (projectAt.get(key) ?? -Infinity)) {
        a.project = rowProject;
        projectAt.set(key, t);
      }
      a.turns += 1;
      a.inputTokens += r.inputTokens;
      a.outputTokens += r.outputTokens;
      a.cacheReadTokens += r.cacheReadTokens;
      a.cacheWriteTokens += r.cacheWriteTokens;
      a.toolCalls += r.toolCalls ?? 0;
      a.toolErrors += r.toolErrors ?? 0;
      if (r.model && !a.models.includes(r.model)) a.models.push(r.model);
      if (r.estCostUsd !== undefined) a.estCostUsd += r.estCostUsd;
      else {
        // Stored without a cost: price from tokens and model now (the ledger is not rewritten).
        const priced = priceNullCostGroup({ provider: r.provider, identity: r.identity, app: r.app, model: r.model ?? null, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: r.cacheWriteTokens, ...(r.cacheWrite1hTokens ? { cacheWrite1hTokens: r.cacheWrite1hTokens } : {}), requests: 1 });
        a.estCostUsd += priced.cost;
        a.unpricedRequests += priced.unpriced;
      }
      if (r.client && (!a.client || r.client > a.client)) a.client = r.client;
      if (t < Date.parse(a.firstTs)) a.firstTs = r.ts;
      if (t > Date.parse(a.lastTs)) a.lastTs = r.ts;
    }
    // A group with no served request is not listed: it has no cost or tokens to show. Failures count only inside a listed group,
    // unless the caller asks for the groups with failures only (then they come with `turns` 0 and the times of their failed requests).
    for (const [key, f] of failed) {
      const a = by.get(key);
      if (a) a.failedRequests = f.n;
      else if (filter.includeFailedOnly) {
        const [sessionKey, provider, app, identity] = key.split("\u0000") as [string, string, string, string];
        by.set(key, { sessionKey, provider, app, client: null, ...(f.project ? { project: f.project } : {}), identity, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, failedRequests: f.n, toolCalls: 0, toolErrors: 0, models: [], firstTs: f.firstTs, lastTs: f.lastTs });
      }
    }
    for (const a of by.values()) a.models.sort();
    return [...by.values()].sort((x, y) => x.sessionKey.localeCompare(y.sessionKey) || x.identity.localeCompare(y.identity));
  }

  async usageByIdentity(since: Date, until?: Date): Promise<IdentityUsageRow[]> {
    const from = since.getTime();
    const to = until?.getTime() ?? Infinity;
    const by = new Map<string, IdentityUsageRow>();
    for (const r of this.usage) {
      if (r.app === HISTORICAL_INGEST_APP) continue;
      const t = Date.parse(r.ts);
      if (t < from || t >= to) continue;
      const key = `${r.provider}\u0000${r.identity}\u0000${r.app}`;
      let a = by.get(key);
      if (!a) {
        a = { provider: r.provider, identity: r.identity, app: r.app, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 0 };
        by.set(key, a);
      }
      a.inputTokens += r.inputTokens;
      a.outputTokens += r.outputTokens;
      a.cacheReadTokens += r.cacheReadTokens;
      a.cacheWriteTokens += r.cacheWriteTokens;
      a.requests += 1;
      if (r.estCostUsd !== undefined) a.estCostUsd += r.estCostUsd;
      else {
        // Stored without a cost: price from tokens and model now (the ledger is not rewritten).
        const priced = priceNullCostGroup({ provider: r.provider, identity: r.identity, app: r.app, model: r.model ?? null, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: r.cacheWriteTokens, ...(r.cacheWrite1hTokens ? { cacheWrite1hTokens: r.cacheWrite1hTokens } : {}), requests: 1 });
        a.estCostUsd += priced.cost;
        a.unpricedRequests += priced.unpriced;
      }
    }
    return [...by.values()];
  }

  async usageByModel(since: Date, until?: Date, opts?: { byRouteKind?: boolean }): Promise<ModelUsageRow[]> {
    const from = since.getTime();
    const to = until?.getTime() ?? Infinity;
    const byRouteKind = opts?.byRouteKind === true;
    const by = new Map<string, ModelUsageRow>();
    for (const r of this.usage) {
      if (r.app === HISTORICAL_INGEST_APP) continue;
      const t = Date.parse(r.ts);
      if (t < from || t >= to) continue;
      const model = r.model ?? null;
      const routeKind = byRouteKind ? (r.routeKind ?? null) : undefined;
      const key = byRouteKind
        ? `${r.provider}\u0000${r.identity}\u0000${r.app}\u0000${model ?? ""}\u0000${routeKind ?? ""}`
        : `${r.provider}\u0000${r.identity}\u0000${r.app}\u0000${model ?? ""}`;
      let a = by.get(key);
      if (!a) {
        a = { provider: r.provider, identity: r.identity, app: r.app, model, ...(byRouteKind ? { routeKind } : {}), inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 0, firstTs: r.ts, lastTs: r.ts };
        by.set(key, a);
      }
      a.inputTokens += r.inputTokens;
      a.outputTokens += r.outputTokens;
      a.cacheReadTokens += r.cacheReadTokens;
      a.cacheWriteTokens += r.cacheWriteTokens;
      a.requests += 1;
      if (r.estCostUsd !== undefined) a.estCostUsd += r.estCostUsd;
      else {
        // Stored without a cost: price from tokens and model now (the ledger is not rewritten).
        const priced = priceNullCostGroup({ provider: r.provider, identity: r.identity, app: r.app, model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: r.cacheWriteTokens, ...(r.cacheWrite1hTokens ? { cacheWrite1hTokens: r.cacheWrite1hTokens } : {}), requests: 1 });
        a.estCostUsd += priced.cost;
        a.unpricedRequests += priced.unpriced;
      }
      if (t < Date.parse(a.firstTs!)) a.firstTs = r.ts;
      if (t > Date.parse(a.lastTs!)) a.lastTs = r.ts;
    }
    return [...by.values()];
  }

  async usageByModelDaily(since: Date, until: Date | undefined, tz: string, byApp = false): Promise<ModelDailyUsageRow[]> {
    const from = since.getTime();
    const to = until?.getTime() ?? Infinity;
    const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
    const by = new Map<string, ModelDailyUsageRow>();
    for (const r of this.usage) {
      if (r.app === HISTORICAL_INGEST_APP) continue;
      const t = Date.parse(r.ts);
      if (t < from || t >= to) continue;
      const model = r.model ?? null;
      const day = dayOf.format(new Date(t));
      const key = `${day}\u0000${r.provider}\u0000${r.identity}\u0000${byApp ? r.app : ""}\u0000${model ?? ""}`;
      let a = by.get(key);
      if (!a) {
        a = { day, provider: r.provider, identity: r.identity, ...(byApp ? { app: r.app } : {}), model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 0 };
        by.set(key, a);
      }
      a.inputTokens += r.inputTokens;
      a.outputTokens += r.outputTokens;
      a.cacheReadTokens += r.cacheReadTokens;
      a.cacheWriteTokens += r.cacheWriteTokens;
      a.requests += 1;
      if (r.estCostUsd !== undefined) a.estCostUsd += r.estCostUsd;
      else {
        const priced = priceNullCostGroup({ provider: r.provider, identity: r.identity, app: r.app, model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: r.cacheWriteTokens, ...(r.cacheWrite1hTokens ? { cacheWrite1hTokens: r.cacheWrite1hTokens } : {}), requests: 1 });
        a.estCostUsd += priced.cost;
        a.unpricedRequests += priced.unpriced;
      }
    }
    return [...by.values()].sort((x, y) => x.day.localeCompare(y.day) || x.provider.localeCompare(y.provider) || x.identity.localeCompare(y.identity) || (x.app ?? "").localeCompare(y.app ?? "") || (x.model === null ? 1 : 0) - (y.model === null ? 1 : 0) || (x.model ?? "").localeCompare(y.model ?? ""));
  }


  async rollupToolsDaily(): Promise<RollupToolsResult> {
    return { chunks: 0, rolledThrough: null, behind: false, skipped: false };
  }

  async usageToolsDaily(filter: ToolsDailyFilter, zone: string, maxRows = TOOLS_DAILY_MAX_ROWS): Promise<ToolsDailyView | undefined> {
    const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
    const by = new Map<string, ToolShape>();
    let toolDataFrom: string | null = null;
    let last = "";
    let lastTs = "";
    for (const r of this.usage) {
      if (r.app === HISTORICAL_INGEST_APP) continue;
      const day = dayOf.format(new Date(r.ts));
      if (day > last) last = day;
      if (r.ts > lastTs) lastTs = r.ts;
      if ((filter.from && day < filter.from) || (filter.to && day > filter.to)) continue;
      if ((filter.app && r.app !== filter.app) || (filter.provider && r.provider !== filter.provider) || (filter.identity && r.identity !== filter.identity)) continue;
      const ok = r.status === "ok";
      if (r.toolCalls !== undefined && (toolDataFrom === null || day < toolDataFrom)) toolDataFrom = day;
      const names = parseToolNames(r.toolNames ? JSON.stringify(r.toolNames) : null);
      const calls = r.toolCalls ?? null;
      const key = [day, ok, r.app, r.provider, r.identity, r.model ?? "\u0001", calls ?? "", names.join("\u0002")].join("\u0000");
      let a = by.get(key);
      if (!a) {
        a = { day, ok, app: r.app, provider: r.provider, identity: r.identity, model: r.model ?? null, toolCalls: calls, toolNames: names, toolErrors: 0, requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costKnown: 0, nullInput: 0, nullOutput: 0, nullCacheRead: 0, nullCacheWrite: 0, nullRequests: 0 };
        by.set(key, a);
      }
      a.requests += 1;
      a.toolErrors += r.toolErrors ?? 0;
      a.inputTokens += r.inputTokens; a.outputTokens += r.outputTokens; a.cacheReadTokens += r.cacheReadTokens; a.cacheWriteTokens += r.cacheWriteTokens;
      if (r.estCostUsd !== undefined) a.costKnown += r.estCostUsd;
      else { a.nullInput += r.inputTokens; a.nullOutput += r.outputTokens; a.nullCacheRead += r.cacheReadTokens; a.nullCacheWrite += r.cacheWriteTokens; a.nullRequests += 1; }
    }
    if (this.usage.length === 0) return undefined;
    const attributed = attributeShapes([...by.values()]);
    const all = (filter.byApp ? attributed : foldApps(attributed)).sort((x, y) => y.day.localeCompare(x.day));
    const capped = capNewestDays(all, maxRows);
    const next = new Date(Date.parse(`${last}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    return { zone, rolledThrough: next, toolDataFrom, backfilled: true, updatedAt: lastTs, truncated: capped.truncatedBefore !== null, truncatedBefore: capped.truncatedBefore, rows: capped.rows.reverse() };
  }

  async usageToolsRevision(zone: string): Promise<ToolsRevision | undefined> {
    const view = await this.usageToolsDaily({}, zone, 0);
    return view ? { zone: view.zone, rolledThrough: view.rolledThrough, toolDataFrom: view.toolDataFrom, backfilled: view.backfilled, updatedAt: view.updatedAt } : undefined;
  }

  private sessionProjects = new Map<string, string>();
  private sessionRecords: Array<{ provider: string; sessionKey: string; identity: string | null; pool: string | null; project: string; startMs?: number; endMs?: number; committedBytes: number }> = [];

  /** Records a session's project or cwd for the project daily fallback (parity with `ais_session_file` in Postgres). */
  putSessionProject(
    provider: string,
    sessionKey: string,
    meta: { project?: string | null; cwd?: string | null; identity?: string | null; pool?: string | null; startedAt?: string; updatedAt?: string; committedBytes?: number },
  ): void {
    const label = projectLabelFromSession(meta.project, meta.cwd);
    const key = `${provider}\u0000${meta.identity ?? meta.pool ?? ""}\u0000${sessionKey}`;
    if (label) {
      this.sessionProjects.set(key, label);
      const startMs = meta.startedAt ? Date.parse(meta.startedAt) : meta.updatedAt ? Date.parse(meta.updatedAt) : undefined;
      const endMs = meta.updatedAt ? Date.parse(meta.updatedAt) : startMs;
      this.sessionRecords.push({
        provider,
        sessionKey,
        identity: meta.identity ?? null,
        pool: meta.pool ?? null,
        project: label,
        ...(startMs !== undefined ? { startMs } : {}),
        ...(endMs !== undefined ? { endMs } : {}),
        committedBytes: meta.committedBytes ?? 0,
      });
    } else {
      this.sessionProjects.delete(key);
    }
  }

  private archiveFiles: Array<{ tool: string; identity: string; projectKey: string; detectedProject?: string; sessionId: string; generation: number; firstMs: number; lastMs: number; shippedBytes: number }> = [];

  /** Records a transcript archive file (parity with `ais_transcript_file` in Postgres) for the archive rule of `transcript-project.ts`. */
  putArchiveFile(f: { tool: string; identity: string; projectKey: string; detectedProject?: string; sessionId: string; generation?: number; firstEventAt: string; lastEventAt: string; shippedBytes?: number }): void {
    this.archiveFiles.push({
      tool: f.tool,
      identity: f.identity,
      projectKey: f.projectKey,
      ...(f.detectedProject ? { detectedProject: f.detectedProject } : {}),
      sessionId: f.sessionId,
      generation: f.generation ?? 0,
      firstMs: Date.parse(f.firstEventAt),
      lastMs: Date.parse(f.lastEventAt),
      shippedBytes: f.shippedBytes ?? 0,
    });
  }

  async backfillCosts(): Promise<CostBackfillSummary> {
    return { updated: 0, repriced: 0, stillUnpriced: [], behind: false, skipped: false, failed: false };
  }

  async rollupProjectsDaily(): Promise<RollupProjectsResult> {
    return { chunks: 0, rolledThrough: null, behind: false, skipped: false };
  }

  async usageRetainedSessions(): Promise<RetainedSessionPreview | undefined> { return undefined; }

  async usageProjectsDiagnostics(): Promise<ProjectsDiagnostics | undefined> {
    return undefined;
  }

  async usageProjectSessions(): Promise<undefined> { return undefined; }

  async usageProjectsDaily(filter: ProjectsDailyFilter, zone: string, maxRows = TOOLS_DAILY_MAX_ROWS): Promise<ProjectsDailyView | undefined> {
    const dates = filter.recentAt ? projectReportDates(zone, filter.recentAt) : filter;
    const hasBillableUsage = (r: UsageRow): boolean =>
      r.status === "ok" ||
      r.inputTokens > 0 ||
      r.outputTokens > 0 ||
      r.cacheReadTokens > 0 ||
      r.cacheWriteTokens > 0 ||
      (r.estCostUsd ?? 0) > 0;
    const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
    const by = new Map<string, ProjectsDailyRow>();
    let projectDataFrom: string | null = null;
    let last = "";
    let lastTs = "";
    const known = new Set<string>();
    const ledgerSessions = new Map<string, Array<{ day: string; project: string }>>();
    const ownIds = new Map<string, Set<string>>();
    for (const r of this.usage) {
      if (!hasBillableUsage(r)) continue;
      let ids = ownIds.get(r.provider);
      if (!ids) {
        ids = new Set<string>();
        ownIds.set(r.provider, ids);
      }
      ids.add(r.identity);
      if (r.project && r.project !== "") {
        known.add(r.project);
        if (r.sessionKey && r.identity && r.identity !== "-") {
          const key = `${r.provider}\u0000${r.identity}\u0000${r.sessionKey}`;
          const labels = ledgerSessions.get(key) ?? [];
          labels.push({ day: new Date(r.ts).toISOString().slice(0, 10), project: r.project });
          ledgerSessions.set(key, labels);
        }
      }
    }
    const knownSessions = new Set<string>();
    for (const [sk, label] of this.sessionProjects) {
      known.add(label);
      knownSessions.add(sk);
    }
    const effectiveArchiveKey = (f: { projectKey: string; detectedProject?: string }): string | undefined =>
      f.detectedProject && f.detectedProject !== "" ? f.detectedProject : f.projectKey !== "_" ? f.projectKey : undefined;
    for (const f of this.archiveFiles) {
      if (f.detectedProject) known.add(f.detectedProject);
      if (effectiveArchiveKey(f) !== undefined) knownSessions.add(`${f.tool}\u0000${f.identity}\u0000${f.sessionId}`);
    }
    const archive = this.archiveFiles.filter((f) => ARCHIVE_PROJECT_TOOLS.includes(f.tool) && effectiveArchiveKey(f) !== undefined);

    const activities: WindowActivity[] = [];
    for (const s of this.sessionRecords) {
      if (s.startMs === undefined || s.endMs === undefined) continue;
      activities.push({
        provider: s.provider,
        identity: s.identity,
        pool: s.pool,
        projectKey: s.project,
        startMs: s.startMs,
        endMs: s.endMs,
        weight: s.committedBytes,
      });
    }
    for (const f of archive) {
      const key = effectiveArchiveKey(f);
      if (!key) continue;
      activities.push({
        provider: f.tool,
        identity: f.identity,
        pool: null,
        projectKey: key,
        startMs: f.firstMs,
        endMs: f.lastMs,
        weight: f.shippedBytes,
      });
    }
    const bucketMap = new Map<string, WindowBucket>();
    for (const r of this.usage) {
      if (!hasBillableUsage(r) || (r.project && r.project !== "")) continue;
      if (!ARCHIVE_PROJECT_TOOLS.includes(r.provider)) continue;
      const tsMs = Date.parse(r.ts);
      const bucketMs = Math.floor(tsMs / 3_600_000) * 3_600_000;
      const dayStr = dayOf.format(new Date(tsMs));
      const dayStartMs = Date.parse(`${dayStr}T00:00:00Z`);
      const dayEndMs = dayStartMs + 86_400_000;
      const bk = `${r.provider}\u0000${r.identity}\u0000${bucketMs}\u0000${dayStr}\u0000${Boolean(r.sessionKey)}`;
      if (!bucketMap.has(bk)) {
        bucketMap.set(bk, { provider: r.provider, identity: r.identity, bucketMs, bucketIso: new Date(bucketMs).toISOString(), day: dayStr, dayStartMs, dayEndMs, keyed: Boolean(r.sessionKey) });
      }
    }
    const windowProjects = new Map<string, string>();
    for (const w of resolveWindowProjects([...bucketMap.values()], activities, known, ownIds)) {
      windowProjects.set(`${w.provider}\u0000${w.identity}\u0000${Date.parse(w.bucket)}\u0000${w.day ?? ""}\u0000${Boolean(w.keyed)}`, w.project);
    }

    const ambiguousRows = new Set<UsageRow>();
    const resolveExact = (r: UsageRow): string | undefined => {
      if (r.project && r.project !== "") return r.project;
      if (r.sessionKey) {
        const sk = `${r.provider}\u0000${r.identity}\u0000${r.sessionKey}`;
        const fromSession = this.sessionProjects.get(sk);
        if (fromSession) return fromSession;
        const file = archive
          .filter((f) => f.tool === r.provider && f.identity === r.identity && f.sessionId === r.sessionKey)
          .sort((x, y) => Number(Boolean(y.detectedProject)) - Number(Boolean(x.detectedProject)) || y.generation - x.generation)[0];
        const key = file ? effectiveArchiveKey(file) : undefined;
        const fromArchive = key ? decodeProjectKey(key, known) : undefined;
        if (fromArchive) return fromArchive;
        const day = new Date(r.ts).toISOString().slice(0, 10);
        const first = addDays(day, -PROJECT_SESSION_EVIDENCE_PREVIOUS_DAYS);
        const last = addDays(day, PROJECT_SESSION_EVIDENCE_NEXT_DAYS);
        const labels = new Set((ledgerSessions.get(sk) ?? []).filter((row) => row.day >= first && row.day <= last).map((row) => row.project));
        if (labels.size === 1) return labels.values().next().value;
        if (labels.size > 1) ambiguousRows.add(r);
      }
      return undefined;
    };

    const resolvePrimary = (r: UsageRow, exact: string | undefined): string | undefined => {
      if (exact) return exact;
      if (r.sessionKey && (ambiguousRows.has(r) || knownSessions.has(`${r.provider}\u0000${r.identity}\u0000${r.sessionKey}`))) return undefined;
      if (!ARCHIVE_PROJECT_TOOLS.includes(r.provider)) return undefined;
      const tsMs = Date.parse(r.ts);
      const bucketMs = Math.floor(tsMs / 3_600_000) * 3_600_000;
      const dayStr = dayOf.format(new Date(tsMs));
      return windowProjects.get(`${r.provider}\u0000${r.identity}\u0000${bucketMs}\u0000${dayStr}\u0000${Boolean(r.sessionKey)}`);
    };

    const primaryByRow = new Map<UsageRow, string | undefined>();
    const appLabels = new Map<string, Set<string>>();
    for (const r of this.usage) {
      if (!hasBillableUsage(r)) continue;
      const exact = resolveExact(r);
      const proj = resolvePrimary(r, exact);
      primaryByRow.set(r, proj);
      if (exact && r.app && r.app !== HISTORICAL_INGEST_APP) {
        const day = dayOf.format(new Date(r.ts));
        const aik = `${day}\u0000${r.provider}\u0000${r.identity}\u0000${r.app}`;
        const labels = appLabels.get(aik) ?? new Set<string>();
        labels.add(exact);
        appLabels.set(aik, labels);
      }
    }
    const appIdentityDayProject = new Map<string, string>();
    for (const [k, labels] of appLabels) {
      if (labels.size === 1) appIdentityDayProject.set(k, labels.values().next().value!);
    }

    const resolvedProject = (r: UsageRow): string | undefined => {
      const primary = primaryByRow.get(r);
      if (primary) return primary;
      if (r.sessionKey) return undefined;
      if (!r.app) return undefined;
      const day = dayOf.format(new Date(r.ts));
      if (!r.identity || r.identity === "-") return undefined;
      return appIdentityDayProject.get(`${day}\u0000${r.provider}\u0000${r.identity}\u0000${r.app}`);
    };
    for (const r of this.usage) {
      if (!hasBillableUsage(r)) continue;
      const day = dayOf.format(new Date(r.ts));
      if (day > last) last = day;
      if (r.ts > lastTs) lastTs = r.ts;
      if ((dates.from && day < dates.from) || (dates.to && day > dates.to)) continue;
      if ((filter.provider && r.provider !== filter.provider) || (filter.identity && r.identity !== filter.identity)) continue;
      const project = resolvedProject(r) ?? "";
      if (project !== "" && (projectDataFrom === null || day < projectDataFrom)) projectDataFrom = day;
      const client = filter.byClient === true ? r.client ?? "" : "";
      const detail = filter.detail ? { model: r.model ?? "", app: r.app ?? "" } : {};
      const key = [day, r.provider, r.identity, client, project, detail.model, detail.app].join("\u0000");
      let a = by.get(key);
      if (!a) {
        a = { ...detail, day, provider: r.provider, identity: r.identity, client, project, requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, lastTs: null };
        by.set(key, a);
      }
      a.requests += 1;
      a.inputTokens += r.inputTokens; a.outputTokens += r.outputTokens; a.cacheReadTokens += r.cacheReadTokens; a.cacheWriteTokens += r.cacheWriteTokens;
      if (r.estCostUsd !== undefined) a.estCostUsd += r.estCostUsd;
      else if (r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens > 0) a.unpricedRequests += 1;
      if (a.lastTs === null || r.ts > a.lastTs) a.lastTs = r.ts;
    }
    if (this.usage.length === 0) return undefined;
    const all = [...by.values()].sort((x, y) => y.day.localeCompare(x.day) || x.provider.localeCompare(y.provider) || x.identity.localeCompare(y.identity) || x.client.localeCompare(y.client) || x.project.localeCompare(y.project));
    const capped = capNewestDays(all, maxRows);
    const next = new Date(Date.parse(`${last}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    return { zone, rolledThrough: next, projectDataFrom, backfilled: true, updatedAt: lastTs, truncated: capped.truncatedBefore !== null, truncatedBefore: capped.truncatedBefore, rows: capped.rows.reverse() };
  }

  private history = new Map<string, UsageHistoryStored>();

  async upsertUsageHistory(rows: UsageHistoryRow[]): Promise<void> {
    const at = new Date().toISOString();
    for (const r of rows) {
      const generation = new Date(r.generation).toISOString();
      const key = [r.source, generation, r.provider, r.identity, r.day ?? "", r.model ?? ""].join("\u0000");
      const previous = this.history.get(key);
      const hostSnapshot = r.source === "host-snapshot-daily" || r.source === "host-snapshot-daily-tokens" || r.source === "host-snapshot-models";
      if (previous && hostSnapshot && (
        r.inputTokens < previous.inputTokens || r.outputTokens < previous.outputTokens ||
        r.cacheReadTokens < previous.cacheReadTokens || r.cacheWriteTokens < previous.cacheWriteTokens ||
        r.messages < previous.messages || r.estCostUsd < previous.estCostUsd ||
        (previous.firstDay !== null && (r.firstDay === null || r.firstDay > previous.firstDay)) ||
        (previous.lastDay !== null && (r.lastDay === null || r.lastDay < previous.lastDay)) ||
        r.zone !== previous.zone || r.day !== previous.day || r.model !== previous.model
      )) continue;
      this.history.set(key, { ...r, generation, importedAt: at });
    }
  }

  async usageHistory(filter: UsageHistoryFilter = {}): Promise<UsageHistoryStored[]> {
    const latest = new Map<string, string>();
    for (const r of this.history.values()) if ((latest.get(r.source) ?? "") < r.generation) latest.set(r.source, r.generation);
    const generation = filter.generation === undefined || filter.generation === "latest" ? undefined : new Date(filter.generation).toISOString();
    return [...this.history.values()]
      .filter((r) => (generation === undefined ? r.generation === latest.get(r.source) : r.generation === generation))
      .filter((r) => (filter.source === undefined || r.source === filter.source) && (filter.provider === undefined || r.provider === filter.provider) && (filter.identity === undefined || r.identity === filter.identity))
      .map((r) => ({ ...r }))
      .sort((a, b) => a.provider.localeCompare(b.provider) || a.identity.localeCompare(b.identity) || (a.day ?? "").localeCompare(b.day ?? "") || (a.model ?? "").localeCompare(b.model ?? "") || a.source.localeCompare(b.source));
  }

  async putBrowserBinding(b: BrowserBinding): Promise<void> {
    this.bindings.set(b.name, { ...b, target: { ...b.target } });
  }

  async getBrowserBinding(name: string): Promise<BrowserBinding | undefined> {
    const b = this.bindings.get(name);
    return b ? { ...b, target: { ...b.target } } : undefined;
  }

  async listBrowserBindings(): Promise<BrowserBinding[]> {
    return [...this.bindings.values()].map((b) => ({ ...b, target: { ...b.target } }));
  }

  async touchBrowserBinding(name: string, at: string): Promise<void> {
    const b = this.bindings.get(name);
    if (b) b.lastSeenAt = at;
  }

  async revokeBrowserBinding(name: string): Promise<void> {
    const b = this.bindings.get(name);
    if (b) b.state = "revoked";
  }

  async addBrowserToken(binding: string, prefix: string, hash: string): Promise<void> {
    this.browserTokens.push({ app: binding, prefix, hash, createdAt: new Date().toISOString() });
  }

  async deleteBrowserTokens(binding: string): Promise<void> {
    this.browserTokens = this.browserTokens.filter((x) => x.app !== binding);
  }

  async browserTokenByPrefix(prefix: string): Promise<TokenRecord | undefined> {
    const t = this.browserTokens.find((x) => x.prefix === prefix);
    return t ? { ...t } : undefined;
  }

  async putPairing(p: BrowserPairing): Promise<void> {
    this.pairings.set(p.code, { ...p });
  }

  async getPairing(code: string): Promise<BrowserPairing | undefined> {
    const p = this.pairings.get(code);
    return p ? { ...p } : undefined;
  }

  async claimPairing(code: string): Promise<BrowserPairing | undefined> {
    const p = this.pairings.get(code);
    this.pairings.delete(code);
    return p ? { ...p } : undefined;
  }

  async deletePairing(code: string): Promise<void> {
    this.pairings.delete(code);
  }

  async deleteExpiredPairings(now: Date): Promise<void> {
    for (const [code, p] of this.pairings) if (Date.parse(p.expiresAt) <= now.getTime()) this.pairings.delete(code);
  }

  async addAgentToken(r: AgentTokenRecord): Promise<void> {
    this.agentTokens.push({ ...r });
  }

  async agentTokenByPrefix(prefix: string): Promise<AgentTokenRecord | undefined> {
    const r = this.agentTokens.find((t) => t.prefix === prefix && t.revokedAt === undefined);
    return r ? { ...r } : undefined;
  }

  async revokeUnscopedAgentTokens(identity: string): Promise<void> {
    const at = new Date().toISOString();
    for (const t of this.agentTokens) {
      if (t.identity === identity && t.provider === undefined && t.revokedAt === undefined) t.revokedAt = at;
    }
  }

  async revokeAgentTokens(identity: string, provider?: string): Promise<void> {
    const at = new Date().toISOString();
    for (const t of this.agentTokens) {
      if (t.identity === identity && (provider === undefined || t.provider === provider) && t.revokedAt === undefined) t.revokedAt = at;
    }
  }

  /** Insert only: a name that exists throws and never overwrites another device's token hash. */
  async putDeviceBinding(b: DeviceBinding): Promise<void> {
    if (this.deviceBindings.has(b.name)) throw new Error(`device binding "${b.name}" already exists`);
    this.deviceBindings.set(b.name, { ...b, apps: [...b.apps] });
  }

  async getDeviceBinding(name: string): Promise<DeviceBinding | undefined> {
    const b = this.deviceBindings.get(name);
    return b ? { ...b, apps: [...b.apps] } : undefined;
  }

  async deviceBindingByPrefix(prefix: string): Promise<DeviceBinding | undefined> {
    for (const b of this.deviceBindings.values()) if (b.tokenPrefix === prefix) return { ...b, apps: [...b.apps] };
    return undefined;
  }

  async listDeviceBindings(): Promise<DeviceBinding[]> {
    return [...this.deviceBindings.values()].sort((a, b) => a.name.localeCompare(b.name)).map((b) => ({ ...b, apps: [...b.apps] }));
  }

  async revokeDeviceBinding(name: string): Promise<void> {
    const b = this.deviceBindings.get(name);
    if (b) b.state = "revoked";
  }

  async touchDeviceBinding(name: string, at: string): Promise<void> {
    const b = this.deviceBindings.get(name);
    if (b) b.lastSeenAt = at;
  }

  async putDevicePairing(p: DevicePairing): Promise<void> {
    this.devicePairings.set(p.id, { ...p });
  }

  async getDevicePairing(id: string): Promise<DevicePairing | undefined> {
    const p = this.devicePairings.get(id);
    return p ? { ...p } : undefined;
  }

  async approveDevicePairing(id: string, binding: string, sealed: string, now: Date): Promise<boolean> {
    const p = this.devicePairings.get(id);
    if (!p || p.sealed !== undefined || Date.parse(p.expiresAt) <= now.getTime()) return false;
    p.approvedBinding = binding;
    p.sealed = sealed;
    return true;
  }

  async claimDevicePairing(id: string, now: Date): Promise<DevicePairing | undefined> {
    const p = this.devicePairings.get(id);
    if (!p || p.sealed === undefined || Date.parse(p.expiresAt) <= now.getTime()) return undefined;
    this.devicePairings.delete(id);
    return { ...p };
  }

  async deleteDevicePairing(id: string): Promise<void> {
    this.devicePairings.delete(id);
  }

  async deleteExpiredDevicePairings(now: Date): Promise<string[]> {
    const orphans: string[] = [];
    for (const [id, p] of this.devicePairings) {
      if (Date.parse(p.expiresAt) > now.getTime()) continue;
      this.devicePairings.delete(id);
      if (p.approvedBinding !== undefined) orphans.push(p.approvedBinding);
    }
    return orphans;
  }

  async countDevicePairings(): Promise<number> {
    return this.devicePairings.size;
  }

  async recordInflightStart(row: InflightRequestRow): Promise<void> {
    this.inflight.set(row.requestId, { ...row });
  }

  async touchInflight(requestIds: readonly string[], now: Date): Promise<void> {
    if (requestIds.length === 0) return;
    const at = now.toISOString();
    for (const id of requestIds) {
      const existing = this.inflight.get(id);
      if (existing) existing.heartbeatAt = at;
    }
  }

  async recordInflightEnd(requestId: string): Promise<void> {
    this.inflight.delete(requestId);
  }

  async listInflight(staleBefore: Date): Promise<InflightRequestRow[]> {
    const cutoff = staleBefore.getTime();
    const live: InflightRequestRow[] = [];
    for (const [id, row] of this.inflight) {
      const hb = Date.parse(row.heartbeatAt);
      if (!Number.isFinite(hb) || hb < cutoff) {
        this.inflight.delete(id);
        continue;
      }
      live.push({ ...row });
    }
    return live.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || a.requestId.localeCompare(b.requestId));
  }

  async sessionActivityIntervals(
    since: Date,
    until: Date,
    opts: { provider?: string; maxRows?: number; clipEnd?: Date } = {},
  ): Promise<SessionActivityIntervalsResult> {
    const sinceMs = since.getTime();
    const untilMs = until.getTime();
    const clipEndMs = opts.clipEnd ? Math.min(untilMs, opts.clipEnd.getTime()) : untilMs;
    const lookbackStartMs = sinceMs - SESSION_INTERVAL_LOOKBACK_MS;
    const samples: SessionRequestSample[] = [];
    for (const r of this.usage) {
      if (r.app === HISTORICAL_INGEST_APP) continue;
      if (r.identity === "-") continue;
      if (r.routeKind && r.routeKind !== "model") continue;
      if (
        r.routeKind !== "model" &&
        !(
          (r.model && r.model.length > 0) ||
          r.inputTokens > 0 ||
          r.outputTokens > 0 ||
          r.cacheReadTokens > 0 ||
          r.cacheWriteTokens > 0
        )
      ) {
        continue;
      }
      if (opts.provider && r.provider !== opts.provider) continue;
      const tsMs = Date.parse(r.ts);
      if (!Number.isFinite(tsMs) || tsMs < lookbackStartMs || tsMs >= untilMs || tsMs > clipEndMs) continue;
      const effectiveKey =
        r.sessionKey && r.sessionKey.length > 0
          ? r.sessionKey
          : noSessionIntervalKey(r.app, r.identity);
      samples.push({
        sessionKey: `${r.provider}\u0000${effectiveKey}`,
        tsMs,
        latencyMs: r.latencyMs,
      });
    }
    return mergeSessionRequestIntervals(samples, {
      sinceMs,
      untilMs,
      clipEndMs,
      maxRows: opts.maxRows,
    });
  }

  async recordConcurrencySample(sample: ConcurrencySampleInput): Promise<void> {
    const sampledAtMs = truncateConcurrencySampleTime(sample.sampledAt).getTime();
    const upsert = (provider: string, count: number): void => {
      if (!Number.isFinite(count) || count < 0) return;
      const value = Math.trunc(count);
      const key = `${sampledAtMs}\u0000${provider}`;
      const existing = this.concurrencySamples.get(key);
      if (!existing || value > existing.runningCount) {
        this.concurrencySamples.set(key, { sampledAtMs, provider, runningCount: value });
      }
    };
    upsert("", sample.total);
    if (sample.byProvider) {
      for (const [provider, count] of Object.entries(sample.byProvider)) {
        if (!provider) continue;
        upsert(provider, count);
      }
    }
    const nowMs = Math.max(this.now(), sampledAtMs);
    if (nowMs - this.lastConcurrencyPruneMs >= CONCURRENCY_SAMPLE_PRUNE_INTERVAL_MS) {
      this.lastConcurrencyPruneMs = nowMs;
      const cutoffMs = nowMs - CONCURRENCY_SAMPLE_RETENTION_MS;
      for (const [k, v] of this.concurrencySamples) {
        if (v.sampledAtMs < cutoffMs) this.concurrencySamples.delete(k);
      }
    }
  }

  async concurrencySamplePeaks(
    since: Date,
    until: Date,
    bucketMs: number,
    opts: { provider?: string } = {},
  ): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    if (!Number.isFinite(bucketMs) || bucketMs <= 0) return out;
    const sinceMs = since.getTime();
    const untilMs = until.getTime();
    const targetProvider = opts.provider ?? "";
    for (const row of this.concurrencySamples.values()) {
      if (row.provider !== targetProvider) continue;
      if (row.sampledAtMs < sinceMs || row.sampledAtMs >= untilMs) continue;
      const bucketStartMs = Math.floor((row.sampledAtMs - sinceMs) / bucketMs) * bucketMs + sinceMs;
      const prev = out.get(bucketStartMs);
      if (prev === undefined || row.runningCount > prev) {
        out.set(bucketStartMs, row.runningCount);
      }
    }
    return out;
  }
}
