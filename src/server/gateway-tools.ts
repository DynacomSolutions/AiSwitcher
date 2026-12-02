import { readSecretsKey } from "../cli/gateway/secrets-file.ts";
import type { ToolsDailyRow, ToolsDailyView } from "../gateway/types.ts";

/**
 * Loader of the gateway's daily tool rollup (`GET /usage/tools/daily` on the admin API). Credentials come from
 * ~/.secrets (AIS_GATEWAY_ADMIN_URL, AIS_GATEWAY_ADMIN_TOKEN) or the same env names, like the other usage loaders.
 * Never throws: a failed read is the view's `error`.
 */

export interface GatewayToolsView {
  configured: boolean;
  view?: ToolsDailyView;
  error?: string;
}

export interface LoadGatewayToolsDeps {
  fetch?: typeof fetch;
  secretsPath?: string;
  timeoutMs?: number;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const n = (v: unknown): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/** Maps the admin body to a view. Malformed rows are dropped. */
export function mapGatewayToolsDaily(json: unknown): ToolsDailyView | undefined {
  const body = json as Record<string, unknown> | null;
  if (!body || typeof body.zone !== "string" || typeof body.rolledThrough !== "string" || !Array.isArray(body.rows)) return undefined;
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
  return { zone: body.zone, rolledThrough: body.rolledThrough, toolDataFrom: typeof body.toolDataFrom === "string" ? body.toolDataFrom : null, rows, truncated: body.truncated === true };
}

/** Reads the whole rollup (all days, all keys). The series builder filters in process, so one cached read serves every query. */
export async function loadGatewayToolsDaily(deps: LoadGatewayToolsDeps = {}): Promise<GatewayToolsView> {
  const url = (await readSecretsKey("AIS_GATEWAY_ADMIN_URL", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_URL;
  const token = (await readSecretsKey("AIS_GATEWAY_ADMIN_TOKEN", deps.secretsPath)) ?? process.env.AIS_GATEWAY_ADMIN_TOKEN;
  if (!url || !token) return { configured: false };
  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(`${url.replace(/\/+$/, "")}/usage/tools/daily`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(deps.timeoutMs ?? 30_000) });
    if (!res.ok) {
      return { configured: true, error: res.status === 404 ? "gateway admin has no tool rollup yet (older version)" : res.status === 503 ? "the gateway tool rollup has not run yet" : `admin answered ${res.status}` };
    }
    const view = mapGatewayToolsDaily(await res.json());
    return view ? { configured: true, view } : { configured: true, error: "admin answered an unreadable tool rollup" };
  } catch {
    return { configured: true, error: "admin unreachable" };
  }
}
