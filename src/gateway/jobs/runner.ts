import { redactText } from "../upstream-error.ts";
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
  /** Monotonic clock in ms for the local lease deadline. Default `performance.now`. */
  clock?(): number;
  /** After a timeout the body gets this long to stop before the run is called stuck and the lease is left to lapse. Default 30 s. */
  stuckGraceMs?: number;
}

const errorText = (e: unknown): string => redactText(e instanceof Error ? e.message : String(e), 200);

/**
 * Runs the registered jobs on the leader replica only, one lease per run (none in `observe`: a shadow run takes no lease, so the console copy is never refused; table lease, TTL `LEASE_DEFAULT_MS`, heartbeat every quarter of it).
 * The wait for a last heartbeat is bounded by one heartbeat (`heartbeat_abandoned`). The run aborts at its timeout, at drain (at once), when the lead is lost, when a heartbeat shows the lease is gone and when the local lease
 * deadline passes (monotonic: the database `remainingMs` at the send time of the last granted call, minus one heartbeat), even when every heartbeat fails.
 * A renewal never takes a dead lease. After a timeout the lease and the `running` flag stay until the body settles (or `stuckGraceMs`
 * passes: then the lease is NOT released, it lapses by TTL, and a `stuck` line is logged). The lease is released at the end.
 * An unreachable store skips a job that fails closed and runs an idempotent one (CONSOLE_JOB_TABLE); it never throws out of the timer.
 * This slice registers no job in the gateway: the type is ported from the competing runner so the move of a job needs no new machinery.
 */
export class LeaderJobRunner {
  private readonly nextDue = new Map<string, number>();
  private readonly running = new Set<string>();
  private readonly inflight = new Set<Promise<void>>();
  private readonly controllers = new Set<AbortController>();
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly log: (line: string) => void;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;

