import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { memberDir, memberStoreRoot } from "./gateway-members.ts";

/**
 * The stored Grok Build (T3 `cursor` driver) login of one identity, for the gateway provider "grokbuild".
 *
 * One credential per (identity, provider): `<member store>/grokbuild/<identity>/api-key.json` holds `{ apiKey, email?, apiKeyExpiresAtMs? }`.
 * `apiKey` is a Cursor User API key (used directly on `https://api.cursor.com/v1/*` and exchanged at
 * `https://api2.cursor.sh/auth/exchange_user_api_key` for the short-lived JWT access token that ConnectRPC calls require).
 * In gateway mode the file exists as one row of the PostgreSQL credential store (home-relative path
 * `.ais/gateway-members/grokbuild/<identity>/api-key.json`, account `grokbuild/<identity>`, kind `login`).
 * Nothing is written to a host file by the console. Logs and answers carry the fingerprint only.
 */

export const GROKBUILD_PROVIDER = "grokbuild";
export const GROKBUILD_KEY_FILE = "api-key.json";

/** Default TTL when an exchanged token carries no parseable JWT `exp` claim (matches @cursor/sdk). */
export const GROKBUILD_DEFAULT_TOKEN_TTL_MS = 30 * 60_000;

/** A login name is a safe folder name. */
const IDENTITY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const isGrokbuildIdentityName = (name: string): boolean => IDENTITY_NAME.test(name);

/** A Cursor User API key is one printable token: no whitespace or control characters, at most 4096 characters. */
const KEY_MAX = 4096;
export const isGrokbuildApiKey = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= KEY_MAX && /^[\x21-\x7e]+$/.test(v);

export interface GrokbuildKey {
  apiKey: string;
  /** Optional display email returned by Cursor login or provided by the operator. */
  email?: string;
  /** Optional API key expiry timestamp in milliseconds since Unix epoch. */
  apiKeyExpiresAtMs?: number;
  /** Optional cached/pre-exchanged short-lived ConnectRPC access token (tests and fixtures). */
  accessToken?: string;
  /** Optional expiry of `accessToken` in milliseconds since Unix epoch. */
  accessTokenExpiresAtMs?: number;
}

/** First 16 hex digits of the key's sha256: the only way a key appears in logs, markers and the UI. */
export const grokbuildFingerprint = (apiKey: string): string => createHash("sha256").update(apiKey).digest("hex").slice(0, 16);

export function grokbuildKeyPath(identity: string, root: string = memberStoreRoot()): string {
  if (!isGrokbuildIdentityName(identity)) throw new Error("the identity name is not valid");
  return join(memberDir(GROKBUILD_PROVIDER, identity, root), GROKBUILD_KEY_FILE);
}

/** The key file's content for a stored Grok Build login (the row the store holds). */
export function grokbuildKeyContent(key: GrokbuildKey): string {
  const out: Record<string, unknown> = { apiKey: key.apiKey };
  const email = key.email?.trim();
  if (email) out.email = email;
  if (key.apiKeyExpiresAtMs !== undefined && Number.isFinite(key.apiKeyExpiresAtMs)) out.apiKeyExpiresAtMs = Math.floor(key.apiKeyExpiresAtMs);
  return `${JSON.stringify(out, null, 2)}\n`;
}

/** Parses a stored key file. A tombstone (`{}`) or anything malformed is no login (undefined). */
export function parseGrokbuildKey(text: string): GrokbuildKey | undefined {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) return undefined;
  const r = o as Record<string, unknown>;
  if (!isGrokbuildApiKey(r.apiKey)) return undefined;
  const email = typeof r.email === "string" && r.email.trim().length > 0 ? r.email.trim() : undefined;
  const apiKeyExpiresAtMs = typeof r.apiKeyExpiresAtMs === "number" && Number.isFinite(r.apiKeyExpiresAtMs) ? r.apiKeyExpiresAtMs : undefined;
  const accessToken = isGrokbuildApiKey(r.accessToken) ? r.accessToken : undefined;
  const accessTokenExpiresAtMs = typeof r.accessTokenExpiresAtMs === "number" && Number.isFinite(r.accessTokenExpiresAtMs) ? r.accessTokenExpiresAtMs : undefined;
  return {
    apiKey: r.apiKey,
    ...(email !== undefined ? { email } : {}),
    ...(apiKeyExpiresAtMs !== undefined ? { apiKeyExpiresAtMs } : {}),
    ...(accessToken !== undefined ? { accessToken } : {}),
    ...(accessTokenExpiresAtMs !== undefined ? { accessTokenExpiresAtMs } : {}),
  };
}

