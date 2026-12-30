import { bearer, BASE_STRIP_HEADERS, type PreparedRequest, type PreparedStreamRequest, type ProviderAdapter, type ProviderCredential, type RequestRefusal } from "./shared.ts";
import { isBedrockRegion } from "../../identities/bedrock-key.ts";
import type { ApiStyle } from "../types.ts";

export { BEDROCK_REGION, isBedrockRegion } from "../../identities/bedrock-key.ts";

/**
 * AWS Bedrock, with a Bedrock API key (`AWS_BEARER_TOKEN_BEDROCK`) and an AWS region.
 *
 * Sources (AWS Bedrock documentation, "API keys" and "Endpoints"):
 * - Authorization: `Authorization: Bearer <Bedrock API key>`, on both endpoints. A static key: there is nothing to refresh.
 * - openai style: the Mantle endpoint `https://bedrock-mantle.<region>.api.aws/v1` (`/chat/completions`, `/responses`, `/models`).
 * - anthropic style: the native Bedrock Runtime endpoint `https://bedrock-runtime.<region>.amazonaws.com`
 *   (`/model/<id>/converse`, `/converse-stream`, `/invoke`, `/invoke-with-response-stream`). Claude Code reads it with
 *   `CLAUDE_CODE_USE_BEDROCK=1` and `ANTHROPIC_BEDROCK_BASE_URL`.
 * - credential: `<member store>/bedrock/<identity>/api-key.json` with `{ apiKey, region }` (bedrock-key.ts).
 *
 * The upstream host is built from the stored region ONLY, and the region must match `BEDROCK_REGION` (identities/bedrock-key.ts) (so a stored value can never
 * carry a dot, slash, `@`, port or any other host part). An invalid region is a refusal, never a request.
 */

/** The Mantle (OpenAI-compatible) base of a validated region. Throws on an invalid region. */
export function bedrockMantleBase(region: string): string {
  if (!isBedrockRegion(region)) throw new Error("gateway: bedrock region is not a valid AWS region id");
  return `https://bedrock-mantle.${region}.api.aws/v1`;
}

/** The native Bedrock Runtime base of a validated region. Throws on an invalid region. */
export function bedrockRuntimeBase(region: string): string {
  if (!isBedrockRegion(region)) throw new Error("gateway: bedrock region is not a valid AWS region id");
  return `https://bedrock-runtime.${region}.amazonaws.com`;
}

/** The upstream base for a style and a validated region. The style picks the endpoint: openai is Mantle, anthropic is the native runtime. */
export function bedrockBaseFor(style: ApiStyle, region: string): string {
  if (style === "openai") return bedrockMantleBase(region);
  if (style === "anthropic") return bedrockRuntimeBase(region);
  throw new Error(`gateway: provider bedrock has no ${style} upstream configured in AIS`);
}

/** The answer for a credential whose stored region is not a valid AWS region id: the call is not sent. */
const NO_REGION: RequestRefusal = { refuse: { status: 502, slug: "invalid_region", message: "the stored Bedrock region is not a valid AWS region id" } };

/** Native Bedrock Runtime paths: `/model/<id>/<op>`. The model id can hold `:` and `.` (anthropic.claude-sonnet-4-5-v1:0) and be an ARN. */
const RUNTIME_PATH = /^\/model\/[^/]+\/(?:converse|converse-stream|invoke|invoke-with-response-stream)$/;

/**
 * The model of a native Bedrock Runtime path (`/model/<id>/converse`): the id is URL-encoded in the path, so it is decoded here. An
 * OpenAI-style path names the model in the body instead (undefined here, the gateway then reads the body).
 */
export function bedrockModelFromPath(rest: string): string | undefined {
  const m = /^\/model\/([^/]+)\/[^/]+\/?$/.exec(rest.split("?")[0] ?? rest);
  if (!m) return undefined;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return undefined;
  }
}

/** Mantle paths: the chat, responses, completions, embeddings and model calls of its OpenAI-compatible surface. */
const MANTLE_PATH = /^\/(?:chat\/completions|responses(?:\/[^/]+)?|completions|embeddings|models(?:\/[^/]+)?)$/;

