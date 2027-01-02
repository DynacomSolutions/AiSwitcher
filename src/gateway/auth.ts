import { createHash } from "node:crypto";
import { clientFamily } from "./session-key.ts";
import { parseToken } from "./tokens.ts";
import type { GatewayProvider } from "./types.ts";
import { usageLogMethod, usageLogPath } from "./usage-shape.ts";

function basicPassword(value: string, app: string): string | undefined {
  try {
    const decoded = Buffer.from(value, "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep < 0 || decoded.slice(0, sep) !== app) return undefined;
    return decoded.slice(sep + 1);
  } catch {
    return undefined;
  }
}

/**
 * The gateway token from the request headers: Bearer, x-api-key, api-key, x-goog-api-key or
 * Basic (`<app>:<token>`). Never read from the query string. Returns the first
 * candidate shaped like a gateway token, or undefined.
 */
export function extractToken(req: Request, app: string): string | undefined {
  const candidates: Array<string | undefined> = [];
  const auth = req.headers.get("authorization")?.trim();
  if (auth) {
    const m = /^(bearer|basic)\s+(\S+)$/i.exec(auth);
    if (m) candidates.push(m[1]!.toLowerCase() === "bearer" ? m[2] : basicPassword(m[2]!, app));
  }
  // `x-goog-api-key` is what a Gemini SDK sends its key in.
  candidates.push(req.headers.get("x-api-key")?.trim(), req.headers.get("api-key")?.trim(), req.headers.get("x-goog-api-key")?.trim());
  return candidates.find((c): c is string => c !== undefined && parseToken(c) !== undefined);
}

export type BadTokenHeader =
  | "authorization:bearer"
  | "authorization:basic"
  | "authorization:other"
  | "x-api-key"
  | "api-key"
  | "x-goog-api-key"
  | "query:key"
  | "sec-websocket-protocol";

export interface BadTokenDiagnostic {
  /** Whether a token was absent, rejected for being in the query string, non-gateway shaped, or a syntactically valid gateway token that failed verification. */
  tokenState: "missing" | "query_token" | "malformed" | "unmatched";
  /** Which header or transport slot carried the presented credential, if any. */
  tokenHeader?: BadTokenHeader;
  /** Public 8-char base32 prefix of a syntactically valid `aisg_<prefix>_<secret>` token (never the secret). */
  tokenPrefix?: string;
  /** Salted 8-hex-char SHA-256 fingerprint of a non-gateway-shaped credential (never any raw bytes of the secret). */
  tokenFingerprint?: string;
}

const MAX_UA_LOG_LEN = 120;
const UA_SECRET_PATTERN = /\b(?:aisg_[a-z2-7]+_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{8,}|(?:bearer|basic)\s+\S+)\b/gi;

/** Salted 8-hex-char fingerprint for a rejected non-gateway token: correlates repeated callers without exposing any secret bytes. */
export function badTokenFingerprint(raw: string): string {
  return createHash("sha256").update("ais-bad-token:").update(raw).digest("hex").slice(0, 8);
}

/** Sanitised User-Agent for auth rejection logs: printable ASCII, bounded length, token shapes redacted. */
export function safeUserAgent(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(UA_SECRET_PATTERN, "[redacted]");
  if (!cleaned) return undefined;
  return cleaned.length > MAX_UA_LOG_LEN ? cleaned.slice(0, MAX_UA_LOG_LEN) : cleaned;
}

/**
 * Classifies why a request failed pre-auth token validation without ever returning the raw secret.
 * Syntactically valid gateway tokens expose only their public 8-char base32 `prefix`; non-gateway credentials expose
 * only a salted 8-hex-char SHA-256 fingerprint.
 */
export function diagnoseBadToken(
  req: Request,
  app: string,
  opts: { queryTokenRejected?: boolean; queryKey?: string; subprotocolToken?: string } = {},
): BadTokenDiagnostic {
  if (opts.queryTokenRejected) return { tokenState: "query_token" };
  const candidates: Array<{ header: BadTokenHeader; value: string }> = [];
  const auth = req.headers.get("authorization")?.trim();
  if (auth) {
    const m = /^(bearer|basic)\s+(\S+)$/i.exec(auth);
    if (m) {
      const scheme = m[1]!.toLowerCase();
      if (scheme === "bearer") {
        candidates.push({ header: "authorization:bearer", value: m[2]! });
      } else {
        const pw = basicPassword(m[2]!, app);
        candidates.push({ header: "authorization:basic", value: pw ?? m[2]! });
      }
    } else {
      candidates.push({ header: "authorization:other", value: auth });
    }
  }
  const addHeader = (name: "x-api-key" | "api-key" | "x-goog-api-key"): void => {
    const v = req.headers.get(name)?.trim();
    if (v) candidates.push({ header: name, value: v });
  };
  addHeader("x-api-key");
  addHeader("api-key");
  addHeader("x-goog-api-key");
  if (opts.queryKey?.trim()) candidates.push({ header: "query:key", value: opts.queryKey.trim() });
  if (opts.subprotocolToken?.trim()) candidates.push({ header: "sec-websocket-protocol", value: opts.subprotocolToken.trim() });

  for (const c of candidates) {
    const parsed = parseToken(c.value);
    if (parsed) return { tokenState: "unmatched", tokenHeader: c.header, tokenPrefix: parsed.prefix };
  }
  const first = candidates[0];
  if (first) {
    return { tokenState: "malformed", tokenHeader: first.header, tokenFingerprint: badTokenFingerprint(first.value) };
  }
  return { tokenState: "missing" };
}

/** Structured JSON log line for pre-auth `bad-token` rejections. Never includes secrets, bodies or query strings. */
export function badTokenLogEntry(opts: {
  req: Request;
  app: string;
  provider?: GatewayProvider;
  path: string;
  queryTokenRejected?: boolean;
  queryKey?: string;
  subprotocolToken?: string;
}): string {
  const rawUa = opts.req.headers.get("user-agent");
  const ua = safeUserAgent(rawUa);
  const client = clientFamily(rawUa);
  const diag = diagnoseBadToken(opts.req, opts.app, {
    queryTokenRejected: opts.queryTokenRejected,
    queryKey: opts.queryKey,
    subprotocolToken: opts.subprotocolToken,
  });
  return JSON.stringify({
    event: "auth_rejected",
    reason: "bad-token",
    app: opts.app,
    ...(opts.provider ? { provider: opts.provider } : {}),
    http: 401,
    method: usageLogMethod(opts.req.method),
    path: usageLogPath(opts.path),
    ...(client ? { client } : {}),
    ...(ua ? { userAgent: ua } : {}),
    ...diag,
  });
}
