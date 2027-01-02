import { startThreadSweep, sweepConfigFromEnv } from "./browser/thread-sweep.ts";
import { startUsageProxy, type RunningUsageProxy } from "./usage-proxy.ts";
import { DrainStats, drainTiming, settle, waitIdle, type DrainTiming } from "./drain.ts";
import { parseToken, verifyToken } from "./tokens.ts";
import { startModelPriceRefresh } from "../identities/model-price-source.ts";
import { TOOL_CONFIGS } from "../cli/identities/resolve-tool.ts";
import { DEAD_REFRESH_CODES, DEFAULT_ACCESS_TOKEN_LIFETIME_S, effectiveGrantPaths, gatewayRenewFraction, KIMI_RENEW_BELOW_S, MAX_OBSERVED_LIFETIME_FACTOR, OAuthRefreshError, type IdentityGrantRefresh, readEffectiveGrant, refreshIdentityOAuthGrant, type RefreshableTool } from "../identities/oauth-refresh.ts";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { ClusterBrowserHub, RELAY_PATH } from "./browser/cluster.ts";
import { HomeMirror, isScratchHome } from "./home-mirror.ts";
import { STORE_META_PATH } from "./home-import.ts";
import { PgHomeStore } from "./home-store.ts";
import { PgLeader } from "./pg-leader.ts";
import { usageDayZoneFromEnv } from "./tools-rollup.ts";
import { TOOLS_ROLLUP_WIDE_TRAIL_DAYS } from "./tools-rollup-pg.ts";
import { PROJECTS_ROLLUP_WIDE_TRAIL_DAYS } from "./projects-rollup-pg.ts";
import { GEMINI_KEEP_ALIVE_TICK_MS, geminiKeepAliveOnce } from "./gemini-renewal.ts";
import { geminiUserAgent, warnGeminiUserAgentOverride } from "./gemini-ua.ts";
import { databaseMetrics } from "./pg-db-metrics.ts";
import { createNotifyHeartbeat } from "./pg-heartbeat.ts";
import { getGatewayListener, releaseGatewayListener } from "./pg-listen.ts";
import { sessionPgPoolMax } from "./pg-pool.ts";
import { getGatewayDbRoutes, releaseGatewayDbRoutes, workloadFromEnv } from "./pg-routes.ts";
import { SwapLockError } from "../identities/claude-swap-lock.ts";
import { PgRefreshBackend } from "./pg-refresh-backend.ts";
import { bounded, guardRefresh, JOURNAL_RETENTION_MS, MemoryRefreshBackend, PROCESS_STARTED_AT, RefreshGuardRetryable, RefreshRefused, type RefreshGuardBackend } from "./refresh-guard.ts";
import { isRetired } from "../identities/retired.ts";
import { allowedAccounts, appPoolMemberNames, findPool, isSwapPool, poolsOf } from "../identities/pool/swap-pool.ts";
import { GEMINI_POOL_NAME } from "../identities/pool/gemini-pool.ts";
import { loadIdentitiesFile } from "../identities/store.ts";
import { findIdentityByNameOrAlias } from "../identities/store.ts";
import { isOperationalPath, publicHostsFromEnv, viaPublicHost } from "./public-host.ts";
import { createAutoResetRecovery, type AutoResetPool, type AutoResetRecovery, type AutoResetUsage } from "./auto-reset.ts";
import type { AutoResetProvider } from "./auto-reset-view.ts";
import { consumeClaudeResetForIdentity, fetchGatewayClaudeState } from "./claude-reset.ts";
import { checkCodexRedemptionFence, codexResetRelieved, confirmPoolReset, PgPoolResetJournal, PoolResetReservationCleanup, poolResetReview, poolUtilisation, type NamedGatewayPool } from "./pool-reset.ts";
import { POOL_THRESHOLDS_PATH, validPoolRoute, type PoolThreshold } from "./pool-reset-view.ts";
import { PgConsoleJobStore } from "./console-jobs.ts";
import { PgAutoResetStore, type AutoResetStore } from "./auto-reset-store.ts";
import { withStoreWaitTimeout } from "./admin-store.ts";
import { SessionStore, type SessionsRestoreStore } from "./sessions/session-store.ts";
import type { SessionsIngestStore } from "./admin-sessions.ts";
import { sessionsEnrichEnabled, sessionsObjectConfigFromEnv, sessionsS3ConfigFromEnv } from "./sessions/enrich-config.ts";
import { S3PartSource, type PartSource } from "./sessions/part-reader.ts";
import { createAdminApp, limitsIdentities, LIMITS_PROVIDERS, type IdentityState } from "./admin.ts";
import { GeminiState } from "./gemini-state.ts";
import { hoardKvFromEnv, type HoardKvClient } from "./kv-cache.ts";
import { affinityConfigFromEnv, PoolAffinity } from "./affinity.ts";
import { readGeminiRevoked } from "../identities/gemini-grant.ts";
import { withGeminiUsage } from "./gemini-quota.ts";
import { createOpenCodeUltraReader, storedUltraGrantReader } from "./opencode-ultra-usage.ts";
import type { HomeStoreClient } from "./home-store.ts";
import { createWarmGate, positiveIntEnv } from "../shared/warm-gate.ts";
import { createAlerter, stderrNotifier, watchLedger, type Alerter, type Notifier } from "./alerts.ts";
import { weeklyUtilisation } from "./native-limit.ts";
import { abortPendingRealtime, resetRealtimeDrain, closeAllRealtime, logRealtimeUpgrade, isWebSocketUpgrade, prepareRealtime, relayClose, relayMessage, relayOpen, type ConnectUpstream } from "./realtime-proxy.ts";
import { geminiLiveClose, geminiLiveMessage, geminiLiveOpen, type GeminiLiveOptions } from "./gemini-live-bridge.ts";
import { createGatewayApp, markGatewayResponse, styleForPath, UNLIMITED_REQUEST_BODY_BYTES, type GatewayDeps } from "./app.ts";
import { authBrowserToken } from "./browser/auth.ts";
import { BrowserHub, type HubOptions } from "./browser/hub.ts";
import { SESSION_END_TOOL } from "../browser/protocol.ts";
import { MAX_CHATS_PER_WINDOW } from "../browser/chat-protocol.ts";
import { ChatBroker, chatIdleMsFromEnv } from "./chat/broker.ts";
import { MemoryChatBus, PgChatBus, type ChatBus } from "./chat/bus.ts";
import { ChatCatalog } from "./chat/catalog.ts";
import { FavouritesService } from "./chat/favourites.ts";
import { MemoryFavouriteStore, type FavouriteStore } from "./chat/favourites-store.ts";
import { ChatFrames } from "./chat/frames.ts";
import { HttpKubeApi, inClusterKube } from "./chat/kube-http.ts";
import type { KubeApi, KubeConfigEnv, PodTransport } from "./chat/kube.ts";
import { PgChatStore } from "./chat/pg-chat-store.ts";
import { PgFavouriteStore } from "./chat/pg-favourites-store.ts";
import { KubePodTransport } from "./chat/pod-transport.ts";
import { MemoryChatStore } from "./chat/store.ts";
import { chatTokenKey } from "./chat/token.ts";
import type { ChatStore } from "./chat/types.ts";
import { createModelsCheckCache, runModelsCheck } from "./models-check.ts";
import { listAppModels } from "./models-union.ts";
import { CachedGatewayStore } from "./cache-store.ts";
import { CredentialCache, GatewayCredentialError, geminiPoolMemberNames, loadRegistryFor, loginCommand, type RefreshFn } from "./credentials.ts";
import { GATEWAY_ERROR_HEADER, providerError } from "./errors.ts";
import { defaultLedgerSpoolDir, errorTag, LedgerBuffer, type LedgerBufferOptions } from "./ledger-buffer.ts";
import { createOtelExporterFromEnv, type OtelExporter } from "./otel.ts";
import { RunawayTracker, runawayFromEnv } from "./runaway.ts";
import { PrometheusMetrics, type GatewayMetrics } from "./metrics.ts";
import { migrate, PgGatewayStore } from "./pg-store.ts";
import { FIRST_PASS, runUsageRestoreTick, SECOND_PASS, UsageRestore, usageRestoreMode } from "./usage-restore-pg.ts";
import { missingReaderSettings, readerConfigFromEnv } from "./transcripts/config.ts";
import { historicalIngestLineLimit, ingestHistoricalUsageBatch, readHistoricalBedrockIdentities, type HistoricalIngestArchive, type HistoricalIngestResult } from "./historical-ingest-pg.ts";
import { KimiUsageArchive } from "./transcripts/kimi-usage-pg.ts";
import { S3ObjectStore } from "./transcripts/object-store.ts";
import type { GatewayStore } from "./store.ts";
import { MemoryUsageReadings, PgUsageReadings, type UsageReadings } from "./usage-readings.ts";
import { createResetLogger, MemoryResetLog, PgResetLog, type ResetLogStore } from "./reset-log.ts";
import { createCodexResetSource, createUsageSource, fetchCodexResetCredits, fetchGatewayCodexUsage, fetchPoolUsage, withOpencodeUsage, withUsageAuthRefresh, USAGE_READER_PROVIDERS, type FetchUsage } from "./usage-source.ts";
import { appConsumer, type ApiStyle, type GatewayProvider } from "./types.ts";
import type { IdentitiesFile, Identity } from "../identities/types.ts";
import { readHeartbeat, writeHeartbeat, type GatewayHeartbeat } from "../identities/gateway-heartbeat.ts";
import { enableMemberStore, hasMemberCopy, isMemberStoreTool, memberDir, memberLoginFile, memberStoreEnabled, setLocalWriteHook } from "../identities/gateway-members.ts";
import { clearLoginRevoked, readLoginRevoked, recordLoginRevoked } from "../identities/gateway-revoked.ts";
import { grantFingerprint, nativeStorePathFor } from "../identities/oauth-reconcile.ts";
import { buildRenewalReport } from "./renewal.ts";
import { useClaudeReset } from "../server/claude-resets.ts";
import { CodexResetFenced, consumeCodexResetForIdentity, type BeforeCodexPost, type CodexCreditSelection, type CodexRedemptionGuard } from "./account.ts";
import { MemoryResetCreditInvalidations, PgResetCreditInvalidations, type ResetCreditInvalidations } from "./reset-credit-cache.ts";
import { createManagementCheck, GATEWAY_REFRESH_TOOLS, listGatewayManagedAccounts, listGatewayManagedAccountsStrict, markGatewayOwnerProcess } from "../identities/gateway-managed.ts";

export const DEFAULT_GATEWAY_PORT = 47130;
export const DEFAULT_GATEWAY_ADMIN_PORT = 47131;
/** The CONNECT proxy for gateway-routed Claude Code (usage-proxy.ts). */
export const DEFAULT_GATEWAY_CONNECT_PORT = 47132;
export const MIN_ADMIN_TOKEN_LENGTH = 32;

export interface GatewayOptions {
  port: number;
  adminPort: number;
  /** The transaction route: a pooler URL is fine. Every ordinary statement uses it. */
  databaseUrl: string;
  /**
   * The session route: a direct or session-mode URL for the LISTEN connection, the leader lock and the refresh locks
   * (AIS_GATEWAY_SESSION_DATABASE_URL). Unset: both routes use `databaseUrl` and behaviour is unchanged.
   */
  sessionDatabaseUrl?: string;
  adminToken: string;
  /** Install SIGTERM and SIGINT handlers that drain and exit. The CLI sets this. */
  handleSignals?: boolean;
  /** The CONNECT proxy for vendor usage hosts and pod-local health checks (usage-proxy.ts). Off when absent. */
  connect?: { port: number; tlsDir: string; publishCaTo?: string };
  /**
   * Logins in the PostgreSQL credential store (home-store.ts) instead of host files. `key`: AIS_GATEWAY_STORE_KEY.
   * The database is the only source: HOME is scratch, and the gateway never reads or imports host login files.
   */
  credentialStore?: { key: Buffer };
  /** This replica's admin base URL for other replicas (browser relay forwarding). Multi-replica relay is on when set. */
  replicaUrl?: string;
  /**
   * The session ingest routes (`/sessions/v1/*`, admin-sessions.ts). Off when absent: the routes answer 404.
   * `token`: the ingest token, AIS_GATEWAY_SESSIONS_TOKEN. `flushGapSeconds`: AIS_GATEWAY_SESSIONS_FLUSH_GAP_SECONDS (default 120).
   */
  sessions?: { token: string; flushGapSeconds?: number };
  /**
   * The session restore routes (`GET /sessions/v1/restore` and `/restore/part`, admin-sessions-restore.ts). Off when absent: the routes
   * answer 404. `token`: the restore token, AIS_GATEWAY_SESSIONS_RESTORE_TOKEN. It also needs the object store and age settings
   * (`AIS_SESSIONS_S3_*`, `AIS_SESSIONS_AGE_IDENTITY`); without them the routes stay off and a warning names the missing variable.
   */
  sessionsRestore?: { token: string };
  /**
   * Optional scoped bearer token for out-of-band `agy` telemetry & quota ingest
   * (`POST /telemetry/agy/usage`, `POST /telemetry/agy/quota`). Falls back to `AIS_GATEWAY_AGY_TELEMETRY_TOKEN`.
   */
  agyTelemetryToken?: string;
  /**
   * The t3-instances scope (instances-token.ts): the namespaces whose apps may hand a token to a T3 instance.
   * Off when absent. AIS_GATEWAY_INSTANCES_NAMESPACES sets it in the CLI (default `dev` and `agents`).
   */
  instances?: { namespaces: readonly string[] };
  /** Timeout in ms waiting for upstream response headers before aborting and returning 504. Defaults to AIS_GATEWAY_UPSTREAM_HEADERS_TIMEOUT_MS, else 300000 (0 disables). */
  upstreamHeadersTimeoutMs?: number;
  /** Timeout in ms waiting for the next upstream stream chunk before aborting. Defaults to AIS_GATEWAY_STREAM_IDLE_TIMEOUT_MS, else 180000 (0 disables). */
  streamIdleTimeoutMs?: number;
}

