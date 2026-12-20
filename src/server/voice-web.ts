import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { isClusterInternalHost } from "./t3-client.ts";
import { HttpError } from "./types.ts";

export type VoiceWebSearchCategory = "general" | "news" | "images";
export type VoiceWebSearchTimeRange = "day" | "week" | "month" | "year";

export interface VoiceWebSearchInput {
  query: string;
  categories?: VoiceWebSearchCategory;
  timeRange?: VoiceWebSearchTimeRange;
  maxResults?: number;
}

export interface VoiceWebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  engine?: string;
  publishedDate?: string;
  imageUrl?: string;
  thumbnailUrl?: string;
}

export interface VoiceWebSearchResponse {
  query: string;
  results: VoiceWebSearchResultItem[];
}

export interface VoiceWebFetchInput {
  url: string;
  maxChars?: number;
}

export interface VoiceWebFetchResponse {
  url: string;
  title?: string;
  contentType: string;
  content: string;
  truncated: boolean;
}

export interface VoiceWebLookupAddress {
  address: string;
  family: number;
}

export type VoiceWebLookup = (hostname: string) => Promise<readonly VoiceWebLookupAddress[]>;

export interface VoiceWebDeps {
  fetch?: typeof fetch;
  lookup?: VoiceWebLookup;
  env?: NodeJS.ProcessEnv;
  ha?: boolean;
  searchUrl?: string;
  searchTimeoutMs?: number;
  fetchTimeoutMs?: number;
  maxFetchBytes?: number;
}

export const DEFAULT_CLUSTER_SEARCH_URL = "http://searxng.searxng.svc.cluster.local:8080/search";

const MAX_QUERY_CHARS = 500;
const MIN_SEARCH_RESULTS = 1;
const MAX_SEARCH_RESULTS = 8;
const DEFAULT_SEARCH_RESULTS = 5;
const MAX_TITLE_CHARS = 240;
const MAX_SNIPPET_CHARS = 350;
const SEARCH_TIMEOUT_MS = 10_000;

const MAX_URL_CHARS = 2048;
const MIN_FETCH_CHARS = 500;
const MAX_FETCH_CHARS = 12_000;
const DEFAULT_FETCH_CHARS = 6_000;
const MAX_FETCH_BYTES = 1024 * 1024; // 1 MiB
const FETCH_TIMEOUT_MS = 12_000;
const MAX_REDIRECTS = 3;

const VALID_CATEGORIES = new Set<VoiceWebSearchCategory>(["general", "news", "images"]);
const VALID_TIME_RANGES = new Set<VoiceWebSearchTimeRange>(["day", "week", "month", "year"]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".cluster.local",
  ".svc.cluster.local",
  ".localdomain",
  ".lan",
  ".home",
  ".corp",
];

const ALLOWED_CONTENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/xml",
  "application/json",
  "application/xml",
  "application/rss+xml",
  "application/atom+xml",
]);

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "-",
  hellip: "...",
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  copy: "(c)",
  reg: "(R)",
  trade: "TM",
};

export function redactVoiceWebText(raw: string): string {
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/\b(Authorization\s*:\s*Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1 [redacted]")
    .replace(/\bBasic\s+(?=[A-Za-z0-9+/=_-]*(?:[a-z][A-Z]|[0-9+/=]))[A-Za-z0-9+/=_-]{8,}/g, "Basic [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\b(?:sk|xai|ghp|gho|ghu|ghs|glpat|ais|aisg)[-_][A-Za-z0-9._-]{12,}\b/g, "[redacted]")
    .replace(/\b(?:AIza[A-Za-z0-9._-]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9_]{12,})\b/g, "[redacted]")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[redacted]");
}

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    const named = NAMED_HTML_ENTITIES[entity.toLowerCase()];
    return named !== undefined ? named : full;
  });
}

function collapseInlineWhitespace(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export function stripHtmlToInlineText(raw: string): string {
  const withoutTags = raw
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ");
  return collapseInlineWhitespace(decodeHtmlEntities(withoutTags));
}

export function extractTextFromHtml(html: string): { title?: string; content: string } {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const rawTitle = titleMatch ? stripHtmlToInlineText(titleMatch[1] ?? "") : "";
  const title = rawTitle ? redactVoiceWebText(rawTitle).slice(0, MAX_TITLE_CHARS) : undefined;

  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, " ")
    .replace(/<(?:br|hr)\b[^>]*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|main|header|footer|aside|nav|li|ul|ol|h[1-6]|tr|blockquote|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const decoded = decodeHtmlEntities(cleaned);
  const lines = decoded
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .filter((line) => line.length > 0);
  const content = redactVoiceWebText(lines.join("\n"));

  return { ...(title ? { title } : {}), content };
}

function normalizePlainText(raw: string): string {
  const lines = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trimEnd());
  return redactVoiceWebText(lines.join("\n").replace(/\n{3,}/g, "\n\n").trim());
}

