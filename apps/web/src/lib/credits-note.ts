import type { ExtraUsageInfo } from "../types/api";

/**
 * The short note for a codex account's credits. The gateway never routes a member at or over 100%, so credits are
 * shown for information and are never spent. Returns undefined when the reading carries no credits block.
 */
export function creditsNote(extra: ExtraUsageInfo | undefined): string | undefined {
  if (!extra) return undefined;
  if (!extra.enabled) return "Credits: none";
  if (!extra.available) return "Credits: none left";
  return "Credits: available (not used: the gateway stops at 100%)";
}

/** True when a pool provider writes automatic reset logs. */
export function hasResetLog(provider: string): boolean {
  return provider === "claude" || provider === "codex";
}

/** Extra-usage line for a pool member: Codex uses its credits note, other providers render their label. */
export function poolMemberExtraNote(provider: string, extra: ExtraUsageInfo | undefined): string | undefined {
  if (!extra) return undefined;
  return provider === "codex" ? creditsNote(extra) : extra.label;
}
