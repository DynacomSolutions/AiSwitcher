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
 * Affinity never refuses, delays or fails a request. Every error, timeout and missing store falls back to the normal pick. A lookup that
 * failed open writes NOTHING afterwards (no store write, no memory write): the real pin may still stand in the store.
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
const FALSE_VALUES = new Set(["0", "false", "off", "no"]);
/** Providers whose pool session affinity is enabled by default when their env flag is unset. */
const DEFAULT_ON_PROVIDERS: ReadonlySet<GatewayProvider> = new Set(["codex"]);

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
 * Reads the flags. `codex` is on by default when unset (explicit `0`, `false`, `off` or `no` disables it);
 * every other provider flag is off unless its variable is `1`, `true`, `on` or `yes`.
 * `AIS_GATEWAY_AFFINITY_TTL_MINUTES` (default 360), `AIS_GATEWAY_AFFINITY_LOOKUP_MS` (default 20), `AIS_GATEWAY_AFFINITY_SALT` (optional).
 */
export function affinityConfigFromEnv(env: Record<string, string | undefined> = process.env): AffinityConfig {
  const providers = new Set<GatewayProvider>();
  for (const p of GATEWAY_PROVIDERS) {
    const raw = env[affinityFlagName(p)];
    const norm = (raw ?? "").trim().toLowerCase();
    if (DEFAULT_ON_PROVIDERS.has(p)) {
      if (raw === undefined || norm === "" ? true : !FALSE_VALUES.has(norm) && TRUE_VALUES.has(norm)) providers.add(p);
    } else if (TRUE_VALUES.has(norm)) {
      providers.add(p);
    }
  }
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
  /** True when the store read failed or ran out of time. The request then uses the normal pick, and the caller must NOT record a pin for it. */
  failOpen: boolean;
  /** The time (ms) at which this call read the pin from the shared store, when it did (not when memory answered). See `recentRead`. */
  readAt?: number;
}

type Read = { kind: "found"; stored: Stored } | { kind: "missing" } | { kind: "error" };

/** How long a late "missing" answer of the store counts as a clean miss in memory (a store slower than the lookup budget would never give one). */
export const AFFINITY_MISS_MARKER_MS = 30_000;
const MAX_MISS_MARKERS = 10_000;

/** Pins of pool sessions: memory in front of the optional shared HoardDB KV. Every method is fail-open and never throws. */
export class PoolAffinity {
  private readonly l1 = new Map<string, Entry>();
  /** Sessions the store answered "missing" for after the lookup budget had passed, by marker end time. */
  private readonly misses = new Map<string, number>();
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

  /** One store read. A missing key (or an expired or malformed value) is `missing`; only a failed read is `error`. Without a store: `missing`. */
  private async readKv(id: string): Promise<Read> {
    if (!this.kv) return { kind: "missing" };
    const r = await this.kv.getJsonResult<unknown>(`${AFFINITY_KV_PREFIX}${id}`);
    if (r.kind === "error") return r;
    if (r.kind === "missing" || !isStored(r.value) || r.value.at + this.cfg.ttlMs <= this.now()) return { kind: "missing" };
    return { kind: "found", stored: r.value };
  }

