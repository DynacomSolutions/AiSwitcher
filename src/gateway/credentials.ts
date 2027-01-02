import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { codexAccountOf, jwtAccountId, parseCodexAuth, readCodexAuthText } from "../identities/codex-auth.ts";
import { isGatewayAccessToken } from "../identities/claude-gateway-entry.ts";
import { nativeStorePathFor } from "../identities/oauth-reconcile.ts";
import { isMemberStoreTool, memberDir, memberStoreEnabled, memberStoreRoot } from "../identities/gateway-members.ts";
import { readLoginRevoked, recordLoginRevoked } from "../identities/gateway-revoked.ts";
import { DEAD_REFRESH_CODES, effectiveGrantPaths, OAuthRefreshError, readEffectiveGrant, refreshIdentityOAuthGrant, type RefreshableTool } from "../identities/oauth-refresh.ts";
import { SwapLockError } from "../identities/claude-swap-lock.ts";
import { isSwapPool } from "../identities/pool/swap-pool.ts";
import { isRetired } from "../identities/retired.ts";
import { readOpencodeAuth, readOpencodeV2Credentials } from "../cli/limits/opencode-limits.ts";
import { findIdentityByNameOrAlias, loadIdentitiesFile } from "../identities/store.ts";
import { isGeminiIdentityExcluded } from "../identities/gemini-eligibility.ts";
import {
  GEMINI_BLOCKED_FILE,
  GEMINI_GRANT_FILE,
  GEMINI_PROVIDER,
  GEMINI_REVOKED_FILE,
  ensureFreshGeminiGrant,
  listGeminiBlockedIdentities,
  listGeminiIdentities,
  readGeminiBlocked,
  readGeminiGrant,
  readGeminiRevoked,
  writeGeminiBlocked,
  type EnsureOptions,
  type GeminiGrant,
} from "../identities/gemini-grant.ts";
import { GeminiLoginError, isGoogleBlock, type GeminiRoute } from "../identities/gemini-oauth.ts";
import {
  CLAUDE_CONFIG,
  CODEX_CONFIG,
  GROK_CONFIG,
  KIMI_CONFIG,
  OPENCODE_CONFIG,
  ZAI_CONFIG,
} from "../identities/tool-configs.ts";
import type { Identity, IdentitiesFile, ToolConfig } from "../identities/types.ts";
import { readZaiApiKey } from "../identities/zai-auth.ts";
import { readSubqKey, SUBQ_KEY_FILE, SUBQ_PROVIDER, subqDir } from "../identities/subq-key.ts";
import { aisBedrockRegistryPath, aisGrokbuildRegistryPath, aisSubqRegistryPath } from "../shared/ais-home.ts";
import { BEDROCK_KEY_FILE, BEDROCK_PROVIDER, parseBedrockKey } from "../identities/bedrock-key.ts";
import {
  exchangeGrokbuildApiKey,
  GROKBUILD_KEY_FILE,
  GROKBUILD_PROVIDER,
  GrokbuildExchangeError,
  isGrokbuildKeyExpired,
  parseGrokbuildKey,
  type GrokbuildExchangeOptions,
} from "../identities/grokbuild-key.ts";
import { adapterFor } from "./providers/index.ts";
import { LOCALLLM_CLUSTER_IDENTITY, LOCALLLM_PROVIDER, localLlmBase, localLlmEnabled } from "./providers/localllm.ts";
import { BASALT_CLUSTER_IDENTITY, BASALT_PROVIDER, basaltBase, basaltEnabled } from "./providers/basalt.ts";
import type { ProviderCredential } from "./providers/index.ts";
import type { GatewayProvider } from "./types.ts";

/** A dead member-store login is written next to its store copy so the portal can show it (gateway-revoked.ts); best effort, gateway processes only. */
async function markLoginRevoked(provider: string, identity: string, code: string, rejected: string | undefined): Promise<void> {
  if (memberStoreEnabled()) await recordLoginRevoked(provider, identity, code, rejected).catch(() => undefined);
}

export type RefreshFn = typeof refreshIdentityOAuthGrant;

export interface CredentialCacheDeps {
  /** Test hook: skip the identity registry and use this directory. */
  resolveConfigDir?: (provider: GatewayProvider, identity: string) => Promise<string | undefined>;
  /** Test hook: like resolveConfigDir but returns the whole identity (for retired checks). */
  resolveIdentity?: (provider: GatewayProvider, identity: string) => Promise<Identity | undefined>;
  /** Test hook: registry listing claude swap pools. */
  claudeRegistryPath?: string;
  /** Test hook: clock in ms. */
  now?: () => number;
  /** Test hook: defaults to refreshIdentityOAuthGrant, which holds AIS's locks. */
  refresh?: RefreshFn;
  /** Gemini refreshes through ensureFreshGeminiGrant (its own lock). Tests pass a fake token endpoint and client here. */
  gemini?: Pick<EnsureOptions, "client" | "fetchImpl" | "renewBeforeMs">;
  /** Grok Build exchanges its stored API key for a short-lived ConnectRPC JWT. Tests pass a fake backend base and fetch here. */
  grokbuild?: Pick<GrokbuildExchangeOptions, "backendBase" | "fetchImpl">;
  /** Test hook: registry files that decide whether a Gemini name is retired (default: the registry of every tool). */
  geminiRegistryPaths?: readonly string[];
  /** Counts a request-time Gemini refresh (outcome: refreshed, shared, dead, failed). */
  onRefresh?: (provider: GatewayProvider, outcome: string) => void;
}

/** Raised when a 401 hits a provider whose credential is a static API key. */
export class NotRefreshableError extends Error {
  constructor(provider: GatewayProvider, identity: string) {
    super(`gateway: ${provider} identity "${identity}" uses a static API key and cannot be refreshed; replace the key with ais`);
    this.name = "NotRefreshableError";
  }
}

/** A further 401 for the same identity this soon after a 401-triggered refresh is not refreshed again. */
export const REFRESH_COOLDOWN_MS = 60_000;
/** Bounded TTL for a `no-grant` dead diagnosis so a transient store mismatch never locks out an identity permanently. */
export const NO_GRANT_DEAD_TTL_MS = 5 * 60_000;

