import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withOauthRefreshLock } from "./claude-swap-lock.ts";
import { isGatewayAccessToken } from "./claude-gateway-entry.ts";
import { isGatewayManagedHere } from "./gateway-managed.ts";
import {
  CLAUDE_CONFIG,
  CODEX_CONFIG,
  GROK_CONFIG,
  KIMI_CONFIG,
  PI_CONFIG,
} from "./tool-configs.ts";
import { expandPath } from "./match.ts";
import { isRetired } from "./retired.ts";
import { findIdentityByNameOrAlias, loadIdentitiesFile } from "./store.ts";
import type { Identity } from "./types.ts";

/**
 * ONE credential per (identity, provider): the AIS model, generalised
 * beyond kimi (see src/cli/limits/kimi-store.ts for the original law).
 * The native CLIs (claude, codex, grok, kimi) each keep the account's OAuth
 * grant in their own private store, and pi holds an imported copy of the
 * same grant in its auth.json. Left independent, TWO tools refresh ONE
 * grant: whichever refreshes first rotates the refresh token out from
 * under the other copy, whose next refresh then fails; on providers
 * with reuse detection it can even revoke the whole grant and force a
 * re-login of the account everywhere. Observed live 2026-09-12: 8 of 9
 * paired accounts held diverged refresh tokens, pi's copies 10-24 days
 * staler.
 *
 * The reconcile is the coordinated-access boundary AIS actually owns (pi's
 * internal refresh is not hookable): compare every copy of an account,
 * adopt the FRESHEST, and rewrite the staler stores in each store's own
 * shape (units, field names, wrapping). Copies converge instead of racing;
 * pi's entries become live projections of the native stores, not forks.
 */

/** Canonical OAuth grant: all times in SECONDS since the epoch. */
export interface OAuthGrant {
  access_token: string;
  refresh_token?: string;
  /** When the access token expires (seconds). */
  expires_at?: number;
  /** When this copy was minted by a refresh (seconds), from the access
   * token's JWT iat or the store's own refresh timestamp. Primary recency
   * signal where both stores can supply it (codex, xai); the kimi law's
   * expires_at comparison stays the signal where only expiries exist
   * (anthropic, kimi). */
  minted_at?: number;
  /** Granted OAuth scopes returned by the token endpoint, when present. */
  scopes?: string[];
}

interface StoreCopy {
  side: "native" | "pi";
  path: string;
  grant: OAuthGrant;
  /** grok's multi-account map: the entry this copy was read from. */
  entryKey?: string;
  /** grok only: the raw account entry (carries the account's oidc_issuer /
   * oidc_client_id, which the xai refresher needs for OIDC discovery). */
  rawEntry?: Record<string, unknown>;
}

/** sha256 prefix (8 hex chars) of the credential that identifies the grant
 * (the refresh token when present, else the access token). NEVER the token
 * itself: fingerprints exist to compare copies, never to display. */
export function grantFingerprint(grant: Pick<OAuthGrant, "refresh_token" | "access_token">): string {
  const basis = grant.refresh_token?.trim() || grant.access_token;
  return createHash("sha256").update(basis).digest("hex").slice(0, 8);
}

function recency(grant: OAuthGrant): number {
  return grant.minted_at ?? grant.expires_at ?? -1;
}

/** Decodes a JWT's payload segment (the middle dot-separated part) into a
 * claims object. Restores base64url to standard padded base64 first, so
 * every payload alignment decodes identically on every runtime (a bare
 * "base64url" decode is the fragile part: runtimes have differed on
 * unpadded/URL-safe input). Returns undefined on ANY failure: an
 * undecodable token says nothing about expiry, and callers must fall back
 * to the store's other expiry signals. */
