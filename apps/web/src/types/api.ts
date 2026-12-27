/** Shared API types for the AIS console server. Mirrors docs/API.md plus the
 * underlying CLI result shapes (limits/usage/resume) it forwards verbatim. */

/** A gateway-only provider: no wrapper, its rows come from the gateway only (gemini: Google One AI login; subq, bedrock and grokbuild: API key; localllm and basalt: cluster env). */
export type GatewayOnlyTool = "gemini" | "subq" | "bedrock" | "grokbuild" | "localllm" | "basalt";
export type ToolName = "claude" | "codex" | "grok" | "kimi" | "zai" | "pi" | "opencode";

export interface Identity {
  name: string;
  label: string;
  description?: string;
  configDir: string;
  directories?: string[];
  aliases?: string[];
  /** True only for a retired identity: kept for usage history, never launched. */
  retired?: boolean;
  /** A gateway-only login (gemini) that is left out, and why. `retired` also sets `retired`. */
  excluded?: "retired" | "pool" | "unknown" | "unreadable";
  /** Present only for a pool row: the Claude identity that owns a swap pool, or Gemini's derived `agent-pool`. */
  swapPool?: { accounts: string[]; active?: string };
  /** ISO timestamp of the retirement, when recorded. */
  retiredAt?: string;
}

export interface PoolResetCandidate {
  identity: string;
  creditId: string;
  creditExpiresAt: number;
  weeklyReset: number;
}

export interface PoolResetReview {
  tool: ToolName;
  pool: string;
  observedAt: number;
  percent?: number;
  complete: boolean;
  verifiedResetAt?: number;
  members: string[];
  availability: "available" | "below_threshold" | "unavailable" | "no_credit" | "unsupported";
  candidate?: PoolResetCandidate;
}

export interface PoolResetConfirmation {
  candidate: PoolResetCandidate;
  redeemRequestId: string;
}

export type PoolResetResult =
  | { status: "changed"; review: PoolResetReview }
  | { status: "already_attempted" }
  | { status: "pending" | "confirmed" | "declined" };

/** Automatic reset is a pool setting only. A member can show the last claim that its pool made. */
export interface AutoResetLastClaim {
  pool: string;
  identity: string;
  startedAt: string;
  creditExpiresAt?: string;
  status: "pending" | "reset" | "rejected" | "unknown";
}
export interface AutoResetStatus {
  name: string;
  enabled: boolean;
  lastClaim?: AutoResetLastClaim;
}
export type AutoResetPoolStatus = AutoResetStatus & { members: string[] };
export type AutoResetProvider = "codex" | "claude";
export type AutoResetProviderView =
  | { provider: AutoResetProvider; supported: true; pools: AutoResetPoolStatus[]; memberClaims: Record<string, AutoResetLastClaim> }
  | { provider: string; supported: false; reason: string };
export type AutoResetResponse = { configured: false } | { configured: true; providers: AutoResetProviderView[] };

/* Status */

export interface ToolStatus {
  toolName: string;
  realBinaryName: string;
  registryPath: string;
  registryExists: boolean;
  binaryPath: string | null;
}

export interface StatusResponse {
  ok: boolean;
  version: string;
  uptimeS: number;
  home: string;
  aisHome: string;
  tools: ToolStatus[];
  /** "store": a cluster console reads sessions from the transcript archive and has no host transcripts. "files": a host install. */
  sessionsSource?: "store" | "files";
}

/* Running agents */

/** The running agents of one gateway app and provider. */
export interface GatewayAgentGroup {
  app: string;
  provider: string;
  sessions: number;
  /** How many of `sessions` are agents with no session id (one per account). */
  noSessionId: number;
  /** The account that served the latest request of each session, with the sessions it serves now. Idle agent pods are not listed. */
  identities: Array<{ identity: string; sessions: number }>;
  /** Null for a group of idle agent pods only. */
  lastSeen: string | null;
}

/** Activity state of a running gateway agent. */
export type GatewayAgentState = "working" | "waiting" | "idle";

/** One account used by a running agent session. */
export interface GatewayAgentAccount {
  identity: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  firstSeen: string;
  lastSeen: string;
}

/** One running agent session from the gateway session ledger. */
export interface GatewayAgentSession {
  /** The client session id, or null for an agent with no session id (then `noSessionId` is true). */
  sessionId: string | null;
  /** True only for an agent with no session id. */
  noSessionId?: true;
  app: string;
  provider: string;
  identity: string;
  startedAt: string;
  lastRequestAt: string;
  requests: number;
  /** Whether this agent currently has a model request in flight (`working`) or is between turns (`waiting`). */
  state?: GatewayAgentState;
  /** Number of live in-flight model requests for this agent. */
  inFlight?: number;
  /** Validated project label (`org/repo`) when known, or null when unattributed. */
  project?: string | null;
  /** How the gateway routed this agent. */
  route: "pool" | "pin" | "unknown";
  /** The AIS pool name when `route` is "pool" (null when unknown), else null. */
  pool: string | null;
  /** Every account the session used with its turns and tokens, newest first. */
  accounts: GatewayAgentAccount[];
}

/** A request group not explained by any listed session when the session list is truncated. */
export interface GatewayAgentUnlisted {
  app: string;
  provider: string;
  identity: string;
  requests: number;
  lastRequestAt: string;
}

/** A running agent pod with no request in the window. */
export interface GatewayAgentIdle {
  app: string;
  provider: string;
  identity: string;
  route: "pool" | "pin" | "unknown";
  pool: string | null;
  startedAt: string;
  state?: GatewayAgentState;
  inFlight?: number;
  /** Validated project label (`org/repo`) when known, or null when unattributed. */
  project?: string | null;
}

/** Per-project count of running agents. Every distinct project appears individually; unattributed agents use `project: null`, and agents omitted by a truncated gateway session list use `project: null, unlisted: true`. */
export interface GatewayAgentProject {
  /** Normalized project label (`org/repo`), or null for unattributed / unlisted running agents. */
  project: string | null;
  /** True when this bucket holds agents not returned by the gateway because its session list was truncated. Their project and state are unknown. */
  unlisted?: boolean;
  total: number;
  working: number;
  waiting: number;
  idle: number;
}

/** The count of running agents from the gateway session ledger. `total` is null exactly when `error` is set. */
export interface GatewayAgents {
  source: "gateway-sessions";
  /** The rule as text, for example "gateway sessions active in the last 10 min, plus one per app and account with model requests but no session id". */
  rule: string;
  windowMinutes: number;
  total: number | null;
  /** How many of `total` are agents with no session id (one per app, provider and account). */
  noSessionId: number;
  groups: GatewayAgentGroup[];
  /** Every running agent session, newest request first. Optional for tolerance of older API responses. */
  sessions?: GatewayAgentSession[];
  /** Only when `truncated`: request groups that no listed session names. They are not in `total`. */
  unlisted?: GatewayAgentUnlisted[];
  /** True when the gateway cut its session list: `total` is complete, `groups` cover the newest sessions. */
  truncated: boolean;
  /** Running agent pods with no request in the window. They are in `total` and `groups`. */
  idle?: GatewayAgentIdle[];
  /** Live breakdown of running agents by project (`sum(projects.total) === total`). Optional for older API responses. */
  projects?: GatewayAgentProject[];
  /** Short facts that limit the count, for example a failed pod list. */
  notes?: string[];
  error: string | null;
  asOf: string;
}

