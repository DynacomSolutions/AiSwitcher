import { readFileSync } from "node:fs";
import { join } from "node:path";
import { aisConfigDir } from "../shared/ais-home.ts";

/**
 * The owner settings of the Gemini (Google One AI Ultra, Antigravity) gateway provider. They live in one JSON file. On a host the
 * file is `~/.ais/config/gateway-gemini.json`. In a cluster pod the home folder is not kept between restarts and no other gateway
 * owner setting lives there: mount the file from a ConfigMap and point `AIS_GATEWAY_GEMINI_SETTINGS` at the mounted path (that
 * variable replaces the default path on any machine).
 *
 *   { "enabledCreditTypes": ["GOOGLE_ONE_AI"] }
 *
 * `enabledCreditTypes` lets Google draw purchased GOOGLE_ONE_AI credits when the plan windows are full: it is the reset analogue
 * of this provider. It is OFF by default (no file, a bad file or an empty list send nothing). Only the listed credit types that the
 * gateway knows are sent, so a typo can never spend an unknown credit type. The file is read again every few seconds.
 */

export const GEMINI_CREDIT_TYPE = "GOOGLE_ONE_AI";
export const GEMINI_SETTINGS_FILE = "gateway-gemini.json";
const KNOWN_CREDIT_TYPES: readonly string[] = [GEMINI_CREDIT_TYPE];
const CACHE_MS = 5_000;

export const geminiSettingsPath = (env: Record<string, string | undefined> = process.env): string => env.AIS_GATEWAY_GEMINI_SETTINGS?.trim() || join(aisConfigDir(), GEMINI_SETTINGS_FILE);

/** The credit types a settings value allows: known types only, each once, in file order. Anything malformed allows none. */
export function parseCreditTypes(raw: unknown): string[] {
  const list = typeof raw === "object" && raw !== null ? (raw as { enabledCreditTypes?: unknown }).enabledCreditTypes : undefined;
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const v of list) if (typeof v === "string" && KNOWN_CREDIT_TYPES.includes(v) && !out.includes(v)) out.push(v);
  return out;
}

let cache: { path: string; at: number; types: string[] } | undefined;

/** Forgets the cached file (tests, and a settings change that must show at once). */
export function resetGeminiSettingsCache(): void {
  cache = undefined;
}

/** The credit types the owner allows now. A missing or unreadable file allows none. */
export function geminiCreditTypes(env: Record<string, string | undefined> = process.env, nowMs: number = Date.now()): string[] {
  const path = geminiSettingsPath(env);
  if (cache && cache.path === path && nowMs - cache.at < CACHE_MS) return cache.types;
  let types: string[] = [];
  try {
    types = parseCreditTypes(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    types = [];
  }
  cache = { path, at: nowMs, types };
  return types;
}