/** Everything a test (or another host) may replace. Production uses the defaults. */
export interface GatewayHooks {
  /** Test hook: opens the upstream socket of a ChatGPT realtime (voice) relay (default: a real websocket to ChatGPT). */
  realtimeConnect?: ConnectUpstream;
  /** Test hook: overrides the upstream HTTP/2 gRPC endpoint or setup timeout for Gemini Live sessions. */
  geminiLive?: GeminiLiveOptions;
  /** Interface to listen on. Default all interfaces (the container needs that). */
  host?: string;
  migrate?(url: string): Promise<void>;
  openStore?(url: string): GatewayStore & { close?(): Promise<void> };
  creds?: GatewayDeps["creds"];
  /** Test hook: the refresh the guard wraps (default AIS's locked refresh). */
  refreshImpl?: RefreshFn;
  /** Test hook: how the guard reads the stored grant under the lock (default: the freshest grant AIS's refresh itself reads). */
  readGrant?: Parameters<typeof guardRefresh>[1]["readGrant"];
  /** Lock and journal that guard login refreshes across replicas. Default: the gateway's PostgreSQL. */
  refreshBackend?: RefreshGuardBackend & { close?(): Promise<void> };
  fetch?: typeof fetch;
  now?(): Date;
  usageFor?: GatewayDeps["usageFor"];
  /** Tests: replaces the reset spend behind POST /limits/claude/:identity/resets/:grant. */
  spendReset?(identity: string, grantId: string): Promise<unknown>;
  /** Tests: replaces the Claude POST inside the redemption lock, so the lock and the claim fence still apply. */
  claudeReset?(identity: string, grantId: string): Promise<unknown>;
  /** Tests: bounds the post-reset Claude usage refresh (default 8 s). */
  claudeResetRefreshTimeoutMs?: number;
  /** Tests: replaces the one Codex consume behind POST /limits/codex/:identity/resets/use. */
  spendCodexReset?(identity: string, redeemRequestId: string, signal?: AbortSignal): Promise<unknown>;
  autoReset?: { store: AutoResetStore; pools: (provider: AutoResetProvider) => Promise<AutoResetPool[]> };
  /** Tests: shares reset generations between gateway replicas. */
  resetCreditInvalidations?: ResetCreditInvalidations;
  /** Replaces the AIS adapter fetch behind the default (cached) usage source. */
  fetchUsage?: FetchUsage;
  canonical?: GatewayDeps["canonical"];
  identityState?(provider: GatewayProvider, identity: string): Promise<IdentityState>;
  poolMembers?: GatewayDeps["poolMembers"];
  browserPoolMembers?: NonNullable<GatewayDeps["browserPoolMembers"]>;
  browserIdentityExists?: NonNullable<GatewayDeps["browserIdentityExists"]>;
  notify?: Notifier;
  warmBackoff?: { initialMs: number; maxMs: number };
  /** Tests: replaces the start of the CONNECT proxy listener (default startUsageProxy). */
  startConnectProxy?: typeof startUsageProxy;
  /**
   * The CONNECT proxy start retries (default 1 s doubling to 30 s) and how long it may stay down before /healthz answers 503
   * so the kubelet restarts the container (default 5 minutes). The clock is `now`.
   */
  connectRetry?: { initialMs?: number; maxMs?: number; healthzLimitMs?: number; attemptTimeoutMs?: number };
  ledger?: LedgerBufferOptions;
  /** Tests: replaces or disables (null) the OTLP/HTTP span exporter. Default: enabled only when OTEL_EXPORTER_OTLP_* is set. */
  otel?: OtelExporter | null;
  /** How often the app and token cache is re-read for changes made by other instances. */
  refreshIntervalMs?: number;
  alertCheckMs?: number;
  /** How often every managed login is refreshed ahead of expiry with no traffic (default 10 minutes). */
  keepAliveMs?: number;
  /** Tick of the Google One AI keep-alive pass (tests). */
  geminiKeepAliveMs?: number;
  /** Tests: the Google One AI keep-alive pass (default geminiKeepAliveOnce). */
  geminiKeepAlive?: typeof geminiKeepAliveOnce;
  /** Tests: run the Usage API with a local fixture binary and temporary profiles. */
  ultraUsage?: { binary: string; root: string; store: Pick<HomeStoreClient, "get"> };
  /** Tests: the wait before kimi is renewed again after the guard was busy (default one minute). */
  kimiRetryMs?: number;
  keepAliveAccounts?(tool: string): Promise<Identity[]>;
  /** Tests: delay helper used for per-account stagger between consecutive Claude keep-alive refreshes. */
  keepAliveSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Whether the gateway manages (renews) the login of a plain identity. A refresh for any other login is skipped, so a copy in the
   * credential store of a login a host owns is never refreshed here (the host's CLI keeps rotating its token). Default with a
   * credential store: membership in listGatewayManagedAccounts, the list the keep-alive and /logins/renewal use. Tests replace it.
   */
  isManaged?(tool: string, identity: string): Promise<boolean | undefined>;
  /** Host names the gateway is public under; metrics, health and pairing are 404 there. Defaults to AIS_GATEWAY_PUBLIC_HOSTS. */
  publicHosts?: string[];
  /** Drain timing (drain.ts). Defaults come from AIS_GATEWAY_DRAIN_* in the environment. */
  drain?: Partial<DrainTiming>;
  /** Longest stop() waits for the keep-alive pass. Default 10 s, well inside the 30 s grace. */
  stopCeilingMs?: number;
  /** Longest stop() waits for refreshes that are in flight. Default 120 s, well inside the 900 s grace. Past it they are counted as abandoned and logged. */
  refreshDrainMs?: number;
  /** Shortest wait for in-flight refreshes after the HTTP drain. Default 10 s. */
  refreshDrainFloorMs?: number;
  /** Tests: do not read or write the shared gateway heartbeat file. */
  noHeartbeat?: boolean;
  /** Replica HOME for the credential store mirror (default the process home). */
  home?: string;
  /** Longest /readyz waits for the usage cache to warm (default 90 s, or AIS_GATEWAY_USAGE_WARM_TIMEOUT_MS). */
  usageWarmTimeoutMs?: number;
  /** Database reachability check behind /readyz (default SELECT 1 on the gateway database; a no-op when openStore is replaced). */
  ping?(): Promise<void>;
  /** Usage readings shared by the replicas (default: the gateway database; in memory when openStore or ping is replaced). */
  usageReadings?: UsageReadings;
  /** The reset log (reset-log.ts). Default: the gateway database; in memory when openStore, ping or usageReadings is replaced. */
  resetLogStore?: ResetLogStore;
  /** Shared HoardDB KV client for L2 SWR caches (kv-cache.ts). Default: built from `AIS_GATEWAY_KV_*` env vars when set. */
  kvCache?: HoardKvClient;
  pingMs?: number;
  /** How often every replica re-reads its logins for the expiry, lifetime and revoked gauges (default 60 s). */
  gaugeMs?: number;
  /** Interval of the daily tool rollup tick (default 5 minutes) and the delay of its first run (default 20 s). */
  toolsRollupMs?: number;
  toolsRollupFirstMs?: number;
  /** Delay of the next run while the rollup is catching up (default 30 s). */
  toolsRollupCatchUpMs?: number;
  /** Credential store follow interval (default 5 s). */
  storePollMs?: number;
  /** Leader election interval (default 10 s). */
  leaderTryMs?: number;
  overlapMs?: number;
  exit?(code: number): void;
  /**
   * Tests: the pod transport of the side-panel chat. Giving it turns chat on without the cluster env, with an in-memory
   * chat store and bus, and an MCP URL on this gateway's own port.
   */
  chatTransport?: PodTransport;
  /** Tests: the Kubernetes API of the chat pod transport. The chat env (`AIS_GATEWAY_CHAT_*`) is still read. Also turns the in-memory chat store and bus on. */
  chatKubeApi?: KubeApi;
  /** Tests: the chat bus (in-memory store mode only). */
  chatBus?: ChatBus;
  /** Tests: the chat store (in-memory store mode only). A second gateway given the same store sees the chats of the first. */
  chatStore?: ChatStore;
  /** Tests: the starred-model store (in-memory store mode only). */
  favouriteStore?: FavouriteStore;
  /** Tests: the session store behind the ingest routes (default: the gateway database). */
  sessionStore?: SessionsIngestStore;
  /** Tests and the object store check: whether a part object exists. Absent: the gateway does not check. */
  sessionObjectExists?(key: string): Promise<boolean>;
  /** Tests: the index, the object source and the age identity behind the restore routes (default: the gateway database and the `AIS_SESSIONS_*` settings). */
  sessionRestore?: { store: SessionsRestoreStore; source?: PartSource; identity?: string; transcriptSource?: PartSource; transcriptIdentity?: string };
}

/** What `AIS_GATEWAY_CHAT_*` configures. */
export interface ChatEnvConfig { kube: KubeConfigEnv; mcpUrl: string; maxLive: number; startTimeoutMs: number }

/** A configured CONNECT proxy that has not listened for this long makes /healthz answer 503, so the kubelet restarts the container. */
const CONNECT_HEALTHZ_LIMIT_MS = 5 * 60_000;
/** One CONNECT proxy start attempt is given up after this long, so a hung certificate read cannot hold up the retries or stop(). */
const CONNECT_ATTEMPT_TIMEOUT_MS = 10_000;
const CHAT_MAX_DEFAULT = 12;
/** The broker refuses to start a chat older than this (its default maxAgeMs). */
const CHAT_MAX_AGE_MS = 7 * 86_400_000;
/** Closed chats are kept this long, then pruned. */
const CHAT_RETENTION_MS = 30 * 86_400_000;
const CHAT_START_TIMEOUT_DEFAULT_MS = 240_000;
const posInt = (v: string | undefined, fallback: number): number => {
  const n = v === undefined || v.trim() === "" ? Number.NaN : Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
};

/**
 * Builds the production session object existence check backed by HoardDB / S3 (`AIS_SESSIONS_S3_*`).
 * Returns undefined (and logs a warning) when the S3 read settings are absent.
 */
export function createSessionObjectExists(
  env: Record<string, string | undefined> = process.env,
  warn: (message: string) => void = (m) => console.warn(m),
): ((key: string) => Promise<boolean>) | undefined {
  try {
    const cfg = sessionsS3ConfigFromEnv(env);
    const source = new S3PartSource(cfg);
    return (key: string) => source.exists(key);
  } catch (err) {
    warn(`gateway: session object existence check stays off: ${(err as Error).message}`);
    return undefined;
  }
}

/**
 * The chat settings from the environment. Chat is off (undefined) unless `AIS_GATEWAY_CHAT_GROUP` and `AIS_GATEWAY_CHAT_MCP_URL` are set.
 * With both set, the namespace and the node must be set too: a missing one throws, and the caller turns chat off with a warning.
 */
export function chatConfigFromEnv(env: Record<string, string | undefined>): ChatEnvConfig | undefined {
  const group = env.AIS_GATEWAY_CHAT_GROUP?.trim();
  const mcpUrl = env.AIS_GATEWAY_CHAT_MCP_URL?.trim();
  if (!group || !mcpUrl) return undefined;
  const namespace = env.AIS_GATEWAY_CHAT_NAMESPACE?.trim();
  const node = env.AIS_GATEWAY_CHAT_NODE?.trim();
  if (!namespace) throw new Error("AIS_GATEWAY_CHAT_NAMESPACE is not set");
  if (!node) throw new Error("AIS_GATEWAY_CHAT_NODE is not set");
  return {
    kube: { group, namespace, node, configMap: env.AIS_GATEWAY_CHAT_CONFIG_MAP?.trim() || "agent-runtime-config", class: env.AIS_GATEWAY_CHAT_CLASS?.trim() || "chat" },
    mcpUrl,
    maxLive: posInt(env.AIS_GATEWAY_CHAT_MAX, CHAT_MAX_DEFAULT),
    startTimeoutMs: posInt(env.AIS_GATEWAY_CHAT_START_TIMEOUT_MS, CHAT_START_TIMEOUT_DEFAULT_MS),
  };
}

export interface RunningGateway {
  stop(): Promise<void>;
  readonly port: number;
  readonly adminPort: number;
  /** The CONNECT proxy port, when it runs. */
  readonly connectPort?: number;
  ready(): boolean;
}

/** Wraps a login refresh so every attempt is counted and a failure raises one owner alert until it recovers. `failed` remembers the stale token a failed refresh was for. */
export function instrumentRefresh(
  refresh: RefreshFn,
  deps: { metrics: Pick<PrometheusMetrics, "refresh">; alerter: Alerter; failed?: Map<string, string>; log?: (line: string) => void; replica?: string },
): RefreshFn {
  const log = deps.log ?? ((line: string) => console.info(line));
  const replica = deps.replica ?? process.env.HOSTNAME ?? "gateway";
  /** One JSON line per refresh result: ids, outcome, expiry and OAuth code only (no token, no email). */
  const logResult = (tool: string, name: string, outcome: string, expiresAt: number | undefined, code: string | undefined): void => {
    log(JSON.stringify({ event: "refresh", provider: tool, identity: name, replica, outcome, expiresAt: expiresAt !== undefined ? new Date(expiresAt * 1000).toISOString() : null, code: code ?? null }));
  };
  return (async (tool, identity, opts) => {
    const key = `${tool}/${identity.name}`;
    const fail = (): void => {
      if (opts?.expectedAccessToken !== undefined) deps.failed?.set(key, opts.expectedAccessToken);
      deps.alerter.raise("refresh-failed", key, `refresh of the ${tool} login "${identity.name}" failed; it needs attention (ais auth login or ais auth refresh)`);
    };
    /** A store could not be read: the login itself may be fine, but a person must look. Names the store class only. */
    const readError = (stores: string[] | undefined): void => {
      const which = stores && stores.length > 0 ? ` (${stores.join(", ")} store)` : "";
      // A forced refresh (after a 401) was asked for because the token in use was rejected: it does not stay in use.
      const effect = opts?.expectedAccessToken !== undefined || opts?.force ? "the rejected token could not be replaced" : "the existing token stays in use";
      deps.alerter.raise("store-unreadable", key, `a credential store of the ${tool} login "${identity.name}" could not be read${which}; check the file's permissions and contents (${effect})`);
    };
    /** A dead login of a member-store account is written next to its store copy for the portal (gateway-revoked.ts); best effort. */
    const markRevoked = async (t: string, name: string, code: string, rejected: string | undefined): Promise<void> => {
      if (memberStoreEnabled()) await recordLoginRevoked(t, name, code, rejected).catch(() => undefined);
    };
    const ok = (): void => {
      deps.failed?.delete(key);
      deps.alerter.recover("refresh-failed", key);
    };
    try {
      const result = await refresh(tool, identity, opts);
      deps.metrics.refresh(tool, result.outcome);
      // A pass that sent nothing and changed nothing (token not due, idle login) is not a refresh result worth a line.
      const adopted = result.outcome === "skipped-fresh" && result.detail?.startsWith("adopted") === true;
      if (result.outcome !== "skipped-fresh" && !(result.outcome === "no-grant" && opts?.keepAlive === true && !result.readError)) logResult(tool, identity.name, result.outcome, result.expiresAt, undefined);
      else if (adopted) logResult(tool, identity.name, "adopted", result.expiresAt, undefined);
      const idleNoGrant = result.outcome === "no-grant" && opts?.keepAlive === true && !result.readError;
      if (result.outcome === "failed" || (result.outcome === "no-grant" && !idleNoGrant) || result.outcome === "skipped-revoked") fail();
      if (result.outcome === "skipped-revoked") await markRevoked(tool, identity.name, "revoked", result.beforeFingerprint);
      else if (result.outcome === "refreshed") ok();
      // Any result that names unreadable stores warns early (the alerter dedupes); only a result whose store probe ran and
      // found none closes the alert. Adopted, lock-busy and rotated-elsewhere results never probed, so they leave it open.
      if (result.unreadableStores && result.unreadableStores.length > 0) readError(result.unreadableStores);
      else if (result.outcome === "skipped-read-error") readError(result.unreadableStores);
      else if (result.outcome === "refreshed" || (result.outcome === "skipped-fresh" && result.storesProbed)) deps.alerter.recover("store-unreadable", key);
      return result;
    } catch (err) {
      // A busy lock or a transient guard/read error is retried by the next caller or tick: it never means the login needs a person.
      if ((err instanceof SwapLockError && err.timedOut) || err instanceof RefreshGuardRetryable) {
        deps.metrics.refresh(tool, err instanceof RefreshGuardRetryable ? "retryable" : "lock-timeout");
        logResult(tool, identity.name, err instanceof RefreshGuardRetryable ? "retryable" : "lock-timeout", undefined, undefined);
        throw err;
      }
      // The journal refused to send a token it knows is dead: the dead answer was already counted, alerted and marked once.
      if (err instanceof RefreshRefused && err.kind === "dead") {
        deps.metrics.refresh(tool, "refused-dead");
        logResult(tool, identity.name, "refused-dead", undefined, err.oauthCode);
        throw err;
      }
      // An earlier request for this token has an unknown outcome: it is not sent again. The at-risk alert was raised once, when the ambiguity was found.
      if (err instanceof RefreshRefused && err.kind === "at-risk") {
        deps.metrics.refresh(tool, "refused-ambiguous");
        logResult(tool, identity.name, "refused-ambiguous", undefined, undefined);
        throw err;
      }
      deps.metrics.refresh(tool, err instanceof RefreshRefused ? "refused" : "failed");
      if (err instanceof RefreshRefused) logResult(tool, identity.name, "refused", undefined, undefined);
      else logResult(tool, identity.name, err instanceof OAuthRefreshError && err.oauthCode !== undefined && DEAD_REFRESH_CODES.has(err.oauthCode) ? "dead" : "failed", undefined, err instanceof OAuthRefreshError ? err.oauthCode ?? (err.message.startsWith("token endpoint unreachable") ? "transport" : undefined) : undefined);
      fail();
      // Only a dead-grant OAuth code proves the login is gone (as in credentials.ts): record it where the portal can read it.
      if (err instanceof OAuthRefreshError && err.revoked && err.oauthCode !== undefined && DEAD_REFRESH_CODES.has(err.oauthCode)) await markRevoked(tool, identity.name, err.oauthCode, err.refreshFingerprint);
      throw err;
    }
  }) as RefreshFn;
}

/** A successful upstream answer for an identity proves its login works: clear any open refresh alert for it. */
/** Providers whose pool headroom is exported, and the weekly use in percent below which a member counts as having room. */
const POOL_HEADROOM_PROVIDERS: GatewayProvider[] = ["claude", "codex"];
const POOL_HEADROOM_PERCENT = 90;

export function recoverOnSuccess<M extends GatewayMetrics>(inner: M, alerter: Alerter): M {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (prop !== "request" || typeof v !== "function") return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      return (e: Parameters<GatewayMetrics["request"]>[0]) => {
        (v as (e: unknown) => void).call(target, e);
        if (e.httpStatus >= 200 && e.httpStatus < 300 && !e.stale) alerter.recover("refresh-failed", `${e.provider}/${e.identity}`);
      };
    },
  });
}

/** A credential read that returns a token other than the one a refresh failed for means the login was repaired: clear its alert. */
export function watchCredentialReads(creds: GatewayDeps["creds"], alerter: Alerter, failed: Map<string, string>, refuse?: (provider: GatewayProvider, identity: string) => Promise<boolean>): GatewayDeps["creds"] {
  // `creds` is usually a CredentialCache instance. A spread copies only its own fields, never its class methods, so each
  // optional method is passed on by name. A lost `geminiRouteOf` turns off the Gemini route split (13 Dec 2026).
  return {
    ...creds,
    ...(creds.geminiRouteOf ? { geminiRouteOf: creds.geminiRouteOf.bind(creds) } : {}),
    ...(creds.markBlocked ? { markBlocked: creds.markBlocked.bind(creds) } : {}),
    ...(creds.scopesOf ? { scopesOf: creds.scopesOf.bind(creds) } : {}),
    get: async (provider, identity) => {
      // A login the gateway does not manage is never used or renewed here: a request that names it fails with a plain reason.
      if (refuse && (await refuse(provider, identity))) throw new GatewayCredentialError("unmanaged-login", provider, identity);
      const cred = await creds.get(provider, identity);
      const key = `${provider}/${cred.identity}`;
      const stale = failed.get(key);
      if (stale !== undefined && cred.accessToken !== stale) {
        failed.delete(key);
        alerter.recover("refresh-failed", key);
      }
      return cred;
    },
    refreshAfter401: (...a) => creds.refreshAfter401(...a),
    signature: (...a) => creds.signature?.(...a) ?? Promise.resolve(undefined),
    loggedOut: async (provider, identity) => {
      if (refuse && (await refuse(provider, identity).catch(() => false))) return true;
      return creds.loggedOut ? creds.loggedOut(provider, identity) : false;
    },
  } as GatewayDeps["creds"];
}

export { appPoolMemberNames };

/** The Gemini `agent-pool`, derived from its members. No member, no pool. The console lists the same pool, so its link must resolve here. */
export function derivedGeminiPools(members: string[]): NamedGatewayPool[] {
  return members.length > 0 ? [{ tool: "gemini", pool: GEMINI_POOL_NAME, members: [...new Set(members)] }] : [];
}

/** Named Codex pools can authorise only accounts in the gateway routing union. */
export const codexAutoResetPools = namedGatewayPools;

function namedGatewayPools(file: IdentitiesFile, routed: string[]): AutoResetPool[] {
  const real = file.identities.filter((identity) => !isRetired(identity) && !isSwapPool(identity));
  const union = new Set(routed);
  return poolsOf(file).map((pool) => {
    const members = allowedAccounts(pool).flatMap((name) => {
      const identity = findIdentityByNameOrAlias(real, name)?.name;
      return identity !== undefined && union.has(identity) ? [identity] : [];
    });
    return { name: pool.name, members: [...new Set(members)] };
  });
}

/** The names the gateway manages, in order. A name for a tool the check does not cover stays (the check answers true for it). */
export async function onlyManaged(provider: string, names: string[], isManaged: (tool: string, name: string) => Promise<boolean>): Promise<string[]> {
  const kept: string[] = [];
  for (const n of names) if (await isManaged(provider, n)) kept.push(n);
  return kept;
}

async function defaultPoolMembers(provider: GatewayProvider): Promise<string[]> {
  if (provider === "gemini") return geminiPoolMemberNames();
  return appPoolMemberNames(await loadRegistryFor(provider));
}

/**
 * Whether a pool may offer an identity's login: the gateway must manage it. The refresh management check decides for the
 * tools it covers. OpenCode, SubQ and Bedrock have no refresh, so an identity is managed only while the gateway holds a credential (a key) for it.
 * This gate runs even without a credential store, so a non-gateway identity is never a pool candidate.
 */
export function poolManagementCheck(
  creds: GatewayDeps["creds"],
  isManaged?: (tool: string, identity: string) => Promise<boolean>,
): (tool: string, identity: string) => Promise<boolean> {
  return async (tool, identity) => {
    if ((GATEWAY_REFRESH_TOOLS as readonly string[]).includes(tool)) return isManaged ? isManaged(tool, identity) : true;
    if (tool === "opencode" || tool === "subq" || tool === "bedrock" || tool === "grokbuild" || tool === "localllm" || tool === "basalt") {
      const dead = creds.loggedOut ? await creds.loggedOut(tool, identity).catch(() => false) : false;
      return !dead;
    }
    return true;
  };
}

/** Allowed, non-retired members of pool `pool` in `file`, or undefined when the file has no such pool. */
export function browserPoolMemberNames(file: IdentitiesFile, pool: string): string[] | undefined {
  const found = findPool(file, pool);
  if (!found) return undefined;
  return allowedAccounts(found).filter((name) => {
    const m = findIdentityByNameOrAlias(file.identities, name);
    return !(m && isRetired(m));
  });
}

/**
 * Members of the named swap pool. With a provider: that provider's registry only (undefined when it has no such pool; Gemini has no pools).
 * Without: across all tool registries (Claude and Codex may define the same pool name), or undefined when no tool has such a pool.
 */
async function defaultBrowserPoolMembers(pool: string, provider?: string): Promise<string[] | undefined> {
  if (provider !== undefined) {
    if (!isToolProvider(provider)) return undefined;
    return browserPoolMembersAcross([await loadIdentitiesFile(TOOL_CONFIGS[provider].identitiesJsonPath)], pool);
  }
  const files: IdentitiesFile[] = [];
  for (const cfg of Object.values(TOOL_CONFIGS)) files.push(await loadIdentitiesFile(cfg.identitiesJsonPath));
  return browserPoolMembersAcross(files, pool);
}

const isToolProvider = (p: string): p is keyof typeof TOOL_CONFIGS => Object.hasOwn(TOOL_CONFIGS, p);

/** Union (deduped, first-seen order) of the pool's members across all registries; undefined when none has the pool. */
export function browserPoolMembersAcross(files: IdentitiesFile[], pool: string): string[] | undefined {
  let all: string[] | undefined;
  for (const file of files) {
    const names = browserPoolMemberNames(file, pool);
    if (names) all = [...new Set([...(all ?? []), ...names])];
  }
  return all;
}

/** The canonical name of a live identity. With a provider: that provider's registry only. Without: the first registry that has it. */
async function defaultBrowserIdentityExists(name: string, provider?: string): Promise<string | undefined> {
  const live = (found: Identity | undefined): string | undefined => (found && !isRetired(found) && !isSwapPool(found) ? found.name : undefined);
  if (provider !== undefined) {
    if (isToolProvider(provider)) return live(findIdentityByNameOrAlias((await loadIdentitiesFile(TOOL_CONFIGS[provider].identitiesJsonPath)).identities, name));
    if (provider !== "gemini") return undefined;
    // Gemini has no tool config: its logins sit in the gateway member store only.
    return live(findIdentityByNameOrAlias((await loadRegistryFor("gemini").catch(() => ({ identities: [] }))).identities, name));
  }
  for (const cfg of Object.values(TOOL_CONFIGS)) {
    const found = live(findIdentityByNameOrAlias((await loadIdentitiesFile(cfg.identitiesJsonPath)).identities, name));
    if (found) return found;
  }
  return live(findIdentityByNameOrAlias((await loadRegistryFor("gemini").catch(() => ({ identities: [] }))).identities, name));
}

async function defaultIdentityState(provider: GatewayProvider, name: string): Promise<IdentityState> {
  const file = await loadRegistryFor(provider);
  const found = findIdentityByNameOrAlias(file.identities, name);
  return !found ? "missing" : isRetired(found) ? "retired" : isSwapPool(found) ? "pool" : "ok";
}

/** Alias to canonical identity name, with a short cache (also for failed reads) so the registry file is not re-read per request. */
export function createCanonicalResolver(
  load: (provider: GatewayProvider) => Promise<Array<{ name: string; aliases?: string[] }>>,
  nowMs: () => number = Date.now,
): NonNullable<GatewayDeps["canonical"]> {
  const TTL = 60_000;
  const cache = new Map<string, { name: string; at: number }>();
  const failedAt = new Map<GatewayProvider, number>();
  return async (provider, identity) => {
    const key = `${provider}\u0000${identity}`;
    const hit = cache.get(key);
    const now = nowMs();
    if (hit && now - hit.at < TTL) return hit.name;
    const failed = failedAt.get(provider);
    if (failed !== undefined && now - failed < TTL) return hit?.name ?? identity;
    try {
      const file = await load(provider);
      failedAt.delete(provider);
      const name = findIdentityByNameOrAlias(file as never, identity)?.name ?? identity;
      cache.set(key, { name, at: now });
      return name;
    } catch {
      failedAt.set(provider, now);
      return hit?.name ?? identity;
    }
  };
}

