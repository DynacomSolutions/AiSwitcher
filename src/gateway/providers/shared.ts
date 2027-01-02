import type { ResponseBodyBudget } from "../body-budget.ts";
import type { ThoughtLevel } from "../telemetry-labels.ts";
import type { ApiStyle, GatewayProvider } from "../types.ts";

export type UsageStyle = "anthropic" | "openai-responses" | "openai-chat" | "gemini" | "bedrock" | "cursor";

/** Resolved upstream credential. Never serialised, logged or put in errors. */
export interface ProviderCredential {
  identity: string;
  accessToken: string;
  accountId?: string;
  expiresAtMs?: number;
  /** Gemini: the Cloud Code project the grant belongs to. Every upstream call carries it on the antigravity route. */
  projectId?: string;
  /** Gemini: which upstream route this grant uses ("antigravity" or "google-ai-plan"). Defaults to "antigravity". */
  geminiRoute?: "antigravity" | "google-ai-plan";
  /** Bedrock: the AWS region the API key belongs to (validated against BEDROCK_REGION). The upstream host is built from it and from nothing else. */
  region?: string;
  /** Grok Build: the stored Cursor User API key used directly for REST catalog calls (`api.cursor.com`) and exchanged for ConnectRPC JWTs (`accessToken`). */
  apiKey?: string;
  /** Grok Build: optional expiry timestamp of `apiKey` in ms since Unix epoch, checked against the clock on cached reads. */
  apiKeyExpiresAtMs?: number;
  /** Granted OAuth scopes for this credential, when known (e.g. Claude `claudeAiOauth.scopes`). */
  scopes?: readonly string[];
}

/** A client request adapted for the provider (Gemini: the same call, with the serving member's project in the body). */
export interface PreparedRequest {
  url: string;
  body: Uint8Array;
  /**
   * Replaces every client header: the upstream call carries exactly these, plus the credential headers of `authHeaders` and
   * `accept-encoding: identity`. Absent: the client's own headers pass (minus the gateway's credential headers).
   */
  ownHeaders?: Record<string, string>;
  /** Set on top of the client's headers (the client's other headers still pass). Ignored when `ownHeaders` is set. */
  setHeaders?: Record<string, string>;
}

/** `PreparedRequest` for a body that is too big to hold: the body is a stream, rewritten as it passes, and the checks that need the whole body run while it goes. */
export interface PreparedStreamRequest {
  url: string;
  body: ReadableStream<Uint8Array>;
  ownHeaders?: Record<string, string>;
  setHeaders?: Record<string, string>;
  /** The refusal the stream stopped for, when it stopped: the caller answers with it in place of an upstream failure. Undefined while the body is sound. */
  fault(): RequestRefusal | undefined;
}

/** A request the provider's rewrite cannot make (a body that is not a JSON object, a grant without a project). */
export interface RequestRefusal {
  refuse: { status: number; message: string; slug: string; /** A Gemini surface family: the answer is then the full refusal body of the surface (family, slug, reason, sanitised path). */ family?: string };
}

