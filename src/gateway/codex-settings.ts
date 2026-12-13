import { readFileSync } from "node:fs";
import { join } from "node:path";
import { aisConfigDir } from "../shared/ais-home.ts";

/**
 * The owner settings of the Codex (ChatGPT) gateway provider. They live in one JSON file. On a host the file is
 * `~/.ais/config/gateway-codex.json`. In a cluster pod mount the file from a ConfigMap and point `AIS_GATEWAY_CODEX_SETTINGS`
 * at the mounted path (that variable replaces the default path on any machine).
 *
 *   { "creditIdentities": ["<identity>", "<identity>"] }
 *
 * `creditIdentities` names the Codex identities that may spend their purchased ChatGPT credits when a plan window is full.
 * OpenAI draws the credits itself once the plan windows are full; the gateway only stops refusing that member. It is OFF by
 * default (no file, a bad file or an empty list allow no identity), and it applies per identity, never to a whole pool.
 * The file is read again every few seconds.
 */

export const CODEX_SETTINGS_FILE = "gateway-codex.json";
const CACHE_MS = 5_000;

export const codexSettingsPath = (env: Record<string, string | undefined> = process.env): string => env.AIS_GATEWAY_CODEX_SETTINGS?.trim() || join(aisConfigDir(), CODEX_SETTINGS_FILE);

/** The identities a settings value allows: non-empty trimmed strings, each once, in file order. Anything malformed allows none. */
export function parseCreditIdentities(raw: unknown): string[] {
  const list = typeof raw === "object" && raw !== null ? (raw as { creditIdentities?: unknown }).creditIdentities : undefined;
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const v of list) {
    const name = typeof v === "string" ? v.trim() : "";
    if (name !== "" && !out.includes(name)) out.push(name);
  }
  return out;
}

let cache: { path: string; at: number; identities: string[] } | undefined;

/** Forgets the cached file (tests, and a settings change that must show at once). */
export function resetCodexSettingsCache(): void {
  cache = undefined;
}

/** The Codex identities the owner allows to spend credits now. A missing or unreadable file allows none. */
export function codexCreditIdentities(env: Record<string, string | undefined> = process.env, nowMs: number = Date.now()): string[] {
  const path = codexSettingsPath(env);
  if (cache && cache.path === path && nowMs - cache.at < CACHE_MS) return cache.identities;
  let identities: string[] = [];
  try {
    identities = parseCreditIdentities(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    identities = [];
  }
  cache = { path, at: nowMs, identities };
  return identities;
}
