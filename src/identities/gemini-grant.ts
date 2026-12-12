import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { withOauthRefreshLock, type LockHandle } from "./claude-swap-lock.ts";
import { localWritten, memberDir, memberStoreRoot } from "./gateway-members.ts";
import {
  GeminiLoginError,
  isDpopJwk,
  isGoogleBlock,
  loadGeminiClient,
  loadGeminiUltraClient,
  refreshAccessToken,
  refreshUltraAccessToken,
  type DpopJwk,
  type FetchLike,
  type GeminiClient,
  type GeminiRoute,
} from "./gemini-oauth.ts";
import { writeFileAtomic } from "./pool/fs.ts";
import { GEMINI_POOL_NAME } from "./pool/gemini-pool.ts";

/**
 * The stored Google One AI (Antigravity) grant of one identity, for the gateway provider "gemini".
 *
 * One credential per (identity, provider): `<member store>/gemini/<identity>/antigravity.json`, written 0600 and mirrored through
 * the PostgreSQL credential store like a claude or codex member login (account key `gemini/<identity>`, kind login). The
 * shape is the shared interface with the provider code: `accessToken`, `refreshToken`, `expiresAt` (milliseconds since the
 * epoch) and `projectId`. `tier`, `email` and `mintedAt` are extra and optional for a reader.
 *
 * Refresh runs under the identity folder's refresh lock and re-reads the file inside it, so concurrent callers (the keep-alive,
 * a 401 on a request, a pool) send one refresh and never fork the token. invalid_grant writes a revoked marker bound to the
 * refresh token's fingerprint: nothing refreshes that token again, and a new sign-in (a different token) ends the marker.
 * A 403 TOS_VIOLATION or 412 from Google writes a blocked marker (GEMINI_BLOCKED_FILE): the keep-alive makes no more calls for the
 * identity and the console shows it as blocked, until a later sign-in (a grant minted after the marker) ends it.
 * Logs and errors carry the fingerprint only, never a token.
 */

export const GEMINI_PROVIDER = "gemini";
export const GEMINI_GRANT_FILE = "antigravity.json";
export const GEMINI_REVOKED_FILE = "login-revoked.json";
export const GEMINI_BLOCKED_FILE = "login-blocked.json";
/** Refresh when less than this is left of the access token (Google's tokens live about an hour). */
export const GEMINI_RENEW_BEFORE_MS = 10 * 60_000;

export interface GeminiGrant {
  accessToken: string;
  refreshToken: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
  /** Route used to authenticate and serve calls. Defaults to "antigravity" when absent. */
  route?: GeminiRoute;
  /** Cloud Code project id. Required for "antigravity"; omitted for "google-ai-plan". */
  projectId?: string;
  /** Extractable ECDSA P-256 keypair bound to OAuth token refreshes for "google-ai-plan". */
  dpopKey?: DpopJwk;
  /** Latest DPoP nonce returned by oauth2.googleapis.com/token for "google-ai-plan". */
  dpopNonce?: string;
  /** Google OIDC subject identifier from id_token ("google-ai-plan"). */
  sub?: string;
  tier?: { id?: string; name?: string };
  email?: string;
  /** When the refresh token was minted (the sign-in). */
  mintedAt: number;
  /** When the access token was last refreshed. */
  refreshedAt?: number;
}

export interface GeminiRevoked {
  at: string;
  code: string;
  fingerprint: string;
}

/** Google blocked the account (403 TOS_VIOLATION or 412). Effective until a sign-in newer than `at`. */
export interface GeminiBlocked {
  at: string;
  code: "tos_violation" | "precondition_failed";
  httpStatus?: number;
  /** Google's answer named a suspension. */
  suspended: boolean;
}

const IDENTITY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A login name is a safe folder name and never the name of the derived pool (gemini-pool.ts): a login called `agent-pool` would collide with the pool row. */
export const isGeminiIdentityName = (name: string): boolean => IDENTITY_NAME.test(name) && name !== GEMINI_POOL_NAME;

