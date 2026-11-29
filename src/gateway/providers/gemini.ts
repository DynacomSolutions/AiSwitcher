import {
  GEMINI_DAILY_BASE,
  GEMINI_PROD_BASE,
  GEMINI_LIST_METHOD,
  MAX_JSON_ANSWER_BYTES,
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
const USER_AGENT_DEFAULT = "antigravity/cli/1.0.0 (aidev_client; os_type=linux; arch=amd64; cl=0; auth_method=consumer)";

/** The `User-Agent` of an Antigravity client. AIS_GATEWAY_GEMINI_USER_AGENT replaces it when the real client's version moves on. */
export const geminiUserAgent = (env: Record<string, string | undefined> = process.env): string => env.AIS_GATEWAY_GEMINI_USER_AGENT?.trim() || USER_AGENT_DEFAULT;

const SSE_TYPE = /text\/event-stream/i;

export const geminiAdapter: ProviderAdapter = {
  provider: "gemini",
  upstreamBase: (style) => {
    if (style !== "gemini") throw unsupportedStyle("gemini", style);
    return GEMINI_DAILY_BASE;
  },
  authHeaders: (cred) => ({ authorization: bearer(cred.accessToken), "content-type": "application/json", "user-agent": geminiUserAgent() }),
  stripRequestHeaders: [...BASE_STRIP_HEADERS, "x-goog-api-client", "x-goog-user-project", "x-goog-request-params", "user-agent", "content-type", "accept"],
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
    const path = `/v1internal:${parsed.method}${upstreamQuery(search, parsed.method)}`;
    return { url: `${GEMINI_DAILY_BASE}${path}`, fallbackUrl: `${GEMINI_PROD_BASE}${path}`, body: wrapped };
  },
  transformResponse: async (res, ctx) => {
    if (res.status >= 400) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      const mapped = mapGeminiError(res.status, bytes);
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
    if (SSE_TYPE.test(res.headers.get("content-type") ?? "")) return new Response(unwrapSseStream(res.body, ctx?.onCredits), { status: res.status, statusText: res.statusText, headers });
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_JSON_ANSWER_BYTES) {
      await res.body.cancel().catch(() => undefined);
      return new Response(mapGeminiError(502, new Uint8Array(0)).body, { status: 502, headers: { "content-type": "application/json" } });
    }
    return new Response(unwrapJsonText(await res.text(), ctx?.onCredits), { status: res.status, statusText: res.statusText, headers });
  },
  listRequest: (cred, url) => {
    if (!url.includes(`:${GEMINI_LIST_METHOD}`) || !cred.projectId) return undefined;
    return { url, init: { method: "POST", body: availableModelsRequest(cred.projectId).body } };
  },
  mapList: (body) => mapAvailableModels(body),
};
