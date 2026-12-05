import { createHash, createHmac } from "node:crypto";
import type { HoardKvClient } from "./kv-cache.ts";
import { GATEWAY_PROVIDERS, type GatewayProvider } from "./types.ts";

/**
 * Pool session affinity: one conversation stays on its own pool member until that member cannot serve it.
 *
 * The rule is fixed (owner rule, 5 Dec 2026):
 *   - A request with a session key and a stored pin prefers the pinned member. `pickIdentity` accepts it only when the member passes
 *     every check that the normal pick applies (not held, not logged out, below the reserve or covered by credits, not excluded).
 *   - Nothing else moves a session. A member with more headroom is NOT a reason to move: there is no balancing move.
 *   - A session with no pin, or whose pinned member cannot serve, goes to the least-used eligible member (the normal pick). The member
 *     that finally served the request becomes the new pin.
 *
 * Affinity never refuses, delays or fails a request. Every error, timeout and missing store falls back to the normal pick.
 * Each provider has its own flag, off by default (`AIS_GATEWAY_AFFINITY_<PROVIDER>`).
 */

/** Longest a pin lives without a served request (sliding). */
export const AFFINITY_DEFAULT_TTL_MINUTES = 360;
/** Most time one request may wait for the shared store when the replica has no pin in memory. After it the request goes on with the normal pick. */
export const AFFINITY_DEFAULT_LOOKUP_MS = 20;
/** A pin in memory is trusted this long before the shared store is read again, in the background. Another replica may have moved the pin. */
export const AFFINITY_L1_TRUST_MS = 60_000;
/** Most pins one replica keeps in memory. */
export const AFFINITY_MAX_ENTRIES = 50_000;
/** Shared store key prefix. */
export const AFFINITY_KV_PREFIX = "affinity:v1:";

const TRUE_VALUES = new Set(["1", "true", "on", "yes"]);

export interface AffinityConfig {
  /** The providers whose pool apps use affinity. Empty: nothing changes. */
  providers: ReadonlySet<GatewayProvider>;
  /** Sliding time to live of a pin, in milliseconds. */
  ttlMs: number;
  /** Most milliseconds a request waits for the shared store. */
  lookupBudgetMs: number;
  /** Optional secret that keys the hash of the shared store key. */
  salt?: string;
}

/** The environment variable that turns affinity on for one provider, for example `AIS_GATEWAY_AFFINITY_GEMINI`. */
export function affinityFlagName(provider: GatewayProvider): string {
  return `AIS_GATEWAY_AFFINITY_${provider.toUpperCase()}`;
}

