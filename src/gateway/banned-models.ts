/**
 * Gateway-wide banned model policy.
 *
 * Banned models are blocked at the gateway boundary before any upstream request
 * is issued and filtered out of `GET /models` responses.
 */

export const BANNED_GATEWAY_MODELS = ["gemini-4-hydrogen", "gemini-flash-worker-agy"] as const;
export type BannedGatewayModel = (typeof BANNED_GATEWAY_MODELS)[number];

const BANNED_MODEL_SET: ReadonlySet<string> = new Set(BANNED_GATEWAY_MODELS);

/**
 * Strips repeated trailing Gemini thought-level and variant suffixes
 * (e.g. `-low`, `-medium`, `-high`, `-xhigh`, `-max`, `-minimal`, `-tiered-high`, `-sonar-low`).
 */
const BANNED_SUFFIX_RE = /(?:-(?:minimal|low|medium|high|xhigh|max|thinking|tiered|control|sonar))+$/;

/**
 * Returns the canonical banned model id when `raw` resolves to a banned gateway model
 * (after trimming, stripping any leading `models/` prefix, lowercasing, and stripping
 * thought-level/variant suffixes), or `undefined` when allowed.
 */
export function bannedGatewayModel(raw: string | undefined): BannedGatewayModel | undefined {
  if (!raw) return undefined;
  const normalized = raw
    .trim()
    .replace(/^models\//i, "")
    .toLowerCase()
    .replace(BANNED_SUFFIX_RE, "");
  if (BANNED_MODEL_SET.has(normalized)) return normalized as BannedGatewayModel;
  return undefined;
}
