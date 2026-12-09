import { isIP } from "node:net";
import { isClusterInternalHost } from "./t3-client.ts";
import { HttpError } from "./types.ts";

export type VoiceWebSearchCategory = "general" | "news";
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

export interface VoiceWebDeps {
  fetch?: typeof fetch;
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
const MAX_FETCH_BYTES = 1_048_576; // 1 MiB
const FETCH_TIMEOUT_MS = 12_000;
const MAX_REDIRECTS = 3;

const VALID_CATEGORIES = new Set<VoiceWebSearchCategory>(["general", "news"]);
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
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\b(?:sk|xai|ghp|gho|ghu|ghs|glpat|AIza|aisg?)[-_]?[A-Za-z0-9._-]{12,}\b/g, "[redacted]")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[redacted]");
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
      throw new HttpError(400, '"categories" must be "general" or "news"');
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
  let response: Response;
  try {
    response = await fetchImpl(target.href, {
      method: "GET",
      headers: {
        accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(deps.searchTimeoutMs ?? SEARCH_TIMEOUT_MS),
    });
  } catch {
    throw new HttpError(502, "Web search upstream unreachable");
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new HttpError(502, `Web search upstream returned HTTP ${response.status}`);
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new HttpError(502, "Web search upstream returned invalid JSON");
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
    const url = sanitizeResultUrl(rec.url);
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

async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    const rawText = await response.text();
    const encoded = new TextEncoder().encode(rawText);
    if (encoded.byteLength > maxBytes) {
      return {
        text: new TextDecoder("utf-8", { fatal: false }).decode(encoded.subarray(0, maxBytes)),
        truncated: true,
      };
    }
    return { text: rawText, truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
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
  } finally {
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
  const fetchImpl = deps.fetch ?? fetch;
  const signal = AbortSignal.timeout(deps.fetchTimeoutMs ?? FETCH_TIMEOUT_MS);

  let response: Response | undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    try {
      response = await fetchImpl(currentUrl.href, {
        method: "GET",
        headers: {
          accept: "text/html,application/xhtml+xml,text/plain,text/markdown,application/json,application/xml;q=0.9,*/*;q=0.1",
          "user-agent": "AIS-Voice-Research/1.0",
        },
        redirect: "manual",
        signal,
      });
    } catch {
      throw new HttpError(502, "Failed to fetch web page");
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => undefined);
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
    await response.body?.cancel().catch(() => undefined);
    throw new HttpError(502, `Upstream returned HTTP ${response.status}`);
  }

  const rawContentType = response.headers.get("content-type") ?? "";
  const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!isAllowedContentType(mediaType)) {
    await response.body?.cancel().catch(() => undefined);
    throw new HttpError(415, `Unsupported content type: ${mediaType || "unknown"}`);
  }

  const { text: rawBody, truncated: byteTruncated } = await readBoundedBody(response, maxBytes);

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