/** One agent session of the gateway ledger, active or finished, from any node. */
export interface GatewaySessionRow {
  sessionId: string;
  app: string;
  provider: string;
  identity: string;
  identities: Array<{ identity: string; requests: number; firstSeen: string; lastSeen: string }>;
  client: string | null;
  startedAt: string;
  lastRequestAt: string;
  requests: number;
  failedRequests: number;
  active: boolean;
  transcript: { status: "not-served"; node: string | null; note: string };
}

/** `GET /api/sessions/gateway`. `error` is set exactly when the ledger cannot be read; `total` is then null. */
export interface GatewaySessionsResponse {
  sessions: GatewaySessionRow[];
  total: number | null;
  activeCount: number | null;
  truncated: boolean;
  days: number;
  rule: string;
  error: string | null;
  asOf: string;
}

/** `GET /api/processes`: the running agents, counted from the gateway session ledger only. */
export interface ProcessesResponse {
  gateway: GatewayAgents;
}

export type ConcurrencyRange = "24h" | "7d" | "30d";
export type ConcurrencyGranularity = "15m" | "1h" | "6h" | "1d";

export interface PeakConcurrencyBucket {
  ts: string;
  endTs: string;
  peak: number;
  sessions: number;
  /** True when backed by a persisted live-parity concurrency snapshot (preserved even if ledger history was truncated). */
  sampled?: boolean;
}

/** `GET /api/dashboard/concurrency`: sweep-line peak concurrent running agents over time. */
export interface PeakConcurrencyResponse {
  range: ConcurrencyRange;
  granularity: ConcurrencyGranularity;
  since: string;
  until: string;
  bucketMs: number;
  rangePeak: number | null;
  rangePeakAt: string | null;
  averagePeak: number | null;
  currentRunning: number | null;
  /** Timestamp (`asOf`) of the `agents` snapshot that produced `currentRunning` (null when `currentRunning` is null). */
  currentRunningAsOf: string | null;
  totalSessions: number;
  truncated: boolean;
  /** When `truncated` is true, earliest ISO UTC timestamp with complete coverage (null otherwise). */
  coveredFrom: string | null;
  buckets: PeakConcurrencyBucket[];
  asOf: string;
  unsupported?: boolean;
  error: string | null;
}

/* Spend guard */

export interface SpendGuardAccountState {
  accountId: string;
  profile: string;
  region?: string;
  budgetName?: string;
  budgetLimitUsd?: number;
  budgetActualUsd?: number;
  budgetTimeUnit?: string;
  periodStart?: string;
  periodEnd?: string;
  localEstimateUsd: number;
  realReportedUsd?: number;
  effectiveUsd: number;
  breached: boolean;
  enforced: boolean;
  degraded: boolean;
  reason?: string;
  identities: string[];
  computedAt: string;
}

export interface SpendGuardKillRecord {
  pid: number;
  tool: string;
  identity: string;
  accountId: string;
  command: string;
  signal: "SIGTERM" | "SIGKILL" | "ALREADY-GONE";
  reason: string;
  at: string;
}

export interface SpendGuardResponse {
  ok: true;
  running: boolean;
  config: { intervalS: number; killGraceS: number; mode: "warn" | "enforce" };
  lastCycleAt: string | null;
  lastError: string | null;
  accounts: SpendGuardAccountState[];
  recentKills: SpendGuardKillRecord[];
}

/* Identities */

export interface IdentityDto extends Identity {
  configDirExists: boolean;
  /** Explicit session colour (normalised #rrggbb) when the identity sets one. */
  colour?: string;
  /** Always present: `colour` when set, otherwise the stable auto palette
   * colour for (tool, name). */
  effectiveColour: string;
  /** Codex only: "device" (default) or "browser" sign-in. */
  codexLoginMethod?: "device" | "browser";
}

export interface ChromeProfileOverrideDto {
  directories: string[];
  targetIdentity: string;
  label?: string;
}

/** What retirement removed: paths only, never credential values. */
export interface RetirePurgeReport {
  removed: string[];
  warnings: string[];
}

export interface RetireResultDto extends RegistryDto {
  purge: RetirePurgeReport;
}

export interface RegistryDto {
  /** `gemini` is a gateway-only provider: no wrapper, so its row is read-only. */
  toolName: ToolName | GatewayOnlyTool;
  /** True when the identities come from the gateway member store and wrapper actions do not apply. */
  readOnly?: true;
  path: string;
  identities: IdentityDto[];
  chromeProfileOverrides?: ChromeProfileOverrideDto[];
}

export interface RegistriesResponse {
  registries: RegistryDto[];
}

export interface AddGatewayIdentityBody {
  name: string;
  label: string;
  description?: string;
  /** Existing swap pool of the tool; the new identity joins its members. */
  pool?: string;
}

export interface AddGatewayIdentityResponse {
  tool: "claude" | "codex" | GatewayOnlyTool;
  identity: { name: string; label: string; description?: string; configDir: string };
  pool?: string;
  registryVersion: number;
}

export interface CreateIdentityBody {
  name: string;
  label: string;
  description?: string;
  configDir: string;
  directories?: string[];
  aliases?: string[];
  apiKey?: string;
}

export interface PatchIdentityBody {
  label?: string;
  description?: string;
  configDir?: string;
  /** #rgb or #rrggbb; "" clears an explicit colour (back to auto). */
  colour?: string;
  /** Codex only. */
  codexLoginMethod?: "device" | "browser";
}

/* Limits */

export type LimitCategory = "session" | "week" | "month" | "other";

export interface LimitWindow {
  label: string;
  category: LimitCategory;
  usedPercent: number;
  /** Already human-formatted by each adapter; render as-is. */
  resetsAt?: string;
  resetsAtMs?: number;
  note?: string;
  /** A weekly window scoped to one model, e.g. "Fable". */
  model?: string;
}

/** Paid capacity past the standard windows: Claude extra usage, Codex credits. */
export interface ExtraUsageInfo {
  enabled: boolean;
  available: boolean;
  usedPercent?: number;
  label: string;
  stale?: boolean;
  capturedAt?: string;
}

export interface OverageInfo {
  active: boolean;
  label: string;
  spentUsd?: number;
  limitUsd?: number;
}

/** A manually-spendable reset the provider grants the account (e.g. codex's
 * "Full reset (Weekly + 5 hr)"). Present only when at least one is usable
 * right now. */
export type ResetGrantKind = "full" | "fable" | "other";

export interface ResetGrant {
  id: string;
  label?: string;
  kind: ResetGrantKind;
  resetsLeft: number;
  usableNow: boolean;
  paused: boolean;
  endsAt?: string;
}