export function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  try {
    const segment = token.split(".")[1];
    if (!segment) return undefined;
    const base64 = segment.replaceAll("-", "+").replaceAll("_", "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const decoded: unknown = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return undefined;
    return decoded as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Decodes ONLY the iat/exp claims of a JWT access token. Returns {} for
 * opaque tokens (claude's) or malformed input; claims are timestamps,
 * never secrets. */
function jwtTimestamps(token: string): { iat?: number; exp?: number } {
  const claims = decodeJwtPayload(token);
  if (!claims) return {};
  return {
    ...(typeof claims.iat === "number" ? { iat: claims.iat } : {}),
    ...(typeof claims.exp === "number" ? { exp: claims.exp } : {}),
  };
}

/** The exp claim of a JWT access token in unix seconds, or undefined for
 * opaque/malformed tokens. Used by the refreshers when a provider's token
 * response carries no expires_in. */
export function jwtExpSeconds(token: string): number | undefined {
  return jwtTimestamps(token).exp;
}

function secondsFromMs(value: number): number {
  return value < 10_000_000_000 ? value : Math.floor(value / 1000);
}

/** Out-parameter for store reads: set when a store existed but could not be read (EACCES, EIO, torn JSON). */
interface ReadProbe {
  failed: boolean;
  /** Files whose read failed (when the reader knew the path). */
  paths: Set<string>;
}
const readProbe = new AsyncLocalStorage<ReadProbe>();

/**
 * Runs `fn` and reports whether any native-store read inside it failed for a reason other than "file absent".
 * Behaviour of the readers themselves is unchanged (they still answer "no copy"); callers that must tell
 * "logged out" from "could not read" use this.
 */
export async function withReadErrorProbe<T>(fn: () => Promise<T>): Promise<{ value: T; readFailed: boolean; failedPaths: string[] }> {
  const probe: ReadProbe = { failed: false, paths: new Set() };
  const value = await readProbe.run(probe, fn);
  return { value, readFailed: probe.failed, failedPaths: [...probe.paths] };
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch (err) {
    // Unreadable or absent store: the reconcile sees "no copy", same as the
    // kimi-store readers. A store that exists but fails to read is recorded for probing callers.
    recordReadFailure(err, path);
  }
  return undefined;
}

/** Marks the active read probe (if any) failed unless the error is plain
 * "file absent". Shared with the kimi store readers so every store layer
 * reports a torn or unreadable credentials file the same way. */
export function recordReadFailure(err: unknown, path?: string): void {
  if ((err as { code?: unknown } | null)?.code === "ENOENT") return;
  const probe = readProbe.getStore();
  if (!probe) return;
  probe.failed = true;
  if (path !== undefined) probe.paths.add(path);
}

/** Atomic rewrite, mode 0600, temp file + rename in the destination
 * directory (the kimi-store pattern; a crash mid-write can never truncate
 * a credentials file). */
async function writeJsonAtomic(path: string, value: Record<string, unknown>): Promise<void> {
  const temp = `${path}.tmp-${process.pid}`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, path);
}

/** One-time safety net before a store's first rewrite in a run: a 0600
 * byte-for-byte copy the user can restore by hand. */
async function backupOnce(path: string, done: Set<string>): Promise<void> {
  if (done.has(path)) return;
  done.add(path);
  try {
    await writeFile(`${path}.ais-bak`, await readFile(path), { mode: 0o600 });
  } catch {
    // No backup is better than aborting the heal: the write itself stays
    // atomic, the backup only guards against a bad freshest pick.
  }
}

function usableToken(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/* ------------------------------------------------------------------ */
/* Per-store readers/writers. Every read yields the canonical grant or */
/* undefined (no usable copy); every write preserves unknown keys and  */
/* maps the token fields into the store's own shape.                   */
/* ------------------------------------------------------------------ */

interface NativeAnthropicFile {
  claudeAiOauth?: Record<string, unknown>;
  [key: string]: unknown;
}

async function readNativeAnthropic(path: string): Promise<StoreCopy | undefined> {
  const raw = (await readJson(path)) as NativeAnthropicFile | undefined;
  const auth = raw?.claudeAiOauth;
  if (!auth || !usableToken(auth.accessToken)) return undefined;
  // The gateway entry of a gateway-routed identity is an app token, not a login: it is never a grant to reconcile or refresh.
  if (isGatewayAccessToken(auth.accessToken)) {
    // A pure entry has no refresh token. One that still carries a refresh token is a damaged member store: an older build
    // converged the gateway entry over a real login. The refresh token is the only live part, so keep it and report the
    // access token as long expired: it loses every freshest-copy comparison and is never sent upstream or written elsewhere.
    if (!usableToken(auth.refreshToken)) return undefined;
    return { side: "native", path, grant: { access_token: auth.accessToken, refresh_token: auth.refreshToken, expires_at: 0 }, rawEntry: auth };
  }
  const scopes = Array.isArray(auth.scopes)
    ? auth.scopes.filter((s): s is string => typeof s === "string" && s.trim() !== "").map((s) => s.trim())
    : undefined;
  return {
    side: "native",
    path,
    grant: {
      access_token: auth.accessToken,
      ...(usableToken(auth.refreshToken) ? { refresh_token: auth.refreshToken } : {}),
      ...(typeof auth.expiresAt === "number" ? { expires_at: secondsFromMs(auth.expiresAt) } : {}),
      ...(scopes && scopes.length > 0 ? { scopes } : {}),
    },
    rawEntry: auth,
  };
}

async function writeNativeAnthropic(path: string, grant: OAuthGrant, backups: Set<string>): Promise<void> {
  // The gateway app token belongs to the gateway entry alone (written by writeGatewayEntry); merging it into a login store
  // would log that identity out of every direct session that reads the file.
  if (isGatewayAccessToken(grant.access_token)) throw new Error("refusing to write a gateway app token into a login store");
  const raw = ((await readJson(path)) as NativeAnthropicFile | undefined) ?? {};
  const auth = (raw.claudeAiOauth && typeof raw.claudeAiOauth === "object" ? raw.claudeAiOauth : {}) as Record<string, unknown>;
  await backupOnce(path, backups);
  await writeJsonAtomic(path, {
    ...raw,
    claudeAiOauth: {
      ...auth,
      accessToken: grant.access_token,
      ...(grant.refresh_token ? { refreshToken: grant.refresh_token } : {}),
      // refreshTokenExpiresAt has no counterpart in pi's shape; preserving
      // the old value is conservative (claude re-mints it on its own next
      // refresh).
      ...(grant.expires_at !== undefined ? { expiresAt: grant.expires_at * 1000 } : {}),
      ...(grant.scopes && grant.scopes.length > 0 ? { scopes: [...grant.scopes] } : {}),
    },
  });
}

export async function readPiEntry(path: string, provider: string): Promise<StoreCopy | undefined> {
  const raw = await readJson(path);
  const entry = raw?.[provider] as { type?: unknown; access?: unknown; refresh?: unknown; expires?: unknown } | undefined;
  if (entry?.type !== "oauth" || !usableToken(entry.access)) return undefined;
  const jwt = jwtTimestamps(entry.access);
  return {
    side: "pi",
    path,
    grant: {
      access_token: entry.access,
      ...(usableToken(entry.refresh) ? { refresh_token: entry.refresh } : {}),
      ...(typeof entry.expires === "number" ? { expires_at: secondsFromMs(entry.expires) } : {}),
      ...(jwt.iat !== undefined ? { minted_at: jwt.iat } : {}),
    },
  };
}

/** auth.json holds every provider, so the read-modify-write is serialised per pi dir
 * (the LAST lock taken, after any tool lock) or concurrent refreshes would revert each other. */
export async function writePiEntry(path: string, provider: string, grant: OAuthGrant, backups: Set<string>): Promise<void> {
  await withOauthRefreshLock(dirname(path), () => writePiEntryUnlocked(path, provider, grant, backups));
}

async function writePiEntryUnlocked(path: string, provider: string, grant: OAuthGrant, backups: Set<string>): Promise<void> {
  const raw = (await readJson(path)) ?? {};
  const entry = (raw[provider] && typeof raw[provider] === "object" ? (raw[provider] as Record<string, unknown>) : {});
  await backupOnce(path, backups);
  await writeJsonAtomic(path, {
    ...raw,
    [provider]: {
      ...entry,
      type: "oauth",
      access: grant.access_token,
      ...(grant.refresh_token ? { refresh: grant.refresh_token } : {}),
      ...(grant.expires_at !== undefined ? { expires: grant.expires_at * 1000 } : {}),
    },
  });
}

interface NativeCodexFile {
  tokens?: Record<string, unknown>;
  last_refresh?: unknown;
  [key: string]: unknown;
}

async function readNativeCodex(path: string): Promise<StoreCopy | undefined> {
  const raw = (await readJson(path)) as NativeCodexFile | undefined;
  const tokens = raw?.tokens;
  if (!tokens || !usableToken(tokens.access_token)) return undefined;
  const jwt = jwtTimestamps(tokens.access_token);
  const lastRefresh = typeof raw.last_refresh === "string" ? Date.parse(raw.last_refresh) / 1000 : NaN;
  return {
    side: "native",
    path,
    grant: {
      access_token: tokens.access_token,
      ...(usableToken(tokens.refresh_token) ? { refresh_token: tokens.refresh_token } : {}),
      ...(jwt.exp !== undefined ? { expires_at: jwt.exp } : {}),
      ...(jwt.iat !== undefined || Number.isFinite(lastRefresh)
        ? { minted_at: jwt.iat ?? lastRefresh }
        : {}),
    },
  };
}

async function writeNativeCodex(path: string, grant: OAuthGrant, backups: Set<string>): Promise<void> {
  const existing = (await readJson(path)) as NativeCodexFile | undefined;
  // Present but unparsable (e.g. read mid-truncate): rebuilding from {} would drop id_token/account_id.
  if (!existing && (await readFile(path, "utf8").then(() => true, () => false))) throw new Error(`${path} is present but unparsable; refusing to rewrite it`);
  const raw = existing ?? {};
  const tokens = (raw.tokens && typeof raw.tokens === "object" ? raw.tokens : {}) as Record<string, unknown>;
  await backupOnce(path, backups);
  await writeJsonAtomic(path, {
    ...raw,
    tokens: {
      ...tokens,
      access_token: grant.access_token,
      ...(grant.refresh_token ? { refresh_token: grant.refresh_token } : {}),
    },
    // Keep codex's own bookkeeping truthful about whose refresh won.
    ...(grant.minted_at !== undefined ? { last_refresh: new Date(grant.minted_at * 1000).toISOString() } : {}),
  });
}

/** The grok store holds one entry per account (keyed by issuer + principal).
 * The account of interest is the entry matching the counterpart copy's
 * fingerprint; with no counterpart to match, the freshest expires_at wins
 * (the same selection pi-auth's importer makes). */
function grokEntryKey(raw: Record<string, unknown>, matchFingerprint?: string): string | undefined {
  let freshest: { key: string; at: number } | undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    if (!usableToken(entry.refresh_token)) continue;
    if (matchFingerprint !== undefined && grantFingerprint({ access_token: String(entry.key ?? ""), refresh_token: entry.refresh_token }) === matchFingerprint) {
      return key;
    }
    const at =
      typeof entry.expires_at === "number"
        ? secondsFromMs(entry.expires_at)
        : typeof entry.expires_at === "string"
          ? Date.parse(entry.expires_at) / 1000
          : -1;
    if (freshest === undefined || at > freshest.at) freshest = { key, at };
  }
  return freshest?.key;
}

export function parseNativeGrokGrant(raw: Record<string, unknown>, matchFingerprint?: string): { entryKey: string; rawEntry: Record<string, unknown>; grant: OAuthGrant } | undefined {
  const key = grokEntryKey(raw, matchFingerprint);
  if (key === undefined) return undefined;
  const entry = raw[key] as Record<string, unknown>;
  if (!usableToken(entry.key)) return undefined;
  const jwt = jwtTimestamps(entry.key);
  const parsedExpiry =
    typeof entry.expires_at === "number"
      ? secondsFromMs(entry.expires_at)
      : typeof entry.expires_at === "string"
        ? Date.parse(entry.expires_at) / 1000
        : NaN;
  return {
    entryKey: key,
    rawEntry: entry,
    grant: {
      access_token: entry.key,
      ...(usableToken(entry.refresh_token) ? { refresh_token: entry.refresh_token } : {}),
      ...(Number.isFinite(parsedExpiry) ? { expires_at: parsedExpiry } : {}),
      ...(jwt.iat !== undefined ? { minted_at: jwt.iat } : {}),
    },
  };
}

async function readNativeGrok(path: string, matchFingerprint?: string): Promise<StoreCopy | undefined> {
  const raw = await readJson(path);
  if (!raw) return undefined;
  const parsed = parseNativeGrokGrant(raw, matchFingerprint);
  if (!parsed) return undefined;
  return { side: "native", path, ...parsed };
}

async function writeNativeGrok(path: string, entryKey: string, grant: OAuthGrant, backups: Set<string>): Promise<void> {
  const raw = (await readJson(path)) ?? {};
  const entry = (raw[entryKey] && typeof raw[entryKey] === "object" ? (raw[entryKey] as Record<string, unknown>) : {});
  await backupOnce(path, backups);
  await writeJsonAtomic(path, {
    ...raw,
    // Sibling account entries are preserved untouched.
    [entryKey]: {
      ...entry,
      key: grant.access_token,
      ...(grant.refresh_token ? { refresh_token: grant.refresh_token } : {}),
      ...(grant.expires_at !== undefined
        ? {
            expires_at:
              typeof entry.expires_at === "string"
                ? new Date(grant.expires_at * 1000).toISOString()
                : grant.expires_at,
          }
        : {}),
    },
  });
}

export function parseNativeKimiGrant(raw: Record<string, unknown>): OAuthGrant | undefined {
  if (!usableToken(raw.access_token)) return undefined;
  return {
    access_token: raw.access_token,
    ...(usableToken(raw.refresh_token) ? { refresh_token: raw.refresh_token } : {}),
    ...(typeof raw.expires_at === "number" ? { expires_at: raw.expires_at } : {}),
  };
}

/** True when an OAuth grant is not known-dead (unexpired access token, or carries a refresh token). */
export function isUsableOAuthGrant(grant: OAuthGrant, nowMs: number = Date.now()): boolean {
  if (grant.refresh_token) return true;
  if (grant.expires_at !== undefined && grant.expires_at * 1000 <= nowMs) return false;
  return true;
}

async function readNativeKimi(path: string): Promise<StoreCopy | undefined> {
  const raw = await readJson(path);
  if (!raw) return undefined;
  const grant = parseNativeKimiGrant(raw);
  if (!grant) return undefined;
  return { side: "native", path, grant };
}

async function writeNativeKimi(path: string, grant: OAuthGrant, backups: Set<string>): Promise<void> {
  const raw = (await readJson(path)) ?? {};
  await backupOnce(path, backups);
  await writeJsonAtomic(path, {
    ...raw,
    access_token: grant.access_token,
    ...(grant.refresh_token ? { refresh_token: grant.refresh_token } : {}),
    ...(grant.expires_at !== undefined ? { expires_at: grant.expires_at } : {}),
  });
}

/* ------------------------------------------------------------------ */
/* Pairing: the pi identity's four projected providers against the     */
/* same-named identities in the native registries (the kimi law's      */
/* same-named-identity rule, no flags and no single-registry guesses). */
/* ------------------------------------------------------------------ */

interface ProviderPairing {
  provider: string;
  readNative: () => Promise<StoreCopy | undefined>;
  /** `native` is the copy this run scanned (grok needs its entryKey to
   * rewrite the right account entry: after a rotation the fresh refresh
   * token matches no fingerprint in the native store). */
  writeNative: (native: StoreCopy, grant: OAuthGrant, backups: Set<string>) => Promise<void>;
  readPi: () => Promise<StoreCopy | undefined>;
  writePi: (grant: OAuthGrant, backups: Set<string>) => Promise<void>;
}

async function configDirFor(identitiesJsonPath: string, identityName: string): Promise<string | undefined> {
  try {
    const file = await loadIdentitiesFile(identitiesJsonPath);
    const identity = findIdentityByNameOrAlias(file.identities, identityName);
    // A retired counterpart is not a source or a target: a copy must never
    // restore a retired native credential, or the other way round.
    // A swap pool's file is only a view of its active member, never a pairing source or target.
    return identity && !isRetired(identity) && !identity.swapPool ? expandPath(identity.configDir) : undefined;
  } catch {
    return undefined;
  }
}

/** Registry file overrides, for tests only: the defaults are the real
 * per-tool registries. */
export interface ReconcileRegistryPaths {
  pi?: string;
  claude?: string;
  codex?: string;
  grok?: string;
  kimi?: string;
}

/** The four projected providers and their native counterpart stores for one
 * pi identity. A provider pairs only when the SAME-NAMED identity exists in
 * the native registry (never guess a source). */
async function providerPairings(piIdentity: Identity, paths: ReconcileRegistryPaths = {}): Promise<ProviderPairing[]> {
  if (isRetired(piIdentity) || piIdentity.swapPool) return [];
  const piAuthPath = join(expandPath(piIdentity.configDir), "auth.json");
  const [claudeDir, codexDir, grokDir, kimiDir] = await Promise.all([
    configDirFor(paths.claude ?? CLAUDE_CONFIG.identitiesJsonPath, piIdentity.name),
    configDirFor(paths.codex ?? CODEX_CONFIG.identitiesJsonPath, piIdentity.name),
    configDirFor(paths.grok ?? GROK_CONFIG.identitiesJsonPath, piIdentity.name),
    configDirFor(paths.kimi ?? KIMI_CONFIG.identitiesJsonPath, piIdentity.name),
  ]);
  const pairings: ProviderPairing[] = [];
  // The cluster gateway owns gateway-managed logins: no local copy is reconciled with them.
  if (claudeDir && !(await isGatewayManagedHere("claude", piIdentity.name, paths.claude))) {
    const nativePath = join(claudeDir, ".credentials.json");
    pairings.push({
      provider: "anthropic",
      readNative: () => readNativeAnthropic(nativePath),
      writeNative: (native, grant, backups) => writeNativeAnthropic(native.path, grant, backups),
      readPi: () => readPiEntry(piAuthPath, "anthropic"),
      writePi: (grant, backups) => writePiEntry(piAuthPath, "anthropic", grant, backups),
    });
  }
  if (codexDir && !(await isGatewayManagedHere("codex", piIdentity.name, paths.codex))) {
    const nativePath = join(codexDir, "auth.json");
    pairings.push({
      provider: "openai-codex",
      readNative: () => readNativeCodex(nativePath),
      writeNative: (native, grant, backups) => writeNativeCodex(native.path, grant, backups),
      readPi: () => readPiEntry(piAuthPath, "openai-codex"),
      writePi: (grant, backups) => writePiEntry(piAuthPath, "openai-codex", grant, backups),
    });
  }
  if (grokDir && !(await isGatewayManagedHere("grok", piIdentity.name, paths.grok))) {
    const nativePath = join(grokDir, "auth.json");
    // grok's store holds one entry per account: scan time picks the entry
    // whose refresh token matches pi's copy (same account), falling back to
    // grok's own freshest entry; the write reuses that resolved entry.
    const xaiFingerprint = async (): Promise<string | undefined> => {
      const pi = await readPiEntry(piAuthPath, "xai");
      return pi ? grantFingerprint(pi.grant) : undefined;
    };
    pairings.push({
      provider: "xai",
      readNative: async () => readNativeGrok(nativePath, await xaiFingerprint()),
      writeNative: (native, grant, backups) => {
        if (native.entryKey === undefined) throw new Error("no matching grok account entry to rewrite");
        return writeNativeGrok(native.path, native.entryKey, grant, backups);
      },
      readPi: () => readPiEntry(piAuthPath, "xai"),
      writePi: (grant, backups) => writePiEntry(piAuthPath, "xai", grant, backups),
    });
  }
  if (kimiDir && !(await isGatewayManagedHere("kimi", piIdentity.name, paths.kimi))) {
    const nativePath = join(kimiDir, "credentials", "kimi-code.json");
    pairings.push({
      provider: "kimi-coding",
      readNative: () => readNativeKimi(nativePath),
      writeNative: (native, grant, backups) => writeNativeKimi(native.path, grant, backups),
      readPi: () => readPiEntry(piAuthPath, "kimi-coding"),
      writePi: (grant, backups) => writePiEntry(piAuthPath, "kimi-coding", grant, backups),
    });
  }
  return pairings;
}

export interface OAuthReconcileEntry {
  provider: string;
  nativePath?: string;
  piPath?: string;
  nativeFingerprint?: string;
  piFingerprint?: string;
  /** Minutes the staler copy trails the freshest (absent when neither side
   * carries a comparable timestamp). */
  divergenceMinutes?: number;
  status:
    | "in-sync"
    | "forked"
    | "single-copy"
    | "unreadable"
    | "rewrote-native"
    | "rewrote-pi"
    | "failed";
  /** Which store's copy was adopted when the pair diverged. */
  adoptedFrom?: "native" | "pi";
  detail?: string;
}

export interface OAuthReconcileReport {
  identity: string;
  entries: OAuthReconcileEntry[];
  /** Pairs actually rewritten (0 in read-only mode). */
  healed: number;
}

function minutesBetween(a: OAuthGrant, b: OAuthGrant): number | undefined {
  const fresher = recency(a) >= recency(b) ? a : b;
  const staler = recency(a) >= recency(b) ? b : a;
  const stamp = (grant: OAuthGrant): number | undefined => grant.minted_at ?? grant.expires_at;
  const newest = stamp(fresher);
  const oldest = stamp(staler);
  if (newest === undefined || oldest === undefined) return undefined;
  // Stamps are seconds; minutes = delta / 60.
  return Math.round(((newest - oldest) / 60) * 10) / 10;
}

/** Human drift for reports: minutes under an hour, hours under a day, then
 * days (the fork windows this law heals are measured in days). */
function driftLabel(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.round((minutes / 60) * 10) / 10}h`;
  return `${Math.round((minutes / 1440) * 10) / 10}d`;
}

/** One (native, pi) copy pair's compare-and-heal, shared by the pi-identity
 * sweep (reconcilePiOAuthStores) and the native-side single-provider
 * reconcile (reconcileNativeProviderStores). Never throws: a failing store
 * is reported on the entry, never fatal to the caller. */
async function reconcilePair(
  provider: string,
  io: Pick<ProviderPairing, "readNative" | "writeNative" | "readPi" | "writePi">,
  write: boolean,
  backups: Set<string>,
): Promise<OAuthReconcileEntry> {
  const entry: OAuthReconcileEntry = { provider, status: "unreadable" };
  try {
    const [native, pi] = await Promise.all([io.readNative(), io.readPi()]);
    entry.nativePath = native?.path;
    entry.piPath = pi?.path;
    entry.nativeFingerprint = native ? grantFingerprint(native.grant) : undefined;
    entry.piFingerprint = pi ? grantFingerprint(pi.grant) : undefined;
    if (!native && !pi) {
      entry.status = "unreadable";
      entry.detail = "no copy in either store";
    } else if (!native || !pi) {
      entry.status = "single-copy";
      entry.detail = `only the ${native ? "native" : "pi"} store holds a copy; nothing to reconcile`;
    } else if (entry.nativeFingerprint === entry.piFingerprint) {
      entry.status = "in-sync";
      entry.divergenceMinutes = minutesBetween(native.grant, pi.grant);
    } else {
      entry.status = "forked";
      entry.divergenceMinutes = minutesBetween(native.grant, pi.grant);
      // A damaged store (gateway token beside a refresh token) carries the newest refresh token whatever its expiry says: it is
      // never overwritten from, or copied over, the other store; the owner's refresh repairs it.
      if (isGatewayAccessToken(native.grant.access_token) || isGatewayAccessToken(pi.grant.access_token)) {
        entry.detail = "one copy holds a gateway token beside its refresh token; left untouched until a refresh repairs it";
        return entry;
      }
      const nativeFresher = recency(native.grant) >= recency(pi.grant);
      entry.adoptedFrom = nativeFresher ? "native" : "pi";
      if (write) {
        try {
          if (nativeFresher) {
            await io.writePi(native.grant, backups);
            entry.status = "rewrote-pi";
          } else {
            await io.writeNative(native, pi.grant, backups);
            entry.status = "rewrote-native";
          }
        } catch (error) {
          entry.status = "failed";
          entry.detail = error instanceof Error ? error.message : String(error);
        }
      }
    }
  } catch (error) {
    entry.status = "failed";
    entry.detail = error instanceof Error ? error.message : String(error);
  }
  return entry;
}

/**
 * Reconcile every projected OAuth provider of one pi identity against its
 * native counterpart stores. With `write` (default false) the freshest copy
 * is adopted and the staler store rewritten in its own shape; without it the
 * run only reports (dry-run and the doctor's probe). A failing store is
 * reported, never fatal to the run or the caller: the next reconcile heals
 * it.
 */
export async function reconcilePiOAuthStores(
  piIdentity: Identity,
  options: { write?: boolean; registryPaths?: ReconcileRegistryPaths } = {},
): Promise<OAuthReconcileReport> {
  const write = options.write ?? false;
  const entries: OAuthReconcileEntry[] = [];
  let healed = 0;
  const backups = new Set<string>();
  for (const pairing of await providerPairings(piIdentity, options.registryPaths)) {
    const entry = await reconcilePair(pairing.provider, pairing, write, backups);
    if (entry.status === "rewrote-native" || entry.status === "rewrote-pi") healed += 1;
    entries.push(entry);
  }
  return { identity: piIdentity.name, entries, healed };
}

/** Human-readable reconcile lines (fingerprints and minute deltas only,
 * never token values). */
export function renderOAuthReconcileReport(report: OAuthReconcileReport): string[] {
  const lines: string[] = [];
  for (const entry of report.entries) {
    const copies: string[] = [];
    if (entry.nativeFingerprint !== undefined) copies.push(`native ${entry.nativeFingerprint}`);
    if (entry.piFingerprint !== undefined) copies.push(`pi ${entry.piFingerprint}`);
    const copiesText = copies.length > 0 ? ` (${copies.join(", ")})` : "";
    const drift =
      entry.divergenceMinutes !== undefined && entry.status !== "in-sync"
        ? ` ${driftLabel(entry.divergenceMinutes)} between copies`
        : "";
    switch (entry.status) {
      case "in-sync":
        lines.push(`${entry.provider}: copies in sync${copiesText}`);
        break;
      case "forked":
        lines.push(
          `${entry.provider}: DIVERGED copies${copiesText},${drift} freshest = ${entry.adoptedFrom ?? "?"}; ` +
            "dry run only, rerun with writes to heal",
        );
        break;
      case "rewrote-pi":
        lines.push(`${entry.provider}: healed - adopted ${entry.adoptedFrom} copy into pi's auth.json${copiesText}`);
        break;
      case "rewrote-native":
        lines.push(`${entry.provider}: healed - adopted ${entry.adoptedFrom} copy into the native store${copiesText}`);
        break;
      case "single-copy":
        lines.push(`${entry.provider}: ${entry.detail ?? "single copy"}`);
        break;
      case "unreadable":
        lines.push(`${entry.provider}: no readable copy in either store`);
        break;
      case "failed":
        lines.push(`${entry.provider}: reconcile FAILED: ${entry.detail ?? "unknown error"} (next run retries)`);
        break;
    }
  }
  return lines;
}

