import { DEFAULT_POOL_APPS_NAMESPACE } from "../gateway/instances-token.ts";
import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { userInfo } from "node:os";
import { Admin, mintedToken, proxyUrl, type GatewayCliDeps } from "../cli/gateway/apps.ts";
import { KUBECTL_REQUEST_TIMEOUT as REQUEST_TIMEOUT, runKubectl, podCanCreateSecret, secretName, writeAppSecret, type KubeApiOptions, type KubectlRunner } from "../cli/gateway/kube-secret.ts";
import { appTokenKey, appendSecretsFile, defaultSecretsPath, readSecretsKey } from "../cli/gateway/secrets-file.ts";
import { TOOL_CONFIGS } from "../cli/identities/resolve-tool.ts";
import { readOpencodeAuth, readOpencodeV2Credentials } from "../cli/limits/opencode-limits.ts";
import { BEDROCK_PROVIDER, readBedrockKey } from "../identities/bedrock-key.ts";
import { refreshRegisteredCodexHomes } from "../identities/codex-gateway-home.ts";
import { hasMemberCopy, memberStoreRoot } from "../identities/gateway-members.ts";
import { readLoginRevoked } from "../identities/gateway-revoked.ts";
import { classifyGeminiIdentity, isGeminiIdentityExcluded } from "../identities/gemini-eligibility.ts";
import { geminiLoginStatus, listGeminiBlockedIdentities, listGeminiIdentities, readGeminiGrant } from "../identities/gemini-grant.ts";
import { GEMINI_POOL_ROUTES, type ApiStyle, type GatewayProvider, type GeminiPoolRoute } from "../gateway/types.ts";
import { GROKBUILD_PROVIDER, isGrokbuildKeyExpired, readGrokbuildKey } from "../identities/grokbuild-key.ts";
import { readEffectiveGrant } from "../identities/oauth-refresh.ts";
import { isUsableOAuthGrant } from "../identities/oauth-reconcile.ts";
import { appPoolMemberNames, isSwapPool } from "../identities/pool/swap-pool.ts";
import { isRetired } from "../identities/retired.ts";
import { findIdentityByNameOrAlias, loadIdentitiesFile } from "../identities/store.ts";
import { readSubqKey, SUBQ_PROVIDER } from "../identities/subq-key.ts";
import { readZaiApiKey } from "../identities/zai-auth.ts";
import { LOCALLLM_PROVIDER, localLlmEnabled } from "../gateway/providers/localllm.ts";
import { BASALT_PROVIDER, basaltEnabled } from "../gateway/providers/basalt.ts";
import { loadRegistryFor } from "../gateway/credentials.ts";
import { gatewayAdminConfig, type GatewayAppsDeps } from "./gateway-apps.ts";
import { PRODUCT_APP_OWNER } from "./gateway-product-apps.ts";
import { gatewayModeActive, readGatewayBedrockState, readGatewayGeminiAccounts, readGatewayGrokbuildState, readGatewaySubqState, readGatewayToolCredentials, type GatewayRegistryDeps } from "./gateway-registry.ts";
import { isInstancePrefix, parseToken } from "../gateway/tokens.ts";
import { PIN_CONSUMER, POOL_CONSUMER, instanceIdsForApp } from "../t3/instances/plan.ts";
import { HttpError } from "./types.ts";

/**
 * Owner rule (29 Nov): adding an identity or a pool creates its gateway apps in the same step, automatically. `ensureGatewayApps`
 * makes sure one pinned app exists for each eligible identity with a gateway login, and one pool app for each provider that has
 * at least one eligible pool member. It runs on the console (which holds the gateway admin credential) after a sign-in, after a pool
 * member is added, at start-up, every 10 minutes, and on demand (POST /api/gateway/apps/ensure).
 *
 * Rules (docs/agents/gateway.md, "Automatic apps"):
 *  - An app is matched by its TARGET (provider plus pinned identity, or provider plus pool), never by name. An existing app under
 *    any name counts; an app is never duplicated, renamed, changed or revoked.
 *  - New names follow src/t3/instances/plan.ts: pool `agents-<provider>`, pin `t3-<provider>-<identity>`.
 *  - A new app gets its token the way `ais gateway app add` delivers it (kube Secret `ais-gateway-<app>`, ~/.secrets).
 *  - The result carries names, providers and targets only. No token reaches it, a log line or an error text.
 *  - Two console replicas cannot create a duplicate or re-point an app: the create is a create-only PUT (`If-None-Match: *`), which
 *    the gateway store answers with an atomic insert that does nothing when the name exists (409). Only the replica whose PUT
 *    answers 201 mints the token.
 *  - A minted token stays in memory until it is delivered. Only the failed step is retried (the kube Secret, then ~/.secrets),
 *    with a per-app backoff of 1 minute doubling to 1 hour. The backoff is a floor, not a timer: a retry runs only on a pass (the
 *    10-minute timer or a trigger), so the real gap is the next pass at or after the due time. A token is never minted twice for one
 *    create: before a mint the app is read again, and a token made after the delivery began (a lost mint answer) stops the mint.
 *  - Each try starts with a read of the app: a revoked or removed app drops its pending delivery at once.
 *  - An app with the standard name that lists no deliverable token is reported, never minted for (a mint is a rotation).
 *  - A console without kube access (a pod with no Role, no kubeconfig, no kubectl, or an API that refuses) skips the kube Secret.
 *    On a host (no KUBERNETES_SERVICE_HOST) a failed apply, Forbidden included, is a real failure.
 *    T3 pods do not need it: they get a per-window token from POST /apps/<app>/instance-token. For an app that only T3 uses the
 *    console mints no token at all (it would be thrown away) and creates the app only. One info note per app goes to `status()`
 *    (`notes`), never to `ensureError`. A token is minted only when some delivery target (kube Secret or the secrets file) works.
 */

export interface EnsureTarget {
  kind: "pin" | "pool";
  identity?: string;
  /** A gemini pool only: the login route its members use (types.ts, `GeminiPoolRoute`). */
  route?: GeminiPoolRoute;
}

export interface EnsureEntry {
  name: string;
  provider: string;
  target: EnsureTarget;
}

export interface EnsureFailure {
  provider: string;
  target: EnsureTarget;
  /** Short reason, never a token. */
  reason: string;
}

export interface EnsureResult {
  /** ISO time the run ended. */
  at: string;
  created: EnsureEntry[];
  existing: EnsureEntry[];
  failed: EnsureFailure[];
}

export interface EnsureScope {
  provider?: string;
  identity?: string;
}

