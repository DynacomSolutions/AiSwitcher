import { CONSOLE_JOBS, failsClosed, LEASE_DEFAULT_MS, type ConsoleJob, type ConsoleJobReport } from "../gateway/console-jobs.ts";

/**
 * Console side of the job leases (docs/agents/console-web.md, "Console jobs in the gateway"). It reads NO host file: the gateway admin
 * URL and token are constructor input (the caller takes them from its environment or the HA store settings), never `~/.secrets`.
 *
 * Failure policy is per job (CONSOLE_JOB_TABLE): when the lease cannot be confirmed (no admin, unreachable, slow, 5xx, 404, bad body),
 * a job that forks a token or acts twice (auth-refresh, pool-swap, reset-expiry-push) FAILS CLOSED and does not run. An idempotent job
 * FAILS OPEN and runs, with a `degraded` reason. Only a lease that the database says is live and held by ANOTHER holder is a clear deny.
 * The client never compares a lease expiry with its own clock: it reads `active` and `remainingMs`, computed on the database clock.
 */

export type JobGate =
  /** `remainingMs` is the database-clock time left at answer time; `deadline` is `performance.now()` at send plus that, a monotonic local deadline. */
  | { allow: true; generation: number; mode: "on"; remainingMs: number; deadline: number }
  | { allow: true; degraded: string; mode: "on" }
  | { allow: false; holder: string }
  /** A renewal came back refused or with another generation: this holder no longer owns the lease. The run must stop. */
  | { allow: false; lost: true }
  | { allow: false; degraded: string };

export interface ConsoleJobsClientDeps {
  /** Gateway admin URL and bearer token. Required: this client never looks for them on disk. */
  admin: { url: string; token: string } | undefined;
  fetch?: typeof fetch;
  /** Longest one call waits. Default 3 s: a slow gateway must never hold a job back. */
  timeoutMs?: number;
  /** Every degraded answer, refused report and failed release goes here. Default: the console log. */
  log?: (line: string) => void;
  /** Process id and random suffix of the holder name (tests). */
  hostname?: string;
  pid?: number;
  random?: () => string;
}

/** A holder name no two processes share: `<hostname>:<pid>:<random>`, as the gateway replica id. The gateway store also refuses a live lease without its generation. */
export function newHolder(deps: Pick<ConsoleJobsClientDeps, "hostname" | "pid" | "random"> = {}): string {
  const host = (deps.hostname ?? process.env.HOSTNAME ?? "console").replace(/[^A-Za-z0-9.-]/g, "-").slice(0, 30) || "console";
  const raw = `${host}:${deps.pid ?? process.pid}:${deps.random?.() ?? crypto.randomUUID().slice(0, 8)}`;
  return raw.replace(/[^A-Za-z0-9._:@+-]/g, "-").slice(0, 64);
}

export class ConsoleJobsClient {
  readonly holder: string;
  private readonly generations = new Map<ConsoleJob, number>();
  private readonly log: (line: string) => void;

  constructor(private readonly deps: ConsoleJobsClientDeps) {
    this.holder = newHolder(deps);
    this.log = deps.log ?? ((line) => console.warn(line));
  }

  private async call(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> } | { degraded: string }> {
    const admin = this.deps.admin;
    if (!admin?.url || !admin.token) return { degraded: "no gateway admin" };
    try {
      const res = await (this.deps.fetch ?? fetch)(`${admin.url.replace(/\/+$/, "")}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.deps.timeoutMs ?? 3_000),
        redirect: "error",
      });
      const json = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
      if (res.status >= 500) return { degraded: `gateway answered ${res.status}` };
      if (!json || typeof json !== "object") return { degraded: "gateway answer was not valid" };
      return { status: res.status, json };
    } catch {
      return { degraded: "gateway unreachable or slow" };
    }
  }

  private unconfirmed(job: ConsoleJob, reason: string): JobGate {
    if (failsClosed(job)) {
      this.log(`console job ${job}: lease not confirmed (${reason}); NOT running (this job acts twice if run twice)`);
      return { allow: false, degraded: reason };
    }
    this.log(`console job ${job}: lease not confirmed (${reason}); running anyway (idempotent job)`);
    return { allow: true, degraded: reason, mode: "on" };
  }

  /** Takes or renews the lease. A holder renews with the generation it holds. */
  async acquire(job: ConsoleJob, ttlMs: number = LEASE_DEFAULT_MS): Promise<JobGate> {
    const held = this.generations.get(job);
    const sent = performance.now();
    const r = await this.call(`/console-jobs/${job}/lease`, { holder: this.holder, ttlMs, ...(held === undefined ? {} : { generation: held }) });
    if ("degraded" in r) return this.unconfirmed(job, r.degraded);
    const { status, json } = r;
    if (status === 200 && json.granted === true && typeof json.generation === "number" && typeof json.remainingMs === "number") {
      if (held !== undefined && json.generation !== held) {
        // A renewal must keep its generation. Another one means a new lease took over: never run on it.
        this.generations.delete(job);
        return { allow: false, lost: true };
      }
      this.generations.set(job, json.generation);
      // `observe` is a shadow mode of the gateway runner only. A console job always runs for real: the mode is never passed on.
      return { allow: true, generation: json.generation, mode: "on", remainingMs: json.remainingMs, deadline: sent + json.remainingMs };
    }
    if (status === 200 && json.granted === false) {
      this.generations.delete(job);
      if (held !== undefined) return { allow: false, lost: true };
      // The database says whether the lease is live. A live lease of another holder is a deny. A dead one is a stale answer.
      if (json.active === true && typeof json.remainingMs === "number" && json.remainingMs > 0 && typeof json.holder === "string" && json.holder) return { allow: false, holder: json.holder };
      return this.unconfirmed(job, "stale lease answer");
    }
    return this.unconfirmed(job, status === 200 ? "unusable lease answer" : `gateway answered ${status}`);
  }

  /** Run report. Never throws; false when not recorded. */
  async report(job: ConsoleJob, generation: number, report: ConsoleJobReport): Promise<boolean> {
    const r = await this.call(`/console-jobs/${job}/report`, { holder: this.holder, generation, ...report });
    if ("degraded" in r) {
      this.log(`console job ${job}: report not recorded (${r.degraded})`);
      return false;
    }
    if (r.status === 200 && r.json.recorded === true) return true;
    this.log(`console job ${job}: report refused (gateway answered ${r.status}; the lease is no longer ours)`);
    return false;
  }

  async release(job: ConsoleJob, generation: number): Promise<boolean> {
    this.generations.delete(job);
    const r = await this.call(`/console-jobs/${job}/release`, { holder: this.holder, generation });
    if ("degraded" in r) {
      this.log(`console job ${job}: release failed (${r.degraded}); the lease ends at its expiry`);
      return false;
    }
    if (r.status === 200 && r.json.released === true) return true;
    this.log(`console job ${job}: release refused (gateway answered ${r.status})`);
    return false;
  }
}

/** The jobs this client knows (the whole job table). */
export const CLIENT_JOBS: readonly ConsoleJob[] = CONSOLE_JOBS;