function bedrockTargetUrl(input: { cred: ProviderCredential; rest: string; search: string; style?: ApiStyle }): { url: string } | RequestRefusal | undefined {
  const style = input.style ?? "openai";
  const region = input.cred.region;
  if (!isBedrockRegion(region)) return NO_REGION;
  const path = input.rest.split("?")[0] ?? input.rest;
  if (style === "anthropic") {
    // The native runtime: the model calls, and the read-only catalogue paths of the runtime client.
    if (!RUNTIME_PATH.test(path)) return undefined;
    return { url: `${bedrockRuntimeBase(region)}${input.rest}${input.search}` };
  }
  // Mantle: its base already ends in `/v1`, so a client that put `/v1` in its own base path is not sent `/v1/v1`.
  const tail = path === "/v1" ? "" : input.rest.startsWith("/v1/") ? input.rest.slice(3) : input.rest;
  if (!MANTLE_PATH.test(tail.split("?")[0] ?? tail)) return undefined;
  return { url: `${bedrockMantleBase(region)}${tail}${input.search}` };
}

/**
 * Builds the call for the credential's own region, so the host never comes from the client. The style of the app picks the endpoint,
 * and the path must be one that the endpoint serves: a native app serves `/model/...` only, an OpenAI-style app serves the Mantle
 * paths only. Both keep the client's path and query as they are.
 */
function prepare(input: { cred: ProviderCredential; method: string; rest: string; search: string; body: Uint8Array | undefined; style?: ApiStyle }): PreparedRequest | RequestRefusal | undefined {
  const target = bedrockTargetUrl(input);
  if (!target || "refuse" in target) return target;
  return { url: target.url, body: input.body ?? new Uint8Array(0) };
}

/** Streamed form of `prepare`: resolves the regional endpoint and passes the request body stream through untouched. */
function prepareStream(input: { cred: ProviderCredential; method: string; rest: string; search: string; body: ReadableStream<Uint8Array>; style?: ApiStyle }): PreparedStreamRequest | RequestRefusal | undefined {
  const target = bedrockTargetUrl(input);
  if (!target || "refuse" in target) return target;
  return { url: target.url, body: input.body, fault: () => undefined };
}

export const bedrockAdapter: ProviderAdapter = {
  provider: "bedrock",
  // The static base for a style: the host needs the credential's region, which `prepare` supplies. This value is the shape check for
  // the admin (a style that has no endpoint is refused) and never carries a host the client chose.
  upstreamBase: (style) => {
    if (style !== "openai" && style !== "anthropic") throw new Error(`gateway: provider bedrock has no ${style} upstream configured in AIS`);
    return style === "openai" ? "https://bedrock-mantle.<region>.api.aws/v1" : "https://bedrock-runtime.<region>.amazonaws.com";
  },
  authHeaders: (cred) => ({ authorization: bearer(cred.accessToken) }),
  // A SigV4-signing client (the AWS SDK) also sends signature parts and a session token: none of them goes upstream.
  stripRequestHeaders: [...BASE_STRIP_HEADERS, "x-amz-security-token", "x-amz-date", "x-amz-content-sha256"],
  refreshable: false,
  // Native runtime (anthropic style): Converse and Anthropic Messages bodies. Mantle (openai style): `/responses` is the Responses shape,
  // every other path (`/chat/completions`) the Chat Completions shape, so the request path decides.
  usageStyle: (style, rest) => (style === "anthropic" ? "bedrock" : rest !== undefined && /\/responses(\/|$)/.test(rest) ? "openai-responses" : "openai-chat"),
  modelFromPath: bedrockModelFromPath,
  prepare,
  prepareStream,
  // The model list is always the Mantle list (like Z.ai, both styles read one list), asked at the credential's own region.
  listRequest: (cred, url) => {
    if (!isBedrockRegion(cred.region)) return undefined;
    const tail = /\/models(\/[^/?]+)?$/.exec(url.split("?")[0] ?? url)?.[0];
    return tail ? { url: `${bedrockMantleBase(cred.region)}${tail}`, init: { method: "GET" } } : undefined;
  },
};
