import { JOB_NAME, MAX_JOB_ERROR, type JobMode, type JobStore } from "./store.ts";

/** What a job sees. `mode` is never `off`: an `off` job does not run. A job in `observe` computes and logs but writes no effect. */
export interface JobContext {
  mode: Exclude<JobMode, "off">;
  /** The progress the last run stored. */
  state: Record<string, unknown>;
  /** Aborts at the timeout, at drain and when this replica loses the lead. A job stops at its next check. */
  signal: AbortSignal;
}

export interface JobDef {
  name: string;
  intervalMs: number;
  /** Up to this much is added to each wait, so replicas and jobs do not wake together. Default 0. */
  jitterMs?: number;
  timeoutMs: number;
  /** Returns the new progress to store, or nothing. A throw is a failed run. Every effect must be idempotent. */
  run(ctx: JobContext): Promise<Record<string, unknown> | void>;
}

/** Outcomes of one run attempt. `skipped` = another replica holds the claim or the job is off. `degraded` = the store did not answer. */
export const JOB_OUTCOMES = ["ok", "error", "timeout", "skipped", "degraded", "lost"] as const;
export type JobOutcome = (typeof JOB_OUTCOMES)[number];

export interface JobMetrics {
  jobRun?(job: string, outcome: JobOutcome): void;
  jobSuccess?(job: string, unixSeconds: number): void;
}

export interface JobRunnerOptions {
  store: JobStore;
  jobs: readonly JobDef[];
  isLeader(): boolean;
  isDraining(): boolean;
  /** Names this replica in the claim. */
  holder: string;
  metrics?: JobMetrics;
  log?(line: string): void;
  /** Clock for the due times (default Date.now). The claim itself uses the store clock. */
  now?(): number;
  random?(): number;
}

/** Longest the claim of a run lives beyond the job timeout: a replica that dies mid-run frees the job after this. */
const CLAIM_GRACE_MS = 15_000;
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, MAX_JOB_ERROR);

/**
 * Runs the registered jobs on the leader replica only. One timer ticks; a job is due when its interval (plus jitter) passed.
 * Each run takes a claim in the job row (store clock), so a second leader of an overlapping tick, or a replica that wrongly
 * thinks it leads, cannot run the same job at the same time. Fail-open: an unreachable store skips the tick and counts
 * `degraded`; it never throws out of the timer, and it never blocks the gateway.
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
      if (!JOB_NAME.test(j.name) || seen.has(j.name)) throw new Error(`invalid or duplicate job name "${j.name}"`);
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

  /** Waits for runs in flight (drain). */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await Promise.allSettled([...this.inflight]);
  }

  /** One pass over the jobs. Runs started here are awaited, so a test sees the finished state. */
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

  private schedule(job: JobDef): void {
    this.nextDue.set(job.name, this.now() + job.intervalMs + Math.floor(this.random() * (job.jitterMs ?? 0)));
  }

  private async attempt(job: JobDef): Promise<void> {
    const m = this.o.metrics;
    let claimed;
    try {
      claimed = await this.o.store.claim(job.name, this.o.holder, job.timeoutMs + CLAIM_GRACE_MS);
    } catch (e) {
      // Fail open: the store did not answer, so nothing runs this tick. Try again after a short wait, not a full interval.
      this.nextDue.set(job.name, this.now() + Math.min(job.intervalMs, 30_000));
      m?.jobRun?.(job.name, "degraded");
      this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome: "degraded", error: errorText(e) }));
      return;
    }
    this.schedule(job);
    if (!claimed) {
      m?.jobRun?.(job.name, "skipped");
      return;
    }
    const abort = new AbortController();
    const stopLead = setInterval(() => {
      if (!this.o.isLeader() || this.o.isDraining()) abort.abort(new Error("leadership lost"));
    }, 1_000);
    stopLead.unref?.();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let outcome: JobOutcome = "ok";
    let error: string | undefined;
    let state: Record<string, unknown> | undefined;
    try {
      const timed = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          const e = new Error(`timed out after ${job.timeoutMs} ms`);
          e.name = "JobTimeout";
          abort.abort(e);
          reject(e);
        }, job.timeoutMs);
        timeout.unref?.();
      });
      const result = await Promise.race([job.run({ mode: claimed.mode === "observe" ? "observe" : "on", state: claimed.state, signal: abort.signal }), timed]);
      if (result) state = result;
    } catch (e) {
      outcome = e instanceof Error && e.name === "JobTimeout" ? "timeout" : "error";
      error = errorText(e);
    } finally {
      clearTimeout(timeout);
      clearInterval(stopLead);
    }
    let kept = false;
    try {
      kept = await this.o.store.finish(job.name, this.o.holder, { ok: outcome === "ok", ...(error ? { error } : {}), ...(state ? { state } : {}) });
    } catch (e) {
      m?.jobRun?.(job.name, "degraded");
      this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome: "degraded", error: errorText(e) }));
      return;
    }
    if (!kept) outcome = "lost";
    m?.jobRun?.(job.name, outcome);
    if (outcome === "ok") m?.jobSuccess?.(job.name, Math.floor(this.now() / 1000));
    else this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome, ...(error ? { error } : {}) }));
  }
}