/** The proxy should pass the upstream 401 through to the client when it sees this. */
export class RefreshCooldownError extends Error {
  readonly code = "refresh-cooldown";
  constructor(provider: GatewayProvider, identity: string) {
    super(`gateway: ${provider} identity "${identity}" was refreshed less than ${REFRESH_COOLDOWN_MS / 1000}s ago (refresh-cooldown); not refreshing again`);
    this.name = "RefreshCooldownError";
  }
}

/**
 * The normal AIS way to log an identity back in. Verified against the code:
 * - `<tool> --identity=<name>` launches the tool under that identity (src/shared/cli-args.ts IDENTITY_PREFIXES,
 *   src/cli/launch.ts shimLaunchArgs); the login step inside it comes from REFRESH_HINTS in
 *   src/identities/oauth-refresh.ts (claude: `/login`; codex and grok: `<tool> login`; kimi: just run it).
 * - zai: docs/agents/history.md (`zai --identity=<name> auth login`).
 */
export function loginCommand(provider: GatewayProvider, identity: string): string {
  switch (provider) {
    case "claude":
      return `claude --identity=${identity}, then run /login inside it`;
    case "codex":
    case "grok":
      return `${provider} --identity=${identity} login`;
    case "kimi":
      return `kimi --identity=${identity}, then sign in when it asks`;
    case "zai":
      return `zai --identity=${identity} auth login`;
    case "opencode":
      return `opencode --identity=${identity}, then sign in when it asks`;
    case "gemini":
      return `sign in to Google again on the console Auth page (Google One AI login for "${identity}")`;
    case "subq":
      return `set the SubQ API key of "${identity}" again on the console Identities page (Set API key)`;
    case "bedrock":
      return `set the Bedrock API key and region of "${identity}" again on the console Auth page`;
    case "grokbuild":
      return `set the Grok Build API key of "${identity}" again on the console Auth page`;
    case "localllm":
      return `set AIS_LOCAL_LLM_URL in the gateway environment`;
    case "basalt":
      return `set AIS_BASALT_UPSTREAM in the gateway environment (or unset it to use the cluster default)`;
  }
}

/** Generic credential failure; `code` is a stable reason, the message never carries paths or token values. */
export class GatewayCredentialError extends Error {
  constructor(readonly code: "refresh-failed" | "login-blocked" | "refresh-lock-timeout" | "token-unchanged" | "no-credential" | "unknown-identity" | "retired" | "login-dead" | "unmanaged-login", readonly provider: GatewayProvider, readonly identity: string, cause?: unknown) {
    super(`gateway: ${provider} identity "${identity}" credential unavailable (${code})`, cause === undefined ? undefined : { cause });
    this.name = "GatewayCredentialError";
  }

  /** True when only a person can fix it: the login is gone or revoked. */
  get loggedOut(): boolean {
    return this.code === "login-dead" || this.code === "login-blocked";
  }

  /** Text for the client: plain about a dead login, a bare reason code otherwise. */
  get clientMessage(): string {
    if (this.code === "unmanaged-login") return `${this.provider} identity "${this.identity}" is not managed by the gateway, so the gateway does not use or renew its login. Route the identity through the gateway first (ais identities route-all-via-gateway), or use another identity`;
    if (this.code === "login-blocked") return `${this.provider} identity "${this.identity}" is blocked by Google (account suspended or terms of service refusal). The gateway makes no further call for it. Check the Google account, then sign in again on the console Auth page`;
    if (this.loggedOut) return `${this.provider} identity "${this.identity}" is logged out (its saved login cannot be refreshed). Log back in with: ${loginCommand(this.provider, this.identity)}`;
    return `upstream credential unavailable (${this.code})`;
  }
}

const TOOL_CONFIGS: Record<Exclude<GatewayProvider, "gemini" | "subq" | "bedrock" | "grokbuild" | "localllm" | "basalt">, ToolConfig> = {
  claude: CLAUDE_CONFIG,
  codex: CODEX_CONFIG,
  grok: GROK_CONFIG,
  kimi: KIMI_CONFIG,
  zai: ZAI_CONFIG,
  opencode: OPENCODE_CONFIG,
};

/**
 * The identity registry of a provider, as the gateway reads it.
 *
 * A wrapped tool has its `identities.json`. Gemini has no CLI: the console sign-in
 * (src/server/gemini-login.ts) checks the name against the Gemini account registry (a store row) and stores the grant under
 * `<member store>/gemini/<identity>/`. So the Gemini members are the folders that hold a grant, and this view is built from
 * them (one source: the folders the login writes). It holds no swap pool and no alias.
 */
export async function loadRegistryFor(provider: GatewayProvider, root: string = memberStoreRoot(), registryPaths?: readonly string[]): Promise<IdentitiesFile> {
  if (provider === SUBQ_PROVIDER) return loadAccountRegistry(root, registryPaths?.[0] ?? aisSubqRegistryPath(), subqDir);
  // Bedrock is registry-governed like SubQ: the members are the entries of `.ais/bedrock/identities.json` (retired ones stay listed as retired).
  if (provider === BEDROCK_PROVIDER) return loadAccountRegistry(root, registryPaths?.[0] ?? aisBedrockRegistryPath(), (name, r) => memberDir(BEDROCK_PROVIDER, name, r));
  // Grok Build is registry-governed like Bedrock: the members are the entries of `.ais/grokbuild/identities.json` (retired ones stay listed as retired).
  if (provider === GROKBUILD_PROVIDER) return loadAccountRegistry(root, registryPaths?.[0] ?? aisGrokbuildRegistryPath(), (name, r) => memberDir(GROKBUILD_PROVIDER, name, r));
  // Local LLM is env-configured: when AIS_LOCAL_LLM_URL is set it exposes one synthetic active identity ("cluster").
  if (provider === LOCALLLM_PROVIDER) {
    return {
      version: 1,
      identities: localLlmEnabled() ? [{ name: LOCALLLM_CLUSTER_IDENTITY, label: "Cluster", configDir: "" }] : [],
    };
  }
  // Basalt is env-configured (defaulting to the in-cluster Service): exposes one synthetic active identity ("cluster").
  if (provider === BASALT_PROVIDER) {
    return {
      version: 1,
      identities: basaltEnabled() ? [{ name: BASALT_CLUSTER_IDENTITY, label: "Cluster", configDir: "" }] : [],
    };
  }
  if (provider !== GEMINI_PROVIDER) return loadIdentitiesFile(TOOL_CONFIGS[provider].identitiesJsonPath);
  const names = await listGeminiIdentities(root);
  const identities = await Promise.all(
    names.map(async (name): Promise<Identity> => {
      const base: Identity = { name, label: name, configDir: memberDir(GEMINI_PROVIDER, name, root) };
      // The eligibility rule of the sign-in and the keep-alive: retired (or only a pool) in every registry that holds the name is retired here.
      return (await geminiExcluded(name, registryPaths)) ? { ...base, retired: true } : base;
    }),
  );
  return { version: 1, identities };
}

