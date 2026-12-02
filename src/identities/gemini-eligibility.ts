import { stat } from "node:fs/promises";
import { aisGeminiRegistryPath } from "../shared/ais-home.ts";
import { isRetired } from "./retired.ts";
import { isSwapPool } from "./pool/swap-pool.ts";
import { findIdentityByNameOrAlias, loadIdentitiesFile } from "./store.ts";
import { CLAUDE_CONFIG, CODEX_CONFIG, GROK_CONFIG, KIMI_CONFIG, OPENCODE_CONFIG, PI_CONFIG, ZAI_CONFIG } from "./tool-configs.ts";

/**
 * Which identity names may hold a Google One AI login (provider "gemini").
 *
 * A Gemini account is a name in the Gemini account registry (`aisGeminiRegistryPath`, kept in the gateway credential store, added
 * through the Console). It is never a name borrowed from the registry of a wrapped tool. The rule is the same one every provider
 * uses, over the registries it is given: a name is usable when at least one registry holds it (by name or alias) as a live identity
 * (not retired, not a swap pool). When every registry that holds it has it retired, or as a pool, it is not usable. A name that no
 * registry holds is "unknown": the account was deleted (every replica reads the same row). An unknown name is excluded
 * whenever at least one registry file exists. Only when no registry file exists at all (a process that has no registries to judge by)
 * is it left alone, so a renewal is not refused for lack of a registry.
 */

export type GeminiEligibility =
  | { verdict: "live"; name: string }
  | { verdict: "retired" }
  | { verdict: "pool" }
  | { verdict: "unknown" };

/** The Gemini account registry, read at call time. It is the only source of Gemini account names. */
export const defaultGeminiRegistryPaths = (): string[] => [aisGeminiRegistryPath()];

/**
 * The registry files of every wrapped tool. Before the Gemini registry existed a Gemini name was judged by these. Only the migration
 * (src/server/gemini-registry-migrate.ts) reads them, to carry the old verdict of each stored login into the new registry.
 */
export const legacyGeminiRegistryPaths = (): string[] =>
  [CLAUDE_CONFIG, CODEX_CONFIG, GROK_CONFIG, KIMI_CONFIG, ZAI_CONFIG, PI_CONFIG, OPENCODE_CONFIG].map((c) => c.identitiesJsonPath);

/**
 * The registry files that judge a Gemini name when the caller names none. Once the Gemini registry file exists it alone governs. Until a
 * replica has written it (the migration has not reached this process yet), the wrapped tools' registries still judge, so a retired or
 * pool-only login stays excluded and never rejoins the pool before the migration.
 */
export async function effectiveGeminiRegistryPaths(): Promise<string[]> {
  const own = defaultGeminiRegistryPaths();
  return (await anyGeminiRegistryExists(own)) ? own : legacyGeminiRegistryPaths();
}

/** Classifies `name` over the registry files. An unreadable registry is skipped (it can only make the answer "unknown"). */
export async function classifyGeminiIdentity(name: string, explicit?: readonly string[]): Promise<GeminiEligibility> {
  const paths = explicit ?? (await effectiveGeminiRegistryPaths());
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
export async function anyGeminiRegistryExists(paths: readonly string[]): Promise<boolean> {
  const found = await Promise.all(paths.map((p) => stat(p).then((st) => st.isFile(), () => false)));
  return found.some(Boolean);
}

/**
 * True when a stored login must be left alone: its identity is retired (or only a pool) in every registry that holds it, or no
 * registry holds it at all (deleted) while at least one registry file exists. With no registry file at all nothing is excluded.
 * Callers that act on the answer (renewal) treat an error as "excluded".
 */
export async function isGeminiIdentityExcluded(name: string, explicit?: readonly string[]): Promise<boolean> {
  const paths = explicit ?? (await effectiveGeminiRegistryPaths());
  const v = await classifyGeminiIdentity(name, paths);
  if (v.verdict === "retired" || v.verdict === "pool") return true;
  return v.verdict === "unknown" && (await anyGeminiRegistryExists(paths));
}
