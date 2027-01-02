import { createHash } from "node:crypto";
import { SwrCache, type HoardKvClient } from "./kv-cache.ts";

/**
 * Model list cache, one instance per provider. The list of one upstream account (identity) is shared by every app on it and by every gateway replica
 * (L1 memory plus the HoardDB KV, see kv-cache.ts). For Codex, about 45 workers read `GET /models` at once and upstream answered 429
 * to every read (5 Dec 2026), so one read per account is the most the gateway makes at a time (single flight).
 *
 * Fresh for 5 minutes, then stale-while-revalidate for a day. Only list reads are cached (never `/models/<id>`). An upstream error is never stored as a list: a stale list is served with 200
 * and the error only starts a short backoff for that background revalidation. A key with no list is never refused: it always calls upstream, and parallel callers
 * share that one read (single flight). The error of that read goes to the callers that waited for it and is never stored for a later caller.
 */

export const CODEX_MODELS_FRESH_MS = 5 * 60_000;
export const CODEX_MODELS_STALE_MS = 24 * 60 * 60_000;
/** After a failed upstream read the account is not read again for this long (per replica). */
export const CODEX_MODELS_RETRY_MS = 30_000;
/** The shared upstream read has its own timeout: it serves every waiting request, so no single client may abort it. */
const UPSTREAM_READ_MS = 15_000;
/** At most this many backoff entries per cache; the oldest go first. Entries also end with their retry window. */
const MAX_FAILURES = 256;
/** Request headers that change what a list read answers. They are part of the key, so one caller's header set never decides for another. */
export const LIST_KEY_HEADERS: readonly string[] = ["x-grok-client-version", "anthropic-version", "anthropic-beta"];
const SKIP_REPLAY_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-authenticate", "proxy-authorization", "content-encoding", "content-length"]);

const TOKEN = /^[A-Za-z0-9._:-]{1,64}$/;
const MAX_TOKENS = 16;
/** Query parameters a cached list read may carry. Any other parameter (paging, filters) makes the read live and uncached. */
const LIST_QUERY = { client_version: /^[A-Za-z0-9._-]{1,32}$/, limit: /^[0-9]{1,4}$/ } as const;

/** The list-relevant part of a request's headers as one key part: values sorted and deduplicated. Undefined when a value has an odd shape. */
export function listKeyHeaders(incoming: Headers | undefined): string | undefined {
  if (!incoming) return "";
  const parts: string[] = [];
  for (const h of LIST_KEY_HEADERS) {
    const tokens = [...new Set((incoming.get(h) ?? "").split(",").map((v) => v.trim()).filter((v) => v !== ""))].sort();
    if (tokens.length > MAX_TOKENS || tokens.some((v) => !TOKEN.test(v))) return undefined;
    parts.push(`${h}=${tokens.join(",")}`);
  }
  return parts.join("\n");
}

/**
 * The URL (query whitelisted and sorted) and header key of a cacheable list read, or undefined when the read must go live uncached.
 * This keeps the key space small: a caller cannot create keys with random query values or header values.
 */
export function listCacheRequest(url: string, incoming: Headers | undefined): { url: string; headerKey: string } | undefined {
  const headerKey = listKeyHeaders(incoming);
  if (headerKey === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of parsed.searchParams) {
    const rule = (LIST_QUERY as Record<string, RegExp>)[k];
    if (!rule || !rule.test(v)) return undefined;
    pairs.push([k, v]);
  }
  pairs.sort((x, y) => (x[0] === y[0] ? (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0) : x[0] < y[0] ? -1 : 1));
  const dedup = pairs.filter((p, i) => i === 0 || p[0] !== pairs[i - 1]![0] || p[1] !== pairs[i - 1]![1]);
  if (new Set(dedup.map((p) => p[0])).size !== dedup.length) return undefined;
  parsed.search = new URLSearchParams(dedup).toString();
  return { url: parsed.toString(), headerKey };
}

/** Providers without this cache, and why: gemini (its list carries live quota and has its own GeminiState cache of model ids). */
export const MODELS_CACHE_EXEMPT: readonly string[] = ["gemini"];

/** Headers exposing model-list freshness and explicit age when a cached or stale catalogue is served. */
export const MODELS_CACHE_HEADER = "x-ais-models-cache";
export const MODELS_AGE_HEADER = "x-ais-models-age-seconds";
export const MODELS_UPDATED_AT_HEADER = "x-ais-models-updated-at";
export const MODELS_STALE_REASON_HEADER = "x-ais-models-stale-reason";

