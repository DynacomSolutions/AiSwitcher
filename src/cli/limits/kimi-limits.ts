import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { OAuthRefreshError, unknownKindOfRejection } from "../../identities/oauth-refresh.ts";
import type { Identity } from "../../identities/types.ts";
import { categorizeByMinutes } from "./bucket.ts";
import { fetchWithRetry } from "./http.ts";
import { withOauthRefreshLock } from "../../identities/claude-swap-lock.ts";
import { kimiRefreshContext, persistKimiCredentials, readFreshestKimiCredentials } from "./kimi-store.ts";
import type { LimitCategory, LimitWindow, OverageInfo, FetchedLimitResult } from "./types.ts";
import { formatResetLabel } from "../../shared/limit-times.ts";

const USAGES_URL = "https://api.kimi.com/coding/v1/usages";
const TOKEN_URL = "https://auth.kimi.com/api/oauth/token";
/** kimi-code's public OAuth client id — a well-known public client, NOT a
 * secret (it's embedded in the distributed kimi binary, and tokscale's kimi
 * quota fetcher uses the same value). */
const OAUTH_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098"; // gitleaks:allow
const FETCH_TIMEOUT_MS = 10_000;
export { OAUTH_CLIENT_ID as KIMI_CLIENT_ID, TOKEN_URL as KIMI_TOKEN_URL, FETCH_TIMEOUT_MS as KIMI_FETCH_TIMEOUT_MS };
/** Proactively refresh when the token expires within this many seconds, so a
 * token that is technically still valid but about to die mid-report doesn't
 * turn a live read into a 401 round-trip. */
const EXPIRY_SKEW_SECONDS = 300;

/** The `limits[]` entries' counters and the top-level `usage` block's are
 * numeric STRINGS on the wire (confirmed live 2026-07-17) — never numbers. */
export interface KimiUsageDetailWire {
  limit?: string;
  used?: string;
  remaining?: string;
  resetTime?: string;
}

export interface KimiUsageWindowWire {
  window?: { duration?: number; timeUnit?: string };
  detail?: KimiUsageDetailWire;
}

/** Response shape of `GET https://api.kimi.com/coding/v1/usages`, confirmed
 * live 2026-07-17 against the real account on this machine: `limits[]`
 * carries duration-windowed quotas (the 300-minute one is the 5h session
 * window), while the top-level `usage` block is the weekly quota (resetTime
 * exactly 7 days out). The two are distinct entries in real data — see the
 * defensive dedupe in windowsFromUsagesResponse. */
/**
 * Kimi Code's real "Extra Usage" wallet — an opt-in overage feature (spend
 * real money past the subscription quota instead of waiting for a reset),
 * confirmed to exist from Kimi's own help docs. The wire shape here was
 * NOT confirmed against a live response (both identities on this machine had
 * expired refresh tokens when this was investigated) — it's read directly
 * out of the real `kimi` CLI binary's own bundled parsing logic (`strings`
 * on the compiled binary, same technique this project already uses
 * elsewhere for undocumented env vars), which is the same
 * `GET .../usages` endpoint `fetchKimiLimits` already calls, just a sibling
 * top-level key (`boosterWallet`) this project never parsed before. Only
 * `monthlyChargeLimit`/`monthlyUsed` are surfaced (both plain
 * `{priceInCents, currency}` money values) — the wallet `balance` fields use
 * an undocumented fixed-point scale this project couldn't confirm, so they're
 * deliberately left unread rather than guessed at.
 */
export interface KimiMoneyWire {
  priceInCents?: number;
  currency?: string;
}

export interface KimiBoosterWalletWire {
  monthlyChargeLimitEnabled?: boolean;
  monthlyChargeLimit?: KimiMoneyWire;
  monthlyUsed?: KimiMoneyWire;
}

/** One entry of the `usages` map: a 0..1 ratio plus a reset instant without
 * fractional seconds (confirmed live 2026-11-03). */
export interface KimiUsagesMapEntryWire {
  used_ratio?: number;
  reset_time?: string;
}

export interface KimiUsagesResponseWire {
  usages?: Record<string, KimiUsagesMapEntryWire>;
  user?: { membership?: { level?: string } };
  usage?: KimiUsageDetailWire;
  limits?: KimiUsageWindowWire[];
  boosterWallet?: KimiBoosterWalletWire;
}

/** Short display label for the wire's membership level (`user.membership.level`,
 * e.g. "LEVEL_STANDARD"). Strips the LEVEL_ prefix and title-cases the words.
 * An absent or empty level yields undefined, never a guessed label. */