/* ------------------------------------------------------------------ */
/* Native-side single-provider surface. The pi sweep above starts from */
/* a pi identity; the OAuth fetchers and refreshers start from a       */
/* NATIVE identity's own store and need one provider's read/write and */
/* a native-vs-pi reconcile for it.                                   */
/* ------------------------------------------------------------------ */

/** The native tools whose OAuth stores this module can read/write. kimi is
 * absent deliberately: its fetcher/refresh path already runs the same law
 * through kimi-store.ts (freshest-wins read + write-through persist), so a
 * second copy of the machinery here would only be a second thing to keep
 * in step. */
export type NativeReconcilableTool = "claude" | "codex" | "grok";

const NATIVE_STORE_RELPATH: Record<NativeReconcilableTool, string> = {
  claude: ".credentials.json",
  codex: join("auth.json"),
  grok: join("auth.json"),
};

/** One store's copy of an account's grant, plus what a rewrite needs. */
export interface ProviderGrantCopy {
  path: string;
  grant: OAuthGrant;
  /** grok's multi-account map: the entry a rewrite must target (resolved
   * BEFORE a rotation — afterwards the fresh refresh token matches no
   * fingerprint in the store). */
  entryKey?: string;
  /** grok only: the raw account entry (oidc_issuer/oidc_client_id for the
   * xai refresher's OIDC discovery). */
  rawEntry?: Record<string, unknown>;
}

