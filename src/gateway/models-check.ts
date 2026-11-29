import { createHash } from "node:crypto";
import { ALI_MODELS } from "../identities/ali-auth.ts";
import type { GatewayDeps } from "./app.ts";
import { dayStartIct } from "./caps.ts";
import { GatewayCredentialError } from "./credentials.ts";
import { GEMINI_LIST_METHOD } from "./gemini-wire.ts";
import { modelQuotaRows, type GeminiModelQuotaRow } from "./gemini-wire.ts";
import { entryName, fetchMemberList, LIST_HEADERS, listOf, listUrl, mergeModelLists, poolModels, visibilityRank } from "./models-union.ts";
import { adapterFor } from "./providers/index.ts";
import { bounded } from "./refresh-guard.ts";
import { routeFor } from "./routes.ts";
import { allowedMembers } from "./select.ts";
import type { ApiStyle, GatewayApp, GatewayProvider } from "./types.ts";
import { redactLinks, redactText, summariseUpstreamError } from "./upstream-error.ts";

/**
 * Model list check: for every identity and pool, what the provider offers (upstream) against what each gateway app serves on
 * `GET /<app>/models`, with the result of each stage on the way. It is read-only and spends nothing: it calls model list endpoints only.
 *
 * The gateway side runs `poolModels`, the code that the real route runs, over the same member reads. Each (URL, login) pair is read
 * once per run, so the upstream column and the app columns see the same answer and one run never asks a provider twice.
 * Nothing here carries a token, a header or a login path: a login shows as a short fingerprint of its access token.
 */

export type ModelsStageId = "credential" | "upstream" | "parse" | "union" | "route";
export type ModelsErrorClass = "credential" | "unauthorised" | "forbidden" | "not_found" | "rate_limited" | "server_error" | "timeout" | "network" | "bad_body" | "other";

export interface ModelsStage {
  stage: ModelsStageId;
  ok: boolean;
  /** A fixed sentence or the provider's own redacted error text; never a secret. */
  detail: string;
  /** HTTP status of the request this stage made. */
  status?: number;
  errorClass?: ModelsErrorClass;
  /** Models after this stage. */
  count?: number;
}

/** One list and where it came from. `ok` is true when a list was parsed (an empty list is ok and says so in `count`). */
export interface ModelsList {
  ok: boolean;
  models: string[];
  stages: ModelsStage[];
  /** Gemini identity only: the quota of each model that has a `quotaInfo` (`remainingFraction`, `resetTime`), read from the same answer. */
  quota?: GeminiModelQuotaRow[];
}

export type ModelsVerdict = "match" | "diff" | "app_error" | "upstream_error" | "revoked";

export interface ModelsCheckApp {
  app: string;
  style: ApiStyle;
  state: "active" | "revoked";
  target: "pin" | "pool";
  /** What `GET /<app>/models` answers. */
  list: ModelsList;
  verdict: ModelsVerdict;
  /** Upstream models that the app does not list. */
  missing: string[];
  /** Models that the app lists and the provider does not offer. */
  extra: string[];
}

export interface ModelsCheckEntry {
  /** URL segment: `<provider>.<identity>` or `pool.<provider>`. An identity key has no dot, so the two forms never meet. */
  id: string;
  provider: GatewayProvider;
  kind: "identity" | "pool";
  name: string;
  members?: string[];
  /** Short fingerprint of the login's access token, when the login was found. */
  fingerprint?: string;
  upstream: ModelsList;
  apps: ModelsCheckApp[];
  /** Apps whose list differs or fails, plus one when the upstream read fails. */
  mismatches: number;
}

export interface ModelsCheckReport {
  generatedAt: string;
  entries: ModelsCheckEntry[];
}

export interface ModelsCheckFilter {
  provider?: GatewayProvider;
  /** An entry id (`<provider>.<identity>` or `pool.<provider>`). */
  id?: string;
}

export interface ModelsCheckInput {
  deps: GatewayDeps;
  apps: readonly GatewayApp[];
  /** The managed identities, as GET /limits lists them. */
  identities: ReadonlyArray<{ provider: GatewayProvider; identity: string }>;
  filter?: ModelsCheckFilter;
  /** Stops the run and makes it throw an `AbortError` (the gateway drain). A run that only runs out of time never throws: see `deadlineMs`. */
  signal?: AbortSignal;
  /** Longest the whole run may take (default 60 s). Reads that have not finished then show a `timeout` stage; the finished ones stay. */
  deadlineMs?: number;
  /** Longest one provider read may take (default 8 s). */
  readTimeoutMs?: number;
  /** Provider reads at once across the run (default 6). One login is never read twice at once. */
  concurrency?: number;
}

