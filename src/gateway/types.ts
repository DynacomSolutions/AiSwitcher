import { REMOVED_PROVIDERS } from "../shared/removed-providers.ts";
import type { ThoughtLevel } from "./telemetry-labels.ts";

/**
 * Every provider the gateway serves: the one runtime list. Console pages and APIs that list providers derive from it, so a new
 * provider shows up everywhere at once. Add a provider here and the compiler lists every table that must answer for it.
 */
export const GATEWAY_PROVIDERS = ["claude", "codex", "kimi", "grok", "zai", "opencode", "gemini", "subq", "bedrock", "grokbuild", "localllm", "basalt"] as const;
export type GatewayProvider = (typeof GATEWAY_PROVIDERS)[number];

/**
 * Authentication model of each gateway provider:
 * - `oauth-subscription`: consumer subscription OAuth/OIDC grant (Claude, Codex, Gemini, Kimi, Grok).
 * - `api-key`: static or exchanged vendor API key (Z.AI, OpenCode Go, SubQ, AWS Bedrock, Grok Build).
 * - `self-hosted`: cluster-internal LLM with no external credential (LocalLLM, Basalt).
 */
export type ProviderAuthModel = "oauth-subscription" | "api-key" | "self-hosted";

export const PROVIDER_AUTH_MODEL: Readonly<Record<GatewayProvider, ProviderAuthModel>> = {
  claude: "oauth-subscription",
  codex: "oauth-subscription",
  gemini: "oauth-subscription",
  kimi: "oauth-subscription",
  grok: "oauth-subscription",
  zai: "api-key",
  opencode: "api-key",
  subq: "api-key",
  bedrock: "api-key",
  grokbuild: "api-key",
  localllm: "self-hosted",
  basalt: "self-hosted",
};

/** Returns the authentication model of a gateway provider. */
export function providerAuthModel(provider: GatewayProvider): ProviderAuthModel {
  return PROVIDER_AUTH_MODEL[provider];
}

/** True when the provider authenticates via a consumer OAuth/OIDC subscription grant. */
export function isOAuthSubscriptionProvider(provider: GatewayProvider): boolean {
  return PROVIDER_AUTH_MODEL[provider] === "oauth-subscription";
}

/**
 * The login route of a Gemini pool app: it takes only the members whose login uses this route. `antigravity`: the Antigravity
 * (Code Assist) logins, which T3 runs with agy. `google-ai-plan`: the Google AI Ultra logins, which T3 runs with OpenCode.
 * Absent: every member (the form before 13 Dec 2026). Only a gemini pool app holds a route.
 */
export const GEMINI_POOL_ROUTES = ["antigravity", "google-ai-plan"] as const;
export type GeminiPoolRoute = (typeof GEMINI_POOL_ROUTES)[number];

/** Kimi, Z.AI and Bedrock choose one style; the other providers have a fixed style. */
export type ApiStyle = "anthropic" | "openai" | "gemini" | "cursor";

export interface GatewayApp {
  name: string;
  owner: string;
  namespace: string;
  provider: GatewayProvider;
  style: ApiStyle;
  target: { kind: "pin"; identity: string } | { kind: "pool"; route?: GeminiPoolRoute };
  models?: string[];
  dailyTokens?: number;
  reservePercent?: number;
  state: "active" | "revoked";
  /** The app group this key belongs to. Absent on old rows: read it with `appConsumer`. */
  consumer?: string;
  /** Optional default `org/repo` project label for requests that omit `X-AIS-Project`. */
  defaultProject?: string;
  createdAt: string;
  lastUsedAt?: string;
}

/**
 * Provider names that end the app part of a key name: every gateway provider, plus the removed ones that old stored keys still carry.
 * Migration 0030 holds the same list in SQL; a test fails when the two differ.
 */
export const CONSUMER_PROVIDER_NAMES: readonly string[] = [...GATEWAY_PROVIDERS, ...REMOVED_PROVIDERS];

const PROVIDER_PART = new RegExp(`^(.+?)-(?:${CONSUMER_PROVIDER_NAMES.join("|")})[0-9]*(?:-|$)`);

/**
 * The consumer (app group) of a key: the name up to the first `-<provider>` part, where the provider is ANY known provider name,
 * with optional digits, followed by `-` or the end of the name. `agents-claude` gives `agents`; `e2e-claude2` gives `e2e`;
 * `t3-claude-kimi-x` gives `t3`. A match at index 0 is skipped (it would leave an empty consumer). A name with no provider
 * part is its own consumer. Never returns an empty string. Migration 0030 applies the same rule in SQL.
 */
