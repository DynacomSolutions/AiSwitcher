import { createHash } from "node:crypto";
import type { GatewayDeps } from "./app.ts";
import { stripHopByHop, upstreamHeaders } from "./app.ts";
import { bannedGatewayModel } from "./banned-models.ts";
import { resolveModelDisplayLabel } from "../identities/model-display-label.ts";
import { GatewayCredentialError } from "./credentials.ts";
import { GATEWAY_UPSTREAM_HEADER, providerError } from "./errors.ts";
import { SwrCache } from "./kv-cache.ts";
import { adapterFor } from "./providers/index.ts";
import { codexListClientVersion } from "./providers/codex.ts";
import type { ProviderAdapter, ProviderCredential } from "./providers/index.ts";
import {
  CODEX_MODELS_FRESH_MS,
  CODEX_MODELS_STALE_MS,
  MODELS_AGE_HEADER,
  MODELS_CACHE_EXEMPT,
  MODELS_CACHE_HEADER,
  MODELS_STALE_REASON_HEADER,
  MODELS_UPDATED_AT_HEADER,
  ModelsListCache,
  listCacheRequest,
} from "./models-cache.ts";
import { routeFor } from "./routes.ts";
import { partitionMembers } from "./select.ts";
import type { ApiStyle, GatewayApp } from "./types.ts";

/**
 * Model lists for an app, pool or pin. Pool members can be on different plans, so one member's list is not what the
 * pool can serve: a request for a model only some members have still succeeds, because the model path fails over to the
 * next member. A collection (`GET /models`) is therefore the union of every member's list; a single model
 * (`GET /models/<id>`) is answered by the first member that has it. A pin is a one-member pool and uses the same path.
 *
 * Union rules: entries are matched by `slug` (Codex) or `id` (Anthropic and OpenAI style); the entry with the widest
 * visibility wins ("list" beats anything else, anything beats "hide"), and all its other fields come from the member
 * that has that visibility. A member that fails or answers something that is not a model list is left out; when no
 * member answers with a list, the first member's own answer is passed through.
 */

/**
 * The upstream URL of a model-list read (proxied client calls, `models-check` and `listAppModels`) whose query is `search` (with its `?`, or "").
 * Codex rejects model-list calls without `client_version` (HTTP 400) and hides newer models for older CLI versions,
 * so Codex list reads always set `client_version` to `codexListClientVersion(env)` (default `"99.0.0"`).
 */
export function listUrl(provider: string, url: string, search = "", env: Record<string, string | undefined> = process.env): string {
  if (provider !== "codex") return url + search;
  const params = new URLSearchParams(search);
  params.set("client_version", codexListClientVersion(env));
  return `${url}?${params.toString()}`;
}

/** Request headers that would let the provider answer 304 (no body to merge). */
const CONDITIONAL = ["if-none-match", "if-modified-since"];

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

export interface PoolModelsInput {
  app: GatewayApp;
  deps: GatewayDeps;
  style: ApiStyle;
  /** Upstream URL including the query string. */
  url: string;
  incoming: Headers;
  signal: AbortSignal;
  /** true: `/models/<id>` (first member that has it); false: the collection (union). */
  single: boolean;
  /** The id of the one model asked for. Used by a provider whose single answer is cut from its list (Gemini). */
  modelId?: string;
  /** Called with visible model ids when a collection union succeeds. */
  onListed?: (ids: Set<string>) => void;
}

interface MemberAnswer {
  name: string;
  res?: Response;
  json?: unknown;
  /** The member had no usable login. */
  credErr?: GatewayCredentialError;
}

export interface ModelsCandidateTrace {
  candidate: string;
  stage: "selector" | "credential" | "upstream" | "parse" | "ok";
  outcome: string;
  status?: number;
}

/** True when a credential error proves the login itself is unusable (not a transient refresh/network error). */
function isUnusableLoginError(err: GatewayCredentialError): boolean {
  return err.loggedOut || err.code === "no-credential" || err.code === "retired" || err.code === "unknown-identity" || err.code === "unmanaged-login";
}

