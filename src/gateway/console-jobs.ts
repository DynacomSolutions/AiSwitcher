import type { SQL } from "bun";
import { redactText } from "./upstream-error.ts";

/**
 * Console background jobs, owned by the gateway database (docs/agents/console-web.md, "Console jobs in the gateway").
 * This slice holds the lease and the run report of each job. It moves no job: the old console pod keeps running them.
 * A lease is fenced: the holder and a generation prove who may act, and every write of a holder repeats both.
 * Every lease answer carries `active` and `remainingMs`, computed on the database clock. A caller never compares clocks.
 */

/**
 * The job table. `failClosed`: the job forks a token or acts twice when two runners run it (a refresh token, a swap, a push), so a
 * runner that cannot confirm its lease MUST NOT run it. The other jobs are idempotent, so an unconfirmed lease may run them.
 * Every job the console starts (`startLocalConsoleJobs`) is here. No job is ever turned off by this table.
 */
export const CONSOLE_JOB_TABLE = {
  "auth-refresh": { failClosed: true },
  "spend-guard": { failClosed: false },
  "pool-swap": { failClosed: true },
  "reset-expiry-push": { failClosed: true },
  "gateway-apps": { failClosed: false },
  "model-price-refresh": { failClosed: false },
  "usage-caches": { failClosed: false },
  "gemini-registry": { failClosed: false },
} as const satisfies Record<string, { failClosed: boolean }>;
export type ConsoleJob = keyof typeof CONSOLE_JOB_TABLE;
export const CONSOLE_JOBS = Object.keys(CONSOLE_JOB_TABLE) as ConsoleJob[];
export const isConsoleJob = (v: unknown): v is ConsoleJob => typeof v === "string" && Object.hasOwn(CONSOLE_JOB_TABLE, v);
export const failsClosed = (job: ConsoleJob): boolean => CONSOLE_JOB_TABLE[job].failClosed;

export const CONSOLE_JOB_STATUSES = ["ok", "error", "skipped", "degraded"] as const;
export type ConsoleJobStatus = (typeof CONSOLE_JOB_STATUSES)[number];
export const isConsoleJobStatus = (v: unknown): v is ConsoleJobStatus => typeof v === "string" && (CONSOLE_JOB_STATUSES as readonly string[]).includes(v);

export const LEASE_MIN_MS = 5_000;
/**
 * Default lease TTL: 60 s, renewed every quarter of it (15 s). A crashed holder blocks its job for at most 60 s. A holder survives ONE
 * missed heartbeat (a short database or network blip): when two in a row fail, the run signal ABORTS at TTL minus one heartbeat (45 s),
 * before the lease can pass to another holder. A body that ignores the abort signal goes on running: the abort is a request, not a kill.
 * A runner whose heartbeat is longer than a third of its lease shortens the heartbeat to a quarter of the lease and logs `heartbeat_clamped`.
 * The runner deadline is the lease end minus one heartbeat. The client `deadline` is the lease end with NO margin: a caller must stop
 * before `deadline` minus its own margin (at least one heartbeat). The maximum is 120 s, far below the old 10 minutes.
 */
export const LEASE_DEFAULT_MS = 60_000;
export const LEASE_MAX_MS = 120_000;
export const LEASE_HEARTBEAT_MS = 15_000;

/**
 * `observe` is a shadow mode for the GATEWAY runner only: the gateway copy of a job computes and logs and writes no effect, and it takes NO
 * lease (it reads the mode only), so the console copy always gets the lease and keeps running. The console client always receives `on`, so no
 * console job ever loses its effect. `on`: it runs fully.
 * There is no `off`: a console job is never turned off.
 */
export const CONSOLE_JOB_MODES = ["on", "observe"] as const;
export type ConsoleJobMode = (typeof CONSOLE_JOB_MODES)[number];
export const isConsoleJobMode = (v: unknown): v is ConsoleJobMode => typeof v === "string" && (CONSOLE_JOB_MODES as readonly string[]).includes(v);
export const HOLDER_PATTERN = /^[A-Za-z0-9._:@+-]{1,64}$/;
export const MAX_ERROR_CHARS = 200;

