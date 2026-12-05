import type { HomeFileMeta } from "../gateway/home-store.ts";
import { isGeminiIdentityExcluded, legacyGeminiRegistryPaths } from "../identities/gemini-eligibility.ts";
import { isGeminiIdentityName, listGeminiBlockedIdentities, listGeminiIdentities } from "../identities/gemini-grant.ts";
import { memberStoreRoot } from "../identities/gateway-members.ts";
import { parseTombstones, markAdded } from "../identities/tombstones.ts";
import type { Identity } from "../identities/types.ts";
import { HttpError } from "./types.ts";
import { editGatewayRegistry, withGatewayStore, type GatewayRegistryDeps } from "./gateway-registry.ts";

/**
 * Moves the names that already hold a Google One AI login into the Gemini account registry (store row, compare-and-swap).
 *
 * Before the registry existed a Gemini name was judged by the registries of the wrapped tools. The registry is now the only
 * source, so every stored login (and every Google block marker) needs an entry, or its account would drop out of the pool.
 * Each entry keeps the verdict it had: a name that the old rule excluded (retired, a pool, or in no registry) joins as retired,
 * so migration never makes an excluded login live. A name that a tombstone covers is skipped (an owner delete is final).
 * Idempotent: a name that the registry already holds is never touched, and a run with nothing to add writes nothing.
 */
export interface GeminiMigrationDeps extends GatewayRegistryDeps {
  /** Member store root (default: the process's). */
  root?: string;
  /** The registry files that judged Gemini names before the registry existed (default: every wrapped tool's). */
  legacyPaths?: readonly string[];
}

/** Lists valid Gemini account names from the store's login metadata. */
export function geminiStoreLoginNames(rows: readonly HomeFileMeta[]): string[] {
  const names = rows.flatMap((row) => row.kind === "login" && row.account?.startsWith("gemini/")
    ? [row.account.slice("gemini/".length)]
    : []);
  return names.filter(isGeminiIdentityName);
}

async function storeGeminiLogins(deps: GatewayRegistryDeps): Promise<string[]> {
  try {
    return await withGatewayStore(deps, async (store) => geminiStoreLoginNames(await store.list(0)));
  } catch (e) {
    if (e instanceof HttpError && e.status === 503) return [];
    throw e;
  }
}

export async function migrateGeminiRegistry(deps: GeminiMigrationDeps = {}): Promise<{ added: string[]; retired: string[] }> {
  const root = deps.root ?? memberStoreRoot();
  const names = [...new Set([...(await storeGeminiLogins(deps)), ...(await listGeminiIdentities(root)), ...(await listGeminiBlockedIdentities(root).catch(() => []))])].sort();
  if (names.length === 0) return { added: [], retired: [] };
  const legacy = deps.legacyPaths ?? legacyGeminiRegistryPaths();
  const verdicts = new Map<string, boolean>();
  for (const name of names) verdicts.set(name, await isGeminiIdentityExcluded(name, legacy).catch(() => true));
  const out = await editGatewayRegistry("gemini", deps, (file) => {
    const identities = file.identities as Identity[];
    const tombstoned = new Set(parseTombstones(file.deleted).map((t) => t.name));
    const added: string[] = [];
    const retired: string[] = [];
    for (const name of names) {
      if (identities.some((i) => i.name === name || (i.aliases ?? []).includes(name)) || tombstoned.has(name)) continue;
      const excluded = verdicts.get(name) === true;
      const entry: Identity = {
        name,
        label: name,
        configDir: `~/.ais/gateway-members/gemini/${name}`,
        ...(excluded ? { retired: true, retiredAt: new Date().toISOString() } : {}),
      };
      markAdded(file as { deleted?: Array<{ name: string; at: number }> }, entry);
      identities.push(entry);
      (excluded ? retired : added).push(name);
    }
    return { added, retired };
  }, { create: true });
  return out.result;
}
