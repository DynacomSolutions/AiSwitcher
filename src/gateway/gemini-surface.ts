import { googleError, parseGeminiListPath, parseInteractionsPath, parsePublicCall } from "./gemini-wire.ts";

/**
 * The fixed Gemini vendor API surface of a gateway app (owner decision, 30 Nov 2026: "Most shit should be PROXIED so Gemini should
 * work fine"; Gemini model API traffic uses the AIS base URL, everything else goes direct, no generic proxy).
 *
 * ONE table, `SURFACE`, decides every request path of a Gemini app. Each row is one family: its route, the upstream method and how
 * the gateway enforces it. The first row that matches wins, so a request that no row matches is denied (default deny, family
 * `unknown`). Moving a family between PASS and REFUSE is a change to its row plus its test.
 *
 * - `pass`: the gateway forwards the call to the one Code Assist host (`GEMINI_DAILY_BASE`), with the selected member's token and
 *   project, through the model path (app auth, member pick, live model bound, quota and failover, usage).
 * - `refuse`: the gateway answers 403 with a Google-shaped error that names the family, a reason slug and a sentence, and makes no
 *   upstream call.
 * - no row matches: 404, family `unknown`, the same body.
 *
 * The same table prints as the docs table (`surfaceTableMarkdown`); a test keeps `docs/agents/gateway.md` in step with it.
 */

/** What a row does with a request. */
export type SurfaceVerdict = "pass" | "refuse";

/** How a passed route is served: `list` (the live pool list), `model-call` (public model method), `interactions` (native Interactions API create call, Ultra route only), `code-assist` (a Code Assist method as agy sends it), `live` (WebSocket-to-gRPC bridge). */
export type SurfaceKind = "list" | "model-call" | "interactions" | "code-assist" | "live";

export interface SurfaceRow {
  /** Short family name (also the `family` of a refusal). */
  family: string;
  verdict: SurfaceVerdict;
  api: "public" | "code-assist";
  /** HTTP method, or `*` for any. */
  http: string;
  /** The route as the docs show it. */
  route: string;
  /** Route shape: the collection, one item, a `:verb` call, a deeper path, or any of them. */
  shape: "collection" | "item" | "verb" | "deep" | "any";
  /** Collection name (public API), compared in lower case. */
  collection?: string;
  /** Verb after the colon. Pass rows compare exactly; refuse rows compare in lower case. */
  verb?: string;
  /** Public version prefixes this row accepts. The empty string is "no prefix". */
  versions?: readonly string[];
  /** A segment that may sit deeper in the path (after the item), compared in lower case. */
  has?: string;
  /** Pass rows: how the route is served. */
  kind?: SurfaceKind;
  /** The Code Assist method the gateway calls (`-` for none). */
  upstream: string;
  /** What the gateway enforces. */
  enforcement: string;
  /** Refuse rows. */
  slug?: string;
  reason?: string;
}

const PUBLIC_V = ["v1", "v1beta"] as const;
const LIST_V = ["", "v1", "v1beta"] as const;

const STORED = "The gateway cannot tie a stored resource to an app owner, so apps cannot create or read it.";
const ENFORCED_MODEL = "app token, member pick, live model bound, quota and failover, usage";