export function kimiPlanLabel(level: string | undefined): string | undefined {
  const words = (level ?? "").replace(/^LEVEL_/i, "").split("_").filter(Boolean);
  if (words.length === 0) return undefined;
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ");
}

/** Pure mapping from the wire shape to an OverageInfo, exported so tests can
 * exercise it without any network. Returns undefined when `monthlyUsed` isn't
 * a usable number — either the account has never touched Extra Usage (the
 * key may be entirely absent) or the response genuinely has nothing to
 * report, same "don't guess" stance as windowsFromUsagesResponse. */
export function overageFromBoosterWallet(wallet: KimiBoosterWalletWire | undefined): OverageInfo | undefined {
  const spentCents = wallet?.monthlyUsed?.priceInCents;
  if (typeof spentCents !== "number" || !Number.isFinite(spentCents)) return undefined;

  const spentUsd = spentCents / 100;
  const limitCents = wallet?.monthlyChargeLimit?.priceInCents;
  const limitUsd = typeof limitCents === "number" && Number.isFinite(limitCents) ? limitCents / 100 : undefined;
  const active = spentCents > 0;

  const label = active
    ? `extra usage: $${spentUsd.toFixed(2)}${limitUsd !== undefined ? ` of $${limitUsd.toFixed(2)} cap` : ""} this month`
    : "no extra usage this month";
  return { active, label, spentUsd, ...(limitUsd !== undefined ? { limitUsd } : {}) };
}

/** kimi's `<configDir>/credentials/kimi-code.json` (mode 0600). Unknown keys
 * are preserved verbatim across a refresh-and-persist round-trip. */
interface CredentialsFile {
  access_token?: string;
  refresh_token?: string;
  /** Unix seconds. */
  expires_at?: number;
  scope?: string;
  token_type?: string;
  expires_in?: number;
  [key: string]: unknown;
}

/** Whole-window duration in minutes, converted from whatever timeUnit the
 * API reports. A duration without a recognized unit is treated as already
 * being minutes — TIME_UNIT_MINUTE is the only unit observed live so far,
 * and minutes are categorizeByMinutes' native input. */
function durationMinutes(entry: KimiUsageWindowWire): number | undefined {
  const duration = entry.window?.duration;
  if (duration === undefined) return undefined;
  switch (entry.window?.timeUnit) {
    case "TIME_UNIT_SECOND":
      return duration / 60;
    case "TIME_UNIT_HOUR":
      return duration * 60;
    case "TIME_UNIT_DAY":
      return duration * 1440;
    default:
      return duration;
  }
}

/** Same convention as codex-limits.ts's labelAndCategoryFor: a known
 * category becomes the label verbatim ("session"/"week"/"month"), an
 * unrecognized-but-present duration gets an approximate "~Nd"/"~Nh" label,
 * and no duration at all is just "usage". */
function labelAndCategoryFor(mins: number | undefined): { label: string; category: LimitCategory } {
  if (mins === undefined) return { label: "usage", category: "other" };
  const category = categorizeByMinutes(mins);
  if (category !== "other") return { label: category, category };
  if (mins >= 1440) return { label: `~${Math.round(mins / 1440)}d`, category };
  return { label: `~${Math.round(mins / 60)}h`, category };
}

/** usedPercent derived from limit/remaining (not `used`) when `remaining` is
 * present, so a `used` counter the API zeroes or omits independently can't
 * skew the result. Falls back to limit/used ONLY when `remaining` is absent
 * from the wire entirely (confirmed live 2026-07-20: a fully-exhausted 300-
 * minute session window reports `{limit:"100",used:"100"}` with `remaining`
 * omitted altogether, not `remaining:"0"` — without this fallback the entry
 * silently vanished from the report instead of showing 100% used). A
 * `remaining` key that IS present but non-numeric ("not-a-number") is still
 * treated as corrupt data and skips the entry, same as before — this only
 * changes behavior for a genuinely missing key, not a garbage one. Returns
 * undefined — skip the entry — when limit isn't a positive finite number or
 * neither remaining nor used yields a usable percent. */
function usedPercentFromStrings(
  limitRaw: string | undefined,
  remainingRaw: string | undefined,
  usedRaw: string | undefined,
): number | undefined {
  const limit = Number(limitRaw);
  if (!Number.isFinite(limit) || limit <= 0) return undefined;
  if (remainingRaw !== undefined) {
    const remaining = Number(remainingRaw);
    if (!Number.isFinite(remaining)) return undefined;
    return Math.min(100, Math.max(0, ((limit - remaining) / limit) * 100));
  }
  const used = Number(usedRaw);
  if (!Number.isFinite(used)) return undefined;
  return Math.min(100, Math.max(0, (used / limit) * 100));
}