/**
 * Validates that a URL targets a public multi-label HTTP(S) host on its default port.
 * Rejects all IP literals (IPv4, IPv6, IPv4-mapped IPv6), loopback, single-label hosts,
 * cluster-internal domains, private suffixes, non-default ports, and embedded credentials.
 */
export function assertPublicWebUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_CHARS) {
    throw new HttpError(400, '"url" must be a valid public HTTP(S) URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, '"url" must be a valid public HTTP(S) URL');
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(400, 'Only "http:" and "https:" URLs are allowed');
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, "URLs with embedded credentials are not allowed");
  }
  if (
    parsed.port !== "" &&
    !(parsed.protocol === "http:" && parsed.port === "80") &&
    !(parsed.protocol === "https:" && parsed.port === "443")
  ) {
    throw new HttpError(400, "Only default HTTP(S) ports (80, 443) are allowed");
  }

  const bareHost = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!bareHost || bareHost.includes("..") || /[\s\x00-\x1f\x7f]/.test(bareHost)) {
    throw new HttpError(400, "Invalid hostname");
  }
  if (bareHost.includes(":") || isIP(bareHost) !== 0) {
    throw new HttpError(400, "IP literal URLs are not allowed");
  }
  if (bareHost === "localhost" || !bareHost.includes(".")) {
    throw new HttpError(400, "Local or single-label hosts are not allowed");
  }
  if (isClusterInternalHost(bareHost)) {
    throw new HttpError(400, "Cluster-internal hosts are not allowed");
  }
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (bareHost.endsWith(suffix)) {
      throw new HttpError(400, "Private or local hostnames are not allowed");
    }
  }
  const labels = bareHost.split(".");
  const tld = labels[labels.length - 1] ?? "";
  if (!tld || /^\d+$/.test(tld)) {
    throw new HttpError(400, "Hostname must have a valid public TLD");
  }

  return parsed;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    nums.push(value);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isNonPublicIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // RFC 1122 "this network"
  if (a === 10) return true; // RFC 1918 class A private
  if (a === 100 && (b & 0xc0) === 64) return true; // RFC 6598 shared CGNAT space
  if (a === 127) return true; // RFC 1122 loopback
  if (a === 169 && b === 254) return true; // RFC 3927 link-local / cloud metadata
  if (a === 172 && (b & 0xf0) === 16) return true; // RFC 1918 class B private
  if (a === 192 && b === 0 && c === 0) return true; // RFC 6890 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // RFC 5737 TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC 1918 class C private
  if (a === 198 && (b & 0xfe) === 18) return true; // RFC 2544 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // RFC 5737 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // RFC 5737 TEST-NET-3
  if (a >= 224) return true; // multicast and reserved/broadcast
  return false;
}

function parseIpv6Groups(rawIp: string): number[] | null {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!ip || ip.includes("%")) return null;

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(token);
        if (!octets) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0]!);
  const right = parseSide(doubleColonParts[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function isNonPublicIpv6Groups(g: readonly number[]): boolean {
  if (g.length !== 8) return true;
  const g0 = g[0]!;
  const g1 = g[1]!;
  const g2 = g[2]!;
  const g3 = g[3]!;
  const g4 = g[4]!;
  const g5 = g[5]!;
  const g6 = g[6]!;
  const g7 = g[7]!;

  // ::/128 (unspecified) and ::1/128 (loopback)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
    return true;
  }
  // fc00::/7 (unique local)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local) and fec0::/10 (deprecated site-local)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (multicast)
  if ((g0 & 0xff00) === 0xff00) return true;
  // 2001:db8::/32 (documentation)
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  // 100::/64 (discard-only)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;

  // Embedded IPv4 in ::ffff:0:0/96 (IPv4-mapped)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isNonPublicIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  // Embedded IPv4 in 64:ff9b::/96 (NAT64 well-known prefix)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isNonPublicIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  // 64:ff9b:1::/48 (NAT64 local-use prefix)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return true;
  }
  // Embedded IPv4 in 2002::/16 (6to4)
  if (g0 === 0x2002) {
    return isNonPublicIpv4Octets(g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff);
  }
  // Deprecated IPv4-compatible IPv6 ::/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isNonPublicIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }

  return false;
}

