import type { HoldShare, SharedHold } from "./hold-share.ts";
import type { GatewayProvider } from "./types.ts";

/** A replica starts a read of the table at most this often, whether the last read worked or not. */
export const HOLD_SYNC_TTL_MS = 2_000;
/** Only the very first read of a replica makes a request wait, and then for this long at most. */
export const HOLD_SYNC_WAIT_MS = 1_500;
/** A read or write of the table that takes longer than this counts as a failure. */
export const HOLD_SYNC_CALL_TIMEOUT_MS = 5_000;
/** Times from two clocks differ by a few ms after each conversion: a difference below this is not a change. */
const HOLD_SYNC_TOLERANCE_MS = 1_000;

export interface HoldSyncOptions {
  provider: GatewayProvider;
  share: HoldShare;
  now: () => number;
  /** The local hold map (key to end time in epoch ms). */
  exhausted: Map<string, number>;
  /** True for a key that this replica must keep as it is (a local credential hold). Such a hold is never replaced or dropped. */
  keep?: (key: string) => boolean;
  /** Takes a shared hold into the local state. `until` is on this replica's clock. */
  apply: (hold: SharedHold, until: number) => void;
  /** Removes a hold that another replica ended. */
  drop: (key: string) => void;
  onError?: (op: "put" | "remove" | "list") => void;
}

/** Rejects after `ms`, so a call to a table that hangs ends as a failure. */
function withTimeout<T>(run: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); });
  return Promise.race([run, limit]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * Keeps one replica's hold map in step with the shared table (hold-share.ts). Fail-open: any error, or a table that answers
 * too slowly, leaves the local holds as they are. Only the first read after start-up can make a request wait (1.5 s at most);
 * after that a pull never waits: it serves the holds already in the local map and starts a refresh in the background.
 */
export class HoldSync {
  private lastStart = Number.NEGATIVE_INFINITY;
  private inflight: Promise<void> | undefined;
  private firstDone = false;
  /** Holds taken from the table: key to the end time that this replica set. */
  private readonly imported = new Map<string, number>();
  /** The last write of each key. A later write of the same key starts after it ends, so the table sees them in order. */
  private readonly writes = new Map<string, Promise<void>>();

  constructor(private readonly o: HoldSyncOptions) {}

  /** Brings the local holds up to date before a pick. Never throws. */
  async pull(): Promise<void> {
    if (this.o.now() - this.lastStart >= HOLD_SYNC_TTL_MS && !this.inflight) {
      this.lastStart = this.o.now(); // set at the start: a failing or hanging table is not asked again inside the interval
      this.inflight = this.read().finally(() => { this.inflight = undefined; });
    }
    if (this.firstDone) return;
    this.firstDone = true; // one wait at most, whatever the first read does
    const run = this.inflight;
    if (!run) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([run, new Promise<void>((resolve) => { timer = setTimeout(resolve, HOLD_SYNC_WAIT_MS); })]);
    if (timer) clearTimeout(timer);
  }

  private async read(): Promise<void> {
    let list: SharedHold[];
    try {
      list = await withTimeout(this.o.share.list(this.o.provider), HOLD_SYNC_CALL_TIMEOUT_MS);
    } catch {
      this.o.onError?.("list");
      return; // Keep the local holds. The next interval tries again.
    }
    const now = this.o.now();
    const seen = new Set<string>();
    for (const hold of list) {
      seen.add(hold.key);
      if (this.o.keep?.(hold.key)) continue;
      const until = now + hold.remainingMs;
      const local = this.o.exhausted.get(hold.key);
      const mine = this.imported.get(hold.key);
      // Longer than what this replica holds: take it. Shorter: take it only when this replica holds what an earlier pull gave it
      // (another replica shortened it, for example after a false quota answer); a hold that this replica set itself stays.
      const longer = local === undefined || until > local + HOLD_SYNC_TOLERANCE_MS;
      const shorter = mine !== undefined && local === mine && until < local - HOLD_SYNC_TOLERANCE_MS;
      if (longer || shorter) {
        this.o.apply(hold, until);
        this.imported.set(hold.key, until);
      }
    }
    for (const [key, until] of [...this.imported]) {
      if (seen.has(key)) continue;
      // Gone from the table: another replica saw the member serve again (or the hold ended). Drop it unless this replica renewed it.
      this.imported.delete(key);
      if (this.o.exhausted.get(key) === until && !this.o.keep?.(key)) this.o.drop(key);
    }
  }

  /** Runs one write after the earlier write of the same key. A failure is counted, never thrown. */
  private write(key: string, op: "put" | "remove", run: () => Promise<void>): void {
    const prior = this.writes.get(key) ?? Promise.resolve();
    const next: Promise<void> = prior
      .then(() => withTimeout(run(), HOLD_SYNC_CALL_TIMEOUT_MS))
      .catch(() => this.o.onError?.(op))
      .finally(() => { if (this.writes.get(key) === next) this.writes.delete(key); });
    this.writes.set(key, next);
  }

  /** Shares a hold that this replica set. Never throws and never waits. */
  publish(hold: Omit<SharedHold, "remainingMs">, until: number): void {
    this.imported.delete(hold.key);
    const ttl = until - this.o.now();
    this.write(hold.key, "put", () => this.o.share.put(this.o.provider, hold, ttl));
  }

  /** Ends a shared hold that this replica saw end (the member served again). Never throws and never waits. */
  retract(key: string): void {
    this.imported.delete(key);
    this.write(key, "remove", () => this.o.share.remove(this.o.provider, key));
  }
}
