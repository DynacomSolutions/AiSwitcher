import { bearer, BASE_STRIP_HEADERS, type ProviderAdapter } from "./shared.ts";

/**
 * Sources:
 * - credential: <configDir>/auth.json tokens.access_token (codex-auth.ts);
 *   the account id comes from codexAccountOf (tokens.account_id or the JWT
 *   claim).
 * - `chatgpt-account-id` header: docs/agents/claude-swap-pools.md ("the
 *   `chatgpt-account-id` header comes from memory", Codex 0.145.0 source).
 * - base https://chatgpt.com/backend-api/codex: string table of the installed
 *   codex-cli native binary (@openai/codex linux-x64 vendor bin), found with
 *   `strings`; the same table has the `ChatGPT-Account-ID` header name. Not yet
 *   proven live (Task 9).
 */
export const CODEX_UPSTREAM_BASE = "https://chatgpt.com/backend-api/codex";

/**
 * Default `client_version` sent on upstream Codex model-list requests (`GET /backend-api/codex/models`),
 * for both proxied client calls and internal reads (`models-check` and `listAppModels`).
 * OpenAI rejects requests without `client_version` (HTTP 400) and hides newer models for older CLI versions.
 * Sending `99.0.0` returns the full unfiltered list and lets all Codex clients share one cache entry.
 */
export const CODEX_LIST_CLIENT_VERSION = "99.0.0";

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/**
 * The `client_version` parameter for upstream Codex model-list requests:
 * `AIS_GATEWAY_CODEX_LIST_CLIENT_VERSION` if valid semver, else `CODEX_LIST_CLIENT_VERSION` (`"99.0.0"`).
 */
export function codexListClientVersion(env: Record<string, string | undefined> = process.env): string {
  const configured = env.AIS_GATEWAY_CODEX_LIST_CLIENT_VERSION?.trim();
  return configured && SEMVER.test(configured) ? configured : CODEX_LIST_CLIENT_VERSION;
}

export const codexAdapter: ProviderAdapter = {
  provider: "codex",
  upstreamBase: () => CODEX_UPSTREAM_BASE,
  authHeaders: (cred) => ({
    authorization: bearer(cred.accessToken),
    ...(cred.accountId ? { "chatgpt-account-id": cred.accountId } : {}),
  }),
  stripRequestHeaders: [...BASE_STRIP_HEADERS, "chatgpt-account-id"],
  refreshable: true,
  usageStyle: () => "openai-responses",
};
