import type { AccountWithShared } from "../identities/account-info.ts";
import type { GatewayProvider } from "../gateway/types.ts";
import type { ToolConfig } from "../identities/types.ts";

/** A provider the gateway serves that is no wrapped tool (today: gemini). Derived, so a new gateway provider without a tool config appears here and in the registry table at once. */
export type GatewayOnlyProvider = Exclude<GatewayProvider, ToolConfig["toolName"]>;

/** Shared response/body types for the console API. docs/API.md is the
 * human-readable contract; this is the implementation-side mirror. The two
 * frontends (apps/web, apps/tui) carry their own tolerant copies. */

export interface ToolStatusDto {
  toolName: ToolConfig["toolName"];
  realBinaryName: ToolConfig["realBinaryName"];
  registryPath: string;
  registryExists: boolean;
  binaryPath: string | null;
}

export interface StatusDto {
  ok: true;
  version: string;
  uptimeS: number;
  home: string;
  aisHome: string;
  tools: ToolStatusDto[];
}

export interface ProcessInfoDto {
  pid: number;
  tool: string | null;
  identity: string | null;
  cwd: string | null;
  startedAt: string | null;
  command: string;
  /** True when the process carries the wrapper's IDENTITY_SESSION_MARKER:
   * a session the AIS wrapper actually launched (as opposed to a bare agent
   * binary someone ran directly). Additive; the spend guard's kill
   * candidates are exclusively wrapped sessions. */
  wrapped?: boolean;
  /** The recognised per-identity tool config-dir env vars found in the
   * process environment (CLAUDE_CONFIG_DIR, CODEX_HOME, ...). Present only
   * when at least one was found; lets callers attribute a session to a
   * registry identity beyond the marker's bare name. */
  identityEnv?: Record<string, string>;
}

/** How `identity` of an agent was found. */
export type AgentIdentitySource =
  /** The wrapper's session marker names a registered login. */
  | "session-marker"
  /** The tool's config-dir env var is a registered login's folder (or a T3 home named for it). */
  | "config-dir"
  /** The agent runs through a swap pool and the registry records this member as the active one. */
  | "pool-active"
  /** The agent runs through a gateway pool app and the gateway ledger holds requests of this very session: the account of its latest request. */
  | "gateway-session"
  /** The agent runs through a gateway pool app and the gateway served this member last (its ledger). */
  | "gateway-ledger"
  /** Nothing names a login (a bare binary with no marker and no known folder). */
  | "unresolved";

/** One account a session used: its turns and tokens in the gateway ledger, and when it first and last served the session. */
export interface AgentIdentityUse {
  identity: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  firstSeen: string;
  lastSeen: string;
}

/** An agent record: the process fields plus where it runs and who it runs as. Built by `server/agent-identity.ts`. */
export interface AgentInfoDto extends ProcessInfoDto {
  /** Name of the swap pool the agent runs through, or null for a direct login. */
  pool: string | null;
  /** The real login that runs the agent now: the account itself for a direct login, the member in use now for a pool. Null only when `identitySource` is "unresolved". */
  identity: string | null;
  identitySource: AgentIdentitySource;
  /** The session id of the agent (the id its tool sends to the gateway), or null when no source names one. */
  sessionId: string | null;
  /** The account that served the latest request of this session. Equals `identity` when `identitySource` is "gateway-session"; null otherwise (no gateway traffic for the session). */
  activeIdentity: string | null;
  /** Every account the gateway served for this session, newest first, with turns and tokens by type. Empty unless `identitySource` is "gateway-session". */
  identities: AgentIdentityUse[];
  /** What `identity` held before this field meant the real login: the wrapper's session marker (a login name, a pool or T3 home name), or null. */
  sessionIdentity: string | null;
}

export interface ProcessesDto {
  processes: ProcessInfoDto[];
  scannedAt: string;
}

/** The running agents of one app and provider, from the gateway session ledger. */
export interface GatewayAgentGroupDto {
  app: string;
  provider: string;
  sessions: number;
  /** How many of `sessions` are agents with no session id (counted once per account). */
  noSessionId: number;
  /** The account that served the latest request of each session, with how many sessions it serves now. Most sessions first. Idle agent pods are not listed here. */
  identities: Array<{ identity: string; sessions: number }>;
  /** The newest request of any session of this group, ISO 8601 UTC. Null for a group of idle agent pods only (no request). */
  lastSeen: string | null;
}