/** Every gateway provider, with the default API style its automatically ensured apps use. */
export const ENSURE_PROVIDERS: Readonly<Record<GatewayProvider, { style: ApiStyle }>> = {
  claude: { style: "anthropic" },
  codex: { style: "openai" },
  kimi: { style: "anthropic" },
  grok: { style: "openai" },
  zai: { style: "anthropic" },
  opencode: { style: "openai" },
  gemini: { style: "gemini" },
  // SubQ (3 Dec 2026): an API-key provider. A pin per live account with a stored key, a pool app while one such account exists.
  subq: { style: "openai" },
  // AWS Bedrock (25 Dec 2026): API-key + region provider. A pin per live account with a stored key, a pool app while one such account exists.
  bedrock: { style: "openai" },
  // Grok Build (25 Dec 2026): Cursor User API key provider (T3 cursor driver). A pin per live account with an unexpired key, a pool app while one exists.
  grokbuild: { style: "cursor" },
  // Local LLM (8 Dec 2026): env-configured cluster service (`AIS_LOCAL_LLM_URL`). Ensures the OpenAI-style pool app while active.
  localllm: { style: "openai" },
  // Basalt (9 Dec 2026): cluster-internal Basalt service (`AIS_BASALT_UPSTREAM`, defaults to in-cluster Service). Ensures the OpenAI-style pool app while active.
  basalt: { style: "openai" },
};

export interface ProviderCandidates {
  /** Eligible identities (live, not blocked, with a gateway login). */
  pins: string[];
  /** True when at least one eligible pool member exists. */
  pool: boolean;
  /** Alias to identity name (default: the text itself). Pins are matched by identity name only. */
  canonical?: (identity: string) => Promise<string>;
  /**
   * Gemini only: the login route of each pin. Given, the provider gets one pool app per route that has a pin (`agents-gemini` for
   * Antigravity, `agents-gemini-opencode` for Google AI Ultra), and `pool` is ignored.
   */
  routes?: Record<string, GeminiPoolRoute>;
}

/** Marker text of the one failure that has no provider: the console cannot see any login store. */
export const ALL_PROVIDERS = "all";

export interface EnsureDeps extends Pick<GatewayAppsDeps, "admin" | "secretsPath" | "fetch" | "kubectl" | "codexHomesPath" | "now"> {
  /** Eligible identities and pool presence of one provider. Default: the registries and the member store. */
  candidates?: (provider: string) => Promise<ProviderCandidates>;
  /** Gateway credential store deps (for DB-first SubQ reads in gateway mode). */
  gatewayRegistry?: GatewayRegistryDeps;
  /** Info and warning log (default console.error). Never gets a token. */
  log?: (line: string) => void;
  timeoutMs?: number;
  /** Environment for the pod check (KUBERNETES_SERVICE_HOST). Default process.env. */
  env?: Record<string, string | undefined>;
  /** Kubernetes API access in a pod. Default: the real one, except an injected `kubectl` without this means kubectl only. */
  kubeApi?: KubeApiOptions;
}

/** Gemini eligibility: a stored login, a live identity in at least one registry, and no Google block. */
export async function geminiCandidates(root: string = memberStoreRoot(), registryPaths?: readonly string[]): Promise<ProviderCandidates> {
  const names = [...new Set(await listGeminiIdentities(root))].sort();
  const blocked = new Set(await listGeminiBlockedIdentities(root).catch(() => []));
  const pins: string[] = [];
  const routes: Record<string, GeminiPoolRoute> = {};
  for (const name of names) {
    if (blocked.has(name)) continue;
    if (await isGeminiIdentityExcluded(name, registryPaths).catch(() => true)) continue;
    const status = await geminiLoginStatus(name, root).catch(() => undefined);
    // A dead (needs_signin) or blocked login serves nothing: no app until the person signs in again.
    if (!status || status.state === "blocked" || status.state === "needs_signin") continue;
    pins.push(name);
    routes[name] = (await readGeminiGrant(name, root).catch(() => undefined))?.route ?? "antigravity";
  }
  const canonical = async (identity: string): Promise<string> => {
    const v = await classifyGeminiIdentity(identity, registryPaths).catch(() => undefined);
    return v?.verdict === "live" ? v.name : identity;
  };
  // Gemini has no swap pools: one pool app per login route serves every eligible login of that route.
  return { pins, pool: pins.length > 0, canonical, routes };
}

/**
 * SubQ eligibility: an account of the SubQ registry (a store row) that is not retired and holds a stored API key. SubQ has no swap pools,
 * so the pool app serves every such account (`appPoolMemberNames` keeps every real login of a registry with no pool record).
 * In gateway mode (when no explicit local `root`/`registryPath` override is passed), reads directly from the PostgreSQL gateway store.
 */
export async function subqCandidates(root?: string, registryPath?: string, gatewayRegistry?: GatewayRegistryDeps): Promise<ProviderCandidates> {
  if (root === undefined && registryPath === undefined && (await gatewayModeActive(gatewayRegistry))) {
    const { file, keys } = await readGatewaySubqState(gatewayRegistry);
    const pins = [...keys.keys()].sort();
    const live = new Set(pins);
    const pool = appPoolMemberNames(file).some((m) => live.has(m));
    const canonical = async (identity: string): Promise<string> => findIdentityByNameOrAlias(file.identities, identity)?.name ?? identity;
    return { pins, pool, canonical };
  }
  const dir = root ?? memberStoreRoot();
  const file = await loadRegistryFor(SUBQ_PROVIDER, dir, registryPath ? [registryPath] : undefined);
  const pins: string[] = [];
  for (const i of file.identities) {
    if (isRetired(i) || isSwapPool(i)) continue;
    if ((await readSubqKey(i.name, dir)) !== undefined) pins.push(i.name);
  }
  const live = new Set(pins);
  const pool = appPoolMemberNames(file).some((m) => live.has(m));
  const canonical = async (identity: string): Promise<string> => findIdentityByNameOrAlias(file.identities, identity)?.name ?? identity;
  return { pins: pins.sort(), pool, canonical };
}

/**
 * Local LLM eligibility: active whenever `AIS_LOCAL_LLM_URL` is configured. Exposes only the pool app (`agents-localllm`,
 * which T3 sync plans as `t3-localllm-pool`), never a duplicate per-identity pin app.
 */
export async function localllmCandidates(env: Record<string, string | undefined> = process.env): Promise<ProviderCandidates> {
  return { pins: [], pool: localLlmEnabled(env) };
}

/**
 * Basalt eligibility: active whenever `basaltEnabled(env)` is true (defaulting to the in-cluster Basalt Service unless
 * `AIS_BASALT_UPSTREAM` is explicitly empty). Exposes only the pool app (`agents-basalt`, which T3 sync plans as `t3-basalt-pool`).
 */
export async function basaltCandidates(env: Record<string, string | undefined> = process.env): Promise<ProviderCandidates> {
  return { pins: [], pool: basaltEnabled(env) };
}

/**
 * Bedrock eligibility: a non-retired, non-pool account of the Bedrock registry that holds a valid stored API key and region.
 * In gateway mode (when no explicit local `root`/`registryPath` override is passed), reads directly from the PostgreSQL gateway store.
 */
