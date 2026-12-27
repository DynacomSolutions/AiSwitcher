import { homedir } from "node:os";
import { extname, join, normalize, relative, resolve, sep } from "node:path";
import { stat } from "node:fs/promises";
import { Hono } from "hono";
import pkg from "../../package.json" with { type: "json" };
import { runBackup } from "../../scripts/backup.ts";
import { TOOL_CONFIGS, loadAll } from "../cli/identities/resolve-tool.ts";
import { resolveRealBinary } from "../shared/resolve-binary.ts";
import { aisHome } from "../shared/ais-home.ts";
import { isOnline } from "../shared/connectivity.ts";
import { discoverLocalModels, resolveLlamaRunner } from "../shared/local-models.ts";
import type { ToolConfig } from "../identities/types.ts";
import { consoleGuard, matchesConsoleBearer, type GuardDeps } from "./guard.ts";
import { ConsoleEvents } from "./console-events.ts";
import { isAisLive } from "../shared/live-mode.ts";
import { type AuthRefreshScheduler, type RefreshStatusDto } from "./auth-refresh.ts";
import { type SpendGuardScheduler } from "./spend-guard.ts";
import { claudeSchedulerView, type ClaudeSwapStatusDto } from "./claude-swap-auto.ts";
import type { PoolSwapStatusDto } from "../identities/pool/scheduler.ts";
import { poolStatus } from "../identities/claude-swap-ops.ts";
import { isRetired } from "../identities/retired.ts";
import { HttpError } from "./types.ts";
import { BreakdownSeriesError, breakdownSeriesRevision, normalizeBreakdownSeriesQuery, readBreakdownSeries, type BreakdownSeriesDeps, type SeriesDimension } from "../cli/usage/breakdown-series.ts";
import { readUsageProjects } from "../cli/usage/projects.ts";
import type { AuthEntryDto, GatewayAgentsDto, GatewaySessionsDto, LoginFlowManagerLike, RegistriesDto } from "./types.ts";
import type { GeminiLoginManagerLike } from "./gemini-login.ts";
import type { GatewayEnsureLike } from "./gateway-ensure.ts";
import * as authApi from "./auth.ts";
import { subqAuthEntries } from "./subq-auth.ts";
import { accountKey, collectAccounts } from "../identities/account-info.ts";
import { invalidateLimitsCache, runScanIsolated, scanTimeoutAboveTokscale } from "./workers.ts";
import { loadGatewayModelUsage, loadGatewayUsage, loadGatewayUsageHistory, type PoolMembership, type GatewayModelUsageView, type GatewayUsageHistoryView, type GatewayUsageView } from "../gateway/usage-view.ts";
import { loadGatewayLimits, mergeGatewayLimits, useClaudeResetViaGateway, useCodexResetViaGateway, type GatewayLimitsView } from "./gateway-limits.ts";
import { GATEWAY_USAGE_WINDOW_DAYS, mergeGatewayUsage, mergeGatewayUsageWithHistory, usageBucketZone } from "./gateway-usage.ts";
import { createHash } from "node:crypto";
import { buildUsageSeries, encodeUsageSeries, etagMatches, type UsageSeriesCube } from "./usage-series.ts";
import * as gatewayApps from "./gateway-apps.ts";
import { ensureProductApp, matchesRouteToken, parseProductAppRequest, permittedProducts, PRODUCT_APP_ROUTE, productRouteToken, productRouteTokenWarning, type ProductAppRequest, type ProductAppResult } from "./gateway-product-apps.ts";
import { createGatewayAutoResetRequest, registerGatewayAutoReset, type GatewayAutoResetDeps } from "./gateway-auto-reset.ts";
import { registerGatewayPoolReset } from "./gateway-pool-reset.ts";
import { registerGatewayModels, type GatewayModelsDeps } from "./gateway-models.ts";
import { registerVoiceRoutes, type VoiceRoutesDeps } from "./voice.ts";
import { extractCatalogueObservedModels, extractUsageObservedModels, registerPricingRoutes, type ObservedModel, type PricingRouteDeps } from "./pricing.ts";
import { createSharedPricingReader } from "./pricing-snapshot.ts";
import { registerGatewayResetLog, type GatewayResetLogDeps } from "./gateway-reset-log.ts";
import { registerUiPreferences, type UiPreferencesDeps } from "./ui-preferences.ts";
import { registerTranscriptRoutes, type TranscriptRoutesDeps } from "./transcripts/routes.ts";
import { addGatewayIdentity, addGatewayPoolMember, type GatewayIdentityAddResult } from "./gateway-identities.ts";
import {
  gatewayCreateIdentity,
  gatewayDeleteIdentity,
  gatewayModeActive,
  gatewayMutateAlias,
  gatewayMutateDirectory,
  gatewayRetireIdentity,
  gatewayUnretireIdentity,
  gatewayUpdateIdentity,
  gatewayBedrockAuthEntries,
  gatewayGrokbuildAuthEntries,
  gatewaySubqAuthEntries,
  gatewayWriteBedrockKey,
  gatewayWriteGrokbuildKey,
  gatewayWriteSubqKey,
  gatewayWriteZaiKey,
  listGatewayRegistries,
  loadGatewayPoolRefs,
  refuseConsoleRefresh,
  type GatewayRegistryDeps,
} from "./gateway-registry.ts";
import { buildRenewalRows, loadGatewayRefreshAttempts, loadGatewayRenewal, type GatewayRefreshAttemptsView, type GatewayRenewalView } from "./gateway-renewal.ts";
import type { RefreshAttemptQuery } from "../gateway/refresh-guard.ts";
import { isSwapPool } from "../identities/pool/swap-pool.ts";
import * as claudeResets from "./claude-resets.ts";
import { buildLedgerSeries, ledgerEtag, ledgerRevisionKey } from "./breakdown-ledger.ts";
import { ledgerModelUsage, buildLedgerProjects, EMPTY_LEDGER_PROJECTS, loadGatewayProjectsDaily, loadGatewayProjectsDiagnostics, loadGatewayProjectSessions, type GatewayProjectsDiagnosticsResult, type GatewayProjectsView } from "./gateway-projects.ts";
import { adminGet, loadGatewayToolsDaily, loadGatewayToolsRevision, type GatewayToolsQuery, type GatewayToolsRevision, type GatewayToolsView } from "./gateway-tools.ts";
import { isGatewayOnlyConsole, loadPoolRefs, loadPoolsByProvider, poolsUsage, type PoolsUsageResponse } from "./pools-usage.ts";
import { renderScanMetrics } from "./scan-metrics.ts";
import { databaseMetrics } from "../gateway/pg-db-metrics.ts";
import { sessionsReaderMetrics } from "./sessions-db/metrics.ts";
import { favouritesStateDir, readSnapshots, renderSnapshots } from "../t3/favourites/metrics.ts";
import { renderReadinessMetrics } from "./limits-warm.ts";
import type { ResetExpiryNotifier } from "./reset-expiry-push.ts";
import { mountBrowserAuthorize, type BrowserAuthConfig } from "./browser-authorize.ts";
import { consoleLoopbackCallbackUrl, mountOAuthCallback } from "./oauth-callback.ts";
import { loadBrowserBindings, revokeBrowserBinding, type BrowserBindingsView } from "./browser-bindings.ts";

import {
  createIdentityInRegistry,
  deleteIdentityFromRegistry,
  listRegistries,
  mutateAlias,
  mutateDirectory,
  retireIdentityInRegistry,
  unretireIdentityInRegistry,
  updateIdentityInRegistry,
} from "./registries.ts";
import { createGatewayAgentsSource } from "./gateway-agents.ts";
import { buildConcurrencySample, type ConcurrencySamplePayload } from "./concurrency-sampler.ts";
import { loadGatewayConcurrency, postGatewayConcurrencySample, type GatewayConcurrencyView } from "../gateway/usage-view.ts";
import { parseConcurrencyParams, type ConcurrencyGranularity, type ConcurrencyRange } from "../gateway/concurrency.ts";
import { loadHistoricalPodFloor, type MetricsPodFloorParams } from "./metrics-concurrency.ts";
import { GATEWAY_PROVIDERS } from "../gateway/types.ts";
import type { PeakConcurrencyDto } from "./types.ts";
import { createAgentPodsReader } from "./agent-pods.ts";
import { scanFailureStatus, sessionsSourceOf, storeTranscript, storeTree } from "./sessions-store.ts";
import { createGatewaySessionsSource, parseQueryList, SESSION_LIST_DEFAULT_DAYS, type GatewaySessionsQuery } from "./gateway-sessions.ts";
import { WidgetService, type WidgetResult } from "./widgets.ts";
import * as filesApi from "./files.ts";
import { buildPermissions } from "./permissions.ts";
import { consoleUsageZone, createConsoleHaReaders, sharedReadUnavailable } from "./console-ha-readers.ts";
import { consoleHaRoute, consoleHaStoreProbe, consoleHostRoute, consoleHostUnavailable, dispatchConsoleHost, mutationMethod, type ConsoleHa, type ConsoleHostReceiver } from "./console-ha.ts";

export interface LocalModelsDto {
  online: boolean;
  runner: string | null;
  models: Array<{ name: string; path: string; sizeBytes: number }>;
}

async function defaultLocalModels(onlineCachePath?: string): Promise<LocalModelsDto> {
  const online = await isOnline({ cachePath: onlineCachePath }).catch(() => false);
  return { online, runner: resolveLlamaRunner() ?? null, models: await discoverLocalModels() };
}

