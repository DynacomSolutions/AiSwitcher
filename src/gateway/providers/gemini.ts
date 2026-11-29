import {
  GEMINI_DAILY_BASE,
  GEMINI_PROD_BASE,
  GEMINI_LIST_METHOD,
  MAX_JSON_ANSWER_BYTES,
  MAX_UPSTREAM_ERROR_BYTES,
  MAX_SSE_EVENT_BYTES,
  googleError,
  availableModelsRequest,
  geminiModelFromPath,
  mapAvailableModels,
  mapGeminiError,
  parseGeminiPath,
  unwrapJsonText,
  unwrapSseStream,
  upstreamQuery,
  wrapCountTokens,
  wrapGenerate,
} from "../gemini-wire.ts";
import { geminiCreditTypes } from "../gemini-settings.ts";
import { bearer, BASE_STRIP_HEADERS, unsupportedStyle, type ProviderAdapter } from "./shared.ts";

/**
 * The Google One AI Ultra subscription through the Antigravity route. It is the owner's choice and it is against Google's terms.
 *
 * Sources (third-party open-source Antigravity clients, not Google; ROUTE notes of 29 Nov 2026):
 * - hosts: `daily-cloudcode-pa.googleapis.com` first, then `cloudcode-pa.googleapis.com`; paths `/v1internal:<method>`.
 * - the request envelope, the `{ response }` answer envelope and the `User-Agent` form: gemini-wire.ts.
 * - the credential is the member's OAuth access token (`Authorization: Bearer`) and its Cloud Code project, read from the grant the console
 *   sign-in stores (`src/identities/gemini-grant.ts`).
 * - the access token lives about an hour. `refreshable` is true: the gateway's credential cache refreshes through `ensureFreshGeminiGrant`
 *   (the one refresh path, under its lock) before a send when the token is near expiry, and once after a 401.
 */
const USER_AGENT_DEFAULT = "antigravity/cli/1.5.8 (aidev_client; os_type=linux; arch=amd64; cl=1020628950; auth_method=consumer)";

/** The `User-Agent` of an Antigravity client. AIS_GATEWAY_GEMINI_USER_AGENT replaces it when the real client's version moves on. */
export const geminiUserAgent = (env: Record<string, string | undefined> = process.env): string => env.AIS_GATEWAY_GEMINI_USER_AGENT?.trim() || USER_AGENT_DEFAULT;

const SSE_TYPE = /text\/event-stream/i;

/** Reads a whole body with a byte cap, also when no content-length is declared. `big`: over the cap. `failed`: the read broke. */
async function readCapped(res: Response, cap: number): Promise<{ kind: "ok"; bytes: Uint8Array } | { kind: "big" | "failed" }> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel().catch(() => undefined);
    return { kind: "big" };
  }
  if (!res.body) return { kind: "ok", bytes: new Uint8Array(0) };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      size += r.value.length;
      if (size > cap) {
        await reader.cancel().catch(() => undefined);
        return { kind: "big" };
      }
      chunks.push(r.value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return { kind: "failed" };
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return { kind: "ok", bytes };
}

/** The honest 502 for an upstream answer that was too large or broke while it was read. Never a 500. */
function upstreamFailure(kind: "big" | "failed"): Response {
  const message = kind === "big" ? "AIS gateway: upstream answer too large" : "AIS gateway: the Gemini upstream answer broke while it was read";
  return new Response(JSON.stringify(googleError(502, message)), { status: 502, headers: { "content-type": "application/json" } });
}

export const geminiAdapter: ProviderAdapter = {
  provider: "gemini",
  upstreamBase: (style) => {
    if (style !== "gemini") throw unsupportedStyle("gemini", style);
    return GEMINI_DAILY_BASE;
  },
  // An allowlist: the call carries exactly these headers and `accept-encoding: identity` (set by `upstreamHeaders`). Nothing of the
  // client's request is forwarded (no x-goog-fieldmask, origin, x-stainless-*, anthropic-*, cookie or any other header).
  ownHeadersOnly: true,
  authHeaders: (cred) => ({ authorization: bearer(cred.accessToken), "content-type": "application/json", "user-agent": geminiUserAgent() }),
  stripRequestHeaders: [...BASE_STRIP_HEADERS],
  refreshable: true,
  usageStyle: () => "gemini",
  modelFromPath: geminiModelFromPath,
  prepare: ({ cred, method, rest, search, body }) => {
    const parsed = parseGeminiPath(rest);
    if (!parsed || method.toUpperCase() !== "POST") return undefined;
    if (!cred.projectId) return { refuse: { status: 502, message: "this Gemini login has no Cloud Code project; log in again", slug: "no_project" } };
    if (!body || body.length === 0) return { refuse: { status: 400, message: "the request body is empty", slug: "body_empty" } };
    const wrapped = parsed.method === "countTokens" ? wrapCountTokens(parsed.model, body) : wrapGenerate(parsed.model, cred.projectId, body, undefined, geminiCreditTypes());
    if (!wrapped) return { refuse: { status: 400, message: "the request body is not a Gemini request", slug: "body_invalid" } };
    const query = upstreamQuery(search, parsed.method);
    // Without alt=sse the public API answers a JSON array stream, a shape the unwrap does not rewrite: refused, never forced.
    if (parsed.method === "streamGenerateContent" && query === "") return { refuse: { status: 400, message: "streamGenerateContent needs ?alt=sse; this route streams server-sent events only", slug: "stream_needs_sse" } };
    const path = `/v1internal:${parsed.method}${query}`;
    return { url: `${GEMINI_DAILY_BASE}${path}`, fallbackUrl: `${GEMINI_PROD_BASE}${path}`, body: wrapped };
  },
  transformResponse: async (res, ctx) => {
    if (res.status >= 400) {
      const read = await readCapped(res, MAX_UPSTREAM_ERROR_BYTES);
      if (read.kind !== "ok") return upstreamFailure(read.kind);
      const mapped = mapGeminiError(res.status, read.bytes);
      const headers = new Headers(res.headers);
      headers.set("content-type", "application/json");
      headers.delete("content-length");
      headers.delete("content-encoding");
      if (mapped.suspended) headers.set("x-ais-gateway-error", "upstream_suspended");
      return new Response(mapped.body, { status: res.status, statusText: res.statusText, headers });
    }
    if (!res.body) return res;
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    if (SSE_TYPE.test(res.headers.get("content-type") ?? "")) {
      const onTooLarge = (): void => ctx?.log(JSON.stringify({ event: "gemini_stream_event_too_large", message: "event too large", provider: "gemini", limit: MAX_SSE_EVENT_BYTES }));
      return new Response(unwrapSseStream(res.body, { onTooLarge, ...(ctx?.onCredits ? { onCredits: ctx.onCredits } : {}) }), { status: res.status, statusText: res.statusText, headers });
    }
    const read = await readCapped(res, MAX_JSON_ANSWER_BYTES);
    if (read.kind !== "ok") return upstreamFailure(read.kind);
    return new Response(unwrapJsonText(new TextDecoder().decode(read.bytes), ctx?.onCredits), { status: res.status, statusText: res.statusText, headers });
  },
  listRequest: (cred, url) => {
    if (!url.includes(`:${GEMINI_LIST_METHOD}`) || !cred.projectId) return undefined;
    // Built here, never from the caller's URL: a client query string (a key, a page size) cannot reach the upstream.
    return { url: `${GEMINI_DAILY_BASE}/v1internal:${GEMINI_LIST_METHOD}`, init: { method: "POST", body: availableModelsRequest(cred.projectId).body } };
  },
  mapList: (body) => mapAvailableModels(body),
};