export type CodexModelsEvent = "hit" | "stale" | "upstream" | "upstream_error";

interface CachedList {
  body: string;
  contentType: string;
}
interface LiveFailure {
  status: number;
  body: string;
  headers: Array<[string, string]>;
}

function replayHeaders(res: Response): Array<[string, string]> {
  const drop = new Set((res.headers.get("connection") ?? "").split(",").map((n) => n.trim().toLowerCase()));
  const out: Array<[string, string]> = [];
  res.headers.forEach((v, k) => {
    if (!SKIP_REPLAY_HEADERS.has(k) && !drop.has(k)) out.push([k, v]);
  });
  return out;
}

const isList = (v: unknown): v is CachedList => typeof v === "object" && v !== null && typeof (v as CachedList).body === "string" && typeof (v as CachedList).contentType === "string";

function extractModelIds(body: string): Set<string> | undefined {
  try {
    const j = JSON.parse(body) as { models?: unknown; data?: unknown; items?: unknown };
    const arr = Array.isArray(j?.models) ? j.models : Array.isArray(j?.data) ? j.data : Array.isArray(j?.items) ? j.items : undefined;
    if (!arr || arr.length === 0) return undefined;
    const ids = new Set<string>();
    for (const e of arr) {
      if (typeof e !== "object" || e === null || Array.isArray(e)) continue;
      const rec = e as Record<string, unknown>;
      if (rec.visibility === "hide" || rec.visibility === "hidden" || rec.visibility === "none") continue;
      const n = typeof rec.slug === "string" ? rec.slug : typeof rec.id === "string" ? rec.id : typeof rec.name === "string" && rec.name.startsWith("models/") ? rec.name.slice(7) : undefined;
      if (n && n.length > 0) ids.add(n);
    }
    return ids.size > 0 ? ids : undefined;
  } catch {
    return undefined;
  }
}

function hasModels(body: string): boolean {
  try {
    const j = JSON.parse(body) as { models?: unknown; data?: unknown; items?: unknown };
    // An empty list is not a list worth keeping: it must never replace a good one.
    const arr = Array.isArray(j?.models) ? j.models : Array.isArray(j?.data) ? j.data : Array.isArray(j?.items) ? j.items : undefined;
    return arr !== undefined && arr.length > 0;
  } catch {
    return false;
  }
}

export class ModelsListCache {
  /** Drops what ended and, over the limit, the oldest entries of both maps. */
  private prune(): void {
    const t = this.now();
    for (const [k, until] of this.retryAt) {
      if (until <= t) {
        this.retryAt.delete(k);
      }
    }
    while (this.retryAt.size >= MAX_FAILURES) {
      const oldest = this.retryAt.keys().next().value;
      if (oldest === undefined) break;
      this.retryAt.delete(oldest);
    }
  }

  /** Starts the backoff of a background revalidation. Only a key that has a list gets one: a key without a list always calls upstream. */
  private backoff(key: string): void {
    if (this.swr.peek(key) === undefined) return;
    this.prune();
    this.retryAt.delete(key);
    this.retryAt.set(key, this.now() + CODEX_MODELS_RETRY_MS);
  }

  private readonly swr: SwrCache<CachedList>;
  /** The error of the read in flight, only for the callers that wait for it. It ends with that read. */
  private readonly flightError = new Map<string, LiveFailure>();
  private readonly retryAt = new Map<string, number>();
  /** Latest known model ids (slug/id) advertised by each identity from its cached list, keyed with raw body to skip re-parsing on cache hits. */
  private readonly memberModels = new Map<string, { body: string; ids: Set<string> }>();

  /** Returns the cached advertised model ids for `identity`, or undefined when no list has been cached yet. */
  modelsFor(identity: string): ReadonlySet<string> | undefined {
    return this.memberModels.get(identity)?.ids;
  }

  private rememberModels(identity: string, body: string): void {
    if (this.memberModels.get(identity)?.body === body) return;
    const ids = extractModelIds(body);
    if (ids) this.memberModels.set(identity, { body, ids });
  }

  constructor(
    private readonly provider: string,
    kv: HoardKvClient | undefined,
    private readonly note: (event: CodexModelsEvent) => void,
    private readonly log: (line: string) => void,
    private readonly now: () => number,
  ) {
    this.swr = new SwrCache<CachedList>({ prefix: `${provider}-models:`, freshTtlMs: CODEX_MODELS_FRESH_MS, staleTtlMs: CODEX_MODELS_STALE_MS, kv, now, validate: isList });
  }

