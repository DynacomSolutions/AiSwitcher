import type { SQL } from "bun";

/**
 * Console background jobs, owned by the gateway database (docs/agents/console-web.md, "Console jobs in the gateway").
 * This slice holds the lease and the run report of each job. It moves no job: the old console pod keeps running them.
 * A lease is advisory and fenced: the holder and a generation prove who may act, and every write of a holder repeats both.
 */

export const CONSOLE_JOBS = ["auth-refresh", "spend-guard", "pool-swap", "reset-expiry-push", "gateway-apps"] as const;
export type ConsoleJob = (typeof CONSOLE_JOBS)[number];
export const isConsoleJob = (v: unknown): v is ConsoleJob => typeof v === "string" && (CONSOLE_JOBS as readonly string[]).includes(v);

export const CONSOLE_JOB_STATUSES = ["ok", "error", "skipped", "degraded"] as const;
export type ConsoleJobStatus = (typeof CONSOLE_JOB_STATUSES)[number];
export const isConsoleJobStatus = (v: unknown): v is ConsoleJobStatus => typeof v === "string" && (CONSOLE_JOB_STATUSES as readonly string[]).includes(v);

export const LEASE_MIN_MS = 5_000;
export const LEASE_MAX_MS = 600_000;
export const HOLDER_PATTERN = /^[A-Za-z0-9._:@+-]{1,64}$/;
export const MAX_ERROR_CHARS = 200;

export interface ConsoleJobRow {
  job: ConsoleJob;
  holder: string;
  generation: number;
  acquiredAt: string;
  heartbeatAt: string;
  leaseExpiresAt: string;
  /** True while the lease has not expired at read time. */
  active: boolean;
  lastStatus?: ConsoleJobStatus;
  lastRunAt?: string;
  lastError?: string;
}

export type LeaseResult =
  | { granted: true; job: ConsoleJob; holder: string; generation: number; leaseExpiresAt: string }
  | { granted: false; job: ConsoleJob; holder: string; generation: number; leaseExpiresAt: string };

export interface ConsoleJobReport {
  status: ConsoleJobStatus;
  /** Short reason text. Cut to 200 characters; never put a secret in it. */
  error?: string;
}

export interface ConsoleJobStore {
  list(): Promise<ConsoleJobRow[]>;
  /** Takes or renews the lease. A renewal by the live holder keeps the generation; a takeover of a free or expired lease raises it. */
  lease(job: ConsoleJob, holder: string, ttlMs: number): Promise<LeaseResult>;
  /** Ends the lease early. False when the holder or generation no longer matches. */
  release(job: ConsoleJob, holder: string, generation: number): Promise<boolean>;
  /** Records the last run. False (fenced) when the holder or generation no longer matches. */
  report(job: ConsoleJob, holder: string, generation: number, report: ConsoleJobReport): Promise<boolean>;
}

export const clipError = (text: string | undefined): string | undefined => (text === undefined || text === "" ? undefined : text.replace(/\s+/g, " ").slice(0, MAX_ERROR_CHARS));

/** The in-memory store: tests, and a gateway with no database. */
export class MemoryConsoleJobStore implements ConsoleJobStore {
  private readonly rows = new Map<ConsoleJob, { holder: string; generation: number; acquiredAt: number; heartbeatAt: number; expires: number; status?: ConsoleJobStatus; runAt?: number; error?: string }>();
  constructor(private readonly now: () => number = Date.now) {}

  async list(): Promise<ConsoleJobRow[]> {
    const t = this.now();
    return CONSOLE_JOBS.flatMap((job) => {
      const r = this.rows.get(job);
      if (!r) return [];
      return [{
        job, holder: r.holder, generation: r.generation, acquiredAt: new Date(r.acquiredAt).toISOString(), heartbeatAt: new Date(r.heartbeatAt).toISOString(),
        leaseExpiresAt: new Date(r.expires).toISOString(), active: r.expires > t,
        ...(r.status ? { lastStatus: r.status } : {}), ...(r.runAt !== undefined ? { lastRunAt: new Date(r.runAt).toISOString() } : {}), ...(r.error ? { lastError: r.error } : {}),
      }];
    });
  }

  async lease(job: ConsoleJob, holder: string, ttlMs: number): Promise<LeaseResult> {
    const t = this.now();
    const r = this.rows.get(job);
    if (r && r.holder !== holder && r.expires > t) return { granted: false, job, holder: r.holder, generation: r.generation, leaseExpiresAt: new Date(r.expires).toISOString() };
    const same = r !== undefined && r.holder === holder && r.expires > t;
    const next = { holder, generation: same ? r.generation : (r?.generation ?? 0) + 1, acquiredAt: same ? r.acquiredAt : t, heartbeatAt: t, expires: t + ttlMs, status: r?.status, runAt: r?.runAt, error: r?.error };
    this.rows.set(job, next);
    return { granted: true, job, holder, generation: next.generation, leaseExpiresAt: new Date(next.expires).toISOString() };
  }

