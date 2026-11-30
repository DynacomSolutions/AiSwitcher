/**
 * Providers of wrapped tools that no longer exist. History keeps their rows (the gateway ledger, imported host history,
 * stored gateway apps), but live views must not list them as a provider. "ali" left in v0.5.145.
 * Neutral module: both `src/cli/usage` and `src/gateway` import it, so neither imports the other.
 */
export const REMOVED_PROVIDERS: ReadonlySet<string> = new Set(["ali"]);

/** True when `provider` is one removed provider name (case-insensitive, trimmed). */
export function isRemovedProvider(provider: string): boolean {
  return REMOVED_PROVIDERS.has(provider.trim().toLowerCase());
}