/** The surface. Order matters: the first match wins, so a refuse row before a pass row is a deliberate narrowing. */
export const SURFACE: readonly SurfaceRow[] = [
  // PASS: the public v1beta model methods.
  { family: "generate", verdict: "pass", api: "public", http: "POST", route: "/{v1|v1beta}/models/{model}:generateContent", shape: "verb", collection: "models", verb: "generateContent", versions: PUBLIC_V, kind: "model-call", upstream: "generateContent", enforcement: `${ENFORCED_MODEL}; body wrapped in the Cloud Code envelope with the member project; labels dropped` },
  { family: "stream", verdict: "pass", api: "public", http: "POST", route: "/{v1|v1beta}/models/{model}:streamGenerateContent", shape: "verb", collection: "models", verb: "streamGenerateContent", versions: PUBLIC_V, kind: "model-call", upstream: "streamGenerateContent?alt=sse", enforcement: `${ENFORCED_MODEL}; upstream is always SSE, the client gets SSE (alt=sse) or a JSON array`, },
  { family: "count", verdict: "pass", api: "public", http: "POST", route: "/{v1|v1beta}/models/{model}:countTokens", shape: "verb", collection: "models", verb: "countTokens", versions: PUBLIC_V, kind: "model-call", upstream: "countTokens", enforcement: "app token, member pick, live model bound; no usage tokens counted; no project in the envelope (contract table)" },
  { family: "interactions", verdict: "pass", api: "public", http: "POST", route: "/{v1|v1beta}/interactions", shape: "collection", collection: "interactions", versions: PUBLIC_V, kind: "interactions", upstream: "interactions:createPerUserQuota", enforcement: `${ENFORCED_MODEL}; google-ai-plan members only (others get 501); body forwarded unchanged, SSE or JSON streamed back unchanged; no sub-path` },
  { family: "models", verdict: "pass", api: "public", http: "GET", route: "/{v1|v1beta}/models and /models (query pageSize, pageToken ignored)", shape: "collection", collection: "models", versions: LIST_V, kind: "list", upstream: "fetchAvailableModels", enforcement: "app token; the live pool list, never a static list" },
  { family: "model", verdict: "pass", api: "public", http: "GET", route: "/{v1|v1beta}/models/{model} and /models/{model}", shape: "item", collection: "models", versions: LIST_V, kind: "list", upstream: "fetchAvailableModels", enforcement: "app token; cut from the live pool list" },
  { family: "live", verdict: "pass", api: "public", http: "GET", route: "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent", shape: "deep", collection: "ws", has: "google.ai.generativelanguage.v1beta.generativeservice.bidigeneratecontent", kind: "live", upstream: "BidiGenerateContent", enforcement: "app token, daily cap, app.models allowlist on setup.model, member pick and pre-setupComplete failover; WebSocket-to-gRPC bridge to aicode.googleapis.com" },
  { family: "live", verdict: "pass", api: "public", http: "GET", route: "/v1beta/live", shape: "collection", collection: "live", versions: ["v1beta"], kind: "live", upstream: "BidiGenerateContent", enforcement: "app token, daily cap, app.models allowlist on setup.model, member pick and pre-setupComplete failover; WebSocket-to-gRPC bridge to aicode.googleapis.com" },

  // REFUSE on Code Assist: the account writes that are not in the normal path of agy. Everything else on /v1internal keeps the behaviour of main (below).
  { family: "account", verdict: "refuse", api: "code-assist", http: "*", route: "/v1internal:onboardUser", shape: "verb", verb: "onboardUser", upstream: "-", enforcement: "refused 403", slug: "account_change", reason: "This call changes the member account, so an app cannot make it." },
  { family: "account", verdict: "refuse", api: "code-assist", http: "*", route: "/v1internal:setCodeAssistGlobalUserSetting", shape: "verb", verb: "setCodeAssistGlobalUserSetting", upstream: "-", enforcement: "refused 403", slug: "account_change", reason: "This call changes the member account settings, so an app cannot make it." },

  // PASS: Code Assist methods (agy, Gemini CLI). Every /v1internal:<method> that main passes still passes, except the refused rows above.
  { family: "ca-generate", verdict: "pass", api: "code-assist", http: "POST", route: "/v1internal:generateContent", shape: "verb", verb: "generateContent", kind: "code-assist", upstream: "generateContent", enforcement: "app token, member pick, quota and failover, usage; member project put in the envelope; no live model bound (agy uses tab, command and image models here)" },
  { family: "ca-stream", verdict: "pass", api: "code-assist", http: "POST", route: "/v1internal:streamGenerateContent", shape: "verb", verb: "streamGenerateContent", kind: "code-assist", upstream: "streamGenerateContent", enforcement: "app token, member pick, quota and failover, usage; member project put in the envelope; no live model bound (agy uses tab, command and image models here)" },
  { family: "ca-count", verdict: "pass", api: "code-assist", http: "POST", route: "/v1internal:countTokens", shape: "verb", verb: "countTokens", kind: "code-assist", upstream: "countTokens", enforcement: "app token, member pick; member project put in the envelope; no live model bound" },
  { family: "ca-models", verdict: "pass", api: "code-assist", http: "POST", route: "/v1internal:fetchAvailableModels", shape: "verb", verb: "fetchAvailableModels", kind: "code-assist", upstream: "fetchAvailableModels", enforcement: "app token, member pick; read; no model bound" },
  { family: "ca-load", verdict: "pass", api: "code-assist", http: "POST", route: "/v1internal:loadCodeAssist", shape: "verb", verb: "loadCodeAssist", kind: "code-assist", upstream: "loadCodeAssist", enforcement: "app token, member pick; read; no model bound" },
  { family: "ca-quota", verdict: "pass", api: "code-assist", http: "POST", route: "/v1internal:retrieveUserQuota", shape: "verb", verb: "retrieveUserQuota", kind: "code-assist", upstream: "retrieveUserQuota", enforcement: "app token, member pick; read; no model bound" },
  { family: "ca-quota-summary", verdict: "pass", api: "code-assist", http: "POST", route: "/v1internal:retrieveUserQuotaSummary", shape: "verb", verb: "retrieveUserQuotaSummary", kind: "code-assist", upstream: "retrieveUserQuotaSummary", enforcement: "app token, member pick; read (agy 1.5.20 capture, session start); no model bound" },
  { family: "ca-admin", verdict: "pass", api: "code-assist", http: "POST", route: "/v1internal:fetchAdminControls", shape: "verb", verb: "fetchAdminControls", kind: "code-assist", upstream: "fetchAdminControls", enforcement: "app token, member pick; read (agy 1.5.20 capture, session start); no model bound" },
  { family: "ca-experiments", verdict: "pass", api: "code-assist", http: "POST", route: "/v1internal:listExperiments", shape: "verb", verb: "listExperiments", kind: "code-assist", upstream: "listExperiments", enforcement: "app token, member pick; read (agy 1.5.20 capture, session start); no model bound" },
  { family: "ca-user-info", verdict: "pass", api: "code-assist", http: "POST", route: "/v1internal:fetchUserInfo", shape: "verb", verb: "fetchUserInfo", kind: "code-assist", upstream: "fetchUserInfo", enforcement: "app token, member pick; read (agy 1.5.20 capture, session start); no model bound" },

  { family: "ca-other", verdict: "pass", api: "code-assist", http: "POST", route: "/v1internal:<any other method>", shape: "verb", kind: "code-assist", upstream: "same method", enforcement: "as on main: forwarded unchanged with the member token and project, member pick and quota; no local answer. Includes writeTrajectoryAcls, recordCodeAssistMetrics and embedContent. The agy path inventory of the fixture owner confirms the list of refused methods" },

  // REFUSE: stored resources that have no app owner.
  { family: "files", verdict: "refuse", api: "public", http: "*", route: "/{version}/files/..., /upload/{version}/files", shape: "any", collection: "files", upstream: "-", enforcement: "refused 403", slug: "stored_resource_files", reason: STORED },
  { family: "cachedContents", verdict: "refuse", api: "public", http: "*", route: "/{version}/cachedContents/...", shape: "any", collection: "cachedcontents", upstream: "-", enforcement: "refused 403; a request body that names cachedContent is refused too", slug: "stored_resource_cached_contents", reason: STORED },
  { family: "batches", verdict: "refuse", api: "public", http: "*", route: "/{version}/batches/..., models/{model}:batchGenerateContent", shape: "any", collection: "batches", upstream: "-", enforcement: "refused 403", slug: "stored_resource_batches", reason: STORED },
  { family: "batches", verdict: "refuse", api: "public", http: "*", route: "/{version}/models/{model}:batchGenerateContent", shape: "verb", verb: "batchGenerateContent", upstream: "-", enforcement: "refused 403", slug: "stored_resource_batches", reason: STORED },
  { family: "tunedModels", verdict: "refuse", api: "public", http: "*", route: "/{version}/tunedModels/...", shape: "any", collection: "tunedmodels", upstream: "-", enforcement: "refused 403", slug: "stored_resource_tuned_models", reason: STORED },
  { family: "corpora", verdict: "refuse", api: "public", http: "*", route: "/{version}/corpora/..., /{version}/fileSearchStores/...", shape: "any", collection: "corpora", upstream: "-", enforcement: "refused 403", slug: "stored_resource_corpora", reason: STORED },
  { family: "corpora", verdict: "refuse", api: "public", http: "*", route: "/{version}/fileSearchStores/...", shape: "any", collection: "filesearchstores", upstream: "-", enforcement: "refused 403", slug: "stored_resource_corpora", reason: STORED },
  { family: "operations", verdict: "refuse", api: "public", http: "*", route: "/{version}/operations/..., /{version}/models/{model}/operations/...", shape: "any", collection: "operations", upstream: "-", enforcement: "refused 403", slug: "long_running_operations", reason: "A long-running operation is a stored resource with no app owner, so apps cannot poll or cancel it." },
  { family: "operations", verdict: "refuse", api: "public", http: "*", route: "/{version}/models/{model}/operations/...", shape: "deep", has: "operations", upstream: "-", enforcement: "refused 403", slug: "long_running_operations", reason: "A long-running operation is a stored resource with no app owner, so apps cannot poll or cancel it." },
  { family: "operations", verdict: "refuse", api: "code-assist", http: "*", route: "/v1internal/operations/...", shape: "any", collection: "operations", upstream: "-", enforcement: "refused 403", slug: "long_running_operations", reason: "A long-running operation is a stored resource with no app owner, so apps cannot poll or cancel it." },

  // REFUSE: calls that skip model or quota enforcement.
  { family: "embeddings", verdict: "refuse", api: "public", http: "*", route: "/{version}/models/{model}:embedContent, :batchEmbedContents, :asyncBatchEmbedContent", shape: "verb", verb: "embedContent", upstream: "-", enforcement: "refused 403 (Code Assist has no proved embedding method)", slug: "no_quota_path_embeddings", reason: "Code Assist has no embedding method with its own quota, so the gateway cannot enforce quota for it." },
  { family: "embeddings", verdict: "refuse", api: "public", http: "*", route: "(same)", shape: "verb", verb: "batchEmbedContents", upstream: "-", enforcement: "refused 403", slug: "no_quota_path_embeddings", reason: "Code Assist has no embedding method with its own quota, so the gateway cannot enforce quota for it." },
  { family: "embeddings", verdict: "refuse", api: "public", http: "*", route: "(same)", shape: "verb", verb: "asyncBatchEmbedContent", upstream: "-", enforcement: "refused 403", slug: "no_quota_path_embeddings", reason: "Code Assist has no embedding method with its own quota, so the gateway cannot enforce quota for it." },
  { family: "predict", verdict: "refuse", api: "public", http: "*", route: "/{version}/models/{model}:predict", shape: "verb", verb: "predict", upstream: "-", enforcement: "refused 403", slug: "no_quota_path_predict", reason: "Image and video generation (Imagen, Veo) has no Code Assist path with its own quota, so the gateway cannot enforce quota for it." },
  { family: "predict", verdict: "refuse", api: "public", http: "*", route: "/{version}/models/{model}:predictLongRunning", shape: "verb", verb: "predictLongRunning", upstream: "-", enforcement: "refused 403", slug: "no_quota_path_predict", reason: "Image and video generation (Imagen, Veo) has no Code Assist path with its own quota, so the gateway cannot enforce quota for it." },
];

