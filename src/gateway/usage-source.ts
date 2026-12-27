import { findIdentityByNameOrAlias, loadIdentitiesFile } from "../identities/store.ts";
import type { PoolUsage } from "../identities/pool/adapter.ts";
import type { ManualResetInfo } from "../cli/limits/types.ts";
import type { ProviderCredential } from "./providers/shared.ts";
import { codexAdapter } from "./providers/codex.ts";
import { adapterFor as poolAdapterFor } from "../identities/pool/registry.ts";
import type { AutoResetUsage } from "./auto-reset.ts";
import { categorizeByMinutes } from "../cli/limits/bucket.ts";
import { CODEX_WHAM_USAGE_URL, codexPlanLabel, extraUsageFromCredits, snapshotFromWham } from "../cli/limits/codex-limits.ts";
import { TOOL_CONFIGS } from "../cli/identities/resolve-tool.ts";
import { fetchZaiLimits } from "../cli/limits/zai-limits.ts";
import { fetchOpencodeGoQuotaForKey } from "../cli/limits/opencode-limits.ts";
import { usageFromLimits } from "../identities/pool/grant-file-adapter.ts";
import type { GatewayProvider } from "./types.ts";
import { bounded } from "./refresh-guard.ts";
import type { SharedReading, UsageReadings } from "./usage-readings.ts";
import { redactLinks, redactText } from "./upstream-error.ts";
import { formatResetLabel } from "../shared/limit-times.ts";
import { parseResetMs } from "./select.ts";
import { unknownUltraUsage } from "./opencode-ultra-usage.ts";
import { clearClaudeUsageBackoff } from "../identities/claude-usage-api.ts";

/**
 * True when a cached reading has a non-zero window whose reset boundary was crossed since `anchorMs`
 * (or is at or before `nowMs` when no post-reset sample time is known).
 */
export function hasCrossedResetBoundary(reading: PoolUsage | undefined, nowMs: number, anchorMs?: number): boolean {
  const ultraReset = reading?.geminiUltra?.resetAt;
  if (ultraReset !== undefined && ultraReset <= nowMs) return true;
  if (!reading?.windows || reading.windows.length === 0) return false;
  const captured = Date.parse(reading.capturedAt ?? "");
  const sampleAt = anchorMs !== undefined ? anchorMs : (Number.isFinite(captured) ? captured : undefined);
  for (const w of reading.windows) {
    if (typeof w.utilization !== "number" || !Number.isFinite(w.utilization) || w.utilization <= 0) continue;
    const resetMs = parseResetMs(w.resetsAt);
    if (resetMs === undefined || resetMs > nowMs) continue;
    if (sampleAt === undefined || sampleAt < resetMs) return true;
  }
  return false;
}

export const USAGE_TTL_MS = 45_000;
/** A manual refresh keeps the reading of an upstream read younger than this. */
export const MANUAL_REFRESH_MIN_AGE_MS = 15_000;
/** An automatic proxy-path refresh keeps a fresh non-stale reading younger than this (and exhausted readings up to `USAGE_TTL_MS`). */
export const AUTO_REFRESH_MIN_AGE_MS = 15_000;

function isReadingExhausted(reading: PoolUsage | undefined): boolean {
  if (!reading || reading.stale || reading.status === "unavailable") return false;
  if (typeof reading.maxUtilization === "number" && Number.isFinite(reading.maxUtilization) && reading.maxUtilization >= 100) return true;
  if (reading.windows?.some((w) => typeof w.utilization === "number" && Number.isFinite(w.utilization) && w.utilization >= 100)) return true;
  return false;
}

export interface CodexResetSource {
  (identity: string): Promise<ManualResetInfo | undefined>;
  /** A spend: drops the cached credits here and on every replica, so no old count shows. */
  invalidate(identity: string): Promise<void>;
  /** A manual refresh: the next read asks OpenAI again, and a failed read keeps the last known credits (marked stale). No shared write. */
  expire(identity: string): void;
  /** The cached credits now, marked stale, with no read. Undefined when none are cached. */
  peek(identity: string): ManualResetInfo | undefined;
}

export const CODEX_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";

/** Reads the provider's inventory with the same account-scoped headers as Codex traffic. */
export async function fetchCodexResetCredits(
  credential: ProviderCredential,
  doFetch: (input: string | URL, init?: RequestInit) => Promise<Response> = fetch,
  signal?: AbortSignal,
  now: () => number = Date.now,
  purpose: "manual" | "automatic" = "manual",
): Promise<ManualResetInfo | undefined> {
  return codexResetInventory(await fetchCodexCreditInventory(credential, doFetch, signal), now(), purpose);
}

