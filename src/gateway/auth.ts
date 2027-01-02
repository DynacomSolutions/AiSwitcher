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
const MAX_UA_TOKENS = 4;
/**
 * Strict allowlist for User-Agent tokens logged on pre-auth rejections.
 * Accepts only known bare HTTP runtime/CLI names (when sole token) or `product[/subproduct]/version`
 * tokens with a bounded ASCII product name and numeric version (plus optional standard prerelease tag).
 * Anything shaped like a secret, key, JWT, URL, query string, base64 blob, or long hex string is rejected.
 */
const SAFE_UA_PRODUCT = /^[A-Za-z][A-Za-z0-9._-]{0,31}$/;
const SAFE_UA_SUBPRODUCT = /^[A-Za-z][A-Za-z0-9_-]{0,15}$/;
const SAFE_UA_VERSION =
  /^\d{1,5}(?:\.\d{1,5}){0,3}(?:-(?:alpha|beta|rc|dev|next|canary|nightly|pre|preview)(?:\.\d{1,4})?)?$/i;
const SAFE_UA_BARE_PRODUCTS = new Set([
  "node",
  "undici",
  "bun",
  "deno",
  "curl",
  "wget",
  "fetch",
  "axios",
  "got",
  "python",
  "httpx",
  "aiohttp",
  "okhttp",
  "reqwest",
  "hyper",
  "claude-cli",
  "claude-code",
  "codex",
  "antigravity",
  "opencode",
  "grok",
  "kimi",
  "ais",
]);
const SECRET_LIKE_PRODUCT_RE =
  /^(?:x_)?aisg_|^(?:sk|pk|rk|xai|glpat)[-_]|^(?:gh[pousr]|github_pat)_|^aiza|^eyJ|^xox[baprs]-|^akia|^asia|^(?:bearer|basic|token|secret|apikey|api[_-]key|auth|jwt|oauth|key)$/i;

function isSafeProductName(name: string): boolean {
  if (name.length === 0 || name.length > 32) return false;
  if (SECRET_LIKE_PRODUCT_RE.test(name)) return false;
  if (name.toLowerCase().includes("aisg_")) return false;
  if (/(?:^|[_-])(?:sk|xai)[-_]/i.test(name)) return false;
  // Reject multi-dot JWT / domain-like values.
  if ((name.match(/\./g)?.length ?? 0) > 1) return false;
  const segments = name.split(/[-_.]+/).filter(Boolean);
  if (segments.length === 0 || segments.length > 4) return false;
  for (const seg of segments) {
    if (seg.length > 20) return false;
    if (/^(?:aiza|eyJ)/i.test(seg)) return false;
    // Reject long hex strings (hashes, IDs, API keys).
    if (seg.length >= 8 && /^[0-9a-f]+$/i.test(seg)) return false;
    // Reject long mixed letter+digit blobs (random tokens, base64/base32 secrets).
    if (seg.length >= 8 && /[A-Za-z]/.test(seg) && /\d/.test(seg)) return false;
    // Reject base64 / high-entropy mixed-case patterns (e.g. `AIzaSy...`, `dGVzdC...`, `AbCdEf...`).
    const lowerToUpper = seg.match(/[a-z][A-Z]/g)?.length ?? 0;
    if (lowerToUpper >= 3 || (lowerToUpper >= 2 && seg.length > 12)) return false;
    if (/^[A-Z]{2,}[a-z]+[A-Z]/.test(seg)) return false;
    if (/[a-z]/.test(seg) && /[A-Z]/.test(seg) && /\d/.test(seg)) return false;
  }
  return true;
}

function isSafeUaProductToken(token: string, allowBare: boolean): boolean {
  if (!token || token.length > 64) return false;
  if (/[?&=:#@%\\'"()[\]{}<>;,]/.test(token)) return false;
  const parts = token.split("/");
  if (parts.length === 1) {
    return allowBare && SAFE_UA_BARE_PRODUCTS.has(parts[0]!.toLowerCase());
  }
  if (parts.length === 2) {
    const [product, version] = parts as [string, string];
    return SAFE_UA_PRODUCT.test(product) && SAFE_UA_VERSION.test(version) && isSafeProductName(product);
  }
  if (parts.length === 3) {
    const [product, sub, version] = parts as [string, string, string];
    return (
      SAFE_UA_PRODUCT.test(product) &&
      SAFE_UA_SUBPRODUCT.test(sub) &&
      SAFE_UA_VERSION.test(version) &&
      isSafeProductName(product) &&
      isSafeProductName(sub)
    );
  }
  return false;
}

/** Salted 8-hex-char fingerprint for a rejected non-gateway token: correlates repeated callers without exposing any secret bytes. */
export function badTokenFingerprint(raw: string): string {
  return createHash("sha256").update("ais-bad-token:").update(raw).digest("hex").slice(0, 8);
}

/**
 * Allowlist-sanitised User-Agent for auth rejection logs.
 * Truncates before any control character, drops parenthesised comments and any non-allowlisted tokens so
 * credentials, JWTs, URLs, query strings, base64 blobs, or long hex strings can never be logged.
 * Returns `"[redacted]"` when a non-empty User-Agent yields no allowlisted token, or `undefined` when empty.
 */
export function safeUserAgent(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // Discard everything from the first ASCII control character onward (prevents CRLF / header-injection text from being parsed).
  const ctrlIdx = raw.search(/[\x00-\x1f\x7f]/);
  const head = (ctrlIdx >= 0 ? raw.slice(0, ctrlIdx) : raw).trim();
  if (!head) return "[redacted]";
  // Normalise known two-word official product prefix ("T3 Code/1.2.3" -> "T3-Code/1.2.3") before tokenising.
  const normalised = head.replace(/^T3 Code(?=\/[0-9])/i, "T3-Code");
  const rawTokens = normalised.split(/\s+/);
  const allowBare = rawTokens.length === 1;
  const kept: string[] = [];
  let joinedLen = 0;
  for (const tok of rawTokens) {
    if (kept.length >= MAX_UA_TOKENS) break;
    // Stop at parenthesised comments (e.g. `(external, cli)` or `(Linux; x86_64)`): free-form comment text is never logged.
    if (tok.startsWith("(")) break;
    if (!isSafeUaProductToken(tok, allowBare)) break;
    const nextLen = joinedLen === 0 ? tok.length : joinedLen + 1 + tok.length;
    if (nextLen > MAX_UA_LOG_LEN) break;
    kept.push(tok);
    joinedLen = nextLen;
  }
  return kept.length > 0 ? kept.join(" ") : "[redacted]";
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
  const client = ua && ua !== "[redacted]" ? clientFamily(ua) : undefined;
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