/**
 * The identities of a registry-governed API-key provider (SubQ, Bedrock), as the gateway reads them: the entries of the provider's account
 * registry (`.ais/<provider>/identities.json`, a `derived` store row that a replica writes into its own home), each with its key folder in
 * the member store. These providers have no CLI, so the registry row is the only list of accounts. A missing registry lists none. A retired
 * entry stays listed as retired (its name stays taken). A key folder with no registry entry is never a member.
 */
async function loadAccountRegistry(
  root: string,
  registryPath: string,
  dirOf: (name: string, root: string) => string,
): Promise<IdentitiesFile> {
  let file: IdentitiesFile;
  try {
    file = await loadIdentitiesFile(registryPath);
  } catch {
    return { version: 1, identities: [] };
  }
  return { ...file, identities: file.identities.map((i) => ({ ...i, configDir: dirOf(i.name, root) })) };
}

const ELIGIBILITY_TTL_MS = 30_000;
/** An eligibility check that failed is looked at again sooner than a good answer. */
const ELIGIBILITY_ERROR_TTL_MS = 5_000;
const eligibilityCache = new Map<string, { excluded: boolean; at: number; ttl: number }>();

/** The failure as a short reason for the log: the error's name and code, never its message (it can hold paths) and never a secret. */
function eligibilityReason(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const code = typeof (err as { code?: unknown } | null)?.code === "string" ? `:${(err as { code: string }).code}` : "";
  return `${name}${code}`;
}

const warnEligibility = (line: string): void => {
  console.warn(line);
};

/**
 * The eligibility rule over the registries, cached for a short time (it reads every registry file); explicit test paths bypass the cache.
 * A check that fails EXCLUDES the member (a login that cannot be shown to be eligible is never used) and logs one warning with the
 * reason. `check` and `warn` are injectable for tests.
 */
export async function geminiExcluded(
  name: string,
  paths?: readonly string[],
  check: (name: string, paths?: readonly string[]) => Promise<boolean> = (n, p) => isGeminiIdentityExcluded(n, p),
  warn: (line: string) => void = warnEligibility,
): Promise<boolean> {
  const run = async (): Promise<{ excluded: boolean; failed: boolean }> => {
    try {
      return { excluded: await check(name, paths), failed: false };
    } catch (err) {
      try {
        warn(JSON.stringify({ level: "warn", event: "gemini_eligibility_failed", provider: GEMINI_PROVIDER, identity: name, reason: eligibilityReason(err), effect: "member excluded" }));
      } catch {
        // Observation must never affect the pool.
      }
      return { excluded: true, failed: true };
    }
  };
  if (paths) return (await run()).excluded;
  const hit = eligibilityCache.get(name);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.excluded;
  const r = await run();
  eligibilityCache.set(name, { excluded: r.excluded, at: Date.now(), ttl: r.failed ? ELIGIBILITY_ERROR_TTL_MS : ELIGIBILITY_TTL_MS });
  return r.excluded;
}

/** The members a Gemini pool may offer: signed in, not retired and not blocked by Google (a blocked login is never sent a call). */
export async function geminiPoolMemberNames(root: string = memberStoreRoot(), registryPaths?: readonly string[]): Promise<string[]> {
  const [file, blocked] = await Promise.all([loadRegistryFor(GEMINI_PROVIDER, root, registryPaths), listGeminiBlockedIdentities(root)]);
  return file.identities.filter((i) => !isRetired(i) && !blocked.includes(i.name)).map((i) => i.name);
}

/** Where a Gemini identity's grant lives: its folder is `<root>/gemini/<identity>`, so the root is two levels up. */
const geminiRoot = (id: Identity): string => dirname(dirname(id.configDir));
const geminiGrantKey = (g: GeminiGrant | undefined): string =>
  g ? createHash("sha256").update(`${g.refreshToken}\u0000${g.mintedAt}\u0000${g.route ?? "antigravity"}`).digest("hex").slice(0, 16) : "none";
const geminiCred = (id: Identity, g: GeminiGrant): ProviderCredential => ({
  identity: id.name,
  accessToken: g.accessToken,
  expiresAtMs: g.expiresAt,
  ...(g.projectId ? { projectId: g.projectId } : {}),
  geminiRoute: g.route ?? "antigravity",
});

/** Files whose mtimes decide a reload. */
function watchedFiles(provider: GatewayProvider, dir: string): string[] {
  if (provider === "opencode") {
    const base = join(dir, "data", "opencode");
    return [join(base, "opencode.db"), join(base, "opencode.db-wal"), join(base, "auth.json"), join(base, "ais-gateway-key.json")];
  }
  if (provider === "gemini") return [join(dir, GEMINI_GRANT_FILE), join(dir, GEMINI_REVOKED_FILE), join(dir, GEMINI_BLOCKED_FILE)];
  if (provider === "bedrock") return [join(dir, BEDROCK_KEY_FILE)];
  if (provider === GROKBUILD_PROVIDER) return [join(dir, GROKBUILD_KEY_FILE)];
  if (provider === LOCALLLM_PROVIDER || provider === BASALT_PROVIDER) return [];
  return [primaryFile(provider, dir)];
}

const OAUTH_PROVIDERS: ReadonlySet<GatewayProvider> = new Set(["claude", "codex", "grok", "kimi"]);

/**
 * One signature of every watched file's mtime, kept per file. A single newest mtime masked a rewrite of a
 * file whose mtime stays below another watched file's (a pinned or future-dated native store beside a pi copy).
 */