export interface ConsoleJobRow {
  job: ConsoleJob;
  holder: string;
  generation: number;
  acquiredAt: string;
  heartbeatAt: string;
  leaseExpiresAt: string;
  /** True while the lease has not expired at read time (database clock). */
  active: boolean;
  mode: ConsoleJobMode;
  lastStatus?: ConsoleJobStatus;
  lastRunAt?: string;
  lastError?: string;
}

/** `active` and `remainingMs` come from the database clock at answer time. `remainingMs` is 0 when the lease is not active. */
export interface LeaseResult {
  granted: boolean;
  job: ConsoleJob;
  holder: string;
  generation: number;
  leaseExpiresAt: string;
  active: boolean;
  remainingMs: number;
  mode: ConsoleJobMode;
}

export interface ConsoleJobReport {
  status: ConsoleJobStatus;
  /** Short reason text. Cut to 200 characters; never put a secret in it. */
  error?: string;
}

export interface ConsoleJobStore {
  list(): Promise<ConsoleJobRow[]>;
  /**
   * Takes or renews the lease. A renewal names the generation the caller holds (`renewGeneration`) and keeps it. A renewal is granted
   * ONLY when the row is live and holder and generation both match: it never takes a free or expired lease (no takeover, no orphan lease
   * after a release). A takeover (no `renewGeneration`) of a free or expired lease raises the generation. A live lease is never granted
   * without the matching generation, not even to the same holder name: that is how a second process with a duplicate holder name is refused.
   */
  lease(job: ConsoleJob, holder: string, ttlMs: number, renewGeneration?: number): Promise<LeaseResult>;
  /** Reads the mode of a job without touching its lease. `on` when the job has no row. */
  getMode(job: ConsoleJob): Promise<ConsoleJobMode>;
  /** Sets the mode of a job (creates an expired row when the job has none). */
  setMode(job: ConsoleJob, mode: ConsoleJobMode): Promise<ConsoleJobMode>;
  /** Ends the lease early. False when the holder or generation no longer matches. */
  release(job: ConsoleJob, holder: string, generation: number): Promise<boolean>;
  /** Records the last run. False (fenced) when the holder or generation no longer matches. */
  report(job: ConsoleJob, holder: string, generation: number, report: ConsoleJobReport): Promise<boolean>;
}

/** Token-shaped text is redacted first, then the text is cut. `redactText` already collapses spaces and clips. */
export const clipError = (text: string | undefined): string | undefined => {
  if (text === undefined || text === "") return undefined;
  const out = redactText(text, MAX_ERROR_CHARS);
  return out === "" ? undefined : out;
};

/** The in-memory store: tests, and a gateway with no database. */
export class MemoryConsoleJobStore implements ConsoleJobStore {
  private readonly rows = new Map<ConsoleJob, { holder: string; generation: number; acquiredAt: number; heartbeatAt: number; expires: number; mode: ConsoleJobMode; status?: ConsoleJobStatus; runAt?: number; error?: string }>();
  constructor(private readonly now: () => number = Date.now) {}

  async list(): Promise<ConsoleJobRow[]> {
    const t = this.now();
    return CONSOLE_JOBS.flatMap((job) => {
      const r = this.rows.get(job);
      if (!r) return [];
      return [{
        job, holder: r.holder, generation: r.generation, acquiredAt: new Date(r.acquiredAt).toISOString(), heartbeatAt: new Date(r.heartbeatAt).toISOString(),
        leaseExpiresAt: new Date(r.expires).toISOString(), active: r.expires > t, mode: r.mode,
        ...(r.status ? { lastStatus: r.status } : {}), ...(r.runAt !== undefined ? { lastRunAt: new Date(r.runAt).toISOString() } : {}), ...(r.error ? { lastError: r.error } : {}),
      }];
    });
  }