/** True when `rest` is one of the two supported Gemini Live WebSocket endpoints. */
export function isGeminiLivePath(rest: string): boolean {
  const clean = rest.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  return clean === "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent" || clean === "/v1beta/live";
}

/** The segments of a path in the shape the table reads. */
interface Parsed {
  api: "public" | "code-assist";
  version: string;
  collection: string;
  /** The collection as the client spelled it (pass rows need the exact spelling). */
  rawCollection: string;
  shape: Exclude<SurfaceRow["shape"], "any">;
  verb: string | undefined;
  /** Lower-case segments after the item. */
  deeper: string[];
}

const VERSIONS = new Set(["v1", "v1beta", "v1alpha", "v1beta1", "v1alpha1", "v2", "v2beta"]);

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Reads a path (after the app name) into the table's terms. Undefined: nothing the table can name. */
export function parseSurfacePath(rest: string): Parsed | undefined {
  const m = /^\/v1internal:([A-Za-z][A-Za-z0-9]{0,63})\/?$/.exec(rest);
  if (m) return { api: "code-assist", version: "v1internal", collection: "", rawCollection: "", shape: "verb", verb: m[1] as string, deeper: [] };
  let segs = rest.split("/").filter((s) => s !== "").map(decode);
  if (segs.length === 0) return undefined;
  let api: Parsed["api"] = "public";
  let version = "";
  const first = (segs[0] as string).toLowerCase();
  if (first === "ws") return { api, version, collection: "ws", rawCollection: "ws", shape: "deep", verb: undefined, deeper: segs.slice(1).map((s) => s.toLowerCase()) };
  if (first === "upload") segs = segs.slice(1);
  if (segs.length === 0) return undefined;
  const head = (segs[0] as string).toLowerCase();
  if (head === "v1internal") {
    api = "code-assist";
    version = "v1internal";
    segs = segs.slice(1);
  } else if (VERSIONS.has(head)) {
    version = head;
    segs = segs.slice(1);
  }
  if (segs.length === 0) return undefined;
  const last = segs.length - 1;
  let verb: string | undefined;
  const colon = (segs[last] as string).lastIndexOf(":");
  if (colon >= 0) {
    verb = (segs[last] as string).slice(colon + 1);
    segs[last] = (segs[last] as string).slice(0, colon);
  }
  const rawCollection = segs[0] as string;
  const collection = rawCollection.toLowerCase();
  const deeper = segs.slice(2).map((s) => s.toLowerCase());
  const shape: Parsed["shape"] = deeper.length > 0 ? "deep" : verb !== undefined ? "verb" : segs.length === 1 ? "collection" : "item";
  return { api, version, collection, rawCollection, shape, verb, deeper };
}

