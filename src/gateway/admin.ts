import { PROJECT_REPORT_MAX_DAYS, validProjectReportDates } from "./project-report-dates.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { AppRevokedError, revokedMessage, type GatewayStore } from "./store.ts";
import { registerBrowserAdmin } from "./browser/admin.ts";
import { registerDeviceAdmin, type DeviceAdminDeps } from "./device/admin.ts";
import { registerStoreAdmin, type StoreAdminDeps } from "./admin-store.ts";
import { T3_QUOTA_PATH, registerT3QuotaAdmin } from "./admin-t3-quota.ts";
import { registerAgyTelemetryAdmin } from "./admin-agy-telemetry.ts";
import { AGY_TELEMETRY_QUOTA_PATH, AGY_TELEMETRY_USAGE_PATH } from "./agy-telemetry.ts";
import { registerFavouritesAdmin } from "./admin-favourites.ts";
import { registerUiPreferencesAdmin, type UiPreferencesKv } from "./admin-ui-preferences.ts";
import { registerConsoleJobsAdmin } from "./admin-console-jobs.ts";
import type { ConsoleJobStore } from "./console-jobs.ts";
import { registerSessionsAdmin, type SessionsAdminDeps } from "./admin-sessions.ts";
import { registerSessionsRestore, type SessionsRestoreDeps } from "./admin-sessions-restore.ts";
import { favouritesToken } from "./favourites-token.ts";
import { instanceAppToken, instanceTokenExpiry, instanceTokenWindow, instancesToken } from "./instances-token.ts";
import { instanceIdsForApp } from "../t3/instances/plan.ts";
import type { FavouritesService } from "./chat/favourites.ts";
import type { GatewayMetrics } from "./metrics.ts";
import type { LoginRenewal } from "./renewal.ts";
import { fpPrefix8, type RefreshAttemptDto, type RefreshAttemptQuery } from "./refresh-guard.ts";
import { adapterFor } from "./providers/index.ts";
import { generateToken, INSTANCE_PREFIX_MARK, isInstancePrefix } from "./tokens.ts";
import { foldSessionUsage, sessionUsageTotals, validSessionText } from "./session-usage.ts";
import { bodyHasNoSessionLimit, redactUsageBody } from "../identities/claude-usage-api.ts";
import type { PoolUsage } from "../identities/pool/adapter.ts";
import { validProjectLabel } from "../shared/project-label.ts";
import { CONSUMER_PATTERN, GATEWAY_PROVIDERS, GEMINI_POOL_ROUTES, appConsumer, consumerOf, type ApiStyle, type GatewayApp, type GatewayProvider, type GeminiPoolRoute, type IdentityUsageRow, type TokenRecord, type UsageHistoryRow } from "./types.ts";
import { TOKSCALE_TIME_ZONE_NAMES } from "../cli/usage/tokscale-zones.ts";
import { CONCURRENCY_SAMPLE_RETENTION_MS, computePeakConcurrencySeries, parseConcurrencyParams } from "./concurrency.ts";
import { USAGE_READER_PROVIDERS } from "./usage-source.ts";
import { registerPoolResetAdmin, type PoolResetAdmin } from "./admin-pool-reset.ts";
import type { AutoResetStore } from "./auto-reset-store.ts";
import type { AutoResetPool } from "./auto-reset.ts";
import { isEntryId, ModelsCheckTimeoutError, type ModelsCheckFilter, type ModelsCheckReport } from "./models-check.ts";
import { SwapLockError } from "../identities/claude-swap-lock.ts";
import { GatewayCredentialError } from "./credentials.ts";
import { claudeManualOutcome, codexResultOutcome, failureOutcome, parseResetLogQuery, resetActor, type ResetLogger, type ResetLogStore } from "./reset-log.ts";
import {
  AUTO_RESET_PATH, AUTO_RESET_PROVIDERS, AUTO_RESET_UNSUPPORTED, AUTO_RESET_UNSUPPORTED_REASON, isAutoResetProvider,
  type AutoResetLastClaim, type AutoResetPoolStatus, type AutoResetProvider, type AutoResetProviderView, type AutoResetUnsupportedProvider,
  type AutoResetUnsupportedView, type AutoResetView,
} from "./auto-reset-view.ts";

export const DEFAULT_OVERLAP_MS = 24 * 3600_000;
const MAX_OVERLAP_HOURS = 24 * 30;
const MAX_USAGE_DAYS = 90;
/** Sessions that `GET /usage/sessions` lists at most (newest first); `truncated` and `totals` tell a client about the rest. */
const MAX_SESSION_ROWS = 1000;

const PROVIDERS: readonly GatewayProvider[] = GATEWAY_PROVIDERS;
/** Managed providers checked by GET /limits. Providers without a usage reader do not replace host data. Gemini reads its quota summary from Google. */
export const LIMITS_PROVIDERS: readonly GatewayProvider[] = ["claude", "codex", "kimi", "grok", "zai", "opencode", "gemini"];
/** Providers with a Gateway usage reader. Other providers must not replace host-derived rows with empty Gateway data. */
const STYLES: readonly ApiStyle[] = ["anthropic", "openai", "gemini", "cursor"];
/** Paths the proxy port answers itself; an app of this name could never be reached. */
const RESERVED_NAMES = new Set(["healthz", "readyz", "metrics", "browser", "api", "pair", "device", "_grokbuild"]);
/** A DNS-1123 label: the name becomes a URL path segment and may become a Kubernetes label. */
const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** Providers that speak one API style only; the others (kimi, zai, bedrock) offer both. */
const FIXED_STYLE: Partial<Record<GatewayProvider, ApiStyle>> = { claude: "anthropic", codex: "openai", grok: "openai", opencode: "openai", gemini: "gemini", grokbuild: "cursor" };
/** Dedicated AIS Voice gateway apps allowed to mint instance tokens via POST /apps/:name/instance-token. */
const DEDICATED_VOICE_APP_PROVIDERS: Readonly<Record<string, GatewayProvider>> = {
  "ais-voice-grok": "grok",
  "ais-voice-gemini": "gemini",
  "ais-voice-codex": "codex",
  "ais-voice-claude": "claude",
  "ais-voice-personaplex": "basalt",
};

function isDedicatedVoiceApp(app: Pick<GatewayApp, "name" | "provider" | "state" | "target">): boolean {
  return (
    app.state === "active" &&
    app.target.kind === "pool" &&
    Object.hasOwn(DEDICATED_VOICE_APP_PROVIDERS, app.name) &&
    DEDICATED_VOICE_APP_PROVIDERS[app.name] === app.provider
  );
}

export type IdentityState = "ok" | "missing" | "retired" | "pool";

export interface AdminDeps {
  /** Writes go here (the replica's cached store, so its own cache updates at once). */
  store: GatewayStore;
  /** Reads behind every decision or answer. Defaults to `store`; the gateway passes the uncached database store, so a stale replica cache never decides. */
  readStore?: GatewayStore;
  /** Durable KV behind GET and PATCH /ui-preferences (admin-ui-preferences.ts). Absent: the routes keep the preferences in memory only. */
  uiPreferencesKv?: UiPreferencesKv;
  adminToken: string;
  now(): Date;
  /** The IANA zone the daily tool rollup cuts its days in (default UTC). Must equal the zone the console reads the usage cube in. */
  toolsZone?: string;
  /** Most sessions `GET /usage/sessions` lists (default 1000). Tests lower it. */
  maxSessionRows?: number;
  overlapMs?: number;
  /** The login route of a gemini identity (read-only, never refreshes). Lists `route` on gemini pin apps; absent: no route is listed. */
  geminiRouteOf?(identity: string): Promise<GeminiPoolRoute | undefined>;
  /** Looks an identity up in the AIS registry. When absent, identities are not checked. */
  identityState?(provider: GatewayProvider, identity: string): Promise<IdentityState>;
  browserPoolMembers?(pool: string, provider?: string): Promise<string[] | undefined>;
  browserIdentityExists?(identity: string, provider?: string): Promise<string | undefined>;
  browserHub?: { revoke(binding: string): void };
  /** Closes the chats of a revoked binding (side-panel chat). Absent when chat is off. */
  onBindingRevoked?(binding: string, before?: number): Promise<void>;
  /** Who renews each gateway login and when (GET /logins/renewal); absent when the gateway has no refresh journal. */
  renewal?(): Promise<LoginRenewal[]>;
  /** Read-only recent refresh attempts (GET /logins/refresh-attempts); absent when the gateway has no refresh backend. */
  refreshAttempts?(query: RefreshAttemptQuery): Promise<RefreshAttemptDto[]>;
  /** The credential store behind the host sync routes (/store/*, admin-store.ts); absent when the gateway has no credential store. */
  storeAdmin?: StoreAdminDeps;
  /** The starred models behind GET and POST /favourites (admin-favourites.ts). Read at each call: it is undefined until the chat stack is up. */
  favourites?(): FavouritesService | undefined;
  metrics?: Pick<GatewayMetrics, "favourite" | "sessionsError" | "sessionsRestoreRequest" | "devicePair" | "jobRun" | "jobSuccess" | "consoleJobError"> & Partial<Pick<GatewayMetrics, "request">>;
  /**
   * Optional scoped bearer token for out-of-band `agy` telemetry & quota snapshot ingest
   * (`POST /telemetry/agy/usage`, `POST /telemetry/agy/quota`). Opens those two routes only.
   */
  agyTelemetryToken?: string;
  /** Stores a low-frequency `agy usage --json` quota snapshot into the shared Gemini usage readings store. */
  publishAgyQuota?(identity: string, reading: PoolUsage, observedAtMs: number): Promise<void>;
  /** Gemini identities that have a stored out-of-band quota snapshot in `usage_readings` (surfaced in `GET /limits` and `GET /t3/quota`). */
  reportedGeminiIdentities?(): Promise<string[]>;
  /** Device pairing (src/gateway/device/admin.ts): the proxy URL that goes into a grant, the LAN policy and test hooks. Absent fields use the environment. */
  devicePair?: Pick<DeviceAdminDeps, "proxyUrl" | "lanPolicy" | "fetch">;
  /**
   * The t3-instances scope (instances-token.ts): a derived read-only token that lists apps in a reduced view and hands out one
   * derived app token per active app. `namespaces` limits which apps get a token. Absent: the scope is off. `log` gets one JSON line per token read.
   */
  instances?: { namespaces: readonly string[]; log(line: string): void };
  /** One JSON line per Codex reset request and outcome (codex_reset_request, codex_reset_outcome). Absent: console.info. */
  resetEventLog?(line: string): void;
  /**
   * The session ingest routes (admin-sessions.ts, `/sessions/v1/*`). Absent: the feature is off and the routes answer 404.
   * `token` is the ingest token (AIS_GATEWAY_SESSIONS_TOKEN). It opens these routes and no other.
   */
  sessions?: SessionsAdminDeps & { token: string };
  /**
   * The session restore routes (admin-sessions-restore.ts, `GET /sessions/v1/restore` and `/sessions/v1/restore/part`). Absent: the
   * routes answer 404. `token` is the restore token (AIS_GATEWAY_SESSIONS_RESTORE_TOKEN). It opens these two routes and no other.
   */
  sessionsRestore?: SessionsRestoreDeps & { token: string };
  /** One identity's cached subscription usage (GET /limits); absent when the gateway has no usage source. */
  usageFor?(provider: GatewayProvider, identity: string): Promise<PoolUsage | undefined>;
  /**
   * Forces one account-scoped, read-only usage refresh for an explicit limits recheck. Answers false when no read ran because the
   * identity was read a moment ago or a read was already in flight (the recent reading stands). No answer counts as a read.
   */
  refreshUsageFor?(provider: GatewayProvider, identity: string): Promise<boolean | void>;
  /** Test hooks: the longest one read and the longest a whole manual refresh may take. */
  freshReadMs?: number;
  freshBudgetMs?: number;
  /** Whether the stored login of one identity is dead (the provider refused its refresh token): only a new sign-in helps. */
  loginRevokedFor?(provider: GatewayProvider, identity: string): Promise<boolean>;
  /** Why the newest usage read of one identity failed, or undefined when it worked (GET /limits shows it on a cached row). */
  usageFailureFor?(provider: GatewayProvider, identity: string): Promise<{ error: string; at: string } | undefined>;
  /** The holds that stand now for one identity (Gemini: a rate or quota hold of the member, a model with no capacity). GET /limits shows them on the row. */
  holdsFor?(provider: GatewayProvider, identity: string): Promise<LimitHoldRow[]>;
  /** Expires the cached Codex reset credits of one identity, so the next read asks OpenAI. A failed read keeps the last known credits. */
  refreshResetCreditsFor?(identity: string): Promise<void>;
  /** Codex reset credits for one managed identity. Undefined means the provider read failed. */
  resetCreditsFor?(identity: string): Promise<import("../cli/limits/types.ts").ManualResetInfo | undefined>;
  /** The cached Codex reset credits now (marked stale), with no read. A row uses them when its credit read is not done in time. */
  cachedResetCreditsFor?(identity: string): import("../cli/limits/types.ts").ManualResetInfo | undefined;
  /** The member accounts of every swap pool of one provider (GET /limits). */
  poolMembers?(provider: GatewayProvider): Promise<string[]>;
  /** Resolves an alias to the identity's canonical name (GET /limits). */
  canonical?(provider: GatewayProvider, identity: string): Promise<string>;
  /** Spends one Claude reset grant of a managed identity with the store's member credential (POST /limits/claude/:identity/resets/:grant); absent when the gateway cannot. Throws an error with a numeric `status` and a short message to refuse. */
  spendReset?(identity: string, grantId: string): Promise<unknown>;
  /** Spends one Codex reset on the named member and invalidates shared reset and usage reads. */
  spendCodexReset?(identity: string, redeemRequestId: string, signal?: AbortSignal): Promise<unknown>;
  poolReset?: PoolResetAdmin;
  /** Writes one reset log row for each manual reset (reset-log.ts). Absent: the routes write no row. */
  resetLog?: ResetLogger;
  /** Reads the reset log (GET /reset-log). Absent: the route answers 404. */
  resetLogStore?: ResetLogStore;
  autoReset?: { store: AutoResetStore; pools: (provider: AutoResetProvider) => Promise<AutoResetPool[]> };
  /** Console job leases and run reports (/console-jobs). Absent: the routes answer 404. */
  consoleJobs?: ConsoleJobStore;
  /** The model list check (GET /models-check, models-check.ts). Absent: the route answers 404. */
  modelsCheck?(filter: ModelsCheckFilter, signal: AbortSignal): Promise<ModelsCheckReport>;
}