async function mtimeSignature(provider: GatewayProvider, id: Identity, registry?: string): Promise<string | undefined> {
  if (provider === LOCALLLM_PROVIDER) return localLlmBase() || undefined;
  if (provider === BASALT_PROVIDER) return basaltBase() || undefined;
  const files = OAUTH_PROVIDERS.has(provider)
    ? await effectiveGrantPaths(provider as RefreshableTool, id, { claudeRegistryPath: registry }).catch(() => watchedFiles(provider, id.configDir))
    : watchedFiles(provider, id.configDir);
  const times = await Promise.all(files.map((f) => stat(f).then((x) => `${f}:${x.mtimeMs}`, () => undefined)));
  const present = times.filter((t): t is string => t !== undefined);
  return present.length === 0 ? undefined : present.join("\n");
}

/**
 * Every file under an identity folder that a reader opens or watches for a login (the primary file and the watched ones).
 * The start-up set-aside (home-mirror.ts) must cover each of them; test/gateway/reader-files-set-aside.test.ts walks this list.
 */
export function readerLoginFiles(provider: GatewayProvider, dir: string): string[] {
  if (provider === LOCALLLM_PROVIDER || provider === BASALT_PROVIDER) return [];
  return [...new Set([primaryFile(provider, dir), ...watchedFiles(provider, dir)])];
}

/** The main credential file (paths from credential-paths.ts and the readers below). */
function primaryFile(provider: GatewayProvider, dir: string): string {
  switch (provider) {
    case "claude":
    case "codex":
    case "grok":
      return nativeStorePathFor(provider, dir);
    case "kimi":
      return join(dir, "credentials", "kimi-code.json");
    case "zai":
      return join(dir, "crush.json");
    case "opencode":
      return join(dir, "data", "opencode", "auth.json");
    case "gemini":
      return join(dir, GEMINI_GRANT_FILE);
    case "subq":
      return join(dir, SUBQ_KEY_FILE);
    case "bedrock":
      return join(dir, BEDROCK_KEY_FILE);
    case "grokbuild":
      return join(dir, GROKBUILD_KEY_FILE);
    case "localllm":
    case "basalt":
      return "";
  }
}

