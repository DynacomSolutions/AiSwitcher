import type { ProjectsDailyRow, ProjectsDailyView, ProjectsDiagnostics } from "../gateway/types.ts";
import { adminGet, type LoadGatewayToolsDeps } from "./gateway-tools.ts";

/**
 * Loader of the gateway's daily project rollup (`GET /usage/projects/daily` on the admin API) and the mapping to the rows of
 * `GET /api/usage/projects`. Never throws: a failed read is the result's `error`; `outdated` is true when the gateway has no such route yet.
 */

export interface GatewayProjectsView {
  configured: boolean;
  view?: ProjectsDailyView;
  error?: string;
  outdated?: true;
  /** The rollup has not run yet (a 503 with code `rollup_not_run`). */
  notRun?: true;
}

export const PROJECTS_OUTDATED_MESSAGE = "gateway not yet updated: it has no project rollup route, so the project tabs wait for the new gateway version";

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const n = (v: unknown): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/** Maps the admin body to a view. Malformed rows are dropped. */
export function mapGatewayProjectsDaily(json: unknown): ProjectsDailyView | undefined {
  const b = json as Record<string, unknown> | null;
  if (!b || typeof b.zone !== "string" || typeof b.rolledThrough !== "string" || !Array.isArray(b.rows)) return undefined;
  const rows: ProjectsDailyRow[] = [];
  for (const raw of b.rows) {
    const r = raw as Record<string, unknown> | null;
    if (!r || typeof r.day !== "string" || typeof r.provider !== "string" || typeof r.identity !== "string") continue;
    rows.push({
      day: r.day, provider: r.provider, identity: r.identity, client: str(r.client), project: str(r.project), requests: n(r.requests),
      inputTokens: n(r.inputTokens), outputTokens: n(r.outputTokens), cacheReadTokens: n(r.cacheReadTokens), cacheWriteTokens: n(r.cacheWriteTokens),
      estCostUsd: n(r.estCostUsd), unpricedRequests: n(r.unpricedRequests), lastTs: typeof r.lastTs === "string" ? r.lastTs : null,
    });
  }
  return {
    zone: b.zone, rolledThrough: b.rolledThrough, projectDataFrom: typeof b.projectDataFrom === "string" ? b.projectDataFrom : null,
    backfilled: b.backfilled === true, updatedAt: typeof b.updatedAt === "string" ? b.updatedAt : new Date(0).toISOString(),
    rows, truncated: b.truncated === true, truncatedBefore: typeof b.truncatedBefore === "string" ? b.truncatedBefore : null,
  };
}

/** Days of history the project tabs read: "All time" on these tabs means the last 366 days, so a poll never reads the whole ledger history. */
export const PROJECTS_HISTORY_DAYS = 366;

/** The first day to read, in UTC, `PROJECTS_HISTORY_DAYS` days before `now`. */
export function projectsHistoryFrom(now: Date = new Date()): string {
  return new Date(now.getTime() - PROJECTS_HISTORY_DAYS * 86_400_000).toISOString().slice(0, 10);
}

/** The rows of the served rollup from `from` on (default: the history window), clients summed. */
export async function loadGatewayProjectsDaily(deps: LoadGatewayToolsDeps & { from?: string } = {}): Promise<GatewayProjectsView> {
  const got = await adminGet(`/usage/projects/daily?from=${deps.from ?? projectsHistoryFrom()}`, deps);
  if (!got.configured) return { configured: false };
  if (!got.res) {
    // The tool helper words a 404 for the tool rollup. Say the project version here.
    return { configured: true, error: got.outdated ? PROJECTS_OUTDATED_MESSAGE : (got.error ?? "admin unreachable").replace("tool rollup", "project rollup"), ...(got.outdated ? { outdated: true as const } : {}), ...(got.notRun ? { notRun: true as const } : {}) };
  }
  const view = mapGatewayProjectsDaily(await got.res.json().catch(() => undefined));
  return view ? { configured: true, view } : { configured: true, error: "admin answered an unreadable project rollup" };
}

