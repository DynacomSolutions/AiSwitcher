import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { aisConfigDir } from "../shared/ais-home.ts";

/**
 * Google One AI (Antigravity) sign-in for the gateway provider "gemini".
 *
 * Route (docs/agents/provider-first.md, "Google One AI (Antigravity)"): the Antigravity desktop OAuth client, authorisation
 * code with PKCE S256, redirect http://localhost:51121/oauth-callback. Nothing listens there. The owner opens the URL, approves,
 * and pastes the address the browser lands on (or the bare code) into the console. Using this route is the owner's choice and
 * is against Google's terms; a 403 TOS_VIOLATION or 412 at loadCodeAssist is a hard stop that the console shows as it is.
 *
 * The client id and secret are public installed-app values, but they are NOT in this repository: the deployment supplies them
 * (AIS_GEMINI_OAUTH_CLIENT_ID and AIS_GEMINI_OAUTH_CLIENT_SECRET, or `~/.ais/config/gemini-oauth.json`). No function here logs
 * or returns the secret, a token, a code or a verifier in a message. Every network call takes an injectable fetch.
 */

export const GEMINI_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GEMINI_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GEMINI_USERINFO_URL = "https://www.googleapis.com/oauth2/v1/userinfo?alt=json";
export const ANTIGRAVITY_REDIRECT_URI = "http://localhost:51121/oauth-callback";
export const GEMINI_ULTRA_REDIRECT_URI = "http://localhost:51121/oauth2callback";
export const GEMINI_ULTRA_REQUIRED_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";
export const GEMINI_ULTRA_SCOPES: readonly string[] = [
  "openid",
  "email",
  "profile",
  GEMINI_ULTRA_REQUIRED_SCOPE,
];
export type GeminiRoute = "antigravity" | "google-ai-plan";
export const ANTIGRAVITY_SCOPES: readonly string[] = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "openid",
  "https://www.googleapis.com/auth/aicode",
];
/** Code Assist hosts in the order the Antigravity tools probe them: daily first. */
export const CODE_ASSIST_HOSTS: readonly string[] = ["https://daily-cloudcode-pa.googleapis.com", "https://cloudcode-pa.googleapis.com"];
export const GEMINI_HTTP_TIMEOUT_MS = 15_000;
/**
 * The one User-Agent of every call to the Antigravity backend (generation, model list, quota summary, loadCodeAssist). Proved live on
 * 29 Nov 2026 with one token, one project and one host: `antigravity/1.0` and `antigravity` answered 200; `GeminiCLI/0.67.0`,
 * `google-api-nodejs-client/9.15.1`, `node`, `bun` and `Antigravity/2.0.0 linux/amd64` answered 403 VALIDATION_REQUIRED. Google refuses
 * by client identity, so no other string may go out. The gateway picks the string for each kind of call (`src/gateway/gemini-ua.ts`). AIS_GATEWAY_GEMINI_USER_AGENT can replace it (gateway calls).
 */
export const ANTIGRAVITY_USER_AGENT = "antigravity/1.0";
/**
 * The real client identity of the Antigravity CLI (`agy` 1.5.20), as it sends it to `cloudcode-pa` for `fetchAvailableModels`,
 * `retrieveUserQuotaSummary`, `loadCodeAssist` and every other call (captured 30 Nov 2026 from the real binary in a sandbox against a local
 * capture endpoint with synthetic credentials; see `docs/agents/gateway.md`, "The real client identity"): this `User-Agent`, `Bearer`
 * token, `Content-Type: application/json`, `Accept-Encoding: gzip`, and the bodies `{"project"}` (list, summary) and
 * `{"metadata":{"ideType":"ANTIGRAVITY"}}` (loadCodeAssist). `cl` is the build changelist of the release, `auth_method=consumer` is the
 * account kind. The gateway sends it for the model list only; the quota summary and generation use `antigravity/1.0` (`src/gateway/gemini-ua.ts`).
 */
