import { failsClosed, LEASE_DEFAULT_MS, LEASE_HEARTBEAT_MS, type ConsoleJob, type ConsoleJobMode, type ConsoleJobStore } from "../console-jobs.ts";

/** What a job sees. In `observe` it computes and logs and writes no effect. `signal` aborts at the timeout, at drain and when the lead or lease is lost. */
export interface JobContext {
  mode: ConsoleJobMode;
  signal: AbortSignal;
}

export interface JobDef {
  name: ConsoleJob;
  intervalMs: number;
  /** Up to this much is added to each wait, so replicas and jobs do not wake together. Default 0. */
  jitterMs?: number;
  timeoutMs: number;
  run(ctx: JobContext): Promise<void>;
}

export const JOB_OUTCOMES = ["ok", "error", "timeout", "skipped", "degraded", "lost"] as const;
export type JobOutcome = (typeof JOB_OUTCOMES)[number];

export interface JobMetrics {
  jobRun?(job: string, outcome: JobOutcome): void;
  jobSuccess?(job: string, unixSeconds: number): void;
}

export interface JobRunnerOptions {
  store: ConsoleJobStore;
  jobs: readonly JobDef[];
  isLeader(): boolean;
  isDraining(): boolean;
  /** Names this replica in the lease: `<hostname>:<pid>:<random>`. */
  holder: string;
  metrics?: JobMetrics;
  log?(line: string): void;
  now?(): number;
  random?(): number;
  leaseMs?: number;
  heartbeatMs?: number;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200);

/**
 * Runs the registered jobs on the leader replica only, one lease per run (table lease, TTL `LEASE_DEFAULT_MS`, heartbeat every third of it).
 * The run aborts at its timeout, at drain, when the lead is lost and when a heartbeat shows the lease is gone. The lease is released at the end.
 * An unreachable store skips a job that fails closed and runs an idempotent one (CONSOLE_JOB_TABLE); it never throws out of the timer.
 * This slice registers no job in the gateway: the type is ported from the competing runner so the move of a job needs no new machinery.
 */
export class LeaderJobRunner {
  private readonly nextDue = new Map<string, number>();
  private readonly running = new Set<string>();
  private readonly inflight = new Set<Promise<void>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly o: JobRunnerOptions) {
    this.now = o.now ?? Date.now;
    this.random = o.random ?? Math.random;
    this.log = o.log ?? ((l) => console.warn(l));
    const seen = new Set<string>();
    for (const j of o.jobs) {
      if (seen.has(j.name)) throw new Error(`duplicate job name "${j.name}"`);
      if (!(j.intervalMs > 0) || !(j.timeoutMs > 0)) throw new Error(`job "${j.name}" needs a positive interval and timeout`);
      seen.add(j.name);
    }
  }

  get names(): readonly { name: string; intervalMs: number }[] {
    return this.o.jobs.map((j) => ({ name: j.name, intervalMs: j.intervalMs }));
  }

  isRunning(name: string): boolean {
    return this.running.has(name);
  }

  start(tickMs = 10_000): void {
    if (this.timer || this.o.jobs.length === 0) return;
    this.timer = setInterval(() => void this.tick(), tickMs);
    this.timer.unref?.();
  }

  /** Waits for runs in flight (drain). Runs see an aborted signal first because `isDraining()` is true by then. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await Promise.allSettled([...this.inflight]);
  }

  async tick(): Promise<void> {
    if (!this.o.isLeader() || this.o.isDraining()) return;
    const runs: Promise<void>[] = [];
    for (const job of this.o.jobs) {
      if (this.running.has(job.name)) continue;
      const due = this.nextDue.get(job.name);
      if (due !== undefined && this.now() < due) continue;
      this.running.add(job.name);
      const p = this.attempt(job).finally(() => {
        this.running.delete(job.name);
        this.inflight.delete(p);
      });
      this.inflight.add(p);
      runs.push(p);
    }
    await Promise.all(runs);
  }

  private schedule(job: JobDef, afterMs = job.intervalMs): void {
    this.nextDue.set(job.name, this.now() + afterMs + Math.floor(this.random() * (job.jitterMs ?? 0)));
  }

  private async attempt(job: JobDef): Promise<void> {
    const m = this.o.metrics;
    const leaseMs = this.o.leaseMs ?? LEASE_DEFAULT_MS;
    let generation: number | undefined;
    let mode: ConsoleJobMode = "on";
    try {
      const lease = await this.o.store.lease(job.name, this.o.holder, leaseMs);
      if (!lease.granted) {
        this.schedule(job);
        m?.jobRun?.(job.name, "skipped");
        return;
      }
      generation = lease.generation;
      mode = lease.mode;
    } catch (e) {
      this.schedule(job, Math.min(job.intervalMs, 30_000));
      m?.jobRun?.(job.name, "degraded");
      this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome: "degraded", failClosed: failsClosed(job.name), error: errorText(e) }));
      if (failsClosed(job.name)) return;
    }
    this.schedule(job);
    const abort = new AbortController();
    let leaseLost = false;
    const watch = setInterval(() => {
      if (!this.o.isLeader() || this.o.isDraining()) {
        abort.abort(new Error("leadership lost"));
        return;
      }
      if (generation === undefined) return;
      void this.o.store.lease(job.name, this.o.holder, leaseMs, generation).then((r) => {
        if (!r.granted) {
          leaseLost = true;
          abort.abort(new Error("lease lost"));
        }
      }).catch(() => undefined); // a missed heartbeat is tolerated: the TTL spans three of them
    }, this.o.heartbeatMs ?? LEASE_HEARTBEAT_MS);
    watch.unref?.();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let outcome: JobOutcome = "ok";
    let error: string | undefined;
    try {
      const timed = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          const e = new Error(`timed out after ${job.timeoutMs} ms`);
          e.name = "JobTimeout";
          timedOut = true;
          abort.abort(e);
          reject(e);
        }, job.timeoutMs);
        timeout.unref?.();
      });
      await Promise.race([job.run({ mode, signal: abort.signal }), timed]);
    } catch (e) {
      // A job that honours the abort signal rejects with its own error first, so the flag decides, not the error.
      outcome = timedOut ? "timeout" : "error";
      error = errorText(e);
    } finally {
      clearTimeout(timeout);
      clearInterval(watch);
    }
    if (leaseLost) outcome = "lost";
    if (generation !== undefined && outcome !== "lost") {
      try {
        const kept = await this.o.store.report(job.name, this.o.holder, generation, { status: outcome === "ok" ? "ok" : "error", ...(error ? { error } : {}) });
        if (!kept) outcome = "lost";
      } catch (e) {
        m?.jobRun?.(job.name, "degraded");
        this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome: "degraded", error: errorText(e) }));
      }
    }
    if (generation !== undefined) await this.o.store.release(job.name, this.o.holder, generation).catch((e) => this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome: "release_failed", error: errorText(e) })));
    m?.jobRun?.(job.name, outcome);
    if (outcome === "ok") m?.jobSuccess?.(job.name, Math.floor(this.now() / 1000));
    else this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome, ...(error ? { error } : {}) }));
  }
}
