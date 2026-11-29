import { ANTIGRAVITY_CLIENT_USER_AGENT, ANTIGRAVITY_USER_AGENT } from "../identities/gemini-oauth.ts";

/**
 * The User-Agent of an Antigravity call of this gateway process, chosen for each KIND of call (30 Nov 2026, live):
 *
 * - `list` (`fetchAvailableModels`): the Antigravity CLI 1.5.20 string. Google gates the model catalogue by client version, so only this
 *   string gives the full catalogue (with `antigravity/1.0` the list shrank from 41 to 18 models).
 * - `summary` (`retrieveUserQuotaSummary`): `antigravity/1.0`. With the CLI string Google answered 403 VALIDATION_REQUIRED for the
 *   same account that answered 200 with the 5-hour and weekly buckets and reset times for `antigravity/1.0`.
 * - `generation`: the string that last succeeded. It starts as `antigravity/1.0`. A generation retry (`send()` in `app.ts`) pins the
 *   string that Google accepted after it refused the other one.
 *
 * `AIS_GATEWAY_GEMINI_USER_AGENT` wins for every kind and switches the retries off. The state is per process.
 */
export type GeminiCallKind = "list" | "summary" | "generation";

let pinned: string | undefined;

/** The User-Agent for a call of this kind: the env override, else the string of the kind. */
export function geminiUserAgent(kind: GeminiCallKind, env: Record<string, string | undefined> = process.env): string {
  const override = env.AIS_GATEWAY_GEMINI_USER_AGENT?.trim();
  if (override) return override;
  if (kind === "list") return ANTIGRAVITY_CLIENT_USER_AGENT;
  if (kind === "summary") return ANTIGRAVITY_USER_AGENT;
  return pinned ?? ANTIGRAVITY_USER_AGENT;
}

/** Pins the generation string for the rest of this process, after Google accepted it where it refused the other one. */
export function pinGeminiUserAgent(ua: string): void {
  pinned = ua;
}

/** Tests only: forget the pinned generation string. */
export function resetGeminiUserAgentPin(): void {
  pinned = undefined;
}

/** The kind of a User-Agent string for the request log: `client-1.5.20`, `antigravity-1.0` or `override` (any other string). Never the string itself. */
export function geminiUaKind(ua: string | null | undefined): "client-1.5.20" | "antigravity-1.0" | "override" | undefined {
  if (!ua) return undefined;
  if (process.env.AIS_GATEWAY_GEMINI_USER_AGENT?.trim()) return "override";
  return ua === ANTIGRAVITY_CLIENT_USER_AGENT ? "client-1.5.20" : ua === ANTIGRAVITY_USER_AGENT ? "antigravity-1.0" : "override";
}