/** The style that an identity's own list is read in: what the provider speaks natively. */
const UPSTREAM_STYLE: Record<GatewayProvider, ApiStyle> = { claude: "anthropic", codex: "openai", kimi: "openai", zai: "openai", grok: "openai", opencode: "openai", ali: "anthropic", gemini: "gemini" };
const READ_TIMEOUT_MS = 8_000;
const RUN_DEADLINE_MS = 60_000;
const CAP_READ_MS = 3_000;
const READ_CONCURRENCY = 6;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MODEL_IDS = 500;

/** The entry id of an identity. */
export const identityEntryId = (provider: GatewayProvider, identity: string): string => `${provider}.${identity}`;
/** The entry id of the pool of a provider. */
export const poolEntryId = (provider: GatewayProvider): string => `pool.${provider}`;

class Gate {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active < this.max) this.active++;
    else await new Promise<void>((resolve) => this.queue.push(resolve));
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }
}

interface Snapshot {
  status: number;
  statusText: string;
  contentType: string | null;
  text: string;
  truncated: boolean;
}

/** A failed read: `class` says how it failed; no message from the transport is kept. */
class ReadError extends Error {
  constructor(readonly errorClass: "timeout" | "network") {
    super(errorClass);
  }
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/**
 * A `fetch` for one run: each (URL, authorisation) pair goes upstream once, with a timeout, behind a global gate and a
 * gate of one per login. Later callers get a copy of the same answer. Only GET is allowed, and the one POST that reads a Gemini
 * member's model list (a read, not a call that spends quota).
 */
function sharedFetch(inner: typeof fetch, opts: { timeoutMs: number; concurrency: number; signal?: AbortSignal; deadline: AbortSignal }): typeof fetch {
  const global = new Gate(opts.concurrency);
  const perLogin = new Map<string, Gate>();
  const memo = new Map<string, Promise<Snapshot>>();
  const read = async (url: string, init: RequestInit): Promise<Snapshot> => {
    const timeout = AbortSignal.timeout(opts.timeoutMs);
    const signal = AbortSignal.any([...(opts.signal ? [opts.signal] : []), opts.deadline, timeout]);
    try {
      if (signal.aborted) throw new Error("stopped before the request");
      const res = await inner(url, { ...init, signal, redirect: "manual" });
      const reader = res.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      let truncated = false;
      while (reader) {
        const r = await reader.read();
        if (r.done) break;
        chunks.push(r.value);
        size += r.value.length;
        if (size > MAX_BODY_BYTES) {
          truncated = true;
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const c of chunks) {
        bytes.set(c, at);
        at += c.length;
      }
      return { status: res.status, statusText: res.statusText, contentType: res.headers.get("content-type"), text: new TextDecoder().decode(bytes), truncated };
    } catch {
      if (opts.signal?.aborted) throw new DOMException("aborted", "AbortError");
      throw new ReadError(timeout.aborted || opts.deadline.aborted ? "timeout" : "network");
    }
  };
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET" && !(method === "POST" && url.includes(`:${GEMINI_LIST_METHOD}`))) throw new Error("the model list check only reads");
    const auth = new Headers(init?.headers).get("authorization") ?? new Headers(init?.headers).get("x-api-key") ?? "";
    const login = sha(auth);
    const key = `${sha(url)}:${login}:${method === "GET" ? "" : sha(String(init?.body ?? ""))}`;
    let hit = memo.get(key);
    if (!hit) {
      let gate = perLogin.get(login);
      if (!gate) perLogin.set(login, (gate = new Gate(1)));
      const mine = gate;
      hit = global.run(() => mine.run(() => read(url, init ?? {})));
      memo.set(key, hit);
    }
    const snap = await hit;
    const headers = new Headers(snap.contentType ? { "content-type": snap.contentType } : {});
    return new Response(snap.status === 204 || snap.status === 304 ? null : snap.text, { status: snap.status, statusText: snap.statusText, headers });
  }) as typeof fetch;
}

