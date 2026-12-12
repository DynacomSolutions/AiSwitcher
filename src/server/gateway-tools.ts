import { readSecretsKey } from "../cli/gateway/secrets-file.ts";
import type { ToolsDailyRow, ToolsDailyView, ToolsRevision } from "../gateway/types.ts";

/**
 * Loaders of the gateway's daily tool rollup (`GET /usage/tools/revision` and `GET /usage/tools/daily` on the admin API).
 * Credentials come from ~/.secrets (AIS_GATEWAY_ADMIN_URL, AIS_GATEWAY_ADMIN_TOKEN) or the same env names, like the other usage loaders.
 * Never throws: a failed read is the result's `error`. `outdated` is true when the gateway has no such route yet (older version).
 */

export interface GatewayToolsRevision {
  configured: boolean;
  revision?: ToolsRevision;
  error?: string;
  outdated?: true;
}

export interface GatewayToolsView {
  configured: boolean;
  view?: ToolsDailyView;
  error?: string;
  outdated?: true;
}

export interface LoadGatewayToolsDeps {
  admin?: { url: string; token: string };
  fetch?: typeof fetch;
  secretsPath?: string;
  timeoutMs?: number;
}

/** What a query asks of the daily read. The console passes the range and only the dimensions it needs. */
export interface GatewayToolsQuery {
  from?: string;
  to?: string;
  provider?: string;
  /** Keep apps apart. The breakdown series never needs them. */
  byApp?: boolean;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const n = (v: unknown): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

export const OUTDATED_MESSAGE = "gateway not yet updated: it has no tool rollup route, so the breakdown waits for the new gateway version";

export function mapGatewayToolsRevision(json: unknown): ToolsRevision | undefined {
  const b = json as Record<string, unknown> | null;
  if (!b || typeof b.zone !== "string" || typeof b.rolledThrough !== "string" || typeof b.updatedAt !== "string") return undefined;
  return { zone: b.zone, rolledThrough: b.rolledThrough, toolDataFrom: typeof b.toolDataFrom === "string" ? b.toolDataFrom : null, backfilled: b.backfilled === true, updatedAt: b.updatedAt };
}

/** Maps the admin body to a view. Malformed rows are dropped. */
export function mapGatewayToolsDaily(json: unknown): ToolsDailyView | undefined {
  const body = json as Record<string, unknown> | null;
  const rev = mapGatewayToolsRevision({ updatedAt: new Date(0).toISOString(), ...body });
  if (!body || !rev || !Array.isArray(body.rows)) return undefined;
  const rows: ToolsDailyRow[] = [];
  for (const raw of body.rows) {
    const r = raw as Record<string, unknown> | null;
    if (!r || typeof r.day !== "string" || typeof r.provider !== "string" || typeof r.identity !== "string" || typeof r.kind !== "string") continue;
    rows.push({
      day: r.day, app: str(r.app), provider: r.provider, identity: r.identity, model: typeof r.model === "string" && r.model !== "" ? r.model : null,
      kind: r.kind, name: str(r.name), requests: n(r.requests), toolCalls: n(r.toolCalls), toolErrors: n(r.toolErrors),
      inputTokens: n(r.inputTokens), outputTokens: n(r.outputTokens), cacheReadTokens: n(r.cacheReadTokens), cacheWriteTokens: n(r.cacheWriteTokens), estCostUsd: n(r.estCostUsd),
    });
  }
  return { ...rev, rows, truncated: body.truncated === true, truncatedBefore: typeof body.truncatedBefore === "string" ? body.truncatedBefore : null };
}

export async function adminGet(path: string, deps: LoadGatewayToolsDeps): Promise<{ configured: false } | { configured: true; res?: Response; status?: number; error?: string; outdated?: true; notRun?: true }> {
  const url = deps.admin?.url ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_URL", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_URL;
  const token = deps.admin?.token ?? (await readSecretsKey("AIS_GATEWAY_ADMIN_TOKEN", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_TOKEN;
  if (!url || !token) return { configured: false };
  try {
    const res = await (deps.fetch ?? fetch)(`${url.replace(/\/+$/, "")}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(deps.timeoutMs ?? 30_000) });
    if (res.ok) return { configured: true, res };
    if (res.status === 404) return { configured: true, error: OUTDATED_MESSAGE, outdated: true };
    // A 503 means "not run yet" only when the body says so (code `rollup_not_run`). Any other 503 is a failure, never an empty answer.
    if (res.status === 503 && ((await res.json().catch(() => undefined)) as { code?: unknown } | undefined)?.code === "rollup_not_run") return { configured: true, error: "the gateway tool rollup has not run yet", notRun: true };
    return { configured: true, status: res.status, error: `admin answered ${res.status}` };
  } catch {
    return { configured: true, error: "admin unreachable" };
  }
}

/** The cheap revision of the served rollup. */
export async function loadGatewayToolsRevision(deps: LoadGatewayToolsDeps = {}): Promise<GatewayToolsRevision> {
  const got = await adminGet("/usage/tools/revision", deps);
  if (!got.configured) return { configured: false };
  if (!got.res) return { configured: true, ...(got.error ? { error: got.error } : {}), ...(got.outdated ? { outdated: true as const } : {}) };
  const revision = mapGatewayToolsRevision(await got.res.json().catch(() => undefined));
  return revision ? { configured: true, revision } : { configured: true, error: "admin answered an unreadable tool rollup revision" };
}

/** The rows of the requested range. Never the whole rollup when the query names a range. */
export async function loadGatewayToolsDaily(query: GatewayToolsQuery = {}, deps: LoadGatewayToolsDeps = {}): Promise<GatewayToolsView> {
  const params = new URLSearchParams();
  if (query.from) params.set("from", query.from);
  if (query.to) params.set("to", query.to);
  if (query.provider) params.set("provider", query.provider);
  if (query.byApp) params.set("by", "app");
  const qs = params.toString();
  const got = await adminGet(`/usage/tools/daily${qs ? `?${qs}` : ""}`, deps);
  if (!got.configured) return { configured: false };
  if (!got.res) return { configured: true, ...(got.error ? { error: got.error } : {}), ...(got.outdated ? { outdated: true as const } : {}) };
  const view = mapGatewayToolsDaily(await got.res.json().catch(() => undefined));
  return view ? { configured: true, view } : { configured: true, error: "admin answered an unreadable tool rollup" };
}