export interface ConsoleAppDeps extends GuardDeps {
  startedAt: number;
  ha?: ConsoleHa;
  /** Private address and bearer for dispatch routes on the host owner. */
  hostReceiver?: ConsoleHostReceiver;
  /** Ends event streams when the daemon begins draining. */
  consoleEventSignal?: AbortSignal;
  /** Shared widget panel service (one cache for every listener); createApp makes its own when absent. */
  widgets?: WidgetService;
  /** apps/web/dist when present; the SPA plus its assets are served from here. */
  distDir?: string;
  /** Daemon-side credential renewal; absent in bare-app tests. */
  authRefresh?: AuthRefreshScheduler;
  /** Daemon-side spend guard (breach killer + cache writer); absent in
   * bare-app tests, where /api/spend-guard answers 503. */
  spendGuard?: SpendGuardScheduler;
  /** Daemon-side claude swap auto scheduler; absent in bare-app tests. */
  claudeSwap?: { status(): Promise<ClaudeSwapStatusDto | PoolSwapStatusDto> };
  /** Daemon-managed per-identity login flows; absent in bare-app tests. */
  loginFlows?: LoginFlowManagerLike;
  /** Console-run Google One AI (Antigravity) sign-in; shares the /api/auth/login and /api/auth/flows routes under tool "gemini". Absent in bare-app tests. */
  geminiLogins?: GeminiLoginManagerLike;
  /** Test seam for GET /api/auth tool configs; defaults to Object.values(TOOL_CONFIGS). */
  authConfigs?: ToolConfig[];
  /** Test seam for the SubQ rows of GET /api/auth. */
  subqAuthEntries?: () => Promise<AuthEntryDto[]>;
  /** Test seam for the Bedrock rows of GET /api/auth. */
  bedrockAuthEntries?: () => Promise<AuthEntryDto[]>;
  grokbuildAuthEntries?: () => Promise<AuthEntryDto[]>;
  /** Test seam for GET /api/local-models; defaults to the real discovery and probe. */
  localModels?: () => Promise<LocalModelsDto>;
  /** Test seam for the pool names on GET /api/usage/series; defaults to the live pools of the registries. */
  usagePools?: () => Promise<Map<string, PoolMembership[]>>;
  /** Test seam for GET /api/gateway/usage; defaults to the gateway admin API. */
  gatewayUsage?: (days: number) => Promise<GatewayUsageView>;
  /** Active and historical agent sessions from the gateway ledger. Default: the admin API (`server/gateway-sessions.ts`). */
  gatewaySessions?: (query: GatewaySessionsQuery) => Promise<GatewaySessionsDto>;
  /** The running agents from the gateway session ledger. Default: the admin API (`server/gateway-agents.ts`). */
  gatewayAgents?: () => Promise<GatewayAgentsDto>;
  /** Peak concurrent running agents over time (`GET /api/dashboard/concurrency`). Default: admin `GET /usage/concurrency`. */
  gatewayConcurrency?: (params: { range: ConcurrencyRange; granularity: ConcurrencyGranularity; provider?: string }) => Promise<GatewayConcurrencyView>;
  /** Optional historical pod-count floor from `AIS_METRICS_QUERY_URL` (VictoriaMetrics/Prometheus). */
  historicalPodFloor?: (params: MetricsPodFloorParams) => Promise<Map<number, number> | null>;
  /** Optional seam for persisting observed live concurrency peaks (defaults to `postGatewayConcurrencySample`). */
  postConcurrencySample?: (sample: ConcurrencySamplePayload) => Promise<{ ok: boolean; error?: string; configured: boolean }>;
  /** Test seam for the gateway limits merge on GET /api/limits; defaults to the gateway admin API. */
  gatewayLimits?: (options?: { raw?: boolean }) => Promise<GatewayLimitsView>;
  gatewayAutoReset?: GatewayAutoResetDeps;
  /** Test seam for GET /api/logs/resets; defaults to the gateway admin API. */
  gatewayResetLog?: GatewayResetLogDeps;
  uiPreferences?: UiPreferencesDeps;
  /** Test seam for GET /api/models; defaults to the gateway admin API. */
  gatewayModels?: GatewayModelsDeps;
  /** Test seam for /api/voice/* routes (voice session token issuance and T3 thread sync). */
  voice?: VoiceRoutesDeps;
  /** Test seam for GET /api/pricing; defaults to modelPriceSource plus recent live usage and models catalogue. */
  pricing?: PricingRouteDeps;
  /** The transcript archive routes (`/api/transcripts/*`); default: the AIS_TRANSCRIPT_* environment. */
  transcripts?: TranscriptRoutesDeps;
  /** Test seam: the host scan runner of the tree and transcript routes. Default: the isolated scan child (`workers.ts`). */
  sessionScan?: typeof runScanIsolated;
  /** Environment of the sessions source switch (`sessions-store.ts`); default process.env. A pod reads the archive, a host reads files. */
  sessionsEnv?: NodeJS.ProcessEnv;
  /** Test seam for the gateway usage merge on GET /api/usage; defaults to the gateway admin API. */
  gatewayModelUsage?: () => Promise<GatewayModelUsageView>;
  /** Test seam for the imported host history on GET /api/usage; defaults to the gateway admin API. */
  gatewayUsageHistory?: () => Promise<GatewayUsageHistoryView>;
  /** Test seam for the /api/gateway/apps routes; defaults to the gateway admin API (and the CLI rotate path). */
  gatewayApps?: Partial<{
    list: () => Promise<gatewayApps.GatewayAppsView>;
    update: (name: string, patch: gatewayApps.GatewayAppPatch) => Promise<gatewayApps.GatewayAppDto>;
    rotate: (name: string) => Promise<gatewayApps.GatewayRotateResult>;
    revoke: (name: string) => Promise<{ app: string; state: "revoked" }>;
    setDefaultProject: (name: string, defaultProject: string | null) => Promise<gatewayApps.GatewayAppDto>;
  }>;
  /** Test seam for POST /api/gateway/apps/product; defaults to the gateway admin API. */
  gatewayProductApp?: (req: ProductAppRequest) => Promise<ProductAppResult>;
  /** Test seam: the products the deployment permits (default: AIS_CONSOLE_PRODUCT_APPS). */
  productApps?: () => ReadonlySet<string>;
  /** Test seam: the route-scoped credential of POST /api/gateway/apps/product (default: dedicated env token, else the gateway admin token). */
  productRouteToken?: () => Promise<string | undefined>;
  /** Test seam for POST /api/gateway/identities/:tool; defaults to the gateway credential store over the admin API. */
  gatewayIdentityAdd?: (tool: string, body: unknown) => Promise<GatewayIdentityAddResult>;
  gatewayPoolMemberAdd?: typeof addGatewayPoolMember;
  /**
   * Gateway mode (docs/agents/console-web.md, "Gateway mode"): with the gateway admin address, admin token and store key (or an injected
   * store) every identity, pool and credential mutation goes to the PostgreSQL store and nothing is written to this process's disk.
   * Tests inject a store here, or `{ enabled: false }` to force the local files.
   */
  gatewayRegistry?: GatewayRegistryDeps;
  /** Creates the gateway identity and pool apps (POST /api/gateway/apps/ensure, and after a pool member is added). Absent: the route answers 503. */
  gatewayEnsure?: GatewayEnsureLike;
  /** Test seam for the gateway renewal state on GET /api/auth/refresh; defaults to the gateway admin API. */
  gatewayRenewal?: () => Promise<GatewayRenewalView>;
  /** Test seam for recent gateway refresh attempts on GET /api/auth/refresh-attempts; defaults to the gateway admin API. */
  gatewayRefreshAttempts?: (query: RefreshAttemptQuery) => Promise<GatewayRefreshAttemptsView>;
  /** Test seam for GET /api/identities; defaults to the wrapped tools' registries plus the gateway-only providers (gemini). */
  registries?: () => Promise<RegistriesDto>;
  /** Test seam: "tool/identity" keys of pools (they hold no login); defaults to the registries. */
  poolKeys?: () => Promise<Set<string>>;
  /** Test seam for POST /api/limits/claude/:identity/resets/:grant; defaults to Anthropic's reset endpoint. */
  claudeUseReset?: (identity: string, grantId: string) => Promise<claudeResets.UseResetResult>;
  /** Test seam for POST /api/limits/codex/:identity/resets/use; defaults to the authenticated Gateway store. */
  codexUseReset?: (identity: string, redeemRequestId: string) => Promise<{ identity: string; result: "reset" | "nothing_to_reset" | "no_credit" | "already_redeemed"; windowsReset: number; reconciliation?: { status: "confirmed" | "pending" | "not_needed"; usage?: unknown } }>;
  /** Test seam: drops the cached /api/limits reads after a spent reset; defaults to the scan daemon's cache. */
  invalidateLimits?: () => void;
  /** Test seam for GET /api/usage/projects; defaults to reading the collector's projects.json. */
  usageProjects?: () => ReturnType<typeof readUsageProjects>;
  /** Test seam for GET /api/usage/breakdown/series: the rollup directory. */
  breakdownRollupRoot?: string;
  /** Test seam for GET /api/usage/breakdown/series: the registries and the collector request. */
  breakdownSeries?: Pick<BreakdownSeriesDeps, "registries" | "requestBuild">;
  /** Test seam for the daily tool rollup of the gateway ledger (GET /usage/tools/daily on the admin API). */
  gatewayToolsDaily?: (query: GatewayToolsQuery) => Promise<GatewayToolsView>;
  /** Test seam: the cheap revision of that rollup (the `usage-breakdown` topic reads only this). */
  gatewayToolsRevision?: () => Promise<GatewayToolsRevision>;
  /** Environment the project source choice reads (default: process.env). */
  env?: NodeJS.ProcessEnv;
  /** Test seam for the gateway project rollup read behind GET /api/usage/projects. */
  gatewayProjectsDaily?: () => Promise<GatewayProjectsView>;
  /** Test seam for GET /api/usage/projects/diagnostics; defaults to the gateway admin API. */
  gatewayProjectsDiagnostics?: () => Promise<GatewayProjectsDiagnosticsResult>;
  /** Test seam: the zone of the console's usage views. Default `usageBucketZone()`. */
  usageZone?: () => string;
  /** Test seam for GET /api/pools/usage. */
  poolsUsage?: () => Promise<PoolsUsageResponse>;
  /** Extension sign-in page config (gateway URLs and admin token); absent answers /browser/authorize with 503. */
  browserAuth?: BrowserAuthConfig;
  /** Test seam for GET /api/browsers; defaults to the gateway admin API. */
  browserBindings?: () => Promise<BrowserBindingsView>;
  /** Test seam for POST /api/browsers/:name/revoke; defaults to the gateway admin API. */
  browserRevoke?: (name: string) => Promise<{ ok: true }>;
  /** Online-probe cache file for the default localModels; tests inject a temp path. */
  onlineCachePath?: string;
  /** Daemon-side reset-expiry push reminders; absent in bare-app tests. */
  resetExpiryPush?: Pick<ResetExpiryNotifier, "status" | "tick"> & Partial<Pick<ResetExpiryNotifier, "tickPools">>;
  /** Web Push state dir (VAPID keys, subscriptions); tests inject a temp dir. */
  pushDir?: string;
  /** Test seam: the push service fetch for POST /api/push/test. */
  pushFetch?: typeof fetch;
}

const haReaders = new WeakMap<ConsoleAppDeps, ReturnType<typeof createConsoleHaReaders>>();

function portableReaders(deps: ConsoleAppDeps) {
  if (!deps.ha) return undefined;
  let readers = haReaders.get(deps);
  if (!readers) {
    const env = deps.env ?? process.env;
    readers = createConsoleHaReaders(deps.ha, deps.gatewayRegistry ?? {}, () => consoleUsageZone(env), env);
    haReaders.set(deps, readers);
  }
  return readers;
}

/** Refresh status with stale revoked pins dropped, so a re-login shows at once. */
async function freshRefreshStatus(scheduler: AuthRefreshScheduler | undefined): Promise<RefreshStatusDto[]> {
  if (!scheduler) return [];
  await scheduler.reconcileStale().catch(() => undefined);
  return scheduler.status();
}

/** The running agents from the gateway session ledger: the one count behind `/api/processes` and the widget panel "agents". */
const defaultGatewayAgents = createGatewayAgentsSource({ pods: createAgentPodsReader(), poolNames: loadPoolsByProvider });
/** Active and historical agent sessions from the gateway ledger, all nodes. */
const defaultGatewaySessions = createGatewaySessionsSource();

/** "tool/identity" of every swap pool in the registries (pools hold no login). */
async function registryPoolKeys(): Promise<Set<string>> {
  const keys = new Set<string>();
  for (const { cfg, file } of await loadAll(Object.values(TOOL_CONFIGS))) {
    for (const identity of file.identities) if (isSwapPool(identity)) keys.add(`${cfg.toolName}/${identity.name}`);
  }
  return keys;
}

/** The `/api/limits` answer: the host scan merged with the gateway limits, with accounts per row. */
async function loadLimitsPayload(deps: ConsoleAppDeps, filters: { tool?: string; identity?: string }, maxAgeS: number, onGateway?: (view: GatewayLimitsView | undefined) => void, freshCodexIdentity?: string, refresh = false, raw = false): Promise<unknown> {
  const portable = portableReaders(deps);
  if (portable) return portable.limits(filters, freshCodexIdentity, refresh, raw);
  const loadGateway = (): Promise<GatewayLimitsView | undefined> =>
    (deps.gatewayLimits
      ? deps.gatewayLimits(raw ? { raw: true } : undefined)
      : refresh && filters.tool
        // A manual refresh reads the provider again for the named tool (and identity), past the gateway's 45 second caches.
        ? loadGatewayLimits({ provider: filters.tool, ...(filters.identity ? { identity: filters.identity } : {}), fresh: true, timeoutMs: 40_000, ...(raw ? { raw: true } : {}) })
        : freshCodexIdentity
          ? loadGatewayLimits({ provider: "codex", identity: freshCodexIdentity, fresh: true, ...(raw ? { raw: true } : {}) })
          : loadGatewayLimits(raw ? { raw: true, provider: "claude", ...(filters.identity ? { identity: filters.identity } : {}) } : {})).catch(() => undefined);

  if (isGatewayOnlyConsole(deps.env ?? process.env)) {
    const gateway = await loadGateway();
    onGateway?.(gateway);
    if (!gateway || !gateway.configured || gateway.error) {
      throw new HttpError(503, gateway?.error ? `gateway limits unavailable: ${gateway.error}` : "gateway limits unavailable");
    }
    const base = { results: [], cached: false, fetchedAt: new Date().toISOString() };
    const payload = await mergeGatewayLimits(base, gateway, filters);
    return withRowAccounts(payload);
  }
  // The cluster gateway is the source of truth for the limits of the identities it manages; the host scan covers the rest.
  // Both reads run together; a gateway failure keeps the host scan unchanged (never blank the page).
  const [result, gateway] = await Promise.all([
    runScanIsolated("limits", { ...filters, maxAgeS, ...(refresh ? { noCache: true } : {}) }, 45_000),
    loadGateway(),
  ]);
  onGateway?.(gateway);
  if (!result.ok) throw new HttpError(result.status ?? 500, result.error ?? "limits scan failed");
  const payload = gateway ? await mergeGatewayLimits(result.payload, gateway, filters) : result.payload;
  return withRowAccounts(payload);
}

