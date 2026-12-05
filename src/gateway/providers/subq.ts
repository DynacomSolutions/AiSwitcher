import { bearer, BASE_STRIP_HEADERS, type ProviderAdapter } from "./shared.ts";

/**
 * Sources (SubQ API docs, 3 Dec 2026):
 * - base https://api.subq.ai/v1, OpenAI-compatible: `POST /v1/chat/completions`, `POST /v1/responses`, `GET /v1/models` and
 *   `POST /v1/systemone` (SubQ Snap decisions). The gateway can request usage on Chat Completions streams.
 * - Authorization: `Bearer <API key>`. A static key, so there is nothing to refresh.
 * - SubQ Savant takes `temperature` omitted or 1: the body passes unchanged, the gateway never adds a temperature.
 * - credential: `<member store>/subq/<identity>/api-key.json` (src/identities/subq-key.ts).
 * SubQ speaks one style (openai). The usage block has the Responses shape on `/responses` and the Chat Completions shape on every
 * other path (`/chat/completions`, `/systemone`), so `usageStyle` reads the request path.
 */
export const SUBQ_BASE = "https://api.subq.ai/v1";

export const subqAdapter: ProviderAdapter = {
  provider: "subq",
  upstreamBase: () => SUBQ_BASE,
  authHeaders: (cred) => ({ authorization: bearer(cred.accessToken) }),
  stripRequestHeaders: BASE_STRIP_HEADERS,
  refreshable: false,
  usageStyle: (_style, rest) => (rest !== undefined && /\/responses(\/|$)/.test(rest) ? "openai-responses" : "openai-chat"),
};