/** Longest one provider read of a manual refresh may take. The console waits 40 s for a whole refresh, so a slow read must not use it all. */
const FRESH_READ_MS = 12_000;
/** How many identities one manual refresh reads at the same time. */
const FRESH_PARALLEL = 8;
/** Longest a whole manual refresh waits. Reads still running then go on in the background and the answer holds the cached rows. */
const FRESH_BUDGET_MS = 25_000;
/** The least time the row phase keeps, so a row whose credits are cached in memory still answers when the reads used the budget. */
const ROW_PHASE_FLOOR_MS = 250;

/** One GET /limits row: a managed identity plus the usage source's reading of it (no reading yet: unavailable). */
/** A hold on a row of GET /limits. `until` is ISO. `reason` is a Google reason code or a short slug, never the upstream's message text. */
export interface LimitHoldRow {
  kind: "rate" | "quota" | "model_capacity";
  until: string;
  reason: string;
  model?: string;
  /** Quota holds: the model family that has no quota; the other families of the member still serve. */
  family?: string;
  /** The gateway replica (pod) that set this hold. Holds live in the memory of one replica, so a different replica may not show it. */
  replica?: string;
}

/** The ledger days a Gemini limits row reports. */
export const GEMINI_LEDGER_DAYS = 7;
/** How long one ledger read stands before the next answer reads again. */
export const GEMINI_LEDGER_TTL_MS = 60_000;

/** One login's gateway traffic over a window. `error` says the ledger could not be read; `no-activity` says the gateway served no request. */
export interface LimitLedgerRow {
  status: "ok" | "no-activity" | "error";
  since: string;
  until: string;
  days: number;
  requests?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  error?: string;
}

/** An identity that `GET /limits` reads, with its pool membership. */
type LimitIdentity = { provider: GatewayProvider; identity: string; poolMember: boolean };

export type AdminLimitRow = { provider: GatewayProvider; identity: string } & Omit<PoolUsage, "capturedAt"> & { capturedAt?: string; noSessionLimit?: true; loginRevoked?: true; holds?: LimitHoldRow[]; /** Gemini: this login's own gateway traffic over the ledger window. Usage, never a quota. */ ledger?: LimitLedgerRow; /** True when the identity is a canonical pool member, false when only an active pinned app lists it. */ poolMember?: boolean };

/** Constant-time comparison: both sides are hashed first so lengths never leak. */
function sameSecret(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function bearer(req: Request): string {
  const m = /^bearer\s+(\S+)$/i.exec(req.headers.get("authorization")?.trim() ?? "");
  return m?.[1] ?? "";
}

/** Token metadata for listings: prefix and dates only, never the hash. */
const tokenView = (t: TokenRecord) => ({ prefix: t.prefix, createdAt: t.createdAt, ...(t.expiresAt !== undefined ? { expiresAt: t.expiresAt } : {}) });

/** The listed form of a target: a pool shows only its kind and its route (an old stored member list is never shown). */
const poolTargetView = (target: GatewayApp["target"]): GatewayApp["target"] =>
  target.kind === "pool" ? { kind: "pool", ...(target.route !== undefined ? { route: target.route } : {}) } : target;

/** Said when a request names pool members. A pool app uses every live pool member of its provider. */
export const POOL_LIST_REFUSED = "pool apps follow the live pool; member lists are not accepted";

async function appView(store: GatewayStore, app: GatewayApp) {
  // An old stored row may still hold a member list: it is ignored, so it is not shown either.
  const target = poolTargetView(app.target);
  return { ...app, consumer: appConsumer(app), defaultConsumer: consumerOf(app.name), target, tokens: (await store.tokensFor(app.name)).map(tokenView) };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string" && s.length > 0);
const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** Validates a PUT body into the mutable fields of an app, or a message naming the problem. */
function parseAppBody(raw: unknown): Pick<GatewayApp, "owner" | "namespace" | "provider" | "style" | "target" | "models" | "dailyTokens" | "reservePercent" | "consumer" | "defaultProject"> | string {
  if (!isObj(raw)) return "body must be a JSON object";
  const { owner, namespace, provider, style, target, models, dailyTokens, reservePercent, consumer, defaultProject } = raw;
  if (typeof owner !== "string" || !owner) return "owner is required";
  if (typeof namespace !== "string" || !namespace) return "namespace is required";
  if (!PROVIDERS.includes(provider as GatewayProvider)) return `provider must be one of ${PROVIDERS.join(", ")}`;
  if (!STYLES.includes(style as ApiStyle)) return "style must be anthropic, openai, gemini or cursor";
  const fixed = FIXED_STYLE[provider as GatewayProvider];
  if (fixed !== undefined && style !== fixed) return `${provider as string} supports only the ${fixed} style`;
  try {
    adapterFor(provider as GatewayProvider).upstreamBase(style as ApiStyle);
  } catch {
    return `${provider as string} has no ${style as string} upstream`;
  }
  let t: GatewayApp["target"];
  if (!isObj(target)) return "target is required";
  if (target.kind === "pin") {
    if (typeof target.identity !== "string" || !target.identity) return "target.identity is required for a pin";
    t = { kind: "pin", identity: target.identity };
  } else if (target.kind === "pool") {
    if (target.identities !== undefined) return POOL_LIST_REFUSED;
    if (target.route !== undefined) {
      if (provider !== "gemini") return "target.route is only for a gemini pool app";
      if (!GEMINI_POOL_ROUTES.includes(target.route as GeminiPoolRoute)) return `target.route must be one of ${GEMINI_POOL_ROUTES.join(", ")}`;
      t = { kind: "pool", route: target.route as GeminiPoolRoute };
    } else {
      t = { kind: "pool" };
    }
  } else {
    return "target.kind must be pin or pool";
  }
  if (models !== undefined && !isStrings(models)) return "models must be a list of names";
  if (dailyTokens !== undefined && !isPosInt(dailyTokens)) return "dailyTokens must be a positive integer";
  if (reservePercent !== undefined && !(typeof reservePercent === "number" && reservePercent >= 1 && reservePercent <= 100)) return "reservePercent must be between 1 and 100";
  if (consumer !== undefined && !(typeof consumer === "string" && CONSUMER_PATTERN.test(consumer))) return "consumer must be 1 to 64 lowercase letters, digits or -, starting with a letter or digit";
  let normalizedDefaultProject: string | undefined;
  if (defaultProject !== undefined && defaultProject !== null && defaultProject !== "") {
    if (typeof defaultProject !== "string") return "defaultProject must be a valid org/repo label";
    const trimmed = defaultProject.trim();
    if (trimmed !== "") {
      const valid = validProjectLabel(trimmed);
      if (!valid) return "defaultProject must be a valid org/repo label";
      normalizedDefaultProject = valid;
    }
  }
  return {
    owner,
    namespace,
    provider: provider as GatewayProvider,
    style: style as ApiStyle,
    target: t,
    ...(models !== undefined ? { models } : {}),
    ...(dailyTokens !== undefined ? { dailyTokens } : {}),
    ...(reservePercent !== undefined ? { reservePercent } : {}),
    ...(consumer !== undefined ? { consumer: consumer as string } : {}),
    ...(normalizedDefaultProject !== undefined ? { defaultProject: normalizedDefaultProject } : {}),
  };
}

async function jsonBody(req: Request): Promise<unknown> {
  const text = await req.text();
  if (text.trim() === "") return {};
  return JSON.parse(text);
}

/**
 * Validates the ledger usage window shared by `GET /usage/identities` and `GET /usage/models`.
 * `since` (ISO instant, optional `until`) wins over `days`; both are bounded by MAX_USAGE_DAYS.
 * Returns the window, or a message naming the problem.
 */
function usageWindow(query: (name: string) => string | undefined, now: Date): { since: Date; until?: Date } | string {
  const sinceRaw = query("since");
  let since: Date;
  if (sinceRaw !== undefined) {
    since = new Date(sinceRaw);
    if (Number.isNaN(since.getTime())) return "since must be an ISO date-time";
  } else {
    const days = query("days") === undefined ? 1 : Number(query("days"));
    if (!Number.isInteger(days) || days < 1 || days > MAX_USAGE_DAYS) return `days must be a whole number from 1 to ${MAX_USAGE_DAYS}`;
    since = new Date(now.getTime() - days * 86400_000);
  }
  if (now.getTime() - since.getTime() > MAX_USAGE_DAYS * 86400_000) return `since must be within ${MAX_USAGE_DAYS} days`;
  const untilRaw = query("until");
  if (untilRaw === undefined) return { since };
  const until = new Date(untilRaw);
  if (Number.isNaN(until.getTime())) return "until must be an ISO date-time";
  return { since, until };
}

/** The largest history batch one POST accepts. */
export const MAX_HISTORY_BATCH = 2000;
const HISTORY_DAY = /^\d{4}-\d{2}-\d{2}$/;
const HISTORY_SOURCE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const validInstant = (v: string): boolean => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v) && !Number.isNaN(Date.parse(v));
const validZone = (v: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: v });
    return true;
  } catch {
    return false;
  }
};

