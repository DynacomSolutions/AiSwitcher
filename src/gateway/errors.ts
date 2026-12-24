import type { ApiStyle } from "./types.ts";

function typeFor(style: ApiStyle, status: number): string {
  if (style === "anthropic") {
    if (status === 401) return "authentication_error";
    if (status === 403) return "permission_error";
    if (status === 404) return "not_found_error";
    if (status === 413) return "request_too_large";
    if (status === 429) return "rate_limit_error";
    if (status >= 500) return "api_error";
    return "invalid_request_error";
  }
  if (status === 401) return "invalid_request_error";
  if (status === 403) return "permission_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return "server_error";
  return "invalid_request_error";
}

/** Set on every error answer the gateway itself builds: a short slug for why. Upstream answers never carry it. */
export const GATEWAY_ERROR_HEADER = "x-ais-gateway-error";
/** Set on every answer that came from a provider and passes through: the provider's name. */
export const GATEWAY_UPSTREAM_HEADER = "x-ais-gateway-upstream";
/** Every message the gateway writes starts with this, so a client can tell it from a provider's own error. */
export const GATEWAY_MESSAGE_PREFIX = "AIS gateway: ";

/** Marks an answer the gateway built itself (a limit answer in a provider's native shape) with the reason slug. The body stays as it is. */
export function markGatewayError(res: Response, reason: string): Response {
  res.headers.set(GATEWAY_ERROR_HEADER, reason);
  return res;
}

/** Google's own status names (`google.rpc.Code`) for the codes the gateway answers with. */
function googleStatus(status: number): string {
  const names: Record<number, string> = { 400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 404: "NOT_FOUND", 413: "INVALID_ARGUMENT", 429: "RESOURCE_EXHAUSTED", 502: "UNAVAILABLE", 503: "UNAVAILABLE", 504: "DEADLINE_EXCEEDED" };
  return names[status] ?? (status >= 500 ? "INTERNAL" : "INVALID_ARGUMENT");
}

/** Cursor / ConnectRPC status codes (`@connectrpc/connect` and `CursorSdkCatalog`) for gateway-built refusals. */
function cursorCode(status: number): string {
  const names: Record<number, string> = { 400: "invalid_argument", 401: "unauthenticated", 403: "permission_denied", 404: "not_found", 413: "invalid_argument", 429: "resource_exhausted", 502: "unavailable", 503: "unavailable", 504: "deadline_exceeded" };
  return names[status] ?? (status >= 500 ? "internal" : "invalid_argument");
}

function build(style: ApiStyle, status: number, text: string, reason: string): Response {
  const type = typeFor(style, status);
  const body =
    style === "anthropic"
      ? { type: "error", error: { type, message: text, ...(reason === "official_cli_required" ? { code: reason } : {}) } }
      : style === "gemini"
        ? { error: { code: status, message: text, status: googleStatus(status), ...(reason === "official_cli_required" ? { reason } : {}) } }
        : style === "cursor"
          ? { code: cursorCode(status), message: text }
          : { error: { message: text, type, param: null, code: status === 401 ? "invalid_api_key" : reason === "official_cli_required" ? reason : null } };
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", [GATEWAY_ERROR_HEADER]: reason } });
}

/**
 * A gateway-originated error in the shape the provider's own SDK expects. The message starts with "AIS gateway: " and the
 * header `x-ais-gateway-error` names the reason, so no client takes it for a provider answer. Never use status 529 here:
 * that is the provider's own overload code.
 */
export function providerError(style: ApiStyle, status: number, message: string, reason: string): Response {
  return build(style, status, message.startsWith(GATEWAY_MESSAGE_PREFIX) ? message : `${GATEWAY_MESSAGE_PREFIX}${message}`, reason);
}

const RETRY_INFO_TYPE = "type.googleapis.com/google.rpc.RetryInfo";
const ERROR_INFO_TYPE = "type.googleapis.com/google.rpc.ErrorInfo";
/** The ErrorInfo of Google's own quota 429. agy stops at once on it and reports a quota error. Without it agy retries a bare 429 for minutes. */
const QUOTA_ERROR_INFO = { "@type": ERROR_INFO_TYPE, reason: "QUOTA_EXHAUSTED", domain: "cloudcode-pa.googleapis.com", metadata: {} };

/**
 * The Gemini-shaped 429 the gateway built itself, with the `retry-after` delay also as a `google.rpc.RetryInfo` entry in
 * `error.details` (Google SDKs read the delay there, not from the header). A limit answer with no known delay (the reset time
 * is unknown) gets a `google.rpc.ErrorInfo` entry with reason `QUOTA_EXHAUSTED`, so that the client treats it as a quota limit
 * and not as a transient overload. Any other answer, an upstream answer included, is returned as it is. Never throws: when
 * the body cannot be read as the gateway's own Gemini shape the answer stays unchanged.
 */
export async function withRetryInfo(res: Response): Promise<Response> {
  if (res.status !== 429 || !res.headers.has(GATEWAY_ERROR_HEADER)) return res;
  const secs = Number(res.headers.get("retry-after"));
  const delayKnown = Number.isFinite(secs) && secs > 0;
  if (!delayKnown && res.headers.get(GATEWAY_ERROR_HEADER) !== "provider_limit") return res;
  try {
    const text = await res.clone().text();
    const parsed = JSON.parse(text) as { error?: { code?: unknown; status?: unknown; type?: unknown; details?: unknown } };
    const err = parsed.error;
    if (!err || typeof err !== "object" || err.status !== "RESOURCE_EXHAUSTED" || err.type !== undefined) return res;
    const details = Array.isArray(err.details) ? err.details : [];
    const typed = (type: string) => details.some((d) => (d as { "@type"?: unknown } | null)?.["@type"] === type);
    if (delayKnown ? typed(RETRY_INFO_TYPE) : typed(ERROR_INFO_TYPE)) return res;
    err.details = [...details, delayKnown ? { "@type": RETRY_INFO_TYPE, retryDelay: `${Math.ceil(secs)}s` } : QUOTA_ERROR_INFO];
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify(parsed), { status: res.status, statusText: res.statusText, headers });
  } catch {
    return res;
  }
}

/**
 * A limit answer (429) in the provider's error shape. Its message keeps the form `You've hit your <kind> limit (...)`
 * that clients read to wait for the reset (see `limitMessage`), so it carries no prefix. It still names the gateway in
 * its header and in its reason text.
 */
export function limitError(style: ApiStyle, message: string, reason: string): Response {
  return build(style, 429, message, reason);
}
