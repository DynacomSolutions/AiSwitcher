import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const MOMENTO_SERVER_NAME = "momento";
export const MOMENTO_OUTAGE_STAMP_ENV = "AGENT_GUARD_MOMENTO_OUTAGE_STAMP";
export const AGENT_GUARD_CACHE_DIR_ENV = "AGENT_GUARD_CACHE_DIR";
export const MOMENTO_OUTAGE_STAMP_FILENAME = "momento-outage.stamp";

export interface MomentoOutageStamp {
  readonly path: string;
  markFailed(reason: string): Promise<void>;
  markReady(): Promise<void>;
}

function expandHome(raw: string, home: string): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return join(home, raw.slice(2));
  return raw;
}

/**
 * Resolves the non-model-forged Momento outage stamp path matching `agent-guard/rust/src/util.rs:cache_dir()`.
 * Precedence: `AGENT_GUARD_MOMENTO_OUTAGE_STAMP` -> `<AGENT_GUARD_CACHE_DIR>/momento-outage.stamp`
 * -> `<XDG_CACHE_HOME || ~/.cache>/agent-guard/momento-outage.stamp`.
 */
export function resolveMomentoOutageStampPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const explicit = env[MOMENTO_OUTAGE_STAMP_ENV]?.trim();
  if (explicit) return expandHome(explicit, home);
  const explicitCache = env[AGENT_GUARD_CACHE_DIR_ENV]?.trim();
  if (explicitCache) return join(expandHome(explicitCache, home), MOMENTO_OUTAGE_STAMP_FILENAME);
  const xdgCache = env.XDG_CACHE_HOME?.trim();
  const cacheRoot = xdgCache ? expandHome(xdgCache, home) : join(home, ".cache");
  return join(cacheRoot, "agent-guard", MOMENTO_OUTAGE_STAMP_FILENAME);
}

/**
 * Maintains `<cache_dir>/momento-outage.stamp` on genuine Momento upstream failures and removes it on recovery.
 * Writes are atomic (temp file + rename, mode 0600) so target symlinks are never followed and mtime is always refreshed.
 * Operations are serialized so an older failure write can never overwrite a newer recovery removal.
 */
export function createMomentoOutageStamp(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): MomentoOutageStamp {
  const path = resolveMomentoOutageStampPath(env, home);
  let queue: Promise<void> = Promise.resolve();

  const enqueue = (work: () => Promise<void>): Promise<void> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  return {
    path,
    markFailed(reason: string): Promise<void> {
      return enqueue(async () => {
        const dir = dirname(path);
        const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
        try {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          const payload = JSON.stringify({
            server: MOMENTO_SERVER_NAME,
            updatedAt: new Date().toISOString(),
            reason,
          });
          await writeFile(tmp, `${payload}\n`, { mode: 0o600 });
          await rename(tmp, path);
        } catch {
          await rm(tmp, { force: true }).catch(() => undefined);
        }
      });
    },
    markReady(): Promise<void> {
      return enqueue(async () => {
        try {
          await rm(path, { force: true });
        } catch {
          // Best-effort: never fail an MCP tool call because stamp cleanup failed.
        }
      });
    },
  };
}