export const ANTIGRAVITY_CLIENT_USER_AGENT = "antigravity/cli/1.5.20 (aidev_client; os_type=linux; arch=amd64; cl=1031873201; auth_method=consumer)";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Stable reason codes. The console shows `message`; callers branch on `code`. */
export type GeminiErrorCode =
  | "client_unconfigured"
  | "unknown_identity"
  | "flow_conflict"
  | "unknown_flow"
  | "flow_ended"
  | "invalid_paste"
  | "state_mismatch"
  | "denied"
  | "missing_code"
  | "expired_flow"
  | "expired_code"
  | "invalid_grant"
  | "exchange_failed"
  | "no_refresh_token"
  | "tos_violation"
  | "precondition_failed"
  | "project_missing"
  | "unreachable"
  | "login_dead"
  | "no_login"
  | "store_failed";

export class GeminiLoginError extends Error {
  constructor(readonly code: GeminiErrorCode, message: string, readonly httpStatus?: number) {
    super(message);
    this.name = "GeminiLoginError";
  }
}

/** True for Google's hard block of the account (403 TOS_VIOLATION or 412): the account is suspended or refused, so no call helps. */
export const isGoogleBlock = (err: unknown): err is GeminiLoginError => err instanceof GeminiLoginError && (err.code === "tos_violation" || err.code === "precondition_failed");

/** True when only a new sign-in helps (the refresh grant is dead). */
export const needsSignIn = (err: unknown): boolean => err instanceof GeminiLoginError && (err.code === "invalid_grant" || err.code === "login_dead");

export interface GeminiClient {
  clientId: string;
  clientSecret: string;
}

export const GEMINI_CLIENT_ID_ENV = "AIS_GEMINI_OAUTH_CLIENT_ID";
export const GEMINI_CLIENT_SECRET_ENV = "AIS_GEMINI_OAUTH_CLIENT_SECRET";
export const geminiClientConfigPath = (home?: string): string => join(aisConfigDir(home), "gemini-oauth.json");

export const GEMINI_ULTRA_CLIENT_ID_ENV = "AIS_GEMINI_ULTRA_OAUTH_CLIENT_ID";
export const GEMINI_ULTRA_CLIENT_SECRET_ENV = "AIS_GEMINI_ULTRA_OAUTH_CLIENT_SECRET";
export const geminiUltraClientConfigPath = (home?: string): string => join(aisConfigDir(home), "gemini-ultra-oauth.json");

async function loadOAuthClient(
  idEnv: string,
  secretEnv: string,
  label: string,
  env: Record<string, string | undefined>,
  configPath: string,
): Promise<GeminiClient> {
  const id = env[idEnv]?.trim();
  const secret = env[secretEnv]?.trim();
  if (id && secret) return { clientId: id, clientSecret: secret };
  try {
    const parsed = JSON.parse(await readFile(configPath, "utf8")) as { clientId?: unknown; clientSecret?: unknown };
    if (typeof parsed.clientId === "string" && parsed.clientId.trim() && typeof parsed.clientSecret === "string" && parsed.clientSecret.trim()) {
      return { clientId: parsed.clientId.trim(), clientSecret: parsed.clientSecret.trim() };
    }
  } catch {
    // Falls through to the error below.
  }
  throw new GeminiLoginError("client_unconfigured", `the ${label} OAuth client is not configured: set ${idEnv} and ${secretEnv} on this process, or write ${configPath}`);
}

/** The OAuth client from the environment, else the machine-local config file. Throws client_unconfigured without naming a value. */
export async function loadGeminiClient(env: Record<string, string | undefined> = process.env, configPath: string = geminiClientConfigPath()): Promise<GeminiClient> {
  return loadOAuthClient(GEMINI_CLIENT_ID_ENV, GEMINI_CLIENT_SECRET_ENV, "Google One AI", env, configPath);
}

/** The Google AI Ultra OAuth client from the environment, else the machine-local config file. Throws client_unconfigured without naming a value. */
export async function loadGeminiUltraClient(env: Record<string, string | undefined> = process.env, configPath: string = geminiUltraClientConfigPath()): Promise<GeminiClient> {
  return loadOAuthClient(GEMINI_ULTRA_CLIENT_ID_ENV, GEMINI_ULTRA_CLIENT_SECRET_ENV, "Google AI Ultra", env, configPath);
}

/* ---------------------------------- PKCE ---------------------------------- */

export interface Pkce {
  verifier: string;
  challenge: string;
  state: string;
}

export function generatePkce(random: (n: number) => Buffer = randomBytes): Pkce {
  const verifier = random(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge, state: random(24).toString("base64url") };
}