/** One account of a running agent session. */
export interface GatewayAgentAccountDto {
  identity: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  firstSeen: string;
  lastSeen: string;
}

/** One running agent session. */
export interface GatewayAgentSessionDto {
  /** The client session id, or null for an agent with no session id (then `noSessionId` is true). */
  sessionId: string | null;
  /** Set only for an agent with no session id: one entry per app and account. It is a floor, not an exact count. */
  noSessionId?: true;
  app: string;
  provider: string;
  identity: string;
  startedAt: string;
  lastRequestAt: string;
  requests: number;
  /**
   * How the gateway routed this agent. "pool": the app serves an AIS pool, so `pool` is the name of that pool (not the app name:
   * apps of two providers that serve one pool name give one `pool` value). "pin": the app is pinned to one login, so `pool` is null
   * and the agent is direct.
   * "unknown": the app list was not readable or does not hold the app. Never shown as direct.
   */
  route: "pool" | "pin" | "unknown";
  /** The name of the pool of the agent when `route` is "pool" (null when that name is unknown), else null. */
  pool: string | null;
  /** Every account the session used with its turns and tokens, newest first. Empty for an agent with no session id. */
  accounts: GatewayAgentAccountDto[];
}

/** A group of requests (app, provider, account) in the request ledger that no listed session explains, when the admin cut its session list. It is not counted. */
export interface GatewayAgentUnlistedDto {
  app: string;
  provider: string;
  identity: string;
  /** The requests of the group in the window. */
  requests: number;
  lastRequestAt: string;
}

/**
 * A running agent pod that sent no request in the window (see `mergeAgentPods`). It counts as one agent. The pool and the route
 * follow the rule of `GatewayAgentSessionDto`. `identity` is the identity the pod was started with: the gateway has not served a
 * request of it, so the account behind a pool is not known.
 */
export interface GatewayAgentIdleDto {
  app: string;
  provider: string;
  identity: string;
  route: "pool" | "pin" | "unknown";
  pool: string | null;
  /** The creation time of the pod, ISO 8601 UTC. */
  startedAt: string;
}

/**
 * The count of running agents (see `server/gateway-agents.ts` for the rule). `total` is null exactly when `error` is set:
 * a gateway that cannot be read gives an error, never 0.
 */
export interface GatewayAgentsDto {
  source: "gateway-sessions";
  /** The rule as text, for display: "gateway sessions active in the last 10 min". */
  rule: string;
  windowMinutes: number;
  total: number | null;
  /** How many of `total` are agents with no session id (one per app, provider and account). 0 on an error. */
  noSessionId: number;
  groups: GatewayAgentGroupDto[];
  /** Every running agent session, newest request first. The same sessions as the groups. */
  sessions: GatewayAgentSessionDto[];
  /**
   * Only when the admin cut its session list: groups of requests that no listed session names. They may be agents with no session id
   * or sessions that the cut removed, so they are NOT in `total` or `noSessionId`. Empty otherwise.
   */
  unlisted: GatewayAgentUnlistedDto[];
  /** True when the admin cut its session list: `total` comes from the admin totals, `groups` cover the newest sessions only. */
  truncated: boolean;
  /** Running agent pods with no request in the window. Counted in `total` and `groups`, not in `sessions`. Empty when the pods were not read. */
  idle: GatewayAgentIdleDto[];
  /** Short facts that limit the count, for example a failed pod list or an unreadable app list. Empty when nothing limits it. */
  notes: string[];
  error: string | null;
  asOf: string;
}

/** The `/api/processes` answer: the console pod's own agent processes (never counted) plus the gateway count. */
export interface AgentsResponseDto {
  processes: AgentInfoDto[];
  scannedAt: string;
  gateway: GatewayAgentsDto;
}

