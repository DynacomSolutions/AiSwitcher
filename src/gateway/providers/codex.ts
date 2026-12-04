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
 * Fallback `client_version` for internal Codex model-list reads (`models-check` and `listAppModels`) when `CODEX_VERSION`
 * is unset. The ChatGPT backend rejects `/backend-api/codex/models` with HTTP 400 when `client_version` is absent.
 * Proxied client requests do not use this fallback. They forward only the query string the client sent.
 */
export const CODEX_LIST_CLIENT_VERSION = "0.167.2";

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/** The `client_version` parameter for internal Codex model-list reads: `CODEX_VERSION` if valid semver, else `CODEX_LIST_CLIENT_VERSION`. */
export function codexListClientVersion(env: Record<string, string | undefined> = process.env): string {
  const configured = env.CODEX_VERSION?.trim();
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
