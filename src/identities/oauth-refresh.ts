import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  grantFingerprint,
  jwtExpSeconds,
  readPiEntry,
  reconcileNativeProviderStores,
  nativeStorePathFor,
  readProviderGrantCopy,
  withReadErrorProbe,
  writePiEntry,
  writeProviderGrantCopy,
  type NativeReconcilableTool,
  type OAuthGrant,
} from "./oauth-reconcile.ts";
import { expandPath } from "./match.ts";
import { findIdentityByNameOrAlias, loadIdentitiesFile } from "./store.ts";
import { isRetired } from "./retired.ts";
import { CLAUDE_CONFIG, PI_CONFIG } from "./tool-configs.ts";
import { isSwapPool, poolsHoldingMember } from "./pool/swap-pool.ts";
import { codexAccountIdOfDir } from "./codex-auth.ts";
import { SwapLockError, withOauthRefreshLock, withOauthRefreshLocks } from "./claude-swap-lock.ts";
import { isGatewayManagedHere } from "./gateway-managed.ts";
import { isGatewayOwnerProcess } from "./gateway-managed.ts";
import { folderHoldsGatewayEntry } from "./gateway-routed.ts";
import { hasMemberCopy, isRefreshableLoginText, isMemberStoreTool, isUnderMemberStore, memberDir, memberLoginFile, memberStoreEnabled } from "./gateway-members.ts";
import { isGatewayAccessToken, isGatewayRoutedDir } from "./claude-gateway-entry.ts";
import type { Identity } from "./types.ts";
import { kimiCredentialStores, persistKimiCredentials, readFreshestKimiCredentials } from "../cli/limits/kimi-store.ts";
import { refreshKimiOAuthToken } from "../cli/limits/kimi-limits.ts";
import type { KimiOAuthCredentials } from "../cli/limits/kimi-limits.ts";

/**
 * Daemon-side PROACTIVE OAuth refresh — the layer PR #60's reconcile cannot
 * provide. The reconcile only arbitrates between EXISTING copies; access
 * tokens still expire by design, and until now only the real CLI's own next
 * run ever renewed the grant (so a token pi refreshed during pi usage read
 * as expired in every other store until that CLI happened to run again, and
 * an expired grant sat expired until then). This module POSTs each
 * provider's OAuth token endpoint with the stored refresh token and writes
 * the rotated grant through to EVERY store of the account per the
 * one-credential law (atomic, 0600, one-time backup), so no copy ever has
 * to wait for its own CLI to refresh.
 *
 * Endpoints and client ids were taken from the real CLIs' own code on this
 * machine (public OAuth clients, embedded in the distributed binaries —
 * the same class of well-known constant as kimi's, already in-tree in
 * kimi-limits.ts):
 * - openai-codex: `strings` on the installed codex binary
 *   (~/.npm-global/lib/node_modules/@openai/codex/node_modules/@openai/
 *   codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex) shows
 *   `https://auth.openai.com/oauth/token` and the client id below; the
 *   refresh is a standard RFC 6749 refresh_token grant.
 * - anthropic: the installed Claude Code binary
 *   (~/.npm-global/lib/node_modules/@anthropic-ai/claude-code/
 *   node_modules/@anthropic-ai/claude-code-linux-x64/claude) carries
 *   `https://platform.claude.com/v1/oauth/token` and the client id below.
 * - xai (grok): the grok binary refreshes via plain OIDC discovery —
 *   "The CLI discovers endpoints via `{issuer}/.well-known/
 *   openid-configuration` ... Tokens auto-refresh silently via the stored
 *   refresh_token" (its own embedded docs). The account's auth.json entry
 *   carries `oidc_issuer` and `oidc_client_id`, so no constant is
 *   hard-coded here: the token endpoint is read from the live discovery
 *   document (auth.x.ai publishes token_endpoint
 *   https://auth.x.ai/oauth2/token).
 * - kimi: the existing refresh machinery in kimi-limits.ts
 *   (auth.kimi.com/api/oauth/token), reused verbatim.
 *
 * A revoked/invalid refresh token is diagnosed from the provider's
 * `invalid_grant` / `invalid_client` error (or a 400/401) and is terminal:
 * the state is surfaced honestly (scheduler status, doctor, auth status)
 * as "re-login required" and the refresher never hammers the endpoint
 * again for the same refresh token (see RefreshRevokedError and the
 * revokedFingerprint state in auth-refresh.ts).
 */

/** Thrown when a token endpoint rejects the grant. `revoked` marks the
 * terminal invalid_grant/invalid_client class: re-login is the only fix,
 * and retrying cannot succeed. Carries the refresh token's FINGERPRINT
 * (never the token) so the scheduler can pin the diagnosis to this exact
 * grant and stop retrying until a re-login mints a different one. */
export class OAuthRefreshError extends Error {
  readonly revoked: boolean;
  readonly refreshFingerprint?: string;
  /** The OAuth `error` code from the token endpoint's JSON body, when it sent one (for example "invalid_grant"). */
  readonly oauthCode?: string;
  /** True when the request was sent and no usable answer came (timeout, or a success answer with an unreadable body): the provider may have processed it (a rotating token may be spent). */
  readonly timedOut: boolean;
  /** The HTTP status of the token endpoint's answer, when it sent one. */
  readonly httpStatus?: number;
  /** Why the outcome is unknown when `timedOut` is true: `timeout`, `reset`, `server-error` or `bad-answer` (a short public name). */
  readonly unknownKind?: string;
  constructor(message: string, revoked: boolean, refreshFingerprint?: string, oauthCode?: string, timedOut = false, httpStatus?: number, unknownKind?: string) {
    super(message);
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
    if (timedOut) this.unknownKind = unknownKind ?? "timeout";
    this.oauthCode = oauthCode;
    this.timedOut = timedOut;
    this.name = "OAuthRefreshError";
    this.revoked = revoked;
    this.refreshFingerprint = refreshFingerprint;
  }
}

/** The codex CLI's public OAuth client id (embedded in the distributed
 * binary — a public client identifier, not a secret). */
export const OPENAI_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"; // gitleaks:allow
export const OPENAI_CODEX_AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
export const OPENAI_CODEX_REDIRECT_URI = "http://localhost:1455/auth/callback";
export const OPENAI_CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
export const OPENAI_CODEX_DEVICE_USERCODE_URL = "https://auth.openai.com/api/accounts/deviceauth/usercode";
export const OPENAI_CODEX_DEVICE_TOKEN_URL = "https://auth.openai.com/api/accounts/deviceauth/token";
export const OPENAI_CODEX_DEVICE_VERIFICATION_URL = "https://auth.openai.com/codex/device";
export const OPENAI_CODEX_DEVICE_CALLBACK_URI = "https://auth.openai.com/deviceauth/callback";
export const OPENAI_CODEX_OAUTH_SCOPES = "openid profile email offline_access";
export const OPENAI_CODEX_ORIGINATOR = "codex_cli_rs";

/** Claude Code's public OAuth client id (same class of well-known public
 * constant; the token endpoint moved from console.anthropic.com to
 * platform.claude.com — the installed binary uses the platform host). */
export const ANTHROPIC_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"; // gitleaks:allow
export const ANTHROPIC_AUTHORIZE_URL = "https://claude.com/cai/oauth/authorize";
export const ANTHROPIC_REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";
export const ANTHROPIC_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
/** Scope required for Claude two-way voice calls (`/api/ws/voice/webrtc`). */
export const CLAUDE_VOICE_SCOPE = "user:voice";
/** Full OAuth scope list requested during Claude sign-in (standard Claude Code scopes plus `user:voice`). */
export const CLAUDE_OAUTH_SCOPES: readonly string[] = [
  "org:create_api_key",
  "user:profile",
  "user:inference",
  "user:sessions:claude_code",
  "user:mcp_servers",
  "user:file_upload",
  "user:plugins",
  CLAUDE_VOICE_SCOPE,
];
/** Scopes required for full Claude functionality (core inference/profile plus voice). */
export const CLAUDE_REQUIRED_SCOPES: readonly string[] = [
  "user:profile",
  "user:inference",
  CLAUDE_VOICE_SCOPE,
];

/** Returns required Claude OAuth scopes that are missing from `granted`.
 * When `granted` is undefined or empty on an authenticated Claude account,
 * `user:voice` is reported as missing so the UI prompts reauthentication honestly. */
export function missingClaudeScopes(granted: readonly string[] | undefined): string[] {
  if (!granted || granted.length === 0) return [CLAUDE_VOICE_SCOPE];
  const have = new Set(granted.map((s) => s.trim()).filter(Boolean));
  return CLAUDE_REQUIRED_SCOPES.filter((scope) => !have.has(scope));
}

export const REFRESH_TIMEOUT_MS = 15_000;

/**
 * Error codes of a fetch rejection that prove the request never reached the provider: the name did not resolve, the connection was
 * refused, or the TLS handshake failed before any request byte. Every other rejection after the request may have been sent (a reset,
 * a broken pipe, a timeout) is an UNKNOWN outcome: the provider may have rotated the token.
 */
const NOT_SENT_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ConnectionRefused", "FailedToOpenSocket", "ENETUNREACH", "EHOSTUNREACH",
  "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_NOT_YET_VALID", "CERT_UNTRUSTED",
]);

function errorCodes(err: unknown): string[] {
  const out: string[] = [];
  for (let e: unknown = err, depth = 0; e && typeof e === "object" && depth < 4; e = (e as { cause?: unknown }).cause, depth += 1) {
    const c = (e as { code?: unknown }).code;
    if (typeof c === "string") out.push(c);
  }
  return out;
}