export interface IdentityDto {
  name: string;
  label: string;
  description?: string;
  configDir: string;
  configDirExists: boolean;
  /** Explicit session colour (normalised #rrggbb) when the identity sets one. */
  colour?: string;
  /** Always present: `colour` when set, otherwise the stable auto palette
   * colour for (tool, name) — see identities/colour.ts. */
  effectiveColour: string;
  directories?: string[];
  aliases?: string[];
  /** Codex only: how the console signs this identity in. Always present for
   * codex identities ("device" when unset); absent for other tools. */
  codexLoginMethod?: "device" | "browser";
  /** Present (true) only for a retired identity. */
  retired?: true;
  /** ISO timestamp of the retirement, when recorded. */
  retiredAt?: string;
  /**
   * A gateway-only login (gemini) that is left out of selection and renewal, and why: `retired` (also sets `retired`), `pool` (only a swap
   * pool holds the name), `unknown` (no registry holds it) or `unreadable` (the registries could not be read, so the login is left alone).
   */
  excluded?: IdentityExclusion;
  /** Present only on a pool row: the logins the pool offers. Gemini's `agent-pool` is derived from the member store (identities/pool/gemini-pool.ts), not stored. */
  swapPool?: { accounts: string[]; active?: string };
}

export type IdentityExclusion = "retired" | "pool" | "unknown" | "unreadable";

export interface RegistryDto {
  /** A gateway-only provider (gemini) has no wrapper and no tool config: its row is read-only (`readOnly`). */
  toolName: ToolConfig["toolName"] | GatewayOnlyProvider;
  /** True for a gateway-only provider: the identities come from the gateway member store, so wrapper actions (edit, directories, aliases, retire, delete) do not apply. Sign in on the Auth page. */
  readOnly?: true;
  path: string;
  identities: IdentityDto[];
  chromeProfileOverrides?: Array<{ directories: string[]; targetIdentity: string; label?: string }>;
}

export interface RegistriesDto {
  registries: RegistryDto[];
}

export interface LimitsEnvelope {
  results: unknown[];
  cached: boolean;
  fetchedAt: string;
}

export interface UsageEnvelope {
  results: unknown[];
  generatedAt: string;
  stale?: boolean;
  pending?: boolean;
  nativeCoverage?: { supported: number; unsupported: number; error: number; pending: number };
  lastSuccessAt?: string;
  lastError?: string;
  lastErrorAt?: string;
}

export interface SessionsEnvelope {
  results: unknown[];
}

export type AuthKind = "oauth" | "apikey" | "cookie" | "none";
/** "retired" is reported without probing: the identity's credentials were
 * deleted on purpose and nothing may touch it until it is unretired. */
export type AuthState = "ok" | "expiring" | "expired" | "missing" | "unknown" | "retired" | "gateway";

export interface AuthEntryDto {
  /** "bedrock" rows come from the Bedrock key rows of the gateway store (src/server/gateway-registry.ts `gatewayBedrockAuthEntries`). "gemini" rows come from the Google One AI logins in the gateway member store (src/server/gemini-login.ts); "subq" rows from the SubQ account registry and its stored keys (src/server/subq-auth.ts). */
  toolName: ToolConfig["toolName"] | "gemini" | "subq" | "bedrock";
  identity: string;
  kind: AuthKind;
  state: AuthState;
  detail?: string;
  fixable: string[];
  /** ISO timestamp when the stored credential expires, when its shape
   * exposes one. Absent for static keys and unreadable shapes. */
  expiresAt?: string;
  /** Last successful daemon-side refresh. */
  lastRefreshAt?: string;
  /** Last daemon-side refresh error, if any. */
  refreshError?: string;
  /** The account this identity's login belongs to (email or label, never a secret). */
  account?: AccountWithShared;
}

export interface AuthDto {
  entries: AuthEntryDto[];
}

export interface LoginResultDto {
  spawned: boolean;
  command: string;
}

export type LoginFlowStatus =
  | "starting"
  | "waiting"
  | "callback"
  | "completed"
  | "failed"
  | "cancelled";

/** A daemon-managed login: the real CLI's own flow spawned with piped
 * stdio (or a script-allocated PTY for TUI-based logins), its auth URL
 * surfaced for a remote browser, and a paste path for redirect-code
 * fallbacks. Device codes are NOT secrets: the CLI displays them and the
 * user types them into the provider's web UI. */
