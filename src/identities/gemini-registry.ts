import { isRetired } from "./retired.ts";
import { loadIdentitiesFile } from "./store.ts";
import { aisGeminiRegistryPath } from "../shared/ais-home.ts";

/**
 * The Gemini account registry: the accounts that the Console added for Google One AI (Antigravity), before or after their first sign-in.
 * Gemini has no wrapped tool, so no tool registry can name a new account. This file has the shape of every registry
 * (`{ version: 1, identities: [...] }`) and is the only place a Gemini account name lives. It lives in the gateway credential store
 * only (a `derived` row: the Console writes it with compare-and-swap, a host never holds it). Each replica writes the row into its
 * own home (`aisGeminiRegistryPath`), and eligibility reads it there (gemini-eligibility.ts), so every replica agrees.
 * An entry makes the name eligible; the account joins the derived `agent-pool` only after it holds a login.
 */

export interface GeminiRegisteredAccount {
  name: string;
  label: string;
  description?: string;
}

/** The live accounts of the registry. A missing or unreadable file lists none. */
export async function listGeminiRegistered(path: string = aisGeminiRegistryPath()): Promise<GeminiRegisteredAccount[]> {
  try {
    const file = await loadIdentitiesFile(path);
    return file.identities
      .filter((i) => !isRetired(i))
      .map((i) => ({ name: i.name, label: i.label, ...(i.description !== undefined ? { description: i.description } : {}) }));
  } catch {
    return [];
  }
}
