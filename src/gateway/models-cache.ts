import { createHash } from "node:crypto";
import { SwrCache, type HoardKvClient } from "./kv-cache.ts";

/**
 * Model list cache, one instance per provider. The list of one upstream account (identity) is shared by every app on it and by every gateway replica
 * (L1 memory plus the HoardDB KV, see kv-cache.ts). For Codex, about 45 workers read `GET /models` at once and upstream answered 429
 * to every read (5 Dec 2026), so one read per account is the most the gateway makes at a time (single flight).
 *
 * Fresh for 5 minutes, then stale-while-revalidate for a day. Only list reads are cached (never `/models/<id>`). An upstream error is never stored as a list: a stale list is served with 200
 * and the error only starts a short backoff for the revalidation. With no list ever cached the upstream error passes through.
 */

export const CODEX_MODELS_FRESH_MS = 5 * 60_000;
export const CODEX_MODELS_STALE_MS = 24 * 60 * 60_000;
/** After a failed upstream read the account is not read again for this long (per replica). */
export const CODEX_MODELS_RETRY_MS = 30_000;
/** The shared upstream read has its own timeout: it serves every waiting request, so no single client may abort it. */
const UPSTREAM_READ_MS = 15_000;
const FAILURE_BYTES = 64 * 1024;
/** At most this many remembered failures per cache; the oldest go first. Entries also end with their retry window. */
const MAX_FAILURES = 256;
/** Request headers that change what a list read answers. They are part of the key, so one caller's header set never decides for another. */
export const LIST_KEY_HEADERS: readonly string[] = ["x-grok-client-version", "anthropic-version", "anthropic-beta"];
const SKIP_REPLAY_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-authenticate", "proxy-authorization", "content-encoding", "content-length"]);

/** The list-relevant part of a request's headers, as one key part. */
export function listKeyHeaders(incoming: Headers | undefined): string {
  if (!incoming) return "";
  return LIST_KEY_HEADERS.map((h) => `${h}=${incoming.get(h) ?? ""}`).join("\n");
}

/** Providers without this cache, and why: gemini (its list carries live quota and has its own GeminiState cache of model ids). */
export const MODELS_CACHE_EXEMPT: readonly string[] = ["gemini"];

export type CodexModelsEvent = "hit" | "stale" | "upstream" | "upstream_error";

interface CachedList {
  body: string;
  contentType: string;
}
interface CachedFailure {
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

function hasModels(body: string): boolean {
  try {
    const j = JSON.parse(body) as { models?: unknown; data?: unknown };
    // An empty list is not a list worth keeping: it must never replace a good one.
    const arr = Array.isArray(j?.models) ? j.models : Array.isArray(j?.data) ? j.data : undefined;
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
        this.failures.delete(k);
      }
    }
    for (const m of [this.retryAt, this.failures] as Array<Map<string, unknown>>) {
      while (m.size >= MAX_FAILURES) {
        const oldest = m.keys().next().value;
        if (oldest === undefined) break;
        m.delete(oldest);
      }
    }
  }

  private readonly swr: SwrCache<CachedList>;
  private readonly failures = new Map<string, CachedFailure>();
  private readonly retryAt = new Map<string, number>();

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
    let live: { status: number; body: string; headers: Array<[string, string]> } | undefined;
    const pending = this.swr.get(
      key,
      async () => {
        loaded = true;
        if ((this.retryAt.get(key) ?? 0) > this.now()) return undefined;
        this.note("upstream");
        let res: Response;
        try {
          res = await fetchLive(AbortSignal.timeout(UPSTREAM_READ_MS));
        } catch (err) {
          this.prune();
          this.retryAt.delete(key);
          this.retryAt.set(key, this.now() + CODEX_MODELS_RETRY_MS);
          this.note("upstream_error");
          throw err;
        }
        const text = await res.text().catch(() => "");
        const contentType = res.headers.get("content-type") ?? "application/json";
        if (res.ok && hasModels(text)) {
          this.failures.delete(key);
          this.retryAt.delete(key);
          return { body: text, contentType };
        }
        // Never cache an error. Keep it only to hand it to a caller that has no list.
        this.note("upstream_error");
        this.prune();
        this.retryAt.delete(key);
        this.retryAt.set(key, this.now() + CODEX_MODELS_RETRY_MS);
        const headers = replayHeaders(res);
        live = { status: res.status, body: text, headers };
        this.failures.delete(key);
        // A body over the cap is not stored: the caller that made the read gets it whole, the others read again after the backoff.
        if (text.length <= FAILURE_BYTES) this.failures.set(key, { status: res.status, body: text, headers });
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
      // A value read from the KV layer is in L1 now: its state after the read tells a stale one (revalidation starts in the background).
      const state = before ?? this.swr.freshness(key, t);
      if (state === "stale") {
        this.note("stale");
        this.log(JSON.stringify({ event: `${this.provider}_models_stale_served`, identity, failed: this.failures.get(key)?.status ?? null }));
      } else if (state === "fresh" || !loaded) this.note("hit");
      return new Response(value.body, { status: 200, headers: { "content-type": value.contentType } });
    }
    // The caller that made the read gets the error whole. Another caller gets the stored copy while the backoff lasts.
    if (live) return new Response(live.body, { status: live.status, headers: live.headers });
    const failure = this.failures.get(key);
    if (!failure || (this.retryAt.get(key) ?? 0) <= this.now()) return undefined;
    return new Response(failure.body, { status: failure.status, headers: failure.headers });
  }
}

/** The Codex name of the cache, kept for the code that reads the Codex constants. */
export const CodexModelsCache = ModelsListCache;