const canonicalResolver = () => createCanonicalResolver(async (provider) => (await loadRegistryFor(provider)).identities);

/** Reasons only: errors from the store or filesystem can carry connection strings or paths. */
const describe = (err: unknown): string => {
  const e = err as { name?: unknown; code?: unknown } | null;
  return [typeof e?.name === "string" ? e.name : "Error", typeof e?.code === "string" ? e.code : undefined].filter(Boolean).join(" ");
};

/**
 * Idle keep-alive: the gateway is the only refresher of managed logins, so it refreshes each one before expiry even with no
 * traffic (AIS's normal expiry window decides; a fresh login is left alone). Counted per outcome; a failure raises the usual alert.
 */
/** Records the time of every successful refresh per "tool/name", whoever asked (keep-alive, 401 path, ensureUsable). */
export function stampRefreshSuccess(
  refresh: RefreshFn,
  lastSuccess: Map<string, string>,
  now: () => Date,
  onSuccess?: (tool: string, identity: string, at: Date, result: IdentityGrantRefresh) => void,
  lastSuccessFp?: Map<string, string>,
): RefreshFn {
  return (async (tool, identity, opts) => {
    const r = await refresh(tool, identity, opts);
    if (r.outcome === "refreshed") {
      const key = `${tool}/${identity.name}`;
      lastSuccess.set(key, now().toISOString());
      if (r.afterFingerprint) lastSuccessFp?.set(key, r.afterFingerprint);
      else lastSuccessFp?.delete(key);
      onSuccess?.(tool, identity.name, now(), r);
    }
    return r;
  }) as RefreshFn;
}

/** Typical access-token lifetimes, used to date a grant that records only its expiry. */
const ACCESS_TOKEN_LIFETIME_S: Record<string, number> = { kimi: 900, codex: 10 * 86_400 };

/** Access-token lifetime of a stored grant: expiry minus mint time, else observed (capped at 1.25x default), else typical. */
export function grantLifetimeSeconds(tool: string, grant: { expires_at?: number; minted_at?: number; access_token: string }, lastSuccessAt?: string): number | undefined {
  if (grant.expires_at !== undefined && grant.minted_at !== undefined && grant.expires_at > grant.minted_at) return grant.expires_at - grant.minted_at;
  const typical = ACCESS_TOKEN_LIFETIME_S[tool] ?? DEFAULT_ACCESS_TOKEN_LIFETIME_S[tool as RefreshableTool];
  const last = lastSuccessAt !== undefined ? Date.parse(lastSuccessAt) / 1000 : Number.NaN;
  if ((tool === "claude" || tool === "grok") && grant.expires_at !== undefined && Number.isFinite(last) && grant.expires_at > last) {
    return typical !== undefined ? Math.min(grant.expires_at - last, typical * MAX_OBSERVED_LIFETIME_FACTOR) : grant.expires_at - last;
  }
  return typical;
}

/** When the stored grant was minted: its own minted_at, else expiry minus the tool's token lifetime. Undefined when unknown. */
export async function grantMintedAt(tool: string, account: Identity): Promise<number | undefined> {
  const found = await readEffectiveGrant(tool as RefreshableTool, account).catch(() => undefined);
  const g = found?.grant;
  if (!g) return undefined;
  const nowS = Math.floor(Date.now() / 1000);
  if (g.minted_at !== undefined) return Math.min(g.minted_at, nowS);
  const life = ACCESS_TOKEN_LIFETIME_S[tool];
  return g.expires_at !== undefined && life !== undefined ? Math.min(g.expires_at - life, nowS) : undefined;
}

/** Writes the ownership heartbeat; a failure raises one alert (cleared by the next good write) and is counted. */
export async function trackedHeartbeatWrite(deps: { metrics: Pick<PrometheusMetrics, "heartbeatWrite">; alerter: Alerter }, hb: GatewayHeartbeat, write: (hb: GatewayHeartbeat) => Promise<void> = writeHeartbeat): Promise<void> {
  try {
    await write(hb);
    deps.metrics.heartbeatWrite("ok");
    deps.alerter.recover("heartbeat-write-failed", "gateway");
  } catch {
    deps.metrics.heartbeatWrite("failed");
    deps.alerter.raise("heartbeat-write-failed", "gateway", "the gateway could not write its ownership heartbeat; other hosts will refresh its logins themselves until it can (check the ~/.ais directory)");
  }
}

/** The idle keep-alive pass runs on this tick (milliseconds). */
const KEEP_ALIVE_TICK_MS = 600_000;
/** After a kimi renewal the guard could not take, the next try comes after this long (a 15 minute token cannot wait a full tick). */
const KIMI_RETRY_MS = 60_000;

/** Short-lived access tokens: the gateway renews these ahead of expiry (claude at 75%, grok at 50%). */
const RENEW_AHEAD_TOOLS: ReadonlySet<string> = new Set(["claude", "grok"]);
/** Tools whose consecutive keep-alive refreshes are staggered so accounts do not burst back-to-back. */
const STAGGERED_KEEP_ALIVE_TOOLS: ReadonlySet<string> = new Set(["claude", "codex"]);
/** Bounds (ms) for deterministic per-account stagger between consecutive Claude/Codex keep-alive refreshes. */
export const KEEP_ALIVE_STAGGER_MIN_MS = 5_000;
export const KEEP_ALIVE_STAGGER_MAX_MS = 20_000;

/** Deterministic stagger in [5_000, 20_000] ms derived from tool and account name so accounts do not burst in lockstep. */
export function keepAliveStaggerMs(tool: string, accountName: string): number {
  const key = `${tool}/${accountName}`;
  let hash = 2_166_136_261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }
  const span = KEEP_ALIVE_STAGGER_MAX_MS - KEEP_ALIVE_STAGGER_MIN_MS + 1;
  return KEEP_ALIVE_STAGGER_MIN_MS + (hash % span);
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const defaultSleep = (ms: number): Promise<void> => abortableSleep(ms);