export interface ProviderAdapter {
  provider: GatewayProvider;
  upstreamBase(style: ApiStyle): string;
  /** Final credential header values for the upstream call. `incoming` is the client request's headers, so an adapter can merge rather than clobber. `targetUrl` is the resolved upstream URL when known. */
  authHeaders(cred: ProviderCredential, incoming: Headers, targetUrl?: string): Record<string, string>;
  /** Lower-case request headers removed before the upstream call (gateway auth and anything the adapter sets). */
  stripRequestHeaders: string[];
  refreshable: boolean;
  /** The shape of the answer's usage block. `rest` is the request path after the app, for a provider whose paths answer in more than one shape (SubQ: `/responses` and `/chat/completions`). */
  usageStyle(style: ApiStyle, rest?: string): UsageStyle;
  /**
   * The model a request names in its path (Gemini used to put it there). Absent: the model is read from the body.
   */
  modelFromPath?(rest: string): string | undefined;
  /**
   * The model a request names in its body (its bytes, or the first bytes of a streamed body), read the provider's own way. Absent: the
   * gateway reads the top-level `model` as it is (Gemini: the envelope's `model`, `models/<id>` or `<id>`, as the bare id).
   */
  modelFromBody?(bytes: Uint8Array | undefined): string | undefined;
  /**
   * Adapts a client call before it goes out (Gemini: the URL of the host the client named, and the serving member's project in the
   * body). Undefined: the path is not one the provider serves. Only called for a buffered body.
   */
  prepare?(input: { cred: ProviderCredential; /** The style of the app (Bedrock: openai is Mantle, anthropic is the native runtime). */ style?: ApiStyle; method: string; rest: string; search: string; body: Uint8Array | undefined; publicModel?: string; /** The client's request headers. */ headers?: Headers }): PreparedRequest | RequestRefusal | undefined;
  /**
   * `prepare` for a streamed body (one over the replay cap). Absent: a streamed body for this provider is refused with 413. The body
   * is read once and never held: the rewrite and its checks run as the bytes pass, with memory that does not grow with the body.
   */
  prepareStream?(input: { cred: ProviderCredential; /** The style of the app (Bedrock: openai is Mantle, anthropic is the native runtime). */ style?: ApiStyle; method: string; rest: string; search: string; body: ReadableStream<Uint8Array>; publicModel?: string; headers?: Headers; /** Gemini: the live list ids (for the level model of a streamed public call). */ known?: ReadonlySet<string>; /** Gemini: receives the model that goes upstream, once the whole body has passed. */ onModel?: (model: string) => void; /** Gemini: receives a session key read from the streamed body once the whole body has passed. */ onSessionKey?: (sessionKey: string) => void; /** Gemini: receives a thinking level read from the streamed body once the whole body has passed. */ onThoughtLevel?: (thoughtLevel: ThoughtLevel) => void }): PreparedStreamRequest | RequestRefusal | undefined;
  /**
   * Reads the provider's answer for the client (Gemini: the credit balances, and the marker header of a suspension). The answer bytes
   * are never changed. Runs after the quota and failover decisions.
   */
  transformResponse?(res: Response, ctx?: { log: (line: string) => void; onCredits?: (credits: Array<{ creditType: string; amount: number }>) => void; /** Shared gateway body budget for buffered upstream response reads. */ bodyBudget?: ResponseBodyBudget; /** Per-chunk idle timeout in ms for buffered upstream response reads inside `transformResponse` (`0` disables). */ streamIdleTimeoutMs?: number; /** Gemini: the call is a public one (`/v1beta/models/<m>:<method>`), so the answer is unwrapped and framed this way. */ frame?: "sse" | "array" | "json"; /** Gemini public SSE call: keepalive comment interval in ms when upstream is silent (default 15_000). */ keepaliveMs?: number; /** Gemini public call: the serving member's project, removed from error messages. */ project?: string; /** Gemini public call, frame `array` or `json`: receives what the usage tap reads (the unwrapped events, or a digest of the answer), instead of the bytes the client gets. */ tapWrite?: (chunk: Uint8Array) => void; /** Gemini: route used by the serving member ("antigravity" or "google-ai-plan"). */ geminiRoute?: "antigravity" | "google-ai-plan"; /** Gemini Interactions API: whether the client sent a Code Assist envelope (`v1internal:*`). */ isCodeAssist?: boolean; /** Gemini Interactions API: resolved base model ID for `modelVersion`. */ model?: string; /** Gemini Interactions API: issues a follow-up POST with `continuation_token`. */ retryContinuation?: (token: string) => Promise<Response>; /** Gemini Interactions API: the call is the native `POST /interactions` (OpenCode), so the answer passes unchanged and only `tapWrite` reads it. */ nativeInteractions?: boolean; /** Gemini Interactions API: reads the overflow facts of this call's conversation when Google answers its generic 400. */ contextOverflow?: () => Promise<{ lastPromptTokens?: number; inputTokenLimit?: number; outputTokenLimit?: number } | undefined> }): Promise<Response>;
  /**
   * A model list that is not a plain GET of the list URL (Gemini: POST `fetchAvailableModels` with the project, or
   * GET public `models.dev/api.json` for Google AI Ultra). Undefined for every provider with a plain list.
   */
  listRequest?(cred: ProviderCredential, url: string): { url: string; init: RequestInit; omitAuth?: boolean } | undefined;
  /** Turns the body of a successful list answer into the client's own list shape. */
  mapList?(body: unknown, cred?: ProviderCredential): unknown;
}

/** Headers that can carry the gateway token (or a caller-supplied upstream credential). */
export const BASE_STRIP_HEADERS = ["authorization", "x-api-key", "api-key", "x-goog-api-key", "cookie", "proxy-authorization"];

export function unsupportedStyle(provider: GatewayProvider, style: ApiStyle): Error {
  return new Error(`gateway: provider ${provider} has no ${style} upstream configured in AIS`);
}

export const bearer = (token: string): string => `Bearer ${token}`;