export async function fetchCodexCreditInventory(
  credential: ProviderCredential,
  doFetch: (input: string | URL, init?: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const response = await doFetch(CODEX_CREDITS_URL, {
    headers: { ...codexAdapter.authHeaders(credential, new Headers()), accept: "application/json" },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    redirect: "manual",
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  return response.json().catch(() => undefined);
}

/** A complete inventory accounts for every available credit, including credits without a usable expiry. */
export function codexCreditIds(raw: unknown): { ids: Set<string>; complete: boolean } {
  const body = raw as { available_count?: unknown; credits?: unknown } | undefined | null;
  const ids = new Set<string>();
  if (!Array.isArray(body?.credits)) return { ids, complete: body?.credits == null && body?.available_count === 0 };
  let available = 0;
  let complete = true;
  for (const credit of body.credits) {
    if (typeof credit?.status !== "string") complete = false;
    if (credit?.status !== "available") continue;
    available++;
    if (typeof credit.id === "string" && credit.id.trim()) ids.add(credit.id);
  }
  return { ids, complete: complete && available === ids.size && available === body.available_count };
}

export function codexResetInventory(raw: unknown, now: number, purpose: "manual" | "automatic" = "manual"): ManualResetInfo | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const body = raw as { available_count?: unknown; credits?: unknown };
  const credits = Array.isArray(body.credits) ? body.credits as Array<{ id?: unknown; title?: unknown; status?: unknown; expires_at?: unknown; reset_type?: unknown }> : undefined;
  const available = credits?.filter((credit) => credit?.status === "available") ?? [];
  const count = body.available_count;
  // The upstream details contract requires available_count. Missing or malformed data is unknown, never zero.
  if (!(typeof count === "number" && Number.isSafeInteger(count) && count >= 0)) return undefined;
  const availableCount = count;
  const otherTypes = purpose === "automatic"
    ? new Set(available.filter((credit) => credit.reset_type !== "codex_rate_limits").map((credit) => credit.id))
    : undefined;
  const creditExpiries = available.flatMap((credit) => {
    if (otherTypes?.has(credit.id)) return [];
    const expiry = typeof credit.expires_at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(credit.expires_at)
      ? Date.parse(credit.expires_at) : Number.NaN;
    return Number.isFinite(expiry) && typeof credit.id === "string"
      ? [{ id: credit.id, ...(typeof credit.title === "string" ? { label: credit.title } : {}), endsAt: new Date(expiry).toISOString() }]
      : [];
  });
  return {
    availableCount,
    readAt: new Date(now).toISOString(),
    ...(typeof available[0]?.title === "string" ? { label: available[0].title } : {}),
    ...(creditExpiries[0] ? { expiresAt: formatResetLabel(Date.parse(creditExpiries[0].endsAt)) } : {}),
    ...(creditExpiries.length ? { creditExpiries } : {}),
  };
}

interface WhamProofLimit {
  allowed?: unknown;
  limit_reached?: unknown;
  primary_window?: WhamProofWindow | null;
  secondary_window?: WhamProofWindow | null;
}

interface WhamProofWindow {
  used_percent?: unknown;
  limit_window_seconds?: unknown;
  reset_at?: unknown;
}

function additionalCodexWindows(raw: unknown, now: number, purpose: "automatic" | "pool") {
  const windows: NonNullable<PoolUsage["windows"]> = [];
  if (!Array.isArray(raw)) return { windows, incomplete: raw != null };
  let incomplete = false;
  for (const entry of raw as Array<{ normal_model_slug?: unknown; metered_feature?: unknown; rate_limit?: WhamProofLimit | null } | null>) {
    const model = entry?.normal_model_slug ?? entry?.metered_feature;
    const limit = entry?.rate_limit;
    if (typeof model !== "string" || !/[a-z0-9]/i.test(model) || !limit ||
      (purpose === "automatic" && (typeof limit.allowed !== "boolean" || typeof limit.limit_reached !== "boolean"))) {
      incomplete = true;
      continue;
    }
    const scoped = [limit.primary_window, limit.secondary_window].filter((window) => window != null);
    if (!scoped.length && (purpose === "pool" || (limit.allowed && !limit.limit_reached))) incomplete = true;
    for (const { used_percent: utilization, limit_window_seconds: seconds, reset_at: reset } of scoped) {
      if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0 ||
        typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0 ||
        typeof reset !== "number" || !Number.isSafeInteger(reset) ||
        (purpose === "automatic" && reset * 1000 <= now) || Math.abs(reset * 1000) > 8.64e15) {
        incomplete = true;
        continue;
      }
      const label = categorizeByMinutes(seconds / 60);
      windows.push({ label, utilization, resetsAt: new Date(reset * 1000).toISOString(), model });
    }
    if (purpose === "automatic" && (!limit.allowed || limit.limit_reached)) windows.push({ label: "provider limit", utilization: 100, model });
  }
  return { windows, incomplete };
}

type CodexGatewayUsage = AutoResetUsage & { incompleteWindows?: true };

/** Reads usage with the gateway credential. Automatic renewal requires stricter proof than pool alerts. */
export async function fetchGatewayCodexUsage(
  credential: ProviderCredential,
  doFetch: typeof fetch,
  now: () => number,
  signal: AbortSignal,
  purpose: "automatic" | "pool" = "automatic",
): Promise<CodexGatewayUsage | undefined> {
  signal.throwIfAborted();
  const response = await doFetch(CODEX_WHAM_USAGE_URL, {
    headers: { ...codexAdapter.authHeaders(credential, new Headers()), accept: "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    redirect: "manual",
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    return { status: "unavailable", capturedAt: new Date(now()).toISOString(), error: `usage endpoint answered HTTP ${response.status}` };
  }
  const body = await response.json() as { rate_limit?: WhamProofLimit | null; additional_rate_limits?: unknown } | null;
  signal.throwIfAborted();
  const capturedAt = now();
  const snapshot = snapshotFromWham(body, capturedAt);
  if (!snapshot && purpose === "automatic") return undefined;
  const limit = body?.rate_limit;
  const raw = [limit?.primary_window, limit?.secondary_window];
  const hasDuration = (window: WhamProofWindow | null | undefined): boolean =>
    typeof window?.limit_window_seconds === "number" && Number.isSafeInteger(window.limit_window_seconds) && window.limit_window_seconds > 0;
  const windows = [snapshot?.primary, snapshot?.secondary].flatMap((window, index) => {
    if (!window || (purpose === "pool" && !hasDuration(raw[index]))) return [];
    const mins = window.windowDurationMins;
    const durationCategory = mins === undefined ? "other" : categorizeByMinutes(mins);
    const category = purpose === "pool" && durationCategory === "week" &&
      (raw[index]?.limit_window_seconds !== 604_800 || !Number.isSafeInteger(raw[index]?.reset_at))
      ? "other" : durationCategory;
    const label = category !== "other" ? category : mins === undefined ? "usage" : mins >= 1440 ? `~${Math.round(mins / 1440)}d` : `~${Math.round(mins / 60)}h`;
    const reset = new Date((window.resetsAt ?? Number.NaN) * 1000);
    // An unknown reset time cannot prove that a Codex pool window is still current.
    const resetsAt = Number.isFinite(reset.getTime()) ? reset.toISOString() : purpose === "pool" ? "" : undefined;
    return [{ label, utilization: window.usedPercent, ...(resetsAt !== undefined ? { resetsAt } : {}) }];
  });
  const maxUtilization = windows.length ? Math.max(...windows.map((window) => window.utilization)) : undefined;
  const weekly = raw.filter((window) => window?.limit_window_seconds === 604_800);
  const reset = weekly[0]?.reset_at;
  const weeklyProof = maxUtilization !== undefined && weekly.length === 1 && windows.filter((window) => window.label === "week").length === 1 &&
    typeof reset === "number" && Number.isSafeInteger(reset) && reset * 1000 > capturedAt && reset * 1000 <= 8.64e15 &&
    raw.every((window) => window == null || (typeof window.used_percent === "number" && Number.isFinite(window.used_percent) && window.used_percent >= 0)) &&
    (limit?.allowed === undefined || limit.allowed === (maxUtilization < 100)) &&
    (limit?.limit_reached === undefined || limit.limit_reached === (maxUtilization >= 100));
  const model = additionalCodexWindows(body?.additional_rate_limits, capturedAt, purpose);
  if (purpose === "automatic" && (!weeklyProof || model.incomplete)) return undefined;
  if (!windows.length && !model.windows.length) {
    // An upgraded or unlimited Codex account can return `allowed: true, limit_reached: false` with both windows null.
    // Report a live zero-utilisation reading with no windows so stale cached windows are cleared immediately.
    if (purpose === "pool" && limit && limit.allowed === true && limit.limit_reached === false && limit.primary_window == null && limit.secondary_window == null) {
      const planType = (body as { plan_type?: unknown } | null)?.plan_type;
      const planLabel = typeof planType === "string" ? codexPlanLabel(planType) : undefined;
      return {
        status: "live",
        maxUtilization: 0,
        windows: [],
        capturedAt: new Date(capturedAt).toISOString(),
        codexRateLimitAllowed: true,
        ...(planLabel ? { planLabel } : {}),
      };
    }
    return undefined;
  }
  const incomplete = model.incomplete || raw.some((window, index) => window != null &&
    (!(index === 0 ? snapshot?.primary : snapshot?.secondary) || !hasDuration(window)));
  const extraUsage = snapshot && extraUsageFromCredits(snapshot);
  const planLabel = codexPlanLabel(snapshot?.planType);
  return {
    status: (maxUtilization ?? 0) >= 100 ? "rate-limited" : "live",
    ...(maxUtilization !== undefined ? { maxUtilization } : {}),
    windows: [...windows, ...model.windows],
    ...(purpose === "pool" && incomplete ? { incompleteWindows: true } : {}),
    capturedAt: new Date(capturedAt).toISOString(),
    ...(typeof limit?.allowed === "boolean" ? { codexRateLimitAllowed: limit.allowed } : {}),
    ...(extraUsage ? { extraUsage } : {}),
    ...(planLabel ? { planLabel } : {}),
  };
}

/** Cache Codex reset credits per identity so repeated Console polls do not hit the provider. */
export function createCodexResetSource(opts: {
  fetchCredits(identity: string): Promise<ManualResetInfo | undefined>;
  invalidations?: import("./reset-credit-cache.ts").ResetCreditInvalidations;
  ttlMs?: number;
  now?: () => number;
}): CodexResetSource {
  const ttl = opts.ttlMs ?? USAGE_TTL_MS;
  const now = opts.now ?? Date.now;
  const entries = new Map<string, { value: ManualResetInfo; at: number; version: string }>();
  const inflight = new Map<string, { version: string | undefined; promise: Promise<ManualResetInfo | undefined> }>();
  const source = async (identity: string): Promise<ManualResetInfo | undefined> => {
    let version: string | undefined = opts.invalidations ? undefined : "unshared";
    try { if (opts.invalidations) version = await opts.invalidations.version(identity); } catch { /* The cache cannot be trusted when shared state is unavailable. */ }
    let entry = entries.get(identity);
    if (entry && (version === undefined || entry.version !== version)) {
      entries.delete(identity);
      entry = undefined;
    }
    if (entry && now() - entry.at < ttl) return entry.value;
    let running = inflight.get(identity);
    if (!running || running.version !== version) {
      const promise = (async (): Promise<ManualResetInfo | undefined> => {
        let value = await opts.fetchCredits(identity).catch(() => undefined);
        let currentVersion = version;
        if (opts.invalidations) {
          try {
            currentVersion = await opts.invalidations.version(identity);
            if (version === undefined || currentVersion !== version) {
              // The first generation was unknown or changed during this read. Fetch against the current generation.
              value = await opts.fetchCredits(identity).catch(() => undefined);
              const confirmedVersion = await opts.invalidations.version(identity);
              if (confirmedVersion !== currentVersion) value = undefined;
              currentVersion = confirmedVersion;
            }
          } catch {
            // If generation state is unavailable, use a live read and do not cache it.
            value = await opts.fetchCredits(identity).catch(() => undefined);
            currentVersion = undefined;
          }
        }
        if (!value && entry && entry.version === currentVersion) value = { ...entry.value, stale: true };
        if (value && currentVersion !== undefined) entries.set(identity, { value, at: now(), version: currentVersion });
        return value;
      })().finally(() => {
        if (inflight.get(identity)?.promise === promise) inflight.delete(identity);
      });
      running = { version, promise };
      inflight.set(identity, running);
    }
    return running.promise;
  };
  return Object.assign(source, {
    async invalidate(identity: string): Promise<void> {
      entries.delete(identity);
      await opts.invalidations?.invalidate(identity);
    },
    peek(identity: string): ManualResetInfo | undefined {
      const entry = entries.get(identity);
      return entry ? { ...entry.value, stale: true } : undefined;
    },
    expire(identity: string): void {
      const entry = entries.get(identity);
      if (entry) entries.set(identity, { ...entry, at: Number.NEGATIVE_INFINITY });
    },
  });
}

/** The providers with a usage reader: `fetchPoolUsage` (claude, codex, kimi, zai), the OpenCode Go read and the Gemini quota summary (gemini-quota.ts). Others (grok) have no source. */
export const USAGE_READER_PROVIDERS: ReadonlySet<GatewayProvider> = new Set(["claude", "codex", "kimi", "zai", "opencode", "gemini"]);

/** `fresh`: read the source now, past any short-lived shared cache (claude's one-minute last-good file). */
export type FetchUsage = (provider: GatewayProvider, identity: string, opts?: { fresh?: boolean }) => Promise<PoolUsage | undefined>;

/** The zai reading with only the token windows (session, week). The monthly web tools count is not a token quota and must not make the pool refuse model traffic. */
export function zaiTokenUsage(result: Parameters<typeof usageFromLimits>[0][number]): PoolUsage {
  return usageFromLimits([{ ...result, windows: result.windows.filter((w) => w.category !== "other") }]);
}

/** The agent reserve's utilisation figure, from the same adapters `ais swap` uses (claude, codex, kimi) and, for zai, the same Z.ai quota read `ais limits` uses (zai has no swap pool adapter). Others have none. The read itself never refreshes a token (`noRefresh`). A 401 answer goes to the gateway guarded refresh through `withUsageAuthRefresh`. */
export const fetchPoolUsage: FetchUsage = async (provider, identity, opts) => {
  if (provider !== "claude" && provider !== "codex" && provider !== "kimi" && provider !== "zai") return undefined;
  const adapter = provider === "zai" ? undefined : poolAdapterFor(provider);
  if (provider !== "zai" && !adapter) return undefined;
  const file = await loadIdentitiesFile(TOOL_CONFIGS[provider].identitiesJsonPath);
  const found = findIdentityByNameOrAlias(file.identities, identity);
  if (provider === "zai") return found ? zaiTokenUsage(await fetchZaiLimits(found)) : undefined;
  return found ? adapter!.fetchUsage(found, { noRefresh: true, ...(provider === "claude" ? { withProviderBody: true } : {}), ...(opts?.fresh ? { fresh: true } : {}) }) : undefined;
};

/**
 * The OpenCode Go plan reading for one member, from its own key (rolling 5-hour, weekly and monthly dollar windows, each
 * with its reset). A member with no Go plan, or a failed read, gives no figure, so it never blocks and never sets a reset.
 */
export async function fetchOpencodeUsage(apiKey: string): Promise<PoolUsage | undefined> {
  const outcome = await fetchOpencodeGoQuotaForKey(apiKey);
  if (outcome.noPlan) return { status: "unavailable", noPlan: true, capturedAt: new Date().toISOString() };
  if (outcome.error || !outcome.windows) return undefined; // a failed read keeps the last figure (stale)
  return usageFromLimits([{ status: "live", windows: outcome.windows }]);
}

/** The usage fetcher with the OpenCode Go branch: the opencode provider reads its Go plan with the member's own gateway credential, every other provider uses `base`. */
export function withOpencodeUsage(creds: { get(provider: GatewayProvider, identity: string): Promise<{ accessToken: string }> }, base: FetchUsage): FetchUsage {
  return (provider, identity, opts) => (provider === "opencode" ? creds.get(provider, identity).then((c) => fetchOpencodeUsage(c.accessToken)) : base(provider, identity, opts));
}

/** The providers whose usage read is retried after a gateway refresh when the provider refuses the stored access token. */
const USAGE_AUTH_REFRESH_PROVIDERS: ReadonlySet<GatewayProvider> = new Set(["claude", "codex", "kimi"]);
const USAGE_AUTH_REJECTED = /\bHTTP 401\b/;

/**
 * A usage read that the provider refused with HTTP 401 means the stored access token is dead, even when its timestamps say it
 * is fresh (the keep-alive renews by time only). Without traffic, no proxy 401 ever replaces it. So the gateway runs the same
 * guarded refresh as a 401 on traffic (`refreshAfter401`: compare-and-swap on the refused token, one refresh per login, its
 * cooldown, a dead grant marked revoked) and reads once more. A refresh that fails keeps the first answer.
 */
export function withUsageAuthRefresh(
  creds: { get(provider: GatewayProvider, identity: string): Promise<{ accessToken: string }>; refreshAfter401(provider: GatewayProvider, identity: string, staleToken: string): Promise<unknown> },
  base: FetchUsage,
  log: (line: string) => void = (line) => console.warn(line),
): FetchUsage {
  return async (provider, identity, opts) => {
    const first = await base(provider, identity, opts);
    if (!USAGE_AUTH_REFRESH_PROVIDERS.has(provider) || first?.status !== "unavailable" || !USAGE_AUTH_REJECTED.test(first.error ?? "")) return first;
    try {
      const stale = (await creds.get(provider, identity)).accessToken;
      await creds.refreshAfter401(provider, identity, stale);
    } catch (err) {
      log(JSON.stringify({ event: "usage-auth-refresh", provider, identity, outcome: "failed", code: (err as { code?: unknown }).code ?? (err as Error).name ?? "error" }));
      return first;
    }
    log(JSON.stringify({ event: "usage-auth-refresh", provider, identity, outcome: "refreshed" }));
    return base(provider, identity, { ...opts, fresh: true });
  };
}

interface Entry {
  value: PoolUsage | undefined;
  at: number;
  publishedAt?: number;
  /** The local age anchor before refresh jitter. */
  freshnessAt?: number;
  /** An observation time from shared storage. Local readings without a store clock have no order in that clock. */
  observedAtMs?: number;
  /** Monotonic refresh sequence of the write that produced this entry, preventing older concurrent refreshes from overwriting newer ones. */
  writtenBySeq?: number;
  fromStore?: boolean;
}

type SharedSample = SharedReading & { requestedAt?: number };

/**
 * Usage figures cached per provider and identity. A request never waits on the
 * usage API: a cold miss answers "no figure" and fills in the background, a
 * stale entry is served while one refresh (single-flight) runs. "unavailable"
 * counts as no figure; a failed fetch or a reading with no figure keeps the previous value, marked `stale`.
 * A stale figure is for display only: the reserve never refuses on it (an account reset upstream must not stay
 * blocked behind a figure that can no longer be refreshed).
 */
export function createUsageSource(opts: {
  fetchUsage: FetchUsage;
  /** Recheck the current AIS grant before a cached Ultra figure can be used. */
  ultraBinding?: (identity: string) => Promise<string | undefined>;
  ttlMs?: number;
  now?: () => number;
  /** Readings shared by the replicas: a young one saves an upstream call, and any one stands in when upstream has no figure. */
  shared?: UsageReadings;
  /** Counts a reading by where it came from. */
  onRead?: (provider: GatewayProvider, source: "upstream" | "shared") => void;
  /** Counts a failed shared store call. */
  onSharedError?: () => void;
  /** Called with every reading that the cache stores as a current figure (not stale, not unavailable). Never awaited. A throw is ignored. */
  onReading?: (provider: GatewayProvider, identity: string, reading: PoolUsage) => void;
  log?: (line: string) => void;
  /** Longest one shared store call may take (default 1500 ms). A slower call counts as an error. */
  sharedTimeoutMs?: number;
  /** How long a replica waits for the claim holder's reading before it polls itself (default 3000 ms). */
  claimWaitMs?: number;
  /** A claim lasts this long (default 15 s). */
  claimHoldMs?: number;
  /** 0 to 1, for the expiry jitter (tests). */
  random?: () => number;
  /** Minimum age (ms) before an automatic proxy-path refresh polls upstream again (default `AUTO_REFRESH_MIN_AGE_MS`). */
  autoRefreshMinAgeMs?: number;
  /** Clears the pod-local Claude 429 backoff file when a newer fresh shared reading is accepted (tests). */
  clearClaudeBackoff?: (identity: string, newerThanMs?: number) => Promise<void> | void;
}) {
  const ttl = opts.ttlMs ?? USAGE_TTL_MS;
  const autoMinAgeMs = opts.autoRefreshMinAgeMs ?? AUTO_REFRESH_MIN_AGE_MS;
  const clearClaudeBackoff = opts.clearClaudeBackoff ?? ((identity: string, newerThanMs?: number) => clearClaudeUsageBackoff(identity, undefined, newerThanMs));
  const now = opts.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const inflight = new Map<string, Promise<void>>();
  /** Fresh reads in flight: one per member, unconditional reads never coalesce onto claim-gated quota refreshes. */
  const freshInflight = new Map<string, Promise<void>>();
  /** Claim-gated post-quota reads in flight: separate from `freshInflight` so forced reads bypass failure claims. */
  const quotaInflight = new Map<string, Promise<void>>();
  let nextRefreshSeq = 0;
  const keyOf = (p: string, i: string): string => `${p}\u0000${i}`;
  const staleOf = (v: PoolUsage | undefined): PoolUsage | undefined => (v ? { ...v, stale: true } : undefined);
  const hasFigure = (v: PoolUsage | undefined): boolean => !!v && (v.noPlan === true || (v.status !== "unavailable" && (v.geminiUltra !== undefined || (v.windows?.length ?? 0) > 0 || typeof v.maxUtilization === "number")));
  const boundToLogin = async (identity: string, value: PoolUsage): Promise<boolean> => !value.geminiUltra ||
    (value.geminiUltraBinding !== undefined && value.geminiUltraBinding === await opts.ultraBinding?.(identity).catch(() => undefined));
  const log = opts.log ?? ((line: string) => console.warn(line));
  let sharedDown = false;
  /** The last upstream read state per member (`ok` or `failed`), so a change is logged once, not every poll. */
  const lastState = new Map<string, "ok" | "failed">();
  /** The newest failed read per member, until a read works again. */
  const lastFailure = new Map<string, { error: string; at: string }>();
  /** When the newest upstream read of each member ended (a shared reading is not one). */
  const lastUpstream = new Map<string, number>();
  /** Elapsed time alone does not make a rejected future observation valid. */
  const futureGemini = new Map<string, number>();
  /** Records the failure reason and logs state changes. */
  const setState = (provider: GatewayProvider, identity: string, state: "ok" | "failed", error?: string, observedAtMs?: number): void => {
    const key = keyOf(provider, identity);
    // The text is redacted before it is stored or logged: a parse error can repeat part of the input (a token header, for example).
    const stored = error === undefined ? undefined : redactText(error);
    // A link can carry account ids: the stored text goes through redactText, and the log text loses links as well.
    const logged = error === undefined ? undefined : redactText(redactLinks(error));
    // The newest failure text stays for the Limits page, which shows why a card is cached. A good read clears it.
    if (state === "failed") lastFailure.set(key, { error: stored ?? "no reading", at: new Date(observedAtMs ?? now()).toISOString() });
    else lastFailure.delete(key);
    const before = lastState.get(key);
    if (before === state || (before === undefined && state === "ok")) return;
    lastState.set(key, state);
    log(JSON.stringify({ event: "usage-read", provider, identity, outcome: state === "failed" ? "failed" : "recovered", ...(state === "failed" ? { error: logged } : {}) }));
  };
  /** Notes one upstream read. A provider with no usage reader has no source, so it never counts as a failure. */
  const noteOutcome = (provider: GatewayProvider, identity: string, u: PoolUsage | undefined, backoff: boolean): void => {
    if (!USAGE_READER_PROVIDERS.has(provider)) return;
    const failed = backoff || (!hasFigure(u) && u?.quotaUnknown !== true);
    if (failed) setState(provider, identity, "failed", u?.error ?? (u ? u.status : "no reading"));
    else setState(provider, identity, "ok");
  };
  const sharedMs = opts.sharedTimeoutMs ?? 1500;
  const claimWaitMs = opts.claimWaitMs ?? 3000;
  const claimHoldMs = opts.claimHoldMs ?? 15_000;
  const random = opts.random ?? Math.random;
  /** Extra local life for an entry taken from the shared row, so the replicas do not all expire at the same moment. */
  const jitter = (): number => Math.floor(random() * (ttl / 3));
  // A quota-unknown reading (Google AI Ultra) is an answer, not a failure: it must never borrow the last-good windows of another route.
  const geminiFailure = (r: PoolUsage): string | undefined => r.quotaUnknown === true ? undefined : (r.stale || r.status === "unavailable") ? r.error : undefined;
  const usableShared = (provider: GatewayProvider, r: PoolUsage): boolean =>
    hasFigure(r) || (provider === "gemini" && (geminiFailure(r) !== undefined || r.quotaUnknown === true));
  const capturedMs = (v: PoolUsage | undefined): number => Date.parse(v?.capturedAt ?? "") || 0;
  /** A shared store call never fails a read: it is bounded, logs once per outage and answers `fallback`. */
  const guarded = async <T>(call: (s: UsageReadings) => Promise<T>, fallback: T): Promise<T> => {
    if (!opts.shared) return fallback;
    try {
      const r = await bounded(call(opts.shared), sharedMs, "shared usage readings");
      if (sharedDown) log("gateway: shared usage readings reachable again");
      sharedDown = false;
      return r;
    } catch (err) {
      opts.onSharedError?.();
      if (!sharedDown) log(`gateway: shared usage readings unavailable (${err instanceof Error ? err.message : String(err)}); reading upstream only`);
      sharedDown = true;
      return fallback;
    }
  };
  /** Tells the reset log about a stored current reading. A stale or unavailable one is no new figure. */
  const notifyReading = (provider: GatewayProvider, identity: string, reading: PoolUsage | undefined): void => {
    if (!opts.onReading || !reading || reading.stale || reading.status === "unavailable") return;
    try {
      opts.onReading(provider, identity, reading);
    } catch {
      // The reset log never fails a read.
    }
  };
  const loadShared = async (provider: GatewayProvider, identity: string): Promise<SharedSample | undefined> => {
    const requestedAt = provider === "gemini" ? now() : undefined;
    const reading = await guarded((s) => s.load(provider, identity), undefined);
    if (reading?.reading.geminiUltra && !await boundToLogin(identity, reading.reading)) return undefined;
    if (provider === "gemini" && reading?.observedAtMs !== undefined && reading.ageMs < 0) {
      const key = keyOf(provider, identity);
      const at = reading.observedAtMs;
      futureGemini.set(key, at);
      if (entries.get(key)?.observedAtMs === at) entries.delete(key);
    }
    return reading && requestedAt !== undefined ? { ...reading, requestedAt } : reading;
  };
  // The store samples age during the query. Use dispatch as the earliest possible sample time.
  const earliestLocalTime = (s: SharedSample): number => (s.requestedAt ?? now()) - s.ageMs;
  const sharedSampleTime = (s: SharedSample, fallbackNow: number): number => {
    const localAt = (s.requestedAt ?? fallbackNow) - s.ageMs;
    const captured = capturedMs(s.reading);
    return captured > 0 ? Math.min(localAt, captured) : localAt;
  };
  const validGeminiObservation = (identity: string, s: SharedReading): boolean =>
    s.ageMs >= 0 && (s.observedAtMs === undefined || s.observedAtMs !== futureGemini.get(keyOf("gemini", identity)));
  const young = (provider: GatewayProvider, identity: string, s: SharedSample | undefined): s is SharedSample =>
    !!s && usableShared(provider, s.reading) && s.ageMs >= 0 && s.ageMs < ttl &&
    !hasCrossedResetBoundary(s.reading, now(), sharedSampleTime(s, now())) &&
    (provider !== "gemini" || (validGeminiObservation(identity, s) && now() - earliestLocalTime(s) < ttl));
  const useGeminiObservation = (identity: string, s: SharedSample, fromStore: boolean, beforeLoad?: Entry, sharedHit = fromStore): void => {
    if ((fromStore && !validGeminiObservation(identity, s)) || !usableShared("gemini", s.reading)) return;
    const key = keyOf("gemini", identity);
    const current = entries.get(key);
    if (!fromStore && beforeLoad !== current) return;
    const { observedAtMs } = s;
    const failure = geminiFailure(s.reading);
    const freshnessAt = earliestLocalTime(s);
    let lastGood = current?.value;
    // Keep the local outage observation until the store can establish the same or a later time.
    if (fromStore && current?.fromStore === false && current.observedAtMs === undefined
      && freshnessAt < (current.freshnessAt ?? current.at)) return;
    if (observedAtMs !== undefined && current?.observedAtMs !== undefined) {
      const recovery = observedAtMs === current.observedAtMs && !failure && current.value && geminiFailure(current.value);
      // A repair can move the shared date backwards. A read already in progress cannot replace a newer local observation.
      const repair = fromStore && beforeLoad === current && current.fromStore;
      if (observedAtMs < current.observedAtMs) {
        if (!repair) return;
        // A repaired future row cannot supply last-good windows.
        lastGood = undefined;
      }
      if (observedAtMs === current.observedAtMs && !recovery) {
        if (fromStore) current.freshnessAt = Math.min(current.freshnessAt ?? current.at, freshnessAt);
        return;
      }
    }
    const crossed = hasCrossedResetBoundary(s.reading, now(), sharedSampleTime(s, now()));
    const expired = now() - freshnessAt >= ttl || crossed;
    const value = fromStore && failure && !hasFigure(s.reading) && lastGood && hasFigure(lastGood)
      ? { ...lastGood, stale: true, error: failure }
      : expired && hasFigure(s.reading) ? staleOf(s.reading) : s.reading;
    const at = freshnessAt + (sharedHit && !expired ? jitter() : 0);
    entries.set(key, { value, at, freshnessAt, observedAtMs, fromStore, publishedAt: current?.publishedAt });
    if (sharedHit) opts.onRead?.("gemini", "shared");
    setState("gemini", identity, failure ? "failed" : "ok", failure, observedAtMs);
    notifyReading("gemini", identity, value);
  };

  const autoFreshLocal = (provider: GatewayProvider, identity: string, entry: Entry | undefined): boolean => {
    if (!entry?.value || !hasFigure(entry.value) || entry.value.stale) return false;
    const readNow = now();
    const sampleAt = entry.freshnessAt ?? entry.at;
    if (hasCrossedResetBoundary(entry.value, readNow, sampleAt)) return false;
    const ageMs = readNow - sampleAt;
    if (ageMs >= 0 && ageMs < autoMinAgeMs) return true;
    return ageMs >= 0 && ageMs < ttl && isReadingExhausted(entry.value) && !(provider === "gemini" && entry.value.geminiUltra);
  };
  const autoFreshShared = (provider: GatewayProvider, identity: string, s: SharedSample | undefined): boolean => {
    if (!s || !usableShared(provider, s.reading) || s.reading.stale || s.ageMs < 0) return false;
    const readNow = now();
    const sampleAt = sharedSampleTime(s, readNow);
    if (hasCrossedResetBoundary(s.reading, readNow, sampleAt)) return false;
    if (provider === "gemini" && (!validGeminiObservation(identity, s) || readNow - earliestLocalTime(s) >= ttl)) return false;
    if (s.ageMs < autoMinAgeMs) return true;
    return s.ageMs < ttl && isReadingExhausted(s.reading);
  };
  const clearBackoffIfClaude = (provider: GatewayProvider, identity: string, reading: PoolUsage | undefined, sampleAtMs?: number): void => {
    if (provider !== "claude" || !reading || !hasFigure(reading) || reading.stale) return;
    const key = keyOf(provider, identity);
    const readingAtMs = sampleAtMs ?? capturedMs(reading);
    const failure = lastFailure.get(key);
    const failureAtMs = failure ? Date.parse(failure.at) : NaN;
    if (Number.isFinite(failureAtMs) && !(readingAtMs > failureAtMs)) return;
    void Promise.resolve(clearClaudeBackoff(identity, readingAtMs > 0 ? readingAtMs : undefined)).catch(() => {});
  };

  const refresh = (provider: GatewayProvider, identity: string, freshOrMode: boolean | "plain" | "auto" | "fresh" | "quota" = false): Promise<void> => {
    const mode = freshOrMode === true ? "fresh" : freshOrMode === false ? "plain" : freshOrMode;
    const fresh = mode === "fresh";
    const auto = mode === "auto";
    const quota = mode === "quota";
    const bypassCache = fresh || quota;
    const key = keyOf(provider, identity);
    const running = inflight.get(key);
    if (running && !bypassCache) return running;
    const runningFresh = freshInflight.get(key);
    if (runningFresh) return runningFresh;
    if (quota) {
      const runningQuota = quotaInflight.get(key);
      if (runningQuota) return runningQuota;
    }
    if (auto) {
      const current = entries.get(key);
      if (autoFreshLocal(provider, identity, current)) return Promise.resolve();
      const last = lastUpstream.get(key);
      const crossed = current ? hasCrossedResetBoundary(current.value, now(), current.freshnessAt ?? current.at) : false;
      if (last !== undefined && now() - last < autoMinAgeMs && !crossed) return Promise.resolve();
    }
    const started = performance.now();
    const refreshSeq = ++nextRefreshSeq;
    let observedAtMs: number | undefined;
    let pollStartedAtMs: number | undefined;
    const write = (value: PoolUsage | undefined, at: number, freshnessAt = at, entryObservedAtMs = observedAtMs) => {
      const prevEntry = entries.get(key);
      entries.set(key, {
        value,
        at,
        freshnessAt,
        observedAtMs: entryObservedAtMs ?? prevEntry?.observedAtMs,
        publishedAt: prevEntry?.publishedAt,
        writtenBySeq: Math.max(prevEntry?.writtenBySeq ?? 0, refreshSeq),
      });
      notifyReading(provider, identity, value);
    };
    const newerPublication = () => (entries.get(key)?.publishedAt ?? -Infinity) >= started;
    const outdated = (reading: PoolUsage | undefined, readingObservedAtMs: number | undefined = observedAtMs, readingTimeAtMs: number | undefined = pollStartedAtMs) => {
      if (newerPublication()) return true;
      const current = entries.get(key);
      if ((current?.writtenBySeq ?? 0) > refreshSeq) return true;
      if (readingObservedAtMs !== undefined && current?.observedAtMs !== undefined && current.observedAtMs > readingObservedAtMs) return true;
      if (readingObservedAtMs === undefined && readingTimeAtMs !== undefined && current?.freshnessAt !== undefined && current.freshnessAt > readingTimeAtMs) return true;
      if (bypassCache) return false;
      return current?.publishedAt !== undefined && capturedMs(reading) < capturedMs(current.value);
    };
    const inflightMap = fresh ? freshInflight : quota ? quotaInflight : inflight;
    const run = (async () => {
      // A plain read already in flight may answer from before the quota answer: let it land, then read again.
      if (running) await running;
      let shared: SharedSample | undefined;
      let loaded = false;
      let claimed = false;
      let claimToken: string | undefined;
      let failedPoll = false;
      const acquireClaim = async (): Promise<boolean> => {
        if (opts.shared?.claimOwned) {
          const sentinel = "\u0000error";
          const token = await guarded((s) => s.claimOwned!(provider, identity, claimHoldMs), sentinel);
          if (token === sentinel) {
            claimed = false;
            claimToken = undefined;
            return true; // store error: poll anyway
          }
          if (!token) return false;
          claimed = !sharedDown;
          claimToken = claimed ? token : undefined;
          return true;
        }
        const won = await guarded((s) => s.claim(provider, identity, claimHoldMs), true);
        if (!won) return false;
        claimed = !sharedDown;
        claimToken = undefined;
        return true;
      };
      const useShared = (s: SharedSample): void => {
        const readNow = now();
        const sampleAt = sharedSampleTime(s, readNow);
        if (outdated(s.reading, s.observedAtMs, sampleAt)) return;
        if (provider === "gemini") return useGeminiObservation(identity, s, true);
        if (provider === "claude") {
          const failure = lastFailure.get(key);
          const failureAtMs = failure ? Date.parse(failure.at) : NaN;
          // An older shared reading must never clear a newer local 429 backoff or log a false recovery.
          if (Number.isFinite(failureAtMs) && !(sampleAt > failureAtMs)) return;
          clearBackoffIfClaude(provider, identity, s.reading, sampleAt);
        }
        opts.onRead?.(provider, "shared");
        if (USAGE_READER_PROVIDERS.has(provider)) setState(provider, identity, "ok");
        write(s.reading, readNow - s.ageMs + jitter(), sampleAt, s.observedAtMs);
      };
      /** No figure upstream: the newer of the local figure and the shared one, always stale (display only). */
      const noFigure = async (prev: PoolUsage | undefined): Promise<PoolUsage | undefined> => {
        const local = hasFigure(prev) ? prev : undefined;
        if (opts.shared && !loaded) {
          shared = await loadShared(provider, identity);
          loaded = true;
        }
        const other = shared && hasFigure(shared.reading) ? shared.reading : undefined;
        if (local && other) return staleOf(capturedMs(other) > capturedMs(local) ? other : local);
        return staleOf(local ?? other ?? prev);
      };
      try {
        if (opts.shared) {
          shared = await loadShared(provider, identity);
          loaded = true;
          // A young shared reading answers a plain/auto refresh: the fleet polls each identity about once per ttl
          // (and an automatic proxy-path refresh also reuses readings within `autoMinAgeMs` or exhausted readings within `ttl`).
          if (!fresh) {
            if (!quota && (auto ? autoFreshShared(provider, identity, shared) : young(provider, identity, shared))) return useShared(shared!);
            const beforeClaimObservedAtMs = shared?.observedAtMs;
            const beforeClaimCapturedAtMs = capturedMs(shared?.reading);
            const quotaStartedAt = now();
            const newerQuotaShared = (s: SharedSample | undefined): s is SharedSample => {
              if (!s || !usableShared(provider, s.reading) || s.reading.stale || s.ageMs < 0) return false;
              const readNow = now();
              const sampleAt = sharedSampleTime(s, readNow);
              if (hasCrossedResetBoundary(s.reading, readNow, sampleAt)) return false;
              if (provider === "gemini" && (!validGeminiObservation(identity, s) || readNow - earliestLocalTime(s) >= ttl)) return false;
              if (s.ageMs >= ttl) return false;
              const obsNewer = s.observedAtMs !== undefined && beforeClaimObservedAtMs !== undefined
                ? s.observedAtMs > beforeClaimObservedAtMs
                : false;
              const capNewer = capturedMs(s.reading) > beforeClaimCapturedAtMs;
              if (obsNewer || capNewer) return true;
              // Only fall back to wall-clock start time when there was no prior reading to compare against.
              if (beforeClaimObservedAtMs === undefined && beforeClaimCapturedAtMs === 0) {
                return sampleAt >= quotaStartedAt || (s.observedAtMs !== undefined && s.observedAtMs >= quotaStartedAt);
              }
              return false;
            };
            // One replica claims the poll. The others wait a little for its reading, then re-check the claim so at most one replica polls.
            const won = await acquireClaim();
            if (!won) {
              const end = Date.now() + claimWaitMs;
              while (Date.now() < end) {
                await new Promise((r) => setTimeout(r, Math.min(100, claimWaitMs)));
                shared = await loadShared(provider, identity);
                if (quota) {
                  if (newerQuotaShared(shared)) return useShared(shared!);
                } else if (auto ? autoFreshShared(provider, identity, shared) : young(provider, identity, shared)) {
                  return useShared(shared!);
                }
              }
              const rewon = await acquireClaim();
              if (!rewon) return;
            }
            // Re-check shared freshness after acquiring the claim so a poll that just completed and released
            // does not trigger a duplicate upstream request (e.g. overlapping reset refreshes).
            if (claimed) {
              shared = await loadShared(provider, identity);
              if (quota) {
                if (newerQuotaShared(shared)) return useShared(shared!);
              } else if (auto ? autoFreshShared(provider, identity, shared) : young(provider, identity, shared)) {
                return useShared(shared!);
              }
            }
          }
        }
        if (newerPublication()) return;
        opts.onRead?.(provider, "upstream");
        const sharedGemini = provider === "gemini" && opts.shared !== undefined;
        const futureAtReadMs = sharedGemini && shared && !validGeminiObservation(identity, shared)
          ? shared.observedAtMs
          : undefined;
        observedAtMs = (sharedGemini || (opts.shared && (fresh || auto || quota))) && opts.shared?.observationTime
          ? await guarded((s) => s.observationTime!(), undefined)
          : undefined;
        pollStartedAtMs = now();
        const readStartedAt = sharedGemini ? pollStartedAtMs : undefined;
        let u: PoolUsage | undefined;
        try {
          u = await opts.fetchUsage(provider, identity, fresh || auto || quota ? { fresh: true } : undefined);
        } finally {
          if (!newerPublication()) lastUpstream.set(key, now());
        }
        if (outdated(u ?? entries.get(key)?.value)) return;
        // A reading with no figure (the usage API answered 429, as Anthropic's does for an account at its limit, or was
        // unavailable) keeps the last figure: answering "no limits" for a full account is wrong (T3 showed "No limits reported").
        const prev = entries.get(key)?.value;
        if (readStartedAt !== undefined && u) {
          // Use one timestamp per request, even if writing the observation takes longer.
          let reading = u;
          if (!hasFigure(u) && u.quotaUnknown !== true) {
            failedPoll = true;
            const error = redactText(redactLinks(u.error ?? u.status));
            const lastGood = shared && validGeminiObservation(identity, shared) && hasFigure(shared.reading) ? shared.reading : prev;
            reading = lastGood && hasFigure(lastGood)
              ? { ...lastGood, stale: true, error }
              : { ...u, status: "unavailable", windows: [], error };
          }
          if (observedAtMs !== undefined) {
            await guarded((s) => s.save(provider, identity, reading, 0, observedAtMs, futureAtReadMs), undefined);
          }
          // The store can have a later result or more recent last-good windows.
          const beforeLoad = entries.get(key);
          const latest = await loadShared(provider, identity);
          if (newerPublication()) return;
          const predatesLocalObservation = observedAtMs === undefined && latest
            && earliestLocalTime(latest) < readStartedAt;
          if (latest && validGeminiObservation(identity, latest) && usableShared(provider, latest.reading)
            && !predatesLocalObservation
            && (observedAtMs === undefined || latest.observedAtMs === undefined || latest.observedAtMs >= observedAtMs)) {
            useGeminiObservation(identity, latest, true, beforeLoad, false);
          } else {
            useGeminiObservation(identity, { reading, ageMs: now() - readStartedAt, observedAtMs }, false, beforeLoad);
          }
          return;
        }
        // For claude, "rate-limited" with a figure is the usage endpoint's 429 backoff repeating the last good read: old
        // figures, so stale (shown, never refused on). Codex says "rate-limited" for a live reading at 100%: that one stands.
        const backoff = provider === "claude" && u?.status === "rate-limited";
        if (backoff || (!hasFigure(u) && u?.quotaUnknown !== true)) failedPoll = true;
        noteOutcome(provider, identity, u, backoff);
        const at = now();
        let value: PoolUsage | undefined;
        if (hasFigure(u)) {
          if (backoff) {
            // Keep whichever figure has the newer capture time: never let older disk windows regress a newer shared reading.
            value = hasFigure(prev) && capturedMs(prev) >= capturedMs(u) ? staleOf(prev) : staleOf(u);
          } else {
            value = u;
          }
          if (opts.shared && !backoff) {
            // A last-good read (claude's one-minute file) is older than now: share it with its real age, up to one ttl.
            // A forced fresh read saves with its poll-start observation time (or elapsed age if the store clock failed)
            // and force-overwrites equal timestamps so upgraded accounts replace stale windows without letting an older poll win.
            const elapsedAge = pollStartedAtMs !== undefined ? Math.max(0, at - pollStartedAtMs) : 0;
            const age = fresh || auto || quota
              ? (observedAtMs !== undefined ? 0 : elapsedAge)
              : Math.min(ttl, Math.max(0, at - (Date.parse(u!.capturedAt) || at)));
            const saveObservedAtMs = fresh || auto || quota ? observedAtMs : undefined;
            await guarded((s) => s.save(provider, identity, u!, age, saveObservedAtMs, undefined, fresh), undefined);
          }
        } else if (u?.quotaUnknown === true) {
          // The login changed route (Antigravity to Ultra): the old route's windows stand for nothing now. Keep no last-good figure.
          value = u;
          if (opts.shared) {
            const elapsedAge = pollStartedAtMs !== undefined ? Math.max(0, at - pollStartedAtMs) : 0;
            const age = observedAtMs !== undefined ? 0 : elapsedAge;
            const saveObservedAtMs = fresh || auto || quota ? observedAtMs : undefined;
            await guarded((s) => s.save(provider, identity, u, age, saveObservedAtMs, undefined, fresh), undefined);
          }
        } else {
          value = await noFigure(prev);
        }
        if (!outdated(value)) write(value, at);
      } catch (err) {
        failedPoll = true;
        if (newerPublication()) return;
        noteOutcome(provider, identity, { status: "unavailable", error: err instanceof Error ? err.message : String(err), capturedAt: "" } as PoolUsage, false);
        // Keep the old figure; retry after the next ttl.
        const value = await noFigure(entries.get(key)?.value);
        if (!outdated(value)) write(value, now());
      } finally {
        // Release the claim once a poll succeeds (saved or no-failure) so autoMinAgeMs/ttl throttle non-reset calls
        // while a crossed reset boundary can immediately claim a coordinated refresh without waiting out claimHoldMs.
        // Keeping the claim on failed polls (429, 5xx, errors) across all providers prevents follower storms.
        if (claimed && (newerPublication() || !failedPoll)) {
          const token = claimToken;
          await guarded((s) => s.release(provider, identity, token), undefined);
        }
        inflightMap.delete(key);
      }
    })();
    inflightMap.set(key, run);
    return run;
  };

  return {
    async get(provider: GatewayProvider, identity: string, waitForUltra = false): Promise<PoolUsage | undefined> {
      const key = keyOf(provider, identity);
      if (opts.shared) {
        const beforeLoad = entries.get(key);
        const latest = await loadShared(provider, identity);
        if (latest) {
          if (provider === "gemini") {
            // A different replica's refusal can supersede a local reading before its TTL expires.
            useGeminiObservation(identity, latest, true, beforeLoad);
          } else if (hasFigure(latest.reading) && latest.ageMs >= 0) {
            const current = entries.get(key);
            const sharedNewer = latest.observedAtMs !== undefined && current?.freshnessAt !== undefined && latest.observedAtMs > current.freshnessAt;
            if (!hasFigure(current?.value) || capturedMs(latest.reading) > capturedMs(current?.value) || sharedNewer) {
              const readNow = now();
              const sampleAt = sharedSampleTime(latest, readNow);
              const crossedShared = hasCrossedResetBoundary(latest.reading, readNow, sampleAt);
              const freshShared = latest.ageMs < ttl && !latest.reading.stale && !crossedShared;
              const failure = provider === "claude" ? lastFailure.get(key) : undefined;
              const failureAtMs = failure ? Date.parse(failure.at) : NaN;
              const isRecovery = !Number.isFinite(failureAtMs) || sampleAt > failureAtMs;
              const value = freshShared && isRecovery ? latest.reading : staleOf(latest.reading);
              const at = freshShared && isRecovery ? readNow - latest.ageMs + jitter() : readNow - ttl;
              entries.set(key, {
                value,
                at,
                freshnessAt: sampleAt,
                observedAtMs: latest.observedAtMs,
                publishedAt: current?.publishedAt,
                writtenBySeq: current?.writtenBySeq,
              });
              if (freshShared && isRecovery) {
                opts.onRead?.(provider, "shared");
                if (USAGE_READER_PROVIDERS.has(provider)) setState(provider, identity, "ok");
                clearBackoffIfClaude(provider, identity, latest.reading, sampleAt);
              }
              notifyReading(provider, identity, value);
            }
          }
        }
      }
      const e = entries.get(key);
      const readAt = now();
      const crossed = e ? hasCrossedResetBoundary(e.value, readAt, e.freshnessAt ?? e.at) : false;
      // Only a Limits request can wait for the account-bound OpenCode read. Proxy selection stays non-blocking.
      // Re-read once after the shared poll so login changes and resets still invalidate the result.
      if (waitForUltra && provider === "gemini" && opts.ultraBinding &&
          (!e || crossed || readAt - (e.freshnessAt ?? e.at) >= ttl) &&
          await opts.ultraBinding(identity).catch(() => undefined)) {
        await refresh(provider, identity);
        return this.get(provider, identity);
      }
      if (e?.value?.geminiUltra) {
        const current = await boundToLogin(identity, e.value);
        const expired = now() - (e.freshnessAt ?? e.at) >= ttl;
        if (!current || crossed || e.value.stale || expired) {
          if (!current && entries.get(key) === e) entries.delete(key);
          if (!current || crossed || expired) void refresh(provider, identity);
          return unknownUltraUsage(now(), e.value.error);
        }
        return entries.get(key) === e ? e.value : unknownUltraUsage(now());
      }
      if (!e || readAt - e.at >= ttl || crossed) void refresh(provider, identity);
      if (crossed && hasFigure(e?.value)) return staleOf(e!.value);
      if (provider === "gemini" && opts.shared && e && readAt - (e.freshnessAt ?? e.at) >= ttl && hasFigure(e.value)) return staleOf(e.value);
      return e?.value;
    },
    /** Publishes a confirmed direct reading locally and to the shared cache. */
    async publish(provider: GatewayProvider, identity: string, reading: PoolUsage): Promise<void> {
      const key = keyOf(provider, identity);
      const current = entries.get(key)?.value;
      if (!hasFigure(reading) || reading.stale || (current && !current.stale && capturedMs(current) > capturedMs(reading))) return;
      const age = now() - capturedMs(reading);
      if (age < 0 || age >= ttl) return;
      const sampleAt = now() - age;
      entries.set(key, { value: reading, at: sampleAt, freshnessAt: sampleAt, publishedAt: performance.now() });
      notifyReading(provider, identity, reading);
      lastUpstream.set(key, sampleAt);
      opts.onRead?.(provider, "upstream");
      noteOutcome(provider, identity, reading, false);
      await guarded((s) => s.save(provider, identity, reading, age), undefined);
    },
    /**
     * Publishes an out-of-band low-frequency quota snapshot (for example from `agy usage --json`)
     * locally and to the shared readings store, ordering by `observedAtMs` so an older snapshot
     * never overwrites a newer reading.
     */
    async publishSnapshot(provider: GatewayProvider, identity: string, reading: PoolUsage, observedAtMs: number): Promise<void> {
      if (!hasFigure(reading)) return;
      const key = keyOf(provider, identity);
      const current = entries.get(key);
      const currentAt = current ? (current.freshnessAt ?? current.at) : undefined;
      if (currentAt === undefined || observedAtMs >= currentAt || current?.value?.stale) {
        entries.set(key, { value: reading, at: observedAtMs, freshnessAt: observedAtMs, publishedAt: performance.now() });
        notifyReading(provider, identity, reading);
        lastUpstream.set(key, observedAtMs);
        opts.onRead?.(provider, "shared");
        noteOutcome(provider, identity, reading, false);
      }
      await guarded((s) => s.save(provider, identity, reading, 0, observedAtMs), undefined);
    },
    /** Fills the cache from shared readings at start (warm-up). A reading older than the ttl is shown stale and read again. Never overwrites an entry. */
    seed(rows: Array<SharedReading & { provider: GatewayProvider; identity: string }>): void {
      for (const r of rows) {
        const key = keyOf(r.provider, r.identity);
        if (entries.has(key)) continue;
        if (r.provider === "gemini") {
          if (r.reading.geminiUltra) continue; // Wait for get() to verify the stored account binding.
          if (r.ageMs < 0 && r.observedAtMs !== undefined) futureGemini.set(key, r.observedAtMs);
          else useGeminiObservation(r.identity, r, true);
          continue;
        }
        if (!hasFigure(r.reading)) continue;
        const seedNow = now();
        const sampleAt = sharedSampleTime(r, seedNow);
        const crossed = hasCrossedResetBoundary(r.reading, seedNow, sampleAt);
        if (r.ageMs >= 0 && r.ageMs < ttl && !crossed) {
          entries.set(key, { value: r.reading, at: seedNow - r.ageMs + jitter(), freshnessAt: sampleAt });
          clearBackoffIfClaude(r.provider, r.identity, r.reading, sampleAt);
        } else entries.set(key, { value: staleOf(r.reading), at: seedNow - ttl, freshnessAt: sampleAt });
      }
    },
    /** Fetches now and waits; used at warm-up. */
    prefill: (provider: GatewayProvider, identity: string): Promise<void> => refresh(provider, identity),
    /**
     * Automatic proxy-path refresh: coordinates across replicas via `shared.claim()`, reuses fresh readings
     * within `autoRefreshMinAgeMs` (or exhausted readings within `ttl`), and never hammers upstream in parallel.
     */
    refreshAuto: (provider: GatewayProvider, identity: string): Promise<void> => refresh(provider, identity, "auto"),
    /**
     * Post-quota refresh: bypasses `autoMinAgeMs` / young cached readings so partial readings (e.g. 95%)
     * update immediately after a quota 429, while still coordinating via `shared.claim()` so concurrent
     * replicas never storm upstream or bypass an active failure claim.
     */
    refreshAfterQuota: (provider: GatewayProvider, identity: string): Promise<void> => refresh(provider, identity, "quota"),
    /** Reads the source now (past any shared short-lived cache) and waits; single-flight per member. Used after a quota answer or post-reset reconciliation. */
    refreshNow: (provider: GatewayProvider, identity: string): Promise<void> => refresh(provider, identity, true),
    /** Waits for an older fresh read, then starts a distinct read for a post-action reconciliation. */
    refreshNowAfterInflight: (provider: GatewayProvider, identity: string): Promise<void> => {
      const running = freshInflight.get(keyOf(provider, identity));
      return running ? running.then(() => refresh(provider, identity, true)) : refresh(provider, identity, true);
    },
    /**
     * A manual / force refresh. By default (`minAgeMs = 0`) it ALWAYS bypasses local and shared caches and reads fresh
     * from upstream, overwriting any stale reading. Callers that explicitly pass a positive `minAgeMs` may throttle repeats.
     */
    async refreshManual(provider: GatewayProvider, identity: string, minAgeMs = 0): Promise<boolean> {
      const key = keyOf(provider, identity);
      if (minAgeMs <= 0) {
        const runningPlain = inflight.get(key);
        if (runningPlain) await runningPlain;
        const runningFresh = freshInflight.get(key);
        if (runningFresh) await runningFresh;
        lastUpstream.delete(key);
        await refresh(provider, identity, true);
        return true;
      }
      const runningFresh = freshInflight.get(key);
      if (runningFresh) {
        await runningFresh;
        return false;
      }
      const runningPlain = inflight.get(key);
      if (runningPlain) {
        await runningPlain;
        // A plain read may have answered from a shared reading up to one ttl old: a refresh needs one under `minAgeMs`.
        if (now() - capturedMs(entries.get(key)?.value) < minAgeMs) return false;
      }
      const current = entries.get(key);
      const crossed = current ? hasCrossedResetBoundary(current.value, now(), current.freshnessAt ?? current.at) : false;
      const bindingChanged = current?.value?.geminiUltra !== undefined && !await boundToLogin(identity, current.value);
      const last = lastUpstream.get(key);
      if (last !== undefined && now() - last < minAgeMs && !crossed && !bindingChanged) return false;
      await refresh(provider, identity, true);
      return true;
    },
    /** A new sign-in landed for this member: its old read no longer counts, so the next manual refresh reads again. */
    forgetUpstream(provider: GatewayProvider, identity: string): void {
      lastUpstream.delete(keyOf(provider, identity));
    },
    /** Why the newest upstream read of this member failed, or undefined when the last read worked. The text carries no token. */
    lastFailure(provider: GatewayProvider, identity: string): { error: string; at: string } | undefined {
      return lastFailure.get(keyOf(provider, identity));
    },
    /** Waits for fetches in flight (tests). */
    async idle(): Promise<void> {
      while (inflight.size > 0 || freshInflight.size > 0 || quotaInflight.size > 0) {
        await Promise.all([...inflight.values(), ...freshInflight.values(), ...quotaInflight.values()]);
      }
    },
  };
}
