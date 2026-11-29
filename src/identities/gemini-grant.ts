import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { withOauthRefreshLock } from "./claude-swap-lock.ts";
import { localWritten, memberDir, memberStoreRoot } from "./gateway-members.ts";
import { GeminiLoginError, loadGeminiClient, refreshAccessToken, type FetchLike, type GeminiClient } from "./gemini-oauth.ts";
import { writeFileAtomic } from "./pool/fs.ts";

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
 * Logs and errors carry the fingerprint only, never a token.
 */

export const GEMINI_PROVIDER = "gemini";
export const GEMINI_GRANT_FILE = "antigravity.json";
export const GEMINI_REVOKED_FILE = "login-revoked.json";
/** Refresh when less than this is left of the access token (Google's tokens live about an hour). */
export const GEMINI_RENEW_BEFORE_MS = 10 * 60_000;

export interface GeminiGrant {
  accessToken: string;
  refreshToken: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
  projectId: string;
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

const IDENTITY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const isGeminiIdentityName = (name: string): boolean => IDENTITY_NAME.test(name);

function dirFor(identity: string, root: string): string {
  if (!isGeminiIdentityName(identity)) throw new GeminiLoginError("unknown_identity", "the identity name is not valid");
  return memberDir(GEMINI_PROVIDER, identity, root);
}

export const geminiGrantPath = (identity: string, root: string = memberStoreRoot()): string => join(dirFor(identity, root), GEMINI_GRANT_FILE);
export const geminiRevokedPath = (identity: string, root: string = memberStoreRoot()): string => join(dirFor(identity, root), GEMINI_REVOKED_FILE);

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
  if (!nonEmpty(g.accessToken) || !nonEmpty(g.refreshToken) || typeof g.expiresAt !== "number" || !nonEmpty(g.projectId)) return undefined;
  const tier = typeof g.tier === "object" && g.tier !== null ? (g.tier as { id?: unknown; name?: unknown }) : undefined;
  return {
    accessToken: g.accessToken,
    refreshToken: g.refreshToken,
    expiresAt: g.expiresAt,
    projectId: g.projectId,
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
  return withOauthRefreshLock(dirFor(identity, root), async () => {
    const grant = await readGeminiGrant(identity, root);
    if (!grant) throw new GeminiLoginError("no_login", `no Google One AI login is stored for identity "${identity}"; sign in from the console`);
    if (await readGeminiRevoked(identity, root)) throw new GeminiLoginError("login_dead", `the Google One AI login of identity "${identity}" is dead (${geminiFingerprint(grant.refreshToken)}); sign in again from the console`);
    const renewedByOther = opts.rejectedAccessToken !== undefined && grant.accessToken !== opts.rejectedAccessToken;
    if (renewedByOther && grant.expiresAt - now() > 0) return grant;
    if (!opts.force && opts.rejectedAccessToken === undefined && usable(grant)) return grant;
    const client = opts.client ?? (await loadGeminiClient());
    try {
      const fresh = await refreshAccessToken(client, grant.refreshToken, { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}), now });
      const next: GeminiGrant = { ...grant, accessToken: fresh.accessToken, expiresAt: fresh.expiresAt, refreshedAt: now(), ...(fresh.refreshToken ? { refreshToken: fresh.refreshToken } : {}) };
      await writeGeminiGrant(identity, next, root);
      return next;
    } catch (err) {
      if (err instanceof GeminiLoginError && err.code === "invalid_grant") {
        await writeGeminiRevoked(identity, grant.refreshToken, "invalid_grant", () => new Date(now()), root).catch(() => undefined);
        throw new GeminiLoginError("invalid_grant", `Google rejected the saved login of identity "${identity}" (invalid_grant, ${geminiFingerprint(grant.refreshToken)}): sign in again from the console`, err.httpStatus);
      }
      throw err;
    }
  });
}

export type GeminiLoginState = "ok" | "expiring" | "needs_signin";

export interface GeminiLoginStatus {
  identity: string;
  state: GeminiLoginState;
  /** ISO time the access token expires (it renews itself, so this is information, not a deadline). */
  expiresAt: string;
  fingerprint: string;
  projectId: string;
  tier?: { id?: string; name?: string };
  email?: string;
  revoked?: GeminiRevoked;
}

/** Status of one stored login for the console, without any network call or token. */
export async function geminiLoginStatus(identity: string, root: string = memberStoreRoot(), now: number = Date.now()): Promise<GeminiLoginStatus | undefined> {
  const grant = await readGeminiGrant(identity, root);
  if (!grant) return undefined;
  const revoked = await readGeminiRevoked(identity, root);
  // A token already past its expiry with no renewal for a long time means the keep-alive is not running.
  const state: GeminiLoginState = revoked ? "needs_signin" : grant.expiresAt - now < 0 ? "expiring" : "ok";
  return {
    identity,
    state,
    expiresAt: new Date(grant.expiresAt).toISOString(),
    fingerprint: geminiFingerprint(grant.refreshToken),
    projectId: grant.projectId,
    ...(grant.tier ? { tier: grant.tier } : {}),
    ...(grant.email ? { email: grant.email } : {}),
    ...(revoked ? { revoked } : {}),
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
