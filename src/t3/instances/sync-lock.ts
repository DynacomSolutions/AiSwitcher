import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { t3Paths } from "../../identities/t3-anthropic-proxy.ts";
import { trySharedFileLock } from "../../shared/file-lock.ts";
import { acquirePidLock } from "../../shared/pid-lock.ts";
import type { SyncT3InstancesOptions } from "./sync.ts";

/** Lock each shared resource until settings, profiles and tokens are committed or rolled back. */
export async function withT3InstanceSyncLock<T>(
  options: Pick<SyncT3InstancesOptions, "home" | "env" | "gatewayDir" | "tokenDir" | "check">,
  run: () => Promise<T>,
): Promise<T> {
  if (options.check) return run();
  const { t3Home } = t3Paths({ home: options.home ?? homedir(), ...(options.env ? { env: options.env } : {}) });
  const gatewayDir = options.gatewayDir ?? join(t3Home, "gateway");
  const paths = await Promise.all([t3Home, gatewayDir, ...(options.tokenDir ? [options.tokenDir] : [])].map(async (root) => {
    const canonical = await realpath(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return resolve(root);
    });
    // The roots can be mounts shared between pods with separate parent directories.
    return join(canonical, ".ais-t3-sync");
  }));
  const held: (() => Promise<void>)[] = [];
  try {
    for (const path of [...new Set(paths)].sort()) {
      // Linux pods can share a volume across PID namespaces.
      const release = process.platform === "linux" ? await trySharedFileLock(path)
        : await acquirePidLock(`${path}.lock`, { waitMs: 0, retryMs: 50 });
      if (!release) throw new Error("another T3 instance sync is in progress; retry the sync");
      held.push(release);
    }
    return await run();
  } finally {
    for (const release of held.reverse()) await release();
  }
}