/** True when the rejection proves nothing was sent. Anything else after a request went out is an unknown outcome. */
export function fetchRejectionSentNothing(err: unknown): boolean {
  return errorCodes(err).some((c) => NOT_SENT_CODES.has(c));
}

/** The outcome kind of a fetch rejection that may have been sent, or undefined when it provably was not. */
export function unknownKindOfRejection(err: unknown): string | undefined {
  if (fetchRejectionSentNothing(err)) return undefined;
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError") ? "timeout" : "reset";
}

export type FetchImpl = typeof fetch;

/** The tools with a daemon-side refresher. kimi rides its own machinery;
 * the other three use this module's generic exchange. */
export type RefreshableTool = NativeReconcilableTool | "kimi";

const REFRESH_HINTS: Record<RefreshableTool, string> = {
  claude: "run `claude /login` under this identity (or `ais auth login` equivalent) and re-import to pi",
  codex: "run `codex login` under this identity and re-import to pi",
  grok: "run `grok login` under this identity and re-import to pi",
  kimi: "run `kimi` under this identity to log in again",
};

interface TokenResponseWire {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  /** RFC 6749 string code, or the object shape `{ code, message }` some endpoints (Codex) send. */
  error?: string | { code?: string; message?: string };
}

/** Refresh-token codes that mean only a new login helps. invalid_grant is the RFC code; the refresh_token_* codes and token_revoked are what the OpenAI/Codex endpoint sends. */
export const DEAD_REFRESH_CODES: ReadonlySet<string> = new Set(["invalid_grant", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated", "token_revoked"]);

function oauthErrorCode(parsed: TokenResponseWire): string | undefined {
  const e = parsed.error;
  if (typeof e === "string") return e;
  return e && typeof e.code === "string" ? e.code : undefined;
}

/** One RFC 6749 refresh_token grant POST. Injectable fetch for tests — no
 * test ever touches a real token endpoint. */
export async function postRefreshTokenGrant(
  endpoint: string,
  body: Record<string, string>,
  deps: { fetchImpl?: FetchImpl; timeoutMs?: number } = {},
): Promise<TokenResponseWire> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(deps.timeoutMs ?? REFRESH_TIMEOUT_MS),
      // A token endpoint never redirects. Following one would send the refresh token to another place, or send it again and again.
      redirect: "error",
    });
  } catch (err) {
    const kind = unknownKindOfRejection(err);
    throw new OAuthRefreshError(
      `token endpoint unreachable: ${err instanceof Error ? err.message : String(err)}`,
      false,
      undefined,
      undefined,
      kind !== undefined,
      undefined,
      kind,
    );
  }
  let parsed: TokenResponseWire = {};
  let bodyUnreadable = false;
  try {
    const wire = (await response.json()) as unknown;
    // An empty body, `null` or a bare value is no token answer; it is treated as unreadable (never as an object to read fields from).
    if (wire !== null && typeof wire === "object" && !Array.isArray(wire)) parsed = wire as TokenResponseWire;
    else bodyUnreadable = true;
  } catch {
    // A non-JSON error body is fine; the status check below reports it.
    bodyUnreadable = true;
  }
  if (response.ok && bodyUnreadable) {
    // The provider accepted the request (HTTP 2xx) but its answer never arrived whole (the timeout also covers the body, or the
    // connection broke): it may have rotated the refresh token and the new one is lost. Same as a timeout: outcome unknown.
    throw new OAuthRefreshError("token endpoint answered success but the body could not be read; the outcome of the refresh is unknown", false, undefined, undefined, true, undefined, "bad-answer");
  }
  if (!response.ok) {
    const code = oauthErrorCode(parsed);
    // Unchanged for the RFC string shape. The object shape ({ error: { code } }) marks revoked only for the dead codes, so AIS's own refresher keeps its old behaviour for invalid_client.
    const legacyCode = typeof parsed.error === "string" ? parsed.error : undefined;
    const revoked =
      code !== "invalid_scope" &&
      (response.status === 400 || response.status === 401 || legacyCode === "invalid_grant" || legacyCode === "invalid_client" || (code !== undefined && DEAD_REFRESH_CODES.has(code)));
    // A 5xx (an origin error, or an edge in front of it such as 502, 504 or 520-524) may come after the origin rotated the token.
    const serverSide = response.status >= 500;
    throw new OAuthRefreshError(
      `token refresh rejected (HTTP ${response.status}${code ? ` ${code}` : ""})`,
      revoked,
      undefined,
      code,
      serverSide,
      response.status,
      serverSide ? "server-error" : undefined,
    );
  }
  return parsed;
}

/** xai/grok discover their token endpoint per account via plain OIDC
 * discovery (the CLI's own mechanism): `{oidc_issuer}/.well-known/
 * openid-configuration` -> `token_endpoint`. The issuer and client id live
 * on the account's own auth.json entry, so nothing provider-specific is
 * hard-coded here. */
export async function resolveXaiTokenEndpoint(
  rawEntry: Record<string, unknown>,
  deps: { fetchImpl?: FetchImpl } = {},
): Promise<{ endpoint: string; clientId: string }> {
  const issuer = typeof rawEntry.oidc_issuer === "string" ? rawEntry.oidc_issuer : undefined;
  const clientId = typeof rawEntry.oidc_client_id === "string" ? rawEntry.oidc_client_id : undefined;
  if (!issuer || !clientId) {
    throw new OAuthRefreshError(
      "grok store entry carries no oidc_issuer/oidc_client_id (API-key or pre-OIDC entry) — cannot refresh",
      false,
    );
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  let doc: { token_endpoint?: unknown };
  try {
    const response = await fetchImpl(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    doc = (await response.json()) as { token_endpoint?: unknown };
  } catch (err) {
    throw new OAuthRefreshError(
      `OIDC discovery at ${issuer} failed: ${err instanceof Error ? err.message : String(err)}`,
      false,
    );
  }
  if (typeof doc.token_endpoint !== "string" || doc.token_endpoint.length === 0) {
    throw new OAuthRefreshError(`OIDC discovery at ${issuer} returned no token_endpoint`, false);
  }
  return { endpoint: doc.token_endpoint, clientId };
}

/** Maps a token response onto the canonical grant: minted now, expiry from
 * expires_in (falling back to the access token's JWT exp), and the NEW
 * refresh token kept only when the provider actually rotated (several do
 * not; keeping the old one is required, not a fallback). */
export function grantFromTokenResponse(
  previous: OAuthGrant,
  response: TokenResponseWire,
  nowSeconds: number,
): OAuthGrant {
  // A success answer without an access token may still carry a rotated refresh token that is lost: unknown outcome.
  if (!response.access_token) throw new OAuthRefreshError("token refresh returned no access_token", false, undefined, undefined, true, undefined, "bad-answer");
  const parsedScopes =
    typeof response.scope === "string"
      ? response.scope.split(/\s+/).map((s) => s.trim()).filter(Boolean)
      : [];
  const scopes = parsedScopes.length > 0 ? parsedScopes : previous.scopes;
  return {
    access_token: response.access_token,
    refresh_token: response.refresh_token ?? previous.refresh_token,
    ...(response.expires_in !== undefined
      ? { expires_at: nowSeconds + response.expires_in }
      : jwtExpSeconds(response.access_token) !== undefined
        ? { expires_at: jwtExpSeconds(response.access_token) }
        : {}),
    minted_at: nowSeconds,
    ...(scopes && scopes.length > 0 ? { scopes: [...scopes] } : {}),
  };
}

export interface WriteThroughReport {
  /** Store paths the rotated grant was written to (fingerprints never
   * needed here — paths only, for honest reporting). */
  written: string[];
  failed: Array<{ path: string; error: string }>;
}

/** Pool configDirs that currently hold `identity`'s grant (claude swap
 * pools whose active member it is). While a member is active in a pool,
 * the pool's .credentials.json is just another store of the same grant, so
 * every refresh must write through to it and every freshest-copy pick must
 * consider it; otherwise the daemon would fork the rotating refresh token. */
export async function poolStoreDirsFor(identity: Identity, registryPath?: string, tool: RefreshableTool = "claude"): Promise<string[]> {
  try {
    const file = await loadIdentitiesFile(registryPath ?? (await poolAdapterFor(tool))?.config.identitiesJsonPath ?? CLAUDE_CONFIG.identitiesJsonPath);
    // A gateway-routed pool folder holds the gateway entry, never a member login: it is not a store of the member's grant.
    const candidates = poolsHoldingMember(file, identity.name).map((pool) => pool.configDir);
    const plain = (await Promise.all(candidates.map(async (dir) => ((await isRoutedPoolDir(tool, dir)) ? undefined : dir)))).filter((d): d is string => d !== undefined);
    return sameAccountDirs(identity, plain, tool);
  } catch {
    return [];
  }
}

/** A gateway-routed pool folder (claude: base URL or entry; codex: entry or the gateway provider in config.toml). */
async function isRoutedPoolDir(tool: RefreshableTool, dir: string): Promise<boolean> {
  if (tool === "claude") return isGatewayRoutedDir(expandPath(dir));
  if (tool !== "codex") return false;
  return (await import("./pool/gateway-pool.ts")).isCodexGatewayPoolDir(dir);
}

/** The tool's pool adapter, if any. Imported lazily: the adapter registry
 * reaches this module through claude-usage-api, so a static import would be a cycle. */
async function poolAdapterFor(tool: RefreshableTool) {
  // kimi keeps its own store layer: member refreshes reach pool copies through kimi-store's write-through.
  if (tool === "kimi") return undefined;
  return (await import("./pool/registry.ts")).adapterFor(tool as "claude");
}

/** Test hook registry for a tool's pools: `poolRegistryPath`, or the claude alias for claude. */
const registryOf = (tool: RefreshableTool, options: { poolRegistryPath?: string; claudeRegistryPath?: string }): string | undefined =>
  options.poolRegistryPath ?? (tool === "claude" ? options.claudeRegistryPath : undefined);

/** The account a store belongs to, when it records one (claude: oauthAccount uuid; codex: account_id). */
async function accountKeyOf(tool: RefreshableTool, dir: string): Promise<string | undefined> {
  return tool === "codex" ? codexAccountIdOfDir(dir) : oauthAccountUuid(dir);
}

async function oauthAccountUuid(dir: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(expandPath(dir), ".claude.json"), "utf8")) as { oauthAccount?: { accountUuid?: unknown } };
    const uuid = parsed.oauthAccount?.accountUuid;
    return typeof uuid === "string" ? uuid : undefined;
  } catch {
    return undefined;
  }
}

