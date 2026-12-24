import { bearer, BASE_STRIP_HEADERS, type ProviderAdapter } from "./shared.ts";

/**
 * Sources:
 * - credential: <configDir>/auth.json, one entry per account with `key` (the
 *   access token), refresh_token and oidc_issuer (oauth-reconcile.ts
 *   readNativeGrok). Refresh is OIDC discovery (oauth-refresh.ts).
 * - upstream hosts: a capture of grok 1.0.79 in API-key mode (30 Nov 2026,
 *   docs/agents/tools-grok-kimi.md, "grok 1.0.79 upstream capture"). Grok keeps
 *   each base URL as it is and appends one path segment. It never adds `/v1`.
 *   The chat proxy serves `POST /responses` (the session title, and the whole
 *   chat turn when the model list fails). The xAI API serves `GET /models`,
 *   `GET /api-key`, `POST /tokenize-text` and `POST /chat/completions` (the
 *   chat turn). Both hosts get `Authorization: Bearer <key>`.
 * - GROK_CHAT_PROXY_BASE is also the base of a bare app URL: an instance whose
 *   two variables are the app URL itself sends every path to the chat proxy, as
 *   before. An app path under `/xai/` selects GROK_XAI_BASE (routes.ts).
 * - style: the grok docs bundled in the binary state `api_backend` defaults to
 *   "chat_completions" (/v1/chat/completions).
 * - Not proved: sign-in (OAuth) mode. Its token and userinfo paths were not
 *   captured, and the pods do not use that mode.
 */
export const GROK_CHAT_PROXY_BASE = "https://cli-chat-proxy.grok.com/v1";
export const GROK_XAI_BASE = "https://api.x.ai/v1";
export const GROK_USAGE_STYLE = "openai-chat" as const;

export const grokAdapter: ProviderAdapter = {
  provider: "grok",
  upstreamBase: () => GROK_CHAT_PROXY_BASE,
  authHeaders: (cred) => ({ authorization: bearer(cred.accessToken) }),
  stripRequestHeaders: BASE_STRIP_HEADERS,
  refreshable: true,
  usageStyle: (_style, rest) => (rest && /\/responses(?:\/|$)/.test(rest) ? "openai-responses" : GROK_USAGE_STYLE),
};
