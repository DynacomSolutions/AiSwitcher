import { KIMI_CLIENT_ID, KIMI_FETCH_TIMEOUT_MS, KIMI_TOKEN_URL } from "../cli/limits/kimi-limits.ts";

/** Kimi Code device authorisation. Only the user code and the verification URL may reach the browser. */
export async function kimiDeviceRequest(fetcher: typeof fetch, signal: AbortSignal, deviceCode?: string) {
  const body = new URLSearchParams({ client_id: KIMI_CLIENT_ID });
  if (deviceCode) {
    body.set("grant_type", "urn:ietf:params:oauth:grant-type:device_code");
    body.set("device_code", deviceCode);
  }
  const url = deviceCode ? KIMI_TOKEN_URL : new URL("device_authorization", KIMI_TOKEN_URL).href;
  const response = await fetcher(url, {
    method: "POST", redirect: "error", body,
    signal: AbortSignal.any([signal, AbortSignal.timeout(KIMI_FETCH_TIMEOUT_MS)]),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
  });
  const raw: unknown = await response.json();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid Kimi response");
  return { status: response.status, data: raw as Record<string, unknown> };
}

export function kimiVerificationUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
  return url.hostname === "kimi.com" || url.hostname.endsWith(".kimi.com") ? url.href : undefined;
}

/** Same wire format and Unix seconds as the Kimi CLI. Ignore any extra provider response fields. */
export function kimiLoginContent(data: Record<string, unknown>, now: number): string | undefined {
  const { access_token, refresh_token, expires_in, scope, token_type } = data;
  const ttl = typeof expires_in === "string" ? Number(expires_in) : expires_in;
  if (typeof access_token !== "string" || !access_token.trim() || typeof refresh_token !== "string" || !refresh_token.trim()
    || typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0) return undefined;
  return JSON.stringify({
    access_token, refresh_token, expires_in: ttl, expires_at: Math.floor(now / 1000) + ttl,
    scope: typeof scope === "string" ? scope : "", token_type: typeof token_type === "string" ? token_type : "Bearer",
  });
}