/** The answer when no member gave one and every tried member failed on its login: unusable login wins (401 no_eligible_login) over transient (502 credential_unavailable). */
function credentialFailure(style: ApiStyle, answers: MemberAnswer[]): { res: Response; outcome: "no_eligible_login" | "credential_unavailable" } | undefined {
  if (answers.length === 0 || !answers.every((a) => a.credErr !== undefined)) return undefined;
  const unusable = answers.find((a) => a.credErr && isUnusableLoginError(a.credErr))?.credErr;
  if (unusable) {
    return {
      res: providerError(style, 401, unusable.clientMessage, "no_eligible_login"),
      outcome: "no_eligible_login",
    };
  }
  const err = answers[0]!.credErr!;
  return {
    res: providerError(style, 502, err.clientMessage, "credential_unavailable"),
    outcome: "credential_unavailable",
  };
}

interface CachedAppCatalogue {
  body: string;
  etag: string;
}

const isCachedAppCatalogue = (v: unknown): v is CachedAppCatalogue =>
  typeof v === "object" && v !== null && typeof (v as CachedAppCatalogue).body === "string" && typeof (v as CachedAppCatalogue).etag === "string";

/** Last-known merged collection catalogue per app (L1 + optional L2 KV), keyed by gateway store. */
const appCatalogues = new WeakMap<object, SwrCache<CachedAppCatalogue>>();
function appCatalogueCacheOf(deps: GatewayDeps): SwrCache<CachedAppCatalogue> {
  const key = deps.store ?? deps;
  let c = appCatalogues.get(key);
  if (!c) {
    c = new SwrCache<CachedAppCatalogue>({
      prefix: "app-models-last:",
      freshTtlMs: CODEX_MODELS_FRESH_MS,
      staleTtlMs: CODEX_MODELS_STALE_MS,
      kv: deps.kvCache,
      now: () => (deps.now ? deps.now().getTime() : Date.now()),
      validate: isCachedAppCatalogue,
    });
    appCatalogues.set(key, c);
  }
  return c;
}

function appCatalogueKey(app: GatewayApp, url: string, incoming: Headers): string | undefined {
  if (app.provider === "gemini") {
    const routeTag = app.target.kind === "pool" ? (app.target.route ?? "default") : `pin:${app.target.identity}`;
    return createHash("sha256").update([app.provider, app.name, routeTag, url].join("\u0000")).digest("hex").slice(0, 40);
  }
  const req = listCacheRequest(url, incoming);
  if (!req) return undefined;
  return createHash("sha256").update([app.provider, app.name, req.url, req.headerKey].join("\u0000")).digest("hex").slice(0, 40);
}

async function servePreservedCatalogue(
  deps: GatewayDeps,
  catKey: string | undefined,
  nowMs: number,
  staleReason: "no_eligible_login" | "upstream_error",
): Promise<{ res: Response; ageSeconds: number } | undefined> {
  if (!catKey) return undefined;
  const env = await appCatalogueCacheOf(deps).readCachedEnvelope(catKey, nowMs);
  if (!env) return undefined;
  let body = env.value.body;
  let etag = env.value.etag;
  try {
    const parsed: unknown = JSON.parse(body);
    const filtered = filterBannedModelList(parsed);
    if (filtered !== parsed) {
      const shape = listOf(filtered);
      if (!shape || shape.entries.length === 0) return undefined;
      body = JSON.stringify(filtered);
      etag = `W/"${new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 32)}"`;
    }
  } catch {
    return undefined;
  }
  const ageSeconds = Math.max(0, Math.floor((nowMs - env.updatedAt) / 1000));
  const headers = new Headers({
    "content-type": "application/json",
    etag,
    age: String(ageSeconds),
    [MODELS_CACHE_HEADER]: "stale",
    [MODELS_AGE_HEADER]: String(ageSeconds),
    [MODELS_UPDATED_AT_HEADER]: new Date(env.updatedAt).toISOString(),
    [MODELS_STALE_REASON_HEADER]: staleReason,
  });
  return { res: new Response(body, { status: 200, headers }), ageSeconds };
}

