import { bearer, BASE_STRIP_HEADERS, type ProviderAdapter } from "./shared.ts";

/**
 * Sources:
 * - openai base https://api.z.ai/api/coding/paas/v4: ZAI_BASE_URL in
 *   src/identities/zai-auth.ts (the base_url AIS writes into crush.json).
 * - anthropic base https://api.z.ai/api/anthropic: docs/agents/history.md
 *   (Z.ai's chelper tool sets ANTHROPIC_BASE_URL to it for Claude Code).
 * - Authorization Bearer: zai-limits.ts, and chelper's ANTHROPIC_AUTH_TOKEN
 *   for the anthropic style.
 * - credential: providers.zai.api_key in <configDir>/crush.json (readZaiApiKey).
 *   A static API key, so there is nothing to refresh.
 */
export const zaiAdapter: ProviderAdapter = {
  provider: "zai",
  upstreamBase: (style) => (style === "anthropic" ? "https://api.z.ai/api/anthropic" : "https://api.z.ai/api/coding/paas/v4"),
  authHeaders: (cred) => ({ authorization: bearer(cred.accessToken) }),
  stripRequestHeaders: BASE_STRIP_HEADERS,
  refreshable: false,
  usageStyle: (style) => (style === "anthropic" ? "anthropic" : "openai-chat"),
};

/** A Z.ai error envelope: the vendor answers some failures with HTTP 200 and `{"code":404,"msg":"Not found","success":false}`. */
export interface ZaiEnvelope {
  code: number;
  message: string;
}

/**
 * The envelope in `bytes`, or undefined. A chat completion or a Messages answer never has a top-level `success: false` with a
 * numeric `code`, so a real answer is never taken for an error. Only a whole, small JSON body is read by the caller.
 */
export function zaiErrorEnvelope(bytes: Uint8Array): ZaiEnvelope | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const o = parsed as Record<string, unknown>;
  if (o.success !== false || typeof o.code !== "number" || !Number.isInteger(o.code)) return undefined;
  const message = typeof o.msg === "string" ? o.msg : typeof o.message === "string" ? o.message : "";
  return { code: o.code, message };
}
