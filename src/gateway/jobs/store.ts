import type { SQL } from "bun";

/** `off` runs nothing, `observe` runs the job without its effects (the job reads `ctx.mode`), `on` runs it fully. */
export const JOB_MODES = ["off", "observe", "on"] as const;
export type JobMode = (typeof JOB_MODES)[number];
export const isJobMode = (v: unknown): v is JobMode => typeof v === "string" && (JOB_MODES as readonly string[]).includes(v);

/** A job name is a path segment and a metric label: a short lower-case slug. */
export const JOB_NAME = /^[a-z][a-z0-9-]{0,47}$/;
/** Longest `last_error` kept. A longer message is cut: the column is a hint, the pod log has the rest. */
export const MAX_JOB_ERROR = 200;

export interface JobRow {
  job: string;
  enabled: boolean;
  mode: JobMode;
  lastStartAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  state: Record<string, unknown>;
  /** Until this time (store clock) one replica holds the run. Never shown by the admin route. */
  claimUntil: string | null;
}

export interface JobFinish {
  ok: boolean;
  error?: string;
  /** New job progress. Absent keeps the old value. */
  state?: Record<string, unknown>;
}

/**
 * The rows behind the leader job runner. The store clock decides every claim, so replicas with different clocks agree.
 * `claim` and `finish` are the fence: leadership can overlap for one tick after a network split, so a run starts only with a
 * claim, and only the holder of the claim can finish it. A claim that is never finished expires.
 */
export interface JobStore {
  list(): Promise<JobRow[]>;
  /** Sets the switch of a job (creates the row). Only the given fields change. */
  configure(job: string, patch: { enabled?: boolean; mode?: JobMode }): Promise<JobRow>;
  /** Starts a run: undefined when the job is disabled (or `off`), or another holder has a live claim. Absent row = defaults (enabled, `on`). */
  claim(job: string, holder: string, ttlMs: number): Promise<JobRow | undefined>;
  /** Ends the run of `holder`. False when the claim was lost (expired and taken): nothing is written then. */
  finish(job: string, holder: string, result: JobFinish): Promise<boolean>;
}

const cut = (s: string | undefined): string | null => (s === undefined ? null : s.slice(0, MAX_JOB_ERROR));

export class MemoryJobStore implements JobStore {
  private readonly rows = new Map<string, JobRow & { holder: string | null }>();
  constructor(private readonly now: () => number = Date.now) {}

  private row(job: string): JobRow & { holder: string | null } {
    let r = this.rows.get(job);
    if (!r) {
      r = { job, enabled: true, mode: "on", lastStartAt: null, lastOkAt: null, lastError: null, state: {}, claimUntil: null, holder: null };
      this.rows.set(job, r);
    }
    return r;
  }

  private view(r: JobRow & { holder: string | null }): JobRow {
    const { holder: _holder, ...rest } = r;
    return { ...rest, state: { ...r.state } };
  }

  async list(): Promise<JobRow[]> {
    return [...this.rows.values()].sort((a, b) => a.job.localeCompare(b.job)).map((r) => this.view(r));
  }

  async configure(job: string, patch: { enabled?: boolean; mode?: JobMode }): Promise<JobRow> {
    const r = this.row(job);
    if (patch.enabled !== undefined) r.enabled = patch.enabled;
    if (patch.mode !== undefined) r.mode = patch.mode;
    return this.view(r);
  }

  async claim(job: string, holder: string, ttlMs: number): Promise<JobRow | undefined> {
    const r = this.row(job);
    const now = this.now();
    if (!r.enabled || r.mode === "off") return undefined;
    if (r.claimUntil !== null && Date.parse(r.claimUntil) > now) return undefined;
    r.holder = holder;
    r.claimUntil = new Date(now + ttlMs).toISOString();
    r.lastStartAt = new Date(now).toISOString();
    return this.view(r);
  }

  async finish(job: string, holder: string, result: JobFinish): Promise<boolean> {
    const r = this.rows.get(job);
    if (!r || r.holder !== holder) return false;
    if (result.ok) {
      r.lastOkAt = new Date(this.now()).toISOString();
      r.lastError = null;
    } else {
      r.lastError = cut(result.error ?? "failed");
    }
    if (result.state) r.state = { ...result.state };
    r.holder = null;
    r.claimUntil = null;
    return true;
  }
}

type Rec = Record<string, unknown>;
const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string | number | Date).toISOString());
const parseState = (v: unknown): Record<string, unknown> => {
  const parsed = typeof v === "string" ? (JSON.parse(v) as unknown) : v;
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
};

function toRow(r: Rec): JobRow {
  return {
    job: String(r.job),
    enabled: r.enabled === true,
    mode: isJobMode(r.mode) ? r.mode : "on",
    lastStartAt: iso(r.last_start_at),
    lastOkAt: iso(r.last_ok_at),
    lastError: r.last_error === null || r.last_error === undefined ? null : String(r.last_error),
    state: parseState(r.state),
    claimUntil: iso(r.claim_until),
  };
}

/** Postgres rows of the jobs (migration 0048_gateway_job_state). Transaction-route SQL only: no session statement. */
export class PgJobStore implements JobStore {
  constructor(private readonly sql: SQL) {}

  async list(): Promise<JobRow[]> {
    const rows = (await this.sql.unsafe("SELECT * FROM gateway_job_state ORDER BY job")) as Rec[];
    return rows.map(toRow);
  }

  async configure(job: string, patch: { enabled?: boolean; mode?: JobMode }): Promise<JobRow> {
    const rows = (await this.sql.unsafe(
      `INSERT INTO gateway_job_state (job, enabled, mode) VALUES ($1, coalesce($2::boolean, true), coalesce($3::text, 'on'))
       ON CONFLICT (job) DO UPDATE SET enabled = coalesce($2::boolean, gateway_job_state.enabled), mode = coalesce($3::text, gateway_job_state.mode), updated_at = now()
       RETURNING *`,
      [job, patch.enabled ?? null, patch.mode ?? null],
    )) as Rec[];
    return toRow(rows[0] as Rec);
  }

  async claim(job: string, holder: string, ttlMs: number): Promise<JobRow | undefined> {
    const rows = (await this.sql.unsafe(
      `INSERT INTO gateway_job_state (job, claim_holder, claim_until, last_start_at)
       VALUES ($1, $2, now() + ($3::bigint * interval '1 millisecond'), now())
       ON CONFLICT (job) DO UPDATE SET claim_holder = excluded.claim_holder, claim_until = excluded.claim_until, last_start_at = excluded.last_start_at, updated_at = now()
       WHERE gateway_job_state.enabled AND gateway_job_state.mode <> 'off' AND (gateway_job_state.claim_until IS NULL OR gateway_job_state.claim_until < now())
       RETURNING *`,
      [job, holder, ttlMs],
    )) as Rec[];
    return rows[0] ? toRow(rows[0]) : undefined;
  }

  async finish(job: string, holder: string, result: JobFinish): Promise<boolean> {
    const rows = (await this.sql.unsafe(
      `UPDATE gateway_job_state SET
         last_ok_at = CASE WHEN $3::boolean THEN now() ELSE last_ok_at END,
         last_error = CASE WHEN $3::boolean THEN NULL ELSE $4::text END,
         state = coalesce($5::jsonb, state), claim_holder = NULL, claim_until = NULL, updated_at = now()
       WHERE job = $1 AND claim_holder = $2 RETURNING job`,
      [job, holder, result.ok, result.ok ? null : cut(result.error ?? "failed"), result.state ? JSON.stringify(result.state) : null],
    )) as Rec[];
    return rows.length > 0;
  }
}