/** Gateway consoles project usage from the same ledger as Projects. */
async function loadUsageSources(deps: ConsoleAppDeps, filters: { tool?: string; identity?: string }, byApp = false): Promise<{ payload: unknown; gateway?: GatewayModelUsageView }> {
  const portable = portableReaders(deps);
  if (portable) return portable.usage(filters, byApp);
  if (!deps.gatewayModelUsage) {
    const report = await (deps.gatewayProjectsDaily ?? loadGatewayProjectsDaily)();
    if (report.configured) {
      if (!report.view || report.view.truncated) throw new HttpError(502, "complete gateway usage unavailable");
      const gateway = ledgerModelUsage(report.view, byApp);
      const base = { results: [], generatedAt: report.view.updatedAt, stale: !report.view.backfilled, pending: false };
      return { payload: await mergeGatewayUsage(base, gateway, filters, async () => [], async () => [], report.view.zone), gateway };
    }
    if (isGatewayOnlyConsole(deps.env ?? process.env)) throw new HttpError(503, "gateway usage unavailable");
  }
  // Compatibility for explicitly supplied legacy readers.
  const gateway = await deps.gatewayModelUsage?.().catch((): GatewayModelUsageView => ({ configured: true, rows: [], error: "admin unreachable" }));
  if (gateway?.configured) {
    if (gateway.error) throw new HttpError(502, `gateway usage unavailable: ${gateway.error}`);
    const history = await (deps.gatewayUsageHistory ?? (() => loadGatewayUsageHistory()))().catch((): GatewayUsageHistoryView => ({ configured: true, rows: [], error: "admin unreachable" }));
    if (history.configured && history.error) throw new HttpError(502, `gateway usage history unavailable: ${history.error}`);
    return { payload: await mergeGatewayUsageWithHistory(gateway, history, filters), gateway };
  }
  // No gateway admin (local development): the host scan is the only source.
  const result = await runScanIsolated("usage", filters, scanTimeoutAboveTokscale(60_000));
  if (!result.ok) throw new HttpError(result.status ?? 500, result.error ?? "usage scan failed");
  return { payload: result.payload };
}

async function loadUsagePayload(deps: ConsoleAppDeps, filters: { tool?: string; identity?: string }): Promise<unknown> {
  return (await loadUsageSources(deps, filters)).payload;
}

/**
 * Revision of the breakdown source: the ledger rollup revision (one cheap admin read) when a gateway admin is configured,
 * else the transcript rollup files. Rows are never read here: the series route reads the range it needs.
 */
type BreakdownSource = { source: "gateway-ledger"; revision: string; rev: import("../gateway/types.ts").ToolsRevision } | { source: "transcripts"; revision: string; files: number };

async function loadBreakdownSource(deps: ConsoleAppDeps): Promise<BreakdownSource> {
  const portable = portableReaders(deps);
  const gateway = await (portable?.breakdownRevision ?? deps.gatewayToolsRevision ?? (() => loadGatewayToolsRevision()))();
  if (portable && (!gateway.configured || gateway.error || !gateway.revision)) throw sharedReadUnavailable("gateway tool rollup");
  if (!gateway.configured) return { source: "transcripts", ...breakdownSeriesRevision(deps.breakdownRollupRoot) };
  if (gateway.error || !gateway.revision) throw new HttpError(gateway.outdated ? 503 : 502, `gateway tool rollup unavailable: ${gateway.error ?? "empty answer"}`);
  return { source: "gateway-ledger", revision: ledgerRevisionKey(gateway.revision), rev: gateway.revision };
}

/**
 * The answer of GET /api/usage/projects. With a gateway admin configured (a cluster console) it comes from the ledger rollup and NEVER from the
 * host file: that file is frozen on a cluster host and nothing marks it stale. Without a gateway admin (a host install) the host file stays the source.
 */
async function loadUsageProjects(deps: ConsoleAppDeps): Promise<unknown> {
  if (!deps.ha && deps.usageProjects) return deps.usageProjects() ?? { pending: true, rows: [] };
  const portable = portableReaders(deps);
  const gateway = await (portable?.projects ?? deps.gatewayProjectsDaily ?? (() => loadGatewayProjectsDaily()))();
  if (portable && !gateway.view && !gateway.notRun) throw sharedReadUnavailable("gateway project rollup");
  if (!gateway.configured) {
    // A cluster console that lost its gateway admin must say so. The host file there is frozen and nothing marks it stale.
    if (isGatewayOnlyConsole(deps.env ?? process.env)) throw new HttpError(503, "gateway admin is not configured: the project tabs read the gateway database, never the host file");
    return { source: "file", ...(readUsageProjects() ?? { pending: true, rows: [] }) };
  }
  if (gateway.view) return buildLedgerProjects(gateway.view);
  if (gateway.notRun) return EMPTY_LEDGER_PROJECTS;
  throw new HttpError(gateway.outdated ? 503 : 502, `gateway project rollup unavailable: ${gateway.error ?? "empty answer"}`);
}

/** The day cube behind GET /api/usage/series: the same sources and merge as /api/usage, with the gateway day rows per app. */
async function loadUsageSeriesCube(deps: ConsoleAppDeps): Promise<UsageSeriesCube> {
  const portable = portableReaders(deps);
  const [{ payload, gateway }, pools, counterInputRate] = portable
    ? await Promise.all([loadUsageSources(deps, {}, true), portable.usagePools(), portable.usageCounterInputRate().then((rate) => rate ?? null)])
    : await loadUsageSources(deps, {}, true).then(async (sources) =>
      [sources, await (deps.usagePools ?? loadPoolsByProvider)().catch(() => undefined), undefined] as const);
  const zone = gateway?.dailyZone ?? (portable ? consoleUsageZone(deps.env ?? process.env) : usageBucketZone());
  // An unchanged refresh costs nothing: the cube is reused while the digest of its inputs stays the same.
  // The digest leaves out the clock fields (`generatedAt`), which change on every refresh.
  const digest = createHash("sha256")
    .update(JSON.stringify([(payload as { results?: unknown } | null | undefined)?.results ?? null, gateway ?? null, pools ? [...pools] : null, zone, counterInputRate]))
    .digest("hex");
  const last = seriesCubeCache.get(deps);
  if (last?.digest === digest) return last.cube;
  await new Promise<void>((resolve) => setImmediate(resolve)); // The build is heavy: let pending requests run first.
  const cube = buildUsageSeries({ payload, ...(gateway ? { gateway } : {}), ...(pools ? { pools } : {}), zone });
  if (counterInputRate !== undefined) cube.counterInputRate = counterInputRate;
  seriesCubeCache.set(deps, { digest, cube });
  return cube;
}

/** The last day cube per console, with the digest of the inputs that built it. */
const seriesCubeCache = new WeakMap<ConsoleAppDeps, { digest: string; cube: UsageSeriesCube }>();

/** The widget panel service over the same engines the `/api/*` routes use. serve.ts creates one and shares it with the widgets listener. */
export function createWidgetService(deps: ConsoleAppDeps, linkBase?: string): WidgetService {
  const portable = portableReaders(deps);
  if (portable) {
    const hostPanel = async (id: string): Promise<WidgetResult> => {
      const host = deps.ha?.host;
      const response = host
        ? await dispatchConsoleHost(new Request(`${host.url}/api/widgets/${id}`), host)
        : consoleHostUnavailable();
      const body = await response.json().catch(() => undefined) as { error?: string } | undefined;
      if (response.ok && body) return { status: 200, body };
      return { status: 503, body: { ...body, error: body?.error ?? "host panel unavailable" } };
    };
    return new WidgetService({
      limits: () => portable.limits({}),
      auth: portable.auth,
      gatewayAgents: portable.agents,
      gatewayUsage: portable.gatewayUsage,
      claudeSwap: async () => undefined,
      pools: portable.pools,
    }, () => new Date(), linkBase, { hostPanel });
  }
  // A gateway read that failed (for example a timeout) leaves the host rows only. Such a panel is kept for a short time.
  let limitsDegraded = false;
  const gw: GatewayRegistryDeps = deps.gatewayRegistry ?? {};
  return new WidgetService({
    limits: () => loadLimitsPayload(deps, {}, 45, (view) => void (limitsDegraded = view === undefined || view.error !== undefined)),
    limitsDegraded: () => limitsDegraded,
    auth: async () => authApi.authStatus(deps.authConfigs ?? Object.values(TOOL_CONFIGS), await freshRefreshStatus(deps.authRefresh), deps.gatewayRenewal, gw),
    gatewayAgents: deps.gatewayAgents ?? defaultGatewayAgents,
    gatewayUsage: (days) => (deps.gatewayUsage ?? loadGatewayUsage)(days),
    claudeSwap: async () => {
      const pools = [...(await (deps.poolKeys ?? registryPoolKeys)())].filter((k) => k.startsWith("claude/")).map((k) => k.slice("claude/".length));
      if (pools.length === 0) return undefined;
      const statuses = await Promise.all(pools.map(async (pool) => ({ pool, status: await poolStatus({}, pool, { usage: true }) })));
      return statuses.filter((s) => !isRetired(s.status.pool)).map((s) => ({ pool: s.pool, rows: s.status.rows }));
    },
    pools: async () => {
      if (deps.poolsUsage) return (await deps.poolsUsage()).pools;
      return (await gatewayModeActive(gw)) ? loadGatewayPoolRefs(gw) : loadPoolRefs();
    },
    ...(deps.spendGuard ? { spendGuard: () => deps.spendGuard!.status() } : {}),
  }, () => new Date(), linkBase);
}

export const HTTPS_HSTS_HEADER = "max-age=31536000; includeSubDomains";
export const HTTPS_CSP_HEADER = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'self'",
  "script-src 'self' 'unsafe-inline' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "media-src 'self' blob: mediastream:",
  "worker-src 'self' blob:",
  "connect-src 'self' https: wss:",
  "upgrade-insecure-requests",
].join("; ");