  private answer(job: ConsoleJob, granted: boolean, r: { holder: string; generation: number; expires: number; mode: ConsoleJobMode }, t: number): LeaseResult {
    const remainingMs = Math.max(0, r.expires - t);
    return { granted, job, holder: r.holder, generation: r.generation, leaseExpiresAt: new Date(r.expires).toISOString(), active: remainingMs > 0, remainingMs, mode: r.mode };
  }

  async lease(job: ConsoleJob, holder: string, ttlMs: number, renewGeneration?: number): Promise<LeaseResult> {
    const t = this.now();
    const r = this.rows.get(job);
    const live = r !== undefined && r.expires > t;
    const renewal = live && r.holder === holder && r.generation === renewGeneration;
    if (renewGeneration !== undefined && !renewal) {
      return r ? this.answer(job, false, r, t) : { granted: false, job, holder: "", generation: 0, leaseExpiresAt: new Date(0).toISOString(), active: false, remainingMs: 0, mode: "on" };
    }
    if (r && live && !renewal) return this.answer(job, false, r, t);
    const next = { holder, generation: renewal ? r.generation : (r?.generation ?? 0) + 1, acquiredAt: renewal ? r.acquiredAt : t, heartbeatAt: t, expires: t + ttlMs, mode: r?.mode ?? "on", status: r?.status, runAt: r?.runAt, error: r?.error };
    this.rows.set(job, next);
    return this.answer(job, true, next, t);
  }

  async getMode(job: ConsoleJob): Promise<ConsoleJobMode> {
    return this.rows.get(job)?.mode ?? "on";
  }

  async setMode(job: ConsoleJob, mode: ConsoleJobMode): Promise<ConsoleJobMode> {
    const t = this.now();
    const r = this.rows.get(job);
    if (r) r.mode = mode;
    else this.rows.set(job, { holder: "", generation: 0, acquiredAt: t, heartbeatAt: t, expires: t, mode });
    return mode;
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
    const rows = await this.sql`SELECT job, holder, generation, acquired_at, heartbeat_at, lease_expires_at, (lease_expires_at > clock_timestamp()) AS active,
      mode, last_status, last_run_at, last_error FROM gateway_console_jobs ORDER BY job`;
    return rows.filter((r: { job: string }) => isConsoleJob(r.job)).map((r: Record<string, unknown>) => ({
      job: r.job as ConsoleJob, holder: String(r.holder), generation: Number(r.generation), acquiredAt: iso(r.acquired_at), heartbeatAt: iso(r.heartbeat_at),
      leaseExpiresAt: iso(r.lease_expires_at), active: r.active === true, mode: isConsoleJobMode(r.mode) ? r.mode : "on",
      ...(isConsoleJobStatus(r.last_status) ? { lastStatus: r.last_status } : {}),
      ...(r.last_run_at ? { lastRunAt: iso(r.last_run_at) } : {}),
      ...(typeof r.last_error === "string" && r.last_error ? { lastError: r.last_error } : {}),
    }));
  }