export interface GatewayProjectsDiagnosticsResult {
  configured: boolean;
  diagnostics?: ProjectsDiagnostics;
  error?: string;
  outdated?: true;
}

/** Read-only attribution counts from the gateway admin API (`GET /usage/projects/diagnostics`). Never throws. */
export async function loadGatewayProjectsDiagnostics(deps: LoadGatewayToolsDeps = {}): Promise<GatewayProjectsDiagnosticsResult> {
  const got = await adminGet("/usage/projects/diagnostics", deps);
  if (!got.configured) return { configured: false };
  if (!got.res) return { configured: true, error: got.outdated ? PROJECTS_OUTDATED_MESSAGE : (got.error ?? "admin unreachable"), ...(got.outdated ? { outdated: true as const } : {}) };
  const body = (await got.res.json().catch(() => undefined)) as ProjectsDiagnostics | undefined;
  if (!body || typeof body !== "object" || !Array.isArray(body.unattributedByMonthSource)) return { configured: true, error: "admin answered unreadable project diagnostics" };
  return { configured: true, diagnostics: body };
}

/** Read an on-demand page without entering the project polling cache. */
export async function loadGatewayProjectSessions(params: URLSearchParams, deps: LoadGatewayToolsDeps = {}): Promise<Response> {
  const got = await adminGet(`/usage/projects/sessions?${params}`, deps);
  if (!got.configured || !got.res) {
    const status = !got.configured || got.outdated ? 503 : got.status ?? 502;
    const error = status === 400 ? "Invalid project session filters." : "Project session breakdown unavailable.";
    return Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
  }
  return new Response(got.res.body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** One row as `GET /api/usage/projects` serves it. `path` is always empty: the ledger holds a repository label, never a folder. */
export interface LedgerProjectApiRow {
  path: "";
  /** The label `org/repo`, or "" for requests that reported no project. */
  project: string;
  repo?: string;
  org?: string;
  source: "ledger";
  provider: string;
  identity: string;
  tool: string;
  date: string;
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  messages: number;
  lastMs: number;
  /** Requests with tokens and no price: their cost is missing from `cost`, not zero. */
  unpriced?: number;
}

export interface LedgerProjectsResponse {
  source: "gateway-ledger";
  /** True once a full pass of the rollup reached today. */
  complete: boolean;
  /** First day with a reported project, or null when none yet. */
  projectDataFrom: string | null;
  generatedAt: string;
  zone: string;
  truncatedBefore?: string;
  rows: LedgerProjectApiRow[];
}

/** The answer while the rollup has not run once: honest and empty, never the old host file. */
export const EMPTY_LEDGER_PROJECTS: LedgerProjectsResponse = { source: "gateway-ledger", complete: false, projectDataFrom: null, generatedAt: new Date(0).toISOString(), zone: "", rows: [] };

/** The console answer for a ledger view. The org is the first segment of the label, the repository is the whole label. */
export function buildLedgerProjects(view: ProjectsDailyView): LedgerProjectsResponse {
  const rows = view.rows.map((r): LedgerProjectApiRow => {
    const slash = r.project.lastIndexOf("/");
    return {
      path: "", project: r.project, ...(r.project !== "" ? { repo: r.project, ...(slash > 0 ? { org: r.project.slice(0, slash) } : {}) } : {}),
      source: "ledger", provider: r.provider, identity: r.identity, tool: r.client, date: r.day,
      cost: r.estCostUsd, input: r.inputTokens, output: r.outputTokens, cacheRead: r.cacheReadTokens, cacheWrite: r.cacheWriteTokens,
      messages: r.requests, lastMs: r.lastTs ? Date.parse(r.lastTs) || 0 : 0, ...(r.unpricedRequests > 0 ? { unpriced: r.unpricedRequests } : {}),
    };
  });
  return {
    source: "gateway-ledger", complete: view.backfilled, projectDataFrom: view.projectDataFrom, generatedAt: view.updatedAt, zone: view.zone,
    ...(view.truncated && view.truncatedBefore ? { truncatedBefore: view.truncatedBefore } : {}), rows,
  };
}