/** Same human formatting as codex-limits.ts (short month + day + time in the
 * user's locale). An unparseable resetTime yields NO resetsAt rather than
 * the raw string leaking through half-formatted. */
function formatResetsAt(resetTime: string | undefined): string | undefined {
  if (!resetTime) return undefined;
  const parsed = new Date(resetTime);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return formatResetLabel(parsed.getTime());
}

/** The exact reset instant, or nothing when unparseable. */
function resetMs(resetTime: string | undefined): { resetsAtMs?: number } {
  const ms = resetTime ? new Date(resetTime).getTime() : NaN;
  return Number.isNaN(ms) ? {} : { resetsAtMs: ms };
}

/** Label and category for a `usages` map key: the known keys first, then a
 * name-based guess (`limit_<N>h`, `limit_<N>d`, "week"/"month" words); an
 * unrecognizable key yields undefined and is skipped. */
function labelAndCategoryForUsagesKey(key: string): { label: string; category: LimitCategory } | undefined {
  switch (key) {
    case "limit_5h":
      return { label: "session", category: "session" };
    case "limit_7d":
      return { label: "week", category: "week" };
    case "limit_month_total":
      return { label: "month", category: "month" };
    case "limit_month_code":
      return { label: "month (code)", category: "month" };
  }
  const duration = /^limit_(\d+)([hd])$/.exec(key);
  if (duration) return labelAndCategoryFor(Number(duration[1]) * (duration[2] === "d" ? 1440 : 60));
  const lower = key.toLowerCase();
  if (lower.includes("month")) return { label: key.replace(/^limit_/, "").replace(/_/g, " "), category: "month" };
  if (lower.includes("week")) return { label: key.replace(/^limit_/, "").replace(/_/g, " "), category: "week" };
  return undefined;
}

/** Pure mapping from the wire shape to display windows, exported so tests
 * can exercise it without any network. Each `limits[]` entry becomes one
 * window; the top-level weekly `usage` block becomes one more ("week"),
 * UNLESS it exactly duplicates an already-listed window (same usedPercent
 * AND same resetsAt) — confirmed live that the session window and weekly
 * quota are distinct entries, but deduped defensively anyway, the same
 * guard tokscale's kimi fetcher applies. */
export function windowsFromUsagesResponse(resp: KimiUsagesResponseWire): LimitWindow[] {
  const windows: LimitWindow[] = [];
  for (const entry of resp.limits ?? []) {
    const usedPercent = usedPercentFromStrings(entry.detail?.limit, entry.detail?.remaining, entry.detail?.used);
    if (usedPercent === undefined) continue;
    const { label, category } = labelAndCategoryFor(durationMinutes(entry));
    windows.push({ label, category, usedPercent, resetsAt: formatResetsAt(entry.detail?.resetTime), ...resetMs(entry.detail?.resetTime) });
  }

  const usage = resp.usage;
  if (usage) {
    const usedPercent = usedPercentFromStrings(usage.limit, usage.remaining, usage.used);
    if (usedPercent !== undefined) {
      const resetsAt = formatResetsAt(usage.resetTime);
      const duplicate = windows.some((w) => w.usedPercent === usedPercent && w.resetsAt === resetsAt);
      if (!duplicate) windows.push({ label: "week", category: "week", usedPercent, resetsAt, ...resetMs(usage.resetTime) });
    }
  }

  // The `usages` map repeats the session/week windows (reset_time lacks the
  // fractional seconds, so compare within a minute) and adds the monthly
  // ones. Dedupe only against the windows above, never among map entries:
  // month_total and month_code legitimately share a reset instant.
  const fromLimits = [...windows];
  for (const [key, entry] of Object.entries(resp.usages ?? {})) {
    const ratio = entry?.used_ratio;
    if (typeof ratio !== "number" || !Number.isFinite(ratio)) continue;
    const mapped = labelAndCategoryForUsagesKey(key);
    if (!mapped) continue;
    const reset = resetMs(entry.reset_time).resetsAtMs;
    const duplicate = fromLimits.some(
      (w) =>
        w.category === mapped.category &&
        (reset === undefined || w.resetsAtMs === undefined ? false : Math.abs(w.resetsAtMs - reset) < 60_000),
    );
    if (duplicate) continue;
    windows.push({
      label: mapped.label,
      category: mapped.category,
      usedPercent: Math.min(100, Math.max(0, ratio * 100)),
      resetsAt: formatResetsAt(entry.reset_time),
      ...resetMs(entry.reset_time),
    });
  }
  return windows;
}

