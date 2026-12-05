import type { Hono } from "hono";
import type { ModelsCheckEntry, ModelsCheckReport } from "../gateway/models-check.ts";
import { isEntryId } from "../gateway/models-check.ts";
import { gatewayAdminConfig } from "./gateway-apps.ts";
import { GATEWAY_PROVIDERS } from "../gateway/types.ts";
import { isRemovedProvider } from "../shared/removed-providers.ts";
import { HttpError } from "./types.ts";

export interface GatewayModelsDeps {
  adminConfig?: typeof gatewayAdminConfig;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Called with each valid models-check report so other read-only views (such as /api/pricing) can observe catalogue models without triggering a new scan. */
  onReport?: (report: ModelsCheckReport) => void;
}

/** One row of the index: counts only. */
export interface ModelsIndexRow {
  id: string;
  provider: string;
  kind: "identity" | "pool";
  name: string;
  members?: string[];
  upstreamOk: boolean;
  upstreamCount: number;
  /** The stage where the upstream read stopped, when it failed. */
  upstreamFailedStage?: string;
  /** HTTP status of the failed provider request, when it had one. */
  upstreamFailedStatus?: number;
  /** A short cause for the page. The gateway already removed tokens, links and ids from it. */
  upstreamFailedDetail?: string;
  apps: number;
  mismatches: number;
}

export interface ModelsIndex {
  configured: boolean;
  generatedAt?: string;
  rows: ModelsIndexRow[];
}

export interface ModelsDetail {
  configured: boolean;
  generatedAt?: string;
  entry?: ModelsCheckEntry;
}

const PROVIDERS: readonly string[] = GATEWAY_PROVIDERS;

export function indexRow(e: ModelsCheckEntry): ModelsIndexRow {
  const failed = e.upstream.stages.find((s) => !s.ok);
  return {
    id: e.id,
    provider: e.provider,
    kind: e.kind,
    name: e.name,
    ...(e.members ? { members: e.members } : {}),
    upstreamOk: e.upstream.ok,
    upstreamCount: e.upstream.models.length,
    ...(failed ? { upstreamFailedStage: failed.stage, ...(failed.status !== undefined ? { upstreamFailedStatus: failed.status } : {}), upstreamFailedDetail: failed.detail.slice(0, 300) } : {}),
    apps: e.apps.length,
    mismatches: e.mismatches,
  };
}

/** Read the gateway admin catalogue. Omit the query to fetch all entries. */
export function createGatewayModelsReader(deps: GatewayModelsDeps = {}) {
  return async (query = new URLSearchParams()): Promise<ModelsCheckReport | undefined> => {
    const admin = await (deps.adminConfig ?? gatewayAdminConfig)({});
    if (!admin) return undefined;
    let response: Response;
    try {
      response = await (deps.fetch ?? fetch)(`${admin.url}/models-check${query.size ? `?${query}` : ""}`, {
        headers: { authorization: `Bearer ${admin.token}` },
        // The gateway reads each provider with its own 8 s limit and shares the reads, so a whole run is well inside this.
        signal: AbortSignal.timeout(deps.timeoutMs ?? 75_000),
        redirect: "error",
      });
    } catch {
      throw new HttpError(502, "gateway admin unreachable");
    }
    const body = (await response.json().catch(() => undefined)) as (Partial<ModelsCheckReport> & { error?: unknown }) | undefined;
    if (!response.ok) {
      const status = [400, 404, 503, 504].includes(response.status) ? response.status : 502;
      throw new HttpError(status, typeof body?.error === "string" ? body.error.slice(0, 300) : `gateway admin answered ${response.status}`);
    }
    if (!body || !Array.isArray(body.entries) || typeof body.generatedAt !== "string") throw new HttpError(502, "the gateway model check answer was invalid");
    // An older gateway can still list a removed provider: the console drops it, so the page and the detail route agree.
    const report: ModelsCheckReport = {
      generatedAt: body.generatedAt,
      entries: body.entries.filter((e) => typeof e?.provider === "string" && !isRemovedProvider(e.provider) && PROVIDERS.includes(e.provider)),
    };
    deps.onReport?.(report);
    return report;
  };
}

/** Read-only console routes. Without gateway admin they return `configured: false`. */
export function registerGatewayModels(app: Hono, deps: GatewayModelsDeps = {}): void {
  const ask = createGatewayModelsReader(deps);
  const headers = { "cache-control": "no-store" };

  app.get("/api/models", async (c) => {
    const provider = c.req.query("provider")?.trim();
    if (provider && !PROVIDERS.includes(provider)) throw new HttpError(400, "unknown provider");
    const report = await ask(new URLSearchParams(provider ? { provider } : {}));
    if (!report) return c.json({ configured: false, rows: [] } satisfies ModelsIndex, 200, headers);
    return c.json({ configured: true, generatedAt: report.generatedAt, rows: report.entries.map(indexRow) } satisfies ModelsIndex, 200, headers);
  });

  app.get("/api/models/:id", async (c) => {
    const id = c.req.param("id");
    if (!isEntryId(id)) throw new HttpError(400, "invalid entry id");
    const report = await ask(new URLSearchParams({ id }));
    if (!report) return c.json({ configured: false } satisfies ModelsDetail, 200, headers);
    const entry = report.entries.find((e) => e.id === id);
    if (!entry) throw new HttpError(404, "no such identity or pool");
    return c.json({ configured: true, generatedAt: report.generatedAt, entry } satisfies ModelsDetail, 200, headers);
  });
}