async function readJsonObject(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

async function readCredential(provider: GatewayProvider, id: Identity, registry?: string, nowMs: number = Date.now()): Promise<ProviderCredential | undefined> {
  const identity = id.name;
  const dir = id.configDir;
  switch (provider) {
    case "claude":
    case "codex":
    case "grok":
    case "kimi": {
      // The very selection AIS's refresh uses (native vs pi vs pool vs kimi stores), read-only.
      const found = await readEffectiveGrant(provider, id, { claudeRegistryPath: registry });
      if (!found) return undefined;
      const { grant } = found;
      let accountId: string | undefined;
      if (provider === "codex") accountId = jwtAccountId(grant.access_token) ?? codexAccountOf(parseCodexAuth(await readCodexAuthText(dir))).id;
      return {
        identity,
        accessToken: grant.access_token,
        ...(accountId ? { accountId } : {}),
        ...(grant.expires_at !== undefined ? { expiresAtMs: grant.expires_at * 1000 } : {}),
        ...(grant.scopes && grant.scopes.length > 0 ? { scopes: grant.scopes } : {}),
      };
    }
    case "zai": {
      const key = await readZaiApiKey(dir);
      return key ? { identity, accessToken: key } : undefined;
    }
    case "gemini": {
      const grant = await readGeminiGrant(identity, geminiRoot(id));
      return grant ? geminiCred(id, grant) : undefined;
    }
    case "subq": {
      // The key folder is `<member store>/subq/<identity>`: the root is two levels up.
      const key = await readSubqKey(identity, dirname(dirname(dir)));
      return key ? { identity, accessToken: key } : undefined;
    }
    case "bedrock": {
      // The folder is `<member store>/bedrock/<identity>`: its key file holds the API key and the region of the key. The region is
      // checked by the reader (an invalid one is no credential), so the adapter never builds a host from an unchecked value.
      const key = parseBedrockKey(await readFile(join(dir, BEDROCK_KEY_FILE), "utf8").catch(() => ""));
      return key ? { identity, accessToken: key.apiKey, region: key.region } : undefined;
    }
    case "grokbuild": {
      const key = parseGrokbuildKey(await readFile(join(dir, GROKBUILD_KEY_FILE), "utf8").catch(() => ""));
      if (!key || isGrokbuildKeyExpired(key, nowMs)) return undefined;
      return {
        identity,
        apiKey: key.apiKey,
        ...(key.apiKeyExpiresAtMs !== undefined ? { apiKeyExpiresAtMs: key.apiKeyExpiresAtMs } : {}),
        accessToken: key.accessToken ?? "",
        ...(key.accessToken !== undefined
          ? (key.accessTokenExpiresAtMs !== undefined ? { expiresAtMs: key.accessTokenExpiresAtMs } : {})
          : { expiresAtMs: 0 }),
      };
    }
    case "localllm":
      return localLlmEnabled() ? { identity, accessToken: "" } : undefined;
    case "basalt":
      return basaltEnabled() ? { identity, accessToken: "" } : undefined;
    case "opencode": {
      const v2 = (await readOpencodeV2Credentials(dir))?.find((c) => c.provider === "opencode-go")?.entry.key;
      if (nonEmpty(v2)) return { identity, accessToken: v2 };
      // A replica without the host's SQLite database reads the key the credential store import derived from it
      // (home-import.ts). It is the database's copy, so it wins over auth.json, which OpenCode v2 no longer updates.
      const derived = (await readJsonObject(join(dir, "data", "opencode", "ais-gateway-key.json")))?.["opencode-go"] as { key?: unknown } | undefined;
      if (nonEmpty(derived?.key)) return { identity, accessToken: derived.key };
      const legacy = (await readOpencodeAuth(dir))?.["opencode-go"]?.key;
      return nonEmpty(legacy) ? { identity, accessToken: legacy } : undefined;
    }
  }
}

interface Entry {
  signature: string;
  cred: ProviderCredential;
}

/**
 * Reads provider credentials from AIS's own identity stores. Cached per
 * (provider, identity) and reloaded when the credential file's mtime changes.
 * Credentials are never serialised, logged or put in error messages.
 */
export class CredentialCache {
  private readonly entries = new Map<string, Entry>();
  private readonly lastRefreshAt = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<ProviderCredential>>();
  /**
   * Digest of the stored access token of a login the token endpoint answered with a dead-grant code. While the store still holds
   * that very token, no refresh runs (ensureUsable and the 401 path never resend a dead refresh token). A new login changes it.
   */
  private readonly deadFor = new Map<string, string>();
  /** Store signature (watched-file mtimes) at the moment a dead-grant diagnosis was made; a new login changes it. */
  private readonly deadSignature = new Map<string, string | undefined>();
  /** Optional expiry timestamp (ms) for bounded dead diagnoses such as `no-grant`; absent means bound only to store/digest change. */
  private readonly deadUntil = new Map<string, number>();
  /** In-memory dead/blocked diagnosis for Gemini logins, bound to both store signature and grant fingerprint so a new sign-in clears it at once. */
  private readonly geminiDead = new Map<string, { signature: string | undefined; grantKey: string }>();
  /** Confirmed no-credential liveness per member, keyed by the store signature it was read at (a rewrite invalidates it). */
  private readonly liveness = new Map<string, { signature: string | undefined; dead: boolean; apiKeyExpiresAtMs?: number; unrefreshableExpiresAtMs?: number }>();
  /** In-memory exchanged ConnectRPC JWTs for Grok Build, keyed by canonical identity and bound to the source API key. */
  private readonly grokbuildTokens = new Map<string, { apiKey: string; accessToken: string; expiresAtMs: number }>();
  private readonly refresh: RefreshFn;

  constructor(private readonly deps: CredentialCacheDeps = {}) {
    this.refresh = deps.refresh ?? refreshIdentityOAuthGrant;
  }

  /** Signature of the identity's credential files (their mtimes); changes when the login is rewritten. */
  async signature(provider: GatewayProvider, identity: string): Promise<string | undefined> {
    const id = await this.resolve(provider, identity);
    return mtimeSignature(provider, id, this.deps.claudeRegistryPath);
  }

  /** Cheap read-only route lookup for Gemini pool candidate filtering (never refreshes or hits the network). */
  async geminiRouteOf(identity: string): Promise<GeminiRoute | undefined> {
    try {
      const id = await this.resolve(GEMINI_PROVIDER, identity);
      const grant = await readGeminiGrant(id.name, geminiRoot(id));
      return grant ? (grant.route ?? "antigravity") : undefined;
    } catch {
      return undefined;
    }
  }

  /** Cheap read-only scope lookup for pool candidate prioritisation (never refreshes or hits the network). */
  async scopesOf(provider: GatewayProvider, identity: string): Promise<readonly string[] | undefined> {
    try {
      const id = await this.resolve(provider, identity);
      const key = `${provider}\u0000${id.name}`;
      const signature = await mtimeSignature(provider, id, this.deps.claudeRegistryPath);
      const cached = this.entries.get(key);
      if (cached && signature !== undefined && cached.signature === signature) {
        return cached.cred.scopes;
      }
      const cred = await readCredential(provider, id, this.deps.claudeRegistryPath, (this.deps.now ?? Date.now)());
      return cred?.scopes;
    } catch {
      return undefined;
    }
  }

  /**
   * Cheap liveness probe for pool selection: true when the login is known-dead. It never refreshes and never calls the
   * network. Selection drops a dead member before any send, so a streamed body (which cannot fail over) never lands on it.
   */
  async loggedOut(provider: GatewayProvider, identity: string): Promise<boolean> {
    let id: Identity;
    try {
      id = await this.resolve(provider, identity);
    } catch (err) {
      // An unknown or retired identity can never serve.
      return err instanceof GatewayCredentialError && (err.code === "unknown-identity" || err.code === "retired");
    }
    const key = `${provider}\u0000${id.name}`;
    const nowMs = (this.deps.now ?? Date.now)();
    const signature = await mtimeSignature(provider, id, this.deps.claudeRegistryPath);
    // A dead-grant diagnosis stands while the store still holds the very login it was made for (bounded by deadUntil when set).
    if (this.deadFor.has(key) && signature !== undefined && this.deadSignature.get(key) === signature) {
      const until = this.deadUntil.get(key);
      if (until === undefined || nowMs < until) return true;
      this.deadFor.delete(key);
      this.deadSignature.delete(key);
      this.deadUntil.delete(key);
    }
    // The durable marker (any gateway replica writes it) applies to the store copy's current refresh token only.
    if (memberStoreEnabled() && isMemberStoreTool(provider) && readLoginRevoked(provider, id.name) !== undefined) return true;
    // A Gemini login whose refresh token Google rejected carries a revoked marker for that very token (a new sign-in ends it).
    if (provider === "gemini") {
      if ((await readGeminiRevoked(id.name, geminiRoot(id))) || (await readGeminiBlocked(id.name, geminiRoot(id)))) return true;
      const deadHit = this.geminiDead.get(key);
      if (deadHit) {
        const currentGrantKey = geminiGrantKey(await readGeminiGrant(id.name, geminiRoot(id)));
        if (deadHit.signature === signature && deadHit.grantKey === currentGrantKey) return true;
        this.geminiDead.delete(key);
      }
    }
    // A plain identity with no credential is logged out. A second read confirms it (a store mid-rewrite is not dead).
    const hit = this.liveness.get(key);
    if (hit && hit.signature === signature) {
      if (hit.dead) return true;
      const grokbuildExpired = provider === GROKBUILD_PROVIDER && hit.apiKeyExpiresAtMs !== undefined && isGrokbuildKeyExpired({ apiKey: "", apiKeyExpiresAtMs: hit.apiKeyExpiresAtMs }, nowMs);
      const oauthExpired = hit.unrefreshableExpiresAtMs !== undefined && hit.unrefreshableExpiresAtMs <= nowMs;
      if (!grokbuildExpired && !oauthExpired) {
        return false;
      }
    }
    if (OAUTH_PROVIDERS.has(provider) && !isSwapPool(id)) {
      let found = await readEffectiveGrant(provider as RefreshableTool, id, { claudeRegistryPath: this.deps.claudeRegistryPath });
      if (!found) {
        await new Promise((r) => setTimeout(r, 50));
        found = await readEffectiveGrant(provider as RefreshableTool, id, { claudeRegistryPath: this.deps.claudeRegistryPath });
      }
      if (!found) {
        this.liveness.set(key, { signature, dead: true });
        return true;
      }
      const { grant } = found;
      const hasRefresh = nonEmpty(grant.refresh_token);
      const expiresAtMs = grant.expires_at !== undefined ? grant.expires_at * 1000 : undefined;
      const dead = !hasRefresh && (isGatewayAccessToken(grant.access_token) || (expiresAtMs !== undefined && expiresAtMs <= nowMs));
      this.liveness.set(key, { signature, dead, ...(!hasRefresh && expiresAtMs !== undefined ? { unrefreshableExpiresAtMs: expiresAtMs } : {}) });
      return dead;
    }
    let cred = await readCredential(provider, id, this.deps.claudeRegistryPath, nowMs);
    if (!cred) {
      await new Promise((r) => setTimeout(r, 50));
      cred = await readCredential(provider, id, this.deps.claudeRegistryPath, nowMs);
    }
    const dead = !cred && !isSwapPool(id);
    this.liveness.set(key, { signature, dead, ...(cred?.apiKeyExpiresAtMs !== undefined ? { apiKeyExpiresAtMs: cred.apiKeyExpiresAtMs } : {}) });
    return dead;
  }

  async get(provider: GatewayProvider, identity: string): Promise<ProviderCredential> {
    // Everything below uses the RESOLVED identity (canonical name), never the raw request string:
    // pool, pi and kimi store lookups go by name, and an alias would miss them.
    const id = await this.resolve(provider, identity);
    if (provider === GEMINI_PROVIDER) return this.geminiFresh(id);
    const key = `${provider}\u0000${id.name}`;
    const signature = await mtimeSignature(provider, id, this.deps.claudeRegistryPath);
    const nowMs = (this.deps.now ?? Date.now)();
    const cached = this.entries.get(key);
    const cacheValid = cached !== undefined && signature !== undefined && cached.signature === signature &&
      (provider !== GROKBUILD_PROVIDER || cached.cred.apiKeyExpiresAtMs === undefined || !isGrokbuildKeyExpired({ apiKey: cached.cred.apiKey ?? "", apiKeyExpiresAtMs: cached.cred.apiKeyExpiresAtMs }, nowMs));
    if (cached && !cacheValid) this.entries.delete(key);
    const cred = cacheValid ? cached.cred : await this.load(provider, id, signature);
    return this.ensureUsable(provider, id, cred);
  }

  /**
   * A gateway app token (damaged member store) is never sent upstream, and an access token past its expiry is refreshed first.
   * The refresh is AIS's locked compare-and-swap, shared with concurrent callers. A merely expired token that cannot be refreshed
   * is still returned (a 401 refresh follows); a gateway token that cannot be refreshed is an error.
   */
  private async ensureUsable(provider: GatewayProvider, id: Identity, cred: ProviderCredential): Promise<ProviderCredential> {
    const empty = cred.accessToken === "";
    const leaked = !empty && isGatewayAccessToken(cred.accessToken);
    const expired = cred.expiresAtMs !== undefined && cred.expiresAtMs <= (this.deps.now ?? Date.now)() + 30_000;
    if ((!empty && !leaked && !expired) || !adapterFor(provider).refreshable) return cred;
    try {
      return await this.refreshAfter401(provider, id.name, cred.accessToken);
    } catch (err) {
      if (leaked || empty) throw err;
      return cred;
    }
  }

  /**
   * Called after the upstream answered 401 for `staleToken`. Concurrent callers
   * for one identity share a single refresh. The refresh runs only if the file
   * still holds the stale token (another process may already have rotated it).
   */
  async refreshAfter401(provider: GatewayProvider, identity: string, staleToken: string): Promise<ProviderCredential> {
    if (!adapterFor(provider).refreshable) throw new NotRefreshableError(provider, identity);
    const id = await this.resolve(provider, identity);
    const key = `${provider}\u0000${id.name}`;
    const running = this.inflight.get(key);
    if (running) return running;
    const run = this.doRefresh(provider, id, staleToken).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, run);
    return run;
  }

  /**
   * The Gemini credential with a usable access token. The one refresh path is ensureFreshGeminiGrant (the console login's
   * module): a token with time left is returned from the file with no network, a token near expiry is refreshed under that
   * module's lock, so a request, the leader keep-alive and a pool never fork the refresh token.
   */
  private async geminiFresh(id: Identity, rejected?: string): Promise<ProviderCredential> {
    const root = geminiRoot(id);
    const key = `${GEMINI_PROVIDER}\u0000${id.name}`;
    const now = this.deps.now ?? Date.now;
    // Capture the grant fingerprint before the refresh attempt so a concurrent new sign-in landing mid-refresh is never marked dead.
    const beforeGrantKey = geminiGrantKey(await readGeminiGrant(id.name, root).catch(() => undefined));
    const rememberDead = async (): Promise<void> => {
      const [signature, currentGrant] = await Promise.all([
        mtimeSignature(GEMINI_PROVIDER, id, this.deps.claudeRegistryPath).catch(() => undefined),
        readGeminiGrant(id.name, root).catch(() => undefined),
      ]);
      const currentGrantKey = geminiGrantKey(currentGrant);
      this.liveness.delete(key);
      if (currentGrant !== undefined && currentGrantKey !== beforeGrantKey) {
        this.geminiDead.delete(key);
        return;
      }
      this.geminiDead.set(key, { signature, grantKey: currentGrantKey });
    };
    // Google blocked this account: no refresh and no upstream call for it, until a later sign-in ends the marker.
    if (await readGeminiBlocked(id.name, root)) {
      await rememberDead();
      throw this.geminiError(id, new GeminiLoginError("tos_violation", "blocked"));
    }
    try {
      const grant = await ensureFreshGeminiGrant(id.name, { root, now, ...this.deps.gemini, ...(rejected !== undefined ? { rejectedAccessToken: rejected } : {}) });
      this.geminiDead.delete(key);
      return geminiCred(id, grant);
    } catch (err) {
      const error = this.geminiError(id, err);
      if (error.loggedOut) await rememberDead();
      // A refresh that fails with the old token still valid (Google unreachable, a late renewal) must not stop traffic.
      if (rejected === undefined && !error.loggedOut) {
        const held = await readGeminiGrant(id.name, root);
        if (held && held.expiresAt - now() > 30_000) return geminiCred(id, held);
      }
      throw error;
    }
  }

  /** A dead login (no file, revoked, invalid_grant) needs a person: login-dead. A failed or unreachable refresh is transient. */
  private geminiError(id: Identity, err: unknown): GatewayCredentialError {
    const blocked = isGoogleBlock(err);
    const dead = err instanceof GeminiLoginError && (err.code === "no_login" || err.code === "login_dead" || err.code === "invalid_grant");
    this.deps.onRefresh?.(GEMINI_PROVIDER, blocked ? "blocked" : dead ? "dead" : "failed");
    return new GatewayCredentialError(blocked ? "login-blocked" : dead ? "login-dead" : "refresh-failed", GEMINI_PROVIDER, id.name, err);
  }

  /**
   * Records Google's refusal of a member (403 TOS_VIOLATION or 412) that a model call met: the marker stops every later call for it
   * (this cache, other replicas through the store, and the keep-alive). Best effort; only Gemini has such a marker.
   */
  async markBlocked(provider: GatewayProvider, identity: string, status: number): Promise<void> {
    if (provider !== GEMINI_PROVIDER) return;
    try {
      const id = await this.resolve(provider, identity);
      const err = new GeminiLoginError(status === 412 ? "precondition_failed" : "tos_violation", "Google suspended the account (terms of service)", status);
      await writeGeminiBlocked(id.name, err, () => new Date((this.deps.now ?? Date.now)()), geminiRoot(id));
      const key = `${GEMINI_PROVIDER}\u0000${id.name}`;
      this.liveness.delete(key);
      const [signature, grant] = await Promise.all([
        mtimeSignature(GEMINI_PROVIDER, id, this.deps.claudeRegistryPath).catch(() => undefined),
        readGeminiGrant(id.name, geminiRoot(id)).catch(() => undefined),
      ]);
      this.geminiDead.set(key, { signature, grantKey: geminiGrantKey(grant) });
      this.deps.onRefresh?.(GEMINI_PROVIDER, "blocked");
    } catch {
      // The answer stands; the next call meets the same refusal.
    }
  }

  private async refreshGemini(id: Identity, staleToken: string): Promise<ProviderCredential> {
    const key = `${GEMINI_PROVIDER}\u0000${id.name}`;
    const now = (this.deps.now ?? Date.now)();
    const current = await readGeminiGrant(id.name, geminiRoot(id));
    // Another caller (the keep-alive, another replica through the store) already renewed it: no request is sent.
    if (current && current.accessToken !== staleToken && current.expiresAt - now > 0) {
      this.deps.onRefresh?.(GEMINI_PROVIDER, "shared");
      return geminiCred(id, current);
    }
    const last = this.lastRefreshAt.get(key);
    if (last !== undefined && now - last < REFRESH_COOLDOWN_MS) throw new RefreshCooldownError(GEMINI_PROVIDER, id.name);
    const cred = await this.geminiFresh(id, staleToken);
    this.lastRefreshAt.set(key, now);
    this.deps.onRefresh?.(GEMINI_PROVIDER, "refreshed");
    if (cred.accessToken === staleToken) throw new GatewayCredentialError("token-unchanged", GEMINI_PROVIDER, id.name);
    return cred;
  }

  private async refreshGrokbuild(id: Identity, staleToken: string): Promise<ProviderCredential> {
    const identity = id.name;
    const key = `${GROKBUILD_PROVIDER}\u0000${identity}`;
    const now = (this.deps.now ?? Date.now)();
    const current = await this.reload(GROKBUILD_PROVIDER, id);
    const apiKey = current.apiKey;
    if (!apiKey) throw new GatewayCredentialError("login-dead", GROKBUILD_PROVIDER, identity);
    // Another caller may already have exchanged a fresh token for this key.
    const cached = this.grokbuildTokens.get(identity);
    if (cached && cached.apiKey === apiKey && cached.accessToken !== staleToken && cached.expiresAtMs > now + 30_000) {
      const next: ProviderCredential = {
        identity,
        apiKey,
        ...(current.apiKeyExpiresAtMs !== undefined ? { apiKeyExpiresAtMs: current.apiKeyExpiresAtMs } : {}),
        accessToken: cached.accessToken,
        expiresAtMs: cached.expiresAtMs,
      };
      const sig = await mtimeSignature(GROKBUILD_PROVIDER, id, this.deps.claudeRegistryPath);
      if (sig !== undefined) this.entries.set(key, { signature: sig, cred: next });
      return next;
    }
    const apiKeyDigest = createHash("sha256").update(apiKey).digest("hex");
    if (this.deadFor.get(key) === apiKeyDigest) throw new GatewayCredentialError("login-dead", GROKBUILD_PROVIDER, identity);
    this.deadFor.delete(key);
    this.deadSignature.delete(key);
    this.deadUntil.delete(key);
    // Cooldown applies to 401-triggered re-exchanges; an initial cold exchange (empty staleToken) is never cooled down.
    const last = this.lastRefreshAt.get(key);
    if (staleToken !== "" && last !== undefined && now - last < REFRESH_COOLDOWN_MS) throw new RefreshCooldownError(GROKBUILD_PROVIDER, identity);
    let exchanged: { accessToken: string; expiresAtMs: number };
    try {
      exchanged = await exchangeGrokbuildApiKey(apiKey, { ...this.deps.grokbuild, now: () => now });
    } catch (err) {
      const dead = err instanceof GrokbuildExchangeError && err.code === "login-dead";
      if (dead) {
        this.deadFor.set(key, apiKeyDigest);
        this.deadSignature.set(key, await mtimeSignature(GROKBUILD_PROVIDER, id, this.deps.claudeRegistryPath));
        this.deadUntil.delete(key);
        this.liveness.delete(key);
        this.grokbuildTokens.delete(identity);
      }
      throw new GatewayCredentialError(dead ? "login-dead" : "refresh-failed", GROKBUILD_PROVIDER, identity, err);
    }
    this.grokbuildTokens.set(identity, { apiKey, accessToken: exchanged.accessToken, expiresAtMs: exchanged.expiresAtMs });
    if (staleToken !== "") this.lastRefreshAt.set(key, now);
    const next: ProviderCredential = {
      identity,
      apiKey,
      ...(current.apiKeyExpiresAtMs !== undefined ? { apiKeyExpiresAtMs: current.apiKeyExpiresAtMs } : {}),
      accessToken: exchanged.accessToken,
      expiresAtMs: exchanged.expiresAtMs,
    };
    const sig = await mtimeSignature(GROKBUILD_PROVIDER, id, this.deps.claudeRegistryPath);
    if (sig !== undefined) this.entries.set(key, { signature: sig, cred: next });
    if (staleToken !== "" && next.accessToken === staleToken) throw new GatewayCredentialError("token-unchanged", GROKBUILD_PROVIDER, identity);
    return next;
  }

  private async doRefresh(provider: GatewayProvider, id: Identity, staleToken: string): Promise<ProviderCredential> {
    if (provider === GEMINI_PROVIDER) return this.refreshGemini(id, staleToken);
    if (provider === GROKBUILD_PROVIDER) return this.refreshGrokbuild(id, staleToken);
    const identity = id.name;
    const current = await this.reload(provider, id);
    // A gateway app token is never a result: when the store holds one, the refresh below spends its refresh token instead.
    if (current.accessToken !== staleToken && !isGatewayAccessToken(current.accessToken)) return current;
    staleToken = current.accessToken;
    const key = `${provider}\u0000${identity}`;
    const staleDigest = createHash("sha256").update(staleToken).digest("hex");
    const now = (this.deps.now ?? Date.now)();
    const deadUntil = this.deadUntil.get(key);
    if (this.deadFor.get(key) === staleDigest && (deadUntil === undefined || now < deadUntil)) throw new GatewayCredentialError("login-dead", provider, identity);
    this.deadFor.delete(key);
    this.deadSignature.delete(key);
    this.deadUntil.delete(key);
    const last = this.lastRefreshAt.get(key);
    if (last !== undefined && now - last < REFRESH_COOLDOWN_MS) throw new RefreshCooldownError(provider, identity);
    // force skips the expiry window (a 401 is the evidence); expectedAccessToken makes the
    // refresh a compare-and-swap under AIS's locks, so a rotation elsewhere is never repeated.
    let result: Awaited<ReturnType<RefreshFn>>;
    try {
      result = await this.refresh(provider as RefreshableTool, id, { force: true, expectedAccessToken: staleToken });
    } catch (err) {
      // Raw errors can carry lock paths or provider text: keep them as `cause` only.
      // Only a dead-grant OAuth code (invalid_grant, refresh_token_expired/reused/invalidated) in the token endpoint's body proves the login is gone; any other 400/401 is not enough.
      const revoked = err instanceof OAuthRefreshError && err.revoked && err.oauthCode !== undefined && DEAD_REFRESH_CODES.has(err.oauthCode);
      if (revoked) {
        this.deadFor.set(key, staleDigest);
        this.deadSignature.set(key, await mtimeSignature(provider, id, this.deps.claudeRegistryPath));
        this.deadUntil.delete(key);
        this.liveness.delete(key);
        await markLoginRevoked(provider, identity, err.oauthCode!, err.refreshFingerprint);
      }
      throw new GatewayCredentialError(err instanceof SwapLockError || (err as { why?: unknown }).why === "shutdown" ? "refresh-lock-timeout" : revoked ? "login-dead" : "refresh-failed", provider, identity, err);
    }
    if (result.outcome === "refreshed") this.lastRefreshAt.set(key, now);
    const next = await this.reload(provider, id);
    if (next.accessToken !== staleToken && !isGatewayAccessToken(next.accessToken)) return next;
    const noGrantDead = result.outcome === "no-grant" && !isSwapPool(id) && !result.readError;
    if (result.outcome === "skipped-revoked" || noGrantDead) {
      this.deadFor.set(key, staleDigest);
      this.deadSignature.set(key, await mtimeSignature(provider, id, this.deps.claudeRegistryPath));
      if (noGrantDead) this.deadUntil.set(key, (this.deps.now ?? Date.now)() + NO_GRANT_DEAD_TTL_MS);
      else this.deadUntil.delete(key);
      this.liveness.delete(key);
      if (result.outcome === "skipped-revoked") await markLoginRevoked(provider, identity, "revoked", result.beforeFingerprint);
    }
    // Detail from the refresher may carry local paths: surface only a reason code.
    // A swap pool's no-grant and any failed refresh are transient here; only a revoked diagnosis or a plain identity with no grant is a dead login.
    const code = result.outcome === "skipped-revoked" || noGrantDead ? "login-dead" : result.outcome === "failed" || result.outcome === "no-grant" || result.outcome === "skipped-read-error" ? "refresh-failed" : "token-unchanged";
    throw new GatewayCredentialError(code, provider, identity);
  }

  private async reload(provider: GatewayProvider, id: Identity): Promise<ProviderCredential> {
    const signature = await mtimeSignature(provider, id, this.deps.claudeRegistryPath);
    return this.load(provider, id, signature);
  }

  private async load(provider: GatewayProvider, id: Identity, signature: string | undefined): Promise<ProviderCredential> {
    const nowMs = (this.deps.now ?? Date.now)();
    let cred = await readCredential(provider, id, this.deps.claudeRegistryPath, nowMs);
    // Absent once could be a store mid-rewrite: only a second clean read that is also empty confirms a logged-out identity.
    if (!cred) {
      await new Promise((r) => setTimeout(r, 50));
      cred = await readCredential(provider, id, this.deps.claudeRegistryPath, nowMs);
    }
    if (!cred) {
      if (provider === GROKBUILD_PROVIDER) this.grokbuildTokens.delete(id.name);
      throw new GatewayCredentialError(isSwapPool(id) ? "no-credential" : "login-dead", provider, id.name);
    }
    if (provider === GROKBUILD_PROVIDER && cred.accessToken === "" && cred.apiKey !== undefined) {
      const cached = this.grokbuildTokens.get(id.name);
      if (cached && cached.apiKey === cred.apiKey && cached.expiresAtMs > nowMs + 30_000) {
        cred = { ...cred, accessToken: cached.accessToken, expiresAtMs: cached.expiresAtMs };
      }
    }
    if (signature !== undefined) this.entries.set(`${provider}\u0000${id.name}`, { signature, cred });
    return cred;
  }

  private async resolve(provider: GatewayProvider, identity: string): Promise<Identity> {
    let found: Identity | undefined;
    if (this.deps.resolveIdentity) {
      found = await this.deps.resolveIdentity(provider, identity);
    } else if (this.deps.resolveConfigDir) {
      const configDir = await this.deps.resolveConfigDir(provider, identity);
      if (configDir) found = { name: identity, label: identity, configDir };
    } else {
      const file = await loadRegistryFor(provider);
      found = findIdentityByNameOrAlias(file.identities, identity);
    }
    if (!found) throw new GatewayCredentialError("unknown-identity", provider, identity);
    if (isRetired(found)) throw new GatewayCredentialError("retired", provider, identity);
    return found;
  }
}