function dirFor(identity: string, root: string): string {
  if (!isGeminiIdentityName(identity)) throw new GeminiLoginError("unknown_identity", "the identity name is not valid");
  return memberDir(GEMINI_PROVIDER, identity, root);
}

export const geminiGrantPath = (identity: string, root: string = memberStoreRoot()): string => join(dirFor(identity, root), GEMINI_GRANT_FILE);
export const geminiRevokedPath = (identity: string, root: string = memberStoreRoot()): string => join(dirFor(identity, root), GEMINI_REVOKED_FILE);
export const geminiBlockedPath = (identity: string, root: string = memberStoreRoot()): string => join(dirFor(identity, root), GEMINI_BLOCKED_FILE);

/** First 16 hex digits of the refresh token's sha256: the only way a token appears in logs, markers and the UI. */
export const geminiFingerprint = (refreshToken: string): string => createHash("sha256").update(refreshToken).digest("hex").slice(0, 16);

export function parseGeminiGrant(text: string): GeminiGrant | undefined {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) return undefined;
  const g = o as Record<string, unknown>;
  const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
  if (!nonEmpty(g.accessToken) || !nonEmpty(g.refreshToken) || typeof g.expiresAt !== "number") return undefined;
  const route: GeminiRoute = g.route === undefined ? "antigravity" : g.route === "antigravity" || g.route === "google-ai-plan" ? g.route : (undefined as never);
  if (route === undefined) return undefined;
  if (route === "google-ai-plan") {
    if (!isDpopJwk(g.dpopKey)) return undefined;
  } else if (!nonEmpty(g.projectId)) {
    return undefined;
  }
  const tier = typeof g.tier === "object" && g.tier !== null ? (g.tier as { id?: unknown; name?: unknown }) : undefined;
  return {
    accessToken: g.accessToken,
    refreshToken: g.refreshToken,
    expiresAt: g.expiresAt,
    ...(g.route !== undefined ? { route } : {}),
    ...(nonEmpty(g.projectId) ? { projectId: g.projectId } : {}),
    ...(isDpopJwk(g.dpopKey) ? { dpopKey: { kty: "EC", crv: "P-256", x: g.dpopKey.x, y: g.dpopKey.y, d: g.dpopKey.d } } : {}),
    ...(nonEmpty(g.dpopNonce) ? { dpopNonce: g.dpopNonce } : {}),
    ...(nonEmpty(g.sub) ? { sub: g.sub } : {}),
    ...(tier && (nonEmpty(tier.id) || nonEmpty(tier.name)) ? { tier: { ...(nonEmpty(tier.id) ? { id: tier.id } : {}), ...(nonEmpty(tier.name) ? { name: tier.name } : {}) } } : {}),
    ...(nonEmpty(g.email) ? { email: g.email } : {}),
    mintedAt: typeof g.mintedAt === "number" ? g.mintedAt : 0,
    ...(typeof g.refreshedAt === "number" ? { refreshedAt: g.refreshedAt } : {}),
  };
}

export async function readGeminiGrant(identity: string, root: string = memberStoreRoot()): Promise<GeminiGrant | undefined> {
  const text = await readFile(geminiGrantPath(identity, root), "utf8").catch(() => undefined);
  return text === undefined ? undefined : parseGeminiGrant(text);
}

/** Atomic 0600 write, then the store hook (a no-op outside a gateway process with the PostgreSQL store). */
export async function writeGeminiGrant(identity: string, grant: GeminiGrant, root: string = memberStoreRoot()): Promise<string> {
  const path = geminiGrantPath(identity, root);
  await mkdir(dirFor(identity, root), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, `${JSON.stringify(grant, null, 2)}\n`);
  await chmod(path, 0o600);
  await localWritten(path, "login", `${GEMINI_PROVIDER}/${identity}`);
  return path;
}

/** The revoked marker when it is for the refresh token the grant holds now; a marker of an older login reads as none. */
export async function readGeminiRevoked(identity: string, root: string = memberStoreRoot()): Promise<GeminiRevoked | undefined> {
  const [text, grant] = await Promise.all([readFile(geminiRevokedPath(identity, root), "utf8").catch(() => undefined), readGeminiGrant(identity, root)]);
  return parseGeminiRevoked(text, grant);
}