export async function readGrokbuildKey(identity: string, root: string = memberStoreRoot()): Promise<GrokbuildKey | undefined> {
  try {
    return parseGrokbuildKey(await readFile(grokbuildKeyPath(identity, root), "utf8"));
  } catch {
    return undefined;
  }
}

/** True when the stored API key carries an expiry timestamp at or before `nowMs`. */
export function isGrokbuildKeyExpired(key: GrokbuildKey, nowMs: number = Date.now()): boolean {
  return key.apiKeyExpiresAtMs !== undefined && key.apiKeyExpiresAtMs <= nowMs;
}

/** Parses JWT `exp` (in ms) from an exchanged access token, or falls back to `nowMs + GROKBUILD_DEFAULT_TOKEN_TTL_MS`. */
export function parseGrokbuildJwtExpMs(token: string, nowMs: number = Date.now()): number {
  try {
    const part = token.split(".")[1];
    if (!part) return nowMs + GROKBUILD_DEFAULT_TOKEN_TTL_MS;
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { exp?: unknown };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp) && payload.exp > 0) return payload.exp * 1000;
  } catch {
    // Non-JWT or malformed payload falls back to the default SDK TTL.
  }
  return nowMs + GROKBUILD_DEFAULT_TOKEN_TTL_MS;
}

export class GrokbuildExchangeError extends Error {
  constructor(
    readonly code: "login-dead" | "exchange-failed",
    readonly status?: number,
    message?: string,
  ) {
    super(message ?? `grokbuild token exchange failed (${code})`);
    this.name = "GrokbuildExchangeError";
  }
}

export interface GrokbuildExchangeOptions {
  /** Override the backend base URL (defaults to `https://api2.cursor.sh`). */
  backendBase?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}

/**
 * Trades a Cursor User API key for the short-lived JWT access token that Cursor ConnectRPC endpoints accept.
 * Never logs or returns the API key in error messages.
 */
export async function exchangeGrokbuildApiKey(
  apiKey: string,
  opts: GrokbuildExchangeOptions = {},
): Promise<{ accessToken: string; expiresAtMs: number }> {
  const base = (opts.backendBase ?? "https://api2.cursor.sh").replace(/\/+$/, "");
  const fetchFn = opts.fetchImpl ?? fetch;
  const nowMs = (opts.now ?? Date.now)();
  let res: Response;
  try {
    res = await fetchFn(`${base}/auth/exchange_user_api_key`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "x-cursor-client-type": "sdk",
      },
      body: "{}",
      signal: opts.signal ?? AbortSignal.timeout(10_000),
      redirect: "manual",
    });
  } catch {
    throw new GrokbuildExchangeError("exchange-failed", undefined, "grokbuild token exchange network error");
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => undefined);
    throw new GrokbuildExchangeError("login-dead", res.status, `grokbuild API key rejected with HTTP ${res.status}`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new GrokbuildExchangeError("exchange-failed", res.status, `grokbuild token exchange returned HTTP ${res.status}`);
  }
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    throw new GrokbuildExchangeError("exchange-failed", res.status, "grokbuild token exchange returned invalid JSON");
  }
  const token = typeof parsed === "object" && parsed !== null ? (parsed as { accessToken?: unknown }).accessToken : undefined;
  if (!isGrokbuildApiKey(token)) {
    throw new GrokbuildExchangeError("exchange-failed", res.status, "grokbuild token exchange returned no access token");
  }
  return { accessToken: token, expiresAtMs: parseGrokbuildJwtExpMs(token, nowMs) };
}