export async function bedrockCandidates(root?: string, registryPath?: string, gatewayRegistry?: GatewayRegistryDeps): Promise<ProviderCandidates> {
  if (root === undefined && registryPath === undefined && (await gatewayModeActive(gatewayRegistry))) {
    const { file, keys } = await readGatewayBedrockState(gatewayRegistry);
    const pins = [...keys.keys()].sort();
    const live = new Set(pins);
    const pool = appPoolMemberNames(file).some((m) => live.has(m));
    const canonical = async (identity: string): Promise<string> => findIdentityByNameOrAlias(file.identities, identity)?.name ?? identity;
    return { pins, pool, canonical };
  }
  const dir = root ?? memberStoreRoot();
  const file = await loadRegistryFor(BEDROCK_PROVIDER, dir, registryPath ? [registryPath] : undefined);
  const pins: string[] = [];
  for (const i of file.identities) {
    if (isRetired(i) || isSwapPool(i)) continue;
    if ((await readBedrockKey(i.name, dir)) !== undefined) pins.push(i.name);
  }
  const live = new Set(pins);
  const pool = appPoolMemberNames(file).some((m) => live.has(m));
  const canonical = async (identity: string): Promise<string> => findIdentityByNameOrAlias(file.identities, identity)?.name ?? identity;
  return { pins: pins.sort(), pool, canonical };
}

/**
 * Grok Build eligibility: a non-retired, non-pool account of the Grok Build registry that holds an unexpired stored Cursor User API key.
 * In gateway mode (when no explicit local `root`/`registryPath` override is passed), reads directly from the PostgreSQL gateway store.
 */
export async function grokbuildCandidates(root?: string, registryPath?: string, gatewayRegistry?: GatewayRegistryDeps, nowMs: number = Date.now()): Promise<ProviderCandidates> {
  if (root === undefined && registryPath === undefined && (await gatewayModeActive(gatewayRegistry))) {
    const { file, keys } = await readGatewayGrokbuildState(gatewayRegistry);
    const pins = [...keys.entries()]
      .filter(([, key]) => key !== undefined && !isGrokbuildKeyExpired(key, nowMs))
      .map(([name]) => name)
      .sort();
    const live = new Set(pins);
    const pool = appPoolMemberNames(file).some((m) => live.has(m));
    const canonical = async (identity: string): Promise<string> => findIdentityByNameOrAlias(file.identities, identity)?.name ?? identity;
    return { pins, pool, canonical };
  }
  const dir = root ?? memberStoreRoot();
  const file = await loadRegistryFor(GROKBUILD_PROVIDER, dir, registryPath ? [registryPath] : undefined);
  const pins: string[] = [];
  for (const i of file.identities) {
    if (isRetired(i) || isSwapPool(i)) continue;
    const key = await readGrokbuildKey(i.name, dir);
    if (key !== undefined && !isGrokbuildKeyExpired(key, nowMs)) pins.push(i.name);
  }
  const live = new Set(pins);
  const pool = appPoolMemberNames(file).some((m) => live.has(m));
  const canonical = async (identity: string): Promise<string> => findIdentityByNameOrAlias(file.identities, identity)?.name ?? identity;
  return { pins: pins.sort(), pool, canonical };
}

const nonEmptyKey = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/** Reads whether an OpenCode identity folder holds a usable `opencode-go` key (same fallback order as `src/gateway/credentials.ts`). */
async function hasOpencodeGoKey(configDir: string): Promise<boolean> {
  const v2 = (await readOpencodeV2Credentials(configDir).catch(() => undefined))?.find((c) => c.provider === "opencode-go")?.entry.key;
  if (nonEmptyKey(v2)) return true;
  try {
    const derived = JSON.parse(await readFile(join(configDir, "data", "opencode", "ais-gateway-key.json"), "utf8")) as Record<string, { key?: unknown } | undefined>;
    if (nonEmptyKey(derived?.["opencode-go"]?.key)) return true;
  } catch {
    // Missing or unreadable derived key file: fall through to legacy auth.json.
  }
  const legacy = (await readOpencodeAuth(configDir).catch(() => undefined))?.["opencode-go"]?.key;
  return nonEmptyKey(legacy);
}

/**
 * Default eligibility: the same rules each provider already uses elsewhere.
 * - claude/codex: live identity with a refreshable member-store copy not marked revoked (login-revoked.json).
 * - kimi/grok: live identity with a readable, usable OAuth grant (`readEffectiveGrant`, or PostgreSQL store in gateway mode).
 *   Note: `login-revoked.json` markers currently apply only to `MEMBER_STORE_TOOLS` (`claude`, `codex`); `kimi` and `grok`
 *   reject grants that are expired without a refresh token.
 * - zai: live identity with a literal Z.ai API key in `crush.json` (`readZaiApiKey`, or PostgreSQL store in gateway mode).
 * - opencode: live identity with an `opencode-go` key (v2 DB, derived `ais-gateway-key.json`, or legacy `auth.json`; PostgreSQL store in gateway mode).
 * - gemini/subq/bedrock/grokbuild/localllm/basalt: delegated to their provider candidate helpers.
 * A pool app needs at least one such live, signed-in member, by the same rule the gateway uses (`appPoolMemberNames`).
 */