function positive(raw: string | undefined, fallback: number): number {
  const n = Number(raw ?? "");
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Reads the flags. Every flag is off unless its variable is `1`, `true`, `on` or `yes`.
 * `AIS_GATEWAY_AFFINITY_TTL_MINUTES` (default 360), `AIS_GATEWAY_AFFINITY_LOOKUP_MS` (default 20), `AIS_GATEWAY_AFFINITY_SALT` (optional).
 */
export function affinityConfigFromEnv(env: Record<string, string | undefined> = process.env): AffinityConfig {
  const providers = new Set<GatewayProvider>();
  for (const p of GATEWAY_PROVIDERS) if (TRUE_VALUES.has((env[affinityFlagName(p)] ?? "").trim().toLowerCase())) providers.add(p);
  const salt = env.AIS_GATEWAY_AFFINITY_SALT?.trim();
  return {
    providers,
    ttlMs: Math.round(positive(env.AIS_GATEWAY_AFFINITY_TTL_MINUTES, AFFINITY_DEFAULT_TTL_MINUTES) * 60_000),
    lookupBudgetMs: positive(env.AIS_GATEWAY_AFFINITY_LOOKUP_MS, AFFINITY_DEFAULT_LOOKUP_MS),
    ...(salt ? { salt } : {}),
  };
}

interface Entry {
  member: string;
  /** The pin ends at this time (sliding: each served request moves it). */
  expiresAt: number;
  /** When the shared store was last read or written for this pin. */
  checkedAt: number;
  /** When the shared store was last written for this pin. */
  wroteAt: number;
}

interface Stored {
  member: string;
  at: number;
}

function isStored(v: unknown): v is Stored {
  if (!v || typeof v !== "object") return false;
  const s = v as Partial<Stored>;
  return typeof s.member === "string" && s.member.length > 0 && s.member.length <= 200 && typeof s.at === "number" && Number.isFinite(s.at);
}

export interface AffinityLookup {
  /** The pinned member, when there is one. */
  member?: string;
  /** True when the lookup failed or ran out of time. The request then uses the normal pick. */
  failOpen: boolean;
}

/** Pins of pool sessions: memory in front of the optional shared HoardDB KV. Every method is fail-open and never throws. */
export class PoolAffinity {
  private readonly l1 = new Map<string, Entry>();
  private readonly kv: HoardKvClient | undefined;
  private readonly now: () => number;
  private readonly cfg: AffinityConfig;

  constructor(cfg: AffinityConfig, kv?: HoardKvClient, now: () => number = Date.now) {
    this.cfg = cfg;
    this.kv = kv;
    this.now = now;
  }

  /** True when the flag of this provider is on. */
  enabled(provider: GatewayProvider): boolean {
    return this.cfg.providers.has(provider);
  }

  /** Pins held in memory (tests and metrics). */
  get size(): number {
    return this.l1.size;
  }

  /** The key of one pin. The session id never reaches the shared store in clear text: it can hold a user name. */
  private id(provider: GatewayProvider, app: string, session: string): string {
    const text = `${provider}\n${app}\n${session}`;
    const hex = (this.cfg.salt ? createHmac("sha256", this.cfg.salt) : createHash("sha256")).update(text).digest("hex").slice(0, 40);
    return `${provider}:${hex}`;
  }

  private async readKv(id: string): Promise<Stored | undefined> {
    if (!this.kv) return undefined;
    const v = await this.kv.getJson<unknown>(`${AFFINITY_KV_PREFIX}${id}`);
    if (!isStored(v)) return undefined;
    return v.at + this.cfg.ttlMs > this.now() ? v : undefined;
  }

  private writeKv(id: string, member: string): void {
    if (!this.kv) return;
    try {
      void this.kv.putJson(`${AFFINITY_KV_PREFIX}${id}`, { member, at: this.now() } satisfies Stored, Math.ceil(this.cfg.ttlMs / 1000)).catch(() => undefined);
    } catch {
      // A store that cannot be written never affects the request.
    }
  }

  /** Reads the shared store in the background and adopts a pin that another replica moved. */
  private refresh(id: string, entry: Entry): void {
    void this.readKv(id)
      .then((v) => {
        if (v && this.l1.get(id) === entry) entry.member = v.member;
      })
      .catch(() => undefined);
  }

  /**
   * The pinned member of a session, or none. Memory answers at once. On a memory miss the shared store is read for at most
   * `lookupBudgetMs`: after that the request goes on without a pin (`failOpen`) and the late answer is kept in memory.
   */
  async lookup(provider: GatewayProvider, app: string, session: string): Promise<AffinityLookup> {
    try {
      const id = this.id(provider, app, session);
      const t = this.now();
      const entry = this.l1.get(id);
      if (entry && entry.expiresAt > t) {
        if (this.kv && t - entry.checkedAt >= AFFINITY_L1_TRUST_MS) {
          entry.checkedAt = t;
          this.refresh(id, entry);
        }
        return { member: entry.member, failOpen: false };
      }
      if (entry) this.l1.delete(id);
      if (!this.kv) return { failOpen: false };
      const read = this.readKv(id);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        read.then((v) => ({ v })),
        new Promise<"late">((resolve) => {
          timer = setTimeout(() => resolve("late"), this.cfg.lookupBudgetMs);
        }),
      ]).finally(() => clearTimeout(timer));
      if (outcome === "late") {
        void read
          .then((v) => {
            if (v && !this.l1.has(id)) this.l1.set(id, { member: v.member, expiresAt: this.now() + this.cfg.ttlMs, checkedAt: this.now(), wroteAt: this.now() });
          })
          .catch(() => undefined);
        return { failOpen: true };
      }
      if (!outcome.v) return { failOpen: false };
      const at = this.now();
      this.l1.set(id, { member: outcome.v.member, expiresAt: at + this.cfg.ttlMs, checkedAt: at, wroteAt: at });
      this.trim();
      return { member: outcome.v.member, failOpen: false };
    } catch {
      return { failOpen: true };
    }
  }

  /**
   * A member served the request: it is the pin from now on, and the pin lives one more TTL. The shared store is written without
   * waiting, on a new or moved pin, and at most once per quarter TTL for a pin that stays. Returns false when it could not record.
   */
  record(provider: GatewayProvider, app: string, session: string, member: string): boolean {
    try {
      const id = this.id(provider, app, session);
      const t = this.now();
      const entry = this.l1.get(id);
      if (entry && entry.expiresAt > t && entry.member === member) {
        entry.expiresAt = t + this.cfg.ttlMs;
        if (t - entry.wroteAt >= this.cfg.ttlMs / 4) {
          entry.wroteAt = t;
          this.writeKv(id, member);
        }
        return true;
      }
      this.l1.delete(id); // Insertion order is the age order of the trim.
      this.l1.set(id, { member, expiresAt: t + this.cfg.ttlMs, checkedAt: t, wroteAt: t });
      this.writeKv(id, member);
      this.trim();
      return true;
    } catch {
      return false;
    }
  }

  private trim(): void {
    if (this.l1.size <= AFFINITY_MAX_ENTRIES) return;
    const t = this.now();
    for (const [k, e] of this.l1) if (e.expiresAt <= t) this.l1.delete(k);
    for (const k of this.l1.keys()) {
      if (this.l1.size <= AFFINITY_MAX_ENTRIES) break;
      this.l1.delete(k);
    }
  }
}
