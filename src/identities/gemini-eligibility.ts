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
 * registry that holds it has it retired, or as a pool, it is not usable. A name that no registry holds is "unknown".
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

/**
 * True when a stored login must be left alone: its identity is retired (or only a pool) in every registry that holds it.
 * A name no registry holds is NOT excluded: the sign-in required a live registry entry, so a missing one means the registry is
 * not available in this process (a gateway pod without the registry files), and renewing is the safe default.
 */
export async function isGeminiIdentityExcluded(name: string, paths?: readonly string[]): Promise<boolean> {
  const v = await classifyGeminiIdentity(name, paths);
  return v.verdict === "retired" || v.verdict === "pool";
}