export function buildAuthorizeUrl(clientId: string, pkce: Pick<Pkce, "challenge" | "state">, redirectUri: string = ANTIGRAVITY_REDIRECT_URI): string {
  const url = new URL(GEMINI_AUTH_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", ANTIGRAVITY_SCOPES.join(" "));
  url.searchParams.set("code_challenge", pkce.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", pkce.state);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  return url.toString();
}

export function generateNonce(random: (n: number) => Buffer = randomBytes): string {
  return random(24).toString("base64url");
}

export function buildUltraAuthorizeUrl(
  clientId: string,
  pkce: Pick<Pkce, "challenge" | "state">,
  nonce: string,
  redirectUri: string = GEMINI_ULTRA_REDIRECT_URI,
): string {
  const url = new URL(GEMINI_AUTH_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", GEMINI_ULTRA_SCOPES.join(" "));
  url.searchParams.set("code_challenge", pkce.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", pkce.state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  return url.toString();
}

/* ----------------------------- ES256 DPoP --------------------------------- */

export interface DpopJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  d: string;
}

export function isDpopJwk(v: unknown): v is DpopJwk {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const nonEmpty = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0;
  return o.kty === "EC" && o.crv === "P-256" && nonEmpty(o.x) && nonEmpty(o.y) && nonEmpty(o.d);
}

/** Generates one extractable ECDSA P-256 keypair per Google AI Ultra sign-in. */
export async function generateDpopKey(): Promise<DpopJwk> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (!isDpopJwk(jwk)) throw new GeminiLoginError("exchange_failed", "failed to generate a P-256 DPoP keypair");
  return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d };
}

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/**
 * Signs an ES256 DPoP proof JWT for `oauth2.googleapis.com/token`.
 * Never attaches `ath` and never includes the private key component `d` in the header JWK.
 */
export async function signDpopProof(opts: {
  key: DpopJwk;
  url: string;
  jti: string;
  iat: number;
  nonce?: string;
  method?: string;
}): Promise<string> {
  const header = {
    typ: "dpop+jwt",
    alg: "ES256",
    jwk: { kty: opts.key.kty, crv: opts.key.crv, x: opts.key.x, y: opts.key.y },
  };
  const payload = {
    jti: opts.jti,
    htm: opts.method ?? "POST",
    htu: opts.url,
    iat: opts.iat,
    ...(opts.nonce ? { nonce: opts.nonce } : {}),
  };
  const signingInput = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { kty: opts.key.kty, crv: opts.key.crv, x: opts.key.x, y: opts.key.y, d: opts.key.d },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(signingInput));
  return `${signingInput}.${Buffer.from(sig).toString("base64url")}`;
}

/**
 * Reads what the owner pasted: the whole redirect address, or the bare code. A full address must match the redirect origin and
 * path and carry the flow's state exactly once. A bare code has no state to check; the flow is single use and bound to its own
 * verifier, so a code from another attempt fails at the token endpoint. Messages never echo the pasted value.
 */
export function parsePastedCode(raw: string, expectedState: string, redirectUri: string = ANTIGRAVITY_REDIRECT_URI): string {
  const value = raw.trim();
  if (!value) throw new GeminiLoginError("invalid_paste", "paste the address from the browser's address bar, or the code");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new GeminiLoginError("invalid_paste", "the pasted address is not a valid URL; copy the whole address");
    }
    const redirect = new URL(redirectUri);
    if (url.origin !== redirect.origin || url.pathname !== redirect.pathname || url.username || url.password) {
      throw new GeminiLoginError("invalid_paste", `the pasted address must start with ${redirectUri}`);
    }
    if (url.searchParams.has("error")) throw new GeminiLoginError("denied", "Google reported that the sign-in was refused or cancelled; start again");
    const states = url.searchParams.getAll("state");
    if (states.length !== 1 || states[0] !== expectedState) {
      throw new GeminiLoginError("state_mismatch", "the pasted address belongs to a different sign-in attempt (state mismatch); start again and use the new URL");
    }
    const codes = url.searchParams.getAll("code");
    if (codes.length !== 1 || !codes[0]) throw new GeminiLoginError("missing_code", "the pasted address has no authorisation code; copy the whole address");
    return codes[0];
  }
  if (/[\s:?#&\\/]/.test(value)) throw new GeminiLoginError("invalid_paste", "paste the whole address from the browser's address bar, or only the code");
  return value;
}

/* ----------------------------- token endpoint ----------------------------- */

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

interface TokenWire {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
  id_token?: unknown;
  error?: unknown;
  error_description?: unknown;
}

async function postForm(
  fetchImpl: FetchLike,
  url: string,
  body: Record<string, string>,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: TokenWire; headers: Headers }> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", ...(extraHeaders ?? {}) },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(GEMINI_HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new GeminiLoginError("unreachable", timedOut ? "Google's token endpoint did not answer in time" : "Google's token endpoint could not be reached");
  }
  let json: TokenWire = {};
  try {
    json = (await res.json()) as TokenWire;
  } catch {
    // A non-JSON body is reported by status only.
  }
  return { status: res.status, json, headers: res.headers };
}