export function nativeStorePathFor(tool: NativeReconcilableTool, configDir: string): string {
  return join(expandPath(configDir), NATIVE_STORE_RELPATH[tool]);
}

/** Reads the native store's copy of the account's grant. For grok the store
 * holds one entry per account: `matchFingerprint` (typically the pi
 * counterpart's) pins the right entry, falling back to the store's freshest. */
export async function readProviderGrantCopy(
  tool: NativeReconcilableTool,
  configDir: string,
  matchFingerprint?: string,
): Promise<ProviderGrantCopy | undefined> {
  const path = nativeStorePathFor(tool, configDir);
  const copy = await (tool === "claude"
    ? readNativeAnthropic(path)
    : tool === "codex"
      ? readNativeCodex(path)
      : readNativeGrok(path, matchFingerprint));
  if (!copy) return undefined;
  return { path: copy.path, grant: copy.grant, ...(copy.entryKey !== undefined ? { entryKey: copy.entryKey } : {}), ...(copy.rawEntry !== undefined ? { rawEntry: copy.rawEntry } : {}) };
}

/** Writes a grant into the native store in its own shape (atomic, 0600,
 * one-time backup). grok requires the pre-resolved entryKey. */
export async function writeProviderGrantCopy(
  tool: NativeReconcilableTool,
  configDir: string,
  grant: OAuthGrant,
  options: { entryKey?: string; backups?: Set<string> } = {},
): Promise<void> {
  const path = nativeStorePathFor(tool, configDir);
  const backups = options.backups ?? new Set<string>();
  if (tool === "claude") return writeNativeAnthropic(path, grant, backups);
  if (tool === "codex") return writeNativeCodex(path, grant, backups);
  if (options.entryKey === undefined) throw new Error("no matching grok account entry to rewrite");
  return writeNativeGrok(path, options.entryKey, grant, backups);
}

