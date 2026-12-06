import { Database } from "bun:sqlite";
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

/**
 * The root thread of the T3 thread this process runs in. A child thread (a `delegate_task` worker, a grandchild) belongs to the
 * tab group of its root, so the group key and title must come from the root.
 * Sources, first match wins:
 * 1. `T3CODE_ROOT_THREAD_ID` (and `T3CODE_ROOT_THREAD_TITLE`) when the T3 server or the pod sets them.
 * 2. The T3 database, read-only: `$.lineage.rootThreadId` (else `$.lineage.parentThreadId`) in `payload_json`, at most 16 hops. A pod has no database: T3 (or the pod launcher) must set the env variables of 1.
 * 3. The thread itself (a top-level thread is its own root).
 * Never throws. Undefined when the process runs in no T3 thread.
 */
export function t3RootThread(env: NodeJS.ProcessEnv = process.env, dbPath: string = t3DbPath(env)): T3Root | undefined {
  const own = env.T3CODE_THREAD_ID?.trim();
  if (!own) return undefined;
  const envRoot = env.T3CODE_ROOT_THREAD_ID?.trim();
  if (envRoot) {
    const chatId = stableChatId({ T3CODE_THREAD_ID: envRoot });
    const title = cleanLabel(env.T3CODE_ROOT_THREAD_TITLE);
    return chatId ? { chatId, ...(title ? { title } : {}) } : undefined;
  }
  let rootId = own;
  let title: string | undefined;
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 150");
    // T3 keeps the lineage in `payload_json` ($.lineage.rootThreadId, $.lineage.parentThreadId); there is no parent column.
    const row = (id: string) => db!.query("SELECT title, json_extract(payload_json, '$.lineage.rootThreadId') AS root, json_extract(payload_json, '$.lineage.parentThreadId') AS parent FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(id) as { title?: unknown; root?: unknown; parent?: unknown } | null;
    const seen = new Set<string>();
    for (let i = 0; i < MAX_HOPS && !seen.has(rootId); i++) {
      seen.add(rootId);
      const r = row(rootId);
      if (!r) break;
      title = typeof r.title === "string" ? cleanLabel(r.title) || undefined : undefined;
      // The recorded root wins (one hop). Else follow the parent.
      const next = typeof r.root === "string" && r.root !== "" && r.root !== rootId ? r.root : typeof r.parent === "string" && r.parent !== "" ? r.parent : undefined;
      if (next === undefined) break;
      rootId = next;
      title = undefined; // the title of the next thread is read on the next hop
    }
  } catch {
    // No database (a pod) or a changed schema: the process is its own root, with no title.
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  const chatId = stableChatId({ T3CODE_THREAD_ID: rootId });
  if (!chatId) return undefined;
  return { chatId, ...(title ? { title } : {}) };
}