  /** A store read that waits at most the lookup budget. `late` means it ran past the budget: the read goes on, and `then` gets its answer. */
  private async readWithinBudget(id: string, then: (r: Read) => void): Promise<Read | "late"> {
    const read = this.readKv(id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      read,
      new Promise<"late">((resolve) => {
        timer = setTimeout(() => resolve("late"), this.cfg.lookupBudgetMs);
      }),
    ]).finally(() => clearTimeout(timer));
    if (outcome === "late") void read.then(then).catch(() => undefined);
    return outcome;
  }

  private writeKv(id: string, member: string): void {
    if (!this.kv) return;
    try {
      void this.kv.putJson(`${AFFINITY_KV_PREFIX}${id}`, { member, at: this.now() } satisfies Stored, Math.ceil(this.cfg.ttlMs / 1000)).catch(() => undefined);
    } catch {
      // A store that cannot be written never affects the request.
    }
  }

  /** Marks the entry as the most recently used (the trim drops the least recently used first). */
  private touch(id: string, entry: Entry): void {
    this.l1.delete(id);
    this.l1.set(id, entry);
  }

  /** A pin read from the store enters memory. Its write time is the stored one, so a pin that is about to age out is refreshed by the next served request. */
  private adopt(id: string, member: string, storedAt: number): void {
    const t = this.now();
    this.l1.set(id, { member, expiresAt: t + this.cfg.ttlMs, checkedAt: t, wroteAt: Math.min(storedAt, t) });
    this.misses.delete(id);
    this.trim();
  }

  private noteMiss(id: string): void {
    if (this.misses.size >= MAX_MISS_MARKERS) {
      const oldest = this.misses.keys().next();
      if (!oldest.done) this.misses.delete(oldest.value);
    }
    this.misses.set(id, this.now() + AFFINITY_MISS_MARKER_MS);
  }

  /** Reads the shared store in the background and adopts a pin that another replica moved. */
  private refresh(id: string, entry: Entry): void {
    void this.readKv(id)
      .then((r) => {
        if (r.kind !== "found" || this.l1.get(id) !== entry) return;
        const writtenAt = Math.min(r.stored.at, this.now());
        // The stored write time is the truth: a write that failed must not count as done (the pin would then end up to half a TTL early).
        if (r.stored.member === entry.member) entry.wroteAt = writtenAt;
        else {
          entry.member = r.stored.member;
          entry.wroteAt = writtenAt;
        }
      })
      .catch(() => undefined);
  }

  /**
   * The pinned member of a session, or none. Memory answers at once. On a memory miss the shared store is read for at most
   * `lookupBudgetMs`. A store that fails or does not answer in time gives `failOpen`: the request goes on with the normal pick and the
   * caller records nothing for it, because the real pin may still stand in the store. A late answer is kept in memory: a pin is adopted,
   * and a "missing" answer is remembered for a short time. While that marker lives the store is still read within the budget (a pin that
   * another replica wrote must be found); only a read that is late again gives the clean miss, so that the session can be pinned.
   */
  async lookup(provider: GatewayProvider, app: string, session: string): Promise<AffinityLookup> {
    try {
      const id = this.id(provider, app, session);
      const t = this.now();
      const entry = this.l1.get(id);
      if (entry && entry.expiresAt > t) {
        this.touch(id, entry);
        if (this.kv && t - entry.checkedAt >= AFFINITY_L1_TRUST_MS) {
          entry.checkedAt = t;
          this.refresh(id, entry);
        }
        return { member: entry.member, failOpen: false };
      }
      if (entry) this.l1.delete(id);
      if (!this.kv) return { failOpen: false };
      // A live miss marker does not skip the read: another replica may have pinned the session since the late "missing" answer, and
      // `record` would then write over that pin. Only a late answer (a store that is always slow) falls back to the clean miss.
      const marker = this.misses.get(id);
      const markerLive = marker !== undefined && marker > t;
      if (marker !== undefined && !markerLive) this.misses.delete(id);
      const outcome = await this.readWithinBudget(id, (r) => {
        if (r.kind === "found" && !this.l1.has(id)) this.adopt(id, r.stored.member, r.stored.at);
        else if (r.kind === "missing" && !this.l1.has(id)) this.noteMiss(id);
        else if (r.kind === "error") this.misses.delete(id); // A store that now fails is not a clean miss: the next lookup fails open.
      });
      // A late read gives the clean miss only while a marker lives (the store answered "missing" late before). The request cannot know
      // whether this read is late with an error: a late error removes the marker, so the lookup after it fails open.
      if (outcome === "late") return { failOpen: !markerLive };
      if (outcome.kind === "error") return { failOpen: true };
      if (outcome.kind === "missing") {
        this.misses.delete(id);
        return { failOpen: false };
      }
      this.adopt(id, outcome.stored.member, outcome.stored.at);
      return { member: outcome.stored.member, failOpen: false, readAt: this.now() };
    } catch {
      return { failOpen: true };
    }
  }

  /** True when a store read at `readAt` is younger than the lookup budget: a second read for the same request would repeat it. */
  recentRead(readAt: number): boolean {
    return this.now() - readAt < this.cfg.lookupBudgetMs;
  }

  /**
   * The pin as the shared store holds it now, read within the lookup budget, for a request whose preferred member could not serve: another
   * replica may have moved the pin, and a replica with an old copy must not move the session to a third member. Memory takes the stored pin.
   * Returns undefined when the store has none, fails or is too slow.
   */
  async reread(provider: GatewayProvider, app: string, session: string): Promise<string | undefined> {
    try {
      if (!this.kv) return undefined;
      const id = this.id(provider, app, session);
      const outcome = await this.readWithinBudget(id, () => undefined);
      if (outcome === "late" || outcome.kind !== "found") return undefined;
      const entry = this.l1.get(id);
      if (entry) {
        entry.member = outcome.stored.member;
        entry.checkedAt = this.now();
        entry.wroteAt = Math.min(outcome.stored.at, this.now());
      } else this.adopt(id, outcome.stored.member, outcome.stored.at);
      return outcome.stored.member;
    } catch {
      return undefined;
    }
  }

  /**
   * A member served the request: it is the pin from now on, and the pin lives one more TTL. Call it only for a request whose lookup did
   * not fail open. `pinned` is the member that the lookup of this request returned.
   * - A new or moved pin (the member differs from `pinned`) is written to the shared store at once (the last write wins).
   * - The pinned member served: nothing moves. When memory now holds another member (a background refresh adopted a newer pin while this
   *   request ran), that newer pin is kept and nothing is written. Otherwise the pin is refreshed in the store when less than half of the
   *   stored TTL is left, and only after a read: when the store holds another member, this replica adopts it and writes nothing.
   * Returns false when it could not record.
   */
  record(provider: GatewayProvider, app: string, session: string, member: string, pinned?: string): boolean {
    try {
      const id = this.id(provider, app, session);
      const t = this.now();
      const entry = this.l1.get(id);
      const live = entry !== undefined && entry.expiresAt > t;
      if (live && entry.member === member) {
        entry.expiresAt = t + this.cfg.ttlMs;
        this.touch(id, entry);
        if (this.kv && t - entry.wroteAt >= this.cfg.ttlMs / 2) {
          const before = entry.wroteAt;
          entry.wroteAt = t;
          this.confirmAndWrite(id, entry, member, before);
        }
        return true;
      }
      if (live && pinned !== undefined && member === pinned) {
        // The request went to the pinned member, but memory holds a newer pin now. The newer pin stands.
        entry.expiresAt = t + this.cfg.ttlMs;
        this.touch(id, entry);
        return true;
      }
      this.l1.delete(id);
      this.misses.delete(id);
      this.l1.set(id, { member, expiresAt: t + this.cfg.ttlMs, checkedAt: t, wroteAt: t });
      this.writeKv(id, member);
      this.trim();
      return true;
    } catch {
      return false;
    }
  }

  /** The stay path: write this member to the store only when the store still holds it (or holds nothing). Another member there wins. */
  private confirmAndWrite(id: string, entry: Entry, member: string, wroteBefore: number): void {
    void this.readKv(id)
      .then((r) => {
        if (r.kind === "error") {
          entry.wroteAt = wroteBefore; // Try again at the next served request.
          return;
        }
        if (r.kind === "found" && r.stored.member !== member) {
          if (this.l1.get(id) === entry && entry.member === member) {
            entry.member = r.stored.member;
            entry.wroteAt = Math.min(r.stored.at, this.now());
          }
          return;
        }
        if (this.l1.get(id) === entry && entry.member === member) this.writeKv(id, member);
      })
      .catch(() => {
        entry.wroteAt = wroteBefore;
      });
  }

  /** Keeps memory bounded: the least recently used pin goes first (the map keeps use order). */
  private trim(): void {
    while (this.l1.size > AFFINITY_MAX_ENTRIES) {
      const oldest = this.l1.keys().next();
      if (oldest.done) break;
      this.l1.delete(oldest.value);
    }
  }
}