const oauthCode = (json: TokenWire): string | undefined => (typeof json.error === "string" ? json.error : undefined);

function tokenSet(json: TokenWire, now: number): TokenSet {
  if (typeof json.access_token !== "string" || !json.access_token) throw new GeminiLoginError("exchange_failed", "Google's token endpoint answered without an access token");
  const seconds = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 3600;
  return {
    accessToken: json.access_token,
    ...(typeof json.refresh_token === "string" && json.refresh_token ? { refreshToken: json.refresh_token } : {}),
    expiresAt: now + seconds * 1000,
  };
}

/** Authorisation code to tokens. invalid_grant here means the code was used, expired or belongs to another attempt. */
export async function exchangeAuthorizationCode(client: GeminiClient, code: string, verifier: string, deps: { fetchImpl?: FetchLike; now?: () => number; redirectUri?: string } = {}): Promise<TokenSet> {
  const now = (deps.now ?? Date.now)();
  const { status, json } = await postForm(deps.fetchImpl ?? fetch, GEMINI_TOKEN_URL, {
    grant_type: "authorization_code",
    client_id: client.clientId,
    client_secret: client.clientSecret,
    code,
    code_verifier: verifier,
    redirect_uri: deps.redirectUri ?? ANTIGRAVITY_REDIRECT_URI,
  });
  if (status < 200 || status >= 300) {
    if (oauthCode(json) === "invalid_grant") {
      throw new GeminiLoginError("expired_code", "Google rejected the code: it was already used, it expired, or it came from another sign-in attempt; start again", status);
    }
    throw new GeminiLoginError("exchange_failed", `Google's token endpoint rejected the code (HTTP ${status}${oauthCode(json) ? ` ${oauthCode(json)}` : ""})`, status);
  }
  return tokenSet(json, now);
}

/** Refresh grant. invalid_grant is terminal: the login is dead and only a new sign-in helps. */
export async function refreshAccessToken(client: GeminiClient, refreshToken: string, deps: { fetchImpl?: FetchLike; now?: () => number } = {}): Promise<TokenSet> {
  const now = (deps.now ?? Date.now)();
  const { status, json } = await postForm(deps.fetchImpl ?? fetch, GEMINI_TOKEN_URL, {
    grant_type: "refresh_token",
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: refreshToken,
  });
  if (status < 200 || status >= 300) {
    const code = oauthCode(json);
    if (code === "invalid_grant") throw new GeminiLoginError("invalid_grant", "Google rejected the saved login (invalid_grant): sign in again", status);
    const text = `${code ?? ""} ${typeof json.error_description === "string" ? json.error_description : ""}`;
    if (status === 412 || (status === 403 && /TOS_VIOLATION/i.test(text))) {
      throw new GeminiLoginError(status === 412 ? "precondition_failed" : "tos_violation", `${/suspended/i.test(text) ? "Google has suspended Antigravity access for this account" : status === 412 ? "Google refused the account (FAILED_PRECONDITION)" : "Google blocked the account (TOS_VIOLATION)"}; the login cannot be renewed (HTTP ${status})`, status);
    }
    throw new GeminiLoginError("exchange_failed", `Google's token endpoint rejected the refresh (HTTP ${status}${code ? ` ${code}` : ""})`, status);
  }
  return tokenSet(json, now);
}

export interface UltraTokenSet extends TokenSet {
  dpopNonce?: string;
  email?: string;
  sub?: string;
}

