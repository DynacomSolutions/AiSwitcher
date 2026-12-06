import type { Hono } from "hono";
import { isJobMode, MAX_JOB_ERROR, type JobMode, type JobRow, type JobStore } from "./jobs/store.ts";

/** The jobs the admin routes know: the store and the registered jobs (name and interval). Absent until the runner exists. */
export interface JobsAdminDeps {
  store: JobStore;
  registered(): readonly { name: string; intervalMs: number }[];
  isRunning?(name: string): boolean;
}

export interface JobView {
  job: string;
  registered: boolean;
  intervalMs: number | null;
  enabled: boolean;
  mode: JobMode;
  running: boolean;
  lastStartAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  state: Record<string, unknown>;
}

const view = (row: JobRow | undefined, name: string, def: { intervalMs: number } | undefined, running: boolean): JobView => ({
  job: name,
  registered: def !== undefined,
  intervalMs: def?.intervalMs ?? null,
  enabled: row?.enabled ?? true,
  mode: row?.mode ?? "on",
  running,
  lastStartAt: row?.lastStartAt ?? null,
  lastOkAt: row?.lastOkAt ?? null,
  lastError: row?.lastError ? row.lastError.slice(0, MAX_JOB_ERROR) : null,
  state: row?.state ?? {},
});

type Err = (status: 400 | 404 | 503, message: string) => Response;

/**
 * Admin routes of the leader jobs (admin bearer token, admin.ts). The switch of a job is a database row: no env var, no file.
 * - GET /jobs          `{jobs: [JobView]}`: every registered job (defaults when it has no row yet) and any row of a job no longer registered.
 * - PUT /jobs/:name    `{enabled?: boolean, mode?: "off" | "observe" | "on"}` sets the switch of a registered job and answers its JobView.
 * Both answer 404 when the gateway has no job runner.
 */
export function registerJobsAdmin(hono: Hono, getDeps: (() => JobsAdminDeps | undefined) | undefined, err: Err): void {
  hono.get("/jobs", async (c) => {
    const deps = getDeps?.();
    if (!deps) return err(404, "jobs are not available");
    const rows = new Map((await deps.store.list()).map((r) => [r.job, r]));
    const reg = deps.registered();
    const out = reg.map((d) => view(rows.get(d.name), d.name, d, deps.isRunning?.(d.name) ?? false));
    for (const [name, row] of rows) if (!reg.some((d) => d.name === name)) out.push(view(row, name, undefined, false));
    return c.json({ jobs: out });
  });

  hono.put("/jobs/:name", async (c) => {
    const deps = getDeps?.();
    if (!deps) return err(404, "jobs are not available");
    const name = c.req.param("name");
    const def = deps.registered().find((d) => d.name === name);
    if (!def) return err(404, "no such job");
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return err(400, "body must be JSON");
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return err(400, "body must be an object");
    const body = raw as Record<string, unknown>;
    if (Object.keys(body).some((k) => k !== "enabled" && k !== "mode")) return err(400, "only enabled and mode can be set");
    if (body.enabled === undefined && body.mode === undefined) return err(400, "give enabled or mode");
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") return err(400, "enabled must be true or false");
    if (body.mode !== undefined && !isJobMode(body.mode)) return err(400, "mode must be off, observe or on");
    const row = await deps.store.configure(name, { ...(body.enabled !== undefined ? { enabled: body.enabled as boolean } : {}), ...(body.mode !== undefined ? { mode: body.mode as JobMode } : {}) });
    return c.json(view(row, name, def, deps.isRunning?.(name) ?? false));
  });
}
