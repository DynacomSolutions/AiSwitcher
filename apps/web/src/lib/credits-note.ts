import type { ExtraUsageInfo, OverageInfo } from "../types/api";

/**
 * The short note for a codex account's credits. The gateway never routes a member at or over 100%, so credits are
 * shown for information and are never spent. Owner rule (2 Dec 2026): no line for a type the account does not have, so a
 * reading with credits off or used up gives undefined, the same as a reading with no credits block.
 */
export function creditsNote(extra: ExtraUsageInfo | undefined): string | undefined {
  if (!extra || !extra.enabled || !extra.available) return undefined;
  return "Credits: available (not used: the gateway stops at 100%)";
}

/** The extra-usage label of a Gemini reading, only while credits are on and left. */
export function geminiCreditsLabel(extra: ExtraUsageInfo | undefined): string | undefined {
  return extra && extra.enabled && extra.available ? extra.label : undefined;
}

/** An overage line only when overage is in use or money was spent. "Subscription only" with nothing spent has no line. */
export function visibleOverage(overage: OverageInfo | undefined): OverageInfo | undefined {
  if (!overage) return undefined;
  return overage.active || (overage.spentUsd !== undefined && overage.spentUsd > 0) ? overage : undefined;
}

/** True when a pool provider writes automatic reset logs. */
export function hasResetLog(provider: string): boolean {
  return provider === "claude" || provider === "codex";
}

/** Extra-usage line for a pool member: Codex uses its credits note, other providers render their label only while credits are on and left. */
export function poolMemberExtraNote(provider: string, extra: ExtraUsageInfo | undefined): string | undefined {
  return provider === "codex" ? creditsNote(extra) : geminiCreditsLabel(extra);
}
