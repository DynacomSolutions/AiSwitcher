import { createHash } from "node:crypto";
import { SwrCache, type HoardKvClient } from "./kv-cache.ts";

/**
 * Model list cache, one instance per provider. The list of one upstream account (identity) is shared by every app on it and by every gateway replica
 * (L1 memory plus the HoardDB KV, see kv-cache.ts). For Codex, about 45 workers read `GET /models` at once and upstream answered 429
 * to every read (5 Dec 2026), so one read per account is the most the gateway makes at a time (single flight).
 *
 * Fresh for 5 minutes, then stale-while-revalidate for a day. An upstream error is never stored: a stale list is served with 200
 * and the error only starts a short backoff for the revalidation. With no list ever cached the upstream error passes through.
 */

export const CODEX_MODELS_FRESH_MS = 5 * 60_000;
export const CODEX_MODELS_STALE_MS = 24 * 60 * 60_000;
/** After a failed upstream read the account is not read again for this long (per replica). */
export const CODEX_MODELS_RETRY_MS = 30_000;
/** The shared upstream read has its own timeout: it serves every waiting request, so no single client may abort it. */
const UPSTREAM_READ_MS = 15_000;
const FAILURE_BYTES = 64 * 1024;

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
  contentType: string;
  retryAfter?: string;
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
   */
  async read(identity: string, url: string, fetchLive: (signal: AbortSignal) => Promise<Response>): Promise<Response | undefined> {
    const key = createHash("sha256").update(`${this.provider}\u0000${identity}\u0000${url}`).digest("hex").slice(0, 40);
    const t = this.now();
    const before = this.swr.freshness(key, t);
    let loaded = false;
    const value = await this.swr.get(
      key,
      async () => {
        loaded = true;
        if ((this.retryAt.get(key) ?? 0) > this.now()) return undefined;
        this.note("upstream");
        let res: Response;
        try {
          res = await fetchLive(AbortSignal.timeout(UPSTREAM_READ_MS));
        } catch (err) {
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
        this.retryAt.set(key, this.now() + CODEX_MODELS_RETRY_MS);
        this.failures.set(key, { status: res.status, body: text.slice(0, FAILURE_BYTES), contentType, ...(res.headers.get("retry-after") ? { retryAfter: res.headers.get("retry-after")! } : {}) });
        return undefined;
      },
      t,
    );
    if (value) {
      // `loaded` is only exact when nothing was cached: a stale value starts its revalidation in the background.
      if (before === "stale") {
        this.note("stale");
        this.log(JSON.stringify({ event: `${this.provider}_models_stale_served`, identity, failed: this.failures.get(key)?.status ?? null }));
      } else if (before === "fresh" || !loaded) this.note("hit");
      return new Response(value.body, { status: 200, headers: { "content-type": value.contentType } });
    }
    const failure = this.failures.get(key);
    return failure ? new Response(failure.body, { status: failure.status, headers: { "content-type": failure.contentType, ...(failure.retryAfter ? { "retry-after": failure.retryAfter } : {}) } }) : undefined;
  }
}

/** The Codex name of the cache, kept for the code that reads the Codex constants. */
export const CodexModelsCache = ModelsListCache;