export function parseGeminiRevoked(text: string | undefined, grant: GeminiGrant | undefined): GeminiRevoked | undefined {
  if (text === undefined || !grant) return undefined;
  try {
    const m = JSON.parse(text) as Partial<GeminiRevoked>;
    if (typeof m.at !== "string" || typeof m.code !== "string" || m.fingerprint !== geminiFingerprint(grant.refreshToken)) return undefined;
    return { at: m.at, code: m.code, fingerprint: m.fingerprint };
  } catch {
    return undefined;
  }
}

export async function writeGeminiRevoked(identity: string, refreshToken: string, code: string, now: () => Date, root: string = memberStoreRoot()): Promise<void> {
  const path = geminiRevokedPath(identity, root);
  const marker: GeminiRevoked = { at: now().toISOString(), code, fingerprint: geminiFingerprint(refreshToken) };
  await writeFileAtomic(path, `${JSON.stringify(marker)}\n`);
  await localWritten(path, "marker", `${GEMINI_PROVIDER}/${identity}`);
}

export async function clearGeminiRevoked(identity: string, root: string = memberStoreRoot()): Promise<void> {
  await rm(geminiRevokedPath(identity, root), { force: true }).catch(() => undefined);
}

/**
 * The blocked marker when it is still in force: it was written after the stored grant was minted (a later sign-in ends it with
 * no deletion, so it also holds across the store sync). With no grant stored the marker stands (a sign-in that was blocked).
 */
export async function readGeminiBlocked(identity: string, root: string = memberStoreRoot()): Promise<GeminiBlocked | undefined> {
  const [text, grant] = await Promise.all([readFile(geminiBlockedPath(identity, root), "utf8").catch(() => undefined), readGeminiGrant(identity, root)]);
  return parseGeminiBlocked(text, grant);
}

export function parseGeminiBlocked(text: string | undefined, grant: GeminiGrant | undefined): GeminiBlocked | undefined {
  if (text === undefined) return undefined;
  try {
    const m = JSON.parse(text) as Partial<GeminiBlocked>;
    const at = typeof m.at === "string" ? Date.parse(m.at) : Number.NaN;
    if (Number.isNaN(at) || (m.code !== "tos_violation" && m.code !== "precondition_failed")) return undefined;
    if (grant && grant.mintedAt > at) return undefined;
    return { at: m.at as string, code: m.code, ...(typeof m.httpStatus === "number" ? { httpStatus: m.httpStatus } : {}), suspended: m.suspended === true };
  } catch {
    return undefined;
  }
}

/** The blocked marker for Google's refusal. Pure: the file writer below and the gateway-mode store write (src/server/gemini-login.ts) share it. */
export function geminiBlockedMarker(err: GeminiLoginError, now: () => Date): GeminiBlocked {
  const code = err.code === "precondition_failed" ? "precondition_failed" : "tos_violation";
  return { at: now().toISOString(), code, ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}), suspended: /suspended/i.test(err.message) };
}

/** Records Google's block of the account (the error must pass isGoogleBlock). Never holds a token. Returns the marker path. */
export async function writeGeminiBlocked(identity: string, err: GeminiLoginError, now: () => Date, root: string = memberStoreRoot()): Promise<string> {
  const path = geminiBlockedPath(identity, root);
  const marker = geminiBlockedMarker(err, now);
  await mkdir(dirFor(identity, root), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, `${JSON.stringify(marker)}\n`);
  await chmod(path, 0o600);
  await localWritten(path, "marker", `${GEMINI_PROVIDER}/${identity}`);
  return path;
}

/** Identities that hold a blocked marker (a folder with the marker file), sorted. */
export async function listGeminiBlockedIdentities(root: string = memberStoreRoot()): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const names = await readdir(join(root, GEMINI_PROVIDER)).catch(() => [] as string[]);
  const out: string[] = [];
  for (const name of names) if (isGeminiIdentityName(name) && (await readGeminiBlocked(name, root))) out.push(name);
  return out.sort();
}