const validDay = (v: string): boolean => HISTORY_DAY.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

/** Validates a history import body into rows, or a message naming the first problem. */
export function parseHistoryBody(raw: unknown): UsageHistoryRow[] | string {
  const list = isObj(raw) ? raw.rows : undefined;
  if (!Array.isArray(list)) return "rows must be a list";
  if (list.length === 0) return "rows must not be empty";
  if (list.length > MAX_HISTORY_BATCH) return `rows must hold at most ${MAX_HISTORY_BATCH} entries`;
  const out: UsageHistoryRow[] = [];
  for (const [i, r] of list.entries()) {
    if (!isObj(r)) return `rows[${i}] must be an object`;
    if (typeof r.source !== "string" || !HISTORY_SOURCE.test(r.source)) return `rows[${i}].source must be 1 to 64 lowercase letters, digits, . _ or -`;
    if (typeof r.provider !== "string" || r.provider === "" || r.provider.length > 120) return `rows[${i}].provider is required`;
    if (typeof r.identity !== "string" || r.identity === "" || r.identity.length > 200) return `rows[${i}].identity is required`;
    if (typeof r.generation !== "string" || !validInstant(r.generation)) return `rows[${i}].generation must be an ISO instant ending in Z`;
    if (typeof r.zone !== "string" || !validZone(r.zone)) return `rows[${i}].zone must be an IANA time zone`;
    const day = r.day === undefined ? null : r.day;
    if (day !== null && (typeof day !== "string" || !validDay(day))) return `rows[${i}].day must be YYYY-MM-DD or null`;
    const span: Record<string, string | null> = {};
    for (const k of ["firstDay", "lastDay"] as const) {
      const v = r[k] === undefined ? null : r[k];
      if (v !== null && (typeof v !== "string" || !validDay(v))) return `rows[${i}].${k} must be YYYY-MM-DD or null`;
      span[k] = v;
    }
    const model = r.model === undefined || r.model === "" ? null : r.model;
    if (model !== null && (typeof model !== "string" || model.length > 300)) return `rows[${i}].model must be a text or null`;
    const nums: Record<string, number> = {};
    for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "messages"] as const) {
      const v = r[k] === undefined ? 0 : r[k];
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return `rows[${i}].${k} must be a whole number of 0 or more`;
      nums[k] = v;
    }
    const cost = r.estCostUsd === undefined ? 0 : r.estCostUsd;
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return `rows[${i}].estCostUsd must be a number of 0 or more`;
    out.push({ source: r.source, generation: new Date(r.generation).toISOString(), zone: r.zone, firstDay: span.firstDay!, lastDay: span.lastDay!, provider: r.provider, identity: r.identity, day, model, inputTokens: nums.inputTokens!, outputTokens: nums.outputTokens!, cacheReadTokens: nums.cacheReadTokens!, cacheWriteTokens: nums.cacheWriteTokens!, messages: nums.messages!, estCostUsd: cost });
  }
  return out;
}

/**
 * The identities GET /limits lists for one provider, sorted: canonical pool members plus the identities of active pinned apps.
 * The gateway warm-up uses this too, so the warmed set and the listed set cannot drift.
 */
export async function limitsIdentities(
  deps: Pick<AdminDeps, "poolMembers" | "canonical" | "reportedGeminiIdentities">,
  apps: readonly GatewayApp[],
  provider: GatewayProvider,
): Promise<string[]> {
  return (await limitsIdentitiesWithMembers(deps, apps, provider)).names;
}

/**
 * `limitsIdentities` plus the canonical pool members among them. A pinned app lists its identity even when that login is blocked or
 * retired, so a row alone does not say the identity is in the pool: the members set does.
 */
export async function limitsIdentitiesWithMembers(
  deps: Pick<AdminDeps, "poolMembers" | "canonical" | "reportedGeminiIdentities">,
  apps: readonly GatewayApp[],
  provider: GatewayProvider,
): Promise<{ names: string[]; members: ReadonlySet<string> }> {
  const names = new Set<string>();
  const poolNames = new Set<string>();
  // One unreadable registry must not blank the other providers: keep this provider's pinned identities.
  const members = deps.poolMembers ? await deps.poolMembers(provider).catch(() => [] as string[]) : [];
  for (const member of members) {
    const name = (await deps.canonical?.(provider, member)) ?? member;
    names.add(name);
    poolNames.add(name);
  }
  for (const app of apps) {
    if (app.state === "active" && app.provider === provider && app.target.kind === "pin") {
      names.add((await deps.canonical?.(provider, app.target.identity)) ?? app.target.identity);
    }
  }
  if (provider === "gemini" && deps.reportedGeminiIdentities) {
    const reported = await deps.reportedGeminiIdentities().catch(() => [] as string[]);
    for (const id of reported) {
      names.add((await deps.canonical?.("gemini", id)) ?? id);
    }
  }
  return { names: [...names].sort(), members: poolNames };
}

const GUARD_HINT = ". No credit was spent. Wait a minute and press the button again.";
/** True when the refresh guard was busy (no free slot or lock held): the failure came before any call to the provider. Also the `creds.get` path. */
export function isGuardBusy(e: unknown): boolean {
  if (e instanceof SwapLockError) return e.timedOut;
  return e instanceof GatewayCredentialError && e.code === "refresh-lock-timeout";
}
/** Guard text plus the retry hint, cut at a whole name: the closing bracket of the holder list is kept. */
export function guardBusyText(text: string, max = 300): string {
  const room = max - GUARD_HINT.length;
  if (text.length <= room) return text + GUARD_HINT;
  const open = text.indexOf(" (");
  if (open < 0) return text.slice(0, room - 3) + "..." + GUARD_HINT;
  const parts = text.slice(open + 2).replace(/\)$/, "").split(", ");
  let out = text.slice(0, open + 2);
  const kept: string[] = [];
  for (const part of parts) {
    const next = out + [...kept, part].join(", ") + ", ...)";
    if (next.length > room) break;
    kept.push(part);
  }
  return out + kept.join(", ") + (kept.length < parts.length ? ", ...)" : ")") + GUARD_HINT;
}

