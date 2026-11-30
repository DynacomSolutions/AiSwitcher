import {
  GEMINI_DAILY_BASE,
  GEMINI_LIST_METHOD,
  availableModelsRequest,
  codeAssistUrl,
  envelopeModel,
  isGeminiSuspension,
  mapAvailableModels,
  observeCredits,
  parseCodeAssistPath,
  withMemberProject,
  MAX_UPSTREAM_ERROR_BYTES,
} from "../gemini-wire.ts";
import { geminiUserAgent } from "../gemini-ua.ts";
import { GATEWAY_ERROR_HEADER } from "../errors.ts";
import { bearer, BASE_STRIP_HEADERS, unsupportedStyle, type ProviderAdapter } from "./shared.ts";

/**
 * The Google One AI Ultra subscription through the Antigravity route. It is the owner's choice and it is against Google's terms.
 *
 * A pass-through (30 Nov 2026, owner design): `agy` runs in its own Google sign-in mode and builds every call (path, query, body,
 * `User-Agent`, envelope, project, model, request id). The gateway forwards the call to the Code Assist host the client asked for
 * and changes two things only: `Authorization` (the member's token) and, in the body, the leading `project` (the member's own
 * project, because agy caches the project of the latest `loadCodeAssist` answer, which any pool member may have given).
 * The gateway builds nothing and holds no static model list. It only READS the answer (usage tap, credit balances, limit errors).
 *
 * - the credential is the member's OAuth access token and its Cloud Code project, from the grant the console sign-in stores
 *   (`src/identities/gemini-grant.ts`). `refreshable` is true: the credential cache refreshes through `ensureFreshGeminiGrant`.
 * - `listRequest` and `mapList` serve the gateway's own list read (`GET /<app>/v1beta/models`, the union of the pool for the console).
 */

/** Reads at most `cap` bytes of an error body, then cancels. Undefined when the read breaks. */
async function readCapped(res: Response, cap: number): Promise<Uint8Array | undefined> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size <= cap) {
      const r = await reader.read();
      if (r.done) break;
      chunks.push(r.value);
      size += r.value.length;
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return undefined;
  }
  await reader.cancel().catch(() => undefined);
  const out = new Uint8Array(Math.min(size, cap));
  let at = 0;
  for (const c of chunks) {
    const take = c.subarray(0, out.length - at);
    out.set(take, at);
    at += take.length;
    if (at >= out.length) break;
  }
  return out;
}

export const geminiAdapter: ProviderAdapter = {
  provider: "gemini",
  upstreamBase: (style) => {
    if (style !== "gemini") throw unsupportedStyle("gemini", style);
    return GEMINI_DAILY_BASE;
  },
  // The client's own headers go on as they are (User-Agent, content type, x-goog-*, ...). The gateway's credential headers are removed
  // and `Authorization` is the one header that is set: the member's token.
  stripRequestHeaders: [...BASE_STRIP_HEADERS],
  authHeaders: (cred) => ({ authorization: bearer(cred.accessToken) }),
  refreshable: true,
  usageStyle: () => "gemini",
  /** The model of the envelope (`model`, `models/<id>` or `<id>`), as the bare id the list, the allowlist and the ledger use. */
  modelFromBody: (bytes) => (bytes ? envelopeModel(bytes) : undefined),
  /**
   * The client's call as it goes out: the daily host, the method, the client's own query string, and its body bytes with the serving
   * member's project. A member with no project, and a body that cannot take the project safely, get a refusal and make no call.
   */
  prepare: ({ cred, method, rest, search, body }) => {
    const call = parseCodeAssistPath(rest);
    if (!call || method.toUpperCase() !== "POST") return undefined;
    // A member with no project makes no call: its token must never go out with a body that can hold another member's project.
    if (!cred.projectId) return { refuse: { status: 502, message: "this Gemini login has no Cloud Code project; log in again", slug: "no_project" } };
    // A model method always carries the serving member's project: replaced when agy sent one, inserted first when it sent none.
    const result = withMemberProject(body ?? new Uint8Array(0), cred.projectId, call.model);
    if (result.kind === "refuse") return { refuse: { status: 502, message: "the request body cannot carry the login's project safely", slug: "unsupported_request_body" } };
    return { url: codeAssistUrl(call, search), body: result.body };
  },
  transformResponse: async (res, ctx) => {
    if (res.status >= 400) {
      // Read only: a suspension gets the marker header (so the member is blocked), the body is never rewritten.
      if (res.status !== 403 && res.status !== 412) return res;
      const [peeked, kept] = res.body ? res.body.tee() : [undefined, undefined];
      const bytes = peeked ? await readCapped(new Response(peeked), MAX_UPSTREAM_ERROR_BYTES) : new Uint8Array(0);
      const headers = new Headers(res.headers);
      if (bytes && isGeminiSuspension(res.status, bytes)) headers.set(GATEWAY_ERROR_HEADER, "upstream_suspended");
      return new Response(kept ?? null, { status: res.status, statusText: res.statusText, headers });
    }
    // Read only: the credit balances go to the state; every byte of the answer reaches the client.
    if (!res.body || !ctx?.onCredits) return res;
    return new Response(observeCredits(res.body, ctx.onCredits), { status: res.status, statusText: res.statusText, headers: res.headers });
  },
  listRequest: (cred, url) => {
    if (!url.includes(`:${GEMINI_LIST_METHOD}`) || !cred.projectId) return undefined;
    // Built here, never from the caller's URL: a client query string (a key, a page size) cannot reach the upstream. A gateway read
    // (the console model check), never a client call.
    return { url: `${GEMINI_DAILY_BASE}/v1internal:${GEMINI_LIST_METHOD}`, init: { method: "POST", body: availableModelsRequest(cred.projectId).body, headers: { "user-agent": geminiUserAgent("list") } } };
  },
  mapList: (body) => mapAvailableModels(body),
};