/**
 * Reconcile ONE native identity's provider store against the same-named pi
 * identity's projected copy — the native-side counterpart of
 * reconcilePiOAuthStores, used reconcile-on-read by the OAuth-backed
 * limits/usage fetchers: cheap when the copies agree (two file reads + a
 * fingerprint compare), a heal (freshest adopted into the staler store)
 * exactly when they have forked. Never throws; a diverged-but-unwritable
 * pair is reported on the entry. */
export async function reconcileNativeProviderStores(
  tool: NativeReconcilableTool,
  identity: Identity,
  options: { write?: boolean; registryPaths?: ReconcileRegistryPaths } = {},
): Promise<OAuthReconcileEntry> {
  const write = options.write ?? false;
  const provider = tool === "claude" ? "anthropic" : tool === "codex" ? "openai-codex" : "xai";
  const nativePath = nativeStorePathFor(tool, identity.configDir);
  if (isRetired(identity)) {
    return { provider, status: "single-copy", nativePath, detail: "identity is retired; nothing to reconcile" };
  }
  if (await isGatewayManagedHere(tool, identity.name, options.registryPaths?.[tool])) {
    return { provider, status: "single-copy", nativePath, detail: "login is owned by the cluster gateway; nothing is reconciled locally" };
  }
  const piDir = await configDirFor(options.registryPaths?.pi ?? PI_CONFIG.identitiesJsonPath, identity.name);
  if (!piDir) {
    return { provider, status: "single-copy", nativePath, detail: "no same-named pi identity; nothing to reconcile" };
  }
  const piAuthPath = join(expandPath(piDir), "auth.json");
  const xaiFingerprint = async (): Promise<string | undefined> => {
    const pi = await readPiEntry(piAuthPath, "xai");
    return pi ? grantFingerprint(pi.grant) : undefined;
  };
  const io: ProviderPairing =
    tool === "grok"
      ? {
          provider,
          readNative: async () => readNativeGrok(nativePath, await xaiFingerprint()),
          writeNative: (native, grant, backups) => {
            if (native.entryKey === undefined) throw new Error("no matching grok account entry to rewrite");
            return writeNativeGrok(native.path, native.entryKey, grant, backups);
          },
          readPi: () => readPiEntry(piAuthPath, "xai"),
          writePi: (grant, backups) => writePiEntry(piAuthPath, "xai", grant, backups),
        }
      : {
          provider,
          readNative: () =>
            tool === "claude" ? readNativeAnthropic(nativePath) : readNativeCodex(nativePath),
          writeNative: (native, grant, backups) =>
            tool === "claude"
              ? writeNativeAnthropic(native.path, grant, backups)
              : writeNativeCodex(native.path, grant, backups),
          readPi: () => readPiEntry(piAuthPath, provider),
          writePi: (grant, backups) => writePiEntry(piAuthPath, provider, grant, backups),
        };
  return reconcilePair(provider, io, write, new Set<string>());
}