/** Drops pool dirs whose `.claude.json` oauthAccount belongs to a DIFFERENT
 * account than the member's own. `ais claude-swap` writes the pool's
 * credentials and oauthAccount together under the pool lock but saves
 * `swapPool.active` only after releasing it, so a registry read can still
 * say "active = this member" while the pool already holds another account's
 * grant; that grant must never be converged into the member's store. An
 * unknown uuid on either side cannot be compared and is kept. */
export async function sameAccountDirs(identity: Identity, dirs: string[], tool: RefreshableTool = "claude"): Promise<string[]> {
  if (dirs.length === 0) return dirs;
  const own = await accountKeyOf(tool, identity.configDir);
  // codex: a hybrid, partial or unreadable file has no account and is never a converge source or target (heal repairs it).
  if (own === undefined) return tool === "codex" ? [] : dirs;
  const keep = await Promise.all(dirs.map(async (dir) => {
    const theirs = await accountKeyOf(tool, dir);
    return tool === "codex" ? theirs === own : theirs === undefined || theirs === own;
  }));
  return dirs.filter((_, i) => keep[i]);
}

async function piIdentityFor(identityName: string): Promise<Identity | undefined> {
  try {
    const file = await loadIdentitiesFile(PI_CONFIG.identitiesJsonPath);
    const found = findIdentityByNameOrAlias(file.identities, identityName);
    // A retired pi identity's store is never written (one-credential law
    // covers live identities only).
    return found && !isRetired(found) && !found.swapPool ? { ...found, configDir: expandPath(found.configDir) } : undefined;
  } catch {
    return undefined;
  }
}

async function writePiGrant(provider: string, piDir: string, grant: OAuthGrant, backups: Set<string>): Promise<string> {
  const path = join(expandPath(piDir), "auth.json");
  await writePiEntry(path, provider, grant, backups);
  return path;
}

/** Writes the rotated grant through to EVERY store of the account per the
 * one-credential law: the native store (in its own shape) and the

/** Writes the rotated grant through to EVERY store of the account per the
 * one-credential law: the native store (in its own shape) and the
 * same-named pi identity's projected copy. kimi routes through its own
 * kimi-store write-through (which covers both stores). A store that cannot
 * be written is reported, never fatal — the copies heal on the next
 * reconcile. */
