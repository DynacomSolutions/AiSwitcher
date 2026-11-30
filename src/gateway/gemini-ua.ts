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

/**
 * The Code Assist methods of a client call that may be sent once more with `antigravity/1.0` after a 403 VALIDATION_REQUIRED, and may
 * be pinned to it. Read methods only: `retrieveUserQuotaSummary` today.
 *
 * `antigravity/1.0` is a lesser client identity. Its model catalogue holds 18 ids; the CLI string gets 41. Every agent model is missing
 * from the 18 (`gemini-4-neon*`, `gemini-4-carbon*`, `gemini-4-argon*`, `gemini-4-hydrogen*` except `-sonar`, `gemini-3.8-flash*` except
 * `-tiered`, `gemini-pro-orchestrator*`). A generation call with `antigravity/1.0` answered 404 NOT_FOUND for `gemini-4-neon-high`,
 * `gemini-4-neon` and `gemini-3.8-flash` (proved 30 Nov 2026), and 200 only for `gemini-3.5-flash-lite`, an id of the 18. With the CLI
 * string the same calls answered 403 VALIDATION_REQUIRED: that is Google's check on the ACCOUNT, and the owner can clear it. A
 * generation refusal must reach the client as the real 403, not as a 404 made by a retry. Add a method here only after proof that
 * `antigravity/1.0` serves it for every model the method can name.
 */
const GEMINI_UA_RETRY_METHODS: ReadonlySet<string> = new Set(["retrieveUserQuotaSummary"]);

/** True when a client call of this Code Assist method may be retried with `antigravity/1.0` and pinned to it (see the list above). */
export function geminiUaRetryAllowed(method: string): boolean {
  return GEMINI_UA_RETRY_METHODS.has(method);
}

/** The kind of a client `User-Agent` for the request log: `client-1.5.20`, `antigravity-1.0` or `other`. Never the string itself. */
export function geminiUaKind(ua: string | null | undefined): "client-1.5.20" | "antigravity-1.0" | "other" | undefined {
  if (!ua) return undefined;
  return ua === ANTIGRAVITY_CLIENT_USER_AGENT ? "client-1.5.20" : ua === ANTIGRAVITY_USER_AGENT ? "antigravity-1.0" : "other";
}