export function isPublicIpAddress(rawIp: string): boolean {
  const trimmed = rawIp.trim().replace(/^\[|\]$/g, "");
  if (!trimmed) return false;
  if (trimmed.includes(":")) {
    const groups = parseIpv6Groups(trimmed);
    return groups !== null && !isNonPublicIpv6Groups(groups);
  }
  const octets = parseIpv4Octets(trimmed);
  return octets !== null && !isNonPublicIpv4Octets(octets[0], octets[1], octets[2], octets[3]);
}

async function resolvePublicHostAddress(
  hostname: string,
  lookupImpl?: VoiceWebLookup,
): Promise<VoiceWebLookupAddress> {
  let records: readonly VoiceWebLookupAddress[];
  try {
    records = lookupImpl
      ? await lookupImpl(hostname)
      : await dnsLookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new HttpError(400, "Could not resolve target hostname");
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new HttpError(400, "Could not resolve target hostname");
  }

  for (const record of records) {
    const address = typeof record?.address === "string" ? record.address.trim() : "";
    if (!address || !isPublicIpAddress(address)) {
      throw new HttpError(400, "Target host resolves to a non-public IP address");
    }
  }

  const chosen = records[0]!;
  const address = chosen.address.trim();
  const detectedFamily = isIP(address);
  const family = detectedFamily === 6 || chosen.family === 6 ? 6 : 4;
  return { address, family };
}

function createTimeoutController(timeoutMs: number): {
  controller: AbortController;
  isTimedOut: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Request timed out"));
  }, timeoutMs);
  return {
    controller,
    isTimedOut: () => timedOut,
    cleanup: () => clearTimeout(timer),
  };
}