/** The pi wrapper's cheap launch self-heal: resolve the launched configDir
 * to a registered pi identity, reconcile its four projected providers, and
 * never let a failure block the launch (one stderr line on a heal, one on
 * an unexpected error, silence when everything is already in sync). */
export async function reconcilePiConfigDirOnLaunch(
  configDir: string,
  deps: { warn?: (message: string) => void } = {},
): Promise<void> {
  const warn = deps.warn ?? ((message: string) => console.error(message));
  try {
    const file = await loadIdentitiesFile(PI_CONFIG.identitiesJsonPath);
    const target = expandPath(configDir);
    const piIdentity = file.identities.find((identity) => expandPath(identity.configDir) === target);
    if (!piIdentity) return;
    const report = await reconcilePiOAuthStores(piIdentity, { write: true });
    const healed = report.entries.filter((entry) => entry.status === "rewrote-native" || entry.status === "rewrote-pi");
    if (healed.length > 0) {
      warn(
        `pi: reconciled diverged OAuth credential copies for ${healed.map((entry) => entry.provider).join(", ")} ` +
          `(freshest copy adopted; see src/identities/oauth-reconcile.ts)`,
      );
    }
  } catch (error) {
    warn(
      `pi: OAuth credential reconcile skipped: ${error instanceof Error ? error.message : String(error)} ` +
        "(continuing; the next launch or `ais auth sync --tool=pi` heals)",
    );
  }
}

