import { type DatabaseMetrics, databaseMetrics, NOTIFY_HEARTBEAT_MS } from "./pg-db-metrics.ts";
import type { DbFeatures } from "./pg-routes.ts";
import type { PgListener } from "./pg-listen.ts";

/** NOTIFY channel of the synthetic heartbeat. The payload is the sender, for a human reading a trace. */
export const HEARTBEAT_CHANNEL = "ais_db_heartbeat";

export interface NotifyHeartbeatOptions {
  listener: PgListener;
  /** Sends one NOTIFY. It runs on the TRANSACTION route: `SELECT pg_notify(...)` is one statement and holds no state. */
  notify: (channel: string, payload: string) => Promise<unknown>;
  workload: string;
  sender: string;
  metrics?: DatabaseMetrics;
  intervalMs?: number;
  now?: () => number;
  warn?: (message: string) => void;
}

/**
 * Keeps the notify age gauge honest. Every `intervalMs` (5 s) each replica sends one NOTIFY on its own channel, and every
 * replica listens on it. So a healthy LISTEN connection receives a notice at least every few seconds, whatever the real
 * traffic. The gauge `ais_database_notify_age_seconds` is the time since the last notice of ANY channel; a value that
 * grows past a few intervals means the LISTEN connection is silently dead (a pooler that dropped it, a half-open socket).
 * Before the first notice the age counts from the start, so a listener that never worked also shows.
 */
export class NotifyHeartbeat {
  private readonly metrics: DatabaseMetrics;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly warn: (message: string) => void;
  private timer: ReturnType<typeof setInterval> | undefined;
  private off: (() => Promise<void>) | undefined;
  private unregister: (() => void) | undefined;
  private startedAt = 0;
  private warned = false;
  private lastOwn: number | undefined;
  private starting = false;

  constructor(private readonly o: NotifyHeartbeatOptions) {
    this.metrics = o.metrics ?? databaseMetrics;
    this.intervalMs = o.intervalMs ?? NOTIFY_HEARTBEAT_MS;
    this.now = o.now ?? Date.now;
    this.warn = o.warn ?? ((m: string) => console.warn(`gateway db heartbeat: ${m}`));
  }

  /** Seconds since the last notice on any channel (or since start). */
  ageSeconds(): number {
    const last = Math.max(this.o.listener.lastNotifyAt ?? 0, this.lastOwn ?? 0, this.startedAt);
    return Math.max(0, (this.now() - last) / 1000);
  }

  private async send(): Promise<void> {
    try {
      await this.o.notify(HEARTBEAT_CHANNEL, this.o.sender);
      this.warned = false;
    } catch (err) {
      // A failed send shows as a growing age. Say it once, not every 5 s.
      if (!this.warned) this.warn(`could not send the heartbeat: ${err instanceof Error ? err.message : String(err)}`);
      this.warned = true;
    }
  }

  /** Starts the gauge and the timer. A failed LISTEN is not fatal: the age grows and the alert fires. */
  async start(): Promise<void> {
    if (this.timer || this.starting) return;
    this.starting = true;
    this.startedAt = this.now();
    this.unregister = this.metrics.setNotifyAgeSource(this.o.workload, () => this.ageSeconds());
    try {
      this.off = await this.o.listener.listen(HEARTBEAT_CHANNEL, () => {
        this.lastOwn = this.now();
      });
    } catch (err) {
      this.warn(`could not listen on the heartbeat channel: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.starting = false;
    void this.send();
    this.timer = setInterval(() => void this.send(), this.intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.starting = false;
    this.unregister?.();
    this.unregister = undefined;
    const off = this.off;
    this.off = undefined;
    await off?.().catch(() => undefined);
  }
}

/** The heartbeat, or undefined when the features say it is off (the default, unsplit setup). Nothing is created then: no timer, no statement. */
export function createNotifyHeartbeat(features: Pick<DbFeatures, "heartbeat">, options: NotifyHeartbeatOptions): NotifyHeartbeat | undefined {
  return features.heartbeat ? new NotifyHeartbeat(options) : undefined;
}
