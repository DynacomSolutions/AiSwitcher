import { stat } from "node:fs/promises";
import { isRetired } from "./retired.ts";
import { isSwapPool } from "./pool/swap-pool.ts";
import { findIdentityByNameOrAlias, loadIdentitiesFile } from "./store.ts";
import { ALI_CONFIG, CLAUDE_CONFIG, CODEX_CONFIG, GROK_CONFIG, KIMI_CONFIG, OPENCODE_CONFIG, PI_CONFIG, ZAI_CONFIG } from "./tool-configs.ts";

/**
 * Which identity names may hold a Google One AI login (provider "gemini").
 *
 * There is no gemini registry: the login belongs to an account name that any tool registry may hold. The rule follows the
 * per-registry retirement of every other provider: retiring "work" in one registry does not retire "work" in another. A name is
 * usable when at least one registry holds it (by name or alias) as a live identity (not retired, not a swap pool). When every
 * registry that holds it has it retired, or as a pool, it is not usable. A name that no registry holds is "unknown": the identity was
 * deleted (every gateway replica imports all registries, so a live name is in at least one of them). An unknown name is excluded
 * whenever at least one registry file exists. Only when no registry file exists at all (a process that has no registries to judge by)
 * is it left alone, so a renewal is not refused for lack of a registry.
 */

export type GeminiEligibility =
  | { verdict: "live"; name: string }
  | { verdict: "retired" }
  | { verdict: "pool" }
  | { verdict: "unknown" };

/** The registry files of every tool, read at call time. */
export const defaultGeminiRegistryPaths = (): string[] =>
  [CLAUDE_CONFIG, CODEX_CONFIG, GROK_CONFIG, KIMI_CONFIG, ZAI_CONFIG, ALI_CONFIG, PI_CONFIG, OPENCODE_CONFIG].map((c) => c.identitiesJsonPath);

/** Classifies `name` over the registry files. An unreadable registry is skipped (it can only make the answer "unknown"). */
export async function classifyGeminiIdentity(name: string, paths: readonly string[] = defaultGeminiRegistryPaths()): Promise<GeminiEligibility> {
  const files = await Promise.all(paths.map((p) => loadIdentitiesFile(p).catch(() => undefined)));
  let live: string | undefined;
  let retired = false;
  let pool = false;
  for (const file of files) {
    const found = file ? findIdentityByNameOrAlias(file.identities, name) : undefined;
    if (!found) continue;
    if (isRetired(found)) retired = true;
    else if (isSwapPool(found)) pool = true;
    else live = live ?? found.name;
  }
  if (live !== undefined) return { verdict: "live", name: live };
  if (retired) return { verdict: "retired" };
  if (pool) return { verdict: "pool" };
  return { verdict: "unknown" };
}

/** True when at least one of the registry files exists. `loadIdentitiesFile` answers an empty list for a missing file, so it cannot tell. */
export async function anyGeminiRegistryExists(paths: readonly string[] = defaultGeminiRegistryPaths()): Promise<boolean> {
  const found = await Promise.all(paths.map((p) => stat(p).then((st) => st.isFile(), () => false)));
  return found.some(Boolean);
}

/**
 * True when a stored login must be left alone: its identity is retired (or only a pool) in every registry that holds it, or no
 * registry holds it at all (deleted) while at least one registry file exists. With no registry file at all nothing is excluded.
 * Callers that act on the answer (renewal) treat an error as "excluded".
 */
export async function isGeminiIdentityExcluded(name: string, paths: readonly string[] = defaultGeminiRegistryPaths()): Promise<boolean> {
  const v = await classifyGeminiIdentity(name, paths);
  if (v.verdict === "retired" || v.verdict === "pool") return true;
  return v.verdict === "unknown" && (await anyGeminiRegistryExists(paths));
}