function resolveSearchEndpoint(deps: VoiceWebDeps): URL {
  const env = deps.env ?? process.env;
  const isClusterOrHa =
    deps.ha === true ||
    env.AIS_CONSOLE_HA === "1" ||
    Boolean(env.KUBERNETES_SERVICE_HOST?.trim());
  const raw = deps.searchUrl?.trim() || env.AIS_VOICE_SEARCH_URL?.trim() || (isClusterOrHa ? DEFAULT_CLUSTER_SEARCH_URL : "");
  if (!raw) {
    throw new HttpError(503, "Web search is not configured. Set AIS_VOICE_SEARCH_URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(503, "Invalid AIS_VOICE_SEARCH_URL configuration");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    throw new HttpError(503, "Invalid AIS_VOICE_SEARCH_URL configuration");
  }
  return parsed;
}

function parseOptionalBoundedInt(
  raw: unknown,
  label: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new HttpError(400, `"${label}" must be a finite number`);
  }
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

function sanitizeResultUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_CHARS) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function sanitizePublicHttpsImageUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_CHARS) return undefined;
  try {
    const parsed = assertPublicWebUrl(trimmed);
    if (parsed.protocol !== "https:") return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

export async function searchVoiceWeb(
  input: VoiceWebSearchInput,
  deps: VoiceWebDeps = {},
): Promise<VoiceWebSearchResponse> {
  const query = typeof input?.query === "string" ? input.query.trim() : "";
  if (!query) {
    throw new HttpError(400, '"query" is required');
  }
  if (query.length > MAX_QUERY_CHARS) {
    throw new HttpError(400, `"query" exceeds ${MAX_QUERY_CHARS} characters`);
  }

  let categories: VoiceWebSearchCategory | undefined;
  if (input.categories !== undefined) {
    if (typeof input.categories !== "string" || !VALID_CATEGORIES.has(input.categories as VoiceWebSearchCategory)) {
      throw new HttpError(400, '"categories" must be "general", "news", or "images"');
    }
    categories = input.categories as VoiceWebSearchCategory;
  }

  let timeRange: VoiceWebSearchTimeRange | undefined;
  if (input.timeRange !== undefined) {
    if (typeof input.timeRange !== "string" || !VALID_TIME_RANGES.has(input.timeRange as VoiceWebSearchTimeRange)) {
      throw new HttpError(400, '"timeRange" must be one of: day, week, month, year');
    }
    timeRange = input.timeRange as VoiceWebSearchTimeRange;
  }

  const maxResults = parseOptionalBoundedInt(
    input.maxResults,
    "maxResults",
    MIN_SEARCH_RESULTS,
    MAX_SEARCH_RESULTS,
    DEFAULT_SEARCH_RESULTS,
  );

  const endpoint = resolveSearchEndpoint(deps);
  const target = new URL(endpoint.href);
  target.searchParams.set("q", query);
  target.searchParams.set("format", "json");
  if (categories) target.searchParams.set("categories", categories);
  if (timeRange) target.searchParams.set("time_range", timeRange);

  const fetchImpl = deps.fetch ?? fetch;
  const timeout = createTimeoutController(deps.searchTimeoutMs ?? SEARCH_TIMEOUT_MS);
  let data: unknown;
  try {
    let response: Response;
    try {
      response = await fetchImpl(target.href, {
        method: "GET",
        headers: {
          accept: "application/json",
        },
        redirect: "error",
        signal: timeout.controller.signal,
      });
    } catch {
      if (timeout.isTimedOut()) {
        throw new HttpError(504, "Web search timed out");
      }
      throw new HttpError(502, "Web search upstream unreachable");
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpError(502, `Web search upstream returned HTTP ${response.status}`);
    }

    try {
      data = await response.json();
    } catch {
      if (timeout.isTimedOut()) {
        throw new HttpError(504, "Web search timed out");
      }
      throw new HttpError(502, "Web search upstream returned invalid JSON");
    }
  } finally {
    timeout.cleanup();
  }

  const rawResults = Array.isArray((data as { results?: unknown } | null)?.results)
    ? ((data as { results: unknown[] }).results)
    : [];

  const results: VoiceWebSearchResultItem[] = [];
  const seenUrls = new Set<string>();

  for (const item of rawResults) {
    if (results.length >= maxResults) break;
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const imageUrl = sanitizePublicHttpsImageUrl(rec.img_src);
    const thumbnailUrl = sanitizePublicHttpsImageUrl(rec.thumbnail_src ?? rec.thumbnail);
    const hasRawUrl = typeof rec.url === "string" && rec.url.trim().length > 0;
    const url = hasRawUrl
      ? sanitizeResultUrl(rec.url)
      : categories === "images"
        ? imageUrl ?? thumbnailUrl
        : undefined;
    if (!url || seenUrls.has(url)) continue;
    seenUrls.add(url);

    const rawTitle = typeof rec.title === "string" ? stripHtmlToInlineText(rec.title) : "";
    const title = redactVoiceWebText(rawTitle || new URL(url).hostname).slice(0, MAX_TITLE_CHARS);

    const rawSnippetSource =
      typeof rec.content === "string"
        ? rec.content
        : typeof rec.snippet === "string"
          ? rec.snippet
          : "";
    const snippet = redactVoiceWebText(stripHtmlToInlineText(rawSnippetSource)).slice(0, MAX_SNIPPET_CHARS);

    let engine: string | undefined;
    if (typeof rec.engine === "string" && rec.engine.trim()) {
      engine = rec.engine.trim().slice(0, 64);
    } else if (Array.isArray(rec.engines)) {
      const first = rec.engines.find((e): e is string => typeof e === "string" && e.trim().length > 0);
      if (first) engine = first.trim().slice(0, 64);
    }

    const rawDate =
      typeof rec.publishedDate === "string"
        ? rec.publishedDate.trim()
        : typeof rec.pubdate === "string"
          ? rec.pubdate.trim()
          : "";
    const publishedDate = rawDate ? rawDate.slice(0, 64) : undefined;

    results.push({
      title,
      url,
      snippet,
      ...(engine ? { engine } : {}),
      ...(publishedDate ? { publishedDate } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
    });
  }

  return { query, results };
}

function isAllowedContentType(mediaType: string): boolean {
  if (!mediaType) return false;
  if (ALLOWED_CONTENT_TYPES.has(mediaType)) return true;
  if (mediaType.startsWith("application/") && (mediaType.endsWith("+json") || mediaType.endsWith("+xml"))) {
    return true;
  }
  return false;
}

interface FetchedHop {
  status: number;
  ok: boolean;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  fallbackText?: () => Promise<string>;
  cancel: () => Promise<void>;
}

function incomingHeadersToHeaders(rawHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function incomingMessageToStream(res: http.IncomingMessage, signal: AbortSignal): ReadableStream<Uint8Array> {
  let closed = false;
  let onAbort: (() => void) | null = null;

  const detachAbort = () => {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
      onAbort = null;
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = () => {
        if (closed) return;
        closed = true;
        detachAbort();
        const reason = signal.reason instanceof Error ? signal.reason : new Error("Request aborted");
        res.destroy(reason);
        try {
          controller.error(reason);
        } catch {
          // stream already closed or errored
        }
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });

      res.on("data", (chunk: Buffer | Uint8Array | string) => {
        if (closed) return;
        try {
          const bytes =
            typeof chunk === "string"
              ? new TextEncoder().encode(chunk)
              : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          controller.enqueue(bytes);
        } catch {
          closed = true;
          detachAbort();
          res.destroy();
        }
      });

      res.on("end", () => {
        if (closed) return;
        closed = true;
        detachAbort();
        try {
          controller.close();
        } catch {
          // ignore
        }
      });

      res.on("error", (err) => {
        if (closed) return;
        closed = true;
        detachAbort();
        try {
          controller.error(err);
        } catch {
          // ignore
        }
      });

      res.on("aborted", () => {
        if (closed) return;
        closed = true;
        detachAbort();
        try {
          controller.error(new Error("Upstream response aborted"));
        } catch {
          // ignore
        }
      });
    },
    cancel() {
      closed = true;
      detachAbort();
      res.destroy();
    },
  });
}