export interface ManualResetInfo {
  availableCount: number;
  label?: string;
  expiresAt?: string;
  /** Claude: every reset grant, usable or not (full and Fable-only). */
  grants?: ResetGrant[];
  cooldownUntil?: string;
  /** When the provider last reported the grant list. */
  grantsCapturedAt?: string;
  /** Codex: each currently available credit with its exact provider expiry. */
  creditExpiries?: { id: string; label?: string; endsAt: string }[];
  /** Codex: when the gateway read this credit list from OpenAI. */
  readAt?: string;
  /** True when prior reset data remains after the latest read failed or omitted it. */
  stale?: boolean;
  /** Local query state: when this console spent a Codex reset. The use button stays hidden for a short time. */
  spentAt?: number;
}

export interface UseResetResult {
  identity: string;
  grantId: string;
  result: string;
  resetsLeft?: number;
  cleared: string[];
  cooldownUntil?: string;
}

export interface UseCodexResetResult {
  identity: string;
  result: "reset" | "nothing_to_reset" | "no_credit" | "already_redeemed";
  windowsReset: number;
  reconciliation?: { status: "confirmed" | "pending" | "not_needed"; usage?: ToolLimitResult };
}

export type LimitFetchStatus = "live" | "cached" | "unavailable" | "pending";

/** The account behind an identity's login. Never holds a secret. */
export interface AccountInfo {
  email?: string;
  label?: string;
  accountId?: string;
  organization?: string;
  /** One entry per provider login, for tools whose file holds several. */
  logins?: Array<{ provider: string; email?: string; label?: string; accountId?: string }>;
  source: "gateway-member" | "folder";
  mismatch?: { folderEmail?: string; folderAccountId?: string };
  /** Other identities of the same tool on the same account. */
  sharedWith?: string[];
}

/**
 * One Google One AI login's own gateway traffic over a window. Usage, never a quota.
 * `no-activity` says the gateway served no request in the window. `error` says the ledger could not be read.
 */