function isHttpsRequest(req: { url: string; header(name: string): string | undefined }): boolean {
  const forwarded = req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (forwarded === "https") return true;
  if (forwarded === "http") return false;
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function createApp(deps: ConsoleAppDeps): Hono {
  const app = new Hono();
  // Enforce HTTPS transport and forbid insecure subresources/sockets on HTTPS requests.
  // Local loopback HTTP (plain `ais web`) skips HSTS and upgrade-insecure-requests.
  app.use("*", async (c, next) => {
    const https = isHttpsRequest(c.req);
    if (https) {
      c.header("Strict-Transport-Security", HTTPS_HSTS_HEADER);
      c.header("Content-Security-Policy", HTTPS_CSP_HEADER);
    }
    await next();
    if (!https || !c.res) return;
    if (c.res.headers.has("strict-transport-security") && c.res.headers.has("content-security-policy")) return;
    try {
      if (!c.res.headers.has("strict-transport-security")) c.res.headers.set("Strict-Transport-Security", HTTPS_HSTS_HEADER);
      if (!c.res.headers.has("content-security-policy")) c.res.headers.set("Content-Security-Policy", HTTPS_CSP_HEADER);
    } catch {
      const headers = new Headers(c.res.headers);
      headers.set("Strict-Transport-Security", HTTPS_HSTS_HEADER);
      headers.set("Content-Security-Policy", HTTPS_CSP_HEADER);
      c.res = new Response(c.res.body, { status: c.res.status, statusText: c.res.statusText, headers });
    }
  });
  const ha = deps.ha;
  const readRouteToken = deps.productRouteToken ?? (() => productRouteToken());
  // One read per request: the middleware and the handler share the result, so they cannot disagree.
  const routeTokenReads = new WeakMap<Request, Promise<string | undefined>>();
  const routeToken = (c: { req: { raw: Request } }): Promise<string | undefined> => {
    let read = routeTokenReads.get(c.req.raw);
    if (!read) routeTokenReads.set(c.req.raw, read = readRouteToken());
    return read;
  };
  const routeTokenWarning = productRouteTokenWarning();
  if (routeTokenWarning) console.error(`console: ${routeTokenWarning}`);
  const portable = portableReaders(deps);
  const checkHaStore = ha && consoleHaStoreProbe(ha, deps.gatewayRegistry?.fetch);
  const guard = ha ? { ...deps, token: ha.token, previousToken: ha.previousToken, requireBearerToken: true } : deps;
  // Gateway mode: PostgreSQL is the only store for identities, pools and credentials (see gateway-registry.ts). Decided per request,
  // so the settings are read where they live and a console started before them still switches on.
  const gw: GatewayRegistryDeps = ha ? { ...deps.gatewayRegistry, storeSettings: ha.storeSettings } : deps.gatewayRegistry ?? {};
  const gatewayMode = async (): Promise<boolean> => ha ? true : gatewayModeActive(gw);

  app.get("/metrics", (c) => c.text(renderScanMetrics() + sessionsReaderMetrics.render().join("\n") + "\n" + renderReadinessMetrics() + (ha ? "" : renderSnapshots(readSnapshots(favouritesStateDir()))) + databaseMetrics.renderPgPools().join("\n") + "\n", 200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" }));

  app.onError((err, c) => {
    if (ha && !mutationMethod(c.req.method) && (!(err instanceof HttpError) || err.status >= 500) &&
      c.req.path !== "/api/status" && c.req.path !== "/api/pricing" && consoleHaRoute(c.req.method, c.req.path)) {
      if (err instanceof HttpError && err.code === "registry_migration_pending") {
        return c.json({ error: err.message, code: err.code }, 503, { "cache-control": "no-store" });
      }
      return c.json({ error: "the console shared source is unavailable" }, 503, { "cache-control": "no-store" });
    }
    if (err instanceof HttpError) return c.json({ ...(err.extra ?? {}), error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status as 400);
    console.error("console: unhandled error:", err);
    return c.json({ error: err instanceof Error ? err.message : "internal error" }, 500);
  });

  // Normal deployments keep the public liveness probe for k8s and uptime
  // checks. Live images require the same bearer token as every other API path.
  app.get(
    "/api/health",
    (c, next) => isAisLive() ? consoleGuard(guard, c, next) : next(),
    (c) => c.json({ ok: true as const, version: pkg.version }),
  );

  app.use("/api/*", async (c, next) => {
    const { method, path } = c.req;
    const receiver = deps.hostReceiver;
    const hostRoute = consoleHostRoute(method, path);
    if (!ha && receiver) {
      const requestHost = /^(?:\[([^\]]+)\]|([^:]+))(?::\d+)?$/.exec(c.req.header("host")?.toLowerCase() ?? "");
      if ((requestHost?.[1] ?? requestHost?.[2]) === receiver.hostname) {
        return consoleGuard({
          port: receiver.port,
          allowedHosts: new Set([receiver.hostname]),
          token: receiver.token,
          requireBearerToken: true,
        }, c, async () => {
          if (!hostRoute) throw new HttpError(403, "host dispatch route is not allowed");
          if (hostRoute.needsEnsurer && !deps.gatewayEnsure) throw new HttpError(503, "automatic gateway apps are not running");
          await next();
        });
      }
      if (matchesConsoleBearer(c.req.header("authorization"), receiver.token)) {
        throw new HttpError(403, "host dispatch requires the private service address");
      }
    }
    // Route-scoped credential: only POST on the product route may carry it. Every other route sees the normal guard, so the
    // credential gets a 401 there. The guard still checks Host and X-AIS-Console, and never uses the loopback or vhost shortcut.
    let routeGuard = guard;
    const presented = c.req.header("authorization");
    if (method === "POST" && path === PRODUCT_APP_ROUTE && presented?.startsWith("Bearer ") && !matchesConsoleBearer(presented, guard.token, guard.previousToken)) {
      const scoped = await routeToken(c);
      if (scoped && matchesRouteToken(presented, scoped)) routeGuard = { ...guard, token: scoped, previousToken: undefined, requireBearerToken: true };
    }
    return consoleGuard(routeGuard, c, async () => {
      if (!ha) return next();
      if (mutationMethod(method)) ha.storeSettings();
      if (hostRoute) {
        c.res = ha.host ? await dispatchConsoleHost(c.req.raw, ha.host) : consoleHostUnavailable();
      } else if (consoleHaRoute(method, path)) {
        await next();
      } else {
        throw new HttpError(503, "this route is unavailable on the portable console");
      }
    });
  });

  // Extension sign-in page (outside /api: opened by launchWebAuthFlow, guarded by its own CSRF cookie).
  if (portable) {
    app.use("/browser/authorize", (c, next) => consoleGuard({ ...guard, browserPairingForm: true }, c, next));
  }
  mountBrowserAuthorize(app, portable && deps.browserAuth
    ? { ...deps.browserAuth, portable: true, targets: portable.targets }
    : deps.browserAuth);
  // OAuth provider callback (outside /api: top-level browser redirect, guarded by Host check and OAuth state).
  if (ha) app.get("/auth/callback", (c, next) => consoleGuard(guard, c, next), () => {
    throw new HttpError(503, "this route is unavailable on the portable console");
  });
  else mountOAuthCallback(app, {
    port: deps.port,
    allowedHosts: deps.allowedHosts,
    geminiLogins: deps.geminiLogins,
    loginFlows: deps.loginFlows,
  });

  /* ----------------------------- widget panels ----------------------------- */
  // Read-only panel summaries for dashboards. Mounted after the guard above, so they need the same access as every other /api route.
  const widgets = deps.widgets ?? createWidgetService(deps);
  app.get("/api/widgets", (c) => c.json(widgets.list()));
  app.get("/api/widgets/:id", async (c) => {
    const result = await widgets.get(decodeSegment(c.req.param("id")));
    return c.json(result.body, result.status);
  });

  /* --------------------------------- status -------------------------------- */

  app.get("/api/status", async (c) => {
    if (checkHaStore) {
      await checkHaStore();
      return c.json({ ok: true, mode: "ha", sessionsSource: "store", version: pkg.version, registryAvailable: true, uptimeS: Math.round((Date.now() - deps.startedAt) / 1000) });
    }
    const loaded = await loadAll();
    const tools = await Promise.all(
      loaded.map(async ({ cfg }) => ({
        toolName: cfg.toolName,
        realBinaryName: cfg.realBinaryName,
        registryPath: cfg.identitiesJsonPath,
        registryExists: await Bun.file(cfg.identitiesJsonPath)
          .exists()
          .catch(() => false),
        binaryPath: safeBinary(cfg.realBinaryName),
      })),
    );
    return c.json({
      ok: true as const,
      version: pkg.version,
      uptimeS: Math.round((Date.now() - deps.startedAt) / 1000),
      home: homedir(),
      aisHome: aisHome(),
      tools,
      // "store": a cluster console reads sessions from the transcript archive. "files": a host install reads its own folders.
      sessionsSource: sessionsSourceOf(deps.sessionsEnv),
    });
  });

  // The running agents: the gateway session ledger is the only count. The console reads no process table for it.
  app.get("/api/processes", async (c) => {
    const gateway = await (portable?.agents ?? deps.gatewayAgents ?? defaultGatewayAgents)();
    return c.json({ gateway });
  });

  // Peak concurrent running agents over time (sweep-line over gateway session intervals, folded with live running count).
  // Kept outside `/api/agents/:id` so an agent whose ID is "concurrency" is never shadowed.
  app.get("/api/dashboard/concurrency", async (c) => {
    const now = new Date();
    const parsed = parseConcurrencyParams(queryValue(c, "range"), queryValue(c, "granularity"), now);
    if (typeof parsed === "string") throw new HttpError(400, parsed);
    const provider = queryValue(c, "provider");
    if (provider !== undefined && !(GATEWAY_PROVIDERS as readonly string[]).includes(provider)) {
      throw new HttpError(400, "unknown provider");
    }
    const readConcurrency = portable?.concurrency ?? deps.gatewayConcurrency ?? ((p) => loadGatewayConcurrency(p));
    const readAgents = portable?.agents ?? deps.gatewayAgents ?? defaultGatewayAgents;
    const readPodFloor = deps.historicalPodFloor ?? loadHistoricalPodFloor;
    const [view, agents, podFloor] = await Promise.all([
      readConcurrency({ range: parsed.range, granularity: parsed.granularity, ...(provider ? { provider } : {}) }).catch(
        (): GatewayConcurrencyView => ({ configured: true, series: null, error: "admin unreachable" }),
      ),
      readAgents().catch(() => null),
      provider === undefined
        ? readPodFloor({
            range: parsed.range,
            granularity: parsed.granularity,
            since: parsed.since,
            until: parsed.until,
            bucketMs: parsed.bucketMs,
          }).catch(() => null)
        : Promise.resolve(null),
    ]);
    let currentRunning: number | null = null;
    if (agents) {
      if (provider === undefined) {
        currentRunning = typeof agents.total === "number" ? agents.total : null;
      } else if (!agents.error && !agents.truncated && agents.total !== null && Array.isArray(agents.groups)) {
        let sum = 0;
        for (const group of agents.groups) {
          if (group && group.provider === provider && typeof group.sessions === "number" && Number.isFinite(group.sessions)) {
            sum += group.sessions;
          }
        }
        currentRunning = sum;
      }
    }
    const currentRunningAsOf =
      currentRunning !== null && agents && typeof agents.asOf === "string"
        ? agents.asOf
        : null;
    if (view.unsupported) {
      const dto: PeakConcurrencyDto = {
        range: parsed.range,
        granularity: parsed.granularity,
        since: parsed.since.toISOString(),
        until: parsed.until.toISOString(),
        bucketMs: parsed.bucketMs,
        rangePeak: null,
        rangePeakAt: null,
        averagePeak: null,
        currentRunning,
        currentRunningAsOf,
        totalSessions: 0,
        truncated: false,
        coveredFrom: null,
        buckets: [],
        asOf: now.toISOString(),
        unsupported: true,
        error: "Peak concurrency history is unavailable on this gateway version (upgrade gateway admin for /usage/concurrency).",
      };
      return c.json(dto);
    }
    if (!view.configured || view.error || !view.series) {
      if (portable) throw sharedReadUnavailable("gateway concurrency");
      const dto: PeakConcurrencyDto = {
        range: parsed.range,
        granularity: parsed.granularity,
        since: parsed.since.toISOString(),
        until: parsed.until.toISOString(),
        bucketMs: parsed.bucketMs,
        rangePeak: null,
        rangePeakAt: null,
        averagePeak: null,
        currentRunning,
        currentRunningAsOf,
        totalSessions: 0,
        truncated: false,
        coveredFrom: null,
        buckets: [],
        asOf: now.toISOString(),
        error: !view.configured ? "gateway admin is not configured" : view.error ?? "peak concurrency unavailable",
      };
      return c.json(dto);
    }
    // Exclude uncovered / partially uncovered buckets when truncated so summaries never include false zeros,
    // while preserving buckets backed by persisted live-parity snapshots (`b.sampled === true`).
    const isTruncated = view.series.truncated === true;
    const coveredFrom = isTruncated ? (view.series.coveredFrom ?? null) : null;
    const coveredFromMs = coveredFrom ? Date.parse(coveredFrom) : NaN;
    const rawBuckets = view.series.buckets.map((b) => ({ ...b }));
    const buckets = Number.isFinite(coveredFromMs)
      ? rawBuckets.filter((b) => b.sampled === true || Date.parse(b.ts) >= coveredFromMs)
      : rawBuckets;
    // Merge optional historical K8s running-pod floor from VictoriaMetrics/Prometheus (`AIS_METRICS_QUERY_URL`)
    // for all-provider views before folding live count and computing range summaries.
    if (podFloor && podFloor.size > 0 && buckets.length > 0) {
      for (const b of buckets) {
        const floor = podFloor.get(Date.parse(b.ts));
        if (floor !== undefined && floor > b.peak) {
          b.peak = floor;
        }
      }
    }
    // Fold live running count into the latest bucket when `currentRunning` is scoped to the same provider filter
    // (or all providers) and the cached snapshot timestamp (`agents.asOf`) falls strictly within `[latestBucketStartMs, latestBucketStartMs + bucketMs)`.
    const agentsAsOfMs = agents && typeof agents.asOf === "string" ? Date.parse(agents.asOf) : NaN;
    if (
      currentRunning !== null &&
      currentRunning > 0 &&
      buckets.length > 0 &&
      Number.isFinite(agentsAsOfMs)
    ) {
      const last = buckets[buckets.length - 1]!;
      const latestBucketStartMs = Date.parse(last.ts);
      const bucketMs = view.series.bucketMs;
      if (
        Number.isFinite(latestBucketStartMs) &&
        Number.isFinite(bucketMs) &&
        bucketMs > 0 &&
        agentsAsOfMs >= latestBucketStartMs &&
        agentsAsOfMs < latestBucketStartMs + bucketMs &&
        currentRunning > last.peak
      ) {
        last.peak = currentRunning;
        // Persist the observed live peak so a transient spike between 30 s sampler ticks
        // never reverts on subsequent reloads (gateway GREATEST upsert keeps the slot max).
        const sample = buildConcurrencySample(agents, () => now);
        if (sample) {
          const persistSample =
            deps.postConcurrencySample ?? ((s) => postGatewayConcurrencySample(s, { timeoutMs: 2_000 }));
          await persistSample(sample).catch(() => undefined);
        }
      }
    }
    let rangePeak: number | null = null;
    let rangePeakAt: string | null = null;
    let averagePeak: number | null = null;
    if (buckets.length > 0) {
      let peak = 0;
      let sumPeak = 0;
      for (const b of buckets) {
        sumPeak += b.peak;
        if (b.peak > peak) {
          peak = b.peak;
          rangePeakAt = b.ts;
        }
      }
      rangePeak = peak;
      averagePeak = Math.round((sumPeak / buckets.length) * 10) / 10;
    }
    const dto: PeakConcurrencyDto = {
      range: view.series.range,
      granularity: view.series.granularity,
      since: view.series.since,
      until: view.series.until,
      bucketMs: view.series.bucketMs,
      rangePeak,
      rangePeakAt,
      averagePeak,
      currentRunning,
      currentRunningAsOf,
      totalSessions: view.series.totalSessions,
      truncated: isTruncated,
      coveredFrom,
      buckets,
      asOf: view.series.asOf,
      error: null,
    };
    return c.json(dto);
  });

  /* ----------------------------- spend guard ------------------------------- */

  app.get("/api/spend-guard", (c) => {
    if (!deps.spendGuard) throw new HttpError(503, "spend guard scheduler not running");
    return c.json(deps.spendGuard.status());
  });

  /* ------------------------------ AIS Browser ------------------------------ */

  // Connected extensions, read from the gateway admin API server-side so the admin token never reaches the page.
  // "configured: false" when this process has no admin URL and token.
  app.get("/api/browsers", async (c) => c.json(await (portable?.browsers ?? deps.browserBindings ?? loadBrowserBindings)()));
  // Mutating, so consoleGuard already demands X-AIS-Console and a loopback or allowed Host.
  app.post("/api/browsers/:name/revoke", async (c) =>
    c.json(await (deps.browserRevoke ?? ((name) => revokeBrowserBinding(name)))(decodeSegment(c.req.param("name")))),
  );

  /* ----------------------------- claude swap pools -------------------------- */

  // Pool members with active marker, allowed flag and live 5h/weekly use.
  // ?pool=<name> picks a pool (optional with exactly one); ?usage=0 skips the
  // live usage calls.
  app.get("/api/claude-swap", async (c) => {
    try {
      const status = await poolStatus({}, queryValue(c, "pool"), { usage: queryValue(c, "usage") !== "0" });
      return c.json({
        ok: true,
        pool: status.pool.name,
        active: status.pool.swapPool.active ?? null,
        auto: status.pool.swapPool.auto === true,
        thresholdPercent: status.thresholdPercent,
        accounts: status.rows,
        scheduler: deps.claudeSwap ? claudeSchedulerView(await deps.claudeSwap.status()) : null,
      });
    } catch (err) {
      throw new HttpError(404, err instanceof Error ? err.message : String(err));
    }
  });

  /* ------------------------------- identities ------------------------------ */

  app.get("/api/identities", async (c) => c.json(await (portable?.registries ?? deps.registries ?? (async () => ((await gatewayMode()) ? listGatewayRegistries(gw) : listRegistries())))()));
  // Adds a login slot through the gateway store (never a host file); the Auth page's Login button signs it in.
  app.post("/api/gateway/identities/:tool", async (c) =>
    c.json(await (deps.gatewayIdentityAdd ?? ((t, b) => addGatewayIdentity(t, b, gw)))(decodeSegment(c.req.param("tool")), await c.req.json().catch(() => undefined)), 201),
  );
  app.put("/api/gateway/pools/:tool/:pool/members/:member", async (c) => {
    const tool = decodeSegment(c.req.param("tool"));
    const added = await (deps.gatewayPoolMemberAdd ?? ((t, p, m) => addGatewayPoolMember(t, p, m, gw)))(tool, decodeSegment(c.req.param("pool")), decodeSegment(c.req.param("member")));
    // A new pool member can make the pool app due. The app list shows a failure; the request does not fail for it.
    deps.gatewayEnsure?.trigger({ provider: tool });
    return c.json(added);
  });
  // The registry mutations below: in gateway mode each one edits the registry row in the PostgreSQL store (compare-and-swap) and
  // never calls saveIdentitiesFile; without gateway mode they edit the local registry file, as before.
  app.post("/api/identities/:tool", async (c) => {
    const tool = c.req.param("tool");
    const body = await c.req.json();
    return c.json((await gatewayMode()) ? await gatewayCreateIdentity(tool, body, gw) : await createIdentityInRegistry(tool, body));
  });
  app.patch("/api/identities/:tool/:name", async (c) => {
    const tool = c.req.param("tool");
    const name = decodeSegment(c.req.param("name"));
    const body = await c.req.json();
    return c.json((await gatewayMode()) ? await gatewayUpdateIdentity(tool, name, body, gw) : await updateIdentityInRegistry(tool, name, body));
  });
  app.delete("/api/identities/:tool/:name", async (c) => {
    const tool = c.req.param("tool");
    const name = decodeSegment(c.req.param("name"));
    return c.json((await gatewayMode()) ? await gatewayDeleteIdentity(tool, name, gw) : await deleteIdentityFromRegistry(tool, name));
  });

  app.post("/api/identities/:tool/:name/retire", async (c) => {
    const tool = c.req.param("tool");
    const name = decodeSegment(c.req.param("name"));
    return c.json((await gatewayMode()) ? await gatewayRetireIdentity(tool, name, gw) : await retireIdentityInRegistry(tool, name));
  });
  app.post("/api/identities/:tool/:name/unretire", async (c) => {
    const tool = c.req.param("tool");
    const name = decodeSegment(c.req.param("name"));
    return c.json((await gatewayMode()) ? await gatewayUnretireIdentity(tool, name, gw) : await unretireIdentityInRegistry(tool, name));
  });

  for (const method of ["post", "delete"] as const) {
    app[method]("/api/identities/:tool/:name/directories", async (c) => {
      const body = await c.req.json();
      const tool = c.req.param("tool");
      const name = decodeSegment(c.req.param("name"));
      const pattern = requireString(body.pattern, "pattern");
      return c.json((await gatewayMode()) ? await gatewayMutateDirectory(tool, name, pattern, method === "post", gw) : await mutateDirectory(tool, name, pattern, method === "post"));
    });
    app[method]("/api/identities/:tool/:name/aliases", async (c) => {
      const body = await c.req.json();
      const tool = c.req.param("tool");
      const name = decodeSegment(c.req.param("name"));
      const alias = requireString(body.alias, "alias");
      return c.json((await gatewayMode()) ? await gatewayMutateAlias(tool, name, alias, method === "post", gw) : await mutateAlias(tool, name, alias, method === "post"));
    });
  }

  /* ------------------------------ local models ----------------------------- */

  app.get("/api/local-models", async (c) => c.json(await (deps.localModels ?? (() => defaultLocalModels(deps.onlineCachePath)))()));

  /* ---------------------------- limits / usage ----------------------------- */
  // Heavy scans run on worker threads (see workers.ts): a stalled scan must
  // never take the HTTP loop down with it.

  const askAutoReset = createGatewayAutoResetRequest(portable?.adminDeps ?? deps.gatewayAutoReset);
  const autoReset: typeof askAutoReset = async (...args) => {
    const view = await askAutoReset(...args);
    if (portable && args[0] === "GET" && view.configured !== true) throw sharedReadUnavailable("gateway auto-reset settings");
    return view;
  };
  const gatewayUsage = portable?.gatewayUsage ?? deps.gatewayUsage ?? loadGatewayUsage;
  // A single gateway read supplies all three projections for this console. Start the
  // expiry clock after the response so a slow read cannot expire its own generation.
  const readDaily = portable?.projects ?? deps.gatewayProjectsDaily ?? loadGatewayProjectsDaily;
  let daily: Promise<GatewayProjectsView> | undefined;
  let expires = Infinity;
  let epoch = 0;
  const reportEpoch = () => {
    if (Date.now() >= expires) {
      daily = undefined;
      expires = Infinity;
      epoch++;
    }
    return epoch;
  };
  const projects = () => {
    reportEpoch();
    return daily ??= readDaily().then(report => {
      expires = Date.now() + (report.notRun || report.view?.backfilled === false ? 5_000 : 60_000);
      return report;
    }, error => {
      expires = Date.now() + 5_000;
      throw error;
    });
  };
  const usageDeps = { ...deps, gatewayProjectsDaily: projects };
  if (portable) haReaders.set(usageDeps, {
    ...portable, projects, usage: (filters, byApp) => portable.usage(filters, byApp, projects),
  });
  const events = new ConsoleEvents({
    limits: { load: () => loadLimitsPayload(deps, {}, 45), intervalMs: 45_000 },
    usage: { epoch: reportEpoch, load: () => loadUsagePayload(usageDeps, {}), intervalMs: 60_000, pendingIntervalMs: 3_000 },
    "usage-series": { epoch: reportEpoch, load: () => loadUsageSeriesCube(usageDeps), intervalMs: 60_000 },
    "pools-usage": { load: portable?.poolsUsage ?? deps.poolsUsage ?? poolsUsage, intervalMs: 60_000 },
    "gateway-usage": { load: () => gatewayUsage(7), intervalMs: 60_000 },
    "usage-projects": { epoch: reportEpoch, load: () => loadUsageProjects(usageDeps), intervalMs: 60_000, pendingIntervalMs: 5_000 },
    // Revision of the daily breakdown rollups (file stats only): a change tells the page to revalidate /api/usage/breakdown/series.
    // With a gateway admin the topic carries the ledger rollup itself (the breakdown series is built from it); a failed read is an error of the topic.
    "usage-breakdown": { load: () => loadBreakdownSource(deps), intervalMs: 60_000 },
    "auto-reset": { load: () => autoReset("GET"), intervalMs: 10_000 },
  }, deps.consoleEventSignal);
  app.get("/api/events", async (c) => {
    if (checkHaStore) await checkHaStore();
    return events.stream(c);
  });

  app.get("/api/limits", async (c) => {
    const filters = {
      ...(queryValue(c, "tool") ? { tool: queryValue(c, "tool") } : {}),
      ...(queryValue(c, "identity") ? { identity: queryValue(c, "identity") } : {}),
    };
    const freshCodexIdentity = queryValue(c, "freshCodex");
    // `refresh=1` (a manual refresh button) bypasses every 45 second cache for this fetch. It needs a tool, so it never fans out over all providers.
    const refresh = queryValue(c, "refresh") === "1";
    if (refresh && !filters.tool) throw new HttpError(400, "a refresh needs a tool");
    const maxAge = numberQuery(c, "maxAge", 45);
    // `raw=1` adds the redacted raw provider body to each Claude gateway row (diagnosis). It needs a tool, never uses the shared
    // 45 second event cache, and the default answer carries no body.
    const raw = queryValue(c, "raw") === "1";
    if (raw && filters.tool !== "claude") throw new HttpError(400, "raw=1 needs tool=claude");
    if (!raw && !filters.tool && !filters.identity && !freshCodexIdentity && (portable || maxAge === 45)) {
      return c.json(await events.read("limits", portable ? Math.min(45, Math.max(5, maxAge)) * 1000 : undefined));
    }
    if (refresh || freshCodexIdentity) (deps.invalidateLimits ?? invalidateLimitsCache)();
    const payload = await loadLimitsPayload(deps, filters, maxAge, undefined, freshCodexIdentity, refresh, raw);
    if (refresh || freshCodexIdentity) {
      (deps.invalidateLimits ?? invalidateLimitsCache)();
      events.invalidate("limits", "pools-usage");
    }
    return c.json(payload);
  });
  app.get("/api/usage", async (c) => {
    const filters = {
      ...(queryValue(c, "tool") ? { tool: queryValue(c, "tool") } : {}),
      ...(queryValue(c, "identity") ? { identity: queryValue(c, "identity") } : {}),
    };
    return c.json(filters.tool || filters.identity ? await loadUsagePayload(usageDeps, filters) : await events.read("usage"));
  });
  // The day cube for exact client-side filters. Same cache and refresh path as /api/usage (topic usage-series), never a scan per request.
  // Query: from, to (YYYY-MM-DD, inclusive, both optional). Strong ETag, 304 on If-None-Match, gzip when accepted.
  app.get("/api/usage/series", async (c) => {
    const day = (name: string): string | undefined => {
      const v = queryValue(c, name);
      if (v === undefined) return undefined;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw new HttpError(400, `${name} must be a day as YYYY-MM-DD`);
      return v;
    };
    const from = day("from");
    const to = day("to");
    if (from !== undefined && to !== undefined && from > to) throw new HttpError(400, "from must not be after to");
    const encoded = encodeUsageSeries((await events.read("usage-series")) as UsageSeriesCube, { ...(from ? { from } : {}), ...(to ? { to } : {}) });
    const headers: Record<string, string> = { ETag: encoded.etag, "Cache-Control": "private, no-cache", Vary: "Accept-Encoding" };
    if (etagMatches(c.req.header("if-none-match"), encoded.etag)) return new Response(null, { status: 304, headers });
    headers["Content-Type"] = "application/json; charset=utf-8";
    const gzip = /\bgzip\b/i.test(c.req.header("accept-encoding") ?? "");
    if (gzip) headers["Content-Encoding"] = "gzip";
    return new Response(gzip ? encoded.gzip : encoded.body, { status: 200, headers });
  });
  // Per-app gateway tokens from the admin API; "configured: false" when this
  // process has no admin URL and token, so the console can hide the section.
  app.get("/api/gateway/usage", async (c) => {
    const days = numberQuery(c, "days", 7);
    return c.json(days === 7 ? await events.read("gateway-usage") : await gatewayUsage(days));
  });
  // Gateway apps (list, edit, rotate, revoke) through the admin API, server-side so the admin token never reaches the page.
  // The list answers "configured: false" when this process has no admin URL and token; mutations answer 503 then.
  app.get("/api/gateway/apps", async (c) => {
    const view = await (deps.gatewayApps?.list ?? (() => gatewayApps.loadGatewayApps()))();
    // The last automatic-app run, so a failed create shows on the console instead of staying in a log.
    const ensure = deps.gatewayEnsure?.status();
    const withError = ensure && (ensure.error || ensure.pendingDelivery.length > 0) ? { ...view, ensureError: ensure.error ?? `token not delivered for: ${ensure.pendingDelivery.join(", ")}` } : view;
    // Info notes (for example "no kube access in this pod") are not errors: they go in their own field.
    return c.json(ensure?.notes && ensure.notes.length > 0 ? { ...withError, ensureNotes: ensure.notes } : withError);
  });
  // Creates the identity and pool apps that are missing (no token in the answer). Safe to repeat.
  app.post("/api/gateway/apps/ensure", async (c) => {
    if (!deps.gatewayEnsure) throw new HttpError(503, "automatic gateway apps are not running");
    const body = (await c.req.json().catch(() => ({}))) as { provider?: unknown; identity?: unknown };
    const scope = { ...(typeof body.provider === "string" ? { provider: body.provider } : {}), ...(typeof body.identity === "string" ? { identity: body.identity } : {}) };
    try {
      return c.json(await deps.gatewayEnsure.run(scope));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(502, e instanceof Error ? e.message.replace(/\s+/g, " ").slice(0, 300) : "gateway apps ensure failed");
    }
  });
  // Creates the pool app `<product>-<provider>` and returns its token ONCE (never logged, stored or written to a Secret).
  app.post("/api/gateway/apps/product", async (c) => {
    // A credential is required in every mode: a same-uid loopback peer or an allowed vhost is not enough to mint a token.
    // Accepted: the console bearer, or the route-scoped credential (dedicated env token, else the gateway admin token).
    const auth = c.req.header("authorization");
    if (!matchesConsoleBearer(auth, guard.token, guard.previousToken) && !matchesRouteToken(auth, await routeToken(c))) throw new HttpError(401, "rejected: this route needs a console or product-app credential");
    const req = parseProductAppRequest(await c.req.json().catch(() => undefined));
    if (!(deps.productApps?.() ?? permittedProducts()).has(req.product)) throw new HttpError(403, `product "${req.product}" is not permitted on this console`);
    return c.json(await (deps.gatewayProductApp ?? ((r) => ensureProductApp(r)))(req), 200, { "cache-control": "no-store" });
  });
  app.put("/api/gateway/apps/:name", async (c) => {
    const patch = gatewayApps.parseGatewayAppPatch(await c.req.json().catch(() => undefined));
    return c.json(await (deps.gatewayApps?.update ?? ((n, p) => gatewayApps.updateGatewayApp(n, p)))(decodeSegment(c.req.param("name")), patch));
  });
  // Metadata only: works on a revoked app too and never changes its state.
  app.patch("/api/gateway/apps/:name/default-project", async (c) => {
    const body = await c.req.json().catch(() => undefined);
    if (!body || typeof body !== "object" || Array.isArray(body) || !("defaultProject" in body)) throw new HttpError(400, "body must be { defaultProject: string | null }");
    const value = (body as { defaultProject: unknown }).defaultProject;
    if (value !== null && typeof value !== "string") throw new HttpError(400, "defaultProject must be a string or null");
    return c.json(await (deps.gatewayApps?.setDefaultProject ?? ((n, v) => gatewayApps.setGatewayAppDefaultProject(n, v)))(decodeSegment(c.req.param("name")), value));
  });
  app.post("/api/gateway/apps/:name/rotate", async (c) =>
    c.json(await (deps.gatewayApps?.rotate ?? ((n) => gatewayApps.rotateGatewayApp(n)))(decodeSegment(c.req.param("name")))),
  );
  app.post("/api/gateway/apps/:name/revoke", async (c) =>
    c.json(await (deps.gatewayApps?.revoke ?? ((n) => gatewayApps.revokeGatewayApp(n)))(decodeSegment(c.req.param("name")))),
  );
  const resetChanged = () => {
    (deps.invalidateLimits ?? invalidateLimitsCache)();
    events.invalidate("limits", "pools-usage");
  };
  // A transport error can leave the outcome unknown. Refresh credits without retrying the spend.
  const observeReset = async <T>(spend: () => Promise<T>): Promise<T> => {
    const result = await spend().catch((error: unknown) => {
      if (!(error instanceof HttpError) || error.status === 502) resetChanged();
      throw error;
    });
    resetChanged();
    return result;
  };

  app.post("/api/limits/claude/:identity/resets/:grant", async (c) => {
    const identity = decodeSegment(c.req.param("identity"));
    const grant = decodeSegment(c.req.param("grant"));
    // The gateway holds the login when configured. Otherwise use the host's login.
    const spend = deps.claudeUseReset ?? (async (i, g) => ((await gatewayApps.gatewayAdminConfig({})) ? ((await useClaudeResetViaGateway(i, g)) as claudeResets.UseResetResult) : claudeResets.useClaudeReset(i, g)));
    return c.json(await observeReset(() => spend(identity, grant)));
  });
  // A confirmed Codex consume has no provider grant id. It is pinned to the named identity in the Gateway store.
  app.post("/api/limits/codex/:identity/resets/use", async (c) => {
    const identity = decodeSegment(c.req.param("identity"));
    const body = await c.req.json().catch(() => undefined) as { redeemRequestId?: unknown } | undefined;
    const requestId = body?.redeemRequestId;
    if (typeof requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) throw new HttpError(400, "a valid reset request ID is required");
    const spend = deps.codexUseReset ?? useCodexResetViaGateway;
    const started = Date.now();
    const line = (extra: Record<string, unknown>) => console.info(JSON.stringify({ identity, requestId, pod: process.env.HOSTNAME ?? "console", ...extra }));
    line({ event: "codex_reset_request" });
    const result = await observeReset(() => spend(identity, requestId)).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      line({ event: "codex_reset_outcome", outcome: "error", code: error instanceof HttpError && error.code ? error.code : `http_${status}`, status, durationMs: Date.now() - started, message: error instanceof Error ? error.message.slice(0, 200) : "reset failed" });
      throw error;
    });
    line({ event: "codex_reset_outcome", outcome: result.result, code: null, status: 200, durationMs: Date.now() - started });
    if (result.reconciliation?.status === "confirmed") void deps.resetExpiryPush?.tickPools?.();
    return c.json(result);
  });
  registerGatewayAutoReset(app, autoReset, {
    read: () => events.read("auto-reset"),
    changed: () => events.invalidate("auto-reset"),
  });
  registerGatewayResetLog(app, portable?.adminDeps ?? deps.gatewayResetLog);
  registerUiPreferences(app, portable?.adminDeps ?? deps.uiPreferences);
  registerTranscriptRoutes(app, portable ? { ...deps.transcripts, strict: true } : deps.transcripts);
  const sharedPricing = !!ha || process.env.AIS_CONSOLE_HA === "1";
  const pricingAdminConfig: NonNullable<GatewayModelsDeps["adminConfig"]> = portable?.adminConfig ?? deps.gatewayModels?.adminConfig ?? (async () => {
    const url = process.env.AIS_GATEWAY_ADMIN_URL?.trim().replace(/\/+$/, "");
    const token = process.env.AIS_GATEWAY_ADMIN_TOKEN?.trim();
    return url && token ? { url, token } : undefined;
  });
  let latestCatalogueModels: ObservedModel[] = [];
  registerGatewayModels(app, {
    ...deps.gatewayModels,
    ...(sharedPricing ? { adminConfig: pricingAdminConfig } : {}),
    ...(portable ? { fetch: deps.gatewayModels?.fetch ?? portable.adminDeps.fetch } : {}),
    onReport: (report) => {
      if (!sharedPricing) latestCatalogueModels = extractCatalogueObservedModels(report);
      deps.gatewayModels?.onReport?.(report);
    },
  });
  registerPricingRoutes(app, {
    ...deps.pricing,
    ...(sharedPricing ? {
      sharedSnapshot: createSharedPricingReader({
        adminConfig: pricingAdminConfig,
        store: deps.gatewayRegistry?.store,
        storeKey: ha ? ha.storeSettings().key.toString("base64") : process.env.AIS_GATEWAY_STORE_KEY,
        fetch: deps.gatewayModels?.fetch,
        zone: ha ? consoleUsageZone(deps.env ?? process.env) : deps.usageZone?.() ?? (process.env.AIS_CONSOLE_USAGE_ZONE?.trim() || "UTC"),
      }),
    } : {}),
    liveUsageModels:
      deps.pricing?.liveUsageModels ??
      (async () => {
        const view = await (deps.gatewayModelUsage ?? (() => loadGatewayModelUsage(GATEWAY_USAGE_WINDOW_DAYS, { zone: usageBucketZone(), timeoutMs: 5_000 })))().catch(
          () => undefined,
        );
        return extractUsageObservedModels(view);
      }),
    liveCatalogueModels: deps.pricing?.liveCatalogueModels ?? (async () => latestCatalogueModels),
  });
  registerVoiceRoutes(app, {
    ...deps.voice,
    env: deps.voice?.env ?? deps.env,
    ha: deps.voice?.ha ?? Boolean(ha),
    ...(portable && !deps.voice?.adminConfig ? { adminConfig: portable.adminConfig } : {}),
  });
  registerGatewayPoolReset(app, portable?.adminDeps ?? deps.gatewayAutoReset, (status) => {
    resetChanged();
    if (status === "confirmed") void deps.resetExpiryPush?.tickPools?.();
  });
  /* ------------------------------ web push -------------------------------- */
  // Loaded on first use: every ais command imports this module, and start-up reads count (sync budgets).
  const pushModule = () => import("./web-push.ts");
  // The PWA subscribes here for reset-expiry reminders (src/server/reset-expiry-push.ts).
  // Endpoints are capability URLs: accepted, never listed back.
  app.get("/api/push", async (c) => {
    const webPush = await pushModule();
    const { publicKey } = await webPush.loadVapid(deps.pushDir);
    const subscriptions = (await webPush.loadSubscriptions(deps.pushDir)).length;
    return c.json({ publicKey, subscriptions, resetExpiry: deps.resetExpiryPush?.status() ?? null });
  });
  app.post("/api/push/subscribe", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as { subscription?: unknown } | undefined;
    const webPush = await pushModule();
    const sub = webPush.parseSubscription(body?.subscription);
    if (!sub) throw new HttpError(400, "invalid push subscription");
    const subscriptions = await webPush.addSubscription(sub, c.req.header("origin") ?? undefined, deps.pushDir);
    return c.json({ ok: true, subscriptions });
  });
  app.post("/api/push/unsubscribe", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as { endpoint?: unknown } | undefined;
    if (typeof body?.endpoint !== "string") throw new HttpError(400, "endpoint required");
    return c.json({ ok: true, removed: await (await pushModule()).removeSubscription(body.endpoint, deps.pushDir) });
  });
  // Sends a test notification to every subscribed browser.
  app.post("/api/push/test", async (c) => {
    const result = await (await pushModule()).sendToAll(
      { title: "AIS Console", body: "Notifications are on for pool usage and reset expiry.", tag: "push-test", url: "/limits" },
      { ...(deps.pushDir ? { dir: deps.pushDir } : {}), ...(deps.pushFetch ? { fetchImpl: deps.pushFetch } : {}) },
    );
    return c.json({ ok: true, ...result });
  });
  // Runs the reset-expiry check now (normally hourly); answers how many reminders went out.
  app.post("/api/push/reset-expiry/check", async (c) => {
    if (!deps.resetExpiryPush) throw new HttpError(503, "reset-expiry push not running");
    const sent = await deps.resetExpiryPush.tick();
    return c.json({ ok: true, sent, status: deps.resetExpiryPush.status() });
  });

  // Pool membership and the gateway ledger by identity; the console page sums these with native usage and limits.
  app.get("/api/pools/usage", async (c) => c.json(await events.read("pools-usage")));
  // Per-project usage. With a gateway admin (a cluster console) it comes from the ledger project rollup; on a host install it comes from the
  // collector's projects.json. Read only: this request never scans anything.
  app.get("/api/usage/projects", async (c) => c.json(await events.read("usage-projects")));
  app.get("/api/usage/projects/sessions", async (c) => {
    const params = new URLSearchParams();
    for (const key of ["project", "from", "to", "zone", "provider", "identity", "offset"]) {
      const value = c.req.query(key);
      if (value !== undefined) params.set(key, value);
    }
    return await loadGatewayProjectSessions(params, portable ? { admin: await portable.adminConfig(), fetch: portable.adminDeps.fetch } : {});
  });
  app.get("/api/usage/projects/retained-sessions", async (c) => {
    // Three sequential 15-second statements share one snapshot. Allow five seconds for transport.
    const got = await adminGet("/usage/projects/retained-sessions", { timeoutMs: 50_000 });
    if (!got.configured || !got.res) throw new HttpError(503, "retained session preview unavailable");
    const view = await got.res.json().catch(() => undefined) as { zone?: string; rows?: unknown[] } | undefined;
    if (!view?.zone || !Array.isArray(view.rows)) throw new HttpError(502, "invalid retained session preview");
    return c.json(view, 200, { "cache-control": "no-store" });
  });
  // Read-only counts that show where unattributed usage comes from (no project names, no secrets). 503 without a gateway database.
  app.get("/api/usage/projects/diagnostics", async (c) => {
    const got = await (deps.gatewayProjectsDiagnostics ?? (() => loadGatewayProjectsDiagnostics()))();
    if (!got.configured) throw new HttpError(503, "project diagnostics need a configured gateway admin");
    if (!got.diagnostics) throw new HttpError(got.outdated ? 503 : 502, got.error ?? "project diagnostics unavailable");
    return c.json(got.diagnostics, 200, { "cache-control": "no-store" });
  });
  // Day rows of the breakdown from the collector's daily rollups. A request reads rollup files only and never scans;
  // an identity with no rollup answers `building` and leaves one marker for the collector.
  const ledgerBodies = new Map<string, import("../cli/usage/breakdown-series.ts").BreakdownSeriesResponse>();
  app.get("/api/usage/breakdown/series", async (c) => {
    const list = (name: string): string[] => (c.req.queries(name) ?? []).flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
    try {
      const origin = (await events.read("usage-breakdown")) as BreakdownSource;
      if (origin.source === "gateway-ledger") {
        const query = {
          identity: list("identity"),
          pool: list("pool"),
          ...(queryValue(c, "tool") ? { tool: queryValue(c, "tool") } : {}),
          ...(queryValue(c, "from") ? { from: queryValue(c, "from") } : {}),
          ...(queryValue(c, "to") ? { to: queryValue(c, "to") } : {}),
          ...(queryValue(c, "detail") === "1" ? { detail: true } : {}),
          ...(queryValue(c, "group") !== undefined ? { group: list("group") as SeriesDimension[] } : {}),
        };
        // A pool filter needs the live pools. A failed load is a 502, never an "unknown pool" answer.
        const [pools, accounts] = await Promise.all([
          list("pool").length > 0
            ? (portable?.usagePools ?? deps.usagePools ?? loadPoolsByProvider)().catch(() => { throw new HttpError(portable ? 503 : 502, "pool list unavailable"); })
            : undefined,
          portable?.breakdownAccounts(),
        ]);
        const consoleZone = portable ? consoleUsageZone(deps.env ?? process.env) : (deps.usageZone ?? usageBucketZone)();
        const etag = ledgerEtag(origin.rev, query, pools, consoleZone, accounts);
        c.header("ETag", etag);
        c.header("Cache-Control", "no-cache");
        const sent = c.req.header("If-None-Match");
        if (sent !== undefined && sent.split(",").some((candidate) => candidate.trim().replace(/^W\//u, "") === etag)) return c.body(null, 304);
        const kept = ledgerBodies.get(etag);
        if (kept) return c.json(kept);
        // Reads only the requested range, with apps summed. A bad query is a 400 before any read.
        normalizeBreakdownSeriesQuery(query, { allowAnyTool: true });
        const rows = await (portable?.breakdownDaily ?? deps.gatewayToolsDaily ?? ((q: GatewayToolsQuery) => loadGatewayToolsDaily(q)))({ ...(query.from ? { from: query.from } : {}), ...(query.to ? { to: query.to } : {}) });
        if (rows.error || !rows.view) throw new HttpError(rows.outdated ? 503 : 502, `gateway tool rollup unavailable: ${rows.error ?? "empty answer"}`);
        const body = buildLedgerSeries(query, rows.view, { ...(pools ? { pools } : {}), consoleZone, ...(accounts ? { accounts } : {}) });
        ledgerBodies.set(etag, body);
        if (ledgerBodies.size > 16) ledgerBodies.delete(ledgerBodies.keys().next().value!);
        return c.json(body);
      }
      const result = await readBreakdownSeries({
        identity: list("identity"),
        pool: list("pool"),
        ...(queryValue(c, "tool") ? { tool: queryValue(c, "tool") } : {}),
        ...(queryValue(c, "from") ? { from: queryValue(c, "from") } : {}),
        ...(queryValue(c, "to") ? { to: queryValue(c, "to") } : {}),
        ...(queryValue(c, "detail") === "1" ? { detail: true } : {}),
        ...(queryValue(c, "group") !== undefined ? { group: list("group") as SeriesDimension[] } : {}),
      }, { ...(deps.breakdownRollupRoot ? { root: deps.breakdownRollupRoot } : {}), ...deps.breakdownSeries }, c.req.header("If-None-Match"));
      c.header("ETag", result.etag);
      c.header("Cache-Control", "no-cache");
      if (!result.body) return c.body(null, 304);
      return c.json(result.body);
    } catch (error) {
      if (error instanceof BreakdownSeriesError) throw new HttpError(error.status, error.message);
      throw error;
    }
  });

  /* -------------------------------- sessions ------------------------------- */

  // A cluster console (`sessionsSourceOf` = "store") never scans host folders: the routes below answer from the transcript
  // archive within seconds. A host install keeps the file readers.
  const fromStore = (): boolean => !!portable || sessionsSourceOf(deps.sessionsEnv) === "store";

  // Agent sessions of every node, from the gateway session ledger (active and historical). The console's own folders
  // cannot list them: agent pods write their transcripts on their own nodes.
  app.get("/api/sessions/gateway", async (c) => {
    const providers = parseQueryList(queryValue(c, "provider"));
    const identities = parseQueryList(queryValue(c, "identity"));
    return c.json(await (portable?.sessions ?? deps.gatewaySessions ?? defaultGatewaySessions)({
      days: numberQuery(c, "days", SESSION_LIST_DEFAULT_DAYS),
      active: queryValue(c, "active") === "1",
      ...(providers.length > 0 ? { providers } : {}),
      ...(identities.length > 0 ? { identities } : {}),
    }));
  });

  // Session trees (what spawned which agent) and normalized transcripts.
  // Both stream-parse session JSONL/SQLite, so both run in the isolated
  // scan child like every other heavy local read. docs/API.md carries the
  // exact DTO contract for both.
  app.get("/api/sessions/tree", async (c) => {
    if (fromStore()) {
      return c.json(await storeTree(deps.transcripts ?? {}, {
        ...(queryValue(c, "tool") ? { tool: queryValue(c, "tool") } : {}),
        ...(queryValue(c, "identity") ? { identity: queryValue(c, "identity") } : {}),
        ...(portable ? { strict: true } : {}),
        days: Math.min(3650, Math.max(1, numberQuery(c, "days", 30))),
        active: queryValue(c, "active") === "1",
      }), 200, { "cache-control": "no-store" });
    }
    const result = await (deps.sessionScan ?? runScanIsolated)("tree", {
      ...(queryValue(c, "tool") ? { tool: queryValue(c, "tool") } : {}),
      ...(queryValue(c, "identity") ? { identity: queryValue(c, "identity") } : {}),
      days: numberQuery(c, "days", 30),
      active: queryValue(c, "active") === "1",
    }, 120_000);
    if (!result.ok) throw new HttpError(scanFailureStatus(result.status, result.error), result.error ?? "session tree scan failed");
    return c.json(result.payload);
  });

  app.get("/api/sessions/transcript", async (c) => {
    if (fromStore()) {
      const tail = Math.min(2000, Math.max(1, numberQuery(c, "tail", 500)));
      return c.json(await storeTranscript(deps.transcripts ?? {}, {
        tool: requireString(queryValue(c, "tool") ?? "", "tool"),
        identity: requireString(queryValue(c, "identity") ?? "", "identity"),
        id: requireString(queryValue(c, "id") ?? "", "id"),
        tail,
      }), 200, { "cache-control": "no-store" });
    }
    const result = await (deps.sessionScan ?? runScanIsolated)("transcript", {
      tool: requireString(queryValue(c, "tool") ?? "", "tool"),
      identity: requireString(queryValue(c, "identity") ?? "", "identity"),
      id: requireString(queryValue(c, "id") ?? "", "id"),
      tail: numberQuery(c, "tail", 500),
    }, 30_000);
    // A name that no registry holds is a missing session, not a server fault.
    if (!result.ok) throw new HttpError(scanFailureStatus(result.status, result.error), result.error ?? "transcript read failed");
    if (result.payload === null || (result.payload as { transcript?: unknown })?.transcript == null) {
      throw new HttpError(404, "session not found");
    }
    return c.json(result.payload);
  });

  /* ---------------------------------- auth --------------------------------- */

  app.get("/api/auth", async (c) => {
    if (portable) return c.json(await portable.auth());
    const status = await authApi.authStatus(deps.authConfigs ?? Object.values(TOOL_CONFIGS), await freshRefreshStatus(deps.authRefresh), deps.gatewayRenewal, gw);
    const gemini = await deps.geminiLogins?.authEntries(deps.gatewayRegistry) ?? [];
    // SubQ API keys are not a tool config either: one row per identity of the SubQ registry. A read problem leaves them out.
    const subq = await (deps.subqAuthEntries?.() ?? ((await gatewayMode()) ? gatewaySubqAuthEntries(gw) : subqAuthEntries())).catch(() => []);
    // Bedrock keys live in the gateway store (gateway mode): write-only, so a row shows the region and a fingerprint only.
    const bedrock = await (deps.bedrockAuthEntries?.() ?? ((await gatewayMode()) ? gatewayBedrockAuthEntries(gw) : Promise.resolve([]))).catch(() => []);
    // Grok Build keys live in the gateway store (gateway mode): write-only, so a row shows a fingerprint only.
    const grokbuild = await (deps.grokbuildAuthEntries?.() ?? ((await gatewayMode()) ? gatewayGrokbuildAuthEntries(gw) : Promise.resolve([]))).catch(() => []);
    return c.json({ ...status, entries: [...status.entries, ...gemini, ...subq, ...bedrock, ...grokbuild] });
  });

  // SubQ (API key, no CLI): write-only. The key becomes an encrypted row of the gateway store and is never echoed. SubQ exists in gateway
  // mode only: a console without the gateway store has nowhere to keep a SubQ identity.
  app.post("/api/auth/subq-key", async (c) => {
    const body = (await c.req.json().catch(() => {
      throw new HttpError(400, "request body must be valid JSON");
    })) as { identity?: unknown; apiKey?: unknown } | null;
    if (!body || typeof body !== "object") throw new HttpError(400, "request body must be a JSON object");
    const identity = requireString(body.identity, "identity");
    if (!(await gatewayMode())) throw new HttpError(409, "SubQ keys are kept in the gateway credential store: this console is not in gateway mode");
    const written = await gatewayWriteSubqKey(identity, typeof body.apiKey === "string" ? body.apiKey : "", gw);
    // A stored key makes the account's gateway apps due (t3-subq-<identity>, agents-subq). A failure shows in the app list, never here.
    deps.gatewayEnsure?.trigger({ provider: "subq", identity });
    return c.json(written);
  });

  app.post("/api/auth/zai-key", async (c) => {
    const body = await c.req.json();
    const tool = requireOneOf(body.tool, ["zai"] as const, "tool");
    const identity = requireString(body.identity, "identity");
    // Gateway mode: the key becomes a row of the PostgreSQL store; a store that fails is an error, never a key left on this disk.
    const written = (await gatewayMode())
      ? await gatewayWriteZaiKey(identity, String(body.apiKey ?? ""), gw)
      : await authApi.writeProviderKey(tool, identity, String(body.apiKey ?? ""));
    deps.gatewayEnsure?.trigger({ provider: "zai", identity });
    return c.json(written);
  });

  // Bedrock API key and region, write-only. Gateway mode only: a key never lands on this console's disk, so a console without the gateway
  // store refuses the call. The answer holds the region and a fingerprint, never the key.
  app.post("/api/auth/bedrock-key", async (c) => {
    const body = await c.req.json().catch(() => undefined);
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(400, "body must be a JSON object");
    const identity = requireString(body.identity, "identity");
    if (!(await gatewayMode())) throw new HttpError(503, "Bedrock keys are stored in the gateway store only, and this console has none configured");
    const written = await gatewayWriteBedrockKey(identity, body.apiKey, body.region, gw);
    deps.gatewayEnsure?.trigger({ provider: "bedrock", identity });
    return c.json(written);
  });

  // Grok Build (T3 cursor driver) API key, write-only. Gateway mode only: a key never lands on this console's disk.
  app.post("/api/auth/grokbuild-key", async (c) => {
    const body = await c.req.json().catch(() => undefined);
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(400, "body must be a JSON object");
    const identity = requireString(body.identity, "identity");
    if (!(await gatewayMode())) throw new HttpError(503, "Grok Build keys are stored in the gateway store only, and this console has none configured");
    const written = await gatewayWriteGrokbuildKey(identity, body.apiKey, { email: body.email, apiKeyExpiresAtMs: body.apiKeyExpiresAtMs }, gw);
    deps.gatewayEnsure?.trigger({ provider: "grokbuild", identity });
    return c.json(written);
  });

  app.post("/api/auth/kimi-refresh", async (c) => {
    const body = await c.req.json();
    const identity = requireString(body.identity, "identity");
    // The refresh rotates the token and would write the new one to this disk. In gateway mode the gateway renews it from the store.
    if (await gatewayMode()) refuseConsoleRefresh("kimi", identity);
    return c.json(await authApi.refreshKimiToken(identity));
  });

  // Login flows: starts the real CLI's own login with piped stdio (or a
  // script-allocated PTY), surfaces the auth URL, and tracks status. A tool
  // without a managed flow (or a host with no PTY support) degrades to the
  // terminal-handoff spawn. See docs/API.md.
  app.post("/api/auth/login", async (c) => {
    const body = await c.req.json();
    const toolName = requireString(body.tool, "tool");
    if (toolName === "gemini") {
      if (!deps.geminiLogins) throw new HttpError(503, "Google One AI sign-in is not running");
      const redirectUri = body.redirectToConsole === true ? consoleLoopbackCallbackUrl(c.req.header("Host"), deps.port) : undefined;
      let route: "antigravity" | "google-ai-plan" | undefined;
      if (body.route !== undefined) {
        if (body.route !== "antigravity" && body.route !== "google-ai-plan") {
          throw new HttpError(400, 'invalid Gemini route; expected "antigravity" or "google-ai-plan"');
        }
        route = body.route;
      }
      const opts = redirectUri || route ? { ...(redirectUri ? { redirectUri } : {}), ...(route ? { route } : {}) } : undefined;
      return c.json({ kind: "managed", flow: await deps.geminiLogins.start(requireString(body.identity, "identity"), opts, deps.gatewayRegistry) });
    }
    if (!(toolName in TOOL_CONFIGS)) throw new HttpError(404, `unknown tool "${toolName}"`);
    return c.json(
      await authApi.startLogin(toolName as ToolConfig["toolName"], requireString(body.identity, "identity"), deps.loginFlows, { terminalHandoff: !(await gatewayMode()) }),
    );
  });

  app.get("/api/auth/flows", (c) => c.json({ flows: [...(deps.loginFlows?.list() ?? []), ...(deps.geminiLogins?.list() ?? [])] }));

  app.get("/api/auth/flows/:id", (c) => {
    if (deps.geminiLogins?.has(c.req.param("id"))) return c.json(deps.geminiLogins.get(c.req.param("id")));
    if (!deps.loginFlows) throw new HttpError(503, "login flows are not running");
    return c.json(deps.loginFlows.get(c.req.param("id")));
  });

  app.post("/api/auth/flows/:id/submit", async (c) => {
    const body = await c.req.json();
    if (deps.geminiLogins?.has(c.req.param("id"))) return c.json(await deps.geminiLogins.submit(c.req.param("id"), requireString(body.code, "code")));
    if (!deps.loginFlows) throw new HttpError(503, "login flows are not running");
    return c.json(await deps.loginFlows.submit(c.req.param("id"), requireString(body.code, "code")));
  });

  app.post("/api/auth/flows/:id/cancel", (c) => {
    if (deps.geminiLogins?.has(c.req.param("id"))) return c.json(deps.geminiLogins.cancel(c.req.param("id")));
    if (!deps.loginFlows) throw new HttpError(503, "login flows are not running");
    return c.json(deps.loginFlows.cancel(c.req.param("id")));
  });

  /* ----------------------- credential refresh scheduler -------------------- */

  app.get("/api/auth/refresh", async (c) => {
    if (portable) {
      const [gateway, pools] = await Promise.all([portable.renewal(), portable.poolKeys()]);
      return c.json({ results: [], gateway, rows: buildRenewalRows([], gateway, pools), hostAvailable: false });
    }
    const [results, gateway, pools] = await Promise.all([
      freshRefreshStatus(deps.authRefresh),
      (deps.gatewayRenewal ?? (() => loadGatewayRenewal()))(),
      (deps.poolKeys ?? registryPoolKeys)().catch(() => new Set<string>()),
    ]);
    return c.json({ results, gateway, rows: buildRenewalRows(results, gateway, pools) });
  });

  app.get("/api/auth/refresh-attempts", async (c) => {
    const provider = queryValue(c, "provider")?.trim() || undefined;
    const identity = queryValue(c, "identity")?.trim() || undefined;
    const rawLimit = queryValue(c, "limit");
    let limit: number | undefined;
    if (rawLimit !== undefined && rawLimit !== "") {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) throw new HttpError(400, "limit must be a whole number from 1 to 200");
      limit = parsed;
    }
    const query: RefreshAttemptQuery = { ...(provider ? { provider } : {}), ...(identity ? { identity } : {}), ...(limit !== undefined ? { limit } : {}) };
    const result = await (deps.gatewayRefreshAttempts ?? ((q) => loadGatewayRefreshAttempts(q)))(query);
    return c.json(result);
  });

  app.post("/api/auth/refresh", async (c) => {
    if (!deps.authRefresh) return c.json({ error: "refresh scheduler not running" }, 503);
    const body = await c.req.json();
    const tool = requireString(body.tool, "tool");
    // A refresh writes the new grant to this disk (and forks a rotating refresh token). In gateway mode the gateway renews from the store.
    if (await gatewayMode()) refuseConsoleRefresh(tool, requireString(body.identity, "identity"));
    const ok = await deps.authRefresh.refreshNow(tool, requireString(body.identity, "identity"));
    const status = deps.authRefresh.status().find((entry) => entry.tool === tool && entry.identity === body.identity);
    return c.json({ ok, status });
  });

  /* ------------------------------- permissions ----------------------------- */

  app.get("/api/permissions", async (c) => {
    const refresh = queryValue(c, "refresh");
    return c.json(await buildPermissions({ refresh: refresh === "1" || refresh === "true" }));
  });

  /* ---------------------------------- files -------------------------------- */

  app.get("/api/files/roots", async (c) => c.json({ roots: await filesApi.listRoots() }));

  app.get("/api/files/tree", async (c) => {
    const root = requireString(queryValue(c, "root") ?? "", "root");
    return c.json(await filesApi.tree(root, queryValue(c, "path")));
  });

  app.get("/api/files/file", async (c) => {
    const root = requireString(queryValue(c, "root") ?? "", "root");
    const path = requireString(queryValue(c, "path"), "path");
    return c.json(await filesApi.readTextFile(root, path));
  });

  app.put("/api/files/file", async (c) => {
    const body = await c.req.json();
    const root = requireString(body.root, "root");
    const path = requireString(body.path, "path");
    const content = typeof body.content === "string" ? body.content : "";
    return c.json(await filesApi.writeTextFile(root, path, content));
  });

  app.post("/api/files/backup", async (c) => {
    const repoPath = await runBackup();
    return c.json({ ok: true, repoPath });
  });

  /* ------------------------- static WebUI (apps/web) ----------------------- */

  mountStatic(app, deps.distDir);

  return app;
}

/** Serves the built WebUI when dist exists. Hand-rolled rather than
 * hono/bun's serveStatic so behaviour is identical regardless of cwd: any
 * non-/api GET maps to a file inside distDir (path-normalised, escapes
 * rejected), falling back to index.html for SPA deep links. */
function mountStatic(app: Hono, distDir: string | undefined): void {
  if (!distDir) return;
  const distReal = resolve(distDir);

  const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".map": "application/json",
  };

  app.get("*", async (c) => {
    const url = new URL(c.req.url);
    if (url.pathname.startsWith("/api/")) return c.notFound();
    const rel = url.pathname.replace(/^\/+/, "");
    let filePath = normalize(join(distReal, rel));
    if (!filePath.startsWith(distReal)) return c.notFound();
    try {
      const info = await stat(filePath);
      if (info.isDirectory()) filePath = join(filePath, "index.html");
      // Only Vite's content-hashed bundle under /assets/ is immutable.
      // Everything else keeps a fixed name and must revalidate: index.html
      // names the hashed bundle (a stale shell keeps users on an old UI),
      // and the PWA files (sw.js, manifest, icons) must pick up new releases.
      const hashed = relative(distReal, filePath).startsWith(`assets${sep}`);
      return c.body(Bun.file(filePath).stream(), 200, {
        "Content-Type": MIME[extname(filePath)] ?? "application/octet-stream",
        "Cache-Control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
      });
    } catch {
      // SPA deep link: fall back to the shell.
      const index = join(distReal, "index.html");
      return c.body(Bun.file(index).stream(), 200, {
        "Content-Type": MIME[".html"],
        "Cache-Control": "no-cache",
      });
    }
  });
}

