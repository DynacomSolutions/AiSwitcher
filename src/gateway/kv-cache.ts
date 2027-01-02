/**
 * Shared HoardDB KV client and stale-while-revalidate (SWR) cache layer for AIS Gateway.
 *
 * Strictly fail-open: when HoardDB KV is unconfigured, unreachable, slow, or returns 5xx,
 * errors are rate-limited and callers fall back to L1 memory plus the upstream loader.
 */

const DEFAULT_NAMESPACE = "ais-gateway";
const DEFAULT_TIMEOUT_MS = 1_500;
const DEFAULT_LOG_BACKOFF_MS = 60_000;
const MIN_EXPIRATION_TTL_S = 60;

export interface HoardKvClientOptions {
  baseUrl: string;
  namespace?: string;
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  logBackoffMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export interface SwrEnvelope<T> {
  value: T;
  freshUntil: number;
  updatedAt: number;
}

export interface SwrCacheOptions<T> {
  prefix: string;
  freshTtlMs: number;
  staleTtlMs: number;
  kv?: HoardKvClient;
  now?: () => number;
  validate?: (value: unknown) => value is T;
  /** Most entries kept in memory (default 512). Expired entries go first, then the least recently stored. */
  maxEntries?: number;
  /** Most distinct keys this replica writes to the KV store within one stale window (default 1024). Over it a value stays in memory only. */
  maxKvKeys?: number;
}

async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Response body already closed.
  }
}

function errorLabel(err: unknown): string {
  if (err && typeof err === "object" && typeof (err as { name?: unknown }).name === "string") {
    return (err as { name: string }).name;
  }
  return "Error";
}

function isEnvelope<T>(raw: unknown, validate?: (value: unknown) => value is T): raw is SwrEnvelope<T> {
  if (!raw || typeof raw !== "object") return false;
  const candidate = raw as Partial<SwrEnvelope<unknown>>;
  if (typeof candidate.freshUntil !== "number" || !Number.isFinite(candidate.freshUntil)) return false;
  if (typeof candidate.updatedAt !== "number" || !Number.isFinite(candidate.updatedAt)) return false;
  if (!Object.hasOwn(candidate, "value")) return false;
  if (validate && !validate(candidate.value)) return false;
  return true;
}

/** HTTP client for HoardDB KV (`/v1/namespaces/{ns}/values/{key}`). Fail-open on every error. */
export class HoardKvClient {
  private readonly baseUrl: string;
  private readonly namespace: string;
  private readonly token: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly logBackoffMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private lastWarnAt = -Infinity;

  constructor(opts: HoardKvClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.namespace = opts.namespace?.trim() || DEFAULT_NAMESPACE;
    this.token = opts.token?.trim() || undefined;
    this.fetchImpl = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.logBackoffMs = opts.logBackoffMs ?? DEFAULT_LOG_BACKOFF_MS;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((line: string) => console.warn(line));
  }

  private valueUrl(key: string, ttlSeconds?: number): string {
    const base = `${this.baseUrl}/v1/namespaces/${encodeURIComponent(this.namespace)}/values/${encodeURIComponent(key)}`;
    if (ttlSeconds === undefined) return base;
    const ttl = Math.max(MIN_EXPIRATION_TTL_S, Math.ceil(ttlSeconds));
    return `${base}?expiration_ttl=${ttl}`;
  }

  private headers(extra?: Record<string, string>): Headers {
    const h = new Headers(extra);
    if (this.token) h.set("authorization", `Bearer ${this.token}`);
    return h;
  }

  private warnOnce(op: "get" | "put" | "delete", detail: string): void {
    const nowMs = this.now();
    if (nowMs - this.lastWarnAt < this.logBackoffMs) return;
    this.lastWarnAt = nowMs;
    try {
      this.log(JSON.stringify({ event: "kv_cache_error", op, detail }));
    } catch {
      // Logging must never affect the caller.
    }
  }

