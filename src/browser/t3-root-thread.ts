import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { stableChatId } from "./chat-id.ts";
import { cleanLabel } from "./session-label.ts";
import { t3DbPath } from "./t3-thread-title.ts";

/** The root of a T3 thread tree: the stable chat id of the top-level thread and its title (when known). */
export interface T3Root {
  /** Stable chat id of the root thread (same form as `X-AIS-Chat-Id`). */
  chatId: string;
  /** T3 title of the root thread, or undefined when it cannot be resolved. */
  title?: string;
}

const MAX_HOPS = 16;
/** Time limit for the pod route. The route may not exist yet: a slow or absent answer must never hold a call up. */
export const POD_ROUTE_TIMEOUT_MS = 300;

const fromEnv = (env: NodeJS.ProcessEnv): T3Root | undefined | null => {
  const envRoot = env.T3CODE_ROOT_THREAD_ID?.trim();
  if (!envRoot) return null;
  const chatId = stableChatId({ T3CODE_THREAD_ID: envRoot });
  const title = cleanLabel(env.T3CODE_ROOT_THREAD_TITLE);
  return chatId ? { chatId, ...(title ? { title } : {}) } : undefined;
};

interface Row { title?: unknown; dfThread?: unknown; dfTitle?: unknown; root?: unknown; parent?: unknown }

/**
 * Host walk over the T3 database (read-only). T3 stores lineage in `payload_json`, not in a column:
 * - a `delegate_task` child is its OWN `$.lineage.rootThreadId`; the launching thread is `$.delegatedFrom.threadId` (with a snapshot `title`);
 * - a subagent has `$.lineage.parentThreadId` and the recorded root of its parent.
 * Each hop follows `delegatedFrom` first, then `parentThreadId`, then `rootThreadId`. At most 16 hops, cycle safe.
 * A launching thread that this database does not hold (another T3 environment) ends the walk with the snapshot title.
 */
export function rootFromDb(own: string, dbPath: string): { id: string; title?: string } {
  let rootId = own;
  let title: string | undefined;
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 150");
    // json_extract returns JSON text for an object or array: only a real JSON string (json_type 'text') counts as an id or title.
    const txt = (path: string): string => `CASE WHEN json_type(payload_json, '${path}') = 'text' THEN json_extract(payload_json, '${path}') END`;
    const q = db.query(`SELECT title, ${txt("$.delegatedFrom.threadId")} AS dfThread, ${txt("$.delegatedFrom.title")} AS dfTitle, ${txt("$.lineage.rootThreadId")} AS root, ${txt("$.lineage.parentThreadId")} AS parent FROM orchestration_v2_projection_threads WHERE thread_id = ?`);
    const seen = new Set<string>();
    let snapshot: string | undefined;
    for (let i = 0; i < MAX_HOPS && !seen.has(rootId); i++) {
      seen.add(rootId);
      const r = q.get(rootId) as Row | null;
      if (!r) { title = snapshot; break; } // a thread of another environment: only the snapshot title is known
      title = typeof r.title === "string" ? cleanLabel(r.title) || undefined : undefined;
      const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" && v !== rootId ? v : undefined);
      const df = str(r.dfThread);
      const next = df ?? str(r.parent) ?? str(r.root);
      if (next === undefined) break;
      snapshot = df !== undefined && typeof r.dfTitle === "string" ? cleanLabel(r.dfTitle) || undefined : undefined;
      rootId = next;
      title = undefined; // the title of the next thread is read on the next hop
    }
  } catch {
    // No database (a pod) or a changed schema: the process is its own root, with no title.
    title = undefined;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return { id: rootId, ...(title ? { title } : {}) };
}

/**
 * Sync resolution without the network: env override, then the host database walk, then the thread itself.
 * Undefined when the process runs in no T3 thread. Never throws.
 */
export function t3RootThread(env: NodeJS.ProcessEnv = process.env, dbPath: string = t3DbPath(env)): T3Root | undefined {
  const own = env.T3CODE_THREAD_ID?.trim();
  if (!own) return undefined;
  const e = fromEnv(env);
  if (e !== null) return e;
  const r = rootFromDb(own, dbPath);
  const chatId = stableChatId({ T3CODE_THREAD_ID: r.id });
  return chatId ? { chatId, ...(r.title ? { title: r.title } : {}) } : undefined;
}

export interface PodRouteDeps {
  fetch?: typeof fetch;
  /** Reads the token file. Called on every uncached request, never cached: the broker rotates the token. Default: the file, trimmed. */
  readToken?: (path: string) => string | undefined;
  timeoutMs?: number;
  /** Clock for the 30 s caches. Tests only. */
  now?: () => number;
}

