import type { ApiStyle, GatewayProvider } from "../types.ts";

export type UsageStyle = "anthropic" | "openai-responses" | "openai-chat" | "gemini";

/** Resolved upstream credential. Never serialised, logged or put in errors. */
export interface ProviderCredential {
  identity: string;
  accessToken: string;
  accountId?: string;
  expiresAtMs?: number;
  /** Gemini: the Cloud Code project the grant belongs to. Every upstream call carries it. */
  projectId?: string;
}

/** A client request rewritten for the provider (Gemini: the v1internal envelope). */
export interface PreparedRequest {
  url: string;
  /** Tried once when `url` cannot be reached or answers 404, 500, 502 or 504. Never tried after a 403 or 412. */
  fallbackUrl?: string;
  body: Uint8Array;
}

/** A request the provider's rewrite cannot make (a body that is not a JSON object, a grant without a project). */
export interface RequestRefusal {
  refuse: { status: number; message: string; slug: string };
}

export interface ProviderAdapter {
  provider: GatewayProvider;
  upstreamBase(style: ApiStyle): string;
  /** Final credential header values for the upstream call. `incoming` is the client request's headers, so an adapter can merge rather than clobber. */
  authHeaders(cred: ProviderCredential, incoming: Headers): Record<string, string>;
  /**
   * True: the upstream call carries only the headers `authHeaders` returns (plus `accept-encoding: identity`). Nothing of the client's
   * request is forwarded. A provider that wants this (Gemini) lists every header it sends, so a client header never reaches Google.
   */
  ownHeadersOnly?: boolean;
  /** Lower-case request headers removed before the upstream call (gateway auth and anything the adapter sets). */
  stripRequestHeaders: string[];
  refreshable: boolean;
  usageStyle(style: ApiStyle): UsageStyle;
  /**
   * The model a request names in its path (Gemini puts it there, not in the body). Absent: the model is read from the body.
   */
  modelFromPath?(rest: string): string | undefined;
  /**
   * Rewrites a client model call (URL, query and body) into the provider's own request. Undefined: the path is not one the
   * provider serves. Only called for a buffered body.
   */
  prepare?(input: { cred: ProviderCredential; method: string; rest: string; search: string; body: Uint8Array | undefined }): PreparedRequest | RequestRefusal | undefined;
  /** Rewrites the provider's answer for the client (Gemini: unwraps `response`, clears a suspension message). Runs after quota and failover decisions. */
  transformResponse?(res: Response, ctx?: { log: (line: string) => void; onCredits?: (credits: Array<{ creditType: string; amount: number }>) => void }): Promise<Response>;
  /**
   * A model list that is not a plain GET of the list URL (Gemini: POST `fetchAvailableModels` with the project). Undefined for
   * every provider with a plain list.
   */
  listRequest?(cred: ProviderCredential, url: string): { url: string; init: RequestInit } | undefined;
  /** Turns the body of a successful list answer into the client's own list shape. */
  mapList?(body: unknown): unknown;
}

/** Headers that can carry the gateway token (or a caller-supplied upstream credential). */
export const BASE_STRIP_HEADERS = ["authorization", "x-api-key", "api-key", "x-goog-api-key", "cookie", "proxy-authorization"];

export function unsupportedStyle(provider: GatewayProvider, style: ApiStyle): Error {
  return new Error(`gateway: provider ${provider} has no ${style} upstream configured in AIS`);
}

export const bearer = (token: string): string => `Bearer ${token}`;