export interface LimitLedger {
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

/** A hold the gateway set on a Google One AI member or model: why it rests and when it serves again. */
export interface LimitHold {
  kind: "rate" | "quota" | "model_capacity";
  /** ISO time when the hold ends. */
  until: string;
  /** A Google reason code or a short slug, never the upstream's message text. */
  reason: string;
  model?: string;
  /** Quota holds: the model family that has no quota; the other families of the member still serve. */
  family?: string;
  /** The gateway replica (pod) that set this hold. Holds live in the memory of one replica, so a different replica may not show it. */
  replica?: string;
}

export interface ToolLimitResult {
  /** `gemini` (Google One AI Ultra) has no wrapper: its rows come from the gateway only. */
  toolName: ToolName | GatewayOnlyTool;
  /** The upstream provider these windows belong to — the grouping key for
   * provider-first views. A multi-provider client (pi, opencode) answers for
   * several providers from one identity, one result per provider. */
  provider: string;
  identity: Identity;
  windows: LimitWindow[];
  status: LimitFetchStatus;
  error?: string;
  capturedAt?: string;
  overage?: OverageInfo;
  /** Codex credits, Claude extra usage and the Google One AI credits. */
  extraUsage?: ExtraUsageInfo;
  manualReset?: ManualResetInfo;
  /** Holds that stand now (Google One AI). */
  holds?: LimitHold[];
  /** Google AI Ultra: the gateway could not verify the current allowance. */
  quotaUnknown?: true;
  /** Monthly allowance reported by Google for this Google AI Ultra account. */
  geminiUltra?: {
    capturedAt: number;
    remainingPercent: number;
    resetAt?: number;
    modelShares?: { model: string; percent: number }[];
  };
  /** Google One AI: this login's own gateway traffic over a window. */
  ledger?: LimitLedger;
  /** Google One AI: a live reading with a part missing, and why (for example Google gave no weekly limit). */
  note?: string;
  /** True when the Gateway credential store owns this provider identity. */
  gatewayManaged?: boolean;
  account?: AccountInfo;
  /** Short account plan label from real wire data, e.g. "Max 20x", "Plus", "Go".
   * Absent when the provider exposes no plan or it could not be read: render nothing then. */
  plan?: string;
  /** Claude gateway rows: the provider says this member has no 5-hour session limit. The page shows a session row with no percentage. */
  noSessionLimit?: true;
  /** Local query state. A Codex reset rechecks this account until this deadline. */
  resetPendingUntil?: number;
}

export interface LimitsResponse {
  results: ToolLimitResult[];
  cached: boolean;
  fetchedAt: string;
}

/* Usage */

export interface TokscaleEntry {
  client: string;
  model: string;
  provider: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  messageCount: number;
  cost: number;
}

export interface TokscaleReport {
  entries: TokscaleEntry[];
  totalInput: number;
  totalOutput: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  totalMessages: number;
  totalCost: number;
}

export interface DateSpan {
  firstMs: number;
  lastMs: number;
}

/** REAL AWS-reported spend for a Bedrock row, deliberately separate from
 * the report's token-estimate cost: every dollar here comes from AWS's own
 * billing plane, never an estimate. Rendered as a dimmed column-aligned
 * sub-row under the provider row. */
export interface RealCostInfo {
  label: string;
  /** Cost Explorer month-to-date; absent exactly when the query failed. */
  monthToDateUsd?: number;
  /** UnblendedCost over the full trailing window (three calendar months). */
  windowUsd?: number;
  /** The enforced COST budget's actual/limit, when the Budgets fetch answered. */
  budgetActualUsd?: number;
  budgetLimitUsd?: number;
  /** e.g. "reported lag" when AWS's real figure trails the local estimate. */
  note?: string;
  /** Present when the Cost Explorer query failed: unavailable, not zero. */
  error?: string;
}

export interface UsageResult {
  provider: string;
  identity: Identity;
  /** The wrapper the usage came through (claude/codex/pi/...), distinct from
   * the upstream provider the tokens were billed to. */
  sourceTool?: string;
  report?: TokscaleReport;
  error?: string;
  extraCost?: OverageInfo;
  realCost?: RealCostInfo;
  dateSpan?: DateSpan;
  dailyUsage?: Record<string, number>;
  /** Exact per local day: [input, output, cacheRead, cacheWrite, messages, cost]. Absent when the source cannot split by day. */
  dailyTotals?: Record<string, [number, number, number, number, number, number]>;
  pending?: true;
}

export interface GatewayAppUsage {
  app: string;
  /** The app group of the key. */
  consumer: string;
  provider: string;
  days: number;
  tokens: number;
}

export interface GatewayUsageResponse {
  configured: boolean;
  rows: GatewayAppUsage[];
  error?: string;
}

/* Gateway apps (GET /api/gateway/apps) */

export interface GatewayAppTokenDto {
  prefix: string;
  createdAt: string;
  expiresAt?: string;
}

export interface GatewayAppDto {
  name: string;
  owner: string;
  namespace: string;
  provider: string;
  style: string;
  target: { kind: "pin"; identity: string } | { kind: "pool"; route?: string };
  models?: string[];
  dailyTokens?: number;
  reservePercent?: number;
  effectiveReservePercent: number;
  state: "active" | "revoked";
  /** The app group of this key. */
  consumer: string;
  /** What `consumer` is when none is stored: the rule's result for this key name. */
  defaultConsumer: string;
  /** The pool a pool key targets (`<provider>-pool`); absent on a pinned key. */
  pool?: string;
  createdAt?: string;
  lastUsedAt?: string;
  tokens: GatewayAppTokenDto[];
  usage1d: number | null;
  usage7d: number | null;
}

/** One consumer (app group). Usage sums the known key figures; null only when every key's figure is null. */
export interface GatewayConsumerDto {
  name: string;
  keys: string[];
  providers: string[];
  usage1d: number | null;
  usage7d: number | null;
  lastUsedAt?: string;
}

export interface GatewayAppsResponse {
  configured: boolean;
  apps: GatewayAppDto[];
  consumers: GatewayConsumerDto[];
  defaultReservePercent: number;
  error?: string;
  usageError?: string;
}

export interface GatewayAppPatch {
  reservePercent?: number | null;
  models?: string[] | null;
  dailyTokens?: number | null;
  consumer?: string;
}

export interface GatewayRotateResult {
  app: string;
  token: string;
  url: string;
  previousTokensExpireAt: string;
  messages: string[];
  deliveryError?: string;
}

/* AIS Browser */

/** `provider` is absent on a binding from before providers: it serves every provider that has the name. */
export type BrowserTargetDto = { kind: "pool"; pool: string; provider?: string } | { kind: "identity"; identity: string; provider?: string };

export interface BrowserBindingDto {
  name: string;
  target: BrowserTargetDto;
  profileLabel: string;
  state: "active" | "revoked";
  createdAt?: string;
  lastSeenAt?: string;
  extensionVersion?: string;
  /** Active and seen within about two minutes. */
  connected: boolean;
}

export interface BrowsersResponse {
  configured: boolean;
  bindings: BrowserBindingDto[];
  error?: string;
}

/* Pools */

export interface PoolRef {
  tool: string;
  name: string;
  active?: string;
  members: Array<{ name: string; allowed: boolean; account?: AccountInfo }>;
}

export interface GatewayIdentityUsage {
  provider: string;
  identity: string;
  app: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estCostUsd: number;
  unpricedRequests: number;
  requests: number;
}

export interface GatewayPeriod {
  configured: boolean;
  error?: string;
  rows: GatewayIdentityUsage[];
}

export interface PoolsUsageResponse {
  todayKey: string;
  weekStartKey: string;
  pools: PoolRef[];
  gateway: { today: GatewayPeriod; week: GatewayPeriod };
  /** No native usage scan: the gateway ledger is the only source. */
  gatewayOnly?: boolean;
}

export interface UsageResponse {
  results: UsageResult[];
  generatedAt: string;
  /** True while a stale-while-revalidate refresh is running. */
  stale?: boolean;
  /** Present when a background refresh failed; the UI must not display its raw text. */
  lastError?: string;
  lastErrorAt?: string;
  cached?: boolean;
  /** First scan still running; keep polling. */
  pending?: boolean;
}

/* Usage breakdown (per tool call) */

export type BreakdownKind = "tool" | "mcp" | "edit" | "web" | "conversation" | "other";

export interface BreakdownCategory {
  kind: BreakdownKind;
  name: string;
  server?: string;
  callCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estCostUsd: number;
  lastUsedAt: string | null;
  /** MCP only: per-tool rows inside the server, cost-desc. */
  tools?: BreakdownCategory[];
}

/** One working directory's usage inside a breakdown window. */
export interface BreakdownProject {
  /** Git working-tree root, the raw cwd if there is no .git, "" if no cwd was recorded. */
  path: string;
  /** "owner/name" from the origin remote. */
  repo?: string;
  /** Owner part of `repo`. */
  org?: string;
  /** Remote host. */
  host?: string;
  source: "git" | "plain" | "missing" | "unknown";
  /** Set when repo/org were inferred for a missing folder from a uniquely
   * matching repo name seen in the same collection run. */
  inferred?: true;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estCostUsd: number;
  lastUsedAt: string | null;
}

export interface BreakdownResult {
  identity: string;
  tool: ToolName;
  windowDays: number;
  generatedAt: string;
  filesRead: number;
  categories: BreakdownCategory[];
  /** Per working directory; absent on servers that predate it. */
  projects?: BreakdownProject[];
  unavailable?: string;
  notes?: string[];
}

export interface BreakdownResponse {
  results: BreakdownResult[];
  generatedAt: string;
  /** First scan still running; keep polling. */
  pending?: boolean;
}

/** GET /api/usage/breakdown/series: day rows of the breakdown from the collector's daily rollups. Every figure is an ESTIMATE. */
export type BreakdownSeriesState = "ready" | "stale" | "building" | "missing";
export type BreakdownSeriesGrain = "day" | "week" | "month";

export interface BreakdownSeriesIdentity {
  /** `<tool>.<name>` */
  id: string;
  tool: string;
  identity: string;
  /** A pool folder holds pooled sessions. They are counted on the pool, never split per member. */
  kind: "identity" | "pool";
  /** Pool only. */
  members?: string[];
  state: BreakdownSeriesState;
  generatedAt?: string;
  filesRead?: number;
  /** Source files that no longer exist but still count (their cells are retained). */
  filesRetained?: number;
  retired?: true;
  /** stale only. */
  staleSince?: string;
  filesBehind?: number;
  /** missing only. */
  failedSince?: string;
  /** Models with tokens and no list price; their tokens are not in costUsd. */
  unpricedModels?: string[];
}

export interface BreakdownSeriesColumns {
  /** Index into `days`; -1 is an undated event (all-time answers only). */
  day: number[];
  /** Index into `kinds`. */
  kind: number[];
  /** Index into `identities`; present when `group` keeps identity. */
  identity?: number[];
  /** Index into `names`; present when `group` keeps name. */
  name?: number[];
  /** Index into `models`; present when `group` keeps model. */
  model?: number[];
  calls: number[];
  input: number[];
  output: number[];
  cacheRead: number[];
  cacheWrite: number[];
  /** ESTIMATED USD at chat list rates. */
  costUsd: number[];
}

export interface BreakdownSeriesResponse {
  estimate: true;
  /** `gateway-ledger` in cluster mode (no `building` state); `transcripts` (or absent in older answers) reads rollup files. */
  source?: "gateway-ledger" | "transcripts";
  /** Ledger mode: first day (`YYYY-MM-DD`) that has tool data, or null when none yet. Earlier days count under chat only. */
  toolDataFrom?: string | null;
  label: string;
  attribution: string;
  generatedAt?: string;
  /** IANA zone the day keys were cut in. */
  zone?: string;
  range: { from: string | null; to: string | null };
  identities: BreakdownSeriesIdentity[];
  days: string[];
  kinds: string[];
  names: string[];
  models: string[];
  columns: BreakdownSeriesColumns;
  rows: number;
  /** Totals of everything in range, also when rows were dropped. */
  totals: { calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number };
  /** `days` hold the first day of each week or month when the grain is coarser. */
  grain: BreakdownSeriesGrain;
  truncated: boolean;
  /** False while any identity is not ready. */
  complete: boolean;
  notes: string[];
}

/** One row of GET /api/usage/projects: a workspace's usage on one local day for one provider, identity and tool. */
export interface UsageProjectRow {
  model?: string;
  app?: string;
  path: string;
  repo?: string;
  org?: string;
  host?: string;
  /** `ledger`: a row of the gateway database. It holds a repository label (`project`), never a folder, so `path` is empty. */
  source: "git" | "plain" | "missing" | "unknown" | "ledger";
  /** Ledger rows only: the label `org/repo` the wrapper reported, or "" when the request reported none. */
  project?: string;
  /** Ledger rows only: requests with tokens and no price. Their cost is missing from `cost`. */
  unpriced?: number;
  /** repo/org inferred for a folder that is gone from the host. */
  inferred?: true;
  /** Display name: the inferred repository's name, else the workspace label. */
  name?: string;
  provider: string;
  identity: string;
  tool: string;
  /** Local calendar day, YYYY-MM-DD. */
  date: string;
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  messages: number;
  lastMs: number;
}

export interface UsageProjectsResponse {
  rows: UsageProjectRow[];
  generatedAt?: string;
  /** The collector has not written projects.json yet. */
  pending?: boolean;
  /** `gateway-ledger` on a cluster console, `file` on a host install (absent on an old console). */
  source?: "gateway-ledger" | "file";
  /** Ledger only: the time zone used for the report days. */
  zone?: string;
  /** Ledger only: a full pass of the rollup reached today. */
  complete?: boolean;
  /** Ledger only: first day with a reported project, or null when none yet. */
  projectDataFrom?: string | null;
  /** Ledger only: the oldest day kept when the answer was cut. */
  truncatedBefore?: string;
}

/** Query and response types for GET /api/usage/projects/sessions. */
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

/* Session trees (what spawned which agent) */

export interface SessionTreeNode {
  /** Opaque session handle; pass verbatim to the transcript endpoint. */
  id: string;
  /** Parent node id within the same (tool, identity) slice when this node
   * is a spawned child. Orphans (parent outside the window) keep the id
   * but render at depth 0. */
  parentId?: string;
  tool: ToolName;
  identity: string;
  title: string;
  cwd: string | null;
  startedAt: string;
  updatedAt: string;
  inProgress: boolean;
  /** Absent means "not cheaply available", never zero. */
  messageCount?: number;
  depth: number;
  /** Tool-native subagent name when the child is a spawned agent. */
  agentName?: string;
}

export interface ToolSessionTree {
  tool: ToolName;
  identity: string;
  nodes: SessionTreeNode[];
  /** Set only for tools with no tree support in this build. */
  unavailable?: string;
  /** Partial read failure; other data may still be present. */
  error?: string;
}

export interface SessionTreeResponse {
  tools: ToolSessionTree[];
  generatedAt: string;
  days: number;
  source?: "store";
  /** Store tree only: false when the archive has no data to show; `reason` says why. */
  available?: boolean;
  reason?: string;
}

/* Session transcript (chat view) */

export type TranscriptRole = "user" | "assistant" | "tool" | "system";

export interface TranscriptTurn {
  role: TranscriptRole;
  /** role=tool: the tool RESULT (the call is toolName + argsPreview). */
  text: string;
  toolName?: string;
  argsPreview?: string;
  /** Epoch ms, present only when the tool records per-entry times. */
  atMs?: number;
  /** input+output tokens where the tool records per-message usage. */
  tokens?: number;
}

export interface TranscriptSessionMeta {
  id: string;
  tool: ToolName;
  identity: string;
  title?: string;
  cwd?: string;
  startedAt?: string;
  updatedAt?: string;
}

export interface Transcript {
  session: TranscriptSessionMeta;
  /** Chronological, tail-weighted: at most `tail` turns from the END. */
  turns: TranscriptTurn[];
  /** Whole-session turn count, including any tail-dropped turns. */
  totalTurns: number;
  truncated: boolean;
  inProgress: boolean;
}

export interface TranscriptResponse {
  transcript: Transcript;
  cached: boolean;
}

/* Auth */

export type AuthKind = "oauth" | "apikey" | "cookie" | "none";
export type AuthState = "ok" | "expiring" | "expired" | "missing" | "unknown" | "retired" | "gateway";

export type GeminiRoute = "antigravity" | "google-ai-plan";

export interface AuthEntry {
  /** "gemini" is the Google One AI (Antigravity or Google AI Ultra) login of an identity. */
  toolName: ToolName | GatewayOnlyTool;
  identity: string;
  kind: AuthKind;
  state: AuthState;
  detail?: string;
  fixable: string[];
  /** Gemini authentication route ("antigravity" or "google-ai-plan"), when signed in. */
  route?: GeminiRoute;
  /** ISO timestamp when the stored credential expires, when known. */
  expiresAt?: string;
  /** Last successful daemon-side refresh. */
  lastRefreshAt?: string;
  /** Last daemon-side refresh error, if any. */
  refreshError?: string;
  account?: AccountInfo;
  /** Non-secret OAuth scopes granted on the stored credential. */
  grantedScopes?: string[];
  /** Required OAuth scopes missing from the stored credential. */
  missingScopes?: string[];
  /** Plain-language reason why reauthentication is recommended. */
  needsReauthReason?: string;
}

export interface AuthResponse {
  entries: AuthEntry[];
}

/* Login flows (daemon-managed per-identity logins) */

export type LoginFlowStatus =
  | "starting"
  | "waiting"
  | "callback"
  | "completed"
  | "failed"
  | "cancelled";

export interface LoginFlow {
  flowId: string;
  toolName: ToolName | GatewayOnlyTool;
  identity: string;
  status: LoginFlowStatus;
  mode: "pty" | "pipes" | "oauth";
  authUrl?: string;
  deviceCode?: string;
  instruction?: string;
  acceptsPaste: boolean;
  /** True when the provider redirects back to this Console's /auth/callback route automatically. */
  directCallback?: boolean;
  error?: string;
  /** Stable reason code of a failed sign-in (gemini: state_mismatch, expired_code, invalid_grant, tos_violation, ...). */
  errorCode?: string;
  /** Set on a completed sign-in on a gateway identity: what handing the new login to the gateway came to. */
  gateway?: { outcome: "adopted" | "attention" | "error"; message: string; accountChange?: { from?: string; to?: string } };
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface LoginFlowsResponse {
  flows: LoginFlow[];
}

export type LoginStartResult =
  | { kind: "managed"; flow: LoginFlow }
  | { kind: "terminal"; spawned: boolean; command: string };

/* Credential renewal (daemon scheduler) */

export interface AuthRefreshStatus {
  tool: string;
  identity: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  running: boolean;
}

export interface GatewayRenewalLogin {
  provider: string;
  identity: string;
  lastRefreshAt: string | null;
  lastRefreshReplica: string | null;
  lastError: { at: string; code: string; detail: string } | null;
  expiresAt: string | null;
  nextRefreshAt: string | null;
  revoked: boolean;
}

/** One row of the Auth page renewal table: who renews the login, and its state. */
export interface RenewalRow {
  tool: string;
  identity: string;
  renewer: "gateway" | "host" | "pool";
  gateway: GatewayRenewalLogin | null;
  gatewayState?: "ok" | "unconfigured" | "unavailable";
  host: {
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    lastError: string | null;
    lastDetail: string | null;
    revoked: boolean;
    consecutiveFailures: number;
    running: boolean;
  } | null;
  note: string;
}

export interface AuthRefreshResponse {
  results: AuthRefreshStatus[];
  rows: RenewalRow[];
  gateway: { state: "ok" | "unconfigured" | "unavailable"; error?: string };
}

/* Files */

export interface FileRoot {
  /** Opaque root identifier, passed back as the tree's `root` parameter. */
  root: string;
  label: string;
  exists: boolean;
  /** Absolute base directory of this root, when the server reports it. */
  path?: string;
}

export interface FileTreeEntry {
  name: string;
  kind: "file" | "directory";
  size?: number;
  mtime?: string;
}

export interface FileTreeResponse {
  path?: string;
  entries: FileTreeEntry[];
}

export interface FileContentResponse {
  path: string;
  content: string;
  size: number;
  mtime?: string;
  binary: boolean;
}

/* Permissions tree (GET /api/permissions). Read-only view of generated files. */

export type PermissionGroup = "allow" | "ask" | "deny";

export interface PermissionRulesDto {
  allow: string[];
  ask: string[];
  deny: string[];
}

export interface PermissionCountsDto {
  allow: number;
  ask: number;
  deny: number;
  total: number;
}

export interface PermissionCacheStatsDto {
  hits: number;
  misses: number;
}

export interface PermissionSourceDto {
  /** Absolute path as read inside this process. */
  path: string;
  label: string;
  exists: boolean;
  /** "hit" = served from the cache, "miss" = (re)read; absent when the file does not exist. */
  cache?: "hit" | "miss";
  rules: PermissionRulesDto;
  error?: string;
}

/** Fields shared by every node of the tree. */
export interface PermissionNodeBase {
  counts: PermissionCountsDto;
  cache: PermissionCacheStatsDto;
}

export interface PermissionWorktreeNode extends PermissionNodeBase {
  path: string;
  kind: "base" | "task";
  /** Task name for task worktrees. */
  task?: string;
  sources: PermissionSourceDto[];
  rules: PermissionRulesDto;
}

export interface PermissionRepoNode extends PermissionNodeBase {
  owner: string;
  repo: string;
  worktrees: PermissionWorktreeNode[];
}

export interface PermissionIdentityNode extends PermissionNodeBase {
  name: string;
  label: string;
  configDir: string;
  retired?: true;
  /** Identity-level rules (the tool's own config in the identity's config dir). */
  sources: PermissionSourceDto[];
  rules: PermissionRulesDto;
  /** Set when the tool has no readable permission concept. */
  reason?: string;
  repos: PermissionRepoNode[];
}

export interface PermissionToolNode extends PermissionNodeBase {
  toolName: ToolName;
  identities: PermissionIdentityNode[];
}

export interface PermissionsDto {
  generatedAt: string;
  refreshed: boolean;
  cachePath: string;
  reposRoot: string;
  counts: PermissionCountsDto;
  cache: PermissionCacheStatsDto;
  tools: PermissionToolNode[];
}

/** GET /api/push: the daemon's VAPID public key and reset-expiry reminder state. */
export interface PushStatusResponse {
  publicKey: string;
  subscriptions: number;
  resetExpiry: { running: boolean; lastCheckAt: string | null; lastError: string | null; lastSent: number } | null;
}

/** GET /api/logs/resets: the full reset log (manual and automatic), newest first. */
export type ResetLogProvider = "claude" | "codex";
export type ResetLogTrigger = "manual" | "auto";
export type ResetLogOutcome = "reset" | "no_credit" | "already_redeemed" | "rejected" | "error";

/** One usage window as read before or after a reset. `key` is a stable name such as five_hour, weekly or weekly_opus. */
export interface ResetLogWindow {
  key: string;
  label: string | null;
  percent: number;
  resetsAt: string | null;
}

export interface ResetLogRow {
  id: string;
  /** When the attempt ended and the row was made. */
  at: string;
  /** When the attempt started. Null for a row that has no start time. */
  startedAt: string | null;