function candidateTrace(a: MemberAnswer, single: boolean): ModelsCandidateTrace {
  if (a.credErr) return { candidate: a.name, stage: "credential", outcome: a.credErr.code };
  if (!a.res) return { candidate: a.name, stage: "upstream", outcome: "unreachable" };
  if (!a.res.ok) return { candidate: a.name, stage: "upstream", outcome: "http_error", status: a.res.status };
  if (!single && listOf(a.json) === undefined) return { candidate: a.name, stage: "parse", outcome: "invalid_body", status: a.res.status };
  const cacheState = a.res.headers.get(MODELS_CACHE_HEADER) === "stale" ? "stale" : "fresh";
  return { candidate: a.name, stage: "ok", outcome: cacheState, status: a.res.status };
}

/**
 * The Gemini list entries carry `aisQuota` (the model's quota, for the console only). A client never sees it: this removes it from an
 * entry or from a whole list before the answer leaves the gateway.
 */
export function withoutAisQuota<T>(value: T): T {
  const strip = (e: unknown): unknown => {
    if (typeof e !== "object" || e === null || Array.isArray(e) || !("aisQuota" in e)) return e;
    const { aisQuota: _drop, ...rest } = e as Record<string, unknown>;
    return rest;
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const o = value as Record<string, unknown>;
  const out: Record<string, unknown> = { ...(strip(o) as Record<string, unknown>) };
  for (const key of ["models", "data"]) if (Array.isArray(out[key])) out[key] = (out[key] as unknown[]).map(strip);
  return out as T;
}

/**
 * Ensures every model entry in a gateway list or single-model response carries a clean human-readable display label.
 * - Gemini (`style === "gemini"` or entries named `models/<id>`): populates `displayName`.
 * - All other providers (`claude`, `codex`, `grok`, `kimi`, `zai`, `opencode`, `subq`, `localllm`, `basalt`, `bedrock`, `grokbuild`): populates `display_name`.
 * Already human-readable upstream labels are preserved; missing or raw-slug labels are normalised from the model ID.
 */
export function ensureModelEntryDisplayLabel(entry: unknown, style: ApiStyle): unknown {
  if (!isObj(entry)) return entry;
  const id = entryName(entry);
  if (id === undefined) return entry;
  const isGeminiEntry = style === "gemini" || (typeof entry.name === "string" && entry.name.startsWith("models/"));
  const strOrUndef = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);
  const label = isGeminiEntry
    ? resolveModelDisplayLabel(id, strOrUndef(entry.displayName), strOrUndef(entry.display_name))
    : resolveModelDisplayLabel(id, strOrUndef(entry.display_name), strOrUndef(entry.displayName), strOrUndef(entry.name));
  if (isGeminiEntry) {
    if (entry.displayName === label) return entry;
    return { ...entry, displayName: label };
  }
  if (entry.display_name === label) return entry;
  return { ...entry, display_name: label };
}

/** Removes banned gateway models from a model-list body (`data[]`, `models[]`, or `items[]`). */
export function filterBannedModelList<T>(body: T): T {
  const shape = listOf(body);
  if (!isObj(body) || !shape) return body;
  const entries = shape.entries.filter((e) => bannedGatewayModel(entryName(e)) === undefined);
  if (entries.length === shape.entries.length) return body;
  const out: Json = { ...body, [shape.key]: entries };
  if (shape.key === "data" && ("first_id" in body || "last_id" in body)) {
    const ids = entries.map(entryName).filter((n): n is string => n !== undefined);
    if ("first_id" in body) out.first_id = ids[0] ?? null;
    if ("last_id" in body) out.last_id = ids[ids.length - 1] ?? null;
  }
  return out as T;
}

/** Applies `ensureModelEntryDisplayLabel` to every entry in a model-list body (`data[]`, `models[]`, or `items[]`). */
export function ensureModelListDisplayLabels<T>(body: T, style: ApiStyle): T {
  const shape = listOf(body);
  if (!isObj(body) || !shape) return body;
  const entries = shape.entries.map((e) => ensureModelEntryDisplayLabel(e, style));
  return { ...body, [shape.key]: entries } as T;
}

