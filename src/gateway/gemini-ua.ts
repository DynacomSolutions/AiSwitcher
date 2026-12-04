import { ANTIGRAVITY_CLIENT_USER_AGENT, ANTIGRAVITY_USER_AGENT } from "../identities/gemini-oauth.ts";

/**
 * The gateway uses the Antigravity CLI User-Agent for its model list and quota summary reads.
 * `AIS_GATEWAY_GEMINI_USER_AGENT` sets the User-Agent for both reads when configured.
 * The gateway forwards each client call once with the client's User-Agent.
 */
export type GeminiCallKind = "list" | "summary" | "generation";

/** The User-Agent for a call of this kind: the env override, else the string of the kind. */
export function geminiUserAgent(_kind: GeminiCallKind, env: Record<string, string | undefined> = process.env): string {
  const override = env.AIS_GATEWAY_GEMINI_USER_AGENT?.trim();
  if (override) return override;
  return ANTIGRAVITY_CLIENT_USER_AGENT;
}

/** Logs a startup warning when `AIS_GATEWAY_GEMINI_USER_AGENT` overrides the default Antigravity User-Agent. */
export function warnGeminiUserAgentOverride(log: (line: string) => void = (line) => console.warn(line), env: Record<string, string | undefined> = process.env): boolean {
  if (!env.AIS_GATEWAY_GEMINI_USER_AGENT?.trim()) return false;
  log("gateway: AIS_GATEWAY_GEMINI_USER_AGENT is set; overriding the default Antigravity User-Agent for Gemini list and quota reads");
  return true;
}

/** The kind of a client `User-Agent` for the request log: `client-1.5.20`, `antigravity-1.0` or `other`. Never the string itself. */
export function geminiUaKind(ua: string | null | undefined): "client-1.5.20" | "antigravity-1.0" | "other" | undefined {
  if (!ua) return undefined;
  return ua === ANTIGRAVITY_CLIENT_USER_AGENT ? "client-1.5.20" : ua === ANTIGRAVITY_USER_AGENT ? "antigravity-1.0" : "other";
}