export interface EnsureOptions {
  root?: string;
  now?: () => number;
  fetchImpl?: FetchLike;
  client?: GeminiClient;
  /** Refresh when less than this is left (default GEMINI_RENEW_BEFORE_MS). */
  renewBeforeMs?: number;
  /**
   * A request got a 401 with this access token. If the stored token differs, another caller already renewed it and no request is
   * sent; if it is the same, the token is refreshed now whatever its expiry says.
   */
  rejectedAccessToken?: string;
  /** Refresh whatever the expiry says (the console's "renew now"). */
  force?: boolean;
  /** Tests: the lock runner (default withOauthRefreshLock). */
  withLock?: <T>(dir: string, fn: (handle: LockHandle) => Promise<T>) => Promise<T>;
}

/**
 * The grant with a usable access token: read as is when it has time left, refreshed under the lock when it has not (or after a
 * 401). Throws GeminiLoginError: no_login (no file), login_dead / invalid_grant (only a new sign-in helps), unreachable or
 * exchange_failed (retry later; nothing is marked).
 */
export async function ensureFreshGeminiGrant(identity: string, opts: EnsureOptions = {}): Promise<GeminiGrant> {
  const root = opts.root ?? memberStoreRoot();
  const now = opts.now ?? Date.now;
  const renewBefore = opts.renewBeforeMs ?? GEMINI_RENEW_BEFORE_MS;
  const usable = (g: GeminiGrant): boolean => g.expiresAt - now() > renewBefore;
  // Lock-free fast path: a token with time left needs no lock and no network.
  const first = await readGeminiGrant(identity, root);
  if (!first) throw new GeminiLoginError("no_login", `no Google One AI login is stored for identity "${identity}"; sign in from the console`);
  if (!opts.force && opts.rejectedAccessToken === undefined && usable(first) && !(await readGeminiRevoked(identity, root))) return first;
  const withLock = opts.withLock ?? withOauthRefreshLock;
  return withLock(dirFor(identity, root), async (lock) => {
    const grant = await readGeminiGrant(identity, root);
    if (!grant) throw new GeminiLoginError("no_login", `no Google One AI login is stored for identity "${identity}"; sign in from the console`);
    if (await readGeminiRevoked(identity, root)) throw new GeminiLoginError("login_dead", `the Google One AI login of identity "${identity}" is dead (${geminiFingerprint(grant.refreshToken)}); sign in again from the console`);
    const renewedByOther = opts.rejectedAccessToken !== undefined && grant.accessToken !== opts.rejectedAccessToken;
    if (renewedByOther && grant.expiresAt - now() > 0) return grant;
    if (!opts.force && opts.rejectedAccessToken === undefined && usable(grant)) return grant;
    const route: GeminiRoute = grant.route ?? "antigravity";
    const client = opts.client ?? (route === "google-ai-plan" ? await loadGeminiUltraClient() : await loadGeminiClient());
    // Before the refresh token is spent: a lock broken by another process may mean that process is refreshing the same token.
    if (lock.isLost()) throw new GeminiLoginError("exchange_failed", `the refresh lock of identity "${identity}" was lost before the token request; not refreshing (retry later)`);
    try {
      let next: GeminiGrant;
      let rotatedRefresh = false;
      if (route === "google-ai-plan") {
        if (!grant.dpopKey) throw new GeminiLoginError("login_dead", `the Google AI Ultra login of identity "${identity}" is missing its DPoP key; sign in again from the console`);
        const fresh = await refreshUltraAccessToken(client, grant.refreshToken, grant.dpopKey, grant.dpopNonce, { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}), now });
        rotatedRefresh = Boolean(fresh.refreshToken);
        next = {
          ...grant,
          accessToken: fresh.accessToken,
          expiresAt: fresh.expiresAt,
          refreshedAt: now(),
          ...(fresh.refreshToken ? { refreshToken: fresh.refreshToken } : {}),
          ...(fresh.dpopNonce ? { dpopNonce: fresh.dpopNonce } : {}),
        };
      } else {
        const fresh = await refreshAccessToken(client, grant.refreshToken, { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}), now });
        rotatedRefresh = Boolean(fresh.refreshToken);
        next = { ...grant, accessToken: fresh.accessToken, expiresAt: fresh.expiresAt, refreshedAt: now(), ...(fresh.refreshToken ? { refreshToken: fresh.refreshToken } : {}) };
      }
      // A lock lost during the request: another writer may hold a newer file. Keep it unless this answer rotated the refresh token (that token must not be lost).
      if (lock.isLost() && !rotatedRefresh) {
        const other = await readGeminiGrant(identity, root);
        if (other && (other.accessToken !== grant.accessToken || other.refreshToken !== grant.refreshToken)) return other;
      }
      await writeGeminiGrant(identity, next, root);
      return next;
    } catch (err) {
      if (isGoogleBlock(err)) await writeGeminiBlocked(identity, err, () => new Date(now()), root).catch(() => undefined);
      if (err instanceof GeminiLoginError && err.code === "invalid_grant") {
        await writeGeminiRevoked(identity, grant.refreshToken, "invalid_grant", () => new Date(now()), root).catch(() => undefined);
        throw new GeminiLoginError("invalid_grant", `Google rejected the saved login of identity "${identity}" (invalid_grant, ${geminiFingerprint(grant.refreshToken)}): sign in again from the console`, err.httpStatus);
      }
      throw err;
    }
  });
}