export function createAdminApp(deps: AdminDeps): Hono {
  const { store } = deps;
  const read = deps.readStore ?? store;
  const hono = new Hono();
  /**
   * The login route a gemini app serves, for the T3 instance plan (`route`): a pool app's own route, or the route of a pin's login
   * (`unknown` when the gateway cannot read it). Other providers and a route-less pool give nothing. Read-only: never refreshes a login.
   */
  const geminiRouteField = async (a: GatewayApp): Promise<{ route?: GeminiPoolRoute | "unknown" }> => {
    if (a.provider !== "gemini") return {};
    if (a.target.kind === "pool") return a.target.route !== undefined ? { route: a.target.route } : {};
    // No route reader: the route is unknown, never assumed (a pin must not flip to the Antigravity form).
    if (!deps.geminiRouteOf) return { route: "unknown" };
    // An unreadable route is listed as `unknown`: the T3 plan then keeps the pin's entry as it is (plan.ts, `heldInstanceIds`).
    const route = await deps.geminiRouteOf(a.target.identity).catch(() => undefined);
    return { route: route ?? "unknown" };
  };
  const err = (status: 400 | 401 | 404 | 409 | 410 | 413 | 422 | 429 | 500 | 503 | 504, message: string): Response => Response.json({ error: message }, { status, ...(status === 429 ? { headers: { "retry-after": "5" } } : {}) });

  // The favourites token (derived from the admin token) opens GET and POST /favourites and nothing else.
  const favouritesBearer = deps.adminToken ? favouritesToken(deps.adminToken) : undefined;
  // The ingest token opens `/sessions/v1/*` and nothing else, and only while the feature is on.
  const sessionsBearer = deps.sessions?.token || undefined;
  // The restore token opens the two session restore GET routes and nothing else, and only while the feature is on.
  const restoreBearer = deps.sessionsRestore?.token || undefined;
  const restoreRoute = (c: { req: { path: string; method: string } }): "manifest" | "part" | undefined => {
    if (c.req.method !== "GET") return undefined;
    if (c.req.path === "/sessions/v1/restore") return "manifest";
    if (c.req.path === "/sessions/v1/restore/part") return "part";
    return undefined;
  };
  // The t3-instances token opens GET /apps (reduced view) and POST /apps/:name/instance-token and nothing else.
  const instancesBearer = deps.instances && deps.adminToken ? instancesToken(deps.adminToken) : undefined;
  const instancesRoute = (c: { req: { path: string; method: string } }): "list" | "token" | "quota" | undefined => {
    if (c.req.path === "/apps" && c.req.method === "GET") return "list";
    if (c.req.path === T3_QUOTA_PATH && c.req.method === "GET") return "quota";
    if (c.req.method === "POST" && /^\/apps\/[^/]+\/instance-token$/.test(c.req.path)) return "token";
    return undefined;
  };
  // The agy telemetry ingest token opens POST /telemetry/agy/usage and POST /telemetry/agy/quota and nothing else.
  const agyTelemetryBearer = deps.agyTelemetryToken?.trim() || undefined;
  const agyTelemetryRoute = (c: { req: { path: string; method: string } }): boolean =>
    c.req.method === "POST" && (c.req.path === AGY_TELEMETRY_USAGE_PATH || c.req.path === AGY_TELEMETRY_QUOTA_PATH);
  hono.use("*", async (c, next) => {
    const given = bearer(c.req.raw);
    if (deps.adminToken && sameSecret(given, deps.adminToken)) return next();
    if (agyTelemetryBearer && agyTelemetryRoute(c) && sameSecret(given, agyTelemetryBearer)) return next();
    if (instancesBearer && instancesRoute(c) && sameSecret(given, instancesBearer)) {
      c.set("scope" as never, "instances" as never);
      return next();
    }
    if (favouritesBearer && c.req.path === "/favourites" && (c.req.method === "GET" || c.req.method === "POST") && sameSecret(given, favouritesBearer)) return next();
    const restoring = c.req.path === "/sessions/v1/restore" || c.req.path.startsWith("/sessions/v1/restore/");
    if (restoreBearer && restoreRoute(c) && sameSecret(given, restoreBearer)) return next();
    // The ingest token never opens the restore routes.
    if (sessionsBearer && !restoring && c.req.path.startsWith("/sessions/v1/") && sameSecret(given, sessionsBearer)) return next();
    if (restoring) deps.metrics?.sessionsRestoreRequest?.(c.req.path === "/sessions/v1/restore/part" ? "part" : "manifest", "auth");
    else if (c.req.path.startsWith("/sessions/v1/")) deps.metrics?.sessionsError?.("auth");
    return err(401, "admin token required");
  });
  hono.onError((e, c) => {
    // Never silent: a missing table or a lost database must show in the log and, for console job routes, in a counter.
    const name = e instanceof Error ? e.name : "Error";
    console.error(JSON.stringify({ event: "admin_error", method: c.req.method, path: c.req.routePath, error: name }));
    if (c.req.path.startsWith("/console-jobs")) deps.metrics?.consoleJobError?.();
    return err(503, "store unavailable");
  });
  registerBrowserAdmin(hono, { store, now: deps.now, ...(deps.browserHub ? { hub: deps.browserHub } : {}), ...(deps.onBindingRevoked ? { onBindingRevoked: deps.onBindingRevoked } : {}), ...(deps.browserPoolMembers ? { browserPoolMembers: deps.browserPoolMembers } : {}), ...(deps.browserIdentityExists ? { browserIdentityExists: deps.browserIdentityExists } : {}) });

  registerDeviceAdmin(hono, { store, now: deps.now, ...(deps.metrics ? { metrics: deps.metrics } : {}), ...deps.devicePair });

  registerStoreAdmin(hono, deps.storeAdmin, (status, message, extra) => Response.json({ error: message, ...extra }, { status }));
  if (deps.poolReset) registerPoolResetAdmin(hono, deps.poolReset, LIMITS_PROVIDERS);
  registerFavouritesAdmin(hono, deps.favourites, err, deps.metrics);
  registerUiPreferencesAdmin(hono, deps.uiPreferencesKv, err);
  registerConsoleJobsAdmin(hono, () => deps.consoleJobs, { ...(deps.metrics ? { metrics: deps.metrics } : {}), now: () => deps.now().getTime() });
  registerSessionsRestore(hono, deps.sessionsRestore);
  registerSessionsAdmin(hono, deps.sessions, (status, message, extra) => Response.json({ error: message, ...extra }, { status }));
  registerAgyTelemetryAdmin(hono, {
    store,
    now: deps.now,
    ...(deps.canonical ? { canonical: (provider, identity) => deps.canonical!(provider, identity) } : {}),
    ...(deps.publishAgyQuota ? { publishQuota: deps.publishAgyQuota } : {}),
    ...(deps.metrics?.request ? { metrics: { request: deps.metrics.request.bind(deps.metrics) } } : {}),
    err,
  });

  // Renewal state of every login the gateway keeps alive: journal (last refresh, last error) plus the stored login (expiry).
  hono.get("/logins/renewal", async (c) => {
    if (!deps.renewal) return err(404, "renewal data is not available");
    return c.json({ logins: await deps.renewal() });
  });

  // Read-only non-secret diagnostic view of recent OAuth refresh attempts (8-char fingerprint prefixes only).
  hono.get("/logins/refresh-attempts", async (c) => {
    if (!deps.refreshAttempts) return err(404, "refresh attempts data is not available");
    const provider = c.req.query("provider")?.trim() || undefined;
    const identity = c.req.query("identity")?.trim() || undefined;
    const rawLimit = c.req.query("limit");
    let limit: number | undefined;
    if (rawLimit !== undefined && rawLimit !== "") {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) return err(400, "limit must be a whole number from 1 to 200");
      limit = parsed;
    }
    const rows = await deps.refreshAttempts({ ...(provider ? { provider } : {}), ...(identity ? { identity } : {}), ...(limit !== undefined ? { limit } : {}) });
    const attempts: RefreshAttemptDto[] = rows.map((r) => ({
      provider: r.provider,
      identity: r.identity,
      replica: r.replica,
      claimTs: r.claimTs ?? null,
      outcome: r.outcome ?? null,
      status: r.status ?? null,
      code: r.code ?? null,
      reason: r.reason ? r.reason.slice(0, 120) : null,
      oldFpPrefix: fpPrefix8(r.oldFpPrefix),
      newFpPrefix: fpPrefix8(r.newFpPrefix),
      durationMs: r.durationMs ?? null,
    }));
    return c.json({ attempts });
  });

  /** The identities that `GET /limits` reads: every managed identity of the provider (or of every provider) with its pool membership. */
  async function limitIdentities(providerFilter: GatewayProvider | undefined, identityFilter: string | undefined): Promise<LimitIdentity[]> {
    const apps = await read.listApps();
    const providers = LIMITS_PROVIDERS.filter((provider) => providerFilter === undefined || provider === providerFilter);
    const namesByProvider = await Promise.all(providers.map(async (provider) => ({ provider, ...(await limitsIdentitiesWithMembers(deps, apps, provider)) })));
    return namesByProvider.flatMap(({ provider, names, members }) => names
      .filter((identity) => identityFilter === undefined || identity === identityFilter)
      .map((identity) => ({ provider, identity, poolMember: members.has(identity) })));
  }

  /**
   * The gateway ledger of the Gemini logins: one 7-day read of the usage ledger, shared by every answer. A read younger than
   * `GEMINI_LEDGER_TTL_MS` stands, and a read in flight is joined, so a burst of refreshes is one scan. A caller waits only for its
   * remaining answer budget: a slower read goes on in the background and fills the cache, and the row says the read took too long.
   * A row never carries a count that was not read. The scan has no provider filter in the store, so it must stay rare.
   */
  let ledgerCache: { at: number; window: { since: string; until: string; days: number }; read: Promise<{ rows: IdentityUsageRow[] } | { error: string }> } | undefined;
  async function gatewayLedger(identity: string, waitMs: number): Promise<LimitLedgerRow> {
    const nowMs = deps.now().getTime();
    if (!ledgerCache || nowMs - ledgerCache.at >= GEMINI_LEDGER_TTL_MS || nowMs < ledgerCache.at) {
      const until = new Date(nowMs);
      const since = new Date(nowMs - GEMINI_LEDGER_DAYS * 86400_000);
      const read = store.usageByIdentity(since, until).then((rows) => ({ rows }), () => ({ error: "the gateway ledger could not be read" }));
      const entry = { at: nowMs, window: { since: since.toISOString(), until: until.toISOString(), days: GEMINI_LEDGER_DAYS }, read };
      ledgerCache = entry;
      // A failed read must not stand for the whole period: the next answer reads again.
      void read.then((r) => { if ("error" in r && ledgerCache === entry) ledgerCache = undefined; });
    }
    const { window, read } = ledgerCache;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([read, new Promise<{ error: string }>((resolve) => { timer = setTimeout(() => resolve({ error: "the gateway ledger read took too long; it continues in the background" }), waitMs); })]);
    if (timer) clearTimeout(timer);
    if ("error" in result) return { status: "error", ...window, error: result.error };
    const mine = result.rows.filter((r) => r.provider === "gemini" && r.identity === identity);
    const requests = mine.reduce((n, r) => n + r.requests, 0);
    if (requests === 0) return { status: "no-activity", ...window };
    const sum = (pick: (r: IdentityUsageRow) => number): number => mine.reduce((n, r) => n + pick(r), 0);
    return { status: "ok", ...window, requests, inputTokens: sum((r) => r.inputTokens), outputTokens: sum((r) => r.outputTokens), cacheReadTokens: sum((r) => r.cacheReadTokens), cacheWriteTokens: sum((r) => r.cacheWriteTokens) };
  }

  /** One row per identity that has a figure, a reset, or a reason to show no figure (the cached reading, never a fresh read). */
  async function readLimitRows(identities: readonly LimitIdentity[], wantBody: boolean, budgetMs: number, answerStarted: number, withLedger = true): Promise<AdminLimitRow[]> {
    const limits = new Array<AdminLimitRow>();
    let next = 0;
    // The ledger comes from one shared, short-lived read (see `gatewayLedger`). Only a Gemini login of a console answer asks for it:
    // the T3 quota answer passes `withLedger: false`, so T3 never triggers a ledger scan.
    const geminiLedger = async (identity: string): Promise<LimitLedgerRow> => {
      const left = Math.max(ROW_PHASE_FLOOR_MS, budgetMs - (Date.now() - answerStarted));
      return gatewayLedger(identity, left);
    };
    const workers = Array.from({ length: Math.min(64, identities.length) }, async () => {
      while (next < identities.length) {
        const index = next++;
        const { provider, identity, poolMember } = identities[index]!;
        const usage = await deps.usageFor!(provider, identity).catch(() => undefined);
        // The whole answer stays inside the budget, this phase included: a credit read still running at the end of the budget
        // gives way to the cached credits (stale) and goes on in the background.
        let fetchedReset: Awaited<ReturnType<NonNullable<AdminDeps["resetCreditsFor"]>>> | undefined;
        if (provider === "codex" && deps.resetCreditsFor) {
          const left = Math.max(ROW_PHASE_FLOOR_MS, budgetMs - (Date.now() - answerStarted));
          let rowTimer: ReturnType<typeof setTimeout> | undefined;
          fetchedReset = await Promise.race([
            deps.resetCreditsFor(identity).catch(() => undefined),
            new Promise<undefined>((resolve) => { rowTimer = setTimeout(() => resolve(undefined), left); }).then(() => deps.cachedResetCreditsFor?.(identity)),
          ]);
          if (rowTimer) clearTimeout(rowTimer);
        }
        const manualReset = fetchedReset ?? usage?.manualReset;
        const holds = deps.holdsFor ? await deps.holdsFor(provider, identity).catch(() => []) : [];
        const hasFigure = (usage?.windows?.length ?? 0) > 0 || typeof usage?.maxUtilization === "number" || usage?.geminiUltra !== undefined;
        const shouldShowNoFigure = USAGE_READER_PROVIDERS.has(provider) && usage?.noPlan !== true;
        if (!hasFigure && !manualReset && !shouldShowNoFigure) continue;
        // A reading that is not fresh says why: the newest failed read of this identity (a rejected login, a rate limit).
        const failure = await deps.usageFailureFor?.(provider, identity).catch(() => undefined);
        // A login the provider refused for good: the host reads this flag from here and never opens a login file itself.
        const loginRevoked = failure || !hasFigure ? await deps.loginRevokedFor?.(provider, identity).catch(() => false) : false;
        // The stored raw body leaves only with `?body=1`, redacted again here. The row always says whether the body shows no 5-hour window.
        const { providerBody: storedBody, providerBodyAt: storedBodyAt, geminiUltraBinding: _binding, ...usageRest } = usage ?? { status: "unavailable" as const, windows: [] };
        const body = provider === "claude" ? redactUsageBody(storedBody) : undefined;
        const noSessionLimit = body !== undefined && bodyHasNoSessionLimit(body) && !(usage?.windows ?? []).some((w) => w.label === "five-hour");
        const ledger = withLedger && provider === "gemini" ? await geminiLedger(identity) : undefined;
        limits[index] = { provider, identity, ...(ledger ? { ledger } : {}), ...(deps.poolMembers ? { poolMember } : {}), ...usageRest, ...(noSessionLimit ? { noSessionLimit: true as const } : {}), ...(wantBody && body !== undefined ? { providerBody: body, ...(typeof storedBodyAt === "string" ? { providerBodyAt: storedBodyAt } : {}) } : {}), ...(failure && (usage?.stale === true || !hasFigure) ? { error: failure.error } : {}), ...(manualReset ? { manualReset } : {}), ...(loginRevoked ? { loginRevoked: true as const } : {}), ...(holds.length > 0 ? { holds } : {}) };
      }
    });
    await Promise.all(workers);
    return limits.filter((row): row is AdminLimitRow => row !== undefined);
  }

  // Live subscription windows of every managed identity, from the same cached usage source the proxy selects on.
  // A read never waits on a fresh fetch and never refreshes a token: a cold identity answers "unavailable" and fills in behind.
  hono.get("/limits", async (c) => {
    if (!deps.usageFor) return err(404, "limits data is not available");
    const wantBody = c.req.query("body") === "1";
    const providerFilter = c.req.query("provider");
    if (providerFilter !== undefined && !PROVIDERS.includes(providerFilter as GatewayProvider)) return err(400, "unknown provider");
    const identityFilter = c.req.query("identity");
    const answerStarted = Date.now();
    const budgetMs = deps.freshBudgetMs ?? FRESH_BUDGET_MS;
    const identities = await limitIdentities(providerFilter as GatewayProvider | undefined, identityFilter);
    // A manual refresh (`fresh=1`) reads the provider again for every matching identity, past the 45 second caches. It needs a
    // provider, and an identity when one is named must be managed. Each read is bounded, and a failed read never fails the answer:
    // the row then carries the failure text.
    if (c.req.query("fresh") === "1") {
      if (providerFilter === undefined || !deps.refreshUsageFor || (identityFilter !== undefined && identities.length === 0)) {
        return err(400, "fresh limits reads require a provider, and an identity when one is named must be managed");
      }
      let nextFresh = 0;
      const freshWorkers = Array.from({ length: Math.min(FRESH_PARALLEL, identities.length) }, async () => {
        while (nextFresh < identities.length) {
          const { provider, identity } = identities[nextFresh++]!;
          let timer: ReturnType<typeof setTimeout> | undefined;
          // The read decides whether it ran: a read in flight is joined and a young reading stands, so a burst of clicks is one read.
          const ran = await Promise.race([
            deps.refreshUsageFor!(provider, identity).then((r) => r !== false, () => true),
            new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), deps.freshReadMs ?? FRESH_READ_MS); }),
          ]);
          if (timer) clearTimeout(timer);
          // The reset credits are asked again only after a real read. A failed credit read keeps the last known credits.
          if (ran && provider === "codex") await deps.refreshResetCreditsFor?.(identity).catch(() => undefined);
        }
      });
      // The answer never waits past the budget: a slow read goes on in the background, and its identity keeps its cached row.
      let budgetTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(freshWorkers),
        new Promise<void>((resolve) => { budgetTimer = setTimeout(resolve, budgetMs); }),
      ]);
      if (budgetTimer) clearTimeout(budgetTimer);
    }
    return c.json({ limits: await readLimitRows(identities, wantBody, budgetMs, answerStarted) });
  });

  // The T3 Code Usage -> Limits page reads this (an `http` usage limit source): the Gemini windows in T3's own quota shape.
  registerT3QuotaAdmin(hono, {
    enabled: () => deps.usageFor !== undefined,
    rows: async (provider) => readLimitRows(await limitIdentities(provider, undefined), false, deps.freshBudgetMs ?? FRESH_BUDGET_MS, Date.now(), false),
    err,
  });

  /** The pools of one provider with their setting, last claim, and the last claim a pool made on each member. */
  async function autoResetProviderView(provider: AutoResetProvider): Promise<AutoResetProviderView | undefined> {
    const settings = deps.autoReset;
    if (!settings) return undefined;
    const pools = await settings.pools(provider);
    const claim = (summary: Awaited<ReturnType<AutoResetStore["lastClaim"]>>): AutoResetLastClaim | undefined => {
      if (!summary) return undefined;
      const { pool, identity, startedAt, creditExpiresAt, status, spendPending } = summary;
      return { pool, identity, startedAt, creditExpiresAt, status, ...(spendPending ? { spendPending } : {}) };
    };
    const poolRows = await Promise.all(pools.map(async ({ name, members }): Promise<AutoResetPoolStatus> => {
      const [enabled, last] = await Promise.all([settings.store.enabled(provider, name), settings.store.lastClaim(provider, name)]);
      const lastClaim = claim(last);
      return { name, enabled, members, ...(lastClaim ? { lastClaim } : {}) };
    }));
    const memberClaims: Record<string, AutoResetLastClaim> = {};
    await Promise.all([...new Set(pools.flatMap((pool) => pool.members))].map(async (member) => {
      const last = claim(await settings.store.lastMemberClaim(provider, member));
      if (last) memberClaims[member] = last;
    }));
    return { provider, supported: true, pools: poolRows, memberClaims };
  }

  const noAutoReset = () => err(404, "Automatic resets are not available");
  const unsupportedView = (provider: AutoResetUnsupportedProvider): AutoResetUnsupportedView => ({
    provider, supported: false, reason: AUTO_RESET_UNSUPPORTED_REASON,
  });
  const noHeaders = { "cache-control": "no-store" };

  hono.get(AUTO_RESET_PATH, async (c) => {
    if (!deps.autoReset) return noAutoReset();
    const supported = await Promise.all(AUTO_RESET_PROVIDERS.map((provider) => autoResetProviderView(provider)));
    const view: AutoResetView = {
      providers: [...supported.filter((row): row is AutoResetProviderView => row !== undefined), ...AUTO_RESET_UNSUPPORTED.map(unsupportedView)],
    };
    return c.json(view, 200, noHeaders);
  });

  // Codex used this path first, so `GET /limits/codex/auto-reset` keeps working as the Codex form of the generic path.
  hono.get("/limits/:provider/auto-reset", async (c) => {
    if (!deps.autoReset) return noAutoReset();
    const provider = c.req.param("provider");
    if (isAutoResetProvider(provider)) return c.json(await autoResetProviderView(provider), 200, noHeaders);
    if ((AUTO_RESET_UNSUPPORTED as readonly string[]).includes(provider)) return c.json(unsupportedView(provider as AutoResetUnsupportedProvider), 200, noHeaders);
    return err(404, "no such provider");
  });

  hono.put("/limits/:provider/auto-reset/:kind", async (c) => {
    const settings = deps.autoReset;
    if (!settings) return noAutoReset();
    const provider = c.req.param("provider");
    // An identity can never carry this setting. The old path answers with a clear error and writes nothing.
    if (c.req.param("kind") === "identity") {
      return err(410, "Automatic reset is a pool setting only. Identity settings are removed.");
    }
    if (c.req.param("kind") !== "pool") return err(400, "scope must be pool");
    if ((AUTO_RESET_UNSUPPORTED as readonly string[]).includes(provider)) {
      return err(400, `${provider} has no reset credit or grant API, so automatic reset is not supported`);
    }
    if (!isAutoResetProvider(provider)) return err(404, "no such provider");
    const body: unknown = await c.req.json().catch(() => undefined);
    if (!isObj(body) || typeof body.name !== "string" || !body.name.trim() || typeof body.enabled !== "boolean") {
      return err(400, "name and boolean enabled are required");
    }
    const name = body.name;
    if (!(await settings.pools(provider)).some((pool) => pool.name === name)) return err(404, `no such ${provider} pool`);
    await settings.store.setEnabled(provider, name, body.enabled);
    return c.json({ provider, name, enabled: body.enabled });
  });

  // Spends one reset grant at the gateway, with the member credential from the store. The console never holds that credential.
  hono.post("/limits/claude/:identity/resets/:grant", async (c) => {
    if (!deps.spendReset) return err(404, "reset spending is not available");
    // Hono has decoded the path parameters already. A second decode would throw on a stray `%`.
    const requested = c.req.param("identity");
    const identity = (await deps.canonical?.("claude", requested).catch(() => requested)) ?? requested;
    const grant = c.req.param("grant");
    // The log keeps only a well-formed grant ID. Anything else is refused by the spend and is not logged as an ID.
    const attempt = await deps.resetLog?.begin({
      provider: "claude", trigger: "manual", actor: resetActor(c.req.raw, "user"), identity, grantId: /^[A-Za-z0-9._:-]{1,128}$/.test(grant) ? grant : null,
    });
    try {
      const out = await deps.spendReset(identity, grant);
      const body = (typeof out === "object" && out !== null ? out : {}) as { result?: unknown; cleared?: unknown; resetsLeft?: unknown; grantId?: unknown };
      // The write is not awaited: the log never delays or changes the answer. The logger tracks it, and `drain` waits at stop.
      void attempt?.finish({ ...claudeManualOutcome(body), ...(typeof body.grantId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(body.grantId) ? { grantId: body.grantId } : {}) });
      return c.json(out);
    } catch (e) {
      void attempt?.finish(failureOutcome(e));
      const status = (e as { status?: unknown }).status;
      const known = status === 400 || status === 404 || status === 409 || status === 429 ? status : 502;
      return Response.json({ error: e instanceof Error ? e.message.slice(0, 300) : "reset failed" }, { status: known });
    }
  });

  // A Codex consume has no grant id. The identity path pins the stored login used for its one POST.
  hono.post("/limits/codex/:identity/resets/use", async (c) => {
    if (!deps.spendCodexReset) return err(404, "Codex reset spending is not available");
    const requested = c.req.param("identity");
    const identity = (await deps.canonical?.("codex", requested).catch(() => requested)) ?? requested;
    const body = await c.req.json().catch(() => undefined) as { redeemRequestId?: unknown } | undefined;
    if (typeof body?.redeemRequestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.redeemRequestId)) return err(400, "a valid reset request ID is required");
    const attempt = await deps.resetLog?.begin({ provider: "codex", trigger: "manual", actor: resetActor(c.req.raw, "user"), identity });
    const emit = deps.resetEventLog ?? ((line: string) => console.info(line));
    const base = { identity, requestId: body.redeemRequestId, pod: process.env.HOSTNAME ?? "gateway" };
    const started = Date.now();
    emit(JSON.stringify({ event: "codex_reset_request", ...base }));
    try {
      const out = await deps.spendCodexReset(identity, body.redeemRequestId, c.req.raw.signal);
      const result = (typeof out === "object" && out !== null ? out : {}) as { result?: unknown; creditId?: unknown };
      void attempt?.finish({
        ...codexResultOutcome(typeof result.result === "string" ? result.result : ""),
        ...(typeof result.creditId === "string" ? { grantId: result.creditId } : {}),
      });
      emit(JSON.stringify({ event: "codex_reset_outcome", ...base, outcome: typeof result.result === "string" ? result.result : "unknown", code: null, status: 200, durationMs: Date.now() - started }));
      return c.json(out);
    } catch (e) {
      void attempt?.finish(failureOutcome(e));
      const lockBusy = isGuardBusy(e);
      const status = (e as { status?: unknown }).status;
      const known = lockBusy ? 503 : status === 400 || status === 403 || status === 404 || status === 409 || status === 429 ? status : 502;
      const code = lockBusy ? "refresh_lock_busy" : typeof (e as { code?: unknown }).code === "string" ? (e as { code: string }).code : `http_${known}`;
      emit(JSON.stringify({ event: "codex_reset_outcome", ...base, outcome: "error", code, status: known, durationMs: Date.now() - started, message: e instanceof Error ? e.message.slice(0, 200) : "reset failed" }));
      // A busy guard failed before any POST to OpenAI: no credit was spent, and the same request ID is safe to send again.
      const text = e instanceof Error ? e.message : "reset failed";
      return Response.json({ error: lockBusy ? guardBusyText(text) : text.slice(0, 300), code }, { status: known });
    }
  });

  // The reset log: every reset attempt, newest first (reset-log.ts). The console serves it as GET /api/logs/resets.
  hono.get("/reset-log", async (c) => {
    if (!deps.resetLogStore) return err(404, "the reset log is not available");
    const filters = parseResetLogQuery((name) => c.req.query(name));
    if (typeof filters === "string") return err(400, filters);
    return c.json(await deps.resetLogStore.list(filters), 200, { "cache-control": "no-store" });
  });

  // Provider model lists against the lists the apps serve, with the result of each stage (models-check.ts). Read-only: model list endpoints only.
  hono.get("/models-check", async (c) => {
    if (!deps.modelsCheck) return err(404, "the model list check is not available");
    const provider = c.req.query("provider");
    if (provider !== undefined && !PROVIDERS.includes(provider as GatewayProvider)) return err(400, "unknown provider");
    const id = c.req.query("id");
    if (id !== undefined && !isEntryId(id)) return err(400, "invalid entry id");
    let report: ModelsCheckReport;
    try {
      report = await deps.modelsCheck({ ...(provider ? { provider: provider as GatewayProvider } : {}), ...(id ? { id } : {}) }, c.req.raw.signal);
    } catch (e) {
      // Only the gateway drain stops a run with an abort (a slow run shows timeout stages instead), so this is a restart, not a store fault.
      if (e instanceof DOMException && e.name === "AbortError") return err(503, "the gateway is stopping, so the model list check was cancelled");
      if (e instanceof ModelsCheckTimeoutError) return err(504, e.message);
      throw e;
    }
    return c.json(report, 200, { "cache-control": "no-store" });
  });

  hono.get("/apps", async (c) => {
    const apps = await read.listApps();
    // The t3-instances scope sees names, provider, mode, target and namespace only: no owner, models, limits or token data.
    if (c.get("scope" as never) === ("instances" as never)) {
      const allowed = new Set(deps.instances?.namespaces ?? []);
      const listed = apps.filter((a) => a.state === "active" && allowed.has(a.namespace)).map(async (a) => ({ name: a.name, namespace: a.namespace, provider: a.provider, style: a.style, state: a.state, target: poolTargetView(a.target), ...(await geminiRouteField(a)) }));
      return c.json({ apps: await Promise.all(listed) });
    }
    return c.json({ apps: await Promise.all(apps.map(async (a) => ({ ...(await appView(read, a)), ...(await geminiRouteField(a)) }))) });
  });

  // Hands a T3 instance the token it uses for one app. The gateway keeps only hashes, so it cannot return an existing token:
  // the token is derived (instances-token.ts), added once, and returned again on every later call. Other tokens are not touched.
  hono.post("/apps/:name/instance-token", async (c) => {
    const cfg = deps.instances;
    const name = c.req.param("name");
    const log = (outcome: "minted" | "served" | "refused", extra: Record<string, unknown> = {}) => cfg?.log(JSON.stringify({ event: "instance-token", app: name, outcome, at: deps.now().toISOString(), ...extra }));
    if (!cfg) return err(404, "no such app");
    const app = await read.getApp(name);
    if (!app || app.state !== "active") {
      log("refused", { reason: "no active app" });
      return err(404, "no such app");
    }
    if (!cfg.namespaces.includes(app.namespace)) {
      log("refused", { reason: "namespace" });
      return Response.json({ error: "the app is outside the namespaces of this credential" }, { status: 403 });
    }
    // Only an app that one of the T3 instance shapes or dedicated AIS voice channels uses gets a token.
    if (
      instanceIdsForApp({ name: app.name, provider: app.provider, style: app.style, state: app.state, target: app.target }).length === 0 &&
      !isDedicatedVoiceApp(app)
    ) {
      log("refused", { reason: "no instance uses this app" });
      return Response.json({ error: "no T3 instance uses this app" }, { status: 403 });
    }
    const nowMs = deps.now().getTime();
    const window = instanceTokenWindow(nowMs);
    const expiresAt = instanceTokenExpiry(window);
    // Expired minted records go first, so the store does not grow by one record per window.
    await store.pruneMarkedTokens(name, INSTANCE_PREFIX_MARK, deps.now().toISOString());
    const records = await read.tokensFor(name);
    // One token per app, rotation generation and window. An app rotation changes the generation (the number of the app's own tokens) and caps the minted tokens at its overlap.
    const generation = records.filter((r) => !isInstancePrefix(r.prefix) && r.device === undefined).length;
    const t = instanceAppToken(deps.adminToken, name, generation, window);
    const found = records.some((r) => r.prefix === t.prefix && r.hash === t.hash);
    if (!found) {
      try {
        await store.addToken({ app: name, prefix: t.prefix, hash: t.hash, createdAt: deps.now().toISOString(), expiresAt });
      } catch (e) {
        if (e instanceof AppRevokedError) {
          log("refused", { reason: "revoked" });
          return err(404, "no such app");
        }
        throw e;
      }
    }
    log(found ? "served" : "minted", { prefix: t.prefix, expiresAt });
    return c.json({ app: name, token: t.token, prefix: t.prefix, expiresAt });
  });

  hono.get("/apps/:name", async (c) => {
    const app = await read.getApp(c.req.param("name"));
    return app ? c.json(await appView(read, app)) : err(404, "no such app");
  });

  hono.put("/apps/:name", async (c) => {
    const name = c.req.param("name");
    if (!NAME.test(name) || RESERVED_NAMES.has(name)) return err(400, "name must be 1 to 63 lowercase letters, digits or -, start and end with a letter or digit, and not be a reserved path");
    let raw: unknown;
    try {
      raw = await jsonBody(c.req.raw);
    } catch {
      return err(400, "body is not valid JSON");
    }
    const parsed = parseAppBody(raw);
    if (typeof parsed === "string") return err(400, parsed);
    // A fresh read from the database: a revoked app is final and never changed or reused.
    const existing = await read.getApp(name);
    if (existing?.state === "revoked") return err(409, revokedMessage(name));
    // Create-only (`If-None-Match: *`): never changes an app that exists, so a racing replica cannot re-point it.
    const createOnly = c.req.header("if-none-match")?.trim() === "*";
    if (createOnly && existing) return err(409, `app "${name}" already exists`);
    try {
    for (const identity of parsed.target.kind === "pin" ? [parsed.target.identity] : []) {
      const state = (await deps.identityState?.(parsed.provider, identity)) ?? "ok";
      if (state === "pool") {
        return err(400, `"${identity}" is a swap pool, not one account: a pin would only ever use the pool's active login. Use target kind "pool": it uses every pool member (CLI: --pool)`);
      }
      if (state !== "ok") return err(400, `identity "${identity}" is ${state === "retired" ? "retired" : "not a known"} ${parsed.provider} identity`);
    }
    } catch {
      return err(500, "identity registry unreadable");
    }
    const app: GatewayApp = {
      ...parsed,
      name,
      state: "active",
      // No consumer in the body keeps the stored one; a new app without one reads as consumerOf(name).
      ...(parsed.consumer === undefined && existing?.consumer !== undefined ? { consumer: existing.consumer } : {}),
      createdAt: existing?.createdAt ?? deps.now().toISOString(),
      ...(existing?.lastUsedAt !== undefined ? { lastUsedAt: existing.lastUsedAt } : {}),
    };
    try {
      if (createOnly) {
        // The store insert is atomic: of two racing creators exactly one gets true.
        if (!(await store.createApp(app))) return err(409, `app "${name}" already exists`);
      } else {
        await store.putApp(app);
      }
    } catch (e) {
      if (e instanceof AppRevokedError) return err(409, e.message);
      throw e;
    }
    return c.json(await appView(read, app), existing ? 200 : 201);
  });

  hono.post("/apps/:name/tokens", async (c) => {
    const name = c.req.param("name");
    const app = await read.getApp(name);
    if (!app) return err(404, "no such app");
    if (app.state !== "active") return err(409, revokedMessage(name));
    let raw: unknown;
    try {
      raw = await jsonBody(c.req.raw);
    } catch {
      return err(400, "body is not valid JSON");
    }
    let overlapMs = deps.overlapMs ?? DEFAULT_OVERLAP_MS;
    if (isObj(raw) && raw.overlapHours !== undefined) {
      const h = raw.overlapHours;
      if (typeof h !== "number" || !(h >= 0 && h <= MAX_OVERLAP_HOURS)) return err(400, `overlapHours must be between 0 and ${MAX_OVERLAP_HOURS}`);
      overlapMs = h * 3600_000;
    }
    const now = deps.now();
    // Older tokens first (the store expires every token without an expiry), then the new one.
    const previousExpiresAt = new Date(now.getTime() + overlapMs).toISOString();
    // Safe in any order against a racing revoke: a revoke gives every token an expiry, and this only sets one where none exists.
    // The store refuses the new token for a revoked app.
    await store.expireTokens(name, previousExpiresAt);
    await store.capMarkedTokens(name, INSTANCE_PREFIX_MARK, previousExpiresAt);
    // Device-minted tokens end with the overlap too. A paired device keeps its binding and may mint a fresh token afterwards; revoke the device to stop that.
    await store.capDeviceTokens({ app: name }, previousExpiresAt);
    const t = generateToken();
    try {
      await store.addToken({ app: name, prefix: t.prefix, hash: t.hash, createdAt: now.toISOString() });
    } catch (e) {
      if (e instanceof AppRevokedError) return err(409, e.message);
      throw e;
    }
    // The only time the token is ever returned.
    return c.json({ app: name, token: t.token, prefix: t.prefix, previousTokensExpireAt: previousExpiresAt }, 201);
  });

  // Metadata only: allowed on a revoked app too, and it never changes the state of the app.
  hono.patch("/apps/:name/default-project", async (c) => {
    const name = c.req.param("name");
    let raw: unknown;
    try {
      raw = await jsonBody(c.req.raw);
    } catch {
      return err(400, "body is not valid JSON");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !("defaultProject" in raw)) return err(400, "body must be { defaultProject: string | null }");
    const value = (raw as { defaultProject: unknown }).defaultProject;
    let next: string | null;
    if (value === null || value === "") {
      next = null;
    } else if (typeof value === "string") {
      const valid = validProjectLabel(value.trim());
      if (!valid) return err(400, "defaultProject must be a valid org/repo label");
      next = valid;
    } else {
      return err(400, "defaultProject must be a valid org/repo label");
    }
    if (!(await read.getApp(name))) return err(404, "no such app");
    if (!(await store.setAppDefaultProject(name, next))) return err(404, "no such app");
    const app = await read.getApp(name);
    return app ? c.json(await appView(read, app)) : err(404, "no such app");
  });

  hono.post("/apps/:name/revoke", async (c) => {
    const name = c.req.param("name");
    if (!(await read.getApp(name))) return err(404, "no such app");
    await store.revokeApp(name);
    return c.json({ app: name, state: "revoked" });
  });

  hono.get("/usage", async (c) => {
    const days = c.req.query("days") === undefined ? 1 : Number(c.req.query("days"));
    if (!Number.isInteger(days) || days < 1 || days > MAX_USAGE_DAYS) return err(400, `days must be a whole number from 1 to ${MAX_USAGE_DAYS}`);
    const appFilter = c.req.query("app");
    const providerFilter = c.req.query("provider");
    if (providerFilter !== undefined && !PROVIDERS.includes(providerFilter as GatewayProvider)) return err(400, "unknown provider");
    const since = new Date(deps.now().getTime() - days * 86400_000);
    const apps = (await read.listApps()).filter((a) => (appFilter === undefined || a.name === appFilter) && (providerFilter === undefined || a.provider === providerFilter));
    // One grouped ledger read for every app (was one SUM per app in parallel, which took seconds with ~60 apps).
    const totals = await store.usageTotalsSince(since);
    // The newest ledger row of each app in the window. `lastUsedAt` is absent when the app has no row in the window.
    const lasts = await store.lastUsedSince(since);
    const usage = apps.map((a) => ({ app: a.name, consumer: appConsumer(a), provider: a.provider, days, tokens: totals.get(a.name) ?? 0, ...(lasts.has(a.name) ? { lastUsedAt: lasts.get(a.name)! } : {}) }));
    return c.json({ usage });
  });

  // Ledger totals per provider and identity, so the console can sum a pool's members.
  // `since` (ISO instant, optional `until`) wins over `days`; both are bounded by MAX_USAGE_DAYS.
  hono.get("/usage/identities", async (c) => {
    const win = usageWindow((n) => c.req.query(n), deps.now());
    if (typeof win === "string") return err(400, win);
    const provider = c.req.query("provider");
    if (provider !== undefined && !PROVIDERS.includes(provider as GatewayProvider)) return err(400, "unknown provider");
    const rows = (await store.usageByIdentity(win.since, win.until)).filter((r) => provider === undefined || r.provider === provider);
    return c.json({ since: win.since.toISOString(), ...(win.until ? { until: win.until.toISOString() } : {}), identities: rows });
  });

  // Ledger totals per provider, identity, app and model, so the console can show per-model usage.
  // Same window rules as /usage/identities. `by=route_kind` also splits by route_kind for the running-agent count.
  hono.get("/usage/models", async (c) => {
    const win = usageWindow((n) => c.req.query(n), deps.now());
    if (typeof win === "string") return err(400, win);
    const provider = c.req.query("provider");
    if (provider !== undefined && !PROVIDERS.includes(provider as GatewayProvider)) return err(400, "unknown provider");
    const by = c.req.query("by");
    if (by !== undefined && by !== "route_kind") return err(400, "by must be route_kind");
    const rows = (await store.usageByModel(win.since, win.until, by === "route_kind" ? { byRouteKind: true } : undefined)).filter((r) => provider === undefined || r.provider === provider);
    return c.json({ since: win.since.toISOString(), ...(win.until ? { until: win.until.toISOString() } : {}), ...(by ? { by } : {}), models: rows });
  });

  // Client sessions with the split of their served requests over accounts: the account of the latest request is `activeIdentity`,
  // `identities` lists each account the session used with its turns, tokens by type and first and last time. Only requests that carry
  // a session id count. Same window rules as /usage/models. `session` (repeatable or comma separated, at most 500) limits it to those sessions;
  // `prefix` keeps the sessions whose id starts with that text (the answer echoes it, so a client can tell an older gateway that ignores it). Each id and the prefix are at most 128 characters with no control character (400 otherwise).
  // At most MAX_SESSION_ROWS sessions are listed, newest first. Then `truncated` is true and `totals` (per provider and all) still cover every session of the window. Each account entry and each session also carry the ESTIMATED cost
  // (never a bill), `unpricedRequests`, `failedRequests` (not ok, not counted in turns, tokens or cost), tool-call and tool-error counts, and `models`.
  // `failedOnly` lists the (session, account) groups of the window with failed requests and no served request. They are no sessions and not in `totals`; each has the times of its failed requests.
  hono.get("/usage/sessions", async (c) => {
    const win = usageWindow((n) => c.req.query(n), deps.now());
    if (typeof win === "string") return err(400, win);
    const provider = c.req.query("provider");
    if (provider !== undefined && !PROVIDERS.includes(provider as GatewayProvider)) return err(400, "unknown provider");
    const sessionKeys = c.req.queries("session")?.flatMap((v) => v.split(",")).map((v) => v.trim()).filter((v) => v !== "");
    if (sessionKeys && sessionKeys.length > 500) return err(400, "session takes at most 500 ids");
    if (sessionKeys?.some((v) => !validSessionText(v))) return err(400, "each session id must be at most 128 characters with no control character");
    const app = c.req.query("app");
    const prefix = c.req.query("prefix");
    if (prefix !== undefined && !validSessionText(prefix)) return err(400, "prefix must be at most 128 characters with no control character");
    const rows = await store.usageBySession(win.since, win.until, { includeFailedOnly: true, ...(provider ? { provider } : {}), ...(app ? { app } : {}), ...(prefix ? { sessionPrefix: prefix } : {}), ...(sessionKeys && sessionKeys.length > 0 ? { sessionKeys } : {}) });
    // A group with no served request is no session of the list and no part of `totals`. It comes apart as `failedOnly`, so a client can
    // tell that its failed requests (they are in the request ledger) belong to a client session.
    const all = foldSessionUsage(rows.filter((r) => r.turns > 0));
    const failedOnly = rows.filter((r) => r.turns === 0).map((r) => ({ sessionKey: r.sessionKey, provider: r.provider, app: r.app, identity: r.identity, ...(r.project ? { project: r.project } : {}), failedRequests: r.failedRequests, firstTs: r.firstTs, lastTs: r.lastTs }));
    // The cap keeps the newest sessions. The totals always cover every session of the window, so a client never adds up a cut list.
    const cap = deps.maxSessionRows ?? MAX_SESSION_ROWS;
    const truncated = all.length > cap;
    return c.json({ since: win.since.toISOString(), ...(win.until ? { until: win.until.toISOString() } : {}), sessions: truncated ? all.slice(0, cap) : all, truncated, totals: sessionUsageTotals(all), failedOnly, ...(prefix ? { prefix } : {}) });
  });

  // Live in-flight model requests tracked across all gateway replicas.
  // Stale rows older than `INFLIGHT_STALE_MS` (90 s, 3x the 30 s heartbeat) are opportunistically deleted on read.
  hono.get("/usage/inflight", async (c) => {
    const now = deps.now();
    const provider = c.req.query("provider");
    if (provider !== undefined && !PROVIDERS.includes(provider as GatewayProvider)) return err(400, "unknown provider");
    const app = c.req.query("app");
    const staleMs = 90_000;
    const staleBefore = new Date(now.getTime() - staleMs);
    const rows = (await store.listInflight(staleBefore)).filter(
      (r) => (provider === undefined || r.provider === provider) && (app === undefined || r.app === app),
    );
    return c.json({ asOf: now.toISOString(), inflight: rows });
  });

  // Short shared TTL cache + singleflight coalescing for /usage/concurrency so multiple open
  // dashboard tabs share one query. Cache keys include the aligned UTC bucket epoch so a cached
  // count never spills across a bucket boundary rollover.
  type ConcurrencyResponseBody = { asOf: string } & ReturnType<typeof computePeakConcurrencySeries>;
  const CONCURRENCY_CACHE_TTL_MS = 20_000;
  let concurrencyCacheVersion = 0;
  const concurrencyCache = new Map<string, { expiresAt: number; body: ConcurrencyResponseBody }>();
  const concurrencyInflight = new Map<string, Promise<ConcurrencyResponseBody>>();

  const MAX_SAMPLE_COUNT = 1_000_000;
  const MAX_SAMPLE_PROVIDERS = 64;
  const MAX_SAMPLE_FUTURE_SKEW_MS = 5 * 60_000;
  const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

  function parseStrictSampleTimestamp(raw: string): Date | null {
    const match = ISO_TIMESTAMP_RE.exec(raw);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const tz = match[7]!;
    // Validate calendar date/time components so impossible dates like Feb 30 are rejected.
    const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day ||
      check.getUTCHours() !== hour ||
      check.getUTCMinutes() !== minute ||
      check.getUTCSeconds() !== second
    ) {
      return null;
    }
    if (tz !== "Z") {
      const tzHour = Number(tz.slice(1, 3));
      const tzMin = Number(tz.slice(4, 6));
      if (tzHour > 23 || tzMin > 59) return null;
    }
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? new Date(ms) : null;
  }

  // Records a live-parity running-agent concurrency snapshot (including idle K8s pods and host agents)
  // truncated to the 30-second boundary so HA console replicas coalesce via GREATEST.
  hono.post("/usage/concurrency/sample", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return err(400, "invalid JSON body");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return err(400, "body must be a JSON object");
    }
    const body = raw as Record<string, unknown>;
    if (
      typeof body.total !== "number" ||
      !Number.isFinite(body.total) ||
      !Number.isInteger(body.total) ||
      body.total < 0 ||
      body.total > MAX_SAMPLE_COUNT
    ) {
      return err(400, `total must be an integer between 0 and ${MAX_SAMPLE_COUNT}`);
    }
    const serverNow = deps.now();
    const serverNowMs = serverNow.getTime();
    let sampledAt: Date;
    if (body.sampledAt === undefined) {
      sampledAt = serverNow;
    } else if (typeof body.sampledAt === "string") {
      const parsedTs = parseStrictSampleTimestamp(body.sampledAt);
      if (!parsedTs) return err(400, "sampledAt must be a valid ISO timestamp");
      const ms = parsedTs.getTime();
      if (ms > serverNowMs + MAX_SAMPLE_FUTURE_SKEW_MS) {
        return err(400, "sampledAt must not be more than 5 minutes in the future");
      }
      if (ms < serverNowMs - CONCURRENCY_SAMPLE_RETENTION_MS) {
        return err(400, "sampledAt must not be older than 35 days");
      }
      sampledAt = parsedTs;
    } else {
      return err(400, "sampledAt must be a valid ISO timestamp");
    }
    let byProvider: Record<string, number> | undefined;
    if (body.byProvider !== undefined) {
      if (!body.byProvider || typeof body.byProvider !== "object" || Array.isArray(body.byProvider)) {
        return err(400, "byProvider must be an object mapping provider names to integers");
      }
      const entries = Object.entries(body.byProvider as Record<string, unknown>);
      if (entries.length > MAX_SAMPLE_PROVIDERS) {
        return err(400, `byProvider must have at most ${MAX_SAMPLE_PROVIDERS} entries`);
      }
      byProvider = {};
      let sum = 0;
      for (const [key, val] of entries) {
        if (!PROVIDERS.includes(key as GatewayProvider)) {
          return err(400, `unknown provider "${key}" in byProvider`);
        }
        if (
          typeof val !== "number" ||
          !Number.isFinite(val) ||
          !Number.isInteger(val) ||
          val < 0 ||
          val > body.total
        ) {
          return err(400, `byProvider["${key}"] must be an integer between 0 and total (${body.total})`);
        }
        sum += val;
        if (sum > body.total) {
          return err(400, `sum of byProvider values must not exceed total (${body.total})`);
        }
        byProvider[key] = val;
      }
    }
    await store.recordConcurrencySample({
      sampledAt,
      total: body.total,
      ...(byProvider ? { byProvider } : {}),
    });
    // Invalidate cached and in-flight concurrency reads so newly recorded peaks appear immediately
    // and an older in-flight read cannot repopulate stale data into the cache.
    concurrencyCacheVersion += 1;
    concurrencyCache.clear();
    concurrencyInflight.clear();
    return c.json({ ok: true });
  });

  // Peak concurrent running agents over time (sweep-line over active session intervals in gateway_usage,
  // merged with live-parity snapshots from gateway_agent_concurrency_samples).
  // Query params: `range` (24h | 7d | 30d, default 24h), `granularity` (15m | 1h | 6h | 1d, range-checked),
  // optional `provider`. Returns 400 for invalid range/granularity/provider.
  hono.get("/usage/concurrency", async (c) => {
    const now = deps.now();
    const parsed = parseConcurrencyParams(c.req.query("range"), c.req.query("granularity"), now);
    if (typeof parsed === "string") return err(400, parsed);
    const provider = c.req.query("provider");
    if (provider !== undefined && !PROVIDERS.includes(provider as GatewayProvider)) return err(400, "unknown provider");
    const nowMs = now.getTime();
    const bucketEpoch = Math.floor(nowMs / parsed.bucketMs);
    const cacheKey = `${parsed.range}\u0000${parsed.granularity}\u0000${provider ?? ""}\u0000${bucketEpoch}`;
    const cached = concurrencyCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      return c.json(cached.body);
    }
    if (concurrencyCache.size > 64) {
      for (const [k, v] of concurrencyCache) {
        if (v.expiresAt <= nowMs) concurrencyCache.delete(k);
      }
    }
    let inflight = concurrencyInflight.get(cacheKey);
    if (!inflight) {
      const readVersion = concurrencyCacheVersion;
      const promise = (async () => {
        const [{ intervals, truncated, coveredFrom }, samplePeaks] = await Promise.all([
          store.sessionActivityIntervals(parsed.since, parsed.until, {
            ...(provider ? { provider } : {}),
            clipEnd: now,
          }),
          store.concurrencySamplePeaks(parsed.since, parsed.until, parsed.bucketMs, {
            ...(provider ? { provider } : {}),
          }),
        ]);
        const series = computePeakConcurrencySeries(intervals, parsed, { truncated, coveredFrom, samplePeaks });
        const body: ConcurrencyResponseBody = { asOf: now.toISOString(), ...series };
        if (readVersion === concurrencyCacheVersion) {
          concurrencyCache.set(cacheKey, { expiresAt: nowMs + CONCURRENCY_CACHE_TTL_MS, body });
        }
        return body;
      })().finally(() => {
        if (concurrencyInflight.get(cacheKey) === promise) {
          concurrencyInflight.delete(cacheKey);
        }
      });
      inflight = promise;
      concurrencyInflight.set(cacheKey, promise);
    }
    const body = await inflight;
    return c.json(body);
  });

  // Per-day split of the same ledger (apps summed), bucketed in the IANA zone `tz` (default UTC), so the console can chart days.
  // Same window rules as /usage/models; one GROUP BY over the ts range.
  hono.get("/usage/models/daily", async (c) => {
    const win = usageWindow((n) => c.req.query(n), deps.now());
    if (typeof win === "string") return err(400, win);
    const provider = c.req.query("provider");
    if (provider !== undefined && !PROVIDERS.includes(provider as GatewayProvider)) return err(400, "unknown provider");
    const tz = c.req.query("tz") ?? "UTC";
    if (!TOKSCALE_TIME_ZONE_NAMES.has(tz) && tz !== "UTC") return err(400, "tz must be an IANA time zone name");
    // `by=app` keeps the keys apart (each row names its app and the app group). Without it apps are summed, as before.
    const by = c.req.query("by");
    if (by !== undefined && by !== "app") return err(400, "by must be app");
    const byApp = by === "app";
    const found = (await store.usageByModelDaily(win.since, win.until, tz, byApp)).filter((r) => provider === undefined || r.provider === provider);
    const consumers = byApp ? new Map((await read.listApps()).map((a) => [a.name, appConsumer(a)])) : undefined;
    const rows = consumers ? found.map((r) => (r.app === undefined ? r : { ...r, consumer: consumers.get(r.app) ?? consumerOf(r.app) })) : found;
    return c.json({ since: win.since.toISOString(), ...(win.until ? { until: win.until.toISOString() } : {}), tz, ...(byApp ? { by: "app" } : {}), days: rows });
  });

  // Daily tool rollup built by the gateway pod from the ledger (tools-rollup-pg.ts). One row per day, app, provider, identity, model, kind
  // and name, in the rollup zone. ESTIMATES: the ledger keeps distinct tool names per request, so per-name calls are a lower bound.
  // `from` and `to` are inclusive days (YYYY-MM-DD in the rollup zone); filters: app, provider, identity. 503 until the rollup has run once.
  hono.get("/usage/tools/daily", async (c) => {
    const day = (name: string): string | undefined | null => {
      const v = c.req.query(name);
      if (v === undefined) return undefined;
      return validDay(v) ? v : null;
    };
    const from = day("from");
    const to = day("to");
    if (from === null) return err(400, "from must be YYYY-MM-DD");
    if (to === null) return err(400, "to must be YYYY-MM-DD");
    if (from !== undefined && to !== undefined && from > to) return err(400, "from is after to");
    const provider = c.req.query("provider");
    if (provider !== undefined && !PROVIDERS.includes(provider as GatewayProvider)) return err(400, "unknown provider");
    const text = (name: string): string | undefined | null => {
      const v = c.req.query(name);
      if (v === undefined) return undefined;
      return v !== "" && v.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(v) ? v : null;
    };
    const appName = text("app");
    const identity = text("identity");
    if (appName === null) return err(400, "app must be 1 to 256 characters with no control character");
    if (identity === null) return err(400, "identity must be 1 to 256 characters with no control character");
    // Apps are summed unless `by=app` (as GET /usage/models/daily): a smaller answer for a page that needs no app.
    const by = c.req.query("by");
    if (by !== undefined && by !== "app") return err(400, "by must be app");
    const view = await store.usageToolsDaily({ ...(from ? { from } : {}), ...(to ? { to } : {}), ...(appName ? { app: appName } : {}), ...(provider ? { provider } : {}), ...(identity ? { identity } : {}), ...(by === "app" ? { byApp: true } : {}) }, deps.toolsZone ?? "UTC");
    if (!view) return Response.json({ error: "the tool rollup has not run yet", code: "rollup_not_run" }, { status: 503 });
    return c.json({ ...view, ...(by === "app" ? { by: "app" } : {}), estimate: true });
  });

  // The cheap part of the rollup answer (one row read): zone, rolledThrough, toolDataFrom, backfilled, updatedAt. The console polls this
  // and reads the rows only when the revision, or its own query, changed.
  hono.get("/usage/tools/revision", async (c) => {
    const rev = await store.usageToolsRevision(deps.toolsZone ?? "UTC");
    if (!rev) return Response.json({ error: "the tool rollup has not run yet", code: "rollup_not_run" }, { status: 503 });
    return c.json(rev);
  });

  // Daily project rollup built by the gateway pod from the ledger (projects-rollup-pg.ts). One row per day, provider, identity, client and project.
  // `project` is "org/repo" as the wrapper reported it, or "" for requests that reported none (old rows, tools that send nothing). ESTIMATES: costs are
  // the sum of the known request costs, and `unpricedRequests` counts requests with tokens and no price. 503 until the rollup has run once.
  hono.get("/usage/projects/daily", async (c) => {
    const day = (name: string): string | undefined | null => {
      const v = c.req.query(name);
      if (v === undefined) return undefined;
      return validDay(v) ? v : null;
    };
    const recent = c.req.query("recent");
    if (recent !== undefined && recent !== "1") return err(400, "recent must be 1");
    const from = day("from");
    const to = day("to");
    if (from === null) return err(400, "from must be YYYY-MM-DD");
    if (to === null) return err(400, "to must be YYYY-MM-DD");
    if (from !== undefined && to !== undefined && from > to) return err(400, "from is after to");
    if (recent && (from !== undefined || to !== undefined)) return err(400, "recent cannot be combined with from or to");
    const provider = c.req.query("provider");
    if (provider !== undefined && !PROVIDERS.includes(provider as GatewayProvider)) return err(400, "unknown provider");
    const identity = c.req.query("identity");
    if (identity !== undefined && (identity === "" || identity.length > 256 || /[\u0000-\u001f\u007f]/u.test(identity))) return err(400, "identity must be 1 to 256 characters with no control character");
    const by = c.req.query("by");
    if (by !== undefined && by !== "client" && by !== "detail") return err(400, "by must be client or detail");
    const view = await store.usageProjectsDaily({ ...(recent ? { recentAt: deps.now() } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(provider ? { provider } : {}), ...(identity ? { identity } : {}), ...(by === "client" ? { byClient: true } : {}), ...(by === "detail" ? { detail: true } : {}) }, deps.toolsZone ?? "UTC");
    if (!view) return Response.json({ error: "the project rollup has not run yet", code: "rollup_not_run" }, { status: 503 });
    if (by === "detail") {
      const consumers = new Map((await read.listApps()).map(a => [a.name, appConsumer(a)]));
      return c.json({ ...view, by, estimate: true, rows: view.rows.map(r =>
        r.app ? { ...r, consumer: consumers.get(r.app) ?? consumerOf(r.app) } : r) });
    }
    return c.json({ ...view, ...(by === "client" ? { by: "client" } : {}), estimate: true });
  });

  // On-demand imported session slices for one project, using the dates and zone of the project report.
  hono.get("/usage/projects/sessions", async (c) => {
    const project = c.req.query("project");
    const from = c.req.query("from");
    const to = c.req.query("to");
    const zone = c.req.query("zone");
    const provider = c.req.query("provider");
    const identity = c.req.query("identity");
    const offset = c.req.query("offset") ?? "0";
    const validText = (value: string) => value.length <= 320 && !/[\u0000-\u001f\u007f]/u.test(value);
    if (project === undefined || !validText(project)) return err(400, "project is required (empty selects unattributed usage)");
    if (!from || !to || !validProjectReportDates(from, to)) {
      return err(400, `from and to must be inclusive dates spanning at most ${PROJECT_REPORT_MAX_DAYS} days`);
    }
    if (!zone || (!TOKSCALE_TIME_ZONE_NAMES.has(zone) && zone !== "UTC")) return err(400, "zone must be an IANA time zone name");
    if (provider !== undefined && !PROVIDERS.includes(provider as GatewayProvider)) return err(400, "unknown provider");
    if (identity !== undefined && (!identity || !validText(identity))) return err(400, "invalid identity");
    if (!/^\d{1,10}$/u.test(offset) || Number(offset) > 2_147_483_647) return err(400, "invalid offset");
    const view = await store.usageProjectSessions({ project, from, to, zone, provider, identity, offset: Number(offset) }, deps.toolsZone ?? "UTC");
    if (!view) return err(503, "session breakdown unavailable for this project report");
    return c.json(view, 200, { "cache-control": "no-store" });
  });

  hono.get("/usage/projects/retained-sessions", async (c) => {
    const view = await store.usageRetainedSessions();
    if (!view) return err(503, "retained session preview needs a gateway report");
    return c.json(view, 200, { "cache-control": "no-store" });
  });

  // Read-only counts of unattributed usage (no project names, no secrets). 503 when the store has no database.
  hono.get("/usage/projects/diagnostics", async (c) => {
    const view = await store.usageProjectsDiagnostics();
    if (!view) return Response.json({ error: "project diagnostics need the gateway database", code: "not_configured" }, { status: 503 });
    return c.json(view);
  });

  // Imports a batch of host usage history. A new generation adds rows. The store validates reimports.
  hono.post("/usage/history", async (c) => {
    let raw: unknown;
    try {
      raw = await jsonBody(c.req.raw);
    } catch {
      return err(400, "body is not valid JSON");
    }
    const rows = parseHistoryBody(raw);
    if (typeof rows === "string") return err(400, rows);
    await store.upsertUsageHistory(rows);
    return c.json({ imported: rows.length }, 200);
  });

  // Imported history of ONE source (required: sources are different cuts of the same usage and must never be summed together).
  // `generation` is "latest" (default, the newest generation of the source) or one exact ISO instant.
  // `since` and `until` are inclusive days (YYYY-MM-DD, in the zone each row carries); a window leaves out all-time rows (no day). Filters: provider, identity.
  hono.get("/usage/history", async (c) => {
    const source = c.req.query("source");
    if (source === undefined || !HISTORY_SOURCE.test(source)) return err(400, "source is required: one of host-snapshot-models, host-snapshot-daily or host-snapshot-daily-tokens (sources must never be summed together)");
    const day = (name: string): string | undefined | null => {
      const v = c.req.query(name);
      if (v === undefined) return undefined;
      return validDay(v) ? v : null;
    };
    const since = day("since");
    const until = day("until");
    if (since === null) return err(400, "since must be a day, YYYY-MM-DD");
    if (until === null) return err(400, "until must be a day, YYYY-MM-DD (inclusive)");
    const generation = c.req.query("generation") ?? "latest";
    if (generation !== "latest" && !validInstant(generation)) return err(400, "generation must be latest or an ISO instant ending in Z");
    const filter = { source, generation, ...(c.req.query("provider") !== undefined ? { provider: c.req.query("provider") as string } : {}), ...(c.req.query("identity") !== undefined ? { identity: c.req.query("identity") as string } : {}) };
    let rows = await read.usageHistory(filter);
    if (since !== undefined || until !== undefined) rows = rows.filter((r) => r.day !== null && (since === undefined || r.day >= since) && (until === undefined || r.day <= until));
    return c.json({ source, generation, ...(since !== undefined ? { since } : {}), ...(until !== undefined ? { until } : {}), history: rows });
  });

  return hono;
}