export async function defaultCandidates(provider: string, over: { root?: string; registryPath?: string; gatewayRegistry?: GatewayRegistryDeps; env?: Record<string, string | undefined>; nowMs?: number } = {}): Promise<ProviderCandidates> {
  if (provider === SUBQ_PROVIDER) return subqCandidates(over.root, over.registryPath, over.gatewayRegistry);
  if (provider === BEDROCK_PROVIDER) return bedrockCandidates(over.root, over.registryPath, over.gatewayRegistry);
  if (provider === GROKBUILD_PROVIDER) return grokbuildCandidates(over.root, over.registryPath, over.gatewayRegistry, over.nowMs);
  if (provider === LOCALLLM_PROVIDER) return localllmCandidates(over.env);
  if (provider === BASALT_PROVIDER) return basaltCandidates(over.env);
  if (provider === "gemini" && over.root === undefined && over.registryPath === undefined && (await gatewayModeActive(over.gatewayRegistry))) {
    const { identities, logins, members } = await readGatewayGeminiAccounts(over.gatewayRegistry ?? {});
    const canonical = async (name: string): Promise<string> => findIdentityByNameOrAlias(identities, name)?.name ?? name;
    const routes = Object.fromEntries(members.map((name) => [name, logins.get(name)?.grant?.route ?? "antigravity"] as const));
    return { pins: members, pool: members.length > 0, canonical, routes };
  }
  if ((provider === "zai" || provider === "kimi" || provider === "grok" || provider === "opencode") && over.root === undefined && over.registryPath === undefined && (await gatewayModeActive(over.gatewayRegistry))) {
    const { file, eligible } = await readGatewayToolCredentials(provider, over.gatewayRegistry, over.nowMs);
    const pins = [...eligible].sort();
    const pool = appPoolMemberNames(file).some((m) => eligible.has(m));
    const canonical = async (identity: string): Promise<string> => findIdentityByNameOrAlias(file.identities, identity)?.name ?? identity;
    return { pins, pool, canonical };
  }
  const root = over.root ?? memberStoreRoot();
  if (provider === "gemini") return geminiCandidates(root, over.registryPath ? [over.registryPath] : undefined);
  const cfg = (TOOL_CONFIGS as Record<string, { identitiesJsonPath: string } | undefined>)[provider];
  if (!cfg) return { pins: [], pool: false };
  const file = await loadIdentitiesFile(over.registryPath ?? cfg.identitiesJsonPath);
  const nowMs = over.nowMs ?? Date.now();
  const pins: string[] = [];
  for (const i of file.identities) {
    if (isRetired(i) || isSwapPool(i)) continue;
    let eligible = false;
    if (provider === "claude" || provider === "codex") {
      eligible = hasMemberCopy(provider, i.name, root) && readLoginRevoked(provider, i.name, root) === undefined;
    } else if (provider === "kimi" || provider === "grok") {
      const found = await readEffectiveGrant(provider, i).catch(() => undefined);
      eligible = found !== undefined && isUsableOAuthGrant(found.grant, nowMs);
    } else if (provider === "zai") {
      eligible = (await readZaiApiKey(i.configDir).catch(() => undefined)) !== undefined;
    } else if (provider === "opencode") {
      eligible = await hasOpencodeGoKey(i.configDir).catch(() => false);
    }
    if (eligible) pins.push(i.name);
  }
  const live = new Set(pins);
  // The pool rule of the gateway (appPoolMemberNames): the allowed accounts of the swap pools, and every real login when the
  // registry has no swap pool record. A pool app needs at least one such member with a live login.
  const pool = appPoolMemberNames(file).some((m) => live.has(m));
  const canonical = async (identity: string): Promise<string> => findIdentityByNameOrAlias(file.identities, identity)?.name ?? identity;
  return { pins: pins.sort(), pool, canonical };
}

interface StoredApp {
  name: string;
  provider: string;
  state: string;
  namespace: string;
  owner: string;
  /** API style as the admin list shows it, when it does. */
  style?: string;
  /** Hand-set limits and model list. The admin PUT keeps none of them, so a move sends them back. */
  models?: string[];
  dailyTokens?: number;
  reservePercent?: number;
  defaultProject?: string;
  target: EnsureTarget;
  /** ISO time the app was created, when the gateway tells. */
  createdAt?: string;
  /** Token metadata as the admin list shows it (never a token). Undefined when the gateway sends none, which never counts as "no tokens". */
  tokens?: StoredToken[];
}

interface StoredToken {
  prefix: string;
  createdAt?: string;
  expiresAt?: string;
}

const mostCommon = (values: string[]): string | undefined => {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
};

function parseApps(json: Record<string, unknown>): StoredApp[] {
  const list = Array.isArray(json.apps) ? (json.apps as Array<Record<string, unknown>>) : [];
  return list.flatMap((a) => {
    const t = a.target as Record<string, unknown> | undefined;
    if (typeof a.name !== "string" || typeof a.provider !== "string" || !t) return [];
    const route = GEMINI_POOL_ROUTES.find((r) => r === t.route);
    const target: EnsureTarget | undefined = t.kind === "pool" ? { kind: "pool", ...(route ? { route } : {}) } : t.kind === "pin" && typeof t.identity === "string" ? { kind: "pin", identity: t.identity } : undefined;
    if (!target) return [];
    return [{ name: a.name, provider: a.provider, state: a.state === "revoked" ? "revoked" : "active", namespace: typeof a.namespace === "string" ? a.namespace : "", owner: typeof a.owner === "string" ? a.owner : "", ...(typeof a.style === "string" ? { style: a.style } : {}), ...(Array.isArray(a.models) && a.models.every((m) => typeof m === "string") ? { models: a.models as string[] } : {}), ...(typeof a.dailyTokens === "number" ? { dailyTokens: a.dailyTokens } : {}), ...(typeof a.reservePercent === "number" ? { reservePercent: a.reservePercent } : {}), ...(typeof a.defaultProject === "string" ? { defaultProject: a.defaultProject } : {}), target, ...(typeof a.createdAt === "string" ? { createdAt: a.createdAt } : {}), ...parseTokens(a.tokens) }];
  });
}

function parseTokens(raw: unknown): { tokens?: StoredToken[] } {
  if (!Array.isArray(raw)) return {};
  const tokens = (raw as Array<Record<string, unknown>>).flatMap((t) => (t && typeof t.prefix === "string" ? [{ prefix: t.prefix, ...(typeof t.createdAt === "string" ? { createdAt: t.createdAt } : {}), ...(typeof t.expiresAt === "string" ? { expiresAt: t.expiresAt } : {}) }] : []));
  return { tokens };
}

/**
 * A derived instance token, minted by a pod's t3-instances sync: its prefix starts with `z` AND it has an expiry (every instance token
 * is made with one). Before 26 Nov 2026 `generateToken` also made `z` prefixes, so a real app token with a `z` prefix and no expiry is
 * a delivered token, never an instance token.
 */
const isInstanceToken = (t: StoredToken): boolean => isInstancePrefix(t.prefix) && t.expiresAt !== undefined;

/**
 * Tokens that a console delivery could have made and that still work. A derived instance token is not a delivered app token: a pod
 * holds it, `~/.secrets` and the kube Secret do not.
 */
const deliverableTokens = (tokens: StoredToken[], at: number): StoredToken[] => tokens.filter((t) => !isInstanceToken(t) && (t.expiresAt === undefined || !(Date.parse(t.expiresAt) <= at)));

/**
 * True when the stored target `a` serves the wanted target `b`. A route-less gemini pool app (made before routes) stands for the
 * Antigravity pool: `ensureOne` then writes the route on it.
 */
const sameTarget = (a: EnsureTarget, b: EnsureTarget): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === "pin") return a.identity?.toLowerCase() === b.identity?.toLowerCase();
  return (a.route ?? "antigravity") === (b.route ?? "antigravity");
};

/** One token that is minted (or about to be) but not delivered yet. The token lives in memory only, never in a result or a log. */
interface PendingDelivery {
  name: string;
  provider: string;
  target: EnsureTarget;
  namespace: string;
  url: string;
  /** Undefined until minted: a failed mint is retried, a minted token never is. */
  token?: string;
  kubeDone: boolean;
  fileDone: boolean;
  homesDone: boolean;
  /** Time (ms) the console began this delivery. A token the gateway made after it is ours or another replica's, never a reason to mint again. */
  startedAt: number;
  /** A token exists on the app but its value never reached this console (a lost mint answer). Never mint again; a person rotates by hand. */
  lost?: boolean;
  attempts: number;
  /** Earliest time (ms) of the next try. */
  nextAt: number;
}

