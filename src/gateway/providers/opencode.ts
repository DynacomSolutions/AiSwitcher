import { bearer, BASE_STRIP_HEADERS, unsupportedStyle, type ProviderAdapter } from "./shared.ts";
import { openCodeSessionIdFromHeaders } from "../session-key.ts";

/**
 * Sources:
 * - base https://opencode.ai/zen/go/v1: the parent of OPENCODE_GO_USAGE_URL
 *   (https://opencode.ai/zen/go/v1/usage) in src/cli/limits/opencode-limits.ts,
 *   called with `Authorization: Bearer <key>`. AIS knows no Anthropic-style
 *   Go upstream, so that style throws.
 * - credential: the `opencode-go` key. v2 opencode writes only
 *   <configDir>/data/opencode/opencode.db (credential table); auth.json can be
 *   stale (opencode-limits.ts header). The cache prefers the db, then the
 *   key the store import derived from the db (replicas have no db), then
 *   auth.json. The gateway never refreshes it: a Console login's OAuth access
 *   token is renewed by OpenCode on the host, and the import carries the new one.
 */
export const opencodeAdapter: ProviderAdapter = {
  provider: "opencode",
  upstreamBase: (style) => {
    if (style !== "openai") throw unsupportedStyle("opencode", style);
    return "https://opencode.ai/zen/go/v1";
  },
  authHeaders: (cred, incoming) => {
    const sessionId = incoming && openCodeSessionIdFromHeaders(incoming);
    return { authorization: bearer(cred.accessToken), ...(sessionId ? { "x-opencode-session": sessionId } : {}) };
  },
  stripRequestHeaders: BASE_STRIP_HEADERS,
  refreshable: false,
  usageStyle: (_style, rest) => (rest && /\/responses(?:\/|$)/.test(rest) ? "openai-responses" : "openai-chat"),
};
