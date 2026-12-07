import type { Hono } from "hono";
import { clipError, CONSOLE_JOBS, HOLDER_PATTERN, isConsoleJob, isConsoleJobMode, isConsoleJobStatus, LEASE_MAX_MS, LEASE_MIN_MS, type ConsoleJobStore } from "./console-jobs.ts";
import type { GatewayMetrics } from "./metrics.ts";

/**
 * Admin routes of the console job leases (behind the admin bearer token, answer 404 without a store). They hold state only and
 * run no job. Each caller decides its own failure policy per job (CONSOLE_JOB_TABLE): idempotent jobs may run on an unconfirmed lease,
 * jobs that fork a token or act twice fail closed. Every answer about a lease carries `active` and `remainingMs` on the database clock.
 *
 * - GET    /console-jobs                       `{jobs: [{job, holder, generation, acquiredAt, heartbeatAt, leaseExpiresAt, active, lastStatus?, lastRunAt?, lastError?}], known: [...]}`
 * - POST   /console-jobs/:job/lease            `{holder, ttlMs, generation?}` -> 200 `{granted, job, holder, generation, leaseExpiresAt, active, remainingMs, mode}` (granted false names the live holder;
 *                                               `generation` is sent by a live holder to renew, so a second process with the same holder name is refused).
 * - PUT    /console-jobs/:job/mode             `{mode: on|observe}` -> 200 `{job, mode}`. There is no off: a console job is never turned off.
 * - POST   /console-jobs/:job/release          `{holder, generation}` -> 200 `{released}`; 409 when the holder or generation is stale.
 * - POST   /console-jobs/:job/report           `{holder, generation, status: ok|error|skipped|degraded, error?}` -> 200 `{recorded: true}`; 409 when stale.
 */
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export interface ConsoleJobsAdminOptions {
  metrics?: Pick<GatewayMetrics, "jobRun" | "jobSuccess" | "consoleJobError">;
  log?: (line: string) => void;
  now?: () => number;
}

export function registerConsoleJobsAdmin(hono: Hono, getStore: (() => ConsoleJobStore | undefined) | undefined, o: ConsoleJobsAdminOptions = {}): void {
  const log = o.log ?? ((line: string) => console.warn(line));
  const note = (job: string, route: string, outcome: string) => log(JSON.stringify({ event: "console_job", job, route, outcome }));
  const noStore = () => Response.json({ error: "console jobs are not available" }, { status: 404 });
  const bad = (message: string) => Response.json({ error: message }, { status: 400 });
  const headers = { "cache-control": "no-store" };

  hono.get("/console-jobs", async (c) => {
    const store = getStore?.();
    if (!store) return noStore();
    return c.json({ jobs: await store.list(), known: CONSOLE_JOBS }, 200, headers);
  });

  async function body(c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown> | undefined> {
    const raw = await c.req.json().catch(() => undefined);
    return isRec(raw) ? raw : undefined;
  }
  const holderOf = (v: unknown): string | undefined => (typeof v === "string" && HOLDER_PATTERN.test(v) ? v : undefined);
  const generationOf = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? v : undefined);

  hono.post("/console-jobs/:job/lease", async (c) => {
    const store = getStore?.();
    if (!store) return noStore();
    const job = c.req.param("job");
    if (!isConsoleJob(job)) return bad("unknown console job");
    const b = await body(c);
    const holder = holderOf(b?.holder);
    if (!holder) return bad("holder must be 1 to 64 letters, digits or . _ : @ + -");
    const ttl = b?.ttlMs;
    if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < LEASE_MIN_MS || ttl > LEASE_MAX_MS) return bad(`ttlMs must be a whole number from ${LEASE_MIN_MS} to ${LEASE_MAX_MS}`);
    const renew = b?.generation === undefined ? undefined : generationOf(b.generation);
    if (b?.generation !== undefined && renew === undefined) return bad("generation must be a whole number of 1 or more");
    return c.json(await store.lease(job, holder, ttl, renew), 200, headers);
  });

  hono.put("/console-jobs/:job/mode", async (c) => {
    const store = getStore?.();
    if (!store) return noStore();
    const job = c.req.param("job");
    if (!isConsoleJob(job)) return bad("unknown console job");
    const b = await body(c);
    if (!b || Object.keys(b).some((k) => k !== "mode") || !isConsoleJobMode(b.mode)) return bad("body must be {mode: on|observe}");
    return c.json({ job, mode: await store.setMode(job, b.mode) }, 200, headers);
  });

  hono.post("/console-jobs/:job/release", async (c) => {
    const store = getStore?.();
    if (!store) return noStore();
    const job = c.req.param("job");
    if (!isConsoleJob(job)) return bad("unknown console job");
    const b = await body(c);
    const holder = holderOf(b?.holder);
    const generation = generationOf(b?.generation);
    if (!holder || generation === undefined) return bad("holder and generation are required");
    if (!(await store.release(job, holder, generation))) {
      note(job, "release", "stale");
      o.metrics?.jobRun?.(job, "lost");
      return c.json({ error: "stale lease", released: false }, 409, headers);
    }
    return c.json({ released: true }, 200, headers);
  });

  hono.post("/console-jobs/:job/report", async (c) => {
    const store = getStore?.();
    if (!store) return noStore();
    const job = c.req.param("job");
    if (!isConsoleJob(job)) return bad("unknown console job");
    const b = await body(c);
    const holder = holderOf(b?.holder);
    const generation = generationOf(b?.generation);
    if (!holder || generation === undefined) return bad("holder and generation are required");
    if (!isConsoleJobStatus(b?.status)) return bad("status must be ok, error, skipped or degraded");
    if (b?.error !== undefined && typeof b.error !== "string") return bad("error must be text");
    const error = clipError(b?.error as string | undefined);
    if (!(await store.report(job, holder, generation, { status: b.status, ...(error ? { error } : {}) }))) {
      note(job, "report", "stale");
      o.metrics?.jobRun?.(job, "lost");
      return c.json({ error: "stale lease", recorded: false }, 409, headers);
    }
    o.metrics?.jobRun?.(job, b.status);
    if (b.status === "ok") o.metrics?.jobSuccess?.(job, Math.floor((o.now ?? Date.now)() / 1000));
    return c.json({ recorded: true }, 200, headers);
  });
}