/** Single-instance launch self-heal: pi now live-reads credentials from
 * EVERY registered identity's auth.json (the extension resolves namespaced
 * providers straight off those files), so divergence in ANY identity dir
 * affects the one shared instance. Reconcile them all on launch; one stderr
 * line summarising actual heals, one on an unexpected error, silence when
 * everything is already in sync. Never blocks the launch. */
export async function reconcileAllPiIdentitiesOnLaunch(
  deps: { warn?: (message: string) => void } = {},
): Promise<void> {
  const warn = deps.warn ?? ((message: string) => console.error(message));
  try {
    const file = await loadIdentitiesFile(PI_CONFIG.identitiesJsonPath);
    const healedLines: string[] = [];
    for (const identity of file.identities) {
      if (isRetired(identity)) continue;
      try {
        const report = await reconcilePiOAuthStores(identity, { write: true });
        const healed = report.entries.filter(
          (entry) => entry.status === "rewrote-native" || entry.status === "rewrote-pi",
        );
        if (healed.length > 0) {
          healedLines.push(`${identity.name}: ${healed.map((entry) => entry.provider).join(", ")}`);
        }
      } catch {
        // One identity's failure never blocks the launch or the others.
      }
    }
    if (healedLines.length > 0) {
      warn(
        `pi: reconciled diverged OAuth credential copies (${healedLines.join("; ")}) ` +
          `(freshest copy adopted; see src/identities/oauth-reconcile.ts)`,
      );
    }
  } catch (error) {
    warn(
      `pi: OAuth credential reconcile skipped: ${error instanceof Error ? error.message : String(error)} ` +
        "(continuing; the next launch or `ais auth sync --tool=pi` heals)",
    );
  }
}