export interface LoginFlowDto {
  flowId: string;
  /** "gemini" is the Google One AI sign-in, run in this process (src/server/gemini-login.ts); it has no tool config. */
  toolName: ToolConfig["toolName"] | "gemini";
  identity: string;
  status: LoginFlowStatus;
  /** "pty" = script-allocated pseudo-terminal (TUI login), "pipes" = plain
   * piped stdio. Flows only exist for tools with a managed spec. "oauth" =
   * an OAuth paste-back flow that the console itself runs (gemini). */
  mode: "pty" | "pipes" | "oauth";
  /** The authorize/device URL parsed from the CLI's output, when seen. */
  authUrl?: string;
  /** One-time device code parsed from the CLI's output, when seen. */
  deviceCode?: string;
  /** Human instruction for the paste path, when the flow accepts one. */
  instruction?: string;
  /** Whether POST /flows/:id/submit can inject a pasted code/URL. */
  acceptsPaste: boolean;
  /** True when the provider redirects back to this Console's /auth/callback route automatically. */
  directCallback?: boolean;
  error?: string;
  /** Stable reason code of a failed sign-in (gemini: state_mismatch, expired_code, invalid_grant, tos_violation, ...). */
  errorCode?: string;
  /** A completed sign-in that needs the owner to know something (for example it could not be handed to the gateway). */
  note?: string;
  /** What handing the sign-in to the gateway came to (routed identities only). "adopted": the gateway uses the new login (accountChange set when the account changed). "attention": it does, but read the message. "error": a step failed. */
  gateway?: { outcome: "adopted" | "attention" | "error"; message: string; accountChange?: { from?: string; to?: string } };
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
}

/** POST /api/auth/login result: a managed flow when the tool has one, or a
 * best-effort handoff to a terminal emulator (headless daemons return
 * spawned: false plus the command to run by hand). */
export type LoginStartResultDto =
  | { kind: "managed"; flow: LoginFlowDto }
  | { kind: "terminal"; spawned: boolean; command: string };

/** Query values passed to the Console's GET /auth/callback route. */
export interface OAuthCallbackParams {
  state: string;
  code?: string;
  error?: string;
}

/** Structural surface of LoginFlowManager that app.ts/auth.ts rely on,
 * declared here so auth.ts does not have to import the manager class
 * (login-flows.ts already imports credentialPathsForTool from auth.ts). */
export interface LoginFlowManagerLike {
  start(toolName: ToolConfig["toolName"], identityName: string): Promise<LoginFlowDto>;
  list(): LoginFlowDto[];
  get(flowId: string): LoginFlowDto;
  submit(flowId: string, code: string): LoginFlowDto | Promise<LoginFlowDto>;
  cancel(flowId: string): LoginFlowDto;
  handleCallback?(params: OAuthCallbackParams): Promise<LoginFlowDto | undefined>;
}

export interface FileRootDto {
  root: string;
  label: string;
  exists: boolean;
  path?: string;
}

export interface FileTreeEntryDto {
  name: string;
  kind: "file" | "directory";
  size?: number;
  mtime?: string;
}

export interface FileTreeDto {
  path?: string;
  entries: FileTreeEntryDto[];
}

export interface FileContentDto {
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
  toolName: ToolConfig["toolName"];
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

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** One agent session of the gateway session ledger: active or finished, from any node. */
export interface GatewaySessionRowDto {
  /** The id the agent tool sends to the gateway. For Claude Code it is the transcript file name. */
  sessionId: string;
  app: string;
  provider: string;
  /** The account that served the latest request. */
  identity: string;
  /** Every account that served the session, newest first, with its requests. */
  identities: Array<{ identity: string; requests: number; firstSeen: string; lastSeen: string }>;
  client: string | null;
  startedAt: string;
  lastRequestAt: string;
  /** Served requests (all accounts). */
  requests: number;
  failedRequests: number;
  /** True when the newest request is inside the agent window (`AGENT_ACTIVE_RULE`). */
  active: boolean;
  /** Fixed in this release: the transcript is on the node of the agent pod and is not served yet. `node` is null when the ledger names none. */
  transcript: { status: "not-served"; node: string | null; note: string };
}

/** The answer of `GET /api/sessions/gateway`. `error` is set exactly when the ledger cannot be read; `sessions` is then empty and `total` null. */
export interface GatewaySessionsDto {
  sessions: GatewaySessionRowDto[];
  /** Sessions in the window after the filters (all of them, also those cut from the list). Null on error. */
  total: number | null;
  /** Sessions among them that are active now. Null on error. */
  activeCount: number | null;
  truncated: boolean;
  days: number;
  rule: string;
  error: string | null;
  asOf: string;
}