/** ok; expired (the access token is past its expiry, so no renewal ran); needs_signin (dead refresh token); blocked (Google blocked the account). */
export type GeminiLoginState = "ok" | "expired" | "needs_signin" | "blocked";

export interface GeminiLoginStatus {
  identity: string;
  route: GeminiRoute;
  state: GeminiLoginState;
  /** ISO time the access token expires (it renews itself, so this is information, not a deadline). */
  expiresAt: string;
  fingerprint: string;
  projectId?: string;
  tier?: { id?: string; name?: string };
  email?: string;
  revoked?: GeminiRevoked;
  blocked?: GeminiBlocked;
}

/** Status of one stored login for the console, without any network call or token. */
export async function geminiLoginStatus(identity: string, root: string = memberStoreRoot(), now: number = Date.now()): Promise<GeminiLoginStatus | undefined> {
  const grant = await readGeminiGrant(identity, root);
  if (!grant) return undefined;
  const [revoked, blocked] = await Promise.all([readGeminiRevoked(identity, root), readGeminiBlocked(identity, root)]);
  return geminiStatusFromGrant(identity, grant, revoked, blocked, now);
}

export function geminiStatusFromGrant(
  identity: string,
  grant: GeminiGrant,
  revoked: GeminiRevoked | undefined,
  blocked: GeminiBlocked | undefined,
  now: number,
): GeminiLoginStatus {
  // A token already past its expiry means no renewal ran for at least the renewal margin: the keep-alive is not working.
  const state: GeminiLoginState = blocked ? "blocked" : revoked ? "needs_signin" : grant.expiresAt - now < 0 ? "expired" : "ok";
  return {
    identity,
    route: grant.route ?? "antigravity",
    state,
    expiresAt: new Date(grant.expiresAt).toISOString(),
    fingerprint: geminiFingerprint(grant.refreshToken),
    ...(grant.projectId ? { projectId: grant.projectId } : {}),
    ...(grant.tier ? { tier: grant.tier } : {}),
    ...(grant.email ? { email: grant.email } : {}),
    ...(revoked ? { revoked } : {}),
    ...(blocked ? { blocked } : {}),
  };
}

/** Identities that hold a stored Google One AI login (a folder with a grant file), sorted. */
export async function listGeminiIdentities(root: string = memberStoreRoot()): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const names = await readdir(join(root, GEMINI_PROVIDER)).catch(() => [] as string[]);
  const out: string[] = [];
  for (const name of names) if (isGeminiIdentityName(name) && (await readGeminiGrant(name, root))) out.push(name);
  return out.sort();
}