  provider: ResetLogProvider;
  trigger: ResetLogTrigger;
  actor: string;
  identity: string;
  account: string | null;
  pool: string | null;
  grantId: string | null;
  before: ResetLogWindow[];
  outcome: ResetLogOutcome | (string & {});
  message: string | null;
  resetsLeftAfter: number | null;
  /** Null until the next reading after the reset arrives. */
  after: ResetLogWindow[] | null;
  afterAt: string | null;
}

export interface ResetLogResponse {
  rows: ResetLogRow[];
  /** The opaque cursor for the next (older) page, or null on the last page. Send it back as `before`. */
  nextBefore: string | null;
  /** Every identity that has a log row, for the identity filter. */
  identities: string[];
  /** False when no gateway admin is configured: the log is unavailable, not empty. Absent from an older console. */
  configured?: boolean;
}

/** Each filter below is a comma list: a row matches any item. */
export interface ResetLogQuery {
  /** Bare identity names. */
  identity?: string;
  /** `<provider>.<identity>` tokens. */
  account?: string;
  provider?: string;
  trigger?: string;
  outcome?: string;
  /** First instant, ICT day start: `<date>T00:00:00+07:00`. */
  from?: string;
  /** Last instant, ICT day end: `<date>T23:59:59.999+07:00`. */
  to?: string;
  limit?: number;
  before?: string;
}

/* ------------------------------ model list check ------------------------------ */

export type ModelsStageId = "credential" | "upstream" | "parse" | "union" | "route";

export interface ModelsStage {
  stage: ModelsStageId;
  ok: boolean;
  detail: string;
  status?: number;
  errorClass?: string;
  count?: number;
}

export interface ModelsList {
  ok: boolean;
  models: string[];
  stages: ModelsStage[];
}

export type ModelsVerdict = "match" | "diff" | "app_error" | "upstream_error" | "revoked";

export interface ModelsCheckApp {
  app: string;
  style: "anthropic" | "openai" | "gemini";
  state: "active" | "revoked";
  target: "pin" | "pool";
  list: ModelsList;
  verdict: ModelsVerdict;
  missing: string[];
  extra: string[];
}

export interface ModelsCheckEntry {
  id: string;
  provider: string;
  kind: "identity" | "pool";
  name: string;
  members?: string[];
  fingerprint?: string;
  upstream: ModelsList;
  apps: ModelsCheckApp[];
  mismatches: number;
}

export interface ModelsIndexRow {
  id: string;
  provider: string;
  kind: "identity" | "pool";
  name: string;
  members?: string[];
  upstreamOk: boolean;
  upstreamCount: number;
  upstreamFailedStage?: ModelsStageId;
  upstreamFailedStatus?: number;
  upstreamFailedDetail?: string;
  apps: number;
  mismatches: number;
}

/** GET /api/models. `configured` is false when this console has no gateway admin. */
export interface ModelsIndexResponse {
  configured: boolean;
  generatedAt?: string;
  rows: ModelsIndexRow[];
}

/** GET /api/models/:id. */
export interface ModelsDetailResponse {
  configured: boolean;
  generatedAt?: string;
  entry?: ModelsCheckEntry;
}

/* Transcript archive (GET /api/transcripts/*, docs/API.md) */

export interface ArchiveNodeProgress {
  node: string;
  filesTotal: number;
  filesShipped: number;
  bytesTotal: number;
  bytesShipped: number;
  filesDiverged: number;
  failures: number;
  lastShipAt: string | null;
  lastScanAt: string | null;
  lastError: string | null;
  importComplete: boolean;
  /** "import 120 of 4000 files" until the history import is complete, else null. */
  importLabel: string | null;
}

export interface ArchiveLedger {
  provider: string;
  app: string;
  activeIdentity: string;
  turns: number;
  tokens: number;
  /** ESTIMATE from the gateway ledger, never a provider bill. */
  estCostUsd: number;
  firstTs: string;
  lastTs: string;
  estimate: true;
}

export interface ArchiveSession {
  node: string;
  tool: string;
  identity: string;
  projectKey: string;
  sessionId: string;
  generation: number;
  bytes: number;
  parts: number;
  firstEventAt: string | null;
  lastEventAt: string | null;
  lastShippedAt: string | null;
  divergedGenerations: number;
  ledger: ArchiveLedger | null;
}

export interface ArchiveStatusResponse {
  enabled: boolean;
  missing?: string[];
  nodes: ArchiveNodeProgress[];
  generatedAt: string;
}

export interface ArchiveSessionsResponse {
  enabled: boolean;
  days: number;
  sessions: ArchiveSession[];
  nodes: ArchiveNodeProgress[];
  generatedAt: string;
}

export interface ArchiveTranscriptResponse {
  transcript: Transcript | { raw: string[]; session: { id: string; tool: string; identity: string }; truncated: boolean };
  archive: { node: string; generation: number; bytes: number; parts: number; windowStart: number; windowed: boolean; lastShippedAt: string | null; ledger: ArchiveLedger | null };
}

export type PricingSource = "litellm" | "models-dev" | "opencode-go" | "fallback" | "alias" | "unpriced";

export interface PricingModelRow {
  model: string;
  provider: string;
  inputPer1M: number | null;
  outputPer1M: number | null;
  cacheReadPer1M: number | null;
  cacheWritePer1M: number | null;
  source: PricingSource;
  resolvedTo?: string;
  /** Vendor that owns the model and set the price. */
  vendor?: string;
  /** Source and date of the price, or the reason for an alias. */
  note?: string;
  /** True when this provider and model pair is in recent live usage. */
  used: boolean;
}

export interface PricingResponse {
  fetchedAt: string | null;
  litellmUrl: string;
  modelsDevUrl?: string;
  opencodeGoUrl?: string;
  litellmCount: number;
  modelsDevCount?: number;
  opencodeGoCount?: number;
  fallbackCount: number;
  aliasCount: number;
  unpricedCount: number;
  providers: string[];
  /** False when no live usage data was available, so `used` is false on every row. */
  usageAvailable: boolean;
  models: PricingModelRow[];
  stale?: true;
  catalogueRevision?: string;
  usageRevision?: string;
  snapshotAgeSeconds?: number;
}

/** `GET /api/usage/series`: the usage day cube. Columnar rows with name dictionaries; see docs/API.md. */
export interface UsageSeriesError {
  source: "gateway" | "host";
  provider?: string;
  identity?: string;
  message: string;
}

export interface UsageSeriesSegment {
  /** First and last bucket start of the segment ("YYYY-MM-DD"). */
  from: string;
  to: string;
  /** `week`: each row of the segment is one Monday-start week. */
  grain: "day" | "week";
}

export type UsageCounterEvidence = {
  zone: string;
  day: string;
  provider: string;
  source: string;
  sourceLabel: string;
  observedOn: string;
} & (
  | { state: "observed"; observedModel: string; observedUncachedInput: number; observedInputEstimateUsd?: number }
  | { state: "no-series"; observedModel?: never; observedUncachedInput: null }
  | { state: "no-usable-input"; observedModel: string; observedUncachedInput: null; note: string }
);

export interface UsageSeriesResponse {
  generatedAt: string;
  /** IANA zone of every day key. */
  zone: string;
  dayRule: string;
  from: string | null;
  to: string | null;
  /** The fixed model label for usage whose source named no real model. Leave it out of model filters. */
  noModelLabel: string;
  modelRule: string;
  appRule: string;
  costRule: string;
  /** False when the gateway day rows carry no app (older admin): app is then null on every row. */
  gatewayAppGrain: boolean;
  segments: UsageSeriesSegment[];
  counterEvidence?: UsageCounterEvidence[];
  rows: number;
  /** Each name column holds an index into its list. -1 means null (day, pool, app, consumer, model). */
  dict: {
    day: string[];
    provider: string[];
    identity: string[];
    pool: string[];
    app: string[];
    consumer: string[];
    model: string[];
    source: Array<"gateway" | "host">;
    costKind: Array<"estimate" | "real">;
  };
  columns: {
    day: number[];
    provider: number[];
    identity: number[];
    pool: number[];
    app: number[];
    consumer: number[];
    model: number[];
    source: number[];
    costKind: number[];
    input: number[];
    output: number[];
    cacheRead: number[];
    cacheWrite: number[];
    reasoning: number[];
    messages: number[];
    cost: number[];
  };
  errors: UsageSeriesError[];
}

/* Voice Agent */

export type VoiceProviderId = "grok" | "gemini" | "codex" | "claude" | "personaplex";
export type VoiceTransport = "websocket" | "webrtc" | "ws-webrtc" | "claude-stream" | "personaplex-ws";

export interface VoiceProviderSpec {
  id: VoiceProviderId;
  label: string;
  transport: VoiceTransport;
  defaultModel: string;
  models: string[];
  defaultVoice: string;
  voices: string[];
  pathSuffix: string;
  voicesPathSuffix?: string;
}

export interface VoiceAppSummary {
  name: string;
  provider: VoiceProviderId;
  target: { kind: "pin"; identity: string } | { kind: "pool"; route?: string };
  state: "active" | "revoked";
}

export interface VoiceConfigResponse {
  providers: VoiceProviderSpec[];
  gatewayConfigured: boolean;
  gatewayProxyUrl: string | null;
  apps: VoiceAppSummary[];
  t3: {
    configured: boolean;
    webUrl?: string;
    note?: string;
  };
}

export interface VoiceT3Environment {
  id: string;
  name: string;
  kind?: string;
  status?: string;
  webUrl?: string;
  error?: string;
}

export interface VoiceT3EnvironmentError {
  environmentId: string;
  environmentName: string;
  error: string;
}

export interface VoiceT3Project {
  id: string;
  name: string;
  environmentId?: string;
  environmentName?: string;
  path?: string;
  repo?: string;
  webUrl?: string;
}

export interface VoiceT3ThreadSummary {
  id: string;
  title: string;
  environmentId?: string;
  environmentName?: string;
  projectId?: string;
  projectName?: string;
  updatedAt?: string;
  status?: string;
  webUrl?: string;
}

export interface VoiceT3Message {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  text: string;
  createdAt?: string;
  author?: string;
}

export interface VoiceT3ThreadDetail extends VoiceT3ThreadSummary {
  messages: VoiceT3Message[];
  cursor?: string;
}

export interface VoiceT3EnvironmentsResponse {
  configured: boolean;
  environments: VoiceT3Environment[];
  environmentErrors?: VoiceT3EnvironmentError[];
  error?: string;
}

export interface VoiceT3ProjectsResponse {
  configured: boolean;
  projects: VoiceT3Project[];
  environmentErrors?: VoiceT3EnvironmentError[];
  error?: string;
}

export interface VoiceT3CreateThreadResponse {
  ok: true;
  thread: VoiceT3ThreadSummary;
  createdAt: string;
}

export interface VoiceT3ThreadsResponse {
  configured: boolean;
  threads: VoiceT3ThreadSummary[];
  environmentErrors?: VoiceT3EnvironmentError[];
  error?: string;
}

export interface VoiceT3ThreadDetailResponse {
  configured: boolean;
  thread: VoiceT3ThreadDetail | null;
  messages: VoiceT3Message[];
  cursor?: string;
  error?: string;
}

export interface VoiceSessionInfo {
  provider: VoiceProviderId;
  transport: VoiceTransport;
  model: string;
  voice: string;
  app: string;
  url: string;
  ttsUrl?: string;
  turnUrl?: string;
  voicesUrl?: string;
  token?: string;
  expiresAt?: string;
}

export interface VoiceSessionResponse {
  session: VoiceSessionInfo;
}

export interface VoiceCodexVoicesResponse {
  voices: string[];
  source: "gateway" | "default";
}

export interface VoiceCodexOfferResponse {
  sdp: string;
  app: string;
  model: string;
  voice: string;
}

export interface VoiceAgentDto {
  id: string;
  name: string;
  provider: VoiceProviderId;
  model: string;
  voice: string;
  app?: string;
  paletteId: string;
  customPrompt: string;
  systemPrompt: string;
  color?: string;
  t3EnvironmentId?: string;
  t3ThreadId?: string;
  team?: string;
  tags?: string[];
  textModel?: string;
  textProviderInstanceId?: string;
  textOptions?: Record<string, unknown>;
  toolboxes?: string[];
  metadata?: Record<string, unknown>;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface VoiceAgentUpsertBody {
  id?: string;
  name: string;
  provider: VoiceProviderId;
  model: string;
  voice: string;
  app?: string;
  paletteId?: string;
  customPrompt?: string;
  systemPrompt?: string;
  color?: string;
  t3EnvironmentId?: string;
  t3ThreadId?: string;
  team?: string;
  tags?: string[];
  textModel?: string;
  textProviderInstanceId?: string;
  textOptions?: Record<string, unknown>;
  toolboxes?: string[];
  metadata?: Record<string, unknown>;
  sortOrder?: number;
}

export interface VoiceAgentsResponse {
  agents: VoiceAgentDto[];
  seeded?: boolean;
  backend?: "postgres" | "file";
}

export interface VoiceAgentResponse {
  agent: VoiceAgentDto;
}

export interface VoiceRoomRosterEntryDto {
  id: string;
  name: string;
  provider?: string;
}

export interface VoiceRoomTurnDto {
  roomId: string;
  turnSeq: number;
  turnId: string;
  speakerType: "user" | "agent" | "system";
  speakerId: string;
  speakerName: string;
  text: string;
  interrupted: boolean;
  interruptedBy?: string;
  playedAudioMs?: number;
  uiSurface?: Record<string, unknown>;
  createdAt: string;
}

export interface VoiceRoomCheckpointDto {
  roomId: string;
  seq: number;
  floorHolderId: string | null;
  roster: VoiceRoomRosterEntryDto[];
  summary: string;
  turns: VoiceRoomTurnDto[];
  updatedAt: string;
}

export interface VoiceRoomResponse {
  room: VoiceRoomCheckpointDto;
  backend?: "postgres" | "file";
}

export interface VoiceRoomArchiveMetaDto {
  id: string;
  roomId: string;
  title: string;
  summary: string;
  turnCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface VoiceRoomArchiveDto extends VoiceRoomArchiveMetaDto {
  roster: VoiceRoomRosterEntryDto[];
  turns: VoiceRoomTurnDto[];
}

export interface VoiceRoomArchiveResponse {
  ok: true;
  archive: VoiceRoomArchiveMetaDto | null;
  room: VoiceRoomCheckpointDto;
}

export interface VoiceRoomAppendTurnBody {
  turnId?: string;
  speakerType?: "user" | "agent" | "system";
  speakerId: string;
  speakerName: string;
  text: string;
  interrupted?: boolean;
  interruptedBy?: string;
  playedAudioMs?: number;
  uiSurface?: Record<string, unknown> | null;
  floorHolderId?: string | null;
  roster?: VoiceRoomRosterEntryDto[];
  summary?: string;
}

export interface VoiceRoomAppendTurnResponse {
  seq: number;
  turn: VoiceRoomTurnDto;
  room: VoiceRoomCheckpointDto;
}

export type VoiceWebSearchCategory = "general" | "news" | "images";
export type VoiceWebSearchTimeRange = "day" | "week" | "month" | "year";

export interface VoiceWebSearchBody {
  query: string;
  categories?: VoiceWebSearchCategory;
  timeRange?: VoiceWebSearchTimeRange;
  maxResults?: number;
}

export interface VoiceWebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  engine?: string;
  publishedDate?: string;
  imageUrl?: string;
  thumbnailUrl?: string;
}

export interface VoiceWebSearchResponse {
  query: string;
  results: VoiceWebSearchResultItem[];
}

export interface VoiceWebFetchBody {
  url: string;
  maxChars?: number;
}

export interface VoiceWebFetchResponse {
  url: string;
  title?: string;
  contentType: string;
  content: string;
  truncated: boolean;
}

export type VoiceBridgeToolboxId = "higgsfield" | "local_llm" | "cluster_mcp";
export type VoiceToolGrantScope = "persisted" | "session" | "once";

export interface VoiceToolInvokeBody {
  agentId: string;
  toolbox: VoiceBridgeToolboxId;
  action: string;
  params?: Record<string, unknown>;
  grantScope?: VoiceToolGrantScope;
}

export interface VoiceToolInvokeResponse {
  ok: boolean;
  configured: boolean;
  toolbox: VoiceBridgeToolboxId;
  action?: string;
  server?: string;
  result?: unknown;
  message?: string;
  error?: string;
}
