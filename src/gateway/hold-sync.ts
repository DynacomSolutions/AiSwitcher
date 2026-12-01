import type { HoldShare, SharedHold } from "./hold-share.ts";
import type { GatewayProvider } from "./types.ts";

/** How long a pulled list is fresh. A replica reads the table at most this often, whatever the request rate. */
export const HOLD_SYNC_TTL_MS = 2_000;
/** A request waits for the table at most this long. A slower table is skipped and the replica uses its own holds. */
export const HOLD_SYNC_WAIT_MS = 1_500;
/** A list older than this is waited for (a fresh replica); a younger one is refreshed in the background. */
const HOLD_SYNC_STALE_MS = 30_000;
/** Times from two clocks differ by a few ms after each conversion: a difference below this is not a change. */
const HOLD_SYNC_TOLERANCE_MS = 1_000;

export interface HoldSyncOptions {
  provider: GatewayProvider;
  share: HoldShare;
  now: () => number;
  /** The local hold map (key to end time in epoch ms). */
  exhausted: Map<string, number>;
  /** Takes a shared hold into the local state. `until` is on this replica's clock. */
  apply: (hold: SharedHold, until: number) => void;
  /** Removes a hold that another replica ended. */
  drop: (key: string) => void;
  onError?: (op: "put" | "remove" | "list") => void;
}

/**
 * Keeps one replica's hold map in step with the shared table (hold-share.ts). Fail-open: any error, or a table that answers
 * too slowly, leaves the local holds as they are, so the gateway never waits for or depends on the table.
 */
export class HoldSync {
  private lastAt = Number.NEGATIVE_INFINITY;
  private inflight: Promise<void> | undefined;
  /** Holds taken from the table: key to the end time that this replica set. */
  private readonly imported = new Map<string, number>();

  constructor(private readonly o: HoldSyncOptions) {}

  /** Brings the local holds up to date before a pick. Never throws. */
  async pull(): Promise<void> {
    const age = this.o.now() - this.lastAt;
    if (age < HOLD_SYNC_TTL_MS) return;
    const run = (this.inflight ??= this.read().finally(() => { this.inflight = undefined; }));
    if (age < HOLD_SYNC_STALE_MS) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([run, new Promise<void>((resolve) => { timer = setTimeout(resolve, HOLD_SYNC_WAIT_MS); })]);
    if (timer) clearTimeout(timer);
  }

  private async read(): Promise<void> {
    let list: SharedHold[];
    try {
      list = await this.o.share.list(this.o.provider);
    } catch {
      this.o.onError?.("list");
      return; // Keep the local holds. The next pull tries again.
    }
    const now = this.o.now();
    this.lastAt = now;
    const seen = new Set<string>();
    for (const hold of list) {
      seen.add(hold.key);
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
      if (this.o.exhausted.get(key) === until) this.o.drop(key);
    }
  }

  /** Shares a hold that this replica set. Never throws and never waits. */
  publish(hold: Omit<SharedHold, "remainingMs">, until: number): void {
    this.imported.delete(hold.key);
    void this.o.share.put(this.o.provider, hold, until - this.o.now()).catch(() => this.o.onError?.("put"));
  }

  /** Ends a shared hold that this replica saw end (the member served again). Never throws and never waits. */
  retract(key: string): void {
    this.imported.delete(key);
    void this.o.share.remove(this.o.provider, key).catch(() => this.o.onError?.("remove"));
  }
}
