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
    const q = db.query("SELECT title, json_extract(payload_json, '$.delegatedFrom.threadId') AS dfThread, json_extract(payload_json, '$.delegatedFrom.title') AS dfTitle, json_extract(payload_json, '$.lineage.rootThreadId') AS root, json_extract(payload_json, '$.lineage.parentThreadId') AS parent FROM orchestration_v2_projection_threads WHERE thread_id = ?");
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
  /** Reads the token file named by `AGENT_RESOURCE_TOKEN_FILE`. Default: the file, trimmed. */
  readToken?: (path: string) => string | undefined;
  timeoutMs?: number;
}

/**
 * Asks the pod's resource broker (`GET $AGENT_RESOURCE_URL/thread`, bearer from `AGENT_RESOURCE_TOKEN_FILE`) for the root of the
 * caller's own thread: `{thread, root, rootTitle}`. The route may not exist: a 404, any other status, a timeout, a network error
 * or a wrong shape all give undefined. The token is never logged or returned.
 */
export async function rootFromPodRoute(env: NodeJS.ProcessEnv, deps: PodRouteDeps = {}): Promise<T3Root | undefined> {
  const base = env.AGENT_RESOURCE_URL?.trim();
  const tokenFile = env.AGENT_RESOURCE_TOKEN_FILE?.trim();
  if (!base || !tokenFile || !/^https?:\/\//i.test(base)) return undefined;
  try {
    const token = (deps.readToken ?? ((p: string) => readFileSync(p, "utf8").trim()))(tokenFile);
    if (!token) return undefined;
    const res = await (deps.fetch ?? fetch)(`${base.replace(/\/+$/, "")}/thread`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(deps.timeoutMs ?? POD_ROUTE_TIMEOUT_MS),
    });
    if (res.status !== 200) return undefined;
    const body = (await res.json()) as { thread?: unknown; root?: unknown; rootTitle?: unknown };
    if (typeof body.root !== "string" || body.root.trim() === "") return undefined;
    const chatId = stableChatId({ T3CODE_THREAD_ID: body.root.trim() });
    if (!chatId) return undefined;
    const title = typeof body.rootTitle === "string" ? cleanLabel(body.rootTitle) : "";
    return { chatId, ...(title ? { title } : {}) };
  } catch {
    return undefined;
  }
}

const ROUTE_CACHE_MS = 30_000;
const routeCache = new Map<string, { at: number; root: T3Root | undefined }>();
/** Forgets the cached pod answers (a miss is cached too, so an absent route costs one request per 30 s). Tests only. */
export function clearRootCache(): void { routeCache.clear(); }

/**
 * Resolver order: env override, the pod route (a pod has no T3 database), the host database walk, then the thread itself.
 * Undefined when the process runs in no T3 thread. Never throws.
 */
export async function resolveRootThread(env: NodeJS.ProcessEnv = process.env, deps: PodRouteDeps & { dbPath?: string } = {}): Promise<T3Root | undefined> {
  const own = env.T3CODE_THREAD_ID?.trim();
  if (!own) return undefined;
  const e = fromEnv(env);
  if (e !== null) return e;
  const key = `${own}|${env.AGENT_RESOURCE_URL ?? ""}`;
  const hit = routeCache.get(key);
  let pod: T3Root | undefined;
  if (hit && Date.now() - hit.at < ROUTE_CACHE_MS) pod = hit.root;
  else {
    pod = await rootFromPodRoute(env, deps);
    routeCache.set(key, { at: Date.now(), root: pod });
  }
  if (pod) return pod;
  return t3RootThread(env, deps.dbPath ?? t3DbPath(env));
}