function parseIdTokenClaims(
  idToken: unknown,
  expectedClientId: string,
  expectedNonce: string,
  nowMs: number,
): { email?: string; sub?: string } {
  if (typeof idToken !== "string" || !idToken) {
    throw new GeminiLoginError("exchange_failed", "Google's token endpoint answered without an id_token");
  }
  const parts = idToken.split(".");
  if (parts.length !== 3 || !parts[1]) {
    throw new GeminiLoginError("exchange_failed", "Google returned a malformed id_token");
  }
  let claims: Record<string, unknown>;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not object");
    claims = parsed as Record<string, unknown>;
  } catch {
    throw new GeminiLoginError("exchange_failed", "Google returned an unreadable id_token payload");
  }
  if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") {
    throw new GeminiLoginError("exchange_failed", "Google id_token issuer is not accounts.google.com");
  }
  if (claims.aud !== expectedClientId) {
    throw new GeminiLoginError("exchange_failed", "Google id_token audience does not match the OAuth client");
  }
  if (claims.nonce !== expectedNonce) {
    throw new GeminiLoginError("exchange_failed", "Google id_token nonce does not match this sign-in attempt");
  }
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp * 1000 <= nowMs - 60_000) {
    throw new GeminiLoginError("exchange_failed", "Google id_token is expired");
  }
  const email = typeof claims.email === "string" && claims.email.trim() ? claims.email.trim() : undefined;
  const sub = typeof claims.sub === "string" && claims.sub.trim() ? claims.sub.trim() : undefined;
  return { ...(email ? { email } : {}), ...(sub ? { sub } : {}) };
}

/**
 * Posts a DPoP-bound form request to `oauth2.googleapis.com/token` with up to 2 retries for `use_dpop_nonce`
 * and `invalid_dpop_proof` (clock skew via HTTP `Date` header).
 */
async function postDpopTokenForm(
  fetchImpl: FetchLike,
  body: Record<string, string>,
  dpopKey: DpopJwk,
  opts: {
    initialNonce?: string;
    initialJti?: string;
    now: () => number;
    random: (n: number) => Buffer;
  },
): Promise<{ status: number; json: TokenWire; dpopNonce?: string }> {
  let nonce = opts.initialNonce;
  let iatOverride: number | undefined;
  let adjustedClock = false;
  let lastStatus = 0;
  let lastJson: TokenWire = {};

  for (let attempt = 0; attempt < 3; attempt++) {
    const jti = attempt === 0 && opts.initialJti ? opts.initialJti : opts.random(24).toString("base64url");
    const iat = iatOverride ?? Math.floor(opts.now() / 1000);
    const proof = await signDpopProof({ key: dpopKey, url: GEMINI_TOKEN_URL, jti, iat, ...(nonce ? { nonce } : {}) });
    const res = await postForm(fetchImpl, GEMINI_TOKEN_URL, body, { DPoP: proof });
    const headerNonce = res.headers.get("dpop-nonce")?.trim() || undefined;
    if (headerNonce) nonce = headerNonce;
    lastStatus = res.status;
    lastJson = res.json;

    if (res.status >= 200 && res.status < 300) {
      return { status: res.status, json: res.json, ...(nonce ? { dpopNonce: nonce } : {}) };
    }
    const errCode = oauthCode(res.json);
    if (errCode === "use_dpop_nonce" && headerNonce && attempt < 2) {
      continue;
    }
    if (errCode === "invalid_dpop_proof" && !adjustedClock && attempt < 2) {
      const dateHeader = res.headers.get("date");
      const parsedDate = dateHeader ? Date.parse(dateHeader) : Number.NaN;
      if (Number.isFinite(parsedDate)) {
        iatOverride = Math.floor(parsedDate / 1000);
        adjustedClock = true;
        continue;
      }
    }
    break;
  }
  return { status: lastStatus, json: lastJson, ...(nonce ? { dpopNonce: nonce } : {}) };
}

/**
 * Refresh grant for Google AI Ultra (`google-ai-plan`) with ES256 DPoP proof on `oauth2.googleapis.com/token`.
 * Retries `use_dpop_nonce` and `invalid_dpop_proof` (via HTTP `Date`) up to 2 times and returns the latest `dpopNonce`.
 */