  /**
   * One statement. A live lease is granted again only to the same holder that names the generation it holds (a heartbeat); a free or
   * expired lease goes to the first caller WITHOUT a generation (a renewal never takes a dead lease), and the row lock makes two racing pods get one grant. `active` and `remainingMs` are database time.
   * Expiry is decided with `clock_timestamp()`, not `now()`: `now()` is the transaction start, and a statement that waits for the row lock would
   * judge a lease live that a release had just ended.
   */
  async lease(job: ConsoleJob, holder: string, ttlMs: number, renewGeneration?: number): Promise<LeaseResult> {
    const renew = renewGeneration ?? null;
    const won = await this.sql`INSERT INTO gateway_console_jobs AS j (job, holder, generation, acquired_at, heartbeat_at, lease_expires_at, updated_at)
      VALUES (${job}, ${holder}, 1, clock_timestamp(), clock_timestamp(), clock_timestamp() + ${ttlMs} * interval '1 millisecond', clock_timestamp())
      ON CONFLICT (job) DO UPDATE SET
        generation = CASE WHEN j.holder = EXCLUDED.holder AND j.lease_expires_at > clock_timestamp() THEN j.generation ELSE j.generation + 1 END,
        acquired_at = CASE WHEN j.holder = EXCLUDED.holder AND j.lease_expires_at > clock_timestamp() THEN j.acquired_at ELSE clock_timestamp() END,
        holder = EXCLUDED.holder, heartbeat_at = clock_timestamp(), lease_expires_at = EXCLUDED.lease_expires_at, updated_at = clock_timestamp()
      WHERE (${renew}::bigint IS NULL AND j.lease_expires_at <= clock_timestamp())
         OR (${renew}::bigint IS NOT NULL AND j.lease_expires_at > clock_timestamp() AND j.holder = EXCLUDED.holder AND j.generation = ${renew}::bigint)
      RETURNING holder, generation, lease_expires_at, mode, true AS active, ${ttlMs}::bigint AS remaining_ms`;
    if (won[0]) return this.result(job, true, won[0]);
    const cur = await this.sql`SELECT holder, generation, lease_expires_at, mode, (lease_expires_at > clock_timestamp()) AS active,
      greatest(0, floor(extract(epoch FROM (lease_expires_at - clock_timestamp())) * 1000))::bigint AS remaining_ms FROM gateway_console_jobs WHERE job = ${job}`;
    // The row vanished between the two statements (a manual delete): report the lease as not granted and not active, the caller retries.
    return cur[0] ? this.result(job, false, cur[0]) : { granted: false, job, holder: "", generation: 0, leaseExpiresAt: new Date(0).toISOString(), active: false, remainingMs: 0, mode: "on" };
  }

  private result(job: ConsoleJob, granted: boolean, r: Record<string, unknown>): LeaseResult {
    return {
      granted, job, holder: String(r.holder), generation: Number(r.generation), leaseExpiresAt: iso(r.lease_expires_at),
      active: r.active === true, remainingMs: Number(r.remaining_ms), mode: isConsoleJobMode(r.mode) ? r.mode : "on",
    };
  }

  async getMode(job: ConsoleJob): Promise<ConsoleJobMode> {
    const rows = await this.sql`SELECT mode FROM gateway_console_jobs WHERE job = ${job}`;
    return isConsoleJobMode(rows[0]?.mode) ? rows[0].mode : "on";
  }

  async setMode(job: ConsoleJob, mode: ConsoleJobMode): Promise<ConsoleJobMode> {
    const rows = await this.sql`INSERT INTO gateway_console_jobs AS j (job, holder, generation, lease_expires_at, mode)
      VALUES (${job}, '', 0, now(), ${mode})
      ON CONFLICT (job) DO UPDATE SET mode = EXCLUDED.mode, updated_at = now() RETURNING mode`;
    return isConsoleJobMode(rows[0]?.mode) ? rows[0].mode : mode;
  }

  async release(job: ConsoleJob, holder: string, generation: number): Promise<boolean> {
    const rows = await this.sql`UPDATE gateway_console_jobs SET lease_expires_at = clock_timestamp(), updated_at = now()
      WHERE job = ${job} AND holder = ${holder} AND generation = ${generation} RETURNING job`;
    return rows.length > 0;
  }

  async report(job: ConsoleJob, holder: string, generation: number, report: ConsoleJobReport): Promise<boolean> {
    const rows = await this.sql`UPDATE gateway_console_jobs SET last_status = ${report.status}, last_run_at = now(), last_error = ${clipError(report.error) ?? null}, updated_at = now()
      WHERE job = ${job} AND holder = ${holder} AND generation = ${generation} RETURNING job`;
    return rows.length > 0;
  }
}