/**
 * An app that has no deliverable token for this long is due for a mint (a console that restarted between the create and the
 * delivery loses its pending token). The grace stops a second console replica from minting while the first still delivers.
 */
export const EMPTY_APP_GRACE_MS = 5 * 60_000;
/** Clock difference allowed between this console and the gateway when a token's creation time is compared with the start of a delivery. */
const CLOCK_SKEW_MS = 60_000;

export const RETRY_MIN_MS = 60_000;
export const RETRY_MAX_MS = 3_600_000;
const backoffMs = (attempts: number): number => Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.max(0, attempts - 1));

const targetLabel = (t: EnsureTarget): string => (t.kind === "pin" ? t.identity! : t.route ? `pool (${t.route})` : "pool");

/** The pool app name and the pin app name patterns of src/t3/instances/plan.ts. */
/** The standard pool app name. The Google AI Ultra pool of gemini is `agents-gemini-opencode`; the Antigravity pool keeps `agents-gemini`. */
export const poolAppName = (provider: string, route?: GeminiPoolRoute): string => (route === "google-ai-plan" ? `agents-${provider}-opencode` : `agents-${provider}`);

export const poolAppsNamespace = (): string => process.env.AIS_GATEWAY_POOL_APPS_NAMESPACE || DEFAULT_POOL_APPS_NAMESPACE;
export const pinAppName = (provider: string, identity: string): string => `t3-${provider}-${identity}`;