function fetchPinnedHop(
  url: URL,
  pinned: VoiceWebLookupAddress,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<FetchedHop> {
  return new Promise<FetchedHop>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
      return;
    }

    let settled = false;
    const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
      if (options && typeof options === "object" && options.all) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
        return;
      }
      callback(null, pinned.address, pinned.family);
    };

    const requestHeaders: Record<string, string> = {
      ...headers,
      host: url.host,
      "accept-encoding": "identity",
    };

    const handleResponse = (res: http.IncomingMessage) => {
      if (settled) {
        res.destroy();
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      const status = res.statusCode ?? 0;
      const body = incomingMessageToStream(res, signal);
      resolve({
        status,
        ok: status >= 200 && status < 300,
        headers: incomingHeadersToHeaders(res.headers),
        body,
        cancel: async () => {
          res.destroy();
          await body.cancel().catch(() => undefined);
        },
      });
    };

    const req =
      url.protocol === "https:"
        ? https.request(
            url,
            {
              method: "GET",
              headers: requestHeaders,
              lookup: pinnedLookup,
              servername: url.hostname,
              signal,
            },
            handleResponse,
          )
        : http.request(
            url,
            {
              method: "GET",
              headers: requestHeaders,
              lookup: pinnedLookup,
              signal,
            },
            handleResponse,
          );

    const onAbort = () => {
      const reason = signal.reason instanceof Error ? signal.reason : new Error("Request aborted");
      req.destroy(reason);
      if (!settled) {
        settled = true;
        reject(reason);
      }
    };

    signal.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    req.end();
  });
}

async function fetchCustomHop(
  fetchImpl: typeof fetch,
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<FetchedHop> {
  const response = await fetchImpl(url.href, {
    method: "GET",
    headers,
    redirect: "manual",
    signal,
  });
  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    body: response.body,
    fallbackText: response.body ? undefined : () => response.text(),
    cancel: async () => {
      await response.body?.cancel().catch(() => undefined);
    },
  };
}