/** One list cache for each provider and gateway (keyed by store so per-request shallow copies of deps share it). */
const listCaches = new WeakMap<object, Map<string, ModelsListCache>>();
function listCacheOf(deps: GatewayDeps, provider: string): ModelsListCache {
  const key = deps.store ?? deps;
  let m = listCaches.get(key);
  if (!m) listCaches.set(key, (m = new Map()));
  let c = m.get(provider);
  if (!c) {
    const note = (e: "hit" | "stale" | "upstream" | "upstream_error"): void => (provider === "codex" ? deps.metrics?.codexModelsCache?.(e) : deps.metrics?.modelsListCache?.(provider, e));
    c = new ModelsListCache(provider, deps.kvCache, note, deps.log ?? ((l) => console.info(l)), () => (deps.now ? deps.now().getTime() : Date.now()));
    m.set(provider, c);
  }
  return c;
}

/**
 * Returns the cached advertised model ids for `identity` on `provider`, or undefined when no list has been cached yet.
 * Callers use this as a routing hint only: a cold or empty cache must never block a request.
 */
export function cachedMemberModels(deps: Partial<Pick<GatewayDeps, "store">>, provider: string, identity: string): ReadonlySet<string> | undefined {
  return listCaches.get(deps.store ?? deps)?.get(provider)?.modelsFor(identity);
}

