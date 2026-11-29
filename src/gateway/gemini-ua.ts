import { ANTIGRAVITY_CLIENT_USER_AGENT, ANTIGRAVITY_USER_AGENT } from "../identities/gemini-oauth.ts";

/**
 * The User-Agent of the gateway's OWN Antigravity reads (30 Nov 2026). Client calls are a pass-through: the Antigravity CLI sends its
 * own `User-Agent` and the gateway forwards it unchanged, so there is no generation string here.
 *
 * - `list` (`fetchAvailableModels`): the Antigravity CLI 1.5.20 string. Google gates the model catalogue by client version, so only this
 *   string gives the full catalogue (with `antigravity/1.0` the list shrank from 41 to 18 models).
 * - `summary` (`retrieveUserQuotaSummary`): `antigravity/1.0`. With the CLI string Google answered 403 VALIDATION_REQUIRED for the
 *   same account that answered 200 with the 5-hour and weekly buckets and reset times for `antigravity/1.0`.
 *
 * `AIS_GATEWAY_GEMINI_USER_AGENT` wins for both kinds and switches the summary retry off.
 */
export type GeminiCallKind = "list" | "summary";

/** The User-Agent for a call of this kind: the env override, else the string of the kind. */
export function geminiUserAgent(kind: GeminiCallKind, env: Record<string, string | undefined> = process.env): string {
  const override = env.AIS_GATEWAY_GEMINI_USER_AGENT?.trim();
  if (override) return override;
  return kind === "list" ? ANTIGRAVITY_CLIENT_USER_AGENT : ANTIGRAVITY_USER_AGENT;
}

/** The kind of a client `User-Agent` for the request log: `client-1.5.20`, `antigravity-1.0` or `other`. Never the string itself. */
export function geminiUaKind(ua: string | null | undefined): "client-1.5.20" | "antigravity-1.0" | "other" | undefined {
  if (!ua) return undefined;
  return ua === ANTIGRAVITY_CLIENT_USER_AGENT ? "client-1.5.20" : ua === ANTIGRAVITY_USER_AGENT ? "antigravity-1.0" : "other";
}