function matches(row: SurfaceRow, p: Parsed, method: string): boolean {
  if (row.api !== p.api) return false;
  if (row.http !== "*" && row.http !== method) return false;
  if (row.shape !== "any" && row.shape !== p.shape) return false;
  if (row.collection !== undefined && (row.verdict === "pass" ? row.collection !== p.rawCollection : row.collection !== p.collection)) return false;
  if (row.has !== undefined && !p.deeper.includes(row.has)) return false;
  if (row.verb !== undefined) {
    if (p.verb === undefined) return false;
    if (row.verdict === "pass" ? row.verb !== p.verb : row.verb.toLowerCase() !== p.verb.toLowerCase()) return false;
  }
  if (row.versions !== undefined && !row.versions.includes(p.version)) return false;
  return true;
}

/** What the table says about one request. */
export type SurfaceDecision =
  | { verdict: "pass"; row: SurfaceRow }
  | { verdict: "refuse"; status: 403 | 404; family: string; slug: string; reason: string };

const UNKNOWN: SurfaceDecision = { verdict: "refuse", status: 404, family: "unknown", slug: "unknown_path", reason: "This path is not part of the Gemini surface that the gateway serves." };

/** The decision for a request: the first matching row, else default deny (`unknown`, 404). Public rows match only the exact spelling. */
export function classifySurface(method: string, rest: string): SurfaceDecision {
  const p = parseSurfacePath(rest);
  if (!p) return UNKNOWN;
  const m = method.toUpperCase();
  for (const row of SURFACE) {
    if (!matches(row, p, m)) continue;
    if (row.verdict === "pass") {
      // The table and the parsers of the adapter must agree: a pass row that its own parser would not read is not a pass (default deny).
      if (row.kind === "model-call" && parsePublicCall(rest) === undefined) return UNKNOWN;
      if (row.kind === "interactions" && !parseInteractionsPath(rest)) return UNKNOWN;
      if (row.kind === "list" && parseGeminiListPath(rest) === undefined) return UNKNOWN;
      if (row.kind === "live" && !isGeminiLivePath(rest)) return UNKNOWN;
      return { verdict: "pass", row };
    }
    return { verdict: "refuse", status: 403, family: row.family, slug: row.slug as string, reason: row.reason as string };
  }
  // A refused family answers 403 whatever the HTTP method or the verb spelling: the collection or verb says what it is.
  return UNKNOWN;
}