/** Largest route answer that is read. The real answer is a few hundred bytes. */
export const POD_ROUTE_MAX_BYTES = 16 * 1024;
const MAX_TITLE_INPUT = 400;

/** The broker address and token file: `AGENT_RESOURCE_*`, else the older `AGENT_MEM_*` names of old pods. */
function routeEnv(env: NodeJS.ProcessEnv): { base: string; tokenFile: string } | undefined {
  const pick = (a: string, b: string): string | undefined => env[a]?.trim() || env[b]?.trim() || undefined;
  const base = pick("AGENT_RESOURCE_URL", "AGENT_MEM_URL");
  const tokenFile = pick("AGENT_RESOURCE_TOKEN_FILE", "AGENT_MEM_TOKEN_FILE");
  return base && tokenFile && /^https?:\/\//i.test(base) ? { base, tokenFile } : undefined;
}

/** Reads at most `max` bytes of the body. Undefined when the body is larger. */
async function readCapped(res: Response, max: number): Promise<string | undefined> {
  const len = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(len) && len > max) return undefined;
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { void reader.cancel().catch(() => {}); return undefined; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Asks the pod's resource broker (`GET <broker>/thread`, bearer from the token file) for the root of the caller's own thread:
 * `{thread, root, rootTitle}`. The route may not exist: a 404, any other status, a redirect, a timeout, a network error, a body over
 * 16 KiB, a wrong shape or an answer for another thread (`thread` must equal `T3CODE_THREAD_ID`) all give undefined.
 * The token is never logged or returned.
 */
export async function rootFromPodRoute(env: NodeJS.ProcessEnv, deps: PodRouteDeps = {}): Promise<T3Root | undefined> {
  const target = routeEnv(env);
  if (!target) return undefined;
  try {
    const token = (deps.readToken ?? ((p: string) => readFileSync(p, "utf8").trim()))(target.tokenFile);
    if (!token) return undefined;
    const res = await (deps.fetch ?? fetch)(`${target.base.replace(/\/+$/, "")}/thread`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(deps.timeoutMs ?? POD_ROUTE_TIMEOUT_MS),
    });
    if (res.status !== 200) return undefined;
    const text = await readCapped(res, POD_ROUTE_MAX_BYTES);
    if (text === undefined) return undefined;
    const body = JSON.parse(text) as { thread?: unknown; root?: unknown; rootTitle?: unknown } | null;
    if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
    const own = env.T3CODE_THREAD_ID?.trim();
    if (own && body.thread !== own) return undefined;
    if (typeof body.root !== "string" || body.root.trim() === "") return undefined;
    const chatId = stableChatId({ T3CODE_THREAD_ID: body.root.trim() });
    if (!chatId) return undefined;
    const title = typeof body.rootTitle === "string" ? cleanLabel(body.rootTitle.slice(0, MAX_TITLE_INPUT)) : "";
    return { chatId, ...(title ? { title } : {}) };
  } catch {
    return undefined;
  }
}

const CACHE_MS = 30_000;
const routeCache = new Map<string, { at: number; root: T3Root | undefined }>();
const dbCache = new Map<string, { at: number; root: T3Root | undefined }>();
/** Forgets the cached answers (a miss is cached too, so an absent route costs one request per 30 s). Tests only. */
export function clearRootCache(): void { routeCache.clear(); dbCache.clear(); }

/**
 * Resolver order: env override, the pod route (a pod has no T3 database), the host database walk, then the thread itself.
 * Undefined when the process runs in no T3 thread. Never throws.
 */
export async function resolveRootThread(env: NodeJS.ProcessEnv = process.env, deps: PodRouteDeps & { dbPath?: string } = {}): Promise<T3Root | undefined> {
  const own = env.T3CODE_THREAD_ID?.trim();
  if (!own) return undefined;
  const e = fromEnv(env);
  if (e !== null) return e;
  const now = (deps.now ?? Date.now)();
  const dbPath = deps.dbPath ?? t3DbPath(env);
  const cached = async (cache: typeof routeCache, key: string, load: () => Promise<T3Root | undefined> | T3Root | undefined): Promise<T3Root | undefined> => {
    const hit = cache.get(key);
    if (hit && now - hit.at < CACHE_MS) return hit.root;
    const root = await load();
    cache.set(key, { at: now, root });
    return root;
  };
  const route = routeEnv(env);
  const pod = route ? await cached(routeCache, `${own}|${route.base}`, () => rootFromPodRoute(env, deps)) : undefined;
  if (pod) return pod;
  // The host database walk costs up to 16 synchronous queries: it is cached for 30 s like the route answer.
  return cached(dbCache, `${own}|${dbPath}`, () => t3RootThread(env, dbPath));
}