  async release(job: ConsoleJob, holder: string, generation: number): Promise<boolean> {
    const r = this.rows.get(job);
    if (!r || r.holder !== holder || r.generation !== generation) return false;
    r.expires = this.now();
    return true;
  }

  async report(job: ConsoleJob, holder: string, generation: number, report: ConsoleJobReport): Promise<boolean> {
    const r = this.rows.get(job);
    if (!r || r.holder !== holder || r.generation !== generation) return false;
    r.status = report.status;
    r.runAt = this.now();
    r.error = clipError(report.error);
    return true;
  }
}

const iso = (v: unknown): string => new Date(v as string | number | Date).toISOString();

/** The database store. Every method is one statement and uses the database clock, so it is safe on the transaction pooler and across replicas. */
export class PgConsoleJobStore implements ConsoleJobStore {
  constructor(private readonly sql: SQL) {}

  async list(): Promise<ConsoleJobRow[]> {
    const rows = await this.sql`SELECT job, holder, generation, acquired_at, heartbeat_at, lease_expires_at, (lease_expires_at > now()) AS active,
      last_status, last_run_at, last_error FROM gateway_console_jobs ORDER BY job`;
    return rows.filter((r: { job: string }) => isConsoleJob(r.job)).map((r: Record<string, unknown>) => ({
      job: r.job as ConsoleJob, holder: String(r.holder), generation: Number(r.generation), acquiredAt: iso(r.acquired_at), heartbeatAt: iso(r.heartbeat_at),
      leaseExpiresAt: iso(r.lease_expires_at), active: r.active === true,
      ...(isConsoleJobStatus(r.last_status) ? { lastStatus: r.last_status } : {}),
      ...(r.last_run_at ? { lastRunAt: iso(r.last_run_at) } : {}),
      ...(typeof r.last_error === "string" && r.last_error ? { lastError: r.last_error } : {}),
    }));
  }

  async lease(job: ConsoleJob, holder: string, ttlMs: number): Promise<LeaseResult> {
    const won = await this.sql`INSERT INTO gateway_console_jobs AS j (job, holder, generation, acquired_at, heartbeat_at, lease_expires_at, updated_at)
      VALUES (${job}, ${holder}, 1, now(), now(), now() + ${ttlMs} * interval '1 millisecond', now())
      ON CONFLICT (job) DO UPDATE SET
        generation = CASE WHEN j.holder = EXCLUDED.holder AND j.lease_expires_at > now() THEN j.generation ELSE j.generation + 1 END,
        acquired_at = CASE WHEN j.holder = EXCLUDED.holder AND j.lease_expires_at > now() THEN j.acquired_at ELSE now() END,
        holder = EXCLUDED.holder, heartbeat_at = now(), lease_expires_at = EXCLUDED.lease_expires_at, updated_at = now()
      WHERE j.holder = EXCLUDED.holder OR j.lease_expires_at <= now()
      RETURNING holder, generation, lease_expires_at`;
    if (won[0]) return { granted: true, job, holder: String(won[0].holder), generation: Number(won[0].generation), leaseExpiresAt: iso(won[0].lease_expires_at) };
    const cur = await this.sql`SELECT holder, generation, lease_expires_at FROM gateway_console_jobs WHERE job = ${job}`;
    const r = cur[0];
    // The row vanished between the two statements (a manual delete): report the lease as not granted, the caller retries.
    return { granted: false, job, holder: r ? String(r.holder) : "", generation: r ? Number(r.generation) : 0, leaseExpiresAt: r ? iso(r.lease_expires_at) : new Date(0).toISOString() };
  }

  async release(job: ConsoleJob, holder: string, generation: number): Promise<boolean> {
    const rows = await this.sql`UPDATE gateway_console_jobs SET lease_expires_at = now(), updated_at = now()
      WHERE job = ${job} AND holder = ${holder} AND generation = ${generation} RETURNING job`;
    return rows.length > 0;
  }

  async report(job: ConsoleJob, holder: string, generation: number, report: ConsoleJobReport): Promise<boolean> {
    const rows = await this.sql`UPDATE gateway_console_jobs SET last_status = ${report.status}, last_run_at = now(), last_error = ${clipError(report.error) ?? null}, updated_at = now()
      WHERE job = ${job} AND holder = ${holder} AND generation = ${generation} RETURNING job`;
    return rows.length > 0;
  }
}