export async function writeGrantThroughStores(
  tool: RefreshableTool,
  identity: Identity,
  grant: OAuthGrant,
  options: { entryKey?: string; piDir?: string; claudeRegistryPath?: string; poolRegistryPath?: string; locksHeld?: boolean; poolDirs?: string[]; skipPaths?: ReadonlySet<string> } = {},
): Promise<WriteThroughReport> {
  const written: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];
  // Never write into a retired identity's stores (its credentials were purged).
  if (isRetired(identity)) return { written, failed };
  if (tool === "kimi") {
    const credentials: KimiOAuthCredentials = {
      access_token: grant.access_token,
      ...(grant.refresh_token ? { refresh_token: grant.refresh_token } : {}),
      ...(grant.expires_at !== undefined ? { expires_at: grant.expires_at } : {}),
    };
    try {
      await persistKimiCredentials(identity, "kimi", credentials, options.skipPaths);
      written.push("(kimi native + pi stores)");
    } catch (err) {
      failed.push({ path: "kimi stores", error: err instanceof Error ? err.message : String(err) });
    }
    return { written, failed };
  }

  const backups = new Set<string>();
  // Self-heal for the gateway needs to know BEFORE the native write whether the gateway holds this identity: only the gateway owner
  // process does it, and only when the folder holds the gateway entry or no refreshable login (the grant lives in pi). A refreshable
  // folder login belongs to the host (`ais gateway local` never takes it).
  const healMember = await (async (): Promise<boolean> => {
    if (!memberStoreEnabled() || !isGatewayOwnerProcess() || !isMemberStoreTool(tool) || isSwapPool(identity) || isUnderMemberStore(identity.configDir) || hasMemberCopy(tool, identity.name)) return false;
    if (folderHoldsGatewayEntry(tool, identity)) return true;
    try {
      if (isRefreshableLoginText(tool, readFileSync(join(expandPath(identity.configDir), memberLoginFile(tool)), "utf8"))) return false;
    } catch {
      // no folder login at all: held only through pi
    }
    return (options.piDir ?? (await piIdentityFor(identity.name))?.configDir) !== undefined;
  })();
  // A store whose read failed is never written over: a torn file would lose its other entries.
  const skip = (path: string): boolean => options.skipPaths?.has(path) === true;
  try {
    if (!skip(nativeStorePathFor(tool, identity.configDir))) {
      await writeProviderGrantCopy(tool, identity.configDir, grant, { entryKey: options.entryKey, backups });
      written.push(`native:${identity.configDir}`);
    }
  } catch (err) {
    failed.push({ path: `native:${identity.configDir}`, error: err instanceof Error ? err.message : String(err) });
  }
  if (await poolAdapterFor(tool)) {
    for (const poolDir of options.poolDirs ?? (await poolStoreDirsFor(identity, registryOf(tool, options), tool))) {
      if (skip(nativeStorePathFor(tool, poolDir))) continue;
      try {
        const write = () => writeProviderGrantCopy(tool as NativeReconcilableTool, poolDir, grant, { backups });
        await (options.locksHeld ? write() : withOauthRefreshLock(poolDir, write));
        written.push(`pool:${poolDir}`);
      } catch (err) {
        failed.push({ path: `pool:${poolDir}`, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  // The new grant also goes to the member store, so the identity never depends on the routed folder or the pi registry.
  if (healMember && isMemberStoreTool(tool)) {
    const dir = memberDir(tool, identity.name);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeProviderGrantCopy(tool, dir, grant, { backups });
      written.push(`member:${dir}`);
    } catch (err) {
      failed.push({ path: `member:${dir}`, error: err instanceof Error ? err.message : String(err) });
    }
  }
  // Gateway-owned single-use OAuth refresh tokens (claude, codex) must never be
  // projected into ~/.pi/identities/<name>/auth.json, where a host pi session could
  // spend the single-use refresh token and trigger provider family revocation.
  const skipPiForGateway =
    isMemberStoreTool(tool) &&
    ((memberStoreEnabled() && isGatewayOwnerProcess()) || isUnderMemberStore(identity.configDir) || hasMemberCopy(tool, identity.name) || folderHoldsGatewayEntry(tool, identity));
  const piDir = skipPiForGateway ? undefined : (options.piDir ?? (await piIdentityFor(identity.name))?.configDir);
  if (piDir && !skip(join(expandPath(piDir), "auth.json"))) {
    const provider = tool === "claude" ? "anthropic" : tool === "codex" ? "openai-codex" : "xai";
    try {
      written.push(`pi:${await writePiGrant(provider, piDir, grant, backups)}`);
    } catch (err) {
      failed.push({ path: `pi:${piDir}`, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { written, failed };
}

/** An expired kimi grant is renewed when the last successful refresh is older than this. */
const KIMI_EXPIRED_RETRY_S = 2 * 3600;

/** Kimi access tokens live about 15 minutes. */
export const KIMI_ACCESS_TOKEN_LIFETIME_S = 900;
/**
 * The gateway keep-alive renews a kimi token when fewer than this many seconds of its life remain. The line is the lifetime
 * minus 30 seconds: a 15 minute token is renewed on every tick, even a tick that runs late, and only a token minted in the
 * last 30 seconds is left alone. So a pool copy is never older than one tick. A busy guard is retried after one minute (serve.ts).
 */
export const KIMI_RENEW_BELOW_S = KIMI_ACCESS_TOKEN_LIFETIME_S - 30;

/** The refresh decision for the scheduler's cadence: refresh when the
 * access token is within `expiryWindowHours` of expiry, and at least once
 * a day even for long-lived tokens (so a healthy grant is still exercised
 * and any rotation is propagated). Manual refreshes pass force=true.
 * Short-lived access tokens (claude ~8h, grok ~6h) are always inside a 24h
 * window, so they would be rotated every tick and log out sessions holding
 * the previous refresh token: tools in SHORT_TOKEN_EXPIRY_WINDOW_HOURS cap
 * the window to their entry and skip the daily keep-alive (a valid token
 * rotates naturally). Kimi's ~15min token is shorter than 1.5 ticks, so no
 * window avoids a refresh per tick. A caller without `renewBelowSeconds` (the
 * host daemon, the CLI) refreshes kimi only on the daily keep-alive: this
 * avoids about 144 rotations a day. The gateway keep-alive is the exception.
 * It sets `renewBelowSeconds` and renews a gateway-owned kimi login on every
 * tick, through the guard and the journal. This costs the same rotations as
 * the old unguarded usage poll, but each one is single-writer and recorded.
 * The gain is that the token in the store and in the pools is never older than
 * one tick and never expires between ticks, so a session in a pool keeps
 * working. The daily keep-alive stays as the fallback. */
export function shouldAttemptOAuthRefresh(
  grant: OAuthGrant,
  options: { force?: boolean; expiryWindowHours?: number; lastSuccessAt?: string | null; lastSuccessFingerprint?: string | null; nowSeconds?: number; tool?: RefreshableTool; renewFraction?: number; renewBelowSeconds?: number },
): { attempt: boolean; reason: string } {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const storedFp = grant.refresh_token ? grantFingerprint(grant) : undefined;
  const lastSuccessMatchesGrant =
    options.lastSuccessFingerprint === undefined ||
    options.lastSuccessFingerprint === null ||
    storedFp === undefined ||
    options.lastSuccessFingerprint === storedFp;
  const effectiveLastSuccessAt = lastSuccessMatchesGrant ? options.lastSuccessAt : null;
  const toolWindow = options.tool === undefined ? undefined : SHORT_TOKEN_EXPIRY_WINDOW_HOURS[options.tool];
  let windowHours = Math.min(options.expiryWindowHours ?? DEFAULT_EXPIRY_WINDOW_HOURS, toolWindow ?? Infinity);
  // The gateway renews a short-lived token once this share of its lifetime has passed (never closer than the tick allows).
  if (options.renewFraction !== undefined && toolWindow !== undefined && options.tool !== undefined) {
    const lifetime = accessTokenLifetimeSeconds(grant, options.tool, effectiveLastSuccessAt);
    windowHours = Math.max(MIN_RENEW_WINDOW_S, (1 - options.renewFraction) * lifetime) / 3600;
    // Never renew ahead again within the renew share of the last success's lifetime, whatever the stored expiry says.
    const lastOk = effectiveLastSuccessAt !== null && effectiveLastSuccessAt !== undefined ? Date.parse(effectiveLastSuccessAt) / 1000 : Number.NaN;
    if (!options.force && Number.isFinite(lastOk) && now >= lastOk && now - lastOk < options.renewFraction * lifetime && (grant.expires_at === undefined || grant.expires_at - now > 0)) {
      return { attempt: false, reason: `refreshed ${Math.round((now - lastOk) / 60)} min ago, inside the renew share of its ${Math.round(lifetime / 60)} min lifetime — nothing to do` };
    }
  }
  const windowSeconds = windowHours * 3600;
  const secondsLeft = grant.expires_at === undefined ? Number.POSITIVE_INFINITY : grant.expires_at - now;
  if (options.force) return { attempt: true, reason: "manual refresh" };
  // The gateway keep-alive renews a kimi token on every tick (see KIMI_RENEW_BELOW_S). Other callers keep the daily rule below.
  if (options.tool === "kimi" && options.renewBelowSeconds !== undefined && secondsLeft < options.renewBelowSeconds) {
    return { attempt: true, reason: `kimi access token has ${Math.max(0, Math.round(secondsLeft))} s left, below the ${Math.round(options.renewBelowSeconds)} s renew line` };
  }
  if (options.tool !== "kimi" && secondsLeft <= windowSeconds) {
    return {
      attempt: true,
      reason:
        secondsLeft <= 0
          ? `access token expired ${Math.abs(secondsLeft / 3600).toFixed(1)}h ago (window ${windowHours}h)`
          : `access token expires in ${(secondsLeft / 3600).toFixed(1)}h (window ${windowHours}h)`,
    };
  }
  if (toolWindow !== undefined && grant.expires_at !== undefined) {
    return { attempt: false, reason: `access token expires in ${(secondsLeft / 3600).toFixed(1)}h (window ${windowHours}h) — nothing to do` };
  }
  const last = effectiveLastSuccessAt !== null && effectiveLastSuccessAt !== undefined ? Date.parse(effectiveLastSuccessAt) : NaN;
  // Safety net: kimi has no expiry window, so a recorded success must not hide an expired token for a whole day. An expired
  // grant is renewed once the last success is older than KIMI_EXPIRED_RETRY_S (a ~15 minute token is expired most of the
  // time while idle, so retrying every pass would rotate it 144 times a day).
  if (options.tool === "kimi" && secondsLeft <= 0 && Number.isFinite(last) && now - last / 1000 > KIMI_EXPIRED_RETRY_S) {
    return { attempt: true, reason: `access token expired ${Math.abs(secondsLeft / 3600).toFixed(1)}h ago and no successful refresh for over ${KIMI_EXPIRED_RETRY_S / 3600}h` };
  }
  if (!Number.isFinite(last) || now - last / 1000 >= 86_400) {
    return { attempt: true, reason: "daily keep-alive (no successful refresh in 24h)" };
  }
  return {
    attempt: false,
    reason: `access token expires in ${(secondsLeft / 3600).toFixed(0)}h, refreshed ${Math.round((now - last / 1000) / 3600)}h ago — nothing to do`,
  };
}

/** Claude refreshes this close to expiry (comfortably above the 10-minute tick). */
export const CLAUDE_EXPIRY_WINDOW_HOURS = 1;
/** Per-tool refresh window for tools with short-lived access tokens; codex
 * (~10 day tokens) is absent and keeps the configured window + keep-alive,
 * kimi is handled as keep-alive only. Windows must stay above the daemon
 * tick (10 min) plus margin. */
export const SHORT_TOKEN_EXPIRY_WINDOW_HOURS: Partial<Record<RefreshableTool, number>> = {
  claude: CLAUDE_EXPIRY_WINDOW_HOURS,
  grok: 1,
};
export const DEFAULT_EXPIRY_WINDOW_HOURS = 24;
/** Access-token lifetime used when a grant records no mint time: claude about eight hours, grok about six. */
export const DEFAULT_ACCESS_TOKEN_LIFETIME_S: Partial<Record<RefreshableTool, number>> = { claude: 8 * 3600, grok: 6 * 3600 };
/** The renew-ahead window never gets shorter than this: it stays above the 10-minute keep-alive tick with margin. */
export const MIN_RENEW_WINDOW_S = 20 * 60;
/** Share of the access-token lifetime after which the gateway renews a grok login. */
export const GATEWAY_RENEW_FRACTION = 0.5;
/** Share of the access-token lifetime after which the gateway renews a claude login (~6h elapsed, ~2h remaining). */
export const CLAUDE_GATEWAY_RENEW_FRACTION = 0.75;
/** Gateway renew fraction per renew-ahead tool. */
export function gatewayRenewFraction(tool: string): number {
  return tool === "claude" ? CLAUDE_GATEWAY_RENEW_FRACTION : GATEWAY_RENEW_FRACTION;
}
/** Cap on the fallback `expires_at - lastSuccessAt` lifetime estimate so a stale timestamp cannot trigger immediate refresh. */
export const MAX_OBSERVED_LIFETIME_FACTOR = 1.25;

/**
 * Access-token lifetime in seconds. Order: expiry minus mint time; else expiry minus the time of the last successful refresh
 * (capped at 1.25x the default lifetime so a stale timestamp after manual re-login cannot inflate it); else the provider default.
 */
export function accessTokenLifetimeSeconds(grant: OAuthGrant, tool: RefreshableTool, lastSuccessAt?: string | null, lastSuccessFingerprint?: string | null): number {
  if (grant.expires_at !== undefined && grant.minted_at !== undefined && grant.expires_at > grant.minted_at) return grant.expires_at - grant.minted_at;
  const fallback = DEFAULT_ACCESS_TOKEN_LIFETIME_S[tool] ?? 8 * 3600;
  const storedFp = grant.refresh_token ? grantFingerprint(grant) : undefined;
  const matchesGrant = lastSuccessFingerprint === undefined || lastSuccessFingerprint === null || storedFp === undefined || lastSuccessFingerprint === storedFp;
  const last = matchesGrant && lastSuccessAt !== null && lastSuccessAt !== undefined ? Date.parse(lastSuccessAt) / 1000 : Number.NaN;
  if (grant.expires_at !== undefined && Number.isFinite(last) && grant.expires_at > last) {
    return Math.min(grant.expires_at - last, fallback * MAX_OBSERVED_LIFETIME_FACTOR);
  }
  return fallback;
}
/** Claude access tokens live about eight hours: a mint time is estimated as expiry minus this when the token carries none. */
const CLAUDE_ACCESS_TOKEN_LIFETIME_S = 8 * 3600;

/** claude member that is active in a swap pool: the freshest of its own
 * store and the pool store(s). Undefined when no pool holds it (the normal
 * path then applies unchanged). */
async function freshestWithPools(
  tool: RefreshableTool,
  identity: Identity,
  registryPath?: string,
  lockedPoolDirs?: string[],
): Promise<{ grant: OAuthGrant; entryKey?: string; rawEntry?: Record<string, unknown>; source: string } | undefined> {
  const poolDirs = lockedPoolDirs ?? (await poolStoreDirsFor(identity, registryPath, tool));
  if (poolDirs.length === 0) return undefined;
  const recency = (grant: OAuthGrant): number => grant.minted_at ?? grant.expires_at ?? -1;
  let best = await readProviderGrantCopy(tool as NativeReconcilableTool, identity.configDir);
  for (const dir of poolDirs) {
    const copy = await readProviderGrantCopy(tool as NativeReconcilableTool, dir);
    if (copy && (!best || recency(copy.grant) > recency(best.grant))) best = copy;
  }
  return best
    ? {
        grant: best.grant,
        ...(best.entryKey !== undefined ? { entryKey: best.entryKey } : {}),
        ...(best.rawEntry !== undefined ? { rawEntry: best.rawEntry } : {}),
        source: `${tool} store:${best.path}`,
      }
    : undefined;
}

/** Makes the member's own store and every pool store hold the same (freshest)
 * grant. Claude Code refreshing inside the pool, or a standalone session of
 * the member refreshing its own file, both rotate the refresh token; this
 * propagates whichever is newer. Returns the stores written. */
export async function convergeClaudePoolStores(
  identity: Identity,
  registryPath?: string,
  locksHeld = false,
  lockedPoolDirs?: string[],
  tool: RefreshableTool = "claude",
): Promise<{ written: string[]; failed: Array<{ path: string; error: string }> }> {
  const written: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];
  if (await isGatewayManagedHere(tool, identity.name, registryPath)) return { written, failed };
  const poolDirs = lockedPoolDirs ?? (await poolStoreDirsFor(identity, registryPath, tool));
  if (poolDirs.length === 0) return { written, failed };
  const dirs = [identity.configDir, ...poolDirs];
  const reads = await Promise.all(dirs.map((dir) => withReadErrorProbe(() => readProviderGrantCopy(tool as NativeReconcilableTool, dir))));
  const copies = reads.map((read) => read.value);
  // A store whose read failed is never written over (a torn file may hold a newer grant or other entries), and
  // when the member's own store is the unreadable one nothing is converged at all.
  const unreadable = reads.map((read) => read.readFailed);
  if (unreadable[0]) return { written, failed };
  const recency = (grant: OAuthGrant): number => grant.minted_at ?? grant.expires_at ?? -1;
  let best: { grant: OAuthGrant } | undefined;
  for (const copy of copies) if (copy && (!best || recency(copy.grant) > recency(best.grant))) best = copy;
  if (!best) return { written, failed };
  const fp = grantFingerprint(best.grant);
  const same = (copy: (typeof copies)[number]) =>
    copy !== undefined && grantFingerprint(copy.grant) === fp && copy.grant.access_token === best!.grant.access_token;
  if (!locksHeld) {
    if (copies.every(same)) return { written, failed };
    // A difference: the unlocked read may be mid-swap (pool credentials already another account's while its
    // .claude.json still names this one). Re-check under the same locks, in the same order, as the refresh.
    try {
      return await withOauthRefreshLocks(poolDirs, () =>
        withOauthRefreshLock(identity.configDir, async () =>
          convergeClaudePoolStores(identity, registryPath, true, await sameAccountDirs(identity, poolDirs, tool), tool),
        ),
      );
    } catch (err) {
      if (err instanceof SwapLockError && err.timedOut) return { written, failed }; // busy: next tick
      failed.push({ path: identity.configDir, error: err instanceof Error ? err.message : String(err) });
      return { written, failed };
    }
  }
  for (let i = 0; i < dirs.length; i++) {
    if (same(copies[i]) || unreadable[i]) continue;
    try {
      await writeProviderGrantCopy(tool as NativeReconcilableTool, dirs[i]!, best.grant);
      written.push(dirs[i]!);
    } catch (err) {
      failed.push({ path: dirs[i]!, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { written, failed };
}

const READ_ERROR_SKIP_DETAIL =
  "a credential store could not be read (torn or unreadable file): not refreshing with another store's grant, which could rotate a forked copy and kill the real login; the existing token stays in use and the next tick retries";

const READ_RETRY_DELAY_MS = 50;

/** The member's own native store file: the authoritative copy of its login. */
async function ownNativePath(tool: RefreshableTool, identity: Identity): Promise<string> {
  if (tool === "kimi") return (await kimiCredentialStores(identity, "kimi")).find((store) => store.kind === "native")?.path ?? join(identity.configDir, "credentials", "kimi-code.json");
  return nativeStorePathFor(tool, identity.configDir);
}

/** The member's pi projection file (a codex pool copy is also called auth.json, so the name cannot tell them apart). */
async function piStorePath(tool: RefreshableTool, identity: Identity): Promise<string | undefined> {
  if (tool === "kimi") return (await kimiCredentialStores(identity, "kimi")).find((store) => store.kind === "pi")?.path;
  const piDir = (await piIdentityFor(identity.name))?.configDir;
  return piDir ? join(expandPath(piDir), "auth.json") : undefined;
}

/** Names a failed store without its path, by location: the member's own native store, its pi projection, or else a pool copy. */
export function storeClass(path: string, ownPath: string, piPath: string | undefined): string {
  return path === ownPath ? "native" : path === piPath ? "pi" : "pool";
}

interface FreshestProbe {
  value: Awaited<ReturnType<typeof freshestGrant>>;
  /** Some store read failed even after one re-read. */
  failed: boolean;
  /** The failure involves the member's own native store (or could not be attributed): it blocks a refresh. */
  blocking: boolean;
  failedPaths: string[];
  unreadable: string[];
}

/** Reads the freshest grant, re-reading once after a short delay when a store read failed (a store mid-rewrite
 * clears by itself). Only a failure that persists counts. A persistent failure of the member's own native store
 * blocks a refresh; one in a secondary copy (pi, pool) does not: the readable authoritative grant is used. */
async function probeFreshest(
  tool: RefreshableTool,
  identity: Identity,
  registryPath: string | undefined,
  lockedPoolDirs: string[] | undefined,
): Promise<FreshestProbe> {
  const once = async () => {
    let threw = false;
    const probed = await withReadErrorProbe(() =>
      freshestGrant(tool, identity, registryPath, lockedPoolDirs).catch(() => {
        threw = true;
        return undefined;
      }),
    );
    return { value: probed.value, failed: probed.readFailed || threw, failedPaths: probed.failedPaths, unattributed: threw || (probed.readFailed && probed.failedPaths.length === 0) };
  };
  let result = await once();
  if (result.failed) {
    await new Promise((resolve) => setTimeout(resolve, READ_RETRY_DELAY_MS));
    result = await once();
  }
  const own = result.failed ? await ownNativePath(tool, identity) : "";
  const piPath = result.failed ? await piStorePath(tool, identity) : undefined;
  return {
    value: result.value,
    failed: result.failed,
    blocking: result.failed && (result.unattributed || result.failedPaths.includes(own)),
    failedPaths: result.failedPaths,
    unreadable: [...new Set(result.failedPaths.map((path) => storeClass(path, own, piPath)))],
  };
}

/** Where the freshest refreshable copy of an identity's grant lives. */
async function freshestGrant(
  tool: RefreshableTool,
  identity: Identity,
  claudeRegistryPath?: string,
  lockedPoolDirs?: string[],
): Promise<{ grant: OAuthGrant; entryKey?: string; rawEntry?: Record<string, unknown>; source: string } | undefined> {
  if (tool === "kimi") {
    const credentials = await readFreshestKimiCredentials(identity, "kimi");
    if (!credentials) return undefined;
    return {
      grant: {
        access_token: credentials.access_token,
        ...(credentials.refresh_token ? { refresh_token: credentials.refresh_token } : {}),
        ...(credentials.expires_at !== undefined ? { expires_at: credentials.expires_at } : {}),
      },
      source: "kimi stores (freshest)",
    };
  }
  if (await poolAdapterFor(tool)) {
    const pooled = await freshestWithPools(tool, identity, claudeRegistryPath, lockedPoolDirs);
    if (pooled) return pooled;
  }
  const piDir = (await piIdentityFor(identity.name))?.configDir;
  let piGrant: OAuthGrant | undefined;
  if (piDir) {
    const provider = tool === "claude" ? "anthropic" : tool === "codex" ? "openai-codex" : "xai";
    piGrant = (await readPiEntry(join(expandPath(piDir), "auth.json"), provider))?.grant;
  }
  const piFingerprint = piGrant ? grantFingerprint(piGrant) : undefined;
  const native = await readProviderGrantCopy(tool, identity.configDir, piFingerprint);
  if (!native && !piGrant) return undefined;
  // A damaged native store (gateway token beside a refresh token) usually holds the newest refresh token whatever its expiry says,
  // so it wins, unless pi rotated after the damaged file was last written (pi's mint time is later than the file's mtime).
  if (native && piGrant && isGatewayAccessToken(native.grant.access_token) && native.grant.refresh_token !== piGrant.refresh_token) {
    const damagedAt = await stat(native.path).then((x) => Math.floor(x.mtimeMs / 1000), () => undefined);
    const piMinted = piGrant.minted_at ?? (piGrant.expires_at !== undefined ? piGrant.expires_at - CLAUDE_ACCESS_TOKEN_LIFETIME_S : undefined);
    if (!(damagedAt !== undefined && piMinted !== undefined && piMinted > damagedAt)) {
      return { grant: native.grant, entryKey: native.entryKey, rawEntry: native.rawEntry, source: `native:${native.path}` };
    }
    return { grant: piGrant, entryKey: native.entryKey, rawEntry: native.rawEntry, source: "pi auth.json" };
  }
  if (native && piGrant) {
    const recency = (grant: OAuthGrant): number => grant.minted_at ?? grant.expires_at ?? -1;
    return recency(native.grant) >= recency(piGrant)
      ? { grant: native.grant, entryKey: native.entryKey, rawEntry: native.rawEntry, source: `native:${native.path}` }
      : { grant: piGrant, entryKey: native?.entryKey, rawEntry: native?.rawEntry, source: "pi auth.json" };
  }
  return native
    ? { grant: native.grant, entryKey: native.entryKey, rawEntry: native.rawEntry, source: `native:${native.path}` }
    : { grant: piGrant!, source: "pi auth.json" };
}

/** READ-ONLY: the grant AIS's own refresh would act on for this identity (the
 * same freshest-copy selection across native, pool, pi and kimi stores). The
 * gateway sends exactly this token, so its expectedAccessToken compare cannot
 * disagree with the refresh. Never writes any store. */
export async function readEffectiveGrant(
  tool: RefreshableTool,
  identity: Identity,
  options: { claudeRegistryPath?: string } = {},
): Promise<{ grant: OAuthGrant; source: string } | undefined> {
  const found = await freshestGrant(tool, identity, options.claudeRegistryPath);
  if (!found) return undefined;
  if (tool === "claude" && !found.grant.scopes) {
    const scopes = claudeExistingScopes(found.rawEntry);
    if (scopes) return { grant: { ...found.grant, scopes }, source: found.source };
  }
  return { grant: found.grant, source: found.source };
}

/** READ-ONLY: every file whose change can alter readEffectiveGrant's answer
 * (native, pool, pi auth.json, kimi stores), for mtime watching. */
export async function effectiveGrantPaths(
  tool: RefreshableTool,
  identity: Identity,
  options: { claudeRegistryPath?: string } = {},
): Promise<string[]> {
  if (tool === "kimi") return (await kimiCredentialStores(identity, "kimi")).map((store) => store.path);
  const paths = [nativeStorePathFor(tool, identity.configDir)];
  if (await poolAdapterFor(tool)) {
    for (const dir of await poolStoreDirsFor(identity, options.claudeRegistryPath, tool)) paths.push(nativeStorePathFor(tool, dir));
  }
  const piDir = (await piIdentityFor(identity.name))?.configDir;
  if (piDir) paths.push(join(expandPath(piDir), "auth.json"));
  return paths;
}

function grantRecencySeconds(grant: OAuthGrant, nowSeconds: number): number {
  return grant.minted_at ?? grant.expires_at ?? nowSeconds;
}

export interface IdentityGrantRefresh {
  tool: RefreshableTool;
  identity: string;
  outcome: "refreshed" | "skipped-fresh" | "skipped-revoked" | "skipped-read-error" | "no-grant" | "failed";
  detail: string;
  /** Set on a "no-grant" or "skipped-read-error" that came from a store read error: transient, never a logged-out identity. */
  readError?: boolean;
  /** Store classes ("native", "pi", "pool") that could not be read and were left untouched; no paths or secrets. */
  unreadableStores?: string[];
  /** True when this result came from a full probe of every store (so an empty `unreadableStores` means all stores read cleanly). Absent on adopted, lock-busy and rotated-elsewhere results. */
  storesProbed?: boolean;
  beforeFingerprint?: string;
  afterFingerprint?: string;
  /** New access-token expiry (unix seconds) on success. */
  expiresAt?: number;
  written: string[];
  writeFailures: Array<{ path: string; error: string }>;
}

export interface OAuthRefreshOptions {
  /** Refresh even when the stored token is still fresh (manual runs). */
  force?: boolean;
  expiryWindowHours?: number;
  /** When set and equal to the stored grant's refresh fingerprint, the
   * grant was already diagnosed revoked: skip without another endpoint
   * call (never loop; a re-login mints a different token and resumes). */
  revokedFingerprint?: string;
  lastSuccessAt?: string | null;
  /** Refresh-token fingerprint produced by `lastSuccessAt`; ignored when the stored grant has a different fingerprint (manual re-login). */
  lastSuccessFingerprint?: string | null;
  /** The gateway's idle keep-alive pass: an identity with no OAuth grant (API key or logged out) is skipped quietly, not alerted. */
  keepAlive?: boolean;
  /** Renew a short-lived token (claude, grok) once this share of its lifetime has passed. Set by the gateway keep-alive only. */
  renewFraction?: number;
  /** Renew a kimi token when less than this many seconds of its life remain. Set by the gateway keep-alive only (see KIMI_RENEW_BELOW_S). */
  renewBelowSeconds?: number;
  /** Compare-and-refresh: when set, the refresh proceeds only if the freshest
   * stored access token (re-read under the locks) still has this value;
   * otherwise another process already rotated it and no token request is
   * made. Compared by sha256 digest; the value is never logged. */
  expectedAccessToken?: string;
  fetchImpl?: FetchImpl;
  now?: () => number;
  /** Test hook: claude registry that lists swap pools. */
  claudeRegistryPath?: string;
  /** Test hook: registry that lists this tool's swap pools (claudeRegistryPath is the claude alias). */
  poolRegistryPath?: string;
  /** Internal: the caller already holds every claude `.oauth_refresh.lock`. */
  locksHeld?: boolean;
  /** Internal: the pool dirs that were locked (never re-read from the registry under the locks). */
  lockedPoolDirs?: string[];
  /** Set by the lock holder: true once a held refresh lock was broken under us. */
  isLockLost?: () => boolean;
  /**
   * Called under the refresh locks immediately before the token request is sent, with the fingerprint of the refresh token
   * about to be spent. Throwing aborts the refresh with nothing sent. The gateway's refresh guard journals its claim here.
   */
  beforePost?: (info: { fingerprint: string }) => Promise<void>;
  /** Called around the token request (never carries a token): the gateway logs and journals each step from it. */
  observer?: RefreshObserver;
}

/** What the token request looked like, for the refresh lifecycle log. No token, no URL, no fingerprint. */
export interface RefreshObserver {
  /** Right before the request is sent. */
  onSend?(info: { timeoutMs: number }): void;
  /** When the request ended: an answer (`status`), a timeout, or a failure. `rotated` is true when a new refresh token came back. */
  onResponse?(info: { durationMs: number; ok: boolean; status?: number; code?: string; timedOut: boolean; rotated: boolean }): void;
}

/** Refreshes one identity's OAuth grant for one tool: picks the freshest
 * copy across the account's stores, exchanges the refresh token at the
 * provider's token endpoint, and writes the rotated grant through to every
 * store. Read paths/fingerprints only — no token value ever leaves this
 * module's call to the token endpoint itself. */
export async function refreshIdentityOAuthGrant(
  tool: RefreshableTool,
  identity: Identity,
  options: OAuthRefreshOptions = {},
): Promise<IdentityGrantRefresh> {
  const pooled = (await poolAdapterFor(tool)) !== undefined;
  const registryPath = registryOf(tool, options);
  if (await isGatewayManagedHere(tool, identity.name, registryPath)) {
    return { tool, identity: identity.name, outcome: "skipped-fresh", written: [], writeFailures: [], detail: "login is owned by the cluster gateway - not refreshed here" };
  }
  if (tool === "kimi" && isSwapPool(identity)) {
    return { tool, identity: identity.name, outcome: "no-grant", written: [], writeFailures: [], detail: "kimi swap pool: its credentials are a copy of the active member's grant and are refreshed through that member" };
  }
  if (!pooled && !isRetired(identity)) {
    // Never-logged-in identity: don't mkdir its configDir (via the lock) every tick.
    if (!options.force && !(await stat(identity.configDir).then(() => true, () => false))) {
      return {
        tool, identity: identity.name, outcome: "no-grant", written: [], writeFailures: [],
        detail: "no refreshable OAuth grant in any store (API-key or logged-out identity) — nothing to refresh",
      };
    }
    // Rotating refresh tokens must not be POSTed by two processes (host timers + pod): lock the
    // identity dir across re-read-freshest -> POST -> write-through; the inner call re-reads under it.
    try {
      return await withOauthRefreshLock(identity.configDir, () => refreshGrantUnlocked(tool, identity, options));
    } catch (err) {
      if (!options.force && err instanceof SwapLockError && err.timedOut) {
        return { tool, identity: identity.name, outcome: "skipped-fresh", detail: `lock busy (${err.message}) — will retry next tick`, written: [], writeFailures: [] };
      }
      throw err;
    }
  }
  if (!pooled || options.locksHeld || isRetired(identity) || isSwapPool(identity)) {
    return refreshGrantUnlocked(tool, identity, options);
  }
  // Claude Code rotates the refresh token under <configDir>/.oauth_refresh.lock.
  // Hold that lock for the member dir AND every pool dir holding the grant
  // across read-freshest -> POST -> write-through, so neither Claude Code nor
  // a second AIS pass can race the rotation. The inner call re-reads the
  // freshest copy under the locks, so a grant refreshed meanwhile is skipped.
  // Heal diverged member/pool stores every tick (locks each dir as it writes), even when nothing is due.
  await convergeClaudePoolStores(identity, registryPath, false, undefined, tool).catch(() => undefined);
  const poolDirs = await poolStoreDirsFor(identity, registryPath, tool);
  if (!options.force) {
    // Cheap pre-check without locks: don't contend with Claude Code when there is nothing to do.
    const peeked = await probeFreshest(tool, identity, registryPath, poolDirs);
    const peek = peeked.value;
    // Never heal over a native store that could not be read.
    if (peek && !peeked.blocking) await healDamagedNativeFromPi(tool, identity, peek, false);
    if (!peek?.grant.refresh_token) {
      return {
        tool, identity: identity.name, outcome: "no-grant", written: [], writeFailures: [], ...(peeked.failed ? { readError: true, unreadableStores: peeked.unreadable } : {}),
        detail: "no refreshable OAuth grant in any store (API-key or logged-out identity) — nothing to refresh",
      };
    }
    const decision = shouldAttemptOAuthRefresh(peek.grant, {
      expiryWindowHours: options.expiryWindowHours,
      lastSuccessAt: options.lastSuccessAt,
      ...(options.lastSuccessFingerprint !== undefined ? { lastSuccessFingerprint: options.lastSuccessFingerprint } : {}),
      nowSeconds: Math.floor((options.now ?? Date.now)() / 1000),
      tool,
      ...(options.renewFraction !== undefined ? { renewFraction: options.renewFraction } : {}),
      ...(options.renewBelowSeconds !== undefined ? { renewBelowSeconds: options.renewBelowSeconds } : {}),
    });
    if (!decision.attempt) {
      return {
        tool, identity: identity.name, outcome: "skipped-fresh", detail: decision.reason,
        beforeFingerprint: grantFingerprint(peek.grant), written: [], writeFailures: [], storesProbed: true,
        ...(peeked.failed ? { unreadableStores: peeked.unreadable } : {}),
      };
    }
    // Only a refresh that is actually due is blocked by an unreadable authoritative store.
    if (peeked.blocking) {
      return { tool, identity: identity.name, outcome: "skipped-read-error", written: [], writeFailures: [], readError: true, unreadableStores: peeked.unreadable, detail: READ_ERROR_SKIP_DETAIL };
    }
  }
  // Same order as `ais claude-swap` (pool dirs first, owner member last), so the two never invert.
  const inner = (isLockLost: () => boolean) =>
    refreshGrantUnlocked(tool, identity, { ...options, locksHeld: true, lockedPoolDirs: poolDirs, isLockLost });
  try {
    return await withOauthRefreshLocks(poolDirs, (pool) =>
      withOauthRefreshLock(identity.configDir, (own) => inner(() => pool.isLost() || own.isLost())),
    );
  } catch (err) {
    if (!options.force && err instanceof SwapLockError && err.timedOut) {
      return { tool, identity: identity.name, outcome: "skipped-fresh", detail: `lock busy (${err.message}) — will retry next tick`, written: [], writeFailures: [] };
    }
    throw err;
  }
}

/** Pi rotated after a damaged native store (gateway token) was written: put pi's real grant there, never the gateway token. */
async function healDamagedNativeFromPi(tool: RefreshableTool, identity: Identity, freshest: { grant: OAuthGrant; source: string }, locksHeld: boolean): Promise<void> {
  if (tool !== "claude" || freshest.source !== "pi auth.json" || isGatewayAccessToken(freshest.grant.access_token)) return;
  const native = await readProviderGrantCopy("claude", identity.configDir);
  if (!native || !isGatewayAccessToken(native.grant.access_token)) return;
  const write = async () => {
    // The repair overwrites the store's refresh token: keep what was there in a unique timestamped 0600 backup first, never overwritten.
    await backupBeforeHeal(nativeStorePathFor("claude", identity.configDir));
    await writeProviderGrantCopy("claude", identity.configDir, freshest.grant);
  };
  await (locksHeld ? write() : withOauthRefreshLock(identity.configDir, write)).catch(() => undefined);
}

/** `<store>.pre-heal.<timestamp>[-n].bak`, created exclusively (0600). Returns undefined when the store is unreadable (nothing to keep). */
export async function backupBeforeHeal(storePath: string): Promise<string | undefined> {
  let text: Buffer;
  try {
    text = await readFile(storePath);
  } catch {
    return undefined;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  for (let n = 0; n <= 1000; n++) {
    const path = `${storePath}.pre-heal.${stamp}${n === 0 ? "" : `-${n}`}.bak`;
    try {
      await writeFile(path, text, { flag: "wx", mode: 0o600 });
      return path;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  return undefined;
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function claudeExistingScopes(rawEntry: Record<string, unknown> | undefined): string[] | undefined {
  if (!rawEntry || !Array.isArray(rawEntry.scopes)) return undefined;
  const scopes = rawEntry.scopes
    .filter((s): s is string => typeof s === "string" && s.trim() !== "")
    .map((s) => s.trim());
  return scopes.length > 0 ? scopes : undefined;
}

async function refreshGrantUnlocked(
  tool: RefreshableTool,
  identity: Identity,
  options: OAuthRefreshOptions,
): Promise<IdentityGrantRefresh> {
  // Under the locks, re-verify the account of each pool dir (a swap may have landed while we waited).
  if (options.lockedPoolDirs) options = { ...options, lockedPoolDirs: await sameAccountDirs(identity, options.lockedPoolDirs, tool) };
  const pooled = (await poolAdapterFor(tool)) !== undefined;
  const registryPath = registryOf(tool, options);
  const base: IdentityGrantRefresh = { tool, identity: identity.name, outcome: "failed", detail: "", written: [], writeFailures: [] };
  const now = options.now ?? Date.now;
  const nowSeconds = () => Math.floor(now() / 1000);

  if (isRetired(identity)) {
    return { ...base, outcome: "no-grant", detail: "identity is retired - not refreshing; unretire it and log in again" };
  }

  if (pooled && isSwapPool(identity)) {
    return {
      ...base,
      outcome: "no-grant",
      detail: `${tool} swap pool: its credentials are a copy of the active member's grant and are refreshed through that member`,
    };
  }
  if (pooled) await convergeClaudePoolStores(identity, registryPath, options.locksHeld, options.lockedPoolDirs, tool).catch(() => undefined);

  const probed = await probeFreshest(tool, identity, registryPath, options.lockedPoolDirs);
  const readFailed = probed.failed;
  const freshest = probed.value;
  if (!freshest || !freshest.grant.refresh_token) {
    return {
      ...base,
      outcome: "no-grant",
      ...(readFailed ? { readError: true, unreadableStores: probed.unreadable } : {}),
      detail: "no refreshable OAuth grant in any store (API-key or logged-out identity) — nothing to refresh",
    };
  }
  // Never heal over a native store that could not be read.
  if (!probed.blocking) await healDamagedNativeFromPi(tool, identity, freshest, options.locksHeld === true);
  const beforeFingerprint = grantFingerprint(freshest.grant);
  if (options.revokedFingerprint && options.revokedFingerprint === beforeFingerprint) {
    return {
      ...base,
      outcome: "skipped-revoked",
      beforeFingerprint,
      detail: `refresh token revoked (diagnosed earlier) — re-login required: ${REFRESH_HINTS[tool]}; not retrying until re-login`,
    };
  }

  if (options.expectedAccessToken !== undefined && tokenDigest(options.expectedAccessToken) !== tokenDigest(freshest.grant.access_token)) {
    return { ...base, outcome: "skipped-fresh", beforeFingerprint, detail: "stored access token already differs from the one the caller saw (rotated elsewhere) - not refreshing" };
  }

  const decision = shouldAttemptOAuthRefresh(freshest.grant, {
    force: options.force,
    expiryWindowHours: options.expiryWindowHours,
    lastSuccessAt: options.lastSuccessAt,
    ...(options.lastSuccessFingerprint !== undefined ? { lastSuccessFingerprint: options.lastSuccessFingerprint } : {}),
    nowSeconds: nowSeconds(),
    tool,
    ...(options.renewFraction !== undefined ? { renewFraction: options.renewFraction } : {}),
    ...(options.renewBelowSeconds !== undefined ? { renewBelowSeconds: options.renewBelowSeconds } : {}),
  });
  if (!decision.attempt) {
    return { ...base, outcome: "skipped-fresh", beforeFingerprint, detail: decision.reason, storesProbed: true, ...(readFailed ? { unreadableStores: probed.unreadable } : {}) };
  }
  // Only a refresh that is actually due is blocked by an unreadable authoritative store.
  if (probed.blocking) {
    return { ...base, outcome: "skipped-read-error", beforeFingerprint, readError: true, unreadableStores: probed.unreadable, detail: READ_ERROR_SKIP_DETAIL };
  }

  // Before the POST, while the refresh token is still unspent: if Claude Code broke our lock, it may be refreshing the same token.
  if (options.isLockLost?.()) {
    return { ...base, outcome: "failed", beforeFingerprint, detail: "refresh lock was lost to another process before the token request; not refreshing (retry next tick)" };
  }
  await options.beforePost?.({ fingerprint: beforeFingerprint });
  let grant: OAuthGrant;
  const sentAt = Date.now();
  options.observer?.onSend?.({ timeoutMs: REFRESH_TIMEOUT_MS });
  try {
    if (tool === "kimi") {
      const next = await refreshKimiOAuthToken(freshest.grant, { fetchImpl: options.fetchImpl });
      grant = {
        access_token: next.access_token,
        ...(next.refresh_token ? { refresh_token: next.refresh_token } : {}),
        ...(next.expires_at !== undefined ? { expires_at: next.expires_at } : {}),
        minted_at: nowSeconds(),
      };
    } else if (tool === "codex") {
      const response = await postRefreshTokenGrant(
        OPENAI_CODEX_TOKEN_URL,
        { client_id: OPENAI_CODEX_CLIENT_ID, grant_type: "refresh_token", refresh_token: freshest.grant.refresh_token },
        { fetchImpl: options.fetchImpl },
      );
      grant = grantFromTokenResponse(freshest.grant, response, nowSeconds());
    } else if (tool === "claude") {
      const existingScopes = claudeExistingScopes(freshest.rawEntry);
      const wantsVoiceExpansion = existingScopes !== undefined && !existingScopes.includes(CLAUDE_VOICE_SCOPE);
      let response: TokenResponseWire;
      if (wantsVoiceExpansion) {
        const expandedScope = [...existingScopes, CLAUDE_VOICE_SCOPE].join(" ");
        try {
          response = await postRefreshTokenGrant(
            ANTHROPIC_TOKEN_URL,
            { client_id: ANTHROPIC_CLIENT_ID, grant_type: "refresh_token", refresh_token: freshest.grant.refresh_token, scope: expandedScope },
            { fetchImpl: options.fetchImpl },
          );
        } catch (err) {
          if (err instanceof OAuthRefreshError && !err.revoked && err.httpStatus === 400 && err.oauthCode === "invalid_scope") {
            response = await postRefreshTokenGrant(
              ANTHROPIC_TOKEN_URL,
              { client_id: ANTHROPIC_CLIENT_ID, grant_type: "refresh_token", refresh_token: freshest.grant.refresh_token },
              { fetchImpl: options.fetchImpl },
            );
          } else {
            throw err;
          }
        }
      } else {
        response = await postRefreshTokenGrant(
          ANTHROPIC_TOKEN_URL,
          { client_id: ANTHROPIC_CLIENT_ID, grant_type: "refresh_token", refresh_token: freshest.grant.refresh_token },
          { fetchImpl: options.fetchImpl },
        );
      }
      grant = grantFromTokenResponse(freshest.grant, response, nowSeconds());
    } else {
      const rawEntry = freshest.rawEntry;
      if (!rawEntry) {
        throw new OAuthRefreshError(
          "no grok native store entry to read oidc_issuer/oidc_client_id from — cannot run OIDC discovery",
          false,
        );
      }
      const { endpoint, clientId } = await resolveXaiTokenEndpoint(rawEntry, { fetchImpl: options.fetchImpl });
      const response = await postRefreshTokenGrant(
        endpoint,
        { client_id: clientId, grant_type: "refresh_token", refresh_token: freshest.grant.refresh_token },
        { fetchImpl: options.fetchImpl },
      );
      grant = grantFromTokenResponse(freshest.grant, response, nowSeconds());
    }
    options.observer?.onResponse?.({ durationMs: Date.now() - sentAt, ok: true, timedOut: false, rotated: grant.refresh_token !== undefined && grant.refresh_token !== freshest.grant.refresh_token });
  } catch (err) {
    options.observer?.onResponse?.({
      durationMs: Date.now() - sentAt,
      ok: false,
      timedOut: err instanceof OAuthRefreshError && err.timedOut,
      rotated: false,
      ...(err instanceof OAuthRefreshError && err.httpStatus !== undefined ? { status: err.httpStatus } : {}),
      ...(err instanceof OAuthRefreshError && err.oauthCode !== undefined ? { code: err.oauthCode.slice(0, 64) } : {}),
    });
    if (err instanceof OAuthRefreshError && err.revoked) {
      // Keep the provider's own answer in the message: "is it really
      // revoked, or a bug in our request?" is the first question anyone
      // will ask, and the HTTP status/error code is the evidence.
      throw new OAuthRefreshError(
        `${err.message} — re-login required: ${REFRESH_HINTS[tool]}`,
        true,
        beforeFingerprint,
        err.oauthCode,
      );
    }
    // Anything else that fails after the request went out (a bug in the answer mapping, a raw TypeError) is an unknown outcome:
    // the provider may have rotated the token. It must never reach the guard as a plain failure that allows a resend.
    if (!(err instanceof OAuthRefreshError)) {
      throw new OAuthRefreshError("token request ended with an unexpected error; the outcome of the refresh is unknown", false, undefined, undefined, true, undefined, "bad-answer");
    }
    throw err;
  }

  const afterFingerprint = grantFingerprint(grant);
  const writeThrough = await writeGrantThroughStores(tool, identity, grant, {
    entryKey: freshest.entryKey,
    ...(options.claudeRegistryPath ? { claudeRegistryPath: options.claudeRegistryPath } : {}),
    ...(options.poolRegistryPath ? { poolRegistryPath: options.poolRegistryPath } : {}),
    locksHeld: options.locksHeld,
    poolDirs: options.lockedPoolDirs,
    skipPaths: new Set(probed.failedPaths),
  });
  const wrote = writeThrough.written.length > 0;
  return {
    ...base,
    outcome: wrote ? "refreshed" : "failed",
    detail: wrote
      ? `grant refreshed (${decision.reason}); new token expires ${grant.expires_at !== undefined ? new Date(grant.expires_at * 1000).toISOString() : "at provider-determined time"}; written to ${writeThrough.written.length} store${writeThrough.written.length === 1 ? "" : "s"}${writeThrough.failed.length > 0 ? `, ${writeThrough.failed.length} store write FAILED` : ""}`
      : `grant refreshed at the provider but NO store could be written: ${writeThrough.failed.map((f) => `${f.path}: ${f.error}`).join("; ")}`,
    beforeFingerprint,
    afterFingerprint,
    expiresAt: grant.expires_at,
    written: writeThrough.written,
    writeFailures: writeThrough.failed,
    storesProbed: true,
    ...(probed.failed ? { unreadableStores: probed.unreadable } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Doctor / auth-status classifier: expired-but-refreshable vs revoked */
/* ------------------------------------------------------------------ */

export interface OAuthRefreshHealth {
  /** "unknown": the grant exists but carries no decodable expiry (opaque
   * token or undecodable JWT) and the store records no expires_at. An
   * unreadable expiry is never treated as an expired token. */
  state: "fresh" | "expiring" | "unknown" | "expired-refreshable" | "expired-no-refresh-token" | "revoked" | "absent";
  /** Human line, safe to render (fingerprints/expiry only, no tokens). */
  detail: string;
  expiresAt?: number;
  refreshFingerprint?: string;
}

/** Classifies one native identity's OAuth store for the doctor and auth
 * status: is the access token expired, and if so is it refreshable (the
 * daemon or `ais auth refresh` heals it) or has the refresh token been
 * diagnosed revoked (only a re-login helps)? `revokedFingerprint` is the
 * scheduler's pinned diagnosis for this identity, when any. Tests pass
 * `nowSeconds` explicitly so classification never depends on the clock. */
export async function oauthRefreshHealth(
  tool: RefreshableTool,
  identity: Identity,
  revokedFingerprint?: string,
  options: { nowSeconds?: number } = {},
): Promise<OAuthRefreshHealth> {
  const freshest = await freshestGrant(tool, identity).catch(() => undefined);
  if (!freshest) return { state: "absent", detail: "no OAuth grant in any store" };
  const grant = freshest.grant;
  const fingerprint = grant.refresh_token ? grantFingerprint(grant) : undefined;
  const expiresAt = grant.expires_at ?? jwtExpSeconds(grant.access_token);
  const now = Math.floor(options.nowSeconds ?? Date.now() / 1000);
  const secondsLeft = expiresAt === undefined ? undefined : expiresAt - now;
  if (revokedFingerprint && fingerprint && revokedFingerprint === fingerprint) {
    return {
      state: "revoked",
      detail: `refresh token revoked — re-login required: ${REFRESH_HINTS[tool]}`,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(fingerprint ? { refreshFingerprint: fingerprint } : {}),
    };
  }
  if (secondsLeft !== undefined && secondsLeft > 0) {
    const hours = secondsLeft / 3600;
    return {
      // The gateway refreshes short-lived access tokens, so only a grant with no refresh token is "expiring".
      state: hours <= 24 && !grant.refresh_token ? "expiring" : "fresh",
      detail: `access token expires in ${hours < 48 ? `${hours.toFixed(1)}h` : `${Math.round(hours / 24)}d`}`,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(fingerprint ? { refreshFingerprint: fingerprint } : {}),
    };
  }
  if (secondsLeft === undefined) {
    return {
      state: "unknown",
      detail: grant.refresh_token
        ? `access token carries no decodable expiry (opaque or unreadable token, no stored expires_at) — not treated as expired; refreshable: the daemon keeps its daily keep-alive, or run \`ais auth refresh ${identity.name} --tool=${tool}\` now`
        : `access token carries no decodable expiry (opaque or unreadable token, no stored expires_at) and no refresh token is stored — log in again`,
      ...(fingerprint ? { refreshFingerprint: fingerprint } : {}),
    };
  }
  if (!grant.refresh_token) {
    return {
      state: "expired-no-refresh-token",
      detail: `access token expired ${Math.abs(secondsLeft / 3600).toFixed(1)}h ago and no refresh token is stored — log in again`,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  }
  return {
    state: "expired-refreshable",
    detail: `access token expired ${Math.abs(secondsLeft / 3600).toFixed(1)}h ago — refreshable: the daemon refreshes it proactively, or run \`ais auth refresh ${identity.name} --tool=${tool}\` now`,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(fingerprint ? { refreshFingerprint: fingerprint } : {}),
  };
}

/** Convenience for the fetchers' reconcile-on-read: reconcile once, never
 * throw, and report whether the copies were rewritten (so callers can log
 * a heal without duplicating the logic). */
export async function reconcileOnceForFetch(
  tool: NativeReconcilableTool,
  identity: Identity,
): Promise<{ healed: boolean; detail?: string }> {
  if (isRetired(identity)) return { healed: false };
  try {
    const entry = await reconcileNativeProviderStores(tool, identity, { write: true });
    const healed = entry.status === "rewrote-native" || entry.status === "rewrote-pi";
    return {
      healed,
      detail: healed ? `${providerLabel(entry.provider)} copies had forked; freshest adopted before the read` : undefined,
    };
  } catch {
    return { healed: false };
  }
}

function providerLabel(provider: string): string {
  return provider;
}
