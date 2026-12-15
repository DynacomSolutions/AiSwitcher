import { extractGrokbuildRequestModel } from "../connect-rpc.ts";
import { bearer, BASE_STRIP_HEADERS, unsupportedStyle, type ProviderAdapter, type ProviderCredential } from "./shared.ts";

/**
 * T3 "Grok Build" (`cursor` driver, `@cursor/sdk` 1.5.5), DB-first gateway provider.
 *
 * Sources (verified against T3 0.1.14 `packages/provider-cursor` and `@cursor/sdk` 1.5.5):
 * - REST catalog host (`GROKBUILD_CATALOG_BASE`): `https://api.cursor.com`
 *   Serves `GET /v1/models` (`{ items: [...] }`) and `GET /v1/me` with `Authorization: Bearer <apiKey>`.
 * - ConnectRPC backend host (`GROKBUILD_BACKEND_BASE`): `https://api2.cursor.sh`
 *   Serves `/agent.v1.AgentService/*` (Run, RunSSE, RunPoll, NameAgent, ...), `/aiserver.v1.BidiService/BidiAppend`,
 *   `/aiserver.v1.ServerConfigService/*`, allowlisted read-only `/aiserver.v1.DashboardService/*` RPCs, and
 *   `/aiserver.v1.AnalyticsService/*` with `Authorization: Bearer <exchangedJwt>`.
 * - Token exchange (`POST /auth/exchange_user_api_key`):
 *   Client-side exchange is served by the gateway itself (`routes.ts`, `"grokbuild-exchange"`) returning the client's
 *   own gateway token, so no real Cursor API key or exchanged JWT ever reaches the client.
 *   Upstream exchange runs inside `CredentialCache` (single-flight + 401 refresh via `refreshAfter401`).
 * - Header preservation: `x-request-id` correlates HTTP/1.1 `RunSSE` and `BidiAppend` in `@cursor/sdk`, so `grokbuild`
 *   preserves the client's `x-request-id` while stripping gateway auth and proxy metadata headers.
 */
export const GROKBUILD_BACKEND_BASE = "https://api2.cursor.sh";
export const GROKBUILD_CATALOG_BASE = "https://api.cursor.com";
export const GROKBUILD_USAGE_STYLE = "cursor" as const;

/** Token-routed mount prefix for T3 pods that set one process-wide `CURSOR_BACKEND_URL` across multiple cursor instances. */
export const GROKBUILD_SHARED_PREFIX = "_grokbuild";

function isCatalogTarget(targetUrl: string | undefined): boolean {
  return targetUrl !== undefined && (targetUrl === GROKBUILD_CATALOG_BASE || targetUrl.startsWith(`${GROKBUILD_CATALOG_BASE}/`));
}

export const grokbuildAdapter: ProviderAdapter = {
  provider: "grokbuild",
  upstreamBase: (style) => {
    if (style === "cursor") return GROKBUILD_BACKEND_BASE;
    throw unsupportedStyle("grokbuild", style);
  },
  authHeaders: (cred: ProviderCredential, incoming: Headers, targetUrl?: string) => {
    const token = isCatalogTarget(targetUrl) ? (cred.apiKey ?? cred.accessToken) : cred.accessToken;
    const reqId = incoming.get("x-request-id")?.trim();
    return {
      authorization: bearer(token),
      ...(reqId ? { "x-request-id": reqId } : {}),
    };
  },
  stripRequestHeaders: BASE_STRIP_HEADERS,
  refreshable: true,
  usageStyle: () => GROKBUILD_USAGE_STYLE,
  modelFromBody: extractGrokbuildRequestModel,
};