export async function poolModels(input: PoolModelsInput): Promise<Response> {
  const { app, deps, style, url, signal } = input;
  if (input.single && bannedGatewayModel(input.modelId) !== undefined) {
    return providerError(style, 404, "no pool member offers this model", "model_not_found");
  }
  const nowMs = deps.now ? deps.now().getTime() : Date.now();
  const incoming = new Headers(input.incoming);
  for (const h of CONDITIONAL) incoming.delete(h);
  const catKey = !input.single ? appCatalogueKey(app, url, incoming) : undefined;
  const noteStale = (): void => {
    if (app.provider === "codex") deps.metrics?.codexModelsCache?.("stale");
    else deps.metrics?.modelsListCache?.(app.provider, "stale");
  };
  const emitTrace = (
    outcome: string,
    counts: { configured: number; eligible: number; skipped: number },
    candidates: ModelsCandidateTrace[],
    ageSeconds?: number,
  ): void => {
    if (outcome === "ok" && counts.skipped === 0 && candidates.every((c) => c.stage === "ok")) return;
    try {
      deps.log?.(JSON.stringify({
        event: "models_list_outcome",
        app: app.name,
        provider: app.provider,
        target: app.target.kind,
        single: input.single,
        outcome,
        configured: counts.configured,
        eligible: counts.eligible,
        skipped: counts.skipped,
        ...(ageSeconds !== undefined ? { ageSeconds } : {}),
        candidates,
      }));
    } catch {
      // Observation must never affect model-list serving.
    }
  };

  let configured: string[];
  let names: string[];
  let skipped: string[];
  try {
    const part = await partitionMembers(app, deps);
    configured = part.configured;
    names = part.eligible;
    skipped = part.skipped;
  } catch {
    const preserved = await servePreservedCatalogue(deps, catKey, nowMs, "upstream_error");
    if (preserved) {
      noteStale();
      emitTrace("stale_upstream_error", { configured: 0, eligible: 0, skipped: 0 }, [], preserved.ageSeconds);
      return preserved.res;
    }
    emitTrace("member_lookup_failed", { configured: 0, eligible: 0, skipped: 0 }, []);
    return providerError(style, 502, "the model list could not be read from any pool member", "models_unavailable");
  }
  const skippedTraces: ModelsCandidateTrace[] = skipped.map((candidate) => ({ candidate, stage: "selector", outcome: "logged_out" }));
  const counts = { configured: configured.length, eligible: names.length, skipped: skipped.length };

  if (configured.length === 0) {
    const preserved = await servePreservedCatalogue(deps, catKey, nowMs, "no_eligible_login");
    if (preserved) {
      noteStale();
      emitTrace("stale_no_eligible_login", counts, skippedTraces, preserved.ageSeconds);
      return preserved.res;
    }
    emitTrace("no_eligible_login", counts, skippedTraces);
    return providerError(style, 502, `no eligible ${app.provider} login is configured for this app`, "no_eligible_login");
  }

  // Never retain or loop over logged-out/blocked/unusable pool members: when none are eligible,
  // serve the preserved last-known catalogue with explicit age if available, else return an honest no_eligible_login error.
  if (names.length === 0) {
    const preserved = await servePreservedCatalogue(deps, catKey, nowMs, "no_eligible_login");
    if (preserved) {
      noteStale();
      emitTrace("stale_no_eligible_login", counts, skippedTraces, preserved.ageSeconds);
      return preserved.res;
    }
    emitTrace("no_eligible_login", counts, skippedTraces);
    return providerError(
      style,
      401,
      `no eligible ${app.provider} login is available (all ${skipped.length} configured pool ${skipped.length === 1 ? "member is" : "members are"} logged out, blocked, or unusable); sign in again on the console Auth page`,
      "no_eligible_login",
    );
  }

  const adapter = adapterFor(app.provider);
  const cacheable = !input.single && !MODELS_CACHE_EXEMPT.includes(app.provider) ? listCacheRequest(url, incoming) : undefined;
  const ask = async (name: string): Promise<MemberAnswer> => {
    try {
      const cred = await deps.creds.get(app.provider, name);
      const special = adapter.listRequest?.(cred, url);
      // Every provider but Gemini: one read per account for every app and replica, stale list kept on an upstream error (models-cache.ts).
      // Public unauthenticated catalog lists (e.g. Google AI Ultra via models.dev) share one cached single-flight read across pool members.
      // The shared read is not tied to this request's signal.
      // Only the collection is cached: a single-model read (`/models/<id>`) goes live as before.
      // A read with a query or header value outside the cache's small key space goes live and is not stored (models-cache.ts, `listCacheRequest`).
      const res = !input.single && special?.omitAuth
        ? await listCacheOf(deps, `${app.provider}:public`).read("public", special.url, (s) => fetchMemberList(deps, adapter, cred, url, incoming, s), { headerKey: "", signal })
        : cacheable
          ? await listCacheOf(deps, app.provider).read(name, cacheable.url, (s) => fetchMemberList(deps, adapter, cred, cacheable.url, incoming, s), { headerKey: cacheable.headerKey, signal })
          : await fetchMemberList(deps, adapter, cred, url, incoming, signal);
      if (!res) return { name };
      if (!res.ok) return { name, res };
      const text = await res.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { name, res: new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers }), json };
    } catch (err) {
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      return err instanceof GatewayCredentialError ? { name, credErr: err } : { name };
    }
  };

  if (input.single) {
    let first: Response | undefined;
    let listed = false;
    const failed: MemberAnswer[] = [];
    for (const name of names) {
      const a = await ask(name);
      failed.push(a);
      if (a.res?.ok && adapter.mapList) {
        // The provider answers with its whole list: the one model is cut from it.
        const entry = listOf(a.json)?.entries.find((e) => entryName(e) === input.modelId);
        await a.res.body?.cancel().catch(() => undefined);
        if (entry !== undefined) {
          emitTrace("ok", counts, [...skippedTraces, ...failed.map((f) => candidateTrace(f, true))]);
          return new Response(JSON.stringify(ensureModelEntryDisplayLabel(withoutAisQuota(entry), style)), { status: 200, headers: { "content-type": "application/json", [GATEWAY_UPSTREAM_HEADER]: app.provider } });
        }
        listed = true;
        continue;
      }
      if (a.res?.ok) {
        if (isObj(a.json) && bannedGatewayModel(entryName(a.json)) !== undefined) {
          await a.res.body?.cancel().catch(() => undefined);
          listed = true;
          continue;
        }
        if (first) await first.body?.cancel().catch(() => undefined);
        emitTrace("ok", counts, [...skippedTraces, ...failed.map((f) => candidateTrace(f, true))]);
        if (isObj(a.json) && entryName(a.json) !== undefined) {
          const enriched = ensureModelEntryDisplayLabel(withoutAisQuota(a.json), style);
          const headers = new Headers(a.res.headers);
          headers.set(GATEWAY_UPSTREAM_HEADER, app.provider);
          stripHopByHop(headers);
          headers.delete("content-encoding");
          headers.delete("content-length");
          headers.set("content-type", "application/json");
          return new Response(JSON.stringify(enriched), { status: a.res.status, statusText: a.res.statusText, headers });
        }
        return passThrough(a.res, app.provider);
      }
      if (!first && a.res) first = a.res;
      else await a.res?.body?.cancel().catch(() => undefined);
    }
    const traces = [...skippedTraces, ...failed.map((f) => candidateTrace(f, true))];
    if (listed && !first) {
      emitTrace("model_not_found", counts, traces);
      return providerError(style, 404, "no pool member offers this model", "model_not_found");
    }
    if (first) {
      emitTrace("upstream_error", counts, traces);
      return passThrough(first, app.provider);
    }
    const credFail = credentialFailure(style, failed);
    if (credFail) {
      emitTrace(credFail.outcome, counts, traces);
      return credFail.res;
    }
    emitTrace("upstream_error", counts, traces);
    return providerError(style, 502, "no pool member answered the model list request", "upstream_unreachable");
  }

  const answers = await Promise.all(names.map(ask));
  const traces = [...skippedTraces, ...answers.map((a) => candidateTrace(a, false))];
  const lists = answers.filter((a) => a.res?.ok && listOf(a.json) !== undefined);
  if (lists.length === 0) {
    const first = answers.find((a) => a.res !== undefined)?.res;
    const credFail = first ? undefined : credentialFailure(style, answers);
    const staleReason: "no_eligible_login" | "upstream_error" = credFail?.outcome === "no_eligible_login" ? "no_eligible_login" : "upstream_error";
    const preserved = await servePreservedCatalogue(deps, catKey, nowMs, staleReason);
    if (preserved) {
      for (const a of answers) await a.res?.body?.cancel().catch(() => undefined);
      noteStale();
      emitTrace(`stale_${staleReason}`, counts, traces, preserved.ageSeconds);
      return preserved.res;
    }
    for (const a of answers) if (a.res && a.res !== first) await a.res.body?.cancel().catch(() => undefined);
    if (first) {
      emitTrace("upstream_error", counts, traces);
      return passThrough(first, app.provider);
    }
    if (credFail) {
      emitTrace(credFail.outcome, counts, traces);
      return credFail.res;
    }
    emitTrace("upstream_error", counts, traces);
    return providerError(style, 502, "no pool member answered the model list request", "upstream_unreachable");
  }
  for (const a of answers) if (!lists.includes(a)) await a.res?.body?.cancel().catch(() => undefined);
  const allStale = lists.every((a) => a.res?.headers.get(MODELS_CACHE_HEADER) === "stale");
  const merged = ensureModelListDisplayLabels(filterBannedModelList(withoutAisQuota(mergeModelLists(lists.map((a) => a.json)))), style);
  const shape = listOf(merged);
  if (!allStale && input.onListed && shape) {
    const ids = new Set<string>();
    for (const e of shape.entries) {
      const id = entryName(e);
      if (id !== undefined && visibilityRank(e) !== 0) ids.add(id);
    }
    if (ids.size > 0) input.onListed(ids);
  }
  const body = JSON.stringify(merged);
  // Codex keeps the list's ETag in its models cache: give the union its own, stable for the same content.
  const etag = `W/"${new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 32)}"`;
  const headers = new Headers({ "content-type": "application/json", etag });
  if (allStale) {
    const timestamps = lists
      .map((a) => Date.parse(a.res?.headers.get(MODELS_UPDATED_AT_HEADER) ?? ""))
      .filter((t) => Number.isFinite(t));
    const updatedAt = timestamps.length > 0 ? Math.max(...timestamps) : nowMs;
    const ageSeconds = Math.max(0, Math.floor((nowMs - updatedAt) / 1000));
    headers.set("age", String(ageSeconds));
    headers.set(MODELS_CACHE_HEADER, "stale");
    headers.set(MODELS_AGE_HEADER, String(ageSeconds));
    headers.set(MODELS_UPDATED_AT_HEADER, new Date(updatedAt).toISOString());
    headers.set(MODELS_STALE_REASON_HEADER, "upstream_error");
    emitTrace("stale_upstream_error", counts, traces, ageSeconds);
  } else {
    if (catKey && shape && shape.entries.length > 0) {
      appCatalogueCacheOf(deps).set(catKey, { body, etag }, nowMs);
    }
    headers.set(MODELS_CACHE_HEADER, "fresh");
    headers.set(MODELS_UPDATED_AT_HEADER, new Date(nowMs).toISOString());
    emitTrace("ok", counts, traces);
  }
  return new Response(body, { status: 200, headers });
}