export function consumerOf(name: string): string {
  return PROVIDER_PART.exec(name)?.[1] ?? name;
}

/** The stored consumer, or the derived one for a row written before the field existed. */
export function appConsumer(app: Pick<GatewayApp, "name" | "provider" | "consumer">): string {
  return app.consumer && app.consumer.length > 0 ? app.consumer : consumerOf(app.name);
}

/** A valid stored consumer: 1 to 64 characters, lower case letters, digits and hyphens, starting with a letter or digit. */
export const CONSUMER_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface TokenRecord {
  app: string;
  prefix: string;
  hash: string;
  createdAt: string;
  /** Set on the previous token when it is rotated. */
  expiresAt?: string;
  /** The paired device that minted this token (src/gateway/device/app-token.ts). Marks a device token; never inferred from the prefix. */
  device?: string;
}

/** Ledger totals for one provider, identity and app over a window (the admin `GET /usage/identities` row). */
export interface IdentityUsageRow {
  provider: string;
  identity: string;
  app: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Sum of the rows that carry an estimate. */
  estCostUsd: number;
  /** Rows with tokens but no estimate (unpriced model); the cost figure is a floor when above zero. */
  unpricedRequests: number;
  /** Zero-token rows whose named model has no price in the catalogue. Present only when above zero. */
  unpricedZeroTokenRequests?: number;
  requests: number;
}

/** Whether a ledger row came from a model generation route, an account/served route, or a side/other route. */
export type RouteKind = "model" | "account" | "side";

/** Ledger totals for one provider, identity, app and model over a window (the admin `GET /usage/models` row). */
export interface ModelUsageRow extends IdentityUsageRow {
  /** The model the requests used; null when the proxy recorded no model. Never dropped: its tokens still count. */
  model: string | null;
  /** Route kind when `/usage/models` is read with `by=route_kind` (`"model" | "account" | "side" | null`). Absent on default reads and older gateways. */
  routeKind?: RouteKind | null;
  /** Earliest and latest ledger timestamp in the group (ISO instants), for the report's date span. */
  firstTs?: string;
  lastTs?: string;
}

/** Served requests of one client session on one account (the store's `usageBySession` row). A session on several accounts has one row per account. */
export interface SessionIdentityUsageRow {
  sessionKey: string;
  provider: string;
  app: string;
  /** The client tool family, or null when no request named one. */
  client: string | null;
  /** The newest validated project label (`org/repo`) reported by this session/account, if any. */
  project?: string | null;
  identity: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** ESTIMATED cost of the served requests in USD (the same price table as `/usage/models`). Never a provider bill. */
  estCostUsd: number;
  /** Served requests with tokens but no price (unknown model): `estCostUsd` is a floor when above zero. */
  unpricedRequests: number;
  /** Served zero-token requests whose named model has no price in the catalogue. Present only when above zero. */
  unpricedZeroTokenRequests?: number;
  /** Requests of the group that did not end `ok` (rejected, upstream error, client abort). Their tokens and cost are not counted. */
  failedRequests: number;
  /** Tool calls the answers held, and `tool_result` error blocks the requests carried. Counts only: no tool name, input or output. */
  toolCalls: number;
  toolErrors: number;
  /** Distinct models of the served requests, sorted. A request without a model adds none. */
  models: string[];
  firstTs: string;
  lastTs: string;
}

/** One account a session used: its share of the session (the admin `GET /usage/sessions` `identities` entry). */
export interface SessionIdentityUse {
  identity: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estCostUsd: number;
  unpricedRequests: number;
  unpricedZeroTokenRequests?: number;
  failedRequests: number;
  toolCalls: number;
  toolErrors: number;
  models: string[];
  firstTs: string;
  lastTs: string;
}