const APP_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The first line of a text, at most 200 characters. */
const firstLine = (text: string): string => (text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").trim().slice(0, 200);

/** The text of an error with any token removed. */
const clean = (e: unknown, secrets: string[] = []): string => secrets.reduce((m, s) => (s ? m.split(s).join("[redacted]") : m), (e instanceof Error ? e.message : String(e)).replace(/\baisg?_[A-Za-z0-9_-]{8,}/g, "[redacted]"));

/** kubectl failures that mean "this process has no kube access", as opposed to a failure of one apply. */
const NO_KUBE = /connection refused|was refused|no configuration has been provided|current-context is not set|unable to load in-cluster|couldn't get current server API|forbidden|unauthorized|executable file not found|ENOENT|no such host|i\/o timeout/i;

/** kubectl apply failures that mean RBAC or auth explicitly refused the Secret write (never a timeout or transient error). */
const KUBE_REFUSED = /\b(?:forbidden|unauthorized)\b/i;

const noKubeNote = (app: string): string => `no kube access in this pod; T3 gets the token through /apps/${app}/instance-token`;

/** True when a T3 instance uses the app, so T3 reaches it through the instance-token route and needs no delivered token. */
const t3Uses = (p: { name: string; provider: string; target: EnsureTarget }): boolean => instanceIdsForApp({ name: p.name, provider: p.provider, target: p.target, state: "active" } as never).length > 0;

/** True when the secrets file (or its folder, when it does not exist yet) can be written. */
function secretsWritable(path: string | undefined): boolean {
  const file = path ?? defaultSecretsPath();
  try {
    accessSync(existsSync(file) ? file : dirname(file), fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export class GatewayAppsEnsurer {
  private chain: Promise<unknown> = Promise.resolve();
  private last: EnsureResult | undefined;
  private lastError: string | undefined;
  private lastLogged: string | undefined;
  /** Apps created whose token is not delivered yet, by name. */
  private readonly pending = new Map<string, PendingDelivery>();
  /** Info notes by app (no kube access: T3 uses the instance-token route). One per app, kept while the condition holds. */
  private readonly notes = new Map<string, string>();
  /** The kube probe of the current pass, by namespace. */
  private kubeProbes = new Map<string, Promise<boolean>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: EnsureDeps = {}) {}

  /** What the last run did, and why it failed when it did. Names only. */
  status(): { last?: EnsureResult; error?: string; pendingDelivery: string[]; notes?: string[] } {
    return { ...(this.last ? { last: this.last } : {}), ...(this.lastError ? { error: this.lastError } : {}), pendingDelivery: [...this.pending.keys()].sort(), ...(this.notes.size > 0 ? { notes: [...this.notes.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((e) => e[1]) } : {}) };
  }

  /** One run at a time in this process; a second call waits for the first, then runs again with its own scope. */
  run(scope: EnsureScope = {}): Promise<EnsureResult> {
    const next = this.chain.then(() => this.once(scope));
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Fire and forget for the sign-in and pool triggers. A failure is logged and kept in `status()`; the request never fails. */
  trigger(scope: EnsureScope = {}): void {
    void this.run(scope).catch(() => undefined);
  }

  /** First run now (one retry after a minute when it fails, for a gateway that is not up yet), then every 10 minutes. */
  start(intervalMs = 10 * 60_000): void {
    this.stop();
    const first = () => this.run().then((r) => r, () => undefined).then((r) => {
      if (!r) {
        this.retry = setTimeout(() => this.trigger(), 60_000);
        this.retry.unref?.();
      }
    });
    void first();
    this.timer = setInterval(() => this.trigger(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.retry) clearTimeout(this.retry);
    this.timer = undefined;
    this.retry = undefined;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private log(line: string): void {
    (this.deps.log ?? ((l: string) => console.error(l)))(line);
  }

  /** The same failure text is logged once, not at every 10-minute pass. */
  private logOnce(line: string | undefined): void {
    if (line === this.lastLogged) return;
    this.lastLogged = line;
    if (line) this.log(line);
  }

  private async once(scope: EnsureScope): Promise<EnsureResult> {
    try {
      const result = await this.ensure(scope);
      this.last = result;
      this.lastError = result.failed.length > 0 ? `${result.failed.length} gateway app(s) could not be ensured: ${result.failed.map((f) => `${f.provider === ALL_PROVIDERS ? "all providers" : `${f.provider}/${targetLabel(f.target)}`}: ${f.reason}`).join("; ")}` : undefined;
      this.logOnce(this.lastError ? `[ais] gateway apps ensure: ${this.lastError}` : undefined);
      return result;
    } catch (e) {
      // A console with no gateway admin has nothing to ensure: no error is shown and nothing is logged. The explicit route still answers 503.
      if (e instanceof HttpError && e.status === 503) {
        this.lastError = undefined;
        throw e;
      }
      this.lastError = clean(e);
      this.logOnce(`[ais] gateway apps ensure failed: ${this.lastError}`);
      throw e;
    }
  }

  private async ensure(scope: EnsureScope): Promise<EnsureResult> {
    const cfg = await gatewayAdminConfig(this.deps);
    if (!cfg) throw new HttpError(503, "gateway admin is not configured on this console");
    const inner = this.deps.fetch ?? fetch;
    const ms = this.deps.timeoutMs ?? 15_000;
    const doFetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => inner(input, { ...init, signal: AbortSignal.timeout(ms) })) as typeof fetch;
    const admin = new Admin(cfg.url, cfg.token, doFetch);
    const cli: GatewayCliDeps = {
      fetch: doFetch,
      kubectl: this.deps.kubectl ?? runKubectl,
      kubeApi: this.kubeApi(),
      ...(this.deps.secretsPath ? { secretsPath: this.deps.secretsPath } : {}),
      ...(this.deps.codexHomesPath ? { codexHomesPath: this.deps.codexHomesPath } : {}),
      // Nothing of the delivery is printed: the token never reaches a line.
      out: () => {},
      now: this.now.bind(this),
    };
    const result: EnsureResult = { at: new Date().toISOString(), created: [], existing: [], failed: [] };
    this.kubeProbes = new Map();

    // Apps created earlier whose token is not delivered: retry only the step that failed, when its backoff has passed.
    for (const p of [...this.pending.values()]) {
      if (p.nextAt > this.now()) {
        result.failed.push({ provider: p.provider, target: p.target, reason: `token of ${p.name} not delivered yet; next try at ${new Date(p.nextAt).toISOString()}` });
        continue;
      }
      const failure = await this.deliver(admin, cli, p);
      if (failure) result.failed.push({ provider: p.provider, target: p.target, reason: failure });
    }

    const gw: GatewayRegistryDeps = this.deps.gatewayRegistry ?? {
      ...(this.deps.admin ? { admin: this.deps.admin } : {}),
      ...(this.deps.secretsPath ? { secretsPath: this.deps.secretsPath } : {}),
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
    };
    const dbBacked = !this.deps.candidates && (await gatewayModeActive(gw));
    const localllmActive = !this.deps.candidates && localLlmEnabled(this.deps.env ?? process.env);
    const basaltActive = !this.deps.candidates && basaltEnabled(this.deps.env ?? process.env);
    const missingMemberStore = !this.deps.candidates && !existsSync(memberStoreRoot());
    const dbBackedProviders = new Set<string>([SUBQ_PROVIDER, BEDROCK_PROVIDER, GROKBUILD_PROVIDER, "gemini", "zai", "kimi", "grok", "opencode"]);
    // No member store means no disk-backed login can be seen: say so once, not once per provider.
    // In gateway mode, SubQ/Bedrock/Grok Build/Gemini/Z.ai/Kimi/Grok/OpenCode read directly from PostgreSQL, Local LLM reads from AIS_LOCAL_LLM_URL, and Basalt reads from AIS_BASALT_UPSTREAM.
    const skipMemberStoreWarning =
      (dbBacked && scope.provider !== undefined && dbBackedProviders.has(scope.provider)) ||
      (localllmActive && scope.provider === LOCALLLM_PROVIDER) ||
      (basaltActive && scope.provider === BASALT_PROVIDER);
    if (missingMemberStore && !skipMemberStoreWarning) {
      result.failed.push({ provider: ALL_PROVIDERS, target: { kind: "pool" }, reason: "the gateway member store is missing in this console's home, so no login can be seen and no app is created" });
      if (!dbBacked && !localllmActive && !basaltActive) return result;
    }

    for (const provider of Object.keys(ENSURE_PROVIDERS) as GatewayProvider[]) {
      if (scope.provider !== undefined && scope.provider !== provider) continue;
      if (missingMemberStore && !(dbBacked && dbBackedProviders.has(provider)) && provider !== LOCALLLM_PROVIDER && provider !== BASALT_PROVIDER) continue;
      let cand: ProviderCandidates;
      try {
        cand = await (this.deps.candidates ?? ((p: string) => defaultCandidates(p, { gatewayRegistry: gw, ...(this.deps.env ? { env: this.deps.env } : {}) })))(provider);
      } catch (e) {
        result.failed.push({ provider, target: { kind: "pool" }, reason: `eligibility unreadable: ${clean(e)}` });
        continue;
      }
      const canon = cand.canonical ?? (async (identity: string) => identity);
      // A sign-in reports the name the person typed: resolve an alias to the identity name before matching pins.
      const scoped = scope.identity === undefined ? undefined : (await canon(scope.identity).catch(() => scope.identity!)).toLowerCase();
      const wanted: EnsureTarget[] = [];
      // Route pools with no live login are only checked: an existing pool app of that route gets its route set (an old route-less
      // `agents-gemini` would otherwise keep taking every member), but no app is created for it.
      const checkOnly = new Set<EnsureTarget>();
      if (cand.routes) {
        for (const route of GEMINI_POOL_ROUTES) {
          const target: EnsureTarget = { kind: "pool", route };
          if (!cand.pins.some((pin) => cand.routes![pin] === route)) checkOnly.add(target);
          wanted.push(target);
        }
      } else if (cand.pool) wanted.push({ kind: "pool" });
      for (const identity of cand.pins) if (scoped === undefined || scoped === identity.toLowerCase()) wanted.push({ kind: "pin", identity });
      for (const target of wanted) await this.ensureOne(admin, cli, canon, provider, target, result, checkOnly.has(target));
    }
    return result;
  }

  /** One info note per app, logged once. Not an error. */
  private note(app: string, t3 = true): void {
    if (this.notes.has(app)) return;
    const text = t3 ? noKubeNote(app) : `no kube access in this pod; the kube Secret of ${app} was skipped and its token is in the secrets file only`;
    this.notes.set(app, text);
    this.log(`[ais] gateway apps ensure: ${text}`);
  }

  /** True in a pod (`KUBERNETES_SERVICE_HOST` is set). */
  private inPod(): boolean {
    const host = (this.deps.env ?? process.env).KUBERNETES_SERVICE_HOST;
    return host !== undefined && host !== "";
  }

  /** Kubernetes API options. An injected kubectl alone (a test) keeps the API path off. */
  private kubeApi(): KubeApiOptions {
    return this.deps.kubeApi ?? (this.deps.kubectl ? { env: {} } : {});
  }

  /** True when this console has no usable kube access for the Secret of `app`. Probed once per pass, namespace and Secret. */
  private noKube(cli: GatewayCliDeps, namespace: string, app: string): Promise<boolean> {
    const key = `${namespace}/${secretName(app)}`;
    let probe = this.kubeProbes.get(key);
    if (!probe) {
      const inPod = this.inPod();
      // In a pod the probe is a SelfSubjectAccessReview with the Secret name (the Role is name-scoped).
      probe = podCanCreateSecret(namespace, secretName(app), cli.kubeApi)
        .catch(() => false)
        .then(async (allowed): Promise<boolean> => {
          if (allowed !== undefined) return !allowed;
          const res = await cli.kubectl(["auth", "can-i", "create", "secrets", "--namespace", namespace, REQUEST_TIMEOUT], "");
          // Exit 0 is "yes". Another exit is "no kube access" in a pod (no Role, no in-cluster credentials, an API that refuses) or when the
          // text says the API or the config is not there; elsewhere the apply gets its own try and its own error.
          return res.code !== 0 && (inPod || NO_KUBE.test(res.stderr));
        })
        .catch(() => true);
      this.kubeProbes.set(key, probe);
    }
    return probe;
  }

  /** One delivery try. Returns a failure reason, or undefined when the token is fully delivered (or the app is gone). */
  private async deliver(admin: Admin, cli: GatewayCliDeps, p: PendingDelivery): Promise<string | undefined> {
    let step = "app check";
    try {
      // Every try starts with the app: a revoke after the mint must stop the kube and secrets retries too, not only the mint.
      const cur = await admin.call("GET", `/apps/${p.name}`, undefined, [404]);
      if (cur.status === 404 || cur.json.state === "revoked") {
        this.pending.delete(p.name);
        return undefined;
      }
      if (p.token === undefined) {
        // No kube access here: T3 gets its token through /apps/<app>/instance-token, so a minted token for a T3 app would be thrown away.
        // An app with another user is minted only when the secrets file can take the token.
        if (await this.noKube(cli, p.namespace, p.name)) {
          if (t3Uses(p) || !secretsWritable(cli.secretsPath)) {
            this.pending.delete(p.name);
            this.note(p.name);
            return undefined;
          }
        } else this.notes.delete(p.name);
        step = "token mint";
        // A mint whose answer was lost (timeout) may have worked. A token made after this delivery began means: never mint again.
        const seen = deliverableTokens(parseTokens(cur.json.tokens).tokens ?? [], this.now()).filter((t) => t.createdAt === undefined || Date.parse(t.createdAt) >= p.startedAt - CLOCK_SKEW_MS);
        if (seen.length > 0) {
          // A person (ais gateway app rotate) already delivered a token for this app only when the stored value is one of the tokens seen
          // (same prefix). An older value (a previous token of the app) proves nothing. Only prefixes are compared, never logged.
          const stored = await readSecretsKey(appTokenKey(p.name), cli.secretsPath).catch(() => undefined);
          const storedPrefix = stored === undefined ? undefined : parseToken(stored)?.prefix;
          if (storedPrefix !== undefined && seen.some((t) => t.prefix === storedPrefix)) {
            this.pending.delete(p.name);
            return undefined;
          }
          p.lost = true;
          p.attempts += 1;
          p.nextAt = this.now() + backoffMs(p.attempts);
          return `a token of ${p.name} was minted but its value never reached this console, so none is delivered and no second one is minted; rotate it by hand (ais gateway app rotate ${p.name})`;
        }
        p.token = mintedToken((await admin.call("POST", `/apps/${p.name}/tokens`, {})).json);
      }
      step = "kube Secret";
      if (!p.kubeDone) {
        // The error names the Secret, the namespace and the first line of kubectl's stderr (its long openapi text stays out).
        const short: KubectlRunner = async (args, stdin) => {
          const res = await cli.kubectl(args, stdin);
          return { ...res, stderr: firstLine(res.stderr) };
        };
        if (await this.noKube(cli, p.namespace, p.name)) this.note(p.name, t3Uses(p));
        else {
          try {
            await writeAppSecret(p.namespace, p.name, { url: p.url, username: p.name, token: p.token }, short, cli.kubeApi);
          } catch (e) {
            // In a pod an explicit RBAC/auth refusal on the apply (Forbidden/Unauthorized) skips the Secret and keeps the token in the file.
            // A timeout or other transient error is retried on the next pass, never skipped permanently.
            // On a host (no KUBERNETES_SERVICE_HOST) Forbidden or any other kube failure is a real failure: the consumer would get no Secret.
            if (!this.inPod() || !KUBE_REFUSED.test(e instanceof Error ? e.message : String(e))) throw e;
            this.note(p.name, t3Uses(p));
          }
        }
        p.kubeDone = true;
      }
      step = "secrets file";
      if (!p.fileDone) {
        // A retry that finds the right value already there changes nothing, so it writes no backup copy.
        const key = appTokenKey(p.name);
        if ((await readSecretsKey(key, cli.secretsPath).catch(() => undefined)) !== p.token) await appendSecretsFile(key, p.token, cli.secretsPath, Math.floor(cli.now() / 1000));
        p.fileDone = true;
      }
      if (!p.homesDone) {
        // Registered Codex homes get the token too; a failure here is not a delivery failure.
        await refreshRegisteredCodexHomes(p.name, p.token, cli.codexHomesPath).catch(() => undefined);
        p.homesDone = true;
      }
      this.pending.delete(p.name);
      this.log(`[ais] gateway apps ensure: delivered the token of ${p.name}`);
      return undefined;
    } catch (e) {
      p.attempts += 1;
      p.nextAt = this.now() + backoffMs(p.attempts);
      return `token of ${p.name} not delivered (${step} failed, next try at ${new Date(p.nextAt).toISOString()}): ${clean(e, p.token ? [p.token] : [])}`;
    }
  }

  /** Begin the delivery of one app's token and try it once. Returns a failure reason, or undefined. */
  private async startDelivery(admin: Admin, cli: GatewayCliDeps, name: string, provider: string, target: EnsureTarget, namespace: string, url: string): Promise<string | undefined> {
    const p: PendingDelivery = { name, provider, target, namespace, url, kubeDone: false, fileDone: false, homesDone: false, startedAt: this.now(), attempts: 0, nextAt: 0 };
    this.pending.set(name, p);
    return this.deliver(admin, cli, p);
  }

  /** True when the gateway lists the app's tokens, none of them works for a delivery, and the app is older than the grace. */
  private emptyAndOld(app: StoredApp): boolean {
    if (app.tokens === undefined) return false;
    if (deliverableTokens(app.tokens, this.now()).length > 0) return false;
    const created = app.createdAt === undefined ? NaN : Date.parse(app.createdAt);
    return Number.isNaN(created) || this.now() - created >= EMPTY_APP_GRACE_MS;
  }

  /** `checkOnly`: update an existing app of the target (namespace, route), but never create one and never report it. */
  private async ensureOne(admin: Admin, cli: GatewayCliDeps, canon: (identity: string) => Promise<string>, provider: GatewayProvider, target: EnsureTarget, result: EnsureResult, checkOnly = false): Promise<void> {
    const fail = (reason: string): void => {
      result.failed.push({ provider, target, reason });
    };
    // Active apps of this provider that serve the target, matching pins by identity name (an app made with an alias counts).
    const find = async (apps: StoredApp[]): Promise<StoredApp | undefined> => {
      for (const a of apps) {
        if (a.state !== "active" || a.provider !== provider) continue;
        // A route-less pool app carrying another route's standard name (e.g. a legacy `agents-gemini-opencode`)
        // belongs to that route and must not be matched as a different route's pool app.
        if (
          target.kind === "pool" &&
          target.route !== undefined &&
          a.target.kind === "pool" &&
          a.target.route === undefined &&
          GEMINI_POOL_ROUTES.some((r) => r !== target.route && a.name === poolAppName(provider, r))
        ) {
          continue;
        }
        const stored = a.target.kind === "pin" ? { kind: "pin" as const, identity: await canon(a.target.identity!).catch(() => a.target.identity!) } : a.target;
        if (sameTarget(stored, target)) return a;
      }
      return undefined;
    };
    try {
      // A fresh read before every create, so a replica that created the app a moment ago is seen.
      // Product pool apps (`<product>-<provider>`, made by POST /api/gateway/apps/product) are not part of this design: they never
      // stand in for `agents-<provider>`, whatever their name sorts like, and never set the owner or namespace of a new app.
      const apps = parseApps((await admin.call("GET", "/apps")).json).filter((a) => a.owner !== PRODUCT_APP_OWNER);
      const name = target.kind === "pool" ? poolAppName(provider, target.route) : pinAppName(provider, target.identity!.toLowerCase());
      // A legacy route-less pool app with the exact standard name (e.g. `agents-gemini-opencode` created before `target.route`
      // existed) is matched here so `routeMissing` upgrades it via `PUT /apps/${name}` instead of failing on a name collision.
      const exactRouteLessPool =
        target.kind === "pool" && target.route !== undefined
          ? apps.find((a) => a.state === "active" && a.provider === provider && a.name === name && a.target.kind === "pool" && a.target.route === undefined)
          : undefined;
      // The standard name first: an active app of that exact name serving the target is the one this pass checks.
      const found = (await find(apps.filter((a) => a.name === name))) ?? exactRouteLessPool ?? (await find(apps));
      if (checkOnly && (!found || found.name !== name)) return;
      if (found) {
        if (!checkOnly) result.existing.push({ name: found.name, provider, target });
        // An automatic pool app (standard name, pool target) belongs in the pool namespace. Move the record only: tokens stay as they are.
        // A gemini pool app without its route (made before routes) gets the route in the same write.
        const routeMissing = target.kind === "pool" && target.route !== undefined && found.target.route !== target.route;
        if (target.kind === "pool" && found.name === name && (found.namespace !== poolAppsNamespace() || routeMissing)) {
          const ns = poolAppsNamespace();
          const style = found.style ?? ENSURE_PROVIDERS[provider].style;
          // The admin call throws on a failed answer, and the pass reports that as a failure of this app.
          await admin.call("PUT", `/apps/${name}`, {
            owner: found.owner || userInfo().username,
            namespace: ns,
            provider,
            style,
            target,
            ...(found.models !== undefined ? { models: found.models } : {}),
            ...(found.dailyTokens !== undefined ? { dailyTokens: found.dailyTokens } : {}),
            ...(found.reservePercent !== undefined ? { reservePercent: found.reservePercent } : {}),
            ...(found.defaultProject !== undefined ? { defaultProject: found.defaultProject } : {}),
          });
          if (found.namespace !== ns) this.log(`[ais] gateway apps ensure: moved ${name} from namespace ${found.namespace || "(none)"} to ${ns}`);
          if (routeMissing) this.log(`[ais] gateway apps ensure: set route ${target.route} on ${name}`);
        }
        if (checkOnly) return;
        // An app made by this ensurer (standard name) with no deliverable token lost its token to a console restart. Never mint here: a mint
        // is a rotation (it expires the tokens other holders use), and two replicas could both do it. A person rotates by hand.
        if (found.name === name && !this.pending.has(name) && this.emptyAndOld(found)) {
          // With no kube access here, a T3 app is expected to hold no delivered token: T3 uses the instance-token route.
          if (t3Uses({ name, provider, target }) && found.namespace && (await this.noKube(cli, found.namespace, name))) {
            this.note(name);
            return;
          }
          fail(`app ${name} has no deliverable token (the console that made it stopped before delivery); no token is minted automatically, so run: ais gateway app rotate ${name}`);
        }
        return;
      }
      if (!APP_NAME.test(name)) return fail(`"${name}" is not a valid app name`);
      const taken = apps.find((a) => a.name === name);
      if (taken) {
        return fail(
          taken.state === "revoked"
            ? `the standard name ${name} is taken by a revoked app; a revoked app is final, so make an app for this target under another name (ais gateway app add)`
            : `the standard name ${name} is used by an active ${taken.provider} app with another target`,
        );
      }
      const same = apps.filter((a) => a.provider === provider && a.state === "active");
      const namespace = target.kind === "pool" ? poolAppsNamespace() : process.env.AIS_GATEWAY_APPS_NAMESPACE || mostCommon(same.map((a) => a.namespace).filter(Boolean)) || mostCommon(apps.filter((a) => a.state === "active").map((a) => a.namespace).filter(Boolean));
      if (!namespace) return fail("no namespace known: set AIS_GATEWAY_APPS_NAMESPACE or create one app by hand");
      const owner = process.env.AIS_GATEWAY_APPS_OWNER || mostCommon(same.map((a) => a.owner).filter(Boolean)) || mostCommon(apps.map((a) => a.owner).filter(Boolean)) || userInfo().username;
      const url = await proxyUrl(cli, {}, name);
      // Create-only: a name that exists is never changed, so two replicas cannot both create it or re-point an app made in between.
      const put = await admin.call("PUT", `/apps/${name}`, { owner, namespace, provider, style: ENSURE_PROVIDERS[provider].style, target, consumer: target.kind === "pin" ? PIN_CONSUMER : POOL_CONSUMER }, [409], { "if-none-match": "*" });
      if (put.status !== 201) {
        // Another replica created the name between the read and the write (409): it also mints the token. Check what it made.
        const again = parseApps((await admin.call("GET", "/apps")).json).filter((a) => a.owner !== PRODUCT_APP_OWNER);
        const now = (await find(again.filter((a) => a.name === name))) ?? (await find(again));
        if (now) result.existing.push({ name: now.name, provider, target });
        else fail(`the standard name ${name} was taken a moment ago by another app with another target`);
        return;
      }
      result.created.push({ name, provider, target });
      this.log(`[ais] gateway apps ensure: created ${name} (${provider}, ${target.kind === "pin" ? `pin ${target.identity}` : targetLabel(target)})`);
      const failure = await this.startDelivery(admin, cli, name, provider, target, namespace, url);
      if (failure) fail(`app ${name} created, ${failure}`);
    } catch (e) {
      fail(clean(e));
    }
  }
}

export type GatewayEnsureLike = Pick<GatewayAppsEnsurer, "run" | "trigger" | "status">;