  /**
   * The list of `identity` for `url` (the query holds `client_version`, so it is part of the key). `fetchLive` makes the one upstream
   * call. Returns a 200 answer, the upstream error when nothing was ever cached, or undefined when the account could not be reached.
   * `headerKey` (see `listKeyHeaders`) separates callers whose headers change the answer. Codex keeps its original key (no provider, no headers).
   * `signal` is the client's: a client that leaves stops waiting, the shared read goes on for the others.
   */
  async read(identity: string, url: string, fetchLive: (signal: AbortSignal) => Promise<Response>, opts: { headerKey?: string; signal?: AbortSignal } = {}): Promise<Response | undefined> {
    const parts = this.provider === "codex" ? [identity, url] : [this.provider, identity, url, opts.headerKey ?? ""];
    const key = createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 40);
    if (opts.signal?.aborted) throw new DOMException("aborted", "AbortError");
    const t = this.now();
    const before = this.swr.freshness(key, t);
    let loaded = false;
    let live: LiveFailure | undefined;
    const pending = this.swr.get(
      key,
      async () => {
        loaded = true;
        // The backoff only spares the provider a background revalidation of a key that has a list to serve. A key without one always calls upstream.
        if ((this.retryAt.get(key) ?? 0) > this.now() && this.swr.peek(key) !== undefined) return undefined;
        this.note("upstream");
        let res: Response;
        try {
          res = await fetchLive(AbortSignal.timeout(UPSTREAM_READ_MS));
        } catch (err) {
          this.backoff(key);
          this.note("upstream_error");
          throw err;
        }
        const text = await res.text().catch(() => "");
        const contentType = res.headers.get("content-type") ?? "application/json";
        if (res.ok && hasModels(text)) {
          this.retryAt.delete(key);
          this.rememberModels(identity, text);
          return { body: text, contentType };
        }
        // Never cache an error. Hand it only to the callers that wait for this read.
        this.note("upstream_error");
        this.backoff(key);
        live = { status: res.status, body: text, headers: replayHeaders(res) };
        this.flightError.set(key, live);
        setTimeout(() => {
          if (this.flightError.get(key) === live) this.flightError.delete(key);
        }, 0);
        return undefined;
      },
      t,
    );
    let value: CachedList | undefined;
    const signal = opts.signal;
    if (signal) {
      let onAbort: (() => void) | undefined;
      const gone = new Promise<never>((_, reject) => {
        onAbort = () => reject(new DOMException("aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
      });
      gone.catch(() => undefined);
      try {
        value = await Promise.race([pending, gone]);
      } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
    } else value = await pending;
    if (value) {
      this.rememberModels(identity, value.body);
      // A value read from the KV layer is in L1 now: its state after the read tells a stale one (revalidation starts in the background).
      const state = before ?? (loaded ? undefined : this.swr.freshness(key, t));
      const env = this.swr.peekEnvelope(key, t);
      const updatedAt = env?.updatedAt ?? t;
      const ageSeconds = Math.max(0, Math.floor((t - updatedAt) / 1000));
      const headers = new Headers({
        "content-type": value.contentType,
        [MODELS_UPDATED_AT_HEADER]: new Date(updatedAt).toISOString(),
      });
      if (state === "stale") {
        this.note("stale");
        this.log(JSON.stringify({ event: `${this.provider}_models_stale_served`, identity, failed: live?.status ?? null, ageSeconds }));
        headers.set("age", String(ageSeconds));
        headers.set(MODELS_CACHE_HEADER, "stale");
        headers.set(MODELS_AGE_HEADER, String(ageSeconds));
        headers.set(MODELS_STALE_REASON_HEADER, "upstream_error");
      } else {
        if (state === "fresh" || !loaded) this.note("hit");
        headers.set(MODELS_CACHE_HEADER, "fresh");
        headers.set(MODELS_AGE_HEADER, String(ageSeconds));
      }
      return new Response(value.body, { status: 200, headers });
    }
    // The callers that waited for the read get its error whole. A later caller starts a new read.
    const failure = live ?? this.flightError.get(key);
    return failure ? new Response(failure.body, { status: failure.status, headers: failure.headers }) : undefined;
  }
}

/** The Codex name of the cache, kept for the code that reads the Codex constants. */
export const CodexModelsCache = ModelsListCache;