export async function refreshUltraAccessToken(
  client: GeminiClient,
  refreshToken: string,
  dpopKey: DpopJwk,
  dpopNonce?: string,
  deps: { fetchImpl?: FetchLike; now?: () => number; random?: (n: number) => Buffer } = {},
): Promise<UltraTokenSet> {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? randomBytes;
  const { status, json, dpopNonce: latestNonce } = await postDpopTokenForm(
    deps.fetchImpl ?? fetch,
    {
      grant_type: "refresh_token",
      client_id: client.clientId,
      client_secret: client.clientSecret,
      refresh_token: refreshToken,
    },
    dpopKey,
    { ...(dpopNonce ? { initialNonce: dpopNonce } : {}), now, random },
  );
  if (status < 200 || status >= 300) {
    const code = oauthCode(json);
    if (code === "invalid_grant") throw new GeminiLoginError("invalid_grant", "Google rejected the saved login (invalid_grant): sign in again", status);
    const text = `${code ?? ""} ${typeof json.error_description === "string" ? json.error_description : ""}`;
    if (status === 412 || (status === 403 && /TOS_VIOLATION/i.test(text))) {
      throw new GeminiLoginError(status === 412 ? "precondition_failed" : "tos_violation", `${/suspended/i.test(text) ? "Google has suspended Google AI Ultra access for this account" : status === 412 ? "Google refused the account (FAILED_PRECONDITION)" : "Google blocked the account (TOS_VIOLATION)"}; the login cannot be renewed (HTTP ${status})`, status);
    }
    throw new GeminiLoginError("exchange_failed", `Google's token endpoint rejected the refresh (HTTP ${status}${code ? ` ${code}` : ""})`, status);
  }
  return { ...tokenSet(json, now()), ...(latestNonce ? { dpopNonce: latestNonce } : {}) };
}

/**
 * Authorisation code exchange for Google AI Ultra (`google-ai-plan`).
 * Binds `jti = base64url(sha256(code))`, verifies the required scope and `id_token` claims, then runs one immediate
 * `refresh_token` handshake with the same `dpopKey` to capture the initial `dpop-nonce` and prove refresh works.
 */
export async function exchangeUltraAuthorizationCode(
  client: GeminiClient,
  code: string,
  verifier: string,
  redirectUri: string,
  dpopKey: DpopJwk,
  expectedNonce: string,
  deps: { fetchImpl?: FetchLike; now?: () => number; random?: (n: number) => Buffer } = {},
): Promise<UltraTokenSet> {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? randomBytes;
  const codeJti = createHash("sha256").update(code).digest("base64url");
  const { status, json, dpopNonce } = await postDpopTokenForm(
    deps.fetchImpl ?? fetch,
    {
      grant_type: "authorization_code",
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    },
    dpopKey,
    { initialJti: codeJti, now, random },
  );
  if (status < 200 || status >= 300) {
    if (oauthCode(json) === "invalid_grant") {
      throw new GeminiLoginError("expired_code", "Google rejected the code: it was already used, it expired, or it came from another sign-in attempt; start again", status);
    }
    throw new GeminiLoginError("exchange_failed", `Google's token endpoint rejected the code (HTTP ${status}${oauthCode(json) ? ` ${oauthCode(json)}` : ""})`, status);
  }
  const scopes = typeof json.scope === "string" ? json.scope.trim().split(/\s+/) : [];
  if (!scopes.includes(GEMINI_ULTRA_REQUIRED_SCOPE)) {
    throw new GeminiLoginError("exchange_failed", "Google did not grant the generative-language.peruserquota scope; sign in again and approve all requested permissions");
  }
  const identity = parseIdTokenClaims(json.id_token, client.clientId, expectedNonce, now());
  const initial = tokenSet(json, now());
  if (!initial.refreshToken) {
    throw new GeminiLoginError("no_refresh_token", "Google returned no refresh token; remove this app's access in the Google account permissions page and sign in again");
  }
  const refreshed = await refreshUltraAccessToken(client, initial.refreshToken, dpopKey, dpopNonce, deps);
  return {
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken ?? initial.refreshToken,
    expiresAt: refreshed.expiresAt,
    ...(refreshed.dpopNonce ?? dpopNonce ? { dpopNonce: refreshed.dpopNonce ?? dpopNonce } : {}),
    ...(identity.email ? { email: identity.email } : {}),
    ...(identity.sub ? { sub: identity.sub } : {}),
  };
}