function safeBinary(name: ToolConfig["realBinaryName"] | string): string | null {
  try {
    const found = Bun.which(name) ?? resolveRealBinary(name as never);
    return found || null;
  } catch {
    return null;
  }
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new HttpError(400, `"${field}" is required`);
  return value;
}

function requireOneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  const str = requireString(value, field);
  if (!(allowed as readonly string[]).includes(str)) {
    throw new HttpError(400, `"${field}" must be one of: ${allowed.join(", ")}`);
  }
  return str as T;
}

function queryValue(c: { req: { query(name: string): string | undefined } }, name: string): string | undefined {
  const value = c.req.query(name);
  return value === undefined || value === "" ? undefined : value;
}

function numberQuery(c: { req: { query(name: string): string | undefined } }, name: string, fallback: number): number {
  const raw = queryValue(c, name);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// Re-exported for serve.ts/tests that want to probe the dist dir without
// duplicating the stat dance.
export async function distDirExists(path: string): Promise<boolean> {
  try {
    return (await stat(resolve(path))).isDirectory();
  } catch {
    return false;
  }
}

/** Adds the account (email, label, shared-account list) to every limits row. A failed read leaves the payload unchanged. */
async function withRowAccounts(payload: unknown): Promise<unknown> {
  try {
    const results = (payload as { results?: unknown } | undefined)?.results;
    if (!Array.isArray(results)) return payload;
    const accounts = await collectAccounts(await loadAll());
    return {
      ...(payload as object),
      results: results.map((row: { toolName?: string; identity?: { name?: string } }) => {
        const account = row?.toolName && row.identity?.name ? accounts.get(accountKey(row.toolName, row.identity.name)) : undefined;
        return account ? { ...row, account } : row;
      }),
    };
  } catch {
    return payload;
  }
}
