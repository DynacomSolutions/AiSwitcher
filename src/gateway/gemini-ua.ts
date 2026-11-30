import { ANTIGRAVITY_CLIENT_USER_AGENT, ANTIGRAVITY_USER_AGENT } from "../identities/gemini-oauth.ts";

/**
 * The User-Agent of the gateway's OWN Antigravity reads (30 Nov 2026). Client calls are a pass-through: the Antigravity CLI sends its
 * own `User-Agent` and the gateway forwards it unchanged and once, so there is no generation string here and no retry.
 *
 * - `list` (`fetchAvailableModels`) and `summary` (`retrieveUserQuotaSummary`): the Antigravity CLI 1.5.20 string. `antigravity/1.0` is a
 *   lesser client identity. For the list, Google gates the catalogue by client version: 41 models with the CLI string, 18 with
 *   `antigravity/1.0`. For the summary, with the same token in the same second, the CLI string gave 200 with two groups (Gemini and
 *   Claude and GPT models) and `antigravity/1.0` gave 200 with the third-party group only (no Gemini limits).
 * - A 403 VALIDATION_REQUIRED for the CLI string is Google's check on the ACCOUNT, which the owner clears. The summary read then falls
 *   back once to `antigravity/1.0` and the reading says so (`gemini-quota.ts` `postJson`).
 *
 * `AIS_GATEWAY_GEMINI_USER_AGENT` wins for both kinds and switches the fallback off.
 */
export type GeminiCallKind = "list" | "summary";

/** The User-Agent for a call of this kind: the env override, else the string of the kind. */
export function geminiUserAgent(_kind: GeminiCallKind, env: Record<string, string | undefined> = process.env): string {
  const override = env.AIS_GATEWAY_GEMINI_USER_AGENT?.trim();
  if (override) return override;
  return ANTIGRAVITY_CLIENT_USER_AGENT;
}

/** The kind of a client `User-Agent` for the request log: `client-1.5.20`, `antigravity-1.0` or `other`. Never the string itself. */
export function geminiUaKind(ua: string | null | undefined): "client-1.5.20" | "antigravity-1.0" | "other" | undefined {
  if (!ua) return undefined;
  return ua === ANTIGRAVITY_CLIENT_USER_AGENT ? "client-1.5.20" : ua === ANTIGRAVITY_USER_AGENT ? "antigravity-1.0" : "other";
}