/**
 * One member's model list answer. A provider with `listRequest` (Gemini) is asked in its own way, and a successful body is turned
 * into the client's own list shape (`mapList`); every other provider is a plain GET of `url`. Shared with the model list check.
 */
export async function fetchMemberList(deps: Pick<GatewayDeps, "fetch">, adapter: ProviderAdapter, cred: ProviderCredential, url: string, incoming: Headers, signal: AbortSignal): Promise<Response> {
  const special = adapter.listRequest?.(cred, url);
  if (!special) {
    const headers = upstreamHeaders(adapter, cred, incoming, url);
    return deps.fetch(url, { method: "GET", headers, signal, redirect: "manual" });
  }
  const headers = special.omitAuth ? new Headers(special.init.headers) : upstreamHeaders(adapter, cred, incoming, special.url);
  if (!special.omitAuth) {
    // The list call may carry its own headers (Gemini: the User-Agent of the model list).
    for (const [k, v] of new Headers(special.init.headers)) headers.set(k, v);
  }
  const res = await deps.fetch(special.url, { ...special.init, headers, signal, redirect: "manual" });
  if (!res.ok || !adapter.mapList) return res;
  const text = await res.text();
  let mapped: unknown;
  try {
    mapped = adapter.mapList(JSON.parse(text), cred);
  } catch {
    mapped = undefined;
  }
  if (mapped === undefined) return new Response(text.slice(0, 1024), { status: 502, headers: { "content-type": "application/json" } });
  return new Response(JSON.stringify(mapped), { status: 200, headers: { "content-type": "application/json" } });
}