/** The signed-in account's email, best effort (a failure gives undefined). */
export async function fetchAccountEmail(accessToken: string, fetchImpl: FetchLike = fetch): Promise<string | undefined> {
  try {
    const res = await fetchImpl(GEMINI_USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}`, "User-Agent": ANTIGRAVITY_USER_AGENT }, signal: AbortSignal.timeout(GEMINI_HTTP_TIMEOUT_MS) });
    if (!res.ok) return undefined;
    const email = ((await res.json()) as { email?: unknown }).email;
    return typeof email === "string" && email ? email : undefined;
  } catch {
    return undefined;
  }
}

/* ------------------------------ loadCodeAssist ----------------------------- */

export interface CodeAssistInfo {
  projectId: string;
  tier?: { id?: string; name?: string };
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** Reads loadCodeAssist's answer: `cloudaicompanionProject` is a string or `{ id }`; the tier is the paid tier, else the current one. */
export function parseLoadCodeAssist(body: unknown): CodeAssistInfo | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const o = body as Record<string, unknown>;
  const project = o.cloudaicompanionProject;
  const projectId = str(project) ?? (typeof project === "object" && project !== null ? str((project as { id?: unknown }).id) : undefined);
  if (!projectId) return undefined;
  const tierOf = (v: unknown): { id?: string; name?: string } | undefined => {
    if (typeof v !== "object" || v === null) return undefined;
    const id = str((v as { id?: unknown }).id);
    const name = str((v as { name?: unknown }).name);
    return id || name ? { ...(id ? { id } : {}), ...(name ? { name } : {}) } : undefined;
  };
  const tier = tierOf(o.paidTier) ?? tierOf(o.currentTier);
  return { projectId, ...(tier ? { tier } : {}) };
}

/**
 * POST /v1internal:loadCodeAssist {"metadata":{"ideType":"ANTIGRAVITY"}}: the project the account's Code Assist calls run under.
 * Hosts are tried in order. 403 TOS_VIOLATION and 412 are hard stops (the account is blocked or suspended): no other host is
 * tried, and the error carries a fixed summary with the HTTP status (the answer body is read only to tell a suspension from a
 * block, and is never copied into the message).
 */
export async function loadCodeAssist(accessToken: string, deps: { fetchImpl?: FetchLike; hosts?: readonly string[] } = {}): Promise<CodeAssistInfo> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let last: GeminiLoginError | undefined;
  for (const host of deps.hosts ?? CODE_ASSIST_HOSTS) {
    let res: Response;
    try {
      res = await fetchImpl(`${host}/v1internal:loadCodeAssist`, {
        method: "POST",
        headers: { "User-Agent": ANTIGRAVITY_USER_AGENT, Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
        signal: AbortSignal.timeout(GEMINI_HTTP_TIMEOUT_MS),
      });
    } catch {
      last = new GeminiLoginError("unreachable", "the Google Code Assist service could not be reached");
      continue;
    }
    const text = await res.text().catch(() => "");
    if (res.status === 412 || (res.status === 403 && /TOS_VIOLATION/i.test(text))) {
      const detail = /suspended/i.test(text) ? "Google has suspended Antigravity access for this account" : res.status === 412 ? "Google refused the account (FAILED_PRECONDITION)" : "Google blocked the account (TOS_VIOLATION)";
      throw new GeminiLoginError(res.status === 412 ? "precondition_failed" : "tos_violation", `${detail}; the sign-in cannot be used (HTTP ${res.status})`, res.status);
    }
    if (!res.ok) {
      last = new GeminiLoginError("exchange_failed", `loadCodeAssist answered HTTP ${res.status}`, res.status);
      continue;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      last = new GeminiLoginError("exchange_failed", "loadCodeAssist answered with a body that is not JSON");
      continue;
    }
    const info = parseLoadCodeAssist(body);
    if (info) return info;
    last = new GeminiLoginError("project_missing", "Google returned no Code Assist project for this account; it may not hold a Google One AI plan");
  }
  throw last ?? new GeminiLoginError("unreachable", "the Google Code Assist service could not be reached");
}
