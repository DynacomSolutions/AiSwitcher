import type { SQL } from "bun";
import type { GatewayProvider } from "./types.ts";

/**
 * Provider holds shared by every gateway replica (table `provider_holds`, migration 0028).
 *
 * A replica that gets a refusal from the provider holds that member (and model scope) in its own memory. Without sharing, each
 * other replica still sends the same call to the provider, which refuses it again. The key is the opaque key of the replica's own
 * hold map, so the sharing follows whatever scope the proxy gives a hold. The row holds no token, body or message text.
 * Remaining time comes from one clock (the database), never from a replica clock.
 */
export type SharedHoldKind = "quota" | "rate";

export interface SharedHold {
  /** The key of the proxy's hold map (opaque here). */
  key: string;
  kind: SharedHoldKind;
  /** The ErrorInfo reason or a short slug. Never an upstream message text. */
  reason: string;
  /** The model family of a quota hold, when it has one. */
  family?: string;
  /** How long the hold still stands, by the store's clock (ms). */
  remainingMs: number;
}

export interface HoldShare {
  /**
   * Publishes the hold at `key` for `ttlMs` from now. A hold never shortens another replica's hold: the row keeps the later end,
   * except that a `false_429` write (the refusal was wrong, the quota has room) replaces it.
   */
  put(provider: GatewayProvider, hold: Omit<SharedHold, "remainingMs">, ttlMs: number): Promise<void>;
  /** Ends the hold at `key` for every replica. */
  remove(provider: GatewayProvider, key: string): Promise<void>;
  /** Every hold of the provider that has not ended. */
  list(provider: GatewayProvider): Promise<SharedHold[]>;
}

/** In memory: for tests and for a gateway with no database of its own. */
export class MemoryHoldShare implements HoldShare {
  private readonly rows = new Map<string, { hold: Omit<SharedHold, "remainingMs">; until: number }>();
  constructor(private readonly clock: () => number = Date.now) {}
  private k = (p: string, key: string): string => `${p}\u0001${key}`;
  async put(provider: GatewayProvider, hold: Omit<SharedHold, "remainingMs">, ttlMs: number): Promise<void> {
    const key = this.k(provider, hold.key);
    const now = this.clock();
    const until = now + ttlMs;
    const cur = this.rows.get(key);
    if (cur && cur.until > now && until < cur.until && hold.reason !== "false_429") return;
    this.rows.set(key, { hold, until });
  }
  async remove(provider: GatewayProvider, key: string): Promise<void> {
    this.rows.delete(this.k(provider, key));
  }
  async list(provider: GatewayProvider): Promise<SharedHold[]> {
    const now = this.clock();
    const out: SharedHold[] = [];
    for (const [k, row] of [...this.rows]) {
      if (row.until <= now) this.rows.delete(k);
      else if (k.startsWith(`${provider}\u0001`)) out.push({ ...row.hold, remainingMs: row.until - now });
    }
    return out;
  }
}

interface Row {
  key: string;
  kind: string;
  reason: string;
  family: string | null;
  remaining_ms: string | number;
}

/**
 * Encodes an opaque hold key for PostgreSQL `TEXT`, which rejects NUL bytes.
 * Escapes `%` as `%25` and `\u0000` as `%00` so decoding is lossless.
 */
export function encodeHoldKey(key: string): string {
  return key.replaceAll("%", "%25").replaceAll("\u0000", "%00");
}

/** Reverses {@link encodeHoldKey}. */
export function decodeHoldKey(encoded: string): string {
  return encoded.replace(/%(00|25)/g, (_, code: string) => (code === "00" ? "\u0000" : "%"));
}

/** PostgreSQL table `provider_holds`. Times use the database clock. */
export class PgHoldShare implements HoldShare {
  constructor(private readonly sql: SQL) {}
  async put(provider: GatewayProvider, hold: Omit<SharedHold, "remainingMs">, ttlMs: number): Promise<void> {
    const secs = Math.max(0, ttlMs) / 1000;
    const key = encodeHoldKey(hold.key);
    await this.sql`INSERT INTO provider_holds (provider, key, kind, reason, family, until_at)
      VALUES (${provider}, ${key}, ${hold.kind}, ${hold.reason}, ${hold.family ?? null}, now() + make_interval(secs => ${secs}::float8))
      ON CONFLICT (provider, key) DO UPDATE SET kind = EXCLUDED.kind, reason = EXCLUDED.reason, family = EXCLUDED.family, until_at = EXCLUDED.until_at
      WHERE EXCLUDED.reason = 'false_429' OR EXCLUDED.until_at >= provider_holds.until_at OR provider_holds.until_at <= now()`;
    // Ended holds are of no use to anyone: the writer of a new hold clears them, so the table stays small without a timer.
    await this.sql`DELETE FROM provider_holds WHERE provider = ${provider} AND until_at < now() - interval '1 hour'`;
  }
  async remove(provider: GatewayProvider, key: string): Promise<void> {
    await this.sql`DELETE FROM provider_holds WHERE provider = ${provider} AND key = ${encodeHoldKey(key)}`;
  }
  async list(provider: GatewayProvider): Promise<SharedHold[]> {
    const rows: Row[] = await this.sql`SELECT key, kind, reason, family, extract(epoch from until_at - now()) * 1000 AS remaining_ms
      FROM provider_holds WHERE provider = ${provider} AND until_at > now()`;
    return rows.map((r) => ({ key: decodeHoldKey(r.key), kind: r.kind === "quota" ? "quota" : "rate", reason: r.reason, ...(r.family ? { family: r.family } : {}), remainingMs: Number(r.remaining_ms) }));
  }
}