  /** Like `getJson`, but tells a missing key (404) from a failed read (error, timeout, 5xx, bad body). Never throws. */
  async getJsonResult<T>(key: string): Promise<{ kind: "found"; value: T } | { kind: "missing" } | { kind: "error" }> {
    try {
      const res = await this.fetchImpl(this.valueUrl(key), {
        method: "GET",
        headers: this.headers(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status === 404) {
        await discardBody(res);
        return { kind: "missing" };
      }
      if (!res.ok) {
        await discardBody(res);
        this.warnOnce("get", `http_${res.status}`);
        return { kind: "error" };
      }
      return { kind: "found", value: (await res.json()) as T };
    } catch (err) {
      this.warnOnce("get", errorLabel(err));
      return { kind: "error" };
    }
  }

  async getJson<T>(key: string): Promise<T | undefined> {
    const r = await this.getJsonResult<T>(key);
    return r.kind === "found" ? r.value : undefined;
  }

  /** Stores a JSON value. With `ttlSeconds` omitted the key is durable: no `expiration_ttl` is sent, so it never expires. */
  async putJson(key: string, value: unknown, ttlSeconds?: number): Promise<boolean> {
    try {
      const res = await this.fetchImpl(this.valueUrl(key, ttlSeconds), {
        method: "PUT",
        headers: this.headers({ "content-type": "application/json" }),
        body: JSON.stringify(value),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      await discardBody(res);
      if (!res.ok) {
        this.warnOnce("put", `http_${res.status}`);
        return false;
      }
      return true;
    } catch (err) {
      this.warnOnce("put", errorLabel(err));
      return false;
    }
  }

  async delete(key: string): Promise<boolean> {
    try {
      const res = await this.fetchImpl(this.valueUrl(key), {
        method: "DELETE",
        headers: this.headers(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      await discardBody(res);
      if (res.ok || res.status === 404) return true;
      this.warnOnce("delete", `http_${res.status}`);
      return false;
    } catch (err) {
      this.warnOnce("delete", errorLabel(err));
      return false;
    }
  }
}

/** Builds a HoardKvClient from `AIS_GATEWAY_KV_*` env vars, or returns undefined when unconfigured. */
export function hoardKvFromEnv(
  env: Record<string, string | undefined> = process.env,
  opts: Partial<Omit<HoardKvClientOptions, "baseUrl" | "namespace" | "token">> = {},
): HoardKvClient | undefined {
  const baseUrl = env.AIS_GATEWAY_KV_URL?.trim();
  if (!baseUrl) return undefined;
  const namespace = env.AIS_GATEWAY_KV_NAMESPACE?.trim() || DEFAULT_NAMESPACE;
  const token = env.AIS_GATEWAY_KV_TOKEN?.trim() || undefined;
  return new HoardKvClient({ baseUrl, namespace, token, ...opts });
}

/** Two-tier (L1 memory + optional L2 HoardDB KV) stale-while-revalidate cache. */
export class SwrCache<T> {
  private readonly prefix: string;
  private readonly freshTtlMs: number;
  private readonly staleTtlMs: number;
  private readonly kv: HoardKvClient | undefined;
  private readonly now: () => number;
  private readonly validate: ((value: unknown) => value is T) | undefined;

  private readonly maxEntries: number;
  private readonly maxKvKeys: number;
  private readonly l1 = new Map<string, SwrEnvelope<T>>();
  /** Keys this replica wrote to the KV store, with the time their KV entry ends. */
  private readonly kvWritten = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<T | undefined>>();
  private readonly l2Inflight = new Map<string, Promise<SwrEnvelope<T> | undefined>>();
  private readonly gen = new Map<string, number>();

  constructor(opts: SwrCacheOptions<T>) {
    this.prefix = opts.prefix;
    this.freshTtlMs = opts.freshTtlMs;
    this.staleTtlMs = opts.staleTtlMs;
    this.kv = opts.kv;
    this.now = opts.now ?? Date.now;
    this.validate = opts.validate;
    this.maxEntries = opts.maxEntries ?? 512;
    this.maxKvKeys = opts.maxKvKeys ?? 1024;
  }

  /** Stores in L1 and keeps the map within `maxEntries`: expired entries first, then the oldest. */
  private store(key: string, env: SwrEnvelope<T>, nowMs: number): void {
    this.l1.delete(key);
    this.l1.set(key, env);
    if (this.l1.size <= this.maxEntries) return;
    for (const [k, e] of this.l1) if (!this.isUsable(e, nowMs)) this.l1.delete(k);
    while (this.l1.size > this.maxEntries) {
      const oldest = this.l1.keys().next().value;
      if (oldest === undefined) break;
      this.l1.delete(oldest);
    }
  }

  /** True when this replica may write `key` to the KV store: a known key, or room under the limit after dropping ended ones. */
  private kvRoom(key: string, nowMs: number): boolean {
    if (this.kvWritten.has(key)) return true;
    if (this.kvWritten.size >= this.maxKvKeys) {
      for (const [k, until] of this.kvWritten) if (until <= nowMs) this.kvWritten.delete(k);
      if (this.kvWritten.size >= this.maxKvKeys) return false;
    }
    return true;
  }

  private kvKey(key: string): string {
    return `${this.prefix}${key}`;
  }

  private isFresh(env: SwrEnvelope<T>, nowMs: number): boolean {
    return nowMs < env.freshUntil;
  }

  private isUsable(env: SwrEnvelope<T>, nowMs: number): boolean {
    return nowMs < env.updatedAt + this.staleTtlMs;
  }

  private ttlSeconds(): number {
    return Math.max(MIN_EXPIRATION_TTL_S, Math.ceil(this.staleTtlMs / 1000));
  }

  /** Returns the L1 value if present and within the stale window, without triggering I/O. */
  peek(key: string, nowMs = this.now()): T | undefined {
    const hit = this.l1.get(key);
    if (!hit || !this.isUsable(hit, nowMs)) return undefined;
    return hit.value;
  }

  /** Returns the L1 envelope (value + timestamps) if present and within the stale window, without triggering I/O. */
  peekEnvelope(key: string, nowMs = this.now()): SwrEnvelope<T> | undefined {
    const hit = this.l1.get(key);
    if (!hit || !this.isUsable(hit, nowMs)) return undefined;
    return hit;
  }

  /** Reads an existing cached envelope from L1 or L2 without running any upstream loader. */
  async readCachedEnvelope(key: string, nowMs = this.now()): Promise<SwrEnvelope<T> | undefined> {
    const local = this.peekEnvelope(key, nowMs);
    if (local) return local;
    if (!this.kv) return undefined;
    const genBeforeKv = this.gen.get(key) ?? 0;
    const l2 = await this.readL2(key);
    if (l2 && (this.gen.get(key) ?? 0) === genBeforeKv && this.isUsable(l2, nowMs)) {
      this.store(key, l2, nowMs);
      return l2;
    }
    return undefined;
  }

  /** `fresh` or `stale` for an L1 value in the stale window, else undefined. No I/O. */
  freshness(key: string, nowMs = this.now()): "fresh" | "stale" | undefined {
    const hit = this.l1.get(key);
    if (!hit || !this.isUsable(hit, nowMs)) return undefined;
    return this.isFresh(hit, nowMs) ? "fresh" : "stale";
  }

  /** Updates L1 immediately and fire-and-forget writes L2 with the stale TTL. */
  set(key: string, value: T, nowMs = this.now()): void {
    const env: SwrEnvelope<T> = {
      value,
      freshUntil: nowMs + this.freshTtlMs,
      updatedAt: nowMs,
    };
    this.store(key, env, nowMs);
    if (this.kv && this.kvRoom(key, nowMs)) {
      this.kvWritten.set(key, nowMs + this.staleTtlMs);
      void this.kv.putJson(this.kvKey(key), env, this.ttlSeconds()).catch(() => undefined);
    }
  }

  /** Clears L1, bumps the generation guard so in-flight loads cannot overwrite, and deletes L2. */
  invalidate(key: string): void {
    this.gen.set(key, (this.gen.get(key) ?? 0) + 1);
    this.l1.delete(key);
    this.kvWritten.delete(key);
    this.inflight.delete(key);
    this.l2Inflight.delete(key);
    if (this.kv) {
      void this.kv.delete(this.kvKey(key)).catch(() => undefined);
    }
  }

  private readL2(key: string): Promise<SwrEnvelope<T> | undefined> {
    if (!this.kv) return Promise.resolve(undefined);
    const existing = this.l2Inflight.get(key);
    if (existing) return existing;
    const p = this.kv
      .getJson<unknown>(this.kvKey(key))
      .then((raw) => (isEnvelope<T>(raw, this.validate) ? raw : undefined))
      .catch(() => undefined)
      .finally(() => {
        if (this.l2Inflight.get(key) === p) this.l2Inflight.delete(key);
      });
    this.l2Inflight.set(key, p);
    return p;
  }

  private runLoad(key: string, load: () => Promise<T | undefined>, nowMs?: number): Promise<T | undefined> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const expectedGen = this.gen.get(key) ?? 0;
    const p = Promise.resolve()
      .then(load)
      .then(
        (val) => {
          if (val !== undefined && (this.gen.get(key) ?? 0) === expectedGen) {
            this.set(key, val, nowMs ?? this.now());
          }
          return val;
        },
        () => undefined,
      )
      .finally(() => {
        if (this.inflight.get(key) === p) this.inflight.delete(key);
      });
    this.inflight.set(key, p);
    return p;
  }

  /**
   * Reads a cached value with stale-while-revalidate semantics across L1 memory and L2 HoardDB KV.
   * Fresh hits return immediately; stale hits return immediately and trigger one coalesced background refresh;
   * misses run one coalesced foreground load.
   */
  async get(key: string, load: () => Promise<T | undefined>, nowMs?: number): Promise<T | undefined> {
    const t = nowMs ?? this.now();
    const hit = this.l1.get(key);
    if (hit) {
      if (this.isFresh(hit, t)) return hit.value;
      if (this.isUsable(hit, t)) {
        void this.runLoad(key, load, nowMs);
        return hit.value;
      }
    }

    if (this.kv) {
      const genBeforeKv = this.gen.get(key) ?? 0;
      const l2 = await this.readL2(key);
      if (l2 && (this.gen.get(key) ?? 0) === genBeforeKv) {
        if (this.isFresh(l2, t)) {
          this.store(key, l2, t);
          return l2.value;
        }
        if (this.isUsable(l2, t)) {
          this.store(key, l2, t);
          void this.runLoad(key, load, nowMs);
          return l2.value;
        }
      }
    }

    return this.runLoad(key, load, nowMs);
  }
}