/** One client session with the split of its served requests over accounts (the admin `GET /usage/sessions` row). */
export interface SessionUsage {
  sessionKey: string;
  provider: string;
  app: string;
  client: string | null;
  /** The newest validated project label (`org/repo`) reported by this session, if any. */
  project?: string | null;
  /** The node of the agent pod, when the admin reports one. Today it does not, so this is usually absent. */
  node?: string;
  /** The account that served the session's latest request. */
  activeIdentity: string;
  /** Every account the session used, newest first. */
  identities: SessionIdentityUse[];
  turns: number;
  /** Sums over every account of the session. `estCostUsd` is an ESTIMATE from tokens and the price table, never a bill. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estCostUsd: number;
  unpricedRequests: number;
  unpricedZeroTokenRequests?: number;
  failedRequests: number;
  toolCalls: number;
  toolErrors: number;
  models: string[];
  firstTs: string;
  lastTs: string;
}

/** Totals of a set of sessions (admin `GET /usage/sessions` `totals`). The cost is an ESTIMATE, never a bill. */
export interface SessionUsageTotal {
  sessions: number;
  requests: number;
  failedRequests: number;
  tokens: number;
  estCostUsd: number;
  unpricedRequests: number;
  toolCalls: number;
  toolErrors: number;
}

export interface SessionUsageTotals {
  byProvider: Array<{ provider: string } & SessionUsageTotal>;
  all: SessionUsageTotal;
}

/** Ledger totals for one day, provider, identity and model (the admin `GET /usage/models/daily` row). Apps are summed unless the read asks `by=app`. */
export interface ModelDailyUsageRow {
  /** Calendar day "YYYY-MM-DD" in the zone the request named. */
  day: string;
  provider: string;
  identity: string;
  /** The gateway key. Set only on a `by=app` read; absent when apps are summed. */
  app?: string;
  /** The app group of the key. Set by the admin route on a `by=app` read only. */
  consumer?: string;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estCostUsd: number;
  unpricedRequests: number;
  unpricedZeroTokenRequests?: number;
  requests: number;
}

export interface UsageRow {
  ts: string;
  app: string;
  provider: GatewayProvider;
  identity: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  /** Part of outputTokens. Absent when the upstream gives no reasoning count. */
  reasoningTokens?: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Subset of cacheWriteTokens billed at Anthropic's 1-hour ephemeral cache write rate. */
  cacheWrite1hTokens?: number;
  estCostUsd?: number;
  status: string;
  httpStatus: number;
  latencyMs: number;
  streamed: boolean;
  /** The client's own session id (Claude Code `x-claude-code-session-id`, Codex `session-id`), when the request carried one. See `session-key.ts`. */
  sessionKey?: string;
  /** The client tool family from its user agent, for example `claude-cli` or `codex_exec`. */
  client?: string;
  /** The project `org/repo` the wrapper reported in `X-AIS-Project` (shape-checked, see `shared/project-label.ts`). Absent when the client sent none. */
  project?: string;
  /** Milliseconds from the request's arrival to the first upstream body byte. Absent when no upstream body byte arrived. */
  ttfbMs?: number;
  /** Why the model stopped: Anthropic `stop_reason`, Chat Completions `finish_reason`, or the Responses terminal `status` (the reason when `incomplete`). */
  stopReason?: string;
  /** Tool calls in the answer. Absent when the response was not read; 0 when it held none. */
  toolCalls?: number;
  /** Distinct tool names of the answer: at most 32, each at most 64 characters. Names only, never tool input or output. */
  toolNames?: string[];
  /** `tool_result` blocks with `is_error: true` in the last message of the request (Anthropic Messages only). */
  toolErrors?: number;
  /** Route classification: "model" for generation routes, "account" for account/served routes, "side" for lists, probes and other routes. */
  routeKind?: RouteKind;
  /** The model name the gateway read from the request. For a Gemini public call it is the levelled id (the client name with the thinking level applied), not the original client name. `model` is the one the upstream reported in its answer (the requested name only when the answer names none). Absent when the request named no model. */
  requestedModel?: string;
  /** Normalized thinking/reasoning level extracted from the request (`low`, `medium`, `high`, `xhigh`, `max`, `none`). Absent on legacy rows. */
  thoughtLevel?: ThoughtLevel;
  /** 1-based upstream attempt number within a single incoming request (1 for the first upstream call, 2 for the first retry/failover, etc.). Absent when no upstream attempt ran. */
  attempt?: number;
  /** Per-attempt idempotency key (`<requestId>:<attempt>`) distinguishing retries from each other and from the final response. Absent when no upstream attempt ran. */
  attemptKey?: string;
}

/** One deduplicated out-of-band `agy` telemetry event passed to `GatewayStore.ingestAgyTelemetry`. */
export interface AgyTelemetryStoreEntry {
  eventKey: string;
  identity: string;
  sessionId: string;
  invocationId: string;
  row: UsageRow;
}

/** Result of `GatewayStore.ingestAgyTelemetry`. `acceptedKeys` lists only newly stored keys. */
export interface AgyTelemetryIngestResult {
  accepted: number;
  duplicates: number;
  acceptedKeys: string[];
}

/** One live in-flight model request tracked across gateway replicas (`gateway_inflight_requests` / `GET /usage/inflight`). */
export interface InflightRequestRow {
  requestId: string;
  replicaId: string;
  app: string;
  provider: string;
  identity: string;
  sessionKey: string | null;
  model: string | null;
  /** The validated project label (`org/repo`) reported for this in-flight request, if any. */
  project?: string | null;
  startedAt: string;
  heartbeatAt: string;
}

/** One imported history figure. A null `day` is an all-time figure; a null `model` covers every model of the day. */
export interface UsageHistoryRow {
  /** Where the figures came from, for example "host-snapshot-models". Part of the key, so two sources never overwrite each other. Never add the figures of two sources together. */
  source: string;
  /** The import generation as an ISO instant (the snapshot's generation time). Part of the key. A new generation adds rows. A reimport can update the accepted rows. */
  generation: string;
  provider: string;
  identity: string;
  /** Calendar day "YYYY-MM-DD", or null for an all-time figure. */
  day: string | null;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  messages: number;
  estCostUsd: number;
  /** First and last day (YYYY-MM-DD, in `zone`) the imported result covers, so a reader can trim the overlap with the ledger. Null when unknown. */
  firstDay: string | null;
  lastDay: string | null;
  /** The IANA zone the days of the host figures are bucketed in. */
  zone: string;
}

/** Which history rows to read. `generation` is "latest" (the newest generation of each source, the default) or one exact generation instant. */
export interface UsageHistoryFilter {
  source?: string;
  provider?: string;
  identity?: string;
  generation?: string;
}

/** A stored history row, with the time of its latest import. */
export interface UsageHistoryStored extends UsageHistoryRow {
  importedAt: string;
}

/**
 * One row of the daily tool rollup (`GET /usage/tools/daily`): a day, app, provider, identity, model, kind and name.
 * Kind `conversation` (name "") holds the prompt side of every request, and the output of requests with no tool call.
 * The other kinds hold the output of requests with tool calls, split evenly over the distinct tool names of each request.
 * ESTIMATES: the ledger stores distinct names per request, not one entry per call.
 */
export interface ToolsDailyRow {
  /** Calendar day "YYYY-MM-DD" in the rollup zone. */
  day: string;
  app: string;
  provider: string;
  identity: string;
  model: string | null;
  kind: string;
  /** The raw tool name (an MCP tool keeps its full `mcp__server__tool` name). Empty for `conversation`. */
  name: string;
  /** Requests counted on the row. A request with tools counts once on the conversation row and once on each of its names, so do not add this across kinds. */
  requests: number;
  /** Named tool calls: a LOWER BOUND per name (one per request naming it). Summed over all rows it equals the exact ledger `tool_calls`. */
  toolCalls: number;
  /** `tool_result` errors of the request, on the `(unattributed)` row: the ledger cannot tie an error to a name. */
  toolErrors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** ESTIMATED USD: the ledger cost of the group less the list-rate cost of the output moved to tool rows (never below 0). */
  estCostUsd: number;
}

export interface ToolsDailyFilter {
  /** Inclusive "YYYY-MM-DD" days in the rollup zone. */
  from?: string;
  to?: string;
  app?: string;
  provider?: string;
  identity?: string;
  /** Keep the apps apart. Default: apps are summed, so a row has no distinct app and the answer is smaller. */
  byApp?: boolean;
}

/** The cheap part of a rollup answer: enough to tell whether anything changed. One row read. */
export interface ToolsRevision {
  /** The IANA zone of every day key of the served rollup. */
  zone: string;
  /** First day not yet rolled up. Days before it are final apart from late rows. */
  rolledThrough: string;
  /** First day that has a request with a tool column (migration 0023 and later), or null when none was seen. Earlier days count as `conversation` only. */
  toolDataFrom: string | null;
  /** True once a full pass reached today for this zone (the first backfill, or a rebuild after a zone change, is done). */
  backfilled: boolean;
  /** Latest write of the served rollup (ISO instant). */
  updatedAt: string;
}

export interface ToolsDailyView extends ToolsRevision {
  rows: ToolsDailyRow[];
  /** True when more rows matched than the row cap. The NEWEST days are kept. */
  truncated: boolean;
  /** When truncated: the oldest day kept. Days before it are missing. */
  truncatedBefore: string | null;
}

/** One day of usage of one project for one provider, account and client. `project` is "" for requests that reported none. */
export interface ProjectsDailyRow {
  model?: string | null;
  app?: string;
  consumer?: string;
  day: string;
  provider: string;
  identity: string;
  /** The client family of the user agent, or "" when unknown. */
  client: string;
  project: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** ESTIMATE: the sum of the known request costs. Requests with tokens and no price are counted in `unpricedRequests`, never as zero cost. */
  estCostUsd: number;
  unpricedRequests: number;
  /** Instant of the latest request of the row (ISO). */
  lastTs: string | null;
}

export interface ProjectsDailyFilter {
  detail?: boolean;
  /** Use the bounded console window, in the zone of the report that is served. */
  recentAt?: Date;
  /** Inclusive "YYYY-MM-DD" days in the rollup zone. */
  from?: string;
  to?: string;
  provider?: string;
  identity?: string;
  /** Keep the clients apart. Default: clients are summed, so a row has client "" and the answer is smaller. */
  byClient?: boolean;
}

export interface ProjectsRevision {
  zone: string;
  rolledThrough: string;
  /** First day with a request that reported a project (migration 0036 and a wrapper that sends it), or null when none was seen. */
  projectDataFrom: string | null;
  backfilled: boolean;
  updatedAt: string;
}

export interface ProjectsDailyView extends ProjectsRevision {
  rows: ProjectsDailyRow[];
  truncated: boolean;
  truncatedBefore: string | null;
}

/** One bucket of ledger rows without a project label (counts only, no content). */
export interface UnattributedBucket {
  /** `YYYY-MM` (UTC). */
  month: string;
  /** `tr` (transcript history), `hh` (host history) or `live` (a gateway request). */
  source: "tr" | "hh" | "live";
  provider: string;
  identity: string;
  app: string;
  requests: number;
  estCostUsd: number;
  tokens: number;
}

/** Aggregate counts of the historical project recovery pass. Never holds a session id, a folder or a label. */
export interface ProjectRecoveryDiagnostics {
  nestedClaudePreview?: {
    scannedSessionDays: number; truncated: boolean; newlyResolvedSessionDays: number; conflicts: number; rows: number; tokens: number; estCostUsd: number;
  } | null;
  /** The pass version of this build. */
  version: number;
  /** The version the stored cursor belongs to (null before the first pass). */
  stateVersion: number | null;
  /** The pass has read every UTC day before this one. */
  doneThrough: string | null;
  /**
   * Counts of every blank or recovered historical `tr:` and `hh:` row, by month, provider and category. The categories of a month add up to
   * its rows. `rows` counts priced and unpriced rows, billable or not; `unpricedRows` (no price, so no cost in `estCostUsd`) and
   * `nonbillableRows` are included in `rows`. `sessionDays` counts distinct sessions per day, so a month adds a session once per day.
   */
  byMonthProviderCategory: Array<{ month: string; provider: string; category: string; sessionDays: number; rows: number; unpricedRows: number; nonbillableRows: number; tokens: number; estCostUsd: number }>;
  /** TimescaleDB compression of the ledger: null when the ledger is not a hypertable. A compressed day is read but never changed. */
  compression: { compressedChunks: number; policy: boolean } | null;
  /**
   * The statistics above against a live recount of the same rows in the ledger, by month, for the days before `doneThrough`. A month
   * with a difference holds rows that the ingest added after their day was read. Null when the recount timed out.
   */
  reconciliation: Array<{ month: string; ledgerRows: number; statsRows: number; ledgerTokens: number; statsTokens: number; ledgerCostUsd: number; statsCostUsd: number }> | null;
}

/** Read-only counts that show where unattributed usage comes from. Never holds a secret or a project name. */
export interface RetainedSessionPreview {
  zone: string;
  rows: Array<{
    provider: string; reason: string;
    /** Set on `unmatched_balance` rows: why the group stays unmatched. */
    mismatch?: string;
    requests: number; tokens: number; estCostUsd: number;
    /**
     * Only on `cost` and `cost_float_replay` rows. Per disputed key (day, provider, account, client, app, model): matched raw numeric
     * minus daily numeric, as exact decimal strings. Signed sum, sum of absolute values and the largest absolute value, in USD.
     */
    costDifference?: { disputedKeys: number; signedUsd: string; absoluteUsd: string; maxAbsoluteUsd: string };
  }>;
}

export interface ProjectsDiagnostics {
  generatedAt: string;
  unattributedByMonthSource: UnattributedBucket[];
  /** True when more buckets exist than the list holds. */
  unattributedTruncated: boolean;
  unattributedTotals: Array<{ month: string; source: "tr" | "hh" | "live"; requests: number; estCostUsd: number }>;
  transcriptFileStats: Array<{ tool: string; hasProject: boolean; staleMetadata: boolean; files: number }>;
  historicalFileStateStats: Array<{ status: string; error: string | null; files: number; skippedRecords?: number }>;
  /** Session-archive ingest state by status, error, whether a project is known and the attribution version. */
  historicalSessionStateStats: Array<{ status: string; error: string | null; hasProject: boolean; attributionVersion: number; files: number; skippedRecords?: number }>;
  /** Rows left in the rolled-up table with no project, by month, provider and identity (largest cost first). */
  postRollupUnattributed: Array<{ month: string; provider: string; identity: string; estCostUsd: number; requests: number; tokens: number }>;
  postRollupUnattributedTotals: Array<{ month: string; estCostUsd: number; requests: number; tokens: number }>;
  /** What the historical project recovery pass found: recovered rows and the categories that stay unresolved. */
  projectRecovery: ProjectRecoveryDiagnostics;
  /** First retained replacement batch versus current daily balances. No request-level inference. */
  retainedComparison?: { zone: string; rows: Array<{
    provider: string; comparison: string; groups: number; previousBlankUsd: number | null; currentBlankUsd: number | null;
    increasesUsd?: number; decreasesUsd?: number;
    singleProjectLoss?: { groups: number; requests: number; tokens: number; estCostUsd: number };
  }> } | null;
  /** Missing on older gateways. Null when the read-only publication check failed. */
  historyPublication?: {
    paused: boolean | null;
    requiredVersion: number;
    snapshotSources: number;
    staleSources: number;
    missingSources: number;
    blockedAccounts: number;
    coverage?: {
      activeRows: number;
      uncoveredRows: number;
      uncoveredAccounts: number;
      gaps?: Array<{ provider: string; reason: string; rows: number }>;
      snapshotZones: number;
      bedrockEvidence: { pricedAccountDays: number; matchedAccountDays: number; unverifiedModelDays: number } | null;
    };
  } | null;
  /** Top 20 (provider, model) pairs of ledger rows with tokens and no cost (`est_cost_usd IS NULL`): the models still to price. */
  unpricedByProviderModel: Array<{ provider: string; model: string; requests: number; tokens: number }>;
  /** Archive file counts by month, tool and whether a project is known. `kind` names the tool for session files. */
  archiveCoverageByMonth: {
    transcriptFiles: Array<{ month: string; tool: string; hasProject: boolean; files: number }>;
    sessionFiles: Array<{ month: string; tool: string; hasProject: boolean; files: number }>;
  };
  liveCutoffs: {
    identities: Array<{ provider: string; identity: string; cutoff: string }>;
    pools: Array<{ provider: string; cutoff: string }>;
    /** Set when a cutoff query failed or timed out; the other diagnostics parts stay intact. */
    error?: string;
  };
}

export interface ProjectSessionsFilter {
  project: string;
  from: string;
  to: string;
  zone: string;
  provider?: string;
  identity?: string;
  offset: number;
}

export interface ProjectSessionAmounts {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estCostUsd: number;
  unpricedRequests: number;
}

export interface ProjectSessionSlice extends ProjectSessionAmounts {
  provider: string;
  client: string;
  sessionKey: string;
  identity: string;
  accountCount: number;
  sessionTotal: ProjectSessionAmounts;
  /** False when the report inferred a project that the imported ledger row did not name. */
  projectVerified: boolean;
  /** A corroborating gateway app. Without one the native session is scoped to its account. */
  app: string | null;
}

export interface ProjectSessionsView {
  project: string;
  from: string;
  to: string;
  zone: string;
  estimate: true;
  slices: ProjectSessionSlice[];
  nextOffset: number | null;
  totals: {
    sessions: ProjectSessionAmounts;
    withoutSession: ProjectSessionAmounts;
    unverifiedProject: ProjectSessionAmounts;
    other: ProjectSessionAmounts;
  };
}