export async function keepAliveOnce(deps: {
  refresh: RefreshFn;
  accounts: (tool: string) => Promise<Identity[]>;
  metrics: { keepAlive(provider: string, outcome: string): void };
  revoked?: Map<string, string>;
  /** Tools to keep alive, in order, one sequential pass over all of them (default: claude only). */
  tools?: readonly string[];
  /** "tool/name" to the ISO time of its last successful refresh; survives passes so codex and kimi rotate about daily, not per pass. */
  lastSuccess?: Map<string, string>;
  /** "tool/name" to the refresh-token fingerprint produced by `lastSuccess`, so a manual re-login ignores stale timestamps. */
  lastSuccessFp?: Map<string, string>;
  now?: () => Date;
  /** Seconds when the login's stored grant was last minted, if known: a grant minted recently counts as just refreshed (cold start, host handoff). */
  mintedAt?: (tool: string, account: Identity) => Promise<number | undefined>;
  /** Called after the pass with every login held and its last success: the gateway's heartbeat. */
  onPass?: (held: Record<string, { lastSuccessAt?: string }>, at: Date) => Promise<void>;
  /** Checked before each account: true ends the pass (the gateway is stopping and its stores are about to close). */
  shouldStop?: () => boolean;
  /** Renew claude and grok logins at this share of the access-token lifetime (default 0.75 for claude, 0.5 for grok). Codex and kimi keep their own rules. */
  renewFraction?: number;
  /** Delay helper used for per-account stagger between consecutive Claude/Codex refreshes (injectable in tests). */
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ retryTools: string[] }> {
  // A grant diagnosed revoked is remembered by fingerprint and not POSTed again until a re-login mints a different one.
  const revoked = deps.revoked ?? new Map<string, string>();
  const lastSuccess = deps.lastSuccess ?? new Map<string, string>();
  const lastSuccessFp = deps.lastSuccessFp;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? defaultSleep;
  const held: Record<string, { lastSuccessAt?: string }> = {};
  /** Tools whose renewal the guard could not take now (database or lock busy): the caller may run them again soon. */
  const retryTools = new Set<string>();
  for (const tool of deps.tools ?? ["claude"]) {
    let staggerNext = false;
    for (const account of await deps.accounts(tool).catch(() => [] as Identity[])) {
      if (deps.shouldStop?.()) break;
      if (staggerNext && STAGGERED_KEEP_ALIVE_TOOLS.has(tool)) {
        await sleep(keepAliveStaggerMs(tool, account.name));
        if (deps.shouldStop?.()) break;
        staggerNext = false;
      }
      const key = `${tool}/${account.name}`;
      held[key] = {};
      try {
        const known = revoked.get(key);
        const minted = await deps.mintedAt?.(tool, account).catch(() => undefined);
        // A success can never lie in the future (clock skew, odd expiry maths): clamp every source to now.
        const nowIso = now().toISOString();
        const haveRaw = lastSuccess.get(key);
        if (haveRaw && haveRaw > nowIso) lastSuccess.set(key, nowIso);
        if (minted !== undefined) {
          const iso = new Date(Math.min(minted * 1000, now().getTime())).toISOString();
          const have = lastSuccess.get(key);
          if (!have || have < iso) {
            lastSuccess.set(key, iso);
            lastSuccessFp?.delete(key);
          }
        }
        const fp = lastSuccessFp?.get(key);
        const r = await deps.refresh(tool as RefreshableTool, account, {
          keepAlive: true,
          lastSuccessAt: lastSuccess.get(key) ?? null,
          ...(fp !== undefined ? { lastSuccessFingerprint: fp } : {}),
          ...(known ? { revokedFingerprint: known } : {}),
          ...(RENEW_AHEAD_TOOLS.has(tool) ? { renewFraction: deps.renewFraction ?? gatewayRenewFraction(tool) } : {}),
          // kimi: renew on every tick, so the stored token (and the pool copies) never expires between two ticks.
          ...(tool === "kimi" ? { renewBelowSeconds: KIMI_RENEW_BELOW_S } : {}),
        });
        if (r.outcome === "skipped-revoked" && r.beforeFingerprint) revoked.set(key, r.beforeFingerprint);
        else revoked.delete(key);
        if (r.outcome === "refreshed") {
          lastSuccess.set(key, now().toISOString());
          if (r.afterFingerprint) lastSuccessFp?.set(key, r.afterFingerprint);
          else lastSuccessFp?.delete(key);
          staggerNext = true;
        }
        deps.metrics.keepAlive(tool, r.outcome);
      } catch (err) {
        if (err instanceof RefreshGuardRetryable) retryTools.add(tool);
        if (!(err instanceof RefreshRefused)) staggerNext = true;
        // Only a dead-grant OAuth code proves the login is gone; any other 400/401 is not enough (as in credentials.ts).
        if (err instanceof OAuthRefreshError && err.revoked && err.refreshFingerprint && err.oauthCode !== undefined && DEAD_REFRESH_CODES.has(err.oauthCode)) revoked.set(key, err.refreshFingerprint);
        deps.metrics.keepAlive(tool, err instanceof RefreshRefused && err.kind === "dead" ? "refused-dead" : err instanceof RefreshRefused && err.kind === "at-risk" ? "refused-ambiguous" : "failed");
      }
      const last = lastSuccess.get(key);
      if (last) held[key] = { lastSuccessAt: last };
    }
  }
  await deps.onPass?.(held, now()).catch(() => undefined);
  return { retryTools: [...retryTools] };
}

/**
 * Normalises a label returned by `writeGrantThroughStores` into an absolute file path accepted by `HomeMirror.push()`.
 * Directory labels (`native:<dir>`, `pool:<dir>`, `member:<dir>`) map to their login file; `pi:<path>` is already a file path.
 * Summary labels (e.g. "(kimi native + pi stores)") return undefined because `grantPaths` already lists those files.
 */
export function normalizeWrittenPushPath(tool: RefreshableTool, entry: string): string | undefined {
  if (entry.startsWith("pi:")) {
    const target = entry.slice(3);
    return isAbsolute(target) ? target : undefined;
  }
  if (entry.startsWith("member:")) {
    const dir = entry.slice(7);
    return isMemberStoreTool(tool) && isAbsolute(dir) ? join(dir, memberLoginFile(tool)) : undefined;
  }
  if (entry.startsWith("native:") || entry.startsWith("pool:")) {
    const dir = entry.slice(entry.indexOf(":") + 1);
    if (!dir || tool === "kimi") return undefined;
    const target = nativeStorePathFor(tool, dir);
    return isAbsolute(target) ? target : undefined;
  }
  return isAbsolute(entry) ? entry : undefined;
}

/**
 * Files to push after a refresh: the grant paths, the normalized file paths from write-through labels, and the member store login when the
 * account has one (a refresh of an identity with no member copy makes it, and the grant paths name the identity's own folder).
 */
export async function refreshPushPaths(tool: RefreshableTool, identity: Identity, written: string[], grantPaths: (tool: RefreshableTool, identity: Identity) => Promise<string[]>): Promise<string[]> {
  const member = isMemberStoreTool(tool) && hasMemberCopy(tool, identity.name) ? [join(memberDir(tool, identity.name), memberLoginFile(tool))] : [];
  const normalized = written.flatMap((entry) => {
    const resolved = normalizeWrittenPushPath(tool, entry);
    return resolved ? [resolved] : [];
  });
  return [...new Set([...(await grantPaths(tool, identity)), ...normalized, ...member])];
}

/**
 * Pushes the files of a refreshed account, then every other tracked file of it that changed. It throws only for a file that really
 * failed: a listed file whose push failed but that is tracked is retried by the dirty pass, and that pass's own error counts.
 */
export async function pushRefreshed(
  mirror: Pick<HomeMirror, "push" | "pushAccountDirty" | "tracks">,
  tool: RefreshableTool,
  identity: Identity,
  written: string[],
  grantPaths: (tool: RefreshableTool, identity: Identity) => Promise<string[]>,
): Promise<void> {
  const account = `${tool}/${identity.name}`;
  const paths = await refreshPushPaths(tool, identity, written, grantPaths);
  const failed: Array<{ path: string; err: unknown }> = [];
  for (const path of paths) {
    try {
      await mirror.push([path], account, "login");
    } catch (err) {
      failed.push({ path, err });
    }
  }
  // Whatever the listed paths missed (or a failed push left behind) goes too: every tracked file of the account that changed.
  await mirror.pushAccountDirty(account);
  const lost = failed.find((f) => !mirror.tracks(f.path, account));
  if (lost) throw lost.err;
}

export async function startGateway(opts: GatewayOptions, hooks: GatewayHooks = {}): Promise<RunningGateway> {
  if (opts.adminToken.length < MIN_ADMIN_TOKEN_LENGTH) throw new Error(`gateway: the admin token (AIS_GATEWAY_ADMIN_TOKEN) must be at least ${MIN_ADMIN_TOKEN_LENGTH} characters`);
  if (opts.sessions) {
    if (opts.sessions.token.length < MIN_ADMIN_TOKEN_LENGTH) throw new Error(`gateway: the session ingest token (AIS_GATEWAY_SESSIONS_TOKEN) must be at least ${MIN_ADMIN_TOKEN_LENGTH} characters`);
    if (opts.sessions.token === opts.adminToken) throw new Error("gateway: the session ingest token (AIS_GATEWAY_SESSIONS_TOKEN) must differ from the admin token");
  }
  if (opts.sessionsRestore) {
    const t = opts.sessionsRestore.token;
    if (t.length < MIN_ADMIN_TOKEN_LENGTH) throw new Error(`gateway: the session restore token (AIS_GATEWAY_SESSIONS_RESTORE_TOKEN) must be at least ${MIN_ADMIN_TOKEN_LENGTH} characters`);
    if (t === opts.adminToken) throw new Error("gateway: the session restore token (AIS_GATEWAY_SESSIONS_RESTORE_TOKEN) must differ from the admin token");
    if (opts.sessions && t === opts.sessions.token) throw new Error("gateway: the session restore token (AIS_GATEWAY_SESSIONS_RESTORE_TOKEN) must differ from the ingest token");
  }
  // The database is the only login source. The old file mode (no credential store: logins read from the process HOME) is gone:
  // the CLI enforces it, and so does the server, whoever calls it. Only a test that replaces the whole store (openStore) may omit it.
  if (!opts.credentialStore && !hooks.openStore) throw new Error("gateway: a credential store is required (AIS_GATEWAY_CREDENTIAL_STORE=pg and AIS_GATEWAY_STORE_KEY); the file mode was removed");
  startModelPriceRefresh();
  enableMemberStore(); // read each account's login from the gateway member store, not the local identity folders
  markGatewayOwnerProcess(); // this process alone refreshes gateway-managed logins
  const now = hooks.now ?? (() => new Date());
  const backoff = hooks.warmBackoff ?? { initialMs: 1_000, maxMs: 30_000 };
  const exit = hooks.exit ?? ((code: number) => process.exit(code));

  // One pool per route and one LISTEN connection for the whole process. Components borrow them and never close them.
  // The transaction pool serves every ordinary statement. The session route (LISTEN, the leader lock, the refresh locks)
  // uses `sessionDatabaseUrl`; when that is unset one pool on `databaseUrl` serves both, as before the split.
  const dbWorkload = workloadFromEnv(process.env, "gateway-node");
  const dbRoutes = getGatewayDbRoutes({ txUrl: opts.databaseUrl, sessionUrl: opts.sessionDatabaseUrl, workload: dbWorkload, metricsApp: "gateway-node" });
  const sharedSql = dbRoutes.tx;
  const sharedListener = getGatewayListener(dbRoutes.sessionUrl, { workload: dbWorkload, instrumented: dbRoutes.features.instrument, named: dbRoutes.features.named });
  const inner = (hooks.openStore ?? ((url: string) => new PgGatewayStore(url, { sql: sharedSql, listener: sharedListener })))(opts.databaseUrl);
  const store = new CachedGatewayStore(inner);
  const publicHosts = hooks.publicHosts ?? publicHostsFromEnv();
  const ledger = new LedgerBuffer(store, hooks.ledger ?? { max: 50_000, flushMs: 2_000, spoolDir: defaultLedgerSpoolDir() });
  const otel = hooks.otel === undefined ? createOtelExporterFromEnv(process.env) : (hooks.otel ?? undefined);
  const metrics = new PrometheusMetrics({
    ledgerDepth: () => ledger.depth,
    ledgerDropped: () => ledger.dropped,
    ledgerSpooled: () => ledger.spooled,
    ledgerReplayed: () => ledger.replayed,
    ledgerSpooledDepth: () => ledger.spooledDepth,
    ledgerQuarantined: () => ledger.quarantined,
    ...(otel ? { otelDropped: () => otel.dropped, otelQueueDepth: () => otel.depth } : {}),
  });
  const runaway = new RunawayTracker(runawayFromEnv(process.env));
  metrics.sections.push(() => runaway.render(LIMITS_PROVIDERS));
  metrics.publicHostsConfigured(publicHosts.length);
  metrics.appNoticesUp = () => (store.listening ? 1 : 0);
  if (publicHosts.length === 0) console.warn("gateway: AIS_GATEWAY_PUBLIC_HOSTS is empty, so /metrics, /healthz, /readyz and /browser/pair answer on every host, including a public tunnel; set it to the public host names");
  const alerter = createAlerter(hooks.notify ?? stderrNotifier);
  const failedTokens = new Map<string, string>();
  const refreshBackend = hooks.refreshBackend ?? new PgRefreshBackend(dbRoutes.sessionUrl, undefined, dbRoutes.session, undefined, { txSql: dbRoutes.tx, workload: dbWorkload, ...(dbRoutes.split ? { holders: sessionPgPoolMax(process.env) } : {}) });
  if (refreshBackend instanceof PgRefreshBackend) {
    const pool = refreshBackend;
    const replicaName = process.env.HOSTNAME ?? "gateway";
    // When a refresh finds no free guard connection: who holds them (accounts and how long), never a token.
    pool.onPoolExhausted = (state) => console.warn(JSON.stringify({ event: "refresh_guard_pool", replica: replicaName, podStartedAt: PROCESS_STARTED_AT, ...state }));
    metrics.sections.push(() => {
      const st = pool.poolState();
      return [
        "# HELP ais_gateway_refresh_guard_pool_in_use Refresh guard connections held now (one per account being refreshed).",
        "# TYPE ais_gateway_refresh_guard_pool_in_use gauge",
        `ais_gateway_refresh_guard_pool_in_use ${st.inUse}`,
        "# HELP ais_gateway_refresh_guard_pool_max Refresh guard connections this replica may hold at once.",
        "# TYPE ais_gateway_refresh_guard_pool_max gauge",
        `ais_gateway_refresh_guard_pool_max ${st.max}`,
        "# HELP ais_gateway_refresh_guard_pool_waiting Refreshes of other accounts waiting for a free guard connection.",
        "# TYPE ais_gateway_refresh_guard_pool_waiting gauge",
        `ais_gateway_refresh_guard_pool_waiting ${st.waiting}`,
        "# HELP ais_gateway_refresh_guard_pool_oldest_hold_seconds Longest time one guard connection has been held now.",
        "# TYPE ais_gateway_refresh_guard_pool_oldest_hold_seconds gauge",
        `ais_gateway_refresh_guard_pool_oldest_hold_seconds ${Math.max(0, ...st.holders.map((h) => h.heldMs)) / 1000}`,
      ];
    });
  }
  // PostgreSQL credential store: this replica's HOME follows the store; refreshes pull and push under the account lock.
  const pgCreds = opts.credentialStore;
  const homeStore = pgCreds ? new PgHomeStore(opts.databaseUrl, pgCreds.key, undefined, undefined, { sql: sharedSql, listener: sharedListener }) : undefined;
  const mirror = homeStore ? new HomeMirror(homeStore, { ...(hooks.home ? { home: hooks.home } : {}), scratchHome: isScratchHome(hooks.home ?? homedir()) }) : undefined;
  // The keep-alive pass and the heartbeat follow the leader: a change is part of the refresh story (which replica ran the pass).
  let triggerToolsRollupOnLeader: (() => void) | undefined;
  const logLeader = (isLeader: boolean): void => {
    console.info(JSON.stringify({ event: "refresh_leader", leader: isLeader, replica: process.env.HOSTNAME ?? "gateway", podStartedAt: PROCESS_STARTED_AT, at: new Date().toISOString() }));
    if (isLeader) triggerToolsRollupOnLeader?.();
  };
  const leader = pgCreds ? new PgLeader(dbRoutes.sessionUrl, hooks.leaderTryMs ?? 10_000, undefined, { workload: dbWorkload, instrumented: dbRoutes.features.instrument, named: dbRoutes.features.named, onChange: logLeader }) : undefined;
  metrics.sections.push(() => databaseMetrics.render({ listen: sharedListener.connectionUp, ...(leader ? { leader: leader.connectionUp } : {}) }));
  // A synthetic NOTIFY every 5 s drives ais_database_notify_age_seconds. It runs only against a real store, and only when the
  // routes are split (or AIS_DATABASE_HEARTBEAT=1). With the session URL unset no timer and no extra statement exists.
  const heartbeat = hooks.openStore ? undefined : createNotifyHeartbeat(dbRoutes.features, { listener: sharedListener, notify: (channel, payload) => sharedSql`SELECT pg_notify(${channel}, ${payload})`, workload: dbWorkload, sender: process.env.HOSTNAME ?? "gateway" });
  // Session enrichment (off unless AIS_SESSIONS_ENRICH is set): runs on the leader only; without a leader election it runs here alone.
  // The modules load only when the flag is on: every `ais` process reads its imports at start.
  const sessionsEnrich = hooks.openStore || !sessionsEnrichEnabled(process.env) ? undefined : (await import("./sessions/enrich-setup.ts")).createSessionsEnrichment({ env: process.env, sql: sharedSql, isLeader: () => !leader || leader.isLeader() });
  if (sessionsEnrich) metrics.sections.push(sessionsEnrich.render);
  // Session object existence check for ingest: uses the test hook when supplied, else wires the HoardDB / S3 read key.
  const sessionObjectExists = hooks.sessionObjectExists ?? (opts.sessions ? createSessionObjectExists(process.env) : undefined);
  // Session restore (off unless AIS_GATEWAY_SESSIONS_RESTORE_TOKEN is set): uses the session object store and/or the
  // unified transcript archive object store so cross-node restore works off the unified AIS store for every provider.
  let restoreDeps: { store: SessionsRestoreStore; source?: PartSource; identity?: string; transcriptSource?: PartSource; transcriptIdentity?: string } | undefined;
  if (opts.sessionsRestore) {
    if (hooks.sessionRestore) restoreDeps = hooks.sessionRestore;
    else {
      let sessionSource: PartSource | undefined;
      let sessionIdentity: string | undefined;
      try {
        const cfg = sessionsObjectConfigFromEnv(process.env);
        sessionSource = new S3PartSource(cfg);
        sessionIdentity = cfg.ageIdentity;
      } catch (err) {
        console.warn(`gateway: session restore sessions bucket unavailable: ${(err as Error).message}`);
      }
      let transcriptSource: PartSource | undefined;
      let transcriptIdentity: string | undefined;
      const trCfg = readerConfigFromEnv(process.env);
      if (trCfg) {
        transcriptSource = new S3PartSource({ ...trCfg.store, prefix: "" });
        transcriptIdentity = trCfg.ageIdentity;
      }
      if (sessionSource || transcriptSource) {
        restoreDeps = {
          store: new SessionStore(opts.databaseUrl, { sql: sharedSql }),
          ...(sessionSource ? { source: sessionSource } : {}),
          ...(sessionIdentity ? { identity: sessionIdentity } : {}),
          ...(transcriptSource ? { transcriptSource } : {}),
          ...(transcriptIdentity ? { transcriptIdentity } : {}),
        };
      } else {
        console.warn("gateway: session restore stays off: neither session nor transcript object store settings are configured");
      }
    }
  }
  if (mirror) setLocalWriteHook(async (abs, kind, account) => mirror.push([abs], account, kind));
  const grantPaths = (tool: RefreshableTool, identity: Identity): Promise<string[]> => effectiveGrantPaths(tool, identity).catch(() => [] as string[]);
  const inflightRefreshes = new Set<Promise<unknown>>();
  /** Logins diagnosed dead, by "tool/name": the refresh-token fingerprint the provider rejected and its OAuth code. Cleared when a new login lands. */
  const deadLogins = new Map<string, { fingerprint: string; code: string }>();
  /** Logins whose last refresh has an unknown outcome, by "tool/name": the refresh-token fingerprint that is never sent again. Cleared when a new login lands. */
  const atRiskLogins = new Map<string, { fingerprint: string; reason: string }>();
  /** The newest refresh-token fingerprint seen per login. A change is a new sign-in: the quiet period after a failed usage read ends. */
  const seenGrant = new Map<string, string>();
  const noteGrant = (provider: string, identity: string, fingerprint: string | undefined): void => {
    if (fingerprint === undefined) return;
    const key = `${provider}/${identity}`;
    const before = seenGrant.get(key);
    seenGrant.set(key, fingerprint);
    if (before !== undefined && before !== fingerprint) usage.forgetUpstream(provider as GatewayProvider, identity);
  };
  const markRevokedMarker = async (tool: string, name: string, code: string, rejected: string | undefined): Promise<void> => {
    if (memberStoreEnabled()) await recordLoginRevoked(tool, name, code, rejected).catch(() => undefined);
  };
  const guarded = guardRefresh(hooks.refreshImpl ?? refreshIdentityOAuthGrant, {
    backend: refreshBackend,
    metrics,
    ...(hooks.readGrant ? { readGrant: hooks.readGrant } : {}),
    // The gateway always has a database: a guard failure never refreshes (the file-lock fallback is for a gateway with no database).
    onDegraded: (account, why) => alerter.raise("refresh-guard-degraded", `${account.provider}/${account.identity}`, `the refresh guard is unavailable (${why}); the ${account.provider} login "${account.identity}" is not refreshed until the guard works again, and its current access token is served until it expires`),
    isStopping: () => draining,
    onAtRisk: (account, { fingerprint, reason, fresh }) => {
      const key = `${account.provider}/${account.identity}`;
      atRiskLogins.set(key, { fingerprint, reason });
      metrics.loginAtRisk(account.provider, account.identity, true);
      if (fresh) alerter.raise("login-at-risk", `${key}:${fingerprint}`, `an earlier refresh of the ${account.provider} login "${account.identity}" has an unknown outcome (${reason}); the provider may have rotated its token. The gateway sends no more refresh requests for it. Log back in with: ${loginCommand(account.provider as GatewayProvider, account.identity)}`);
    },
    onDead: (account, { fingerprint, code, fresh }) => {
      const key = `${account.provider}/${account.identity}`;
      deadLogins.set(key, { fingerprint, code });
      metrics.loginState(account.provider, account.identity, { revoked: true });
      // Only the replica that received the dead answer counts, alerts and writes the marker. A refusal (fresh false) on any
      // other replica, after a restart or a leader change, adds nothing: one alert per dead answer.
      if (!fresh) return;
      metrics.deadGrant(account.provider, account.identity, code);
      alerter.raise("login-revoked", `${key}:${fingerprint}`, `the ${account.provider} login "${account.identity}" is dead: the provider answered ${code} and only a new login helps; the gateway sends no more refresh requests for it. Log back in with: ${loginCommand(account.provider as GatewayProvider, account.identity)}`);
      if (fingerprint) void markRevokedMarker(account.provider, account.identity, code, fingerprint);
    },
    onGrantSeen: (account, fingerprint) => {
      noteGrant(account.provider, account.identity, fingerprint);
      const key = `${account.provider}/${account.identity}`;
      const risk = atRiskLogins.get(key);
      if (risk && risk.fingerprint !== fingerprint) {
        atRiskLogins.delete(key);
        alerter.recover("login-at-risk", `${key}:${risk.fingerprint}`);
        metrics.loginAtRisk(account.provider, account.identity, false);
      }
      const dead = deadLogins.get(key);
      if (!dead || dead.fingerprint === fingerprint) return;
      // A new login (a different refresh token) landed: the marker, the alert and the gauge clear.
      deadLogins.delete(key);
      alerter.recover("login-revoked", `${key}:${dead.fingerprint}`);
      metrics.loginState(account.provider, account.identity, { revoked: false });
      if (memberStoreEnabled()) void clearLoginRevoked(account.provider, account.identity).catch(() => undefined);
    },
    onInterrupted: (account, count) => {
      const key = `${account.provider}/${account.identity}`;
      if (count >= 2) alerter.raise("refresh-interrupted", key, `refreshes of the ${account.provider} login "${account.identity}" keep ending with an unknown outcome (${count} times); the token is retried, check the gateway and the provider`);
      else alerter.recover("refresh-interrupted", key);
    },
    onHealthy: (account) => alerter.recover("refresh-guard-degraded", `${account.provider}/${account.identity}`),
    ...(mirror
      ? {
          sync: {
            run: (account, fn) => mirror.withAccount(`${account.provider}/${account.identity}`, fn),
            pull: async (tool, identity) => mirror.pullAccount(`${tool}/${identity.name}`, await grantPaths(tool, identity)),
            push: async (tool, identity, written) => {
              await pushRefreshed(mirror, tool, identity, written, grantPaths);
              alerter.recover("credential-store-write-failed", `${tool}/${identity.name}`);
            },
          },
          onStoreWriteFailed: (account) => alerter.raise("credential-store-write-failed", `${account.provider}/${account.identity}`, `the gateway could not write the ${account.provider} login "${account.identity}" to the credential store after a refresh; the new token only exists on this replica until it can (check the database)`),
        }
      : {}),
  });
  const instrumented = instrumentRefresh(guarded, { metrics, alerter, failed: failedTokens });
  /** The one guarded refresh: the credential cache and the keep-alive both go through it, and stop() waits for it. */
  /** Last successful refresh per "tool/name", stamped for every gateway refresh (keep-alive, 401 path, ensureUsable). */
  const lastSuccessAt = new Map<string, string>();
  /** Refresh-token fingerprint produced by `lastSuccessAt`, per "tool/name", so a manual re-login ignores stale timestamps. */
  const lastSuccessFp = new Map<string, string>();
  const stamped = stampRefreshSuccess(instrumented, lastSuccessAt, now, (tool, name, at, result) => {
    metrics.refreshSucceededAt(tool, name, Math.floor(at.getTime() / 1000));
    if (result.expiresAt !== undefined) metrics.loginState(tool, name, { expiresAtSeconds: result.expiresAt, lifetimeSeconds: Math.max(0, result.expiresAt - Math.floor(at.getTime() / 1000)), revoked: false });
  }, lastSuccessFp);
  const managementCheck = hooks.isManaged ?? (pgCreds ? createManagementCheck() : undefined);
  /**
   * undefined: no gate (no credential store). true: managed, or the registry could not be read (only a successful read may mark a
   * login unmanaged, so an unreadable registry keeps the login refreshing as before, with an alert). false: unmanaged.
   */
  const isManaged = managementCheck
    ? async (tool: string, name: string): Promise<boolean> => {
        if (!(GATEWAY_REFRESH_TOOLS as readonly string[]).includes(tool)) return true;
        const managed = await managementCheck(tool, name).catch(() => undefined);
        if (managed === undefined) {
          alerter.raise("managed-check-unavailable", tool, `the gateway could not read the ${tool} identity registry to check which logins it manages; it keeps renewing logins as before until it can`);
          return true;
        }
        alerter.recover("managed-check-unavailable", tool);
        return managed;
      }
    : undefined;
  const unmanagedAlert = (tool: string, name: string): void => {
    metrics.refresh(tool, "unmanaged");
    console.info(JSON.stringify({ event: "refresh", provider: tool, identity: name, replica: process.env.HOSTNAME ?? "gateway", outcome: "unmanaged", expiresAt: null, code: null }));
    alerter.raise("login-unmanaged", `${tool}/${name}`, `the ${tool} login "${name}" is not managed by the gateway (it is not a member of a routed pool and has no gateway copy), so the gateway does not renew or serve it; route the identity through the gateway or stop using it in a gateway app`);
  };
  const refreshLogin = ((...a: Parameters<RefreshFn>) => {
    const [tool, identity] = a;
    // A swap pool folder holds no login of its own: its refresh goes through the member it names, which is checked there.
    if (isManaged && !identity.swapPool) {
      return isManaged(tool, identity.name).then((managed) => {
        if (managed) {
          alerter.recover("login-unmanaged", `${tool}/${identity.name}`);
          return refreshManaged(...a);
        }
        unmanagedAlert(tool, identity.name);
        return Promise.resolve<IdentityGrantRefresh>({ tool, identity: identity.name, outcome: "skipped-fresh", written: [], writeFailures: [], detail: "the gateway does not manage this login - not refreshed here" });
      });
    }
    return refreshManaged(...a);
  }) as RefreshFn;
  const refreshManaged = ((...a: Parameters<RefreshFn>) => {
    const p = stamped(...a);
    inflightRefreshes.add(p);
    const done = (): void => void inflightRefreshes.delete(p);
    p.then(done, done);
    return p;
  }) as RefreshFn;
  const baseCreds = hooks.creds ?? new CredentialCache({ refresh: refreshLogin, onRefresh: (provider, outcome) => metrics.refresh(provider, outcome) });
  // Pinned apps and pools name identities: an unmanaged one is refused at use, with an alert and a count, never served until its token lapses.
  const creds = watchCredentialReads(
    baseCreds,
    alerter,
    failedTokens,
    isManaged
      ? async (provider, identity) => {
          const name = await canonical(provider, identity);
          if (await isManaged(provider, name)) return false;
          unmanagedAlert(provider, name);
          return true;
        }
      : undefined,
  );
  const canonical = hooks.canonical ?? canonicalResolver();
  // No startup parameters here: the database pooler refuses them ("unsupported startup parameter: statement_timeout").
  // The usage source bounds every shared call itself.
  const readingsSql = hooks.usageReadings || hooks.ping || hooks.openStore ? undefined : sharedSql;
  const sharedReadings: UsageReadings = hooks.usageReadings ?? (readingsSql ? new PgUsageReadings(readingsSql) : new MemoryUsageReadings());
  const resetCreditInvalidations = hooks.resetCreditInvalidations ?? (readingsSql ? new PgResetCreditInvalidations(readingsSql) : new MemoryResetCreditInvalidations());
  const poolResetJournal = readingsSql ? new PgPoolResetJournal(readingsSql) : undefined;
  const reservationCleanup = poolResetJournal && new PoolResetReservationCleanup(
    (creditId, reservationId) => poolResetJournal.releaseAttempt(creditId, reservationId),
  );
  const redemptionScope = { provider: "internal-codex-redemption", identity: "gateway" };
  const localRedemptionQueue = new MemoryRefreshBackend();
  const generation = (identity: string) => bounded(resetCreditInvalidations.version(identity), 2_000, "Codex reset generation");
  async function withRedemptionLock<T>(run: () => Promise<T>): Promise<T> {
    // Queue locally so only one contender per replica uses a database connection.
    const local = await localRedemptionQueue.acquire(redemptionScope, 15_000);
    try {
      const shared = await refreshBackend.acquire(redemptionScope, 15_000);
      try {
        if (reservationCleanup?.pending) await reservationCleanup.retry();
        return await run();
      } finally {
        await shared.release().catch(() => undefined);
      }
    } finally {
      await local.release();
    }
  }
  const withCodexRedemption: CodexRedemptionGuard = (run, automatic = false) => withRedemptionLock(() => run(async (identity, context) => {
    if (poolResetJournal) {
      await checkCodexRedemptionFence(poolResetJournal, identity, context, automatic ? context.redeemRequestId : undefined);
    }
    context.signal?.throwIfAborted();
    // The same locked request already advanced the generation before its first POST.
    if (context.retryAfter401) return;
    try {
      await bounded(resetCredits.invalidate(identity), 2_000, "Codex reset invalidation");
    } catch (err) {
      console.warn(`gateway: Codex reset credit cache invalidation failed (${errorTag(err)})`);
      throw new Error("Codex reset generation could not be updated");
    }
  }));
  const codexResetGenerations = async (identities: readonly string[]): Promise<string[]> => {
    const names = await Promise.all(identities.map((identity) => canonical("codex", identity)));
    return withRedemptionLock(() => Promise.all(names.map(async (name) => JSON.stringify([name, await generation(name)]))));
  };
  const resetCredits = createCodexResetSource({
    invalidations: { version: generation, invalidate: (identity) => resetCreditInvalidations.invalidate(identity) },
    fetchCredits: async (identity) => {
      const credential = await creds.get("codex", identity);
      // Wait for any POST that published its generation before this inventory read.
      await withRedemptionLock(async () => {});
      return fetchCodexResetCredits(credential, hooks.fetch ?? fetch);
    },
  });
  async function codexCredential(identity: string) {
    const credential = await creds.get("codex", identity);
    if (credential.identity !== identity) throw new Error("Codex credential does not match the requested account");
    return credential;
  }
  // The reset log: one row for every reset attempt on every path. A failed write is counted and never blocks a reset.
  const resetLogStore: ResetLogStore = hooks.resetLogStore ?? (readingsSql ? new PgResetLog(readingsSql) : new MemoryResetLog());
  const resetLogger = createResetLogger({
    store: resetLogStore,
    // The same cached reading that GET /limits shows and the proxy selects on.
    usageFor: async (provider, identity) => hooks.usageFor ? hooks.usageFor(provider, identity) : usage.get(provider, await canonical(provider, identity)),
    metrics,
    now: () => now().getTime(),
  });
  const kvCache = hooks.kvCache ?? hoardKvFromEnv(process.env, { fetch: hooks.fetch ?? fetch, now: () => now().getTime() });
  const geminiState = new GeminiState(process.env.HOSTNAME?.trim() || hostname(), kvCache);
  const ultraStore = hooks.ultraUsage?.store ?? homeStore;
  const readUltraGrant = ultraStore ? storedUltraGrantReader(ultraStore, () => now().getTime()) : undefined;
  const ultraUsage = readUltraGrant ? createOpenCodeUltraReader(readUltraGrant, () => now().getTime(), hooks.ultraUsage) : undefined;
  const usage = createUsageSource({
    now: () => now().getTime(),
    fetchUsage: hooks.fetchUsage ?? withGeminiUsage(creds, geminiState, withOpencodeUsage(creds, withUsageAuthRefresh(creds, fetchPoolUsage)), hooks.fetch ?? fetch, () => now().getTime(), undefined, ultraUsage?.read),
    ultraBinding: readUltraGrant && (async (identity) => (await readUltraGrant(identity))?.binding),
    shared: sharedReadings,
    onReading: (provider, identity, reading) => resetLogger.onReading(provider, identity, reading),
    onRead: (provider, source) => metrics.usageRead(provider, source),
    onSharedError: () => metrics.usageSharedError(),
  });
  // An unrestricted pool app uses real logins only, and of those only the ones the gateway manages. The management gate
  // always runs (even without a credential store), so a non-gateway identity is never a candidate.
  const poolManaged = poolManagementCheck(creds, isManaged);
  const poolMembers =
    hooks.poolMembers ??
    (async (provider: GatewayProvider): Promise<string[]> => onlyManaged(provider, await defaultPoolMembers(provider), poolManaged));
  const autoResetConfig = hooks.autoReset ?? (hooks.openStore || hooks.ping ? undefined : {
    store: new PgAutoResetStore(sharedSql),
    pools: async (provider: AutoResetProvider) => {
      return (await namedPools(provider)).map(({ pool, members }) => ({ name: pool, members }));
    },
  });
  const autoReset = autoResetConfig && (() => {
    // All weekly proofs and the selected inventory must agree with the generations at spend time.
    const versions = new WeakMap<AbortSignal, Map<string, string>>();
    const generationsMatch = async (proof: Map<string, string>): Promise<boolean> => {
      const matches = await Promise.all([...proof].map(async ([name, before]) => before === await generation(name)));
      return matches.every(Boolean);
    };
    const clock = () => now().getTime();
    const recovery = createAutoResetRecovery({
      provider: "codex",
      resetLog: resetLogger,
      store: autoResetConfig.store,
      pools: () => autoResetConfig.pools("codex"),
      now: clock,
      claim: (input, signal) => withRedemptionLock(async () => {
        signal.throwIfAborted();
        return autoResetConfig.store.claim(input);
      }),
      freshUsage: async (identity, signal) => {
        if (await creds.loggedOut?.("codex", identity)) return undefined;
        signal.throwIfAborted();
        const credential = await codexCredential(identity);
        signal.throwIfAborted();
        // A pre-POST invalidation must precede every proof that uses its new generation.
        const before = await withRedemptionLock(() => {
          signal.throwIfAborted();
          return generation(identity);
        });
        signal.throwIfAborted();
        const reading = await fetchGatewayCodexUsage(credential, hooks.fetch ?? fetch, clock, signal);
        if (!reading || before !== await generation(identity)) return undefined;
        const proof = versions.get(signal) ?? new Map<string, string>();
        proof.set(identity, before);
        versions.set(signal, proof);
        return reading;
      },
      readCredits: async (identity, signal) => {
        const before = versions.get(signal)?.get(identity);
        if (before === undefined || before !== await generation(identity)) return undefined;
        const credential = await codexCredential(identity);
        signal.throwIfAborted();
        const inventory = await fetchCodexResetCredits(credential, hooks.fetch ?? fetch, signal, clock, "automatic");
        if (!inventory || before !== await generation(identity)) return undefined;
        const credits = inventory.creditExpiries;
        if (!poolResetJournal || !credits?.length) return inventory;
        if (await bounded(poolResetJournal.accountOutcomePending(identity, credential.accountId), 2_000, "Codex reset outcome")) {
          return undefined;
        }
        const attempted = await bounded(poolResetJournal.usedCredits(credits.map(({ id }) => id)), 2_000, "pool reset journal");
        return { ...inventory, creditExpiries: credits.filter(({ id }) => !attempted.has(id)) };
      },
      spend: (identity, id, requestId, signal, evidence) => {
        evidence.postAttempted(false);
        const proof = versions.get(signal);
        return spendCodexCredit(identity, requestId, {
          id,
          endsAt: evidence.endsAt,
          signal,
          now: clock,
          stillCurrent: evidence.stillCurrent,
          stillEligible: async () => proof?.has(identity) === true && evidence.stillCurrent() &&
            await generationsMatch(proof) && evidence.stillCurrent(),
          onPost: () => evidence.postAttempted(true),
          finishPostAfterDeadline: true,
          onKnownOutcome: (reportedId, outcome) => autoResetConfig.store.recordReportedCredit(requestId, reportedId, outcome),
        }, undefined, signal, async (name, context) => {
          const armed = await bounded(autoResetConfig.store.beginSpend(requestId, name, context.credential.accountId), 2_000, "Codex reset outcome");
          if (!armed) throw new CodexResetFenced();
        });
      },
    });
    return publishingRecovery("codex", recovery);
  })();

  async function claudeCredential(identity: string) {
    const credential = await creds.get("claude", identity);
    if (credential.identity !== identity) throw new Error("Claude credential does not match the requested account");
    return credential;
  }

  // Claude: the same engine behind an adapter that reads grants (cedar_ember) and spends one with the stored gateway credential.
  const claudeAutoReset = autoResetConfig && (() => {
    const clock = () => now().getTime();
    const doFetch = hooks.fetch ?? fetch;
    const readState = async (identity: string, signal: AbortSignal) => {
      if (await creds.loggedOut?.("claude", identity)) return undefined;
      signal.throwIfAborted();
      return fetchGatewayClaudeState(await claudeCredential(identity), doFetch, clock, signal);
    };
    const recovery = createAutoResetRecovery({
      provider: "claude",
      resetLog: resetLogger,
      store: autoResetConfig.store,
      pools: () => autoResetConfig.pools("claude"),
      now: clock,
      claim: (input, signal) => withRedemptionLock(async () => {
        signal.throwIfAborted();
        return autoResetConfig.store.claim(input);
      }),
      freshUsage: async (identity, signal) => (await readState(identity, signal))?.usage,
      readCredits: async (identity, signal) => (await readState(identity, signal))?.credits,
      spend: (identity, id, requestId, signal, evidence) => {
        evidence.postAttempted(false);
        return withRedemptionLock(async () => {
          signal.throwIfAborted();
          const credential = await claudeCredential(identity);
          const lock = await refreshBackend.acquire({ provider: "claude", identity }, 15_000);
          try {
            signal.throwIfAborted();
            return await consumeClaudeResetForIdentity(identity, credential, doFetch, {
              id, endsAt: evidence.endsAt, signal, now: clock, stillCurrent: evidence.stillCurrent,
              stillEligible: async () => evidence.stillCurrent(),
              beforePost: async () => {
                const armed = await bounded(autoResetConfig.store.beginSpend(requestId, identity, credential.accountId), 2_000, "Claude reset outcome");
                if (!armed) throw Object.assign(new Error("Another reset is pending for this account"), { status: 409, postAttempted: false });
              },
              onPost: () => evidence.postAttempted(true),
            });
          } finally {
            await lock.release().catch(() => undefined);
          }
        });
      },
    });
    return publishingRecovery("claude", recovery);
  })();

  function publishingRecovery(provider: GatewayProvider, recovery: ReturnType<typeof createAutoResetRecovery>): AutoResetRecovery {
    return {
      enabled: recovery.enabled,
      enabledFor: recovery.enabledFor,
      async recover(input: Parameters<typeof recovery.recover>[0]) {
        const confirmed = new Map<string, AutoResetUsage>();
        const identity = await recovery.recover({ ...input, onConfirmed: (name, reading) => confirmed.set(name, reading) });
        const reading = identity === undefined ? undefined : confirmed.get(identity);
        if (identity !== undefined && reading) void usage.publish(provider, identity, reading).catch(() => undefined);
        return identity;
      },
    };
  }

  async function spendLockedCodexCredit(
    beforePost: BeforeCodexPost,
    identity: string,
    redeemRequestId: string,
    selection?: CodexCreditSelection,
    signal = selection?.signal,
  ) {
    // Credential lookup can take the account lock itself.
    signal?.throwIfAborted();
    const credential = await codexCredential(identity);
    signal?.throwIfAborted();
    const lock = await refreshBackend.acquire({ provider: "codex", identity }, 15_000);
    try {
      signal?.throwIfAborted();
      if (selection && !await selection.stillEligible()) return { identity, result: "no_credit" as const, windowsReset: 0 };
      return await consumeCodexResetForIdentity(identity, redeemRequestId, { creds, fetch: hooks.fetch ?? fetch, credential, signal }, selection, beforePost);
    } finally {
      await lock.release().catch(() => undefined);
    }
  }

  async function spendCodexCredit(
    identity: string,
    redeemRequestId: string,
    selection?: CodexCreditSelection,
    invalidated?: (version: string) => void,
    signal = selection?.signal,
    prepare?: BeforeCodexPost,
  ) {
    return withCodexRedemption(async (beforePost) => {
      return spendLockedCodexCredit(async (name, context) => {
        await beforePost(name, context);
        if (invalidated && poolResetJournal) {
          const version = await generation(name).catch(() => undefined);
          if (version !== undefined) invalidated(version);
        }
        await prepare?.(name, context);
      }, identity, redeemRequestId, selection, signal);
    }, selection !== undefined);
  }

  const clock = () => now().getTime();
  async function namedPools(provider: GatewayProvider): Promise<NamedGatewayPool[]> {
    const members = await poolMembers(provider);
    const names = await Promise.all(members.map((name) => canonical(provider, name)));
    // Gemini keeps no registry: its one pool is derived from the member store, as the console's pool list derives it.
    if (provider === "gemini") return derivedGeminiPools(names);
    const file = await loadRegistryFor(provider);
    return namedGatewayPools(file, names).map(({ name, members }) => ({ tool: provider, pool: name, members }));
  }

  async function readCodexPoolUsage(identity: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (await creds.loggedOut?.("codex", identity)) return undefined;
    const credential = await codexCredential(identity);
    signal.throwIfAborted();
    return fetchGatewayCodexUsage(credential, hooks.fetch ?? fetch, clock, signal, "pool");
  }

  async function thresholdReadings(scopes: NamedGatewayPool[]) {
    const readings = new Map<string, Promise<Awaited<ReturnType<typeof usage.get>>>>();
    const read = (provider: GatewayProvider, identity: string) => {
      const key = JSON.stringify([provider, identity]);
      const reading = readings.get(key) ?? bounded((async () => {
        if (provider === "codex") {
          const current = await readCodexPoolUsage(identity, AbortSignal.timeout(10_000));
          if (poolResetJournal) {
            await bounded(poolResetJournal.reconcileReading(identity, current), 2_000, "pool reset recovery").catch(() => undefined);
          }
          return current;
        }
        if (await creds.loggedOut?.(provider, identity)) return undefined;
        await usage.refreshManual(provider, identity);
        if (usage.lastFailure(provider, identity)) return undefined;
        return usage.get(provider, identity);
      })(), 12_000, "pool usage").catch(() => undefined);
      readings.set(key, reading);
      return reading;
    };
    return Promise.all(scopes.map(async (scope): Promise<PoolThreshold> => {
      const current = await Promise.all(scope.members.map((identity) => read(scope.tool, identity)));
      const verifiedResetAt = scope.tool === "codex" && poolResetJournal
        ? await bounded(poolResetJournal.verifiedAt(scope.members), 2_000, "pool recovery").catch(() => undefined)
        : undefined;
      const observedAt = clock();
      return { tool: scope.tool, pool: scope.pool, observedAt, ...poolUtilisation(current, observedAt), verifiedResetAt };
    }));
  }

  async function assessPoolReset(tool: GatewayProvider, pool: string, signal: AbortSignal) {
    const scope = (await namedPools(tool)).find((entry) => entry.pool === pool);
    if (!scope) return undefined;
    if (tool !== "codex") {
      const [threshold] = await thresholdReadings([scope]);
      return { review: { ...threshold, members: scope.members, availability: "unsupported" as const }, readings: [] };
    }
    const fetched = await Promise.all(scope.members.map(async (identity) => {
      try {
        if (await creds.loggedOut?.("codex", identity)) return undefined;
        const credential = await codexCredential(identity);
        signal.throwIfAborted();
        const [reading, inventory] = await Promise.all([
          fetchGatewayCodexUsage(credential, hooks.fetch ?? fetch, clock, signal, "pool").catch(() => undefined),
          fetchCodexResetCredits(credential, hooks.fetch ?? fetch, signal, clock, "automatic").catch(() => undefined),
        ]);
        return { reading, inventory, accountId: credential.accountId };
      } catch {
        return undefined;
      }
    }));
    signal.throwIfAborted();
    const pending = await bounded(Promise.all(scope.members.map(async (identity, index) =>
      await poolResetJournal!.accountOutcomePending(identity, fetched[index]?.accountId) ? identity : undefined,
    )), 2_000, "Codex reset outcome");
    signal.throwIfAborted();
    const ids = [...new Set(fetched.flatMap((row) => row?.inventory?.creditExpiries?.map(({ id }) => id) ?? []))];
    const used = await bounded(poolResetJournal!.usedCredits(ids), 2_000, "pool reset journal");
    const readings = fetched.map((row) => row?.reading);
    return {
      review: poolResetReview(scope, readings, fetched.map((row) => row?.inventory), used, clock(),
        new Set(pending.filter((identity) => identity !== undefined))),
      readings,
    };
  }

  async function reconcileCodexReset(
    identity: string,
    baseline: Awaited<ReturnType<typeof usage.get>>,
    consumedAt: number,
    version?: string,
    before = baseline,
    pool = false,
  ) {
    // Read only this account from OpenAI. A different replica may still have the pre-reset shared cache.
    let latest = before;
    // Keep the fresh reads inside the console's 30-second Gateway request timeout.
    const deadline = Date.now() + 6_000;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finished = await Promise.race([
        (pool
          ? readCodexPoolUsage(identity, AbortSignal.timeout(remaining)).then((reading) => { latest = reading ?? latest; })
          : attempt === 0 ? usage.refreshNowAfterInflight("codex", identity) : usage.refreshNow("codex", identity)
        ).then(() => true, () => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), remaining); }),
      ]);
      if (timer) clearTimeout(timer);
      if (!finished) break;
      if (!pool) latest = await usage.get("codex", identity).catch(() => latest);
      if (codexResetRelieved(latest, consumedAt, baseline)) {
        if (version !== undefined && poolResetJournal) {
          await bounded(poolResetJournal.markVerified(identity, version), 2_000, "pool reset recovery").catch(() => undefined);
        }
        if (pool && latest) void usage.publish("codex", identity, latest).catch(() => undefined);
        return { status: "confirmed" as const, usage: latest };
      }
    }
    return { status: "pending" as const, ...(latest ? { usage: { ...latest, stale: true } } : {}) };
  }
  const browserPoolMembers = hooks.browserPoolMembers ?? defaultBrowserPoolMembers;
  const browserIdentityExists = hooks.browserIdentityExists ?? defaultBrowserIdentityExists;

  // Side-panel chat is on when the cluster env is complete, or when a test gives a pod transport.
  let chatEnv: ChatEnvConfig | undefined;
  if (!hooks.chatTransport) {
    try {
      chatEnv = chatConfigFromEnv(process.env);
    } catch (err) {
      console.warn(`gateway: side-panel chat is off (${describe(err)})`);
    }
  }
  // A test transport or test Kubernetes API also selects the in-memory chat store and bus.
  const chatTesting = hooks.chatTransport !== undefined || hooks.chatKubeApi !== undefined;
  const chatOn = hooks.chatTransport !== undefined || chatEnv !== undefined;
  let chatBroker: ChatBroker | undefined;
  // Starred models. Built with the chat stack, so the admin routes read it late.
  let favourites: FavouritesService | undefined;
  // The hub reads `onChat` and `onAttach` from this same object when a frame arrives. The chat stack sets them after it is built (below),
  // so a gateway with chat off or failed answers every chat frame with `chat.reject` unavailable.
  const hubOpts: HubOptions = { authToken: async (t) => {
      const b = await authBrowserToken(store, t);
      if (b) await store.touchBrowserBinding(b.name, new Date().toISOString()).catch(() => {});
      return b;
    },
    metrics };
  const hub = new BrowserHub(hubOpts);
  // Several replicas: a call for a browser whose socket another replica holds is forwarded there (browser/cluster.ts).
  const relay = opts.replicaUrl
    ? new ClusterBrowserHub({ hub, databaseUrl: opts.databaseUrl, replicaId: `${process.env.HOSTNAME ?? "gateway"}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`, replicaUrl: opts.replicaUrl, adminToken: opts.adminToken, sql: sharedSql, listener: sharedListener })
    : undefined;
  const browser = relay ?? hub;
  metrics.browserGauges = { connected: () => hub.connected().length, sessions: () => hub.activeSessions() };
  // Second line for Chrome tab groups of finished T3 threads (browser/thread-sweep.ts). Off unless BROWSER_SWEEP_T3_URLS is set.
  const threadSweepCfg = sweepConfigFromEnv(process.env);
  if (threadSweepCfg) startThreadSweep(browser, threadSweepCfg, { metrics });

  /** Aborts when the gateway stops: requests held for a full pool end at once, so they never block the drain. */
  const drainCtrl = new AbortController();
  const appDeps: GatewayDeps = {
    drainSignal: drainCtrl.signal,
    resetLog: resetLogger,
    autoReset,
    autoResets: { ...(autoReset ? { codex: autoReset } : {}), ...(claudeAutoReset ? { claude: claudeAutoReset } : {}) },
    withCodexRedemption,
    codexResetGenerations,
    store,
    ledger,
    runaway,
    ...(otel ? { otel } : {}),
    creds,
    usageFor: hooks.usageFor ?? (async (provider, identity) => usage.get(provider, await canonical(provider, identity))),
    ...(hooks.usageFor ? {} : {
      refreshUsage: async (provider: GatewayProvider, identity: string) => usage.refreshNow(provider, await canonical(provider, identity)),
      refreshUsageAuto: async (provider: GatewayProvider, identity: string) => usage.refreshAuto(provider, await canonical(provider, identity)),
      refreshUsageAfterQuota: async (provider: GatewayProvider, identity: string) => usage.refreshAfterQuota(provider, await canonical(provider, identity)),
    }),
    canonical,
    sideCountHealth: (ok) => (ok ? alerter.recover("side-count-unavailable", "gateway") : alerter.raise("side-count-unavailable", "gateway", "the gateway database could not count list, search and speech requests; the limit is enforced per replica from memory until it can")),
    poolMembers,
    browserPoolMembers,
    browserIdentityExists,
    browserHub: browser,
    ...(chatOn ? { chat: { principal: async (token: string) => chatBroker?.principal(token) } } : {}),
    fetch: hooks.fetch ?? fetch,
    now,
    metrics: recoverOnSuccess(metrics, alerter),
    geminiState,
    ...(kvCache ? { kvCache } : {}),
    // Pool session affinity: every provider flag is off unless AIS_GATEWAY_AFFINITY_<PROVIDER> is set (affinity.ts).
    affinity: new PoolAffinity(affinityConfigFromEnv(process.env), kvCache, () => now().getTime()),
    ...(opts.upstreamHeadersTimeoutMs !== undefined ? { upstreamHeadersTimeoutMs: opts.upstreamHeadersTimeoutMs } : {}),
    ...(opts.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: opts.streamIdleTimeoutMs } : {}),
  };
  const proxy = createGatewayApp(appDeps);
  /** The active app of one of the given providers that a gateway token belongs to, for the CONNECT proxy. */
  const appForToken = async (token: string, providers: GatewayProvider[]): Promise<{ name: string; provider: GatewayProvider; style: ApiStyle } | undefined> => {
    if (!warmed || !parseToken(token)) return undefined;
    for (const app of await store.listApps()) {
      if (app.state === "active" && providers.includes(app.provider) && (await verifyToken(store, app.name, token, now()))) return { name: app.name, provider: app.provider, style: app.style };
    }
    return undefined;
  };
  // The renewal list must not look complete when a registry could not be read: the strict list throws, and the admin route answers 503.
  const renewalAccounts = hooks.keepAliveAccounts ?? ((tool: string) => listGatewayManagedAccountsStrict(undefined, tool));
  const modelsCheckCache = createModelsCheckCache();
  const toolsZone = usageDayZoneFromEnv(process.env);
  const agyTelemetryToken = (opts.agyTelemetryToken ?? process.env.AIS_GATEWAY_AGY_TELEMETRY_TOKEN)?.trim() || undefined;
  if (agyTelemetryToken !== undefined) {
    if (agyTelemetryToken.length < MIN_ADMIN_TOKEN_LENGTH) {
      throw new Error(`gateway: the agy telemetry ingest token (AIS_GATEWAY_AGY_TELEMETRY_TOKEN) must be at least ${MIN_ADMIN_TOKEN_LENGTH} characters`);
    }
    if (agyTelemetryToken === opts.adminToken) {
      throw new Error("gateway: the agy telemetry ingest token (AIS_GATEWAY_AGY_TELEMETRY_TOKEN) must differ from the admin token");
    }
  }
  const admin = createAdminApp({
    store,
    toolsZone,
    ...(agyTelemetryToken ? { agyTelemetryToken } : {}),
    publishAgyQuota: async (identity, reading, observedAtMs) => usage.publishSnapshot("gemini", await canonical("gemini", identity), reading, observedAtMs),
    reportedGeminiIdentities: async () => (await sharedReadings.loadAll()).filter((r) => r.provider === "gemini" && (r.reading.windows?.length ?? 0) > 0).map((r) => r.identity),
    ...(creds.geminiRouteOf ? { geminiRouteOf: creds.geminiRouteOf.bind(creds) } : {}),
    ...(kvCache ? { uiPreferencesKv: kvCache } : {}),
    autoReset: autoResetConfig,
    ...(hooks.openStore || hooks.ping ? {} : { consoleJobs: new PgConsoleJobStore(sharedSql) }),
    resetLog: resetLogger,
    resetLogStore,
    ...(poolResetJournal && reservationCleanup ? { poolReset: {
      thresholds: async () => {
        const groups = await Promise.all([...USAGE_READER_PROVIDERS].map((provider) => namedPools(provider)));
        return thresholdReadings(groups.flat().filter(({ tool, pool }) => validPoolRoute(tool, pool)));
      },
      review: async (provider, pool, signal) => {
        if (provider === "codex" && reservationCleanup.pending) await withRedemptionLock(async () => {});
        signal.throwIfAborted();
        return (await assessPoolReset(provider, pool, signal))?.review;
      },
      confirm: (pool, confirmation, signal, deadlineAt, actor) => confirmPoolReset(pool, confirmation, signal, {
        resetLog: resetLogger,
        ...(actor ? { actor } : {}),
        journal: poolResetJournal,
        cleanup: reservationCleanup,
        guard: withCodexRedemption,
        assess: (name, abort) => assessPoolReset("codex", name, abort),
        members: async (name) => (await namedPools("codex")).find((entry) => entry.pool === name)?.members,
        spend: spendLockedCodexCredit,
        version: generation,
        reconcile: (identity, baseline, consumedAt, version) =>
          reconcileCodexReset(identity, baseline, consumedAt, version, baseline, true),
        now: clock,
        deadlineAt,
      }),
    } } : {}),
    readStore: inner,
    adminToken: opts.adminToken,
    now,
    devicePair: { ...(process.env.AIS_GATEWAY_PAIR_PROXY_URL?.trim() ? { proxyUrl: process.env.AIS_GATEWAY_PAIR_PROXY_URL.trim() } : {}) },
    ...(opts.instances ? { instances: { namespaces: opts.instances.namespaces, log: (line: string) => console.info(line) } } : {}),
    renewal: () => buildRenewalReport({ tools: GATEWAY_REFRESH_TOOLS, accounts: renewalAccounts, summary: () => refreshBackend.summary?.() ?? Promise.resolve([]), isRevoked: (tool, name, fingerprint) => fingerprint !== undefined && deadLogins.get(`${tool}/${name}`)?.fingerprint === fingerprint, now }),
    ...(refreshBackend.recentAttempts ? { refreshAttempts: (query) => refreshBackend.recentAttempts!(query) } : {}),
    ...(homeStore
      ? {
          // Host credential sync over HTTP (admin-store.ts): the host never opens a database connection of its own.
          storeAdmin: {
            homeStore,
            journal: async (provider: string, identity: string, oldFp: string) => {
              // Lock-free read-only query (txSql) avoids taking the exclusive refresh lock on follower pods.
              if (refreshBackend.findByOldFp) return await refreshBackend.findByOldFp({ provider, identity }, oldFp);
              const lock = await refreshBackend.acquire({ provider, identity }, 5_000);
              try {
                return await lock.findByOldFp(oldFp);
              } finally {
                await lock.release();
              }
            },
          },
        }
      : {}),
    identityState: hooks.identityState ?? defaultIdentityState,
    // The same cached usage reads the proxy selects on: the console Limits page shows them through GET /limits.
    usageFor: hooks.usageFor ?? (async (provider, identity) => usage.get(provider, await canonical(provider, identity), true)),
    refreshUsageFor: async (provider, identity) => usage.refreshManual(provider, await canonical(provider, identity), 0),
    usageFailureFor: async (provider, identity) => usage.lastFailure(provider, await canonical(provider, identity)),
    loginRevokedFor: async (provider, identity) => provider === "gemini" ? (await readGeminiRevoked(await canonical(provider, identity))) !== undefined : (memberStoreEnabled() && isMemberStoreTool(provider) ? readLoginRevoked(provider, await canonical(provider, identity)) !== undefined : false),
    refreshResetCreditsFor: async (identity) => resetCredits.expire(await canonical("codex", identity)),
    resetCreditsFor: resetCredits,
    cachedResetCreditsFor: (identity) => resetCredits.peek(identity),

    poolMembers,
    canonical,
    modelsCheck: (filter) => {
      const key = `${filter.provider ?? ""}|${filter.id ?? ""}`;
      return modelsCheckCache(key, async () => {
        const apps = await inner.listApps();
        const identities = (await Promise.all(LIMITS_PROVIDERS.filter((p) => filter.provider === undefined || p === filter.provider).map(async (provider) => (await limitsIdentities({ poolMembers, canonical }, apps, provider)).map((identity) => ({ provider, identity }))))).flat();
        // One run serves every caller of the cache window, so it stops on the gateway's drain, never on one caller's abort. Its own 60 s limit
        // does not throw: the reads that are not done show a timeout stage and the finished ones stay (models-check.ts).
        return runModelsCheck({ deps: appDeps, apps, identities, filter, signal: drainCtrl.signal });
      });
    },
    // The member's stored credential spends the grant; never refreshed here (the keep-alive owns rotation).
    // It shares the redemption lock with the automatic spend, and it waits for an unresolved automatic POST on the same member.
    spendReset: hooks.spendReset ?? ((identity, grantId) => withRedemptionLock(async () => {
      // A failed or slow check ends before any POST: it is a refusal, not an unknown outcome.
      const pendingAuto = autoResetConfig
        ? await bounded(autoResetConfig.store.spendPending("claude", identity), 2_000, "Claude reset outcome").catch((error: unknown) => { throw Object.assign(error instanceof Error ? error : new Error(String(error)), { postAttempted: false }); })
        : false;
      if (pendingAuto) {
        throw Object.assign(new Error("An automatic Claude reset on this account has no recorded outcome yet"), { status: 409 });
      }
      const out = await (hooks.claudeReset ?? ((name, grant) => useClaudeReset(name, grant, { noRefresh: true })))(identity, grantId);
      await bounded(usage.refreshNow("claude", identity), hooks.claudeResetRefreshTimeoutMs ?? 8_000, "Claude post-reset usage refresh").catch(() => {});
      return out;
    })),
    spendCodexReset: hooks.spendCodexReset ?? (async (identity, redeemRequestId, signal) => {
      const before = await usage.get("codex", identity).catch(() => undefined);
      const beforeAt = before ? Date.parse(before.capturedAt) : Number.NaN;
      const baseline = before && !before.stale && before.status !== "unavailable" && Number.isFinite(beforeAt) ? before : undefined;
      let version: string | undefined;
      const result = await spendCodexCredit(identity, redeemRequestId, undefined, (value) => { version = value; }, signal);
      if (result.result !== "reset" && result.result !== "already_redeemed") return { ...result, reconciliation: { status: "not_needed" as const } };

      const reconciliation = await reconcileCodexReset(identity, baseline, Date.now(), result.result === "reset" ? version : undefined, before);
      return { ...result, reconciliation };
    }),
    browserPoolMembers,
    browserIdentityExists,
    browserHub: browser,
    favourites: () => favourites,
    ...(opts.sessions
      ? {
          sessions: {
            token: opts.sessions.token,
            store: hooks.sessionStore ?? new SessionStore(opts.databaseUrl, { sql: sharedSql }),
            ...(opts.sessions.flushGapSeconds !== undefined ? { flushGapSeconds: opts.sessions.flushGapSeconds } : {}),
            now,
            metrics,
            ...(sessionObjectExists ? { objectExists: sessionObjectExists } : {}),
          },
        }
      : {}),
    ...(opts.sessionsRestore && restoreDeps ? { sessionsRestore: { token: opts.sessionsRestore.token, ...restoreDeps, metrics } } : {}),
    metrics,
    onBindingRevoked: async (binding, before) => {
      await chatBroker?.closeBinding(binding, before === undefined ? {} : { before }).catch(() => metrics.chatError("close_binding"));
    },
    ...(hooks.overlapMs !== undefined ? { overlapMs: hooks.overlapMs } : {}),
  });

  let warmed = false;
  let draining = false;
  // Readiness also waits for the usage cache, so GET /limits never answers "unavailable" right after a rollout.
  const usageGate = createWarmGate({ timeoutMs: hooks.usageWarmTimeoutMs ?? positiveIntEnv("AIS_GATEWAY_USAGE_WARM_TIMEOUT_MS", 90_000) });
  let usageWarmupTimeouts = 0;
  let usageWarmupCold = 0;
  // The CONNECT proxy listener. Configured but not listening makes /readyz 503, and after a long outage /healthz 503 too.
  const connectConfigured = opts.connect !== undefined;
  const connectHealthzLimitMs = hooks.connectRetry?.healthzLimitMs ?? CONNECT_HEALTHZ_LIMIT_MS;
  let connectProxy: RunningUsageProxy | undefined;
  let connectDownSince = now().getTime();
  let connectFailures = 0;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  let connectAttempt: Promise<void> | undefined;
  const connectDownMs = (): number => (connectConfigured && !connectProxy ? Math.max(0, now().getTime() - connectDownSince) : 0);
  metrics.connectProxy = () => ({ configured: connectConfigured, up: connectProxy !== undefined, downSeconds: Math.floor(connectDownMs() / 1000), failures: connectFailures });
  // Readiness answers the same in /readyz, in ais_gateway_ready and in ready(): a configured CONNECT proxy must listen.
  const isReady = (): boolean => warmed && !draining && usageGate.isReady() && (!connectConfigured || connectProxy !== undefined);
  // Drain bookkeeping (drain.ts). Probe and metrics requests are not client work: they never count as in flight.
  const drainCfg = drainTiming(process.env, hooks.drain);
  let probesInFlight = 0;
  let lastArrivalAt = 0;
  let refusing = false;
  const drainStats = new DrainStats(() => ({
    requests: Math.max(0, server.pendingRequests - probesInFlight),
    tunnels: connectProxy?.tunnels?.().busy ?? 0,
  }));
  metrics.sections.push(() => drainStats.render());
  metrics.readiness = () => ({ ready: isReady(), state: usageGate.state() });
  metrics.usageWarmup = () => ({ seconds: (usageGate.result()?.durationMs ?? 0) / 1000, timeouts: usageWarmupTimeouts, cold: usageWarmupCold });
  let storeSynced = false;
  let relayStarted = false;
  /** Last time the database answered the ping (ms); reported by /readyz, never a reason to drop out of the rotation once warm. */
  let dbOkAt = 0;
  let dbDownLogged = false;
  const pingMs = hooks.pingMs ?? 5_000;
  const pingSql = hooks.ping || hooks.openStore ? undefined : sharedSql;
  const ping = hooks.ping ?? (pingSql ? async () => void (await pingSql`SELECT 1`) : async () => undefined);
  const checkDb = async (): Promise<void> => {
    try {
      await bounded(ping(), Math.min(2_000, pingMs), "database ping");
      dbOkAt = Date.now();
      if (dbDownLogged) console.info("gateway: database reachable again");
      dbDownLogged = false;
    } catch (err) {
      if (dbOkAt > 0 && !dbOk() && !dbDownLogged) {
        dbDownLogged = true;
        console.warn(`gateway: database unreachable (${errorTag(err)}); still ready, serving from loaded logins`);
      }
    }
  };
  const dbOk = (): boolean => Date.now() - dbOkAt <= pingMs * 3;
  const pingTimer = setInterval(() => void checkDb(), pingMs);
  pingTimer.unref?.();
  void checkDb();
  /** The host home the registries were written on, so their paths translate on any node (unless the deployment set it). */
  async function adoptStoreMeta(): Promise<void> {
    if (!mirror || process.env.AIS_HOST_HOME?.trim()) return;
    try {
      const meta = JSON.parse(await readFile(mirror.abs(STORE_META_PATH), "utf8")) as { hostHome?: unknown };
      if (typeof meta.hostHome === "string" && meta.hostHome.startsWith("/")) process.env.AIS_HOST_HOME = meta.hostHome;
    } catch {
      // no import yet: paths are used as they are
    }
  }
  let wake: (() => void) | undefined;
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(t);
        resolve();
      };
    });

  /**
   * Reads each configured identity once, to log and count the ones that fail and to prefill the usage
   * cache. A bad identity only fails its own app's requests, so this never blocks readiness.
   */
  async function probeIdentities(): Promise<void> {
    const prefilled = new Set<string>();
    const prefill = async (provider: GatewayProvider, name: string): Promise<void> => {
      const c = await canonical(provider, name);
      const key = `${provider}\u0000${c}`;
      if (prefilled.has(key)) return;
      prefilled.add(key);
      // A custom usageFor hook disables the source-backed warm set, so keep probe prefill for those hosts.
      if (hooks.usageFor) await usage.prefill(provider, c).catch(() => undefined);
    };
    for (const app of await store.listApps()) {
      if (app.state !== "active") continue;
      const listed = app.target.kind === "pin" ? [app.target.identity] : [];
      for (const identity of listed) {
        try {
          await creds.get(app.provider, identity);
        } catch (err) {
          metrics.credentialUnreadable(app.name, app.provider, await canonical(app.provider, identity));
          console.warn(`gateway: app "${app.name}" cannot read ${app.provider} identity "${identity}" (${describe(err)}); its requests will fail`);
        }
        await prefill(app.provider, identity);
      }
      // A pool app may use any current member.
      if (app.target.kind === "pool") {
        for (const member of await poolMembers(app.provider).catch(() => [] as string[])) await prefill(app.provider, member);
      }
    }
  }

  /**
   * Fills the usage cache for exactly the identities GET /limits lists, in parallel. The timeout covers reading the set too.
   * The set comes from the warm cached store. GET /limits reads the database, which agrees for active pinned apps
   * (the cache follows the database by change notices and a timed refresh).
   */
  async function warmUsage(): Promise<void> {
    const keys = async (): Promise<string[]> => {
      if (hooks.usageFor) return [];
      const apps = await store.listApps();
      const out: string[] = [];
      for (const provider of LIMITS_PROVIDERS) {
        for (const identity of await limitsIdentities({ poolMembers, canonical }, apps, provider)) out.push(`${provider}/${identity}`);
      }
      return out;
    };
    // Seed from the readings the other replicas took, so a fresh replica shows figures even when upstream answers 429. A failure skips it.
    const seedMs = Math.max(1, Math.min(hooks.usageWarmTimeoutMs ?? 90_000, 5_000));
    await bounded(sharedReadings.loadAll(), seedMs, "shared usage readings").then((rows) => usage.seed(rows), () => metrics.usageSharedError());
    // Rows that still wait for an `after` reading, from before this replica started. A failure only delays the fill.
    await resetLogger.warm();
    const result = await usageGate.run(keys, (key) => {
      const slash = key.indexOf("/");
      return usage.prefill(key.slice(0, slash) as GatewayProvider, key.slice(slash + 1));
    });
    // A drain ends the run early. That is neither a timeout nor a reason to warn.
    if (result.outcome === "draining") return;
    if (result.outcome === "timeout") {
      usageWarmupTimeouts += 1;
      usageWarmupCold = result.cold.length;
      console.warn(`gateway: usage cache still cold after ${result.durationMs} ms for ${result.cold.join(", ")}; ready anyway`);
    } else {
      console.info(`gateway: usage cache warm in ${result.durationMs} ms, ready for traffic`);
    }
  }

  /** Retries with backoff until warm: a database that is down at start leaves the gateway unready, never crashed. */
  async function warmUp(): Promise<void> {
    let delay = backoff.initialMs;
    while (!draining) {
      let stage = "migrate";
      try {
        await (hooks.migrate ?? migrate)(opts.databaseUrl);
        // The tables exist now. start() does nothing when the loop runs already (this block can run again after a failed warm-up).
        if (!draining) sessionsEnrich?.enricher.start();
        if (!draining) void heartbeat?.start();
        if (mirror && homeStore && !storeSynced) {
          stage = "credential store";
          await mirror.pullAll();
          // A login file with no database row (left in HOME by anything but this mirror) is set aside, never read.
          const aside = await mirror.setAsideUnlistedLogins();
          if (aside.length > 0) console.warn(`gateway: ${aside.length} login file(s) in HOME had no database row and were set aside (${aside.map((p) => p.split("/").slice(-3, -1).join("/")).join(", ")})`);
          await adoptStoreMeta();
          await seedFromHeartbeat();
          await mirror.start(hooks.storePollMs ?? 5_000);
          leader?.start();
          storeSynced = true;
        }
        if (relay && !relayStarted) {
          relayStarted = true;
          await relay.start();
        }
        stage = "app cache";
        await store.warm();
        if (draining) return;
        warmed = true;
        // Starts before the listener below, so the timeout covers every step after the store is warm.
        void warmUsage().catch(() => undefined);
        void gaugeTick();
        pruneJournal();
        store.startRefresh(hooks.refreshIntervalMs ?? 15_000);
        // Other replicas' changes (a revoke above all) arrive at once; the timed refresh stays as the fallback.
        await store.startListening().catch((err) => console.warn(`gateway: app change notices unavailable (${describe(err)}); the ${(hooks.refreshIntervalMs ?? 15_000) / 1000} s refresh still applies`));
        console.info("gateway: store warm, usage cache warm-up started");
        void probeIdentities().catch(() => undefined);
        return;
      } catch (err) {
        console.warn(`gateway: warm-up failed at ${stage} (${describe(err)}); retrying in ${delay} ms`);
        await sleep(delay);
        delay = Math.min(delay * 2, backoff.maxMs);
      }
    }
  }

  resetRealtimeDrain();
  const isRealtime = (ws: { data?: unknown }): boolean => (ws.data as { kind?: string } | undefined)?.kind === "realtime";
  const isGeminiLive = (ws: { data?: unknown }): boolean => (ws.data as { kind?: string } | undefined)?.kind === "gemini-live";
  const server = Bun.serve({
    hostname: hooks.host ?? "0.0.0.0",
    port: opts.port,
    // Do not impose Bun's 128 MiB body cap; bodies over REPLAY_LIMIT_BYTES stream straight through.
    maxRequestBodySize: UNLIMITED_REQUEST_BODY_BYTES,
    // Disable Bun's per-connection idle timeout so long-running inference/SSE calls are governed by app.ts upstream timeouts and ingress timeouts rather than Bun closing silent sockets at 255 s.
    idleTimeout: 0,
    websocket: {
      // Screenshots arrive base64 inside one frame.
      maxPayloadLength: 32 * 1024 * 1024,
      // A call with an upload (up to 10 MiB of files, as base64) waits in the send queue while the browser reads it.
      backpressureLimit: 64 * 1024 * 1024,
      // Realtime (codex voice) and Gemini Live sockets carry their session in `ws.data`; browser relay sockets have none.
      open: (ws) => (isRealtime(ws) ? relayOpen(ws as never) : isGeminiLive(ws) ? geminiLiveOpen(ws as never) : hub.open(ws)),
      message: (ws, data) => {
        if (isRealtime(ws)) relayMessage(ws as never, data);
        else if (isGeminiLive(ws)) geminiLiveMessage(ws as never, data);
        else void hub.message(ws, typeof data === "string" ? data : data.toString("utf8"));
      },
      close: (ws, code) => (isRealtime(ws) ? relayClose(ws as never, code) : isGeminiLive(ws) ? geminiLiveClose(ws as never, code) : hub.detach(ws)),
    },
    async fetch(req, srv) {
      const path = new URL(req.url).pathname;
      // Health, readiness and metrics are the kubelet's and the monitoring's: never client work, never refused while draining.
      const probe = path === "/healthz" || path === "/readyz" || path === "/metrics";
      if (probe) probesInFlight += 1;
      else lastArrivalAt = Date.now();
      try {
        if (refusing && !probe) {
          // After the settle phase of a drain: the Service no longer lists this pod, so a client that still arrives retries elsewhere.
          drainStats.refusedTotal += 1;
          const refused = providerError(await styleForPath({ store }, path), 503, "this gateway replica is restarting, retry the request", "draining");
          refused.headers.set("retry-after", "1");
          refused.headers.set("connection", "close");
          return refused;
        }
        if (!draining && warmed && req.method === "GET" && path === "/browser/connect") {
          // Authentication is the first `hello` message; the token is never in the URL.
          if (srv.upgrade(req)) return undefined as unknown as Response;
          return markGatewayResponse(new Response("AIS gateway: websocket upgrade required\n", { status: 426, headers: { [GATEWAY_ERROR_HEADER]: "upgrade_required" } }));
        }
        if (!draining && warmed && isWebSocketUpgrade(req)) {
          // A voice socket of a codex or gemini app: the member's login is used upstream, the app token never goes on.
          const rt = await prepareRealtime(req, appDeps, (line) => console.info(line), {
            ...(hooks.realtimeConnect ? { connect: hooks.realtimeConnect } : {}),
            ...(hooks.geminiLive ? { geminiLive: hooks.geminiLive } : {}),
          });
          if (rt.kind === "refused") return markGatewayResponse(rt.res);
          if (rt.kind === "upgrade" && draining) {
            // The drain began while the upstream handshake ran: close it and send the client to another replica.
            if (rt.session.kind === "realtime") {
              abortPendingRealtime(rt.session, 1001);
            }
            const style = rt.session.kind === "gemini-live" ? rt.session.app.style : "openai";
            const retry = providerError(style, 503, "this gateway replica is restarting, retry the request", "draining");
            retry.headers.set("retry-after", "1");
            retry.headers.set("connection", "close");
            return markGatewayResponse(retry);
          }
          if (rt.kind === "upgrade") {
            // Strip the client's offered subprotocols before upgrade so Bun never auto-echoes a credential subprotocol in the 101 response.
            req.headers.delete("sec-websocket-protocol");
            const protocolHeaders = rt.protocol ? { "sec-websocket-protocol": rt.protocol } : undefined;
            if (srv.upgrade(req, { data: rt.session, ...(protocolHeaders ? { headers: protocolHeaders } : {}) } as never)) {
              logRealtimeUpgrade((line) => console.info(line), rt.session, true);
              return undefined as unknown as Response;
            }
            logRealtimeUpgrade((line) => console.info(line), rt.session, false);
            if (rt.session.kind === "realtime") {
              abortPendingRealtime(rt.session);
            }
            return markGatewayResponse(new Response("AIS gateway: websocket upgrade failed\n", { status: 426, headers: { [GATEWAY_ERROR_HEADER]: "upgrade_required" } }));
          }
        }
        const res = markGatewayResponse(await route(req, srv));
        if (draining) {
          // Keep-alive clients reconnect (to another replica) instead of reusing this connection.
          try {
            res.headers.set("connection", "close");
          } catch {
            return new Response(res.body, { status: res.status, statusText: res.statusText, headers: new Headers([...res.headers, ["connection", "close"]]) });
          }
        }
        return res;
      } finally {
        if (probe) probesInFlight -= 1;
      }
    },
  });
  async function route(req: Request, srv: { timeout(r: Request, s: number): void; requestIP(r: Request): { address: string } | null }): Promise<Response> {
    const path = new URL(req.url).pathname;
    // Operational endpoints answer only inside the cluster (vmagent and probes use the pod address): on a public host they do not exist.
    if (isOperationalPath(path) && viaPublicHost(req.headers, req.url, publicHosts)) return markGatewayResponse(new Response("AIS gateway: not found on a public host\n", { status: 404, headers: { [GATEWAY_ERROR_HEADER]: "operational_path" } }));
    if (path === "/healthz") {
      // Liveness also covers the listener clients use: a CONNECT proxy that stays down is only cured by a restart.
      if (!draining && connectDownMs() >= connectHealthzLimitMs) return new Response(`connect proxy not listening for ${Math.floor(connectDownMs() / 1000)} s\n`, { status: 503 });
      return new Response("ok\n");
    }
    if (path === "/readyz") {
      if (draining) return new Response("draining\n", { status: 503 });
      if (!warmed) return new Response("warming\n", { status: 503 });
      if (!usageGate.isReady()) return new Response("warming usage cache\n", { status: 503 });
      if (connectConfigured && connectProxy === undefined) return new Response("connect proxy not listening\n", { status: 503 });
      // A warm replica serves from its loaded logins; ledger rows queue and the store sync retries until the database is back.
      // Taking it out of the rotation would leave no gateway at all while the database primary is down.
      return new Response(dbOk() ? "ready\n" : "ready, database unreachable\n");
    }
    if (path === "/metrics") return new Response(metrics.render(), { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" } });
    if (!warmed) return providerError(await styleForPath({ store }, path), 503, "the gateway is starting and is not ready yet", "starting");
    srv.timeout(req, 0); // A long generation is not idle.
    return proxy.fetch(req, { ip: srv.requestIP(req)?.address });
  }
  const handleAdmin = withStoreWaitTimeout<import("bun").Server<undefined>>((req) =>
    relay && req.method === "POST" && new URL(req.url).pathname === RELAY_PATH ? relay.handleRelay(req) : admin.fetch(req));
  const adminServer = Bun.serve({
    hostname: hooks.host ?? "0.0.0.0",
    port: opts.adminPort,
    fetch(req, server) {
      const path = new URL(req.url).pathname;
      if (path === POOL_THRESHOLDS_PATH || path.startsWith("/limits/pools/")) server.timeout(req, 30);
      return handleAdmin(req, server);
    },
  });

  const checkLedger = watchLedger(ledger, alerter);
  const alertTimer = setInterval(checkLedger, hooks.alertCheckMs ?? 5_000);
  alertTimer.unref?.();
  const revokedGrants = new Map<string, string>();
  // Seeded from the previous heartbeat so a restart does not rotate every codex and kimi login again at once.
  // With the credential store the heartbeat arrives with the first pull, so the seed runs then.
  async function seedFromHeartbeat(): Promise<void> {
    if (hooks.noHeartbeat) return;
    const prior = await readHeartbeat();
    for (const [k, v] of Object.entries(prior?.held ?? {})) {
      const seeded = v.lastSuccessAt && v.lastSuccessAt > now().toISOString() ? now().toISOString() : v.lastSuccessAt;
      if (seeded && !(lastSuccessAt.get(k) && lastSuccessAt.get(k)! >= seeded)) lastSuccessAt.set(k, seeded);
    }
  }
  if (!mirror) await seedFromHeartbeat();
  /** Dead refresh-token fingerprints the shared journal shows (newer than the account's last success), per "tool/name". Replaced on each seed. */
  let journalDead = new Map<string, string>();
  /** Fingerprints the journal shows with an unknown outcome and no later refresh, per "tool/name". Replaced on each seed. */
  let journalAtRisk = new Map<string, string>();
  /**
   * Seeds the last-success gauges, the last-success times and the journal's dead logins from the shared journal, so a restarted
   * replica reports the cluster-wide truth. Runs at start and on every gauge tick; a failure only skips the seed.
   */
  async function seedFromJournal(): Promise<void> {
    try {
      const dead = new Map<string, string>();
      const risk = new Map<string, string>();
      for (const row of (await refreshBackend.summary?.()) ?? []) {
        const key = `${row.provider}/${row.identity}`;
        if (row.refreshed) {
          metrics.refreshSucceededAt(row.provider, row.identity, Math.floor(Date.parse(row.refreshed.ts) / 1000));
          // The observed lifetime of the stored grant and the daily rules of codex and kimi use the cluster's last refresh.
          const iso = new Date(Math.min(Date.parse(row.refreshed.ts), now().getTime())).toISOString();
          const have = lastSuccessAt.get(key);
          if (!have || have <= iso) {
            const advanced = !have || have < iso;
            lastSuccessAt.set(key, iso);
            if (row.refreshed.newFp) lastSuccessFp.set(key, row.refreshed.newFp);
            else if (advanced) lastSuccessFp.delete(key);
          }
        }
        if (row.error?.outcome === "dead" && (!row.refreshed || row.error.id > row.refreshed.id)) dead.set(key, row.error.oldFp);
        if (row.atRisk && (!row.refreshed || row.atRisk.id > row.refreshed.id)) risk.set(key, row.atRisk.oldFp);
      }
      journalDead = dead;
      journalAtRisk = risk;
    } catch {
      // the journal is unreadable now: the gauges fill from this replica's own refreshes until the next tick
    }
  }
  const readGrantForGauges = hooks.readGrant ?? (async (tool: RefreshableTool, account: Identity) => (await readEffectiveGrant(tool, account).catch(() => undefined))?.grant);
  /** Re-evaluates the gauges of one login from its stored grant (a new sign-in clears the revoked state on every replica). */
  async function observeLogin(tool: string, account: Identity): Promise<void> {
    const grant = await readGrantForGauges(tool as RefreshableTool, account).catch(() => undefined);
    if (!grant) return;
    const key = `${tool}/${account.name}`;
    const fingerprint = grant.refresh_token !== undefined ? grantFingerprint(grant) : undefined;
    noteGrant(tool, account.name, fingerprint);
    const risk = atRiskLogins.get(key);
    if (risk && fingerprint !== undefined && risk.fingerprint !== fingerprint) {
      // A new login landed (here or on another replica): the at-risk entry and its alert clear on every replica, also on one that never refreshes.
      atRiskLogins.delete(key);
      alerter.recover("login-at-risk", `${key}:${risk.fingerprint}`);
    }
    const dead = deadLogins.get(key);
    if (dead && fingerprint !== undefined && dead.fingerprint !== fingerprint) {
      // A new login landed (here or on another replica): the alert and the marker clear.
      deadLogins.delete(key);
      alerter.recover("login-revoked", `${key}:${dead.fingerprint}`);
      if (memberStoreEnabled()) void clearLoginRevoked(tool, account.name).catch(() => undefined);
    }
    const nowDead = deadLogins.get(key)?.fingerprint ?? journalDead.get(key);
    const nowAtRisk = atRiskLogins.get(key)?.fingerprint ?? journalAtRisk.get(key);
    metrics.loginAtRisk(tool, account.name, nowAtRisk !== undefined && fingerprint !== undefined && nowAtRisk === fingerprint);
    const expectedFp = lastSuccessFp.get(key);
    const effectiveLastSuccess = expectedFp !== undefined && fingerprint !== undefined && expectedFp !== fingerprint ? undefined : lastSuccessAt.get(key);
    const lifetime = grantLifetimeSeconds(tool, grant, effectiveLastSuccess);
    metrics.loginState(tool, account.name, {
      ...(grant.expires_at !== undefined ? { expiresAtSeconds: grant.expires_at } : {}),
      ...(lifetime !== undefined ? { lifetimeSeconds: lifetime } : {}),
      revoked: nowDead !== undefined && fingerprint !== undefined && nowDead === fingerprint,
    });
  }
  /** Pool members below the weekly-use threshold, per provider with a pool: the figure behind the low-headroom alert. */
  async function poolHeadroomTick(): Promise<void> {
    for (const provider of POOL_HEADROOM_PROVIDERS) {
      const members = await appDeps.poolMembers(provider).catch(() => undefined);
      if (members === undefined || members.length === 0) {
        // No member, or the read failed: the gauge reads 0, never the figure of an earlier tick.
        metrics.poolHeadroom(provider, POOL_HEADROOM_PERCENT, 0, 0);
        continue;
      }
      let reading = 0;
      let room = 0;
      for (const m of members) {
        const w = weeklyUtilisation(await appDeps.usageFor(provider, m).catch(() => undefined));
        if (w === undefined) continue;
        reading++;
        if (w < POOL_HEADROOM_PERCENT) room++;
      }
      metrics.poolHeadroom(provider, POOL_HEADROOM_PERCENT, room, reading);
    }
  }
  /** Every replica, every tick: seed from the journal, then re-read every managed login's gauges. */
  let gaugeRunning = false;
  async function gaugeTick(): Promise<void> {
    if (gaugeRunning || draining || !warmed) return;
    gaugeRunning = true;
    try {
      // The app hierarchy series: a full replace, so a revoked or removed app drops its series.
      await store.listApps().then((apps) => metrics.setApps(apps.map((a) => ({ name: a.name, consumer: appConsumer(a), provider: a.provider, state: a.state, target: a.target }))), () => undefined);
      await seedFromJournal();
      if (usageGate.isReady()) await poolHeadroomTick().catch(() => undefined); // never before the warm-up: a read would start a fetch of its own
      for (const tool of GATEWAY_REFRESH_TOOLS) {
        for (const account of await renewalAccounts(tool).catch(() => [] as Identity[])) {
          if (draining) return;
          await observeLogin(tool, account).catch(() => undefined);
        }
      }
    } finally {
      gaugeRunning = false;
    }
  }
  const gaugeTimer = setInterval(() => void gaugeTick(), hooks.gaugeMs ?? 60_000);
  gaugeTimer.unref?.();
  let keepAliveRunning = false;
  let keepAliveRun: Promise<void> | undefined;
  const keepAliveDeps = (tools: readonly string[]) => ({
    refresh: refreshLogin,
    accounts: hooks.keepAliveAccounts ?? ((tool: string) => listGatewayManagedAccounts(undefined, tool)),
    tools,
    lastSuccess: lastSuccessAt,
    lastSuccessFp,
    now,
    mintedAt: grantMintedAt,
    shouldStop: () => draining,
    sleep: (ms: number) => (hooks.keepAliveSleep ?? abortableSleep)(ms, drainCtrl.signal),
    metrics,
    revoked: revokedGrants,
  });
  /** A kimi token lives 15 minutes: when the guard was busy at the tick, the next try comes soon, not a full tick later. */
  let kimiRetryTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleKimiRetry = (): void => {
    if (kimiRetryTimer || draining) return;
    kimiRetryTimer = setTimeout(() => {
      kimiRetryTimer = undefined;
      if (keepAliveRunning || draining || !warmed || (leader && !leader.isLeader())) return;
      keepAliveRunning = true;
      keepAliveRun = keepAliveOnce(keepAliveDeps(["kimi"]))
        .then((r) => {
          if (r.retryTools.includes("kimi")) scheduleKimiRetry();
        })
        .catch(() => undefined)
        .finally(() => {
          keepAliveRunning = false;
        });
    }, hooks.kimiRetryMs ?? KIMI_RETRY_MS);
    kimiRetryTimer.unref?.();
  };
  const keepAliveTimer = setInterval(() => {
    if (keepAliveRunning || draining || !warmed) return;
    // Several replicas: only the leader runs the idle pass and writes the heartbeat (on-demand refreshes run everywhere).
    if (leader && !leader.isLeader()) return;
    keepAliveRunning = true;
    keepAliveRun = keepAliveOnce({
      ...keepAliveDeps(GATEWAY_REFRESH_TOOLS),
      onPass: hooks.noHeartbeat
        ? undefined
        : async (held, at) => {
            await trackedHeartbeatWrite({ metrics, alerter }, { version: 1, passAt: at.toISOString(), held, memberStore: true });
          },
    })
      .then((r) => {
        if (r.retryTools.includes("kimi")) scheduleKimiRetry();
      })
      .finally(() => {
        keepAliveRunning = false;
      });
  }, hooks.keepAliveMs ?? KEEP_ALIVE_TICK_MS);
  keepAliveTimer.unref?.();
  // Google One AI (Antigravity) logins: renewed on the leader only, apart from the claude/codex pass (its own lock rules, gemini-renewal.ts).
  let geminiKeepAliveRunning = false;
  let geminiKeepAliveRun: Promise<void> | undefined;
  const geminiKeepAliveTimer = setInterval(() => {
    if (geminiKeepAliveRunning || draining || !warmed || (leader && !leader.isLeader())) return;
    geminiKeepAliveRunning = true;
    geminiKeepAliveRun = (hooks.geminiKeepAlive ?? geminiKeepAliveOnce)({ metrics, shouldStop: () => draining || (leader !== undefined && !leader.isLeader()), log: (line) => console.warn(line) })
      .then(() => undefined, () => undefined)
      .finally(() => {
        geminiKeepAliveRunning = false;
      });
  }, hooks.geminiKeepAliveMs ?? GEMINI_KEEP_ALIVE_TICK_MS);
  geminiKeepAliveTimer.unref?.();
  // Google One AI User-Agent of the gateway's own reads (gemini-ua.ts): the model list and the quota summary. One line says which strings go out.
  console.warn(JSON.stringify({ event: "gemini-ua-policy", list: geminiUserAgent("list"), summary: geminiUserAgent("summary") }));
  warnGeminiUserAgentOverride();
  // Side-panel chat: broker, frames, catalogue. Built after the server, because a test's MCP URL needs the bound port.
  let chat: { broker: ChatBroker; frames: ChatFrames; store: ChatStore } | undefined;
  if (chatOn) {
    try {
      const testing = chatTesting;
      const transport =
        hooks.chatTransport ??
        (() => {
          const cfg = chatEnv as ChatEnvConfig;
          const api =
            hooks.chatKubeApi ??
            (() => {
              const kube = inClusterKube(process.env, (p) => readFileSync(p, "utf8"));
              return new HttpKubeApi({ baseUrl: kube.baseUrl, token: kube.token, ca: kube.ca, env: cfg.kube });
            })();
          return new KubePodTransport({ api, env: cfg.kube });
        })();
      const chatStore: ChatStore = testing ? (hooks.chatStore ?? new MemoryChatStore()) : new PgChatStore(opts.databaseUrl, { sql: sharedSql });
      const bus: ChatBus = testing ? (hooks.chatBus ?? new MemoryChatBus()) : new PgChatBus(sharedSql, sharedListener);
      const mcpUrl = chatEnv?.mcpUrl ?? `http://127.0.0.1:${server.port}/browser/mcp`;
      const replicaId = `${process.env.HOSTNAME ?? "gateway"}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
      const identityOf = async (binding: string): Promise<string | undefined> => {
        const b = await store.getBrowserBinding(binding);
        if (!b || b.state !== "active") return undefined;
        return b.target.kind === "identity" ? b.target.identity : b.target.pool;
      };
      const bindingSince = async (binding: string): Promise<number | undefined> => {
        const b = await store.getBrowserBinding(binding);
        if (!b || b.state !== "active") return undefined;
        const t = Date.parse(b.createdAt);
        return Number.isNaN(t) ? 0 : t;
      };
      const favs = new FavouritesService({ store: testing ? (hooks.favouriteStore ?? new MemoryFavouriteStore()) : new PgFavouriteStore(opts.databaseUrl, { sql: sharedSql }), bus, hub, metrics, pools: () => (catalogRef ? catalogRef.pools() : Promise.reject(new Error("the catalogue is not ready"))) });
      let frames: ChatFrames | undefined;
      let catalogRef: ChatCatalog | undefined;
      const broker = new ChatBroker({
        store: chatStore,
        transport,
        mcpUrl,
        tokenKey: chatTokenKey(opts.adminToken),
        replicaId,
        metrics,
        now: Date.now,
        log: (line) => console.info(line),
        idleMs: chatIdleMsFromEnv(process.env),
        ...(chatEnv ? { startTimeoutMs: chatEnv.startTimeoutMs } : {}),
        bus,
        publish: (chatId) => void frames?.poke(chatId),
        rejectChat: (chatId, code, message) => frames?.rejectChat(chatId, code, message),
        watchedChats: () => frames?.watchedChats() ?? [],
        identityOf,
        bindingSince,
        checkSelection: (provider, identity) => catalogRef?.check(provider, identity) ?? Promise.resolve("ok"),
        endBrowserSession: async (binding, sessionId) => {
          const identity = (await identityOf(binding)) ?? "chat";
          await browser.call(binding, { id: crypto.randomUUID(), session: { id: sessionId, identity, label: "", chat: true }, tool: SESSION_END_TOOL, args: {} }, 5_000).catch(() => undefined);
        },
      });
      const catalog = new ChatCatalog({
        transport,
        appFor: async (_provider, _identity, appName) => (appName ? store.getApp(appName) : undefined),
        models: (a) => listAppModels(a, appDeps, AbortSignal.timeout(8_000)),
        isPool: async (name) => (await browserPoolMembers(name)) !== undefined,
      });
      catalogRef = catalog;
      frames = new ChatFrames({ broker, store: chatStore, bus, catalog, hub, bindingSince, maxPerWindow: MAX_CHATS_PER_WINDOW, maxLive: chatEnv?.maxLive ?? CHAT_MAX_DEFAULT, metrics, favourites: favs });
      const live = frames;
      chatBroker = broker;
      chat = { broker, frames: live, store: chatStore };
      // The bus needs the database. A database that is down at boot must not turn chat off, so a failed start tries again with a growing wait.
      // Chat frames get `chat.reject` unavailable until the start worked: only then the hub gets its chat handlers.
      let brokerStarted = false;
      let framesStarted = false;
      let tries = 0;
      /** A start that ends after stop() must leave nothing running: it undoes its own listeners. */
      let favsStarted = false;
      const abandon = async (): Promise<void> => {
        await favs.stop().catch(() => undefined);
        await live.stop().catch(() => undefined);
        await broker.dispose().catch(() => undefined);
      };
      const startChat = async (): Promise<void> => {
        if (draining) return;
        try {
          if (!brokerStarted) {
            await broker.start();
            brokerStarted = true;
            if (draining) return abandon();
          }
          if (!framesStarted) {
            await live.start();
            framesStarted = true;
            if (draining) return abandon();
          }
          if (!favsStarted) {
            await favs.start();
            favsStarted = true;
            favourites = favs;
            if (draining) return abandon();
          }
          hubOpts.onChat = (b, m, r) => live.handle(b, m, r);
          hubOpts.onAttach = (b) => live.onAttach(b);
          // Panels that attached before the start worked got no list: send it now, as onAttach does.
          for (const b of hub.connected()) void live.onAttach(b).catch(() => undefined);
        } catch (err) {
          if (draining) return abandon();
          metrics.chatError("other");
          const wait = Math.min((hooks.warmBackoff?.initialMs ?? 5_000) * 2 ** tries, hooks.warmBackoff?.maxMs ?? 60_000);
          tries += 1;
          console.warn(`gateway: side-panel chat could not listen yet (${describe(err)}); retrying in ${wait} ms`);
          setTimeout(() => void startChat(), wait).unref?.();
        }
      };
      const first = startChat();
      if (testing) await first;
      metrics.chatGauges = { active: () => broker.active() };
    } catch (err) {
      console.warn(`gateway: side-panel chat is off (${describe(err)})`);
    }
  }
  // Refresh-journal retention: old resolved rows go, the newest per account and any rotated-out evidence stay.
  const pruneJournal = (): void => void Promise.resolve(refreshBackend.prune?.(JOURNAL_RETENTION_MS)).catch(() => undefined);
  const retryChatCleanup = async (): Promise<void> => {
    const bindings = (await store.listBrowserBindings()).filter((b) => b.state === "active").map((b) => ({ name: b.name, since: Date.parse(b.createdAt) })).filter((b) => !Number.isNaN(b.since));
    await chat?.broker.retryStaleChats(bindings);
  };
  // Daily tool rollup: the leader reruns today and yesterday every 5 minutes, and the last 3 days once an hour (late rows).
  // While it is catching up (first backfill, downtime) it runs again after 30 s, 2 chunks of 7 days a call.
  // Every call is idempotent and takes a database lock, so a second replica or a leader change never doubles a row.
  const historicalArchive: HistoricalIngestArchive | undefined = (() => {
    if (hooks.openStore) return undefined;
    const cfg = readerConfigFromEnv({ ...process.env, AIS_GATEWAY_DATABASE_URL: opts.databaseUrl });
    if (!cfg) return undefined;
    return { objects: new S3ObjectStore(cfg.store), ageIdentity: cfg.ageIdentity };
  })();

  let toolsRollupRunning = false;
  let usageRestoreRun: Promise<void> | undefined;
  let toolsRollupTicks = 0;
  let toolsRollupCatchUp: ReturnType<typeof setTimeout> | undefined;
  const toolsRollupTick = async (): Promise<void> => {
    if (toolsRollupRunning || usageRestoreRun || draining || !warmed || (leader && !leader.isLeader())) return;
    toolsRollupRunning = true;
    let behind = false;
    const wide = toolsRollupTicks % 12 === 0;
    toolsRollupTicks += 1;
    // Ingest pre-gateway historical transcripts and non-transcript host history into gateway_usage in bounded batches
    // before the project rollup runs, so newly ingested days are immediately rolled up into gateway_usage_projects_daily.
    try {
      behind = await runToolsRollupPasses({
        ...(!hooks.openStore && ledger.depth <= 100
          ? { runHistorical: () => ingestHistoricalUsageBatch(sharedSql, {
            archive: historicalArchive,
            recoverProjects: process.env.AIS_GATEWAY_DISABLE_PROJECT_RECOVERY !== "1",
            maxLineBytes: historicalIngestLineLimit(process.env),
            ...(homeStore ? { loadBedrockIdentities: () => readHistoricalBedrockIdentities(homeStore) } : {}),
          }) }
          : {}),
        backfillCosts: () => store.backfillCosts(wide ? { wide: true } : {}),
        rollupToolsDaily: () => store.rollupToolsDaily(toolsZone, wide ? { trailDays: TOOLS_ROLLUP_WIDE_TRAIL_DAYS } : {}),
        ...(process.env.AIS_GATEWAY_DISABLE_PROJECTS_ROLLUP === "1"
          ? {}
          : { rollupProjectsDaily: () => store.rollupProjectsDaily(toolsZone, wide ? { trailDays: PROJECTS_ROLLUP_WIDE_TRAIL_DAYS } : {}) }),
      });
    } finally {
      toolsRollupRunning = false;
    }
    if (behind && !draining) {
      toolsRollupCatchUp = setTimeout(() => void toolsRollupTick(), hooks.toolsRollupCatchUpMs ?? 10_000);
      toolsRollupCatchUp.unref?.();
    }
  };
  triggerToolsRollupOnLeader = () => {
    if (!draining && warmed) setTimeout(() => void toolsRollupTick(), 0).unref?.();
  };
  const toolsRollupTimer = setInterval(() => void toolsRollupTick(), hooks.toolsRollupMs ?? 300_000);
  toolsRollupTimer.unref?.();
  setTimeout(() => void toolsRollupTick(), hooks.toolsRollupFirstMs ?? 20_000).unref?.();

  // The one-off restore reads the archive index in the gateway database, as the project rollup does.
  let usageRestoreTimer: ReturnType<typeof setInterval> | undefined;
  // Two passes can be set, but only one runs at a time: the second pass takes over when the first is not set.
  const secondMode = usageRestoreMode(process.env.AIS_GATEWAY_USAGE_RESTORE_20261207);
  const restoreMode = secondMode ?? usageRestoreMode(process.env.AIS_GATEWAY_USAGE_RESTORE_20261206);
  const restorePass = secondMode ? SECOND_PASS : FIRST_PASS;
  if (!hooks.openStore && restoreMode) {
    const archiveEnv = { ...process.env, AIS_GATEWAY_DATABASE_URL: opts.databaseUrl };
    const archive = readerConfigFromEnv(archiveEnv);
    if (!archive) {
      console.warn(JSON.stringify({ event: `usage_restore_${restorePass.suffix}_unavailable`, missing: missingReaderSettings(archiveEnv) }));
    } else {
      const read = new KimiUsageArchive(sharedSql, new S3ObjectStore(archive.store), archive.ageIdentity);
      const restore = new UsageRestore(sharedSql, read, restoreMode === "dry-run", console.warn, undefined, restorePass);
      const canRestore = (): boolean => warmed && !draining && (!leader || leader.isLeader());
      usageRestoreTimer = setInterval(() => {
        if (usageRestoreRun || toolsRollupRunning || !canRestore() || ledger.depth > 100) return;
        usageRestoreRun = runUsageRestoreTick(() => restore.tick(now(), canRestore), console.warn, restorePass.suffix).then((pending) => {
          if (!pending) clearInterval(usageRestoreTimer);
        }).finally(() => { usageRestoreRun = undefined; });
      }, 2_000);
      usageRestoreTimer.unref?.();
    }
  }

  const pruneTimer = setInterval(() => {
    if (!warmed || draining) return;
    pruneJournal();
    if (chat) void chat.store.pruneClosed(Date.now() - CHAT_RETENTION_MS).catch(() => metrics.chatError("store"));
    // A chat that never got a pod (or lost it) and has no live lease must not stay listed for ever. It is too old to start again anyway.
    // The rows are gone, so end any pod that still runs for them. Best effort: the pod also ends with its own idle sweep.
    // The same tick retries the clean-up of reused names, in case the clean-ups at revoke and approve both failed.
    if (chat) void retryChatCleanup().catch(() => metrics.chatError("close_binding"));
    if (chat) {
      const { broker, store: chatRows } = chat;
      void chatRows.pruneIdle(Date.now() - CHAT_MAX_AGE_MS).then((ids) => broker.stopPods(ids)).catch(() => metrics.chatError("store"));
    }
  }, 6 * 3_600_000);
  pruneTimer.unref?.();

  void warmUp();

  let stopping: Promise<void> | undefined;
  /**
   * Readiness drops at once, new connections are refused, in-flight requests
   * (including long streams) finish, the ledger is flushed. No timer: the
   * platform's grace period is the only ceiling.
   */
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      draining = true;
      const shutdownStart = Date.now();
      console.info(JSON.stringify({ event: "refresh_shutdown", phase: "sigterm", replica: process.env.HOSTNAME ?? "gateway", podStartedAt: PROCESS_STARTED_AT, inFlightRefreshes: inflightRefreshes.size, newRefreshesStart: false }));
      drainStats.begin();
      drainCtrl.abort();
      const ultraDrain = ultraUsage?.stop();
      // The chat drain starts at once: new prompts are refused and asks end as cancelled. Turns in flight finish. It is awaited below, after the servers stop.
      const chatDrain = chat?.broker.drain().catch(() => undefined);
      usageGate.drain();
      hub.closeAll(1012);
      closeAllRealtime(1012);
      wake?.();
      clearInterval(alertTimer);
      clearInterval(keepAliveTimer);
      clearInterval(geminiKeepAliveTimer);
      clearInterval(gaugeTimer);
      clearInterval(pruneTimer);
      clearInterval(toolsRollupTimer);
      clearInterval(usageRestoreTimer);
      if (toolsRollupCatchUp) clearTimeout(toolsRollupCatchUp);
      clearInterval(pingTimer);
      clearTimeout(connectTimer);
      await connectAttempt?.catch(() => undefined);
      store.stop();
      // Phase 1: serve on while the Service and the routers drop this pod (see drain.ts). Readiness already fails.
      await settle({ startedAt: drainStats.startedAtMs, lastArrivalAt: () => Math.max(lastArrivalAt, connectProxy?.tunnels?.().lastArrivalAt ?? 0), timing: drainCfg });
      // Phase 2: new requests and tunnels get a retryable 503. Probes and metrics still answer.
      drainStats.phase = "refuse";
      refusing = true;
      connectProxy?.refuseNew?.();
      // Phase 3: leave when no request, stream or tunnel is in flight. There is no timer; the ceiling is opt-in and counts what it cuts.
      drainStats.phase = "wait";
      const waited = await waitIdle({ startedAt: drainStats.startedAtMs, load: () => ({ requests: Math.max(0, server.pendingRequests - probesInFlight), tunnels: connectProxy?.tunnels?.().busy ?? 0 }), timing: drainCfg });
      if (waited.outcome === "ceiling") {
        const cut = waited.cut.requests + waited.cut.tunnels;
        drainStats.cutTotal += cut;
        console.error(`gateway: drain ceiling reached after ${drainCfg.ceilingMs} ms; the shutdown cuts ${waited.cut.requests} request(s) and ${waited.cut.tunnels} tunnel(s)`);
        // Stay up long enough for one scrape to read the count, then close what is left.
        await new Promise<void>((r) => setTimeout(r, drainCfg.cutHoldMs));
        await Promise.all([server.stop(true), adminServer.stop(true), connectProxy?.stop(true)]);
      } else {
        // Nothing is in flight: the listeners close at once. Bun's stop(false) would also wait for active requests.
        await Promise.all([server.stop(false), adminServer.stop(false), connectProxy?.stop(false)]);
      }
      // Refreshes and the keep-alive in flight finish (or fail) before the backend that guards them goes away.
      // The pass is given a short ceiling, so the ledger below is always flushed inside the grace period.
      const waitRefreshes = async (): Promise<void> => {
        // One deadline counted from SIGTERM (not from the end of the HTTP drain), with a short floor: the refreshes had the whole HTTP drain to finish.
        const limit = Math.max(hooks.refreshDrainFloorMs ?? 10_000, shutdownStart + (hooks.refreshDrainMs ?? 120_000) - Date.now());
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([Promise.allSettled([...inflightRefreshes]), new Promise<void>((r) => (timer = setTimeout(r, limit)))]);
        clearTimeout(timer);
      };
      await waitRefreshes();
      await Promise.race([Promise.allSettled([keepAliveRun, geminiKeepAliveRun]), new Promise<void>((r) => setTimeout(r, hooks.stopCeilingMs ?? 10_000).unref?.())]);
      // A keep-alive account that was already past its stop check may have started a refresh meanwhile: wait for it too.
      await waitRefreshes();
      console.info(JSON.stringify({ event: "refresh_shutdown", phase: "drained", replica: process.env.HOSTNAME ?? "gateway", podStartedAt: PROCESS_STARTED_AT, waitedMs: Date.now() - shutdownStart, abandoned: inflightRefreshes.size }));
      // The ledger flush, the relay and the leader lock do not wait for chat turns: a long turn must not hold them until the kill ceiling.
      await ledger.close();
      await otel?.close().catch(() => undefined);
      // Reset log rows that are still being written (the writes are fired, not awaited) end before the database closes.
      await bounded(resetLogger.drain(), 5_000, "reset log writes").catch(() => undefined);
      await relay?.stop().catch(() => undefined);
      await sessionsEnrich?.enricher.stop().catch(() => undefined);
      await usageRestoreRun;
      await leader?.stop().catch(() => undefined);
      await heartbeat?.stop().catch(() => undefined);
      // The chat drain needs only the shared SQL pool, the listener and the chat store, which stay open until the end.
      await chatDrain;
      await chat?.frames.stop().catch(() => undefined);
      await chat?.broker.dispose().catch(() => undefined);
      await mirror?.stop().catch(() => undefined);
      if (mirror) setLocalWriteHook(undefined);
      // Last pushes (a heartbeat written during the pass) need the store open until here.
      await homeStore?.close().catch(() => undefined);
      await ultraDrain;
      if (readingsSql) await bounded(usage.idle(), 2_000, "usage reads").catch(() => undefined);
      await inner.close?.();
      await refreshBackend.close?.();
      // The shared pool and listener close once, after every component that used them.
      await releaseGatewayListener(dbRoutes.sessionUrl);
      await releaseGatewayDbRoutes({ txUrl: opts.databaseUrl, sessionUrl: opts.sessionDatabaseUrl, workload: dbWorkload });
      drainStats.end();
    })();
    return stopping;
  };

  if (opts.connect) {
    const connect = opts.connect;
    const startProxy = hooks.startConnectProxy ?? startUsageProxy;
    const initialMs = hooks.connectRetry?.initialMs ?? 1_000;
    const maxMs = hooks.connectRetry?.maxMs ?? 30_000;
    const attemptTimeoutMs = hooks.connectRetry?.attemptTimeoutMs ?? CONNECT_ATTEMPT_TIMEOUT_MS;
    let delayMs = initialMs;
    /** One start attempt. A failure is logged with its reason and counted; the caller schedules the next one. Never throws. */
    const tryStart = async (): Promise<boolean> => {
      let mine: RunningUsageProxy | undefined;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const starting = startProxy({
          port: connect.port,
          ...(hooks.host ? { host: hooks.host } : {}),
          tlsDir: connect.tlsDir,
          ...(connect.publishCaTo ? { publishCaTo: connect.publishCaTo } : {}),
          onRefusal: (label) => metrics.connectRefusal(label),
          appForToken,
          // The kubelet's readiness and liveness probes tunnel to the proxy port on loopback: they are not client traffic.
          isProbeTarget: (host: string, port: number) => port === (server.port as number) && (host === "127.0.0.1" || host === "localhost" || host === "::1"),
          // The gateway's own route for the app, with the client's method, headers (same token) and body.
          serve: async (app, path, req) => {
            const hasBody = req.body !== null && req.method !== "GET" && req.method !== "HEAD";
            return proxy.fetch(new Request(`http://gateway.internal/${encodeURIComponent(app)}${path}${new URL(req.url).search}`, { method: req.method, headers: req.headers, ...(hasBody ? { body: req.body, duplex: "half" } : {}) } as RequestInit), { ip: "127.0.0.1" });
          },
          ...(hooks.fetch ? { fetch: hooks.fetch } : {}),
          // The listener died after it started: drop it, report not ready and start again.
          onDown: () => {
            if (!mine || connectProxy !== mine || draining) return;
            const dead = mine;
            connectProxy = undefined;
            connectDownSince = now().getTime();
            delayMs = initialMs;
            console.error("gateway: connect proxy stopped listening; restarting it");
            void dead.stop(true).catch(() => undefined);
            scheduleRetry();
          },
        });
        // One attempt never waits for ever (a hung certificate read): a start that finishes late is closed.
        starting.then((late) => (timedOut || draining ? late.stop(true).catch(() => undefined) : undefined), () => undefined);
        const started = await Promise.race([
          starting,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              reject(Object.assign(new Error("start timed out"), { code: "ETIMEDOUT" }));
            }, attemptTimeoutMs);
            timer.unref?.();
          }),
        ]);
        if (draining) {
          // stop() ran between the check above and here: close this proxy too (a second stop is safe).
          await started.stop(true).catch(() => undefined);
          return true;
        }
        mine = started;
        connectProxy = started;
        console.info(`gateway: connect proxy on :${started.port}`);
        return true;
      } catch (err) {
        connectFailures += 1;
        // A missing certificate or a held port never takes the gateway down; the proxy retries, and /readyz stays 503 until it listens.
        console.error(`gateway: connect proxy not started (${describe(err)}); it will retry`);
        return false;
      } finally {
        clearTimeout(timer);
      }
    };
    const scheduleRetry = (): void => {
      if (draining) return;
      const wait = delayMs;
      delayMs = Math.min(maxMs, delayMs * 2);
      connectTimer = setTimeout(() => {
        connectAttempt = tryStart().then((ok) => {
          if (!ok) scheduleRetry();
        });
      }, wait);
      connectTimer.unref?.();
    };
    if (!(await tryStart())) scheduleRetry();
  }

  const onSignal = (): void => {
    void stop().then(
      () => exit(0),
      () => exit(1),
    );
  };
  if (opts.handleSignals) {
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  }

  return {
    stop: async () => {
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
      await stop();
    },
    port: server.port as number,
    adminPort: adminServer.port as number,
    get connectPort() {
      return connectProxy?.port;
    },
    ready: isReady,
  };
}