/** The refused families with their reasons, for the docs and the tests. */
export function refusedFamilies(): Array<{ family: string; slug: string; reason: string }> {
  const seen = new Map<string, { family: string; slug: string; reason: string }>();
  for (const r of SURFACE) if (r.verdict === "refuse" && !seen.has(r.family)) seen.set(r.family, { family: r.family, slug: r.slug as string, reason: r.reason as string });
  return [...seen.values()];
}

// --- Sanitised path ------------------------------------------------------------------------------------------------------------

const KEEP_SEGMENTS: ReadonlyMap<string, string> = new Map(
  ["v1", "v1beta", "v1alpha", "v1beta1", "v1alpha1", "v1internal", "upload", "ws", "live", "models", "files", "cachedContents", "batches", "tunedModels", "corpora", "fileSearchStores", "documents", "operations", "permissions", "generatedFiles"].map((s) => [s.toLowerCase(), s]),
);
const KEEP_VERBS: ReadonlyMap<string, string> = new Map(
  ["generateContent", "streamGenerateContent", "countTokens", "embedContent", "batchEmbedContents", "asyncBatchEmbedContent", "batchGenerateContent", "predict", "predictLongRunning", "fetchAvailableModels", "loadCodeAssist", "retrieveUserQuota", "retrieveUserQuotaSummary", "fetchAdminControls", "listExperiments", "fetchUserInfo", "onboardUser", "setCodeAssistGlobalUserSetting", "getCodeAssistGlobalUserSetting", "writeTrajectoryAcls", "recordCodeAssistMetrics", "cancel", "transferOwnership", "generateAnswer", "generateMessage", "generateText", "query", "countTextTokens", "countMessageTokens", "embedText", "batchEmbedText", "get", "list", "create", "delete", "patch", "register", "download"].map((s) => [s.toLowerCase(), s]),
);

