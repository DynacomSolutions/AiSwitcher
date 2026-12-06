import type { Hono } from "hono";
import { clipError, CONSOLE_JOBS, HOLDER_PATTERN, isConsoleJob, isConsoleJobStatus, LEASE_MAX_MS, LEASE_MIN_MS, type ConsoleJobStore } from "./console-jobs.ts";

/**
 * Admin routes of the console job leases (behind the admin bearer token, answer 404 without a store). They hold state only and
 * run no job. A caller treats every failure as "allow" (fail open): the old console pod keeps running its jobs meanwhile.
 *
 * - GET    /console-jobs                       `{jobs: [{job, holder, generation, acquiredAt, heartbeatAt, leaseExpiresAt, active, lastStatus?, lastRunAt?, lastError?}], known: [...]}`
 * - POST   /console-jobs/:job/lease            `{holder, ttlMs}` -> 200 `{granted, job, holder, generation, leaseExpiresAt}` (granted false names the live holder).
 * - POST   /console-jobs/:job/release          `{holder, generation}` -> 200 `{released}`; 409 when the holder or generation is stale.
 * - POST   /console-jobs/:job/report           `{holder, generation, status: ok|error|skipped|degraded, error?}` -> 200 `{recorded: true}`; 409 when stale.
 */
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function registerConsoleJobsAdmin(hono: Hono, getStore: (() => ConsoleJobStore | undefined) | undefined): void {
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
    return c.json(await store.lease(job, holder, ttl), 200, headers);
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
    if (!(await store.release(job, holder, generation))) return c.json({ error: "stale lease", released: false }, 409, headers);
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
    if (!(await store.report(job, holder, generation, { status: b.status, ...(error ? { error } : {}) }))) return c.json({ error: "stale lease", recorded: false }, 409, headers);
    return c.json({ recorded: true }, 200, headers);
  });
}
