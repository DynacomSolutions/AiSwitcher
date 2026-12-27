import type { SQL } from "bun";
import type { PoolUsage } from "../identities/pool/adapter.ts";
import type { GatewayProvider } from "./types.ts";

export interface SharedReading {
  reading: PoolUsage;
  /** How old the reading is, by the store's own clock (ms). Negative means the stored time lies in the future: never trust it as live. */
  ageMs: number;
  /** The time of the latest observation, which can differ from the capture time of the windows. */
  observedAtMs?: number;
}

/** Usage readings shared by the gateway replicas. Ages come from one clock (the database), never from a replica clock. */
export interface UsageReadings {
  load(provider: GatewayProvider, identity: string): Promise<SharedReading | undefined>;
  loadAll(): Promise<Array<SharedReading & { provider: GatewayProvider; identity: string }>>;
  /** The store's time at the start of a Gemini quota read. */
  observationTime?(): Promise<number>;
  /** Orders writes by observation time. Gemini can identify a row that was future-dated when the read began. `force` overwrites even on equal timestamps. */
  save(provider: GatewayProvider, identity: string, reading: PoolUsage, ageMs?: number, observedAtMs?: number, futureAtReadMs?: number, force?: boolean): Promise<void>;
  /** Claims the right to poll upstream for `holdMs`. False when another replica holds a live claim. */
  claim(provider: GatewayProvider, identity: string, holdMs: number): Promise<boolean>;
  /** Claims the right to poll upstream for `holdMs`, returning an ownership token if acquired. */
  claimOwned?(provider: GatewayProvider, identity: string, holdMs: number): Promise<string | undefined>;
  /** Gives the claim up. When `token` is provided, only releases if the stored claim still matches that token. */
  release(provider: GatewayProvider, identity: string, token?: string): Promise<void>;
}

interface MemRow {
  provider: GatewayProvider;
  identity: string;
  reading: PoolUsage;
  readAt: number;
  claimedAt?: number;
  claimToken?: string;
}

/** In memory: for tests and for a gateway with no database of its own. It mirrors the PG rules with its own clock. */
export class MemoryUsageReadings implements UsageReadings {
  private readonly rows = new Map<string, MemRow>();
  private nextClaim = 0;
  constructor(private readonly clock: () => number = Date.now) {}
  private key = (p: string, i: string): string => `${p}\u0000${i}`;
  async observationTime(): Promise<number> { return this.clock(); }
  async load(provider: GatewayProvider, identity: string): Promise<SharedReading | undefined> {
    const r = this.rows.get(this.key(provider, identity));
    return r && { reading: r.reading, ageMs: this.clock() - r.readAt, observedAtMs: r.readAt };
  }
  async loadAll(): Promise<Array<SharedReading & { provider: GatewayProvider; identity: string }>> {
    return [...this.rows.values()].map((r) => ({ provider: r.provider, identity: r.identity, reading: r.reading, ageMs: this.clock() - r.readAt, observedAtMs: r.readAt }));
  }
  async save(provider: GatewayProvider, identity: string, reading: PoolUsage, ageMs = 0, observedAtMs?: number, futureAtReadMs?: number, force = false): Promise<void> {
    const k = this.key(provider, identity);
    const cur = this.rows.get(k);
    const now = this.clock();
    const readAt = observedAtMs ?? now - ageMs;
    if (cur && cur.readAt <= now && cur.readAt !== futureAtReadMs) {
      if (readAt < cur.readAt) return;
      if (!force) {
        const failure = keepsGeminiHistory(provider, reading, observedAtMs);
        const recovery = readAt === cur.readAt && !failure && keepsGeminiHistory(provider, cur.reading, observedAtMs);
        if (readAt === cur.readAt && !recovery) return;
        if (failure && cur.reading.windows?.length) reading = { ...cur.reading, stale: true, error: reading.error };
      }
    }
    this.rows.set(k, { provider, identity, reading, readAt, claimedAt: cur?.claimedAt, claimToken: cur?.claimToken });
  }
  async claim(provider: GatewayProvider, identity: string, holdMs: number): Promise<boolean> {
    return (await this.claimOwned(provider, identity, holdMs)) !== undefined;
  }
  async claimOwned(provider: GatewayProvider, identity: string, holdMs: number): Promise<string | undefined> {
    const k = this.key(provider, identity);
    const cur = this.rows.get(k);
    const t = this.clock();
    if (cur?.claimedAt !== undefined && cur.claimedAt > t - holdMs) return undefined;
    const token = String(++this.nextClaim);
    if (cur) {
      cur.claimedAt = t;
      cur.claimToken = token;
    } else {
      this.rows.set(k, { provider, identity, reading: { status: "unavailable", capturedAt: new Date(0).toISOString() }, readAt: 0, claimedAt: t, claimToken: token });
    }
    return token;
  }
  async release(provider: GatewayProvider, identity: string, token?: string): Promise<void> {
    const cur = this.rows.get(this.key(provider, identity));
    if (!cur) return;
    if (token !== undefined && cur.claimToken !== token) return;
    cur.claimedAt = undefined;
    cur.claimToken = undefined;
  }
}