function classOfStatus(status: number): ModelsErrorClass {
  if (status === 401) return "unauthorised";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  return "other";
}

/** The ids of a parsed list: visible, named, unique, in list order. */
function idsOf(shape: { entries: unknown[] }): { ids: string[]; hidden: number; unnamed: number } {
  const ids: string[] = [];
  const seen = new Set<string>();
  let hidden = 0;
  let unnamed = 0;
  for (const e of shape.entries) {
    const id = entryName(e);
    if (id === undefined) {
      unnamed++;
      continue;
    }
    if (visibilityRank(e) === 0) {
      hidden++;
      continue;
    }
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return { ids: ids.slice(0, MAX_MODEL_IDS), hidden, unnamed };
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** A short cause for the page: the provider's own error text, with tokens, links, e-mail addresses and ids removed. */
function errorText(text: string): string {
  const s = summariseUpstreamError(new TextEncoder().encode(text.slice(0, 16_384)));
  if (!s) return "no error text";
  const joined = [s.type, s.code, s.message].filter((x): x is string => x !== undefined).join(": ");
  return redactText(redactLinks(joined.replace(UUID, "<id>")), 300);
}

/** One member's own list in one style. `json` stays in memory for the union; it is never part of the report. */
interface MemberRead {
  list: ModelsList;
  json?: unknown;
  fingerprint?: string;
}

const failStage = (stage: ModelsStageId, detail: string, extra: Partial<ModelsStage> = {}): ModelsStage => ({ stage, ok: false, detail, ...extra });

export async function runModelsCheck(input: ModelsCheckInput): Promise<ModelsCheckReport> {
  const { apps, filter } = input;
  // The whole-run deadline is not an abort of the caller: reads that it stops become `timeout` stages and the run still returns its report.
  const deadline = AbortSignal.timeout(input.deadlineMs ?? RUN_DEADLINE_MS);
  const memoFetch = sharedFetch(input.deps.fetch, { timeoutMs: input.readTimeoutMs ?? READ_TIMEOUT_MS, concurrency: input.concurrency ?? READ_CONCURRENCY, deadline, ...(input.signal ? { signal: input.signal } : {}) });
  const deps: GatewayDeps = { ...input.deps, fetch: memoFetch };
  const signal = input.signal ?? new AbortController().signal;
  const reads = new Map<string, Promise<MemberRead>>();

  const canon = async (provider: GatewayProvider, identity: string): Promise<string> => (await deps.canonical?.(provider, identity).catch(() => identity)) ?? identity;

  const readMember = (provider: GatewayProvider, member: string, style: ApiStyle): Promise<MemberRead> => {
    const key = `${provider}\n${member}\n${style}`;
    let hit = reads.get(key);
    if (!hit) reads.set(key, (hit = doRead(provider, member, style)));
    return hit;
  };

  async function doRead(provider: GatewayProvider, member: string, style: ApiStyle): Promise<MemberRead> {
    const stages: ModelsStage[] = [];
    const route = (() => {
      try {
        return routeFor(provider, style, "GET", "/models");
      } catch {
        return undefined;
      }
    })();
    if (route?.kind === "serve") {
      // ali: the provider has no list endpoint. The gateway serves the model list that AIS knows.
      const ids = ALI_MODELS.map((m) => m.id);
      stages.push({ stage: "upstream", ok: true, detail: "the provider has no model list endpoint; the gateway serves the AIS list", count: ids.length });
      return { list: { ok: true, models: ids, stages }, json: { data: ids.map((id) => ({ id })) } };
    }
    if (route?.kind !== "upstream" || route.models === undefined) {
      stages.push(failStage("route", `no model list route for ${provider} in the ${style} style`));
      return { list: { ok: false, models: [], stages } };
    }
    let cred;
    try {
      cred = await deps.creds.get(provider, member);
    } catch (err) {
      const detail = err instanceof GatewayCredentialError ? `no usable login (${err.code})` : "no usable login";
      stages.push(failStage("credential", detail, { errorClass: "credential" }));
      return { list: { ok: false, models: [], stages } };
    }
    const fingerprint = sha(cred.accessToken).slice(0, 12);
    stages.push({ stage: "credential", ok: true, detail: "login found" });
    let res: Response;
    try {
      res = await fetchMemberList(deps, adapterFor(provider), cred, listUrl(provider, route.url), new Headers(LIST_HEADERS[style]), signal);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      const cls = err instanceof ReadError ? err.errorClass : "network";
      stages.push(failStage("upstream", cls === "timeout" ? (deadline.aborted ? "the check ran out of time before the provider answered" : "the provider did not answer in time") : "the provider could not be reached", { errorClass: cls }));
      return { list: { ok: false, models: [], stages }, fingerprint };
    }
    const text = await res.text();
    if (!res.ok) {
      stages.push(failStage("upstream", errorText(text), { status: res.status, errorClass: classOfStatus(res.status) }));
      return { list: { ok: false, models: [], stages }, fingerprint };
    }
    stages.push({ stage: "upstream", ok: true, detail: "the provider answered", status: res.status });
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const shape = listOf(json);
    if (!shape) {
      stages.push(failStage("parse", "the answer is not a model list", { errorClass: "bad_body" }));
      return { list: { ok: false, models: [], stages }, fingerprint };
    }
    const { ids, hidden, unnamed } = idsOf(shape);
    stages.push({ stage: "parse", ok: true, detail: `${shape.entries.length} entries, ${hidden} hidden, ${unnamed} without a name`, count: ids.length });
    const quota = provider === "gemini" ? modelQuotaRows(json) : [];
    return { list: { ok: true, models: ids, stages, ...(quota.length > 0 ? { quota } : {}) }, json, fingerprint };
  }

  /** The list that one app serves, read through the code of the real route. */
  async function readApp(app: GatewayApp): Promise<{ list: ModelsList; members: string[] }> {
    const stages: ModelsStage[] = [];
    let members: string[] = [];
    // The real route applies the daily token cap before it reads any member, so an app over its cap answers 429 and nothing else.
    // This is a read of the ledger; it never counts a call. The daily count of list, search and speech calls has no read-only reader in the store
    // (only `bumpSideCount`, which counts), so that cap is not checked here. Like the real route, an unreadable ledger lets the check go on.
    if (app.dailyTokens !== undefined) {
      const used = await bounded((async () => deps.store.usageSince(app.name, dayStartIct(deps.now())))(), CAP_READ_MS, "daily token cap check").catch(() => undefined);
      if (used !== undefined && used >= app.dailyTokens) {
        stages.push(failStage("route", `the daily token cap of this app is reached (${used} of ${app.dailyTokens} tokens today), so the gateway answers 429`, { status: 429, errorClass: "rate_limited" }));
        return { list: { ok: false, models: [], stages }, members };
      }
    }
    const route = routeFor(app.provider, app.style, "GET", "/models");
    if (route?.kind === "serve") {
      // The gateway answers from the AIS list and asks no member, so a pool with no member still has this list.
      const ids = ALI_MODELS.map((m) => m.id);
      stages.push({ stage: "route", ok: true, detail: "the gateway answers from the AIS model list", status: 200, count: ids.length });
      return { list: { ok: true, models: ids, stages }, members };
    }
    try {
      members = await allowedMembers(app, deps);
    } catch {
      stages.push(failStage("union", "the pool members could not be read", { errorClass: "other" }));
      return { list: { ok: false, models: [], stages }, members };
    }
    if (app.target.kind === "pool") {
      const memberReads = await Promise.all(members.map((m) => readMember(app.provider, m, app.style)));
      const good = memberReads.filter((r) => r.list.ok && r.json !== undefined);
      const merged = good.length > 0 ? listOf(mergeModelLists(good.map((r) => r.json))) : undefined;
      const count = merged ? idsOf(merged).ids.length : 0;
      stages.push({ stage: "union", ok: good.length > 0, detail: unionDetail(good.length, members.length), count, ...(good.length === 0 ? { errorClass: "other" as const } : {}) });
    } else {
      const only = await readMember(app.provider, members[0] ?? app.target.identity, app.style);
      stages.push(...only.list.stages);
    }
    if (route?.kind !== "upstream" || route.models === undefined) {
      stages.push(failStage("route", "this app has no model list route"));
      return { list: { ok: false, models: [], stages }, members };
    }
    const res = await poolModels({ app, deps, style: app.style, url: listUrl(app.provider, route.url), incoming: new Headers(LIST_HEADERS[app.style]), signal, single: false });
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      // A request that the run deadline stopped reaches the route code as a failed read, which it answers with a 5xx.
      if (deadline.aborted && res.status >= 500) stages.push(failStage("route", "the check ran out of time before the provider answered", { errorClass: "timeout" }));
      else stages.push(failStage("route", errorText(text), { status: res.status, errorClass: classOfStatus(res.status) }));
      return { list: { ok: false, models: [], stages }, members };
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const shape = listOf(json);
    if (!shape) {
      stages.push(failStage("route", "the app answered something that is not a model list", { status: res.status, errorClass: "bad_body" }));
      return { list: { ok: false, models: [], stages }, members };
    }
    const { ids } = idsOf(shape);
    stages.push({ stage: "route", ok: true, detail: "the app answers with a model list", status: res.status, count: ids.length });
    return { list: { ok: true, models: ids, stages }, members };
  }

  const compare = (app: GatewayApp, list: ModelsList, upstream: ModelsList): ModelsCheckApp => {
    const base = { app: app.name, style: app.style, state: app.state, target: app.target.kind, list };
    if (app.state === "revoked") return { ...base, verdict: "revoked", missing: [], extra: [] };
    if (!list.ok) return { ...base, verdict: "app_error", missing: [], extra: [] };
    if (!upstream.ok) return { ...base, verdict: "upstream_error", missing: [], extra: [] };
    const have = new Set(list.models);
    const want = new Set(upstream.models);
    const missing = upstream.models.filter((m) => !have.has(m));
    const extra = list.models.filter((m) => !want.has(m));
    return { ...base, verdict: missing.length > 0 || extra.length > 0 ? "diff" : "match", missing, extra };
  };

  const seenIdentity = new Map<string, { provider: GatewayProvider; identity: string }>();
  for (const i of input.identities) {
    const name = await canon(i.provider, i.identity);
    seenIdentity.set(identityEntryId(i.provider, name), { provider: i.provider, identity: name });
  }
  const providersWithPool = new Set<GatewayProvider>(apps.filter((a) => a.target.kind === "pool" && a.state === "active").map((a) => a.provider));

  const wanted = (id: string, provider: GatewayProvider): boolean => (filter?.provider === undefined || filter.provider === provider) && (filter?.id === undefined || filter.id === id);

  const identityEntries = [...seenIdentity.entries()].filter(([id, v]) => wanted(id, v.provider)).sort(([a], [b]) => a.localeCompare(b)).map(async ([id, v]): Promise<ModelsCheckEntry> => {
    const style = UPSTREAM_STYLE[v.provider];
    const own = await readMember(v.provider, v.identity, style);
    const pinned: GatewayApp[] = [];
    for (const app of apps) if (app.provider === v.provider && app.target.kind === "pin" && (await canon(app.provider, app.target.identity)) === v.identity) pinned.push(app);
    const rows = await Promise.all(pinned.sort((a, b) => a.name.localeCompare(b.name)).map(async (app) => compare(app, app.state === "revoked" ? { ok: false, models: [], stages: [] } : (await readApp(app)).list, own.list)));
    return finish({ id, provider: v.provider, kind: "identity", name: v.identity, ...(own.fingerprint ? { fingerprint: own.fingerprint } : {}), upstream: own.list, apps: rows });
  });

  const poolEntries = [...providersWithPool].sort().filter((p) => wanted(poolEntryId(p), p)).map(async (provider): Promise<ModelsCheckEntry> => {
    const members = (await deps.poolMembers(provider).catch(() => [] as string[])).slice().sort();
    const style = UPSTREAM_STYLE[provider];
    // A provider whose list the gateway serves itself (ali) needs no member: its pool list is the AIS list, with or without members.
    const served = routeFor(provider, style, "GET", "/models")?.kind === "serve";
    const asked = members.length === 0 && served ? ["ais"] : members;
    const reads2 = await Promise.all(asked.map((m) => readMember(provider, m, style)));
    const good = reads2.filter((r) => r.list.ok && r.json !== undefined);
    const stages: ModelsStage[] = reads2.flatMap((r, i) => r.list.stages.map((s) => ({ ...s, detail: members.length === 0 ? s.detail : `${asked[i]}: ${s.detail}` })));
    const merged = good.length > 0 ? listOf(mergeModelLists(good.map((r) => r.json))) : undefined;
    const models = merged ? idsOf(merged).ids : [];
    stages.push({ stage: "union", ok: good.length > 0, detail: unionDetail(good.length, members.length, served), count: models.length, ...(good.length === 0 ? { errorClass: "other" as const } : {}) });
    const upstream: ModelsList = { ok: good.length > 0, models, stages };
    const poolApps = apps.filter((a) => a.provider === provider && a.target.kind === "pool").sort((a, b) => a.name.localeCompare(b.name));
    const rows = await Promise.all(poolApps.map(async (app) => compare(app, app.state === "revoked" ? { ok: false, models: [], stages: [] } : (await readApp(app)).list, upstream)));
    return finish({ id: poolEntryId(provider), provider, kind: "pool", name: "pool", members, upstream, apps: rows });
  });

  const entries = await Promise.all([...identityEntries, ...poolEntries]);
  entries.sort((a, b) => a.provider.localeCompare(b.provider) || (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "pool" ? -1 : 1));
  return { generatedAt: deps.now().toISOString(), entries };
}

/** What the union stage says. A pool with no member says so, as that is the cause and "no member answered" is not. */
function unionDetail(answered: number, members: number, served = false): string {
  if (members > 0) return `${answered} of ${members} members gave a list`;
  return served
    ? "the gateway pool has no active member; the list is the AIS list, which needs no login"
    : "the gateway pool has no active member (no login is signed in, managed by the gateway and not retired)";
}

function finish(e: Omit<ModelsCheckEntry, "mismatches">): ModelsCheckEntry {
  const bad = e.apps.filter((a) => a.verdict !== "match" && a.verdict !== "revoked").length;
  const hasApps = e.apps.some((a) => a.verdict !== "revoked");
  // An upstream failure counts once, and only when it hides at least one app comparison or the entry has no app at all.
  const upstreamBad = !e.upstream.ok && !hasApps ? 1 : 0;
  return { ...e, mismatches: bad + upstreamBad };
}

/** Whether `v` is an entry id of the shape this module makes. */
export function isEntryId(v: string): boolean {
  return /^(?:pool\.(?:claude|codex|kimi|grok|zai|ali|opencode|gemini)|(?:claude|codex|kimi|grok|zai|ali|opencode|gemini)\.[a-z0-9][a-z0-9-]*)$/.test(v);
}

/** A run that did not settle within the run limit. The admin route answers it with 504 and this text, not with a store fault. */
export class ModelsCheckTimeoutError extends Error {
  constructor(seconds: number) {
    super(`the models check did not finish in ${seconds} seconds`);
    this.name = "ModelsCheckTimeoutError";
  }
}

/**
 * Single-flight and short cache around `runModelsCheck`, so a busy page never makes the providers answer the same question again.
 * A second request for a key whose run is still going shares that run, however long it takes. The age of a result counts from the end of its
 * run, so a slow run is not served as stale the moment it ends. A failed run leaves the cache, and only the run that failed removes its own entry.
 * The run deadline cannot stop work outside the provider reads (credential, pool and store calls), so a run that is still not settled after
 * `maxRunMs` fails with a timeout error and leaves the cache. Later requests then start a new run and do not join a hung one.
 */
export function createModelsCheckCache(ttlMs = 30_000, now: () => number = Date.now, maxRunMs = RUN_DEADLINE_MS + 30_000): (key: string, run: () => Promise<ModelsCheckReport>) => Promise<ModelsCheckReport> {
  interface Slot {
    at: number;
    settled: boolean;
    value: Promise<ModelsCheckReport>;
  }
  const cache = new Map<string, Slot>();
  return (key, run) => {
    const hit = cache.get(key);
    if (hit && (!hit.settled || now() - hit.at < ttlMs)) return hit.value;
    const slot: Slot = { at: now(), settled: false, value: undefined as unknown as Promise<ModelsCheckReport> };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ModelsCheckTimeoutError(Math.round(maxRunMs / 1000))), maxRunMs);
    });
    const value = Promise.race([(async () => run())(), limit]).then(
      (report) => {
        clearTimeout(timer);
        slot.at = now();
        slot.settled = true;
        return report;
      },
      (err: unknown) => {
        clearTimeout(timer);
        if (cache.get(key)?.value === value) cache.delete(key);
        throw err;
      },
    );
    slot.value = value;
    cache.set(key, slot);
    if (cache.size > 64) for (const [k, v] of cache) if (v.settled && now() - v.at >= ttlMs) cache.delete(k);
    return value;
  };
}