  constructor(private readonly o: JobRunnerOptions) {
    this.now = o.now ?? Date.now;
    this.random = o.random ?? Math.random;
    this.log = o.log ?? ((l) => console.warn(l));
    this.leaseMs = o.leaseMs ?? LEASE_DEFAULT_MS;
    // The local deadline is lease minus one heartbeat, and a run survives one missed heartbeat only when the lease is at least three heartbeats.
    // A heartbeat too long for the lease is shortened to a quarter of it, never rejected (a job is never turned off), and logged.
    const wanted = o.heartbeatMs ?? LEASE_HEARTBEAT_MS;
    if (wanted * 3 > this.leaseMs) {
      this.heartbeatMs = Math.max(1, Math.floor(this.leaseMs / 4));
      this.log(JSON.stringify({ event: "gateway_job", outcome: "heartbeat_clamped", leaseMs: this.leaseMs, requestedHeartbeatMs: wanted, heartbeatMs: this.heartbeatMs }));
    } else this.heartbeatMs = wanted;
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

  /** Aborts every run at once, then waits for the bodies to settle (bounded by `stuckGraceMs` per run). */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const c of this.controllers) c.abort(new Error("draining"));
    await Promise.allSettled([...this.inflight]);
  }

  async tick(): Promise<void> {
    if (this.stopped || !this.o.isLeader() || this.o.isDraining()) return;
    const runs: Promise<void>[] = [];
    for (const job of this.o.jobs) {
      if (this.running.has(job.name)) continue;
      const due = this.nextDue.get(job.name);
      if (due !== undefined && this.now() < due) continue;
      this.running.add(job.name);
      const p = this.attempt(job).finally(() => this.inflight.delete(p));
      this.inflight.add(p);
      runs.push(p);
    }
    await Promise.all(runs);
  }

  private schedule(job: JobDef, afterMs = job.intervalMs): void {
    this.nextDue.set(job.name, this.now() + afterMs + Math.floor(this.random() * (job.jitterMs ?? 0)));
  }

  /** Owns the `running` flag: it clears at the end of the run, or, for a stuck body, only when the body finally settles. */
  private async attempt(job: JobDef): Promise<void> {
    let pending: Promise<void> | undefined;
    try {
      pending = (await this.run(job)).pending;
    } finally {
      if (pending) void pending.finally(() => this.running.delete(job.name));
      else this.running.delete(job.name);
    }
  }

  private async run(job: JobDef): Promise<{ pending?: Promise<void> }> {
    const m = this.o.metrics;
    const leaseMs = this.leaseMs;
    const heartbeatMs = this.heartbeatMs;
    const clock = this.o.clock ?? (() => performance.now());
    let generation: number | undefined;
    let mode: ConsoleJobMode = "on";
    /** Monotonic time after which this run holds no lease for sure: send time + database `remainingMs` - one heartbeat. */
    let deadline: number | undefined;
    try {
      // `observe` is a shadow run: it reads the mode and takes NO lease, so the console copy of the job is never refused.
      mode = await this.o.store.getMode(job.name);
      if (mode !== "observe") {
        const sent = clock();
        const lease = await this.o.store.lease(job.name, this.o.holder, leaseMs);
        if (!lease.granted) {
          this.schedule(job);
          m?.jobRun?.(job.name, "skipped");
          return {};
        }
        if (lease.mode === "observe") {
          // The mode flipped to observe after the read: give the row back at once and run as a shadow run that holds no lease.
          mode = "observe";
          await this.o.store.release(job.name, this.o.holder, lease.generation).catch((e) => this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome: "release_failed", error: errorText(e) })));
        } else {
          generation = lease.generation;
          mode = lease.mode;
          deadline = sent + lease.remainingMs - heartbeatMs;
        }
      }
    } catch (e) {
      this.schedule(job, Math.min(job.intervalMs, 30_000));
      m?.jobRun?.(job.name, "degraded");
      this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome: "degraded", failClosed: failsClosed(job.name), error: errorText(e) }));
      if (failsClosed(job.name)) return {};
    }
    this.schedule(job);
    const abort = new AbortController();
    this.controllers.add(abort);
    let leaseLost = false;
    let finished = false;
    let beating = false;
    let beat: Promise<void> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const lose = (reason: string): void => {
      leaseLost = true;
      if (!abort.signal.aborted) abort.abort(new Error(reason));
    };
    const armDeadline = (): void => {
      clearTimeout(deadlineTimer);
      if (deadline === undefined || finished) return;
      deadlineTimer = setTimeout(() => lose("lease deadline passed"), Math.max(0, deadline - clock()));
      deadlineTimer.unref?.();
    };
    armDeadline();
    const watch = setInterval(() => {
      try {
        if (!this.o.isLeader() || this.o.isDraining()) {
          if (!abort.signal.aborted) abort.abort(new Error("leadership lost"));
          return;
        }
        if (generation === undefined || beating || finished) return;
        const held = generation;
        const sent = clock();
        beating = true;
        beat = Promise.resolve(this.o.store.lease(job.name, this.o.holder, leaseMs, held)).then((r) => {
          if (finished) return;
          // A renewal counts only when the SAME generation comes back. Anything else means the lease is gone.
          if (!r.granted || r.generation !== held) lose("lease lost");
          else if (deadline !== undefined && sent + r.remainingMs - heartbeatMs > deadline) {
            deadline = sent + r.remainingMs - heartbeatMs;
            armDeadline();
          }
        }).catch((e) => {
          // A missed heartbeat is tolerated until the local deadline; it is never silent.
          this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome: "heartbeat_failed", error: errorText(e) }));
        }).finally(() => { beating = false; });
      } catch (e) {
        beating = false;
        this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome: "heartbeat_failed", error: errorText(e) }));
      }
    }, heartbeatMs);
    watch.unref?.();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let outcome: JobOutcome = "ok";
    let error: string | undefined;
    let stuck = false;
    const body = Promise.resolve().then(() => job.run({ mode, signal: abort.signal }));
    const bodyEnd = body.then(() => undefined, () => undefined);
    try {
      const timer = new Promise<"timeout">((resolve) => {
        timeout = setTimeout(() => {
          timedOut = true;
          const e = new Error(`timed out after ${job.timeoutMs} ms`);
          e.name = "JobTimeout";
          if (!abort.signal.aborted) abort.abort(e);
          resolve("timeout");
        }, job.timeoutMs);
        timeout.unref?.();
      });
      const first = await Promise.race([body.then(() => "done" as const), timer]);
      if (first === "timeout") {
        // The body may still run. The lease and the heartbeat stay until it settles, up to the grace limit.
        outcome = "timeout";
        error = `timed out after ${job.timeoutMs} ms`;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        stuck = await Promise.race([bodyEnd.then(() => false), new Promise<boolean>((resolve) => { graceTimer = setTimeout(() => resolve(true), this.o.stuckGraceMs ?? 30_000); graceTimer.unref?.(); })]);
        clearTimeout(graceTimer);
      }
    } catch (e) {
      outcome = timedOut ? "timeout" : "error";
      error = errorText(e);
    } finally {
      clearTimeout(timeout);
      finished = true;
      clearInterval(watch);
      clearTimeout(deadlineTimer);
      this.controllers.delete(abort);
    }
    // A heartbeat still in flight must settle first: a renewal that lands after the release would leave an orphan lease.
    // The wait is bounded by one heartbeat: a renewal that never returns must not keep the run, its flag or stop() open. The lease SQL fences a late renewal.
    if (beat) {
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([beat.then(() => true), new Promise<boolean>((resolve) => { waitTimer = setTimeout(() => resolve(false), heartbeatMs); waitTimer.unref?.(); })]);
      clearTimeout(waitTimer);
      if (!settled) this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome: "heartbeat_abandoned", waitedMs: heartbeatMs }));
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
    if (generation !== undefined && !stuck) await this.o.store.release(job.name, this.o.holder, generation).catch((e) => this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome: "release_failed", error: errorText(e) })));
    m?.jobRun?.(job.name, outcome);
    if (outcome === "ok") m?.jobSuccess?.(job.name, Math.floor(this.now() / 1000));
    else this.log(JSON.stringify({ event: "gateway_job", job: job.name, outcome, ...(stuck ? { stuck: true } : {}), ...(error ? { error } : {}) }));
    return stuck ? { pending: bodyEnd } : {};
  }
}