interface Row {
  provider: string;
  identity: string;
  reading: unknown;
  age_ms: string | number;
  observed_at_ms: string | number;
}

const parse = (v: unknown): PoolUsage => (typeof v === "string" ? JSON.parse(v) : v) as PoolUsage;
const keepsGeminiHistory = (provider: GatewayProvider, reading: PoolUsage, observedAtMs?: number): boolean =>
  provider === "gemini" && observedAtMs !== undefined && reading.quotaUnknown !== true && (reading.stale === true || reading.status === "unavailable");
const sharedReading = (row: Row): SharedReading => ({
  reading: parse(row.reading), ageMs: Number(row.age_ms), observedAtMs: Number(row.observed_at_ms),
});

/** PostgreSQL table `usage_readings` (migration 0010). Times use the database clock. */
export class PgUsageReadings implements UsageReadings {
  constructor(private readonly sql: SQL) {}
  async observationTime(): Promise<number> {
    const rows: Array<{ observed_at_ms: string | number }> = await this.sql`SELECT extract(epoch from clock_timestamp()) * 1000 AS observed_at_ms`;
    return Number(rows[0]!.observed_at_ms);
  }
  async load(provider: GatewayProvider, identity: string): Promise<SharedReading | undefined> {
    const rows: Row[] = await this.sql`SELECT reading, extract(epoch from now() - read_at) * 1000 AS age_ms,
      extract(epoch from read_at) * 1000 AS observed_at_ms FROM usage_readings WHERE provider = ${provider} AND identity = ${identity}`;
    return rows[0] && sharedReading(rows[0]);
  }
  async loadAll(): Promise<Array<SharedReading & { provider: GatewayProvider; identity: string }>> {
    const rows: Row[] = await this.sql`SELECT provider, identity, reading, extract(epoch from now() - read_at) * 1000 AS age_ms,
      extract(epoch from read_at) * 1000 AS observed_at_ms FROM usage_readings`;
    return rows.map((r) => ({ provider: r.provider as GatewayProvider, identity: r.identity, ...sharedReading(r) }));
  }
  async save(provider: GatewayProvider, identity: string, reading: PoolUsage, ageMs = 0, observedAtMs?: number, futureAtReadMs?: number, force = false): Promise<void> {
    // Bind a Bun SQL object. Binding pre-serialised JSON stores a JSON string.
    if (observedAtMs !== undefined) {
      const keepHistory = !force && keepsGeminiHistory(provider, reading, observedAtMs);
      const futureAtReadSecs = futureAtReadMs === undefined ? null : futureAtReadMs / 1000;
      const priorReading = this.sql`CASE
        WHEN jsonb_typeof(usage_readings.reading) = 'string' AND (usage_readings.reading #>> '{}') IS JSON OBJECT
        THEN (usage_readings.reading #>> '{}')::jsonb
        ELSE usage_readings.reading END`;
      // The locked row has the latest history. The store clock orders observations.
      await this.sql`INSERT INTO usage_readings (provider, identity, reading, read_at)
        VALUES (${provider}, ${identity}, ${reading}::jsonb, to_timestamp(${observedAtMs / 1000}::float8))
        ON CONFLICT (provider, identity) DO UPDATE SET read_at = EXCLUDED.read_at,
          reading = CASE WHEN ${keepHistory}::boolean AND usage_readings.read_at <= now()
            AND usage_readings.read_at IS DISTINCT FROM to_timestamp(${futureAtReadSecs}::float8) THEN (
            SELECT CASE WHEN prior.reading->'windows'->0 IS NOT NULL
              THEN prior.reading || jsonb_build_object('stale', true, 'error', EXCLUDED.reading->>'error')
              ELSE EXCLUDED.reading END
            FROM (SELECT ${priorReading} AS reading) AS prior
          ) ELSE EXCLUDED.reading END
        WHERE usage_readings.read_at < EXCLUDED.read_at
          OR (${force}::boolean AND usage_readings.read_at = EXCLUDED.read_at)
          OR usage_readings.read_at > now()
          OR usage_readings.read_at = to_timestamp(${futureAtReadSecs}::float8)
          OR (usage_readings.provider = 'gemini' AND usage_readings.read_at = EXCLUDED.read_at AND NOT ${keepHistory}::boolean
            AND EXISTS (SELECT 1 FROM (SELECT ${priorReading} AS reading) AS prior
              WHERE prior.reading->>'stale' = 'true' OR prior.reading->>'status' = 'unavailable'))`;
      return;
    }
    const secs = Math.max(0, ageMs) / 1000;
    await this.sql`INSERT INTO usage_readings (provider, identity, reading, read_at) VALUES (${provider}, ${identity}, ${reading}::jsonb, now() - make_interval(secs => ${secs}::float8))
      ON CONFLICT (provider, identity) DO UPDATE SET reading = EXCLUDED.reading, read_at = EXCLUDED.read_at
      WHERE usage_readings.read_at < EXCLUDED.read_at
        OR (${force}::boolean AND usage_readings.read_at = EXCLUDED.read_at)
        OR usage_readings.read_at > now()`;
  }
  async claim(provider: GatewayProvider, identity: string, holdMs: number): Promise<boolean> {
    return (await this.claimOwned(provider, identity, holdMs)) !== undefined;
  }
  async claimOwned(provider: GatewayProvider, identity: string, holdMs: number): Promise<string | undefined> {
    const secs = holdMs / 1000;
    const rows: Array<{ token: string }> = await this.sql`INSERT INTO usage_readings (provider, identity, reading, read_at, claimed_at)
      VALUES (${provider}, ${identity}, '{"status":"unavailable","capturedAt":"1970-01-01T00:00:00.000Z"}'::jsonb, 'epoch', now())
      ON CONFLICT (provider, identity) DO UPDATE SET claimed_at = GREATEST(now(), usage_readings.claimed_at + interval '1 microsecond')
      WHERE usage_readings.claimed_at IS NULL OR usage_readings.claimed_at < now() - make_interval(secs => ${secs}::float8)
      RETURNING claimed_at::text AS token`;
    return rows[0]?.token;
  }
  async release(provider: GatewayProvider, identity: string, token?: string): Promise<void> {
    if (token !== undefined) {
      await this.sql`UPDATE usage_readings SET claimed_at = NULL WHERE provider = ${provider} AND identity = ${identity} AND claimed_at = ${token}::timestamptz`;
      return;
    }
    await this.sql`UPDATE usage_readings SET claimed_at = NULL WHERE provider = ${provider} AND identity = ${identity}`;
  }
}