/**
 * A request path with every free part replaced: only the fixed words of the surface (versions, collections, methods) survive. Resource
 * ids, model ids, file names, project ids, emails and tokens become `{id}` (or `{method}` after a colon). The query string is never
 * part of the input. At most eight segments are kept.
 */
export function sanitiseSurfacePath(rest: string): string {
  const out: string[] = [];
  for (const raw of rest.split("/").filter((s) => s !== "").slice(0, 8)) {
    const colon = raw.lastIndexOf(":");
    const name = colon >= 0 ? raw.slice(0, colon) : raw;
    const verb = colon >= 0 ? raw.slice(colon + 1) : undefined;
    const keptName = KEEP_SEGMENTS.get(decode(name).toLowerCase()) ?? "{id}";
    const keptVerb = verb === undefined ? "" : `:${KEEP_VERBS.get(decode(verb).toLowerCase()) ?? "{method}"}`;
    out.push(`${keptName}${keptVerb}`);
  }
  return `/${out.join("/")}`;
}

/** The Google-shaped refusal answer: status 403 (a known family) or 404 (`unknown`), with the family, slug, reason and sanitised path in the body. */
export interface SurfaceRefusal {
  status: 403 | 404;
  family: string;
  slug: string;
  reason: string;
}

/** The body of a refusal. `appName` and the sanitised path are the only request parts it holds. */
export function refusalBody(refusal: SurfaceRefusal, httpMethod: string, appName: string, rest: string): { error: Record<string, unknown> } {
  const path = `/${appName}${sanitiseSurfacePath(rest)}`;
  const method = /^[A-Z]{3,7}$/.test(httpMethod.toUpperCase()) ? httpMethod.toUpperCase() : "?";
  const message = `AIS gateway: refused (family ${refusal.family}, reason ${refusal.slug}). ${refusal.reason} Request: ${method} ${path}`;
  const base = googleError(refusal.status, message, refusal.slug).error;
  const details = Array.isArray(base.details) ? (base.details as Array<Record<string, unknown>>) : [];
  const first = details[0] ?? { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: refusal.slug };
  return { error: { ...base, details: [{ ...first, metadata: { family: refusal.family, slug: refusal.slug, method, path } }] } };
}

// --- Docs table ----------------------------------------------------------------------------------------------------------------

/** The surface as a Markdown table (family, method, route, upstream method, enforcement). The docs and the PR copy this text. */
export function surfaceTableMarkdown(): string {
  const cell = (s: string): string => s.replace(/\|/g, "\\|");
  const lines = ["| Verdict | Family | Method | Route | Upstream method | Enforcement |", "| --- | --- | --- | --- | --- | --- |"];
  for (const r of SURFACE) {
    lines.push(`| ${r.verdict.toUpperCase()} | ${cell(r.family)} | ${r.http === "*" ? "any" : r.http} | \`${cell(r.route)}\` | ${r.upstream === "-" ? "-" : `\`${cell(r.upstream)}\``} | ${cell(r.verdict === "refuse" ? `403 \`${r.slug}\`: ${r.reason}` : r.enforcement)} |`);
  }
  lines.push("| REFUSE | unknown | any | any other path or method | - | 404 `unknown_path`: default deny |");
  return lines.join("\n");
}