/** The credential material the live usages read needs. The kimi tool's own
 * fetcher reads it from `<configDir>/credentials/kimi-code.json`; the pi
 * adapter maps its own auth.json OAuth entry onto this same shape (Pi stores
 * `access`/`refresh`/`expires`-in-ms for the same Kimi OAuth account). */
export interface KimiOAuthCredentials {
  access_token: string;
  refresh_token?: string;
  /** Unix seconds. */
  expires_at?: number;
}

/** The kimi credentials-file shape narrowed to the token fields. */
function credentialsFrom(raw: CredentialsFile): KimiOAuthCredentials | undefined {
  if (!raw.access_token) return undefined;
  return {
    access_token: raw.access_token,
    ...(typeof raw.refresh_token === "string" ? { refresh_token: raw.refresh_token } : {}),
    ...(typeof raw.expires_at === "number" ? { expires_at: raw.expires_at } : {}),
  };
}

/** The same refresh-and-persist the kimi CLI itself performs on launch and
 * tokscale performs on read (cross-checked against tokscale's kimi quota
 * fetcher, crates/tokscale-cli/src/commands/usage/kimi.rs): without it, any
 * identity whose token expired since its last real `kimi` run would make
 * this live read permanently dead weight. On success the refreshed
 * credentials are handed to `persist` — the kimi tool's fetcher persists
 * them back into its credentials file (all other keys preserved, atomic
 * temp-file rename, original 0600 mode); the pi adapter writes them back
 * into its own auth.json entry the same way. */
/** The raw token-endpoint exchange behind refreshCredentials, exported so
 * the daemon-side OAuth refresher (src/identities/oauth-refresh.ts) reuses
 * the exact same request shape and rotation semantics instead of growing a
 * second copy. No persistence here — the caller owns the write-through. */
export async function refreshKimiOAuthToken(
  credentials: KimiOAuthCredentials,
  deps: { fetchImpl?: typeof fetch } = {},
): Promise<KimiOAuthCredentials> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        client_id: OAUTH_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: credentials.refresh_token!,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      // A token endpoint never redirects. Following one would send the refresh token to another place, or send it again and again.
      redirect: "error",
    });
  } catch (err) {
    // Same rule as the other providers: a rejection that may come after the request was sent is an unknown outcome.
    const kind = unknownKindOfRejection(err);
    throw new OAuthRefreshError(`token endpoint unreachable: ${err instanceof Error ? err.message : String(err)}`, false, undefined, undefined, kind !== undefined, undefined, kind);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    const revoked = response.status === 400 || response.status === 401;
    const serverSide = response.status >= 500;
    throw new OAuthRefreshError(
      `token refresh failed (HTTP ${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`,
      revoked,
      undefined,
      undefined,
      serverSide,
      response.status,
      serverSide ? "server-error" : undefined,
    );
  }
  let body: { access_token?: string; refresh_token?: string; expires_in?: number };
  try {
    const wire = (await response.json()) as unknown;
    // `null`, an array or a bare value is no token answer: the outcome of the refresh is unknown, as for the other providers.
    if (wire === null || typeof wire !== "object" || Array.isArray(wire)) throw new Error("not an object");
    body = wire as typeof body;
  } catch {
    throw new OAuthRefreshError("token endpoint answered success but the body could not be read; the outcome of the refresh is unknown", false, undefined, undefined, true, undefined, "bad-answer");
  }
  if (!body.access_token) throw new OAuthRefreshError("token refresh returned no access_token", false, undefined, undefined, true, undefined, "bad-answer");

  return {
    ...credentials,
    access_token: body.access_token,
    // Not every provider rotates refresh tokens — keep the old one when the
    // response doesn't carry a new one.
    ...(body.refresh_token ? { refresh_token: body.refresh_token } : {}),
    ...(typeof body.expires_in === "number" ? { expires_at: Math.floor(Date.now() / 1000) + body.expires_in } : {}),
  };
}

export interface KimiRefreshContext {
  lockDir: string;
  /** The cluster gateway owns this login: never refresh it here, use the stored token as it is. */
  gatewayManaged?: boolean;
  /** A read-only poll (the gateway's usage poll): never refresh, whatever the login. Only the gateway's guarded refresher rotates a grant there. */
  noRefresh?: boolean;
  reread: () => Promise<KimiOAuthCredentials | undefined>;
}