async function readBoundedBody(
  hop: FetchedHop,
  maxBytes: number,
  signal: AbortSignal,
  isTimedOut: () => boolean,
): Promise<{ text: string; truncated: boolean }> {
  const toReadError = (): HttpError =>
    isTimedOut()
      ? new HttpError(504, "Web page fetch timed out")
      : new HttpError(502, "Failed to read web page body");

  if (signal.aborted) {
    await hop.cancel().catch(() => undefined);
    throw toReadError();
  }

  let abortReject: ((err: Error) => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    abortReject = reject;
  });
  // Avoid unhandled rejection if abort fires after read completes.
  abortPromise.catch(() => undefined);

  if (!hop.body) {
    const onAbort = () => {
      abortReject?.(new Error("Request aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const rawText = hop.fallbackText ? await Promise.race([hop.fallbackText(), abortPromise]) : "";
      const encoded = new TextEncoder().encode(rawText);
      if (encoded.byteLength > maxBytes) {
        return {
          text: new TextDecoder("utf-8", { fatal: false }).decode(encoded.subarray(0, maxBytes)),
          truncated: true,
        };
      }
      return { text: rawText, truncated: false };
    } catch {
      throw toReadError();
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  const reader = hop.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  const onAbort = () => {
    abortReject?.(new Error("Request aborted"));
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        throw toReadError();
      }
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        throw toReadError();
      }
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    if (err instanceof HttpError) throw err;
    throw toReadError();
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(combined),
    truncated,
  };
}

export async function fetchVoiceWebPage(
  input: VoiceWebFetchInput,
  deps: VoiceWebDeps = {},
): Promise<VoiceWebFetchResponse> {
  if (typeof input?.url !== "string" || !input.url.trim()) {
    throw new HttpError(400, '"url" is required');
  }
  const maxChars = parseOptionalBoundedInt(
    input.maxChars,
    "maxChars",
    MIN_FETCH_CHARS,
    MAX_FETCH_CHARS,
    DEFAULT_FETCH_CHARS,
  );
  const maxBytes = deps.maxFetchBytes ?? MAX_FETCH_BYTES;

  let currentUrl = assertPublicWebUrl(input.url);
  const customFetch = deps.fetch && deps.fetch !== fetch ? deps.fetch : undefined;
  const timeout = createTimeoutController(deps.fetchTimeoutMs ?? FETCH_TIMEOUT_MS);
  const requestHeaders = {
    accept: "text/html,application/xhtml+xml,text/plain,text/markdown,application/json,application/xml;q=0.9,*/*;q=0.1",
    "user-agent": "AIS-Voice-Research/1.0",
  };

  let rawBody: string;
  let byteTruncated: boolean;
  let mediaType: string;

  try {
    let response: FetchedHop | undefined;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const pinned = await resolvePublicHostAddress(currentUrl.hostname, deps.lookup);
      try {
        response = customFetch
          ? await fetchCustomHop(customFetch, currentUrl, requestHeaders, timeout.controller.signal)
          : await fetchPinnedHop(currentUrl, pinned, requestHeaders, timeout.controller.signal);
      } catch {
        if (timeout.isTimedOut()) {
          throw new HttpError(504, "Web page fetch timed out");
        }
        throw new HttpError(502, "Failed to fetch web page");
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        await response.cancel().catch(() => undefined);
        if (hop >= MAX_REDIRECTS) {
          throw new HttpError(502, "Too many redirects");
        }
        const location = response.headers.get("location")?.trim();
        if (!location) {
          throw new HttpError(502, "Redirect response missing Location header");
        }
        let nextHref: string;
        try {
          nextHref = new URL(location, currentUrl).href;
        } catch {
          throw new HttpError(400, "Invalid redirect target URL");
        }
        currentUrl = assertPublicWebUrl(nextHref);
        continue;
      }

      break;
    }

    if (!response) {
      throw new HttpError(502, "Failed to fetch web page");
    }

    if (!response.ok) {
      await response.cancel().catch(() => undefined);
      throw new HttpError(502, `Upstream returned HTTP ${response.status}`);
    }

    const rawContentType = response.headers.get("content-type") ?? "";
    mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!isAllowedContentType(mediaType)) {
      await response.cancel().catch(() => undefined);
      const safeMediaType = redactVoiceWebText(mediaType || "unknown").slice(0, 64);
      throw new HttpError(415, `Unsupported content type: ${safeMediaType}`);
    }

    const bodyResult = await readBoundedBody(response, maxBytes, timeout.controller.signal, timeout.isTimedOut);
    rawBody = bodyResult.text;
    byteTruncated = bodyResult.truncated;
  } finally {
    timeout.cleanup();
  }

  let title: string | undefined;
  let content: string;
  if (mediaType === "text/html" || mediaType === "application/xhtml+xml") {
    const extracted = extractTextFromHtml(rawBody);
    title = extracted.title;
    content = extracted.content;
  } else {
    content = normalizePlainText(rawBody);
  }

  let truncated = byteTruncated;
  if (content.length > maxChars) {
    content = content.slice(0, maxChars).trimEnd();
    truncated = true;
  }

  return {
    url: currentUrl.href,
    ...(title ? { title } : {}),
    contentType: mediaType,
    content,
    truncated,
  };
}
