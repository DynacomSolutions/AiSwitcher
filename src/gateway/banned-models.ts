/**
 * Gateway-wide banned model policy.
 *
 * Banned models are blocked at the gateway boundary before any upstream request
 * is issued and filtered out of `GET /models` responses.
 */

export const BANNED_GATEWAY_MODELS = ["gemini-4-hydrogen", "gemini-flash-worker-agy"] as const;
export type BannedGatewayModel = (typeof BANNED_GATEWAY_MODELS)[number];

/**
 * Leading resource/provider prefixes that callers or upstreams may attach to a model id
 * (e.g. `models/`, `google/`, `publishers/google/models/`).
 */
const LEADING_PREFIX_RE = /^(?:(?:publishers\/google\/)?models\/|google\/)+/i;

/**
 * Returns the canonical banned model id when `raw` resolves to a banned gateway model
 * (after trimming, lowercasing, stripping leading `models/` / `google/` / `publishers/google/models/`
 * prefixes, and matching the banned id at a delimiter `-`, `:`, `/`, `@`, or end-of-string),
 * or `undefined` when allowed.
 */
export function bannedGatewayModel(raw: string | undefined): BannedGatewayModel | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().replace(LEADING_PREFIX_RE, "").toLowerCase();
  for (const banned of BANNED_GATEWAY_MODELS) {
    if (normalized === banned) return banned;
    if (normalized.startsWith(banned)) {
      const next = normalized[banned.length];
      if (next === "-" || next === ":" || next === "/" || next === "@") return banned;
    }
  }
  return undefined;
}