async function refreshCredentials(
  credentials: KimiOAuthCredentials,
  persist: (next: KimiOAuthCredentials) => Promise<void>,
  ctx: KimiRefreshContext,
): Promise<KimiOAuthCredentials> {
  const run = async (from: KimiOAuthCredentials) => {
    const next = await refreshKimiOAuthToken(from);
    await persist(next);
    return next;
  };
  if (ctx.gatewayManaged || ctx.noRefresh) throw new Error("login is owned by the cluster gateway - not refreshed here");
  // The refresh token rotates: hold the identity lock (shared with the daemon refresher) and
  // re-read, so a grant rotated meanwhile is used as-is instead of POSTing the spent token.
  return withOauthRefreshLock(ctx.lockDir, async () => {
    const current = (await ctx.reread().catch(() => undefined)) ?? credentials;
    const rotated = current.refresh_token !== credentials.refresh_token;
    const secondsLeft = current.expires_at === undefined ? Number.POSITIVE_INFINITY : current.expires_at - Date.now() / 1000;
    if (rotated && secondsLeft > EXPIRY_SKEW_SECONDS) return current;
    return run(current);
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface KimiUsageOutcome {
  windows?: LimitWindow[];
  overage?: OverageInfo;
  /** Membership level display label, when the usages body reports one. */
  plan?: string;
  error?: string;
}

/** The live usages read for one Kimi OAuth credential — shared by the kimi
 * tool's own fetcher and the pi adapter (both hold the same account's
 * token/refresh pair, just in each client's own store format). Auth
 * handling: a token expiring within EXPIRY_SKEW_SECONDS is refreshed
 * proactively, and a 401/403 triggers one refresh + retry when a
 * refresh_token exists. Anything still rejected after that is reported as
 * needing re-authentication, not retried further. `persist` is only invoked
 * when a refresh actually produced new credentials. */
export async function fetchKimiUsageForCredentials(
  credentials: KimiOAuthCredentials,
  persist: (next: KimiOAuthCredentials) => Promise<void>,
  refreshCtx: KimiRefreshContext,
): Promise<KimiUsageOutcome> {
  let accessToken = credentials.access_token;
  let refreshAttempted = false;
  let refreshError: string | undefined;

  const secondsUntilExpiry =
    credentials.expires_at === undefined ? Number.POSITIVE_INFINITY : credentials.expires_at - Date.now() / 1000;
  if (secondsUntilExpiry <= EXPIRY_SKEW_SECONDS && credentials.refresh_token && !refreshCtx.noRefresh) {
    refreshAttempted = true;
    try {
      accessToken = (await refreshCredentials(credentials, persist, refreshCtx)).access_token;
    } catch (err) {
      // Fall through with the existing token: within the skew window it can
      // still be technically valid, and the GET below is the authoritative
      // check (a network failure here would sink the GET anyway).
      refreshError = errorMessage(err);
    }
  }

  const fetchUsages = (token: string) =>
    // Retry wrapper, NOT applied to the token refresh above: refreshing is
    // rotating — a blind retry after a lost response would race the rotated
    // token. The usages GET is a pure read, safe to retry.
    fetchWithRetry(USAGES_URL, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });

  let response: Response;
  try {
    response = await fetchUsages(accessToken);
  } catch (err) {
    return { error: `usage fetch failed: ${errorMessage(err)}` };
  }

  const gatewayOwned = refreshCtx.gatewayManaged === true || refreshCtx.noRefresh === true;
  if ((response.status === 401 || response.status === 403) && gatewayOwned) {
    // The gateway renews this login: re-read the store once (it may have just rotated) and retry; never refresh here.
    const current = await refreshCtx.reread().catch(() => undefined);
    if (current && current.access_token !== accessToken) {
      try {
        response = await fetchUsages(current.access_token);
      } catch (err) {
        return { error: `usage fetch failed after re-reading the gateway-renewed token: ${errorMessage(err)}` };
      }
    }
    if (response.status === 401 || response.status === 403) {
      return { error: `authentication rejected (HTTP ${response.status}); the cluster gateway owns this login. Select Reauthenticate on the Kimi identity in the AIS console` };
    }
  } else if ((response.status === 401 || response.status === 403) && credentials.refresh_token && !refreshAttempted) {
    refreshAttempted = true;
    try {
      accessToken = (await refreshCredentials(credentials, persist, refreshCtx)).access_token;
    } catch (err) {
      refreshError = errorMessage(err);
    }
    if (refreshError === undefined) {
      try {
        response = await fetchUsages(accessToken);
      } catch (err) {
        return { error: `usage fetch failed after token refresh: ${errorMessage(err)}` };
      }
    }
  }

  if (response.status === 401 || response.status === 403) {
    return {
      error:
        `authentication rejected (HTTP ${response.status})` +
        (refreshError ? `; token refresh also failed: ${refreshError}` : "") +
        " — re-authenticate by running `kimi` under this identity",
    };
  }
  if (!response.ok) {
    return { error: `usage fetch failed (HTTP ${response.status})` };
  }

  let payload: KimiUsagesResponseWire;
  try {
    payload = (await response.json()) as KimiUsagesResponseWire;
  } catch (err) {
    return { error: `could not parse usage response: ${errorMessage(err)}` };
  }

  const windows = windowsFromUsagesResponse(payload);
  if (windows.length === 0) {
    return { error: "kimi reported no quota windows" };
  }
  const overage = overageFromBoosterWallet(payload.boosterWallet);
  const plan = kimiPlanLabel(payload.user?.membership?.level);
  return { windows, ...(overage ? { overage } : {}), ...(plan ? { plan } : {}) };
}

/**
 * Fetches live quota usage for one kimi identity via
 * `GET https://api.kimi.com/coding/v1/usages`, authenticated with the OAuth
 * access token from `<configDir>/credentials/kimi-code.json`.
 *
 * Response shape, confirmed live 2026-07-17 against the real account on this
 * machine (LEVEL_STANDARD membership):
 * - `limits[]`: duration-windowed quotas — the 300-minute window is the 5h
 *   session window; counters (`limit`/`used`/`remaining`) are numeric
 *   STRINGS, and each window carries its own `resetTime`.
 * - top-level `usage`: the weekly quota (resetTime exactly 7 days out),
 *   reported separately from `limits[]`.
 */
export async function fetchKimiLimits(identity: Identity, opts: { noRefresh?: boolean } = {}): Promise<FetchedLimitResult> {
  const base: Pick<FetchedLimitResult, "toolName" | "identity"> = { toolName: "kimi", identity };
  const credentialsPath = join(identity.configDir, "credentials", "kimi-code.json");
  // A swap pool's file is a copy of its active member's grant: refreshing it here would spend the rotating token.
  if (identity.swapPool) return { ...base, windows: [], status: "unavailable", error: "swap pool: limits come from its active member (not fetched)" };

  let credentials: CredentialsFile;
  try {
    credentials = JSON.parse(await readFile(credentialsPath, "utf8")) as CredentialsFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      credentials = {};
    } else if (err instanceof SyntaxError) {
      return { ...base, windows: [], status: "unavailable", error: `could not parse credentials file: ${err.message}` };
    } else {
      return { ...base, windows: [], status: "unavailable", error: errorMessage(err) };
    }
  }

  // ONE credential per (identity, provider): when this identity's own file
  // is missing or blank, a same-named pi identity's projected copy may hold
  // the live token — prefer the freshest copy across stores before giving
  // up (see kimi-store.ts).
  let source: KimiOAuthCredentials | undefined = credentialsFrom(credentials);
  if (!source) {
    source = await readFreshestKimiCredentials(identity, "kimi");
    if (!source) {
      return {
        ...base,
        windows: [],
        status: "unavailable",
        error: credentials.access_token || credentials.refresh_token
          ? "not authenticated (credentials file has no usable access_token — run `kimi` under this identity to log in)"
          : "not authenticated (no credentials file — run `kimi` under this identity to log in)",
      };
    }
  }

  // Write-through: the rotated token lands in EVERY store of this account
  // (own credentials file AND the same-named pi identity's projected copy),
  // so the two never race for the live refresh token (see kimi-store.ts).
  const persist = (next: KimiOAuthCredentials): Promise<void> => persistKimiCredentials(identity, "kimi", next);

  const outcome = await fetchKimiUsageForCredentials(source, persist, await kimiRefreshContext(identity, "kimi", opts));
  if (outcome.error || !outcome.windows) {
    return { ...base, windows: [], status: "unavailable", error: outcome.error };
  }
  return {
    ...base,
    windows: outcome.windows,
    status: "live",
    capturedAt: new Date().toISOString(),
    ...(outcome.overage ? { overage: outcome.overage } : {}),
    ...(outcome.plan ? { plan: outcome.plan } : {}),
  };
}