/** Headers a provider needs on a model list when no client request supplies them. */
export const LIST_HEADERS: Record<ApiStyle, Record<string, string>> = { anthropic: { "anthropic-version": "2023-06-01" }, openai: {}, gemini: {}, cursor: {} };
/** Model name fields, most specific first. */
const NAME_FIELDS = ["display_name", "displayName", "name"] as const;

/**
 * The models an app can serve, as `{id, name}`: the union over a pool's members, or the one list of a pin.
 * It uses the same route and the same member lists as `GET /<app>/models`. Throws when no list could be read, so a caller can show a fixed notice.
 */
export async function listAppModels(app: GatewayApp, deps: GatewayDeps, signal: AbortSignal): Promise<Array<{ id: string; name: string; inputTokenLimit?: number; outputTokenLimit?: number }>> {
  const route = routeFor(app.provider, app.style, "GET", "/models");
  if (route?.kind !== "upstream" || route.models === undefined) throw new Error("this provider has no model list");
  const res = await poolModels({ app, deps, style: app.style, url: listUrl(app.provider, route.url), incoming: new Headers(LIST_HEADERS[app.style]), signal, single: false });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`model list failed with status ${res.status}`);
  }
  const shape = listOf(await res.json().catch(() => undefined));
  if (!shape) throw new Error("model list has no entries");
  const out: Array<{ id: string; name: string; inputTokenLimit?: number; outputTokenLimit?: number }> = [];
  const seen = new Set<string>();
  for (const e of shape.entries) {
    const id = entryName(e);
    if (id === undefined || seen.has(id) || visibilityRank(e) === 0) continue;
    seen.add(id);
    const strVal = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);
    const candidates = isObj(e) ? NAME_FIELDS.map((f) => strVal(e[f])) : [];
    const name = resolveModelDisplayLabel(id, ...candidates);
    // Gemini lists give the token limits of a model: kept when present, so a caller can plan with them.
    const limit = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);
    const inputTokenLimit = isObj(e) ? limit(e.inputTokenLimit) : undefined;
    const outputTokenLimit = isObj(e) ? limit(e.outputTokenLimit) : undefined;
    out.push({ id, name, ...(inputTokenLimit !== undefined ? { inputTokenLimit } : {}), ...(outputTokenLimit !== undefined ? { outputTokenLimit } : {}) });
  }
  return out;
}