export interface ToolsRollupPassDeps {
  runHistorical?: () => Promise<HistoricalIngestResult>;
  backfillCosts: () => Promise<{ behind: boolean; updated: number; repriced: number; stillUnpriced: readonly unknown[] }>;
  rollupToolsDaily: () => Promise<{ behind: boolean }>;
  rollupProjectsDaily?: () => Promise<{ behind: boolean; skipped: boolean }>;
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
}

/**
 * Runs the bounded background passes for one rollup tick (historical ingest, cost backfill,
 * daily tools rollup, and daily projects rollup) and returns whether any pass remains behind.
 */
export async function runToolsRollupPasses(deps: ToolsRollupPassDeps): Promise<boolean> {
  const info = deps.info ?? console.info;
  const warn = deps.warn ?? console.warn;
  let behind = false;
  if (deps.runHistorical) {
    try {
      const hist = await deps.runHistorical();
      behind = behind || hist.behind || hist.skipped;
      if (hist.partialFiles) {
        warn(JSON.stringify({ event: "historical_usage_partial_files", files: hist.partialFiles, skippedRecords: hist.skippedRecords }));
      }
      if (hist.filesProcessed > 0 || hist.eventsInserted > 0 || hist.historyEventsInserted > 0) {
        info(JSON.stringify({
          event: "historical_usage_ingest",
          filesProcessed: hist.filesProcessed,
          eventsInserted: hist.eventsInserted,
          historyEventsInserted: hist.historyEventsInserted,
          minInsertedTs: hist.minInsertedTs,
          behind: hist.behind,
        }));
      }
    } catch (err) {
      warn(`gateway: historical usage ingest failed, the next tick retries (${describe(err)})`);
    }
  }
  // Stored rows without a cost get one first (cost-backfill-pg.ts): a few windows per tick, never long enough to stall the rollups below.
  try {
    const costs = await deps.backfillCosts();
    behind = behind || costs.behind;
    if (costs.updated > 0 || costs.repriced > 0 || costs.stillUnpriced.length > 0) {
      warn(JSON.stringify({ event: "cost_backfill", updated: costs.updated, repriced: costs.repriced, stillUnpriced: costs.stillUnpriced }));
    }
  } catch (err) {
    warn(`gateway: cost backfill failed, the next tick retries (${describe(err)})`);
  }
  try {
    behind = behind || (await deps.rollupToolsDaily()).behind;
  } catch (err) {
    warn(`gateway: tool rollup failed, the next tick retries (${describe(err)})`);
  }
  // The project rollup (migration 0036) shares the tick and the zone. A failure of one pass never stops the other.
  if (deps.rollupProjectsDaily) {
    try {
      const projects = await deps.rollupProjectsDaily();
      // A pass that lost the lock reports "skipped", not "done": run again soon.
      behind = behind || projects.behind || projects.skipped;
    } catch (err) {
      warn(`gateway: project rollup failed, the next tick retries (${describe(err)})`);
    }
  }
  return behind;
}