function passThrough(res: Response, provider: string): Response {
  const headers = new Headers(res.headers);
  headers.set(GATEWAY_UPSTREAM_HEADER, provider);
  stripHopByHop(headers);
  if (headers.has("content-encoding")) {
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** The model array of a list body and the field that names an entry: Codex `{ models: [{ slug }] }`, Grok Build `{ items: [{ id }] }`, otherwise `{ data: [{ id }] }`. */
export function listOf(body: unknown): { key: "models" | "data" | "items"; entries: unknown[] } | undefined {
  if (!isObj(body)) return undefined;
  if (Array.isArray(body.models)) return { key: "models", entries: body.models };
  if (Array.isArray(body.data)) return { key: "data", entries: body.data };
  if (Array.isArray(body.items)) return { key: "items", entries: body.items };
  return undefined;
}

export function entryName(e: unknown): string | undefined {
  if (!isObj(e)) return undefined;
  // Gemini names an entry `models/<id>`.
  const n = typeof e.slug === "string" ? e.slug : typeof e.id === "string" ? e.id : typeof e.name === "string" && e.name.startsWith("models/") ? e.name.slice(7) : undefined;
  return n && n.length > 0 ? n : undefined;
}

/** "list" (or any explicit listing) beats no visibility field, which beats "hide". */
export function visibilityRank(e: unknown): number {
  const v = isObj(e) ? e.visibility : undefined;
  if (v === undefined || v === null) return 1;
  if (v === "hide" || v === "hidden" || v === "none") return 0;
  return 2;
}

/**
 * The union of several model-list bodies of the same provider. The first body supplies every top-level field; the
 * list is merged; Anthropic's `first_id`/`last_id` follow the merged list and `has_more` is true when any member had more.
 */
export function mergeModelLists(bodies: unknown[]): unknown {
  const first = bodies.find((b) => listOf(b) !== undefined);
  const shape = listOf(first);
  if (!isObj(first) || !shape) return first;
  const order: string[] = [];
  const unnamed: unknown[] = [];
  const best = new Map<string, unknown>();
  for (const b of bodies) {
    const l = listOf(b);
    if (!l || l.key !== shape.key) continue;
    for (const e of l.entries) {
      const name = entryName(e);
      if (name === undefined) {
        if (b === first) unnamed.push(e);
        continue;
      }
      const have = best.get(name);
      if (have === undefined) {
        order.push(name);
        best.set(name, e);
      } else if (visibilityRank(e) > visibilityRank(have)) best.set(name, e);
    }
  }
  let entries: unknown[] = [...order.map((n) => best.get(n)), ...unnamed];
  // Codex lists are ordered by `priority`; keep that order across members (stable, so equal priorities keep first-seen order).
  if (shape.key === "models" && entries.every((e) => isObj(e) && typeof e.priority === "number")) {
    entries = [...entries].sort((a, b) => ((a as Json).priority as number) - ((b as Json).priority as number));
  }
  const out: Json = { ...first, [shape.key]: entries };
  if (shape.key === "data" && ("first_id" in first || "last_id" in first || "has_more" in first)) {
    const ids = entries.map(entryName).filter((n): n is string => n !== undefined);
    if ("first_id" in first) out.first_id = ids[0] ?? null;
    if ("last_id" in first) out.last_id = ids[ids.length - 1] ?? null;
    if ("has_more" in first) out.has_more = bodies.some((b) => isObj(b) && b.has_more === true);
  }
  return out;
}
