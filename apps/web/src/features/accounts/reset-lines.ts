/**
 * Which reset lines an account or a pool shows. Pure. No React, no DOM, no `@/` alias, so a root test can import it.
 *
 * Owner rule (2 Dec 2026): a reset line renders only when the account or pool really has at least one of that specific type.
 * A type with a zero count, an empty list or no data has no line and no heading. A limit window's own countdown is not a
 * reset line here: the window exists, so it stays. A state that carries information stays: a credit that expired.
 * A failed read is not a reset type; it has its own honest row elsewhere.
 */
import type { AutoResetLastClaim, ManualResetInfo, ResetGrant, ResetGrantKind, ToolLimitResult } from "../../types/api";

export const GRANT_KIND_LABEL: Record<ResetGrantKind, string> = { full: "Full", fable: "Fable only", other: "Other" };

/** One credit line: a grant of Claude, or the account-level credits of Codex. Only a type with at least one left or listed. */
export interface ResetCreditLine {
  id: string;
  /** The type. A Codex credit is "full" or "fable" when its label says so, else "credit". */
  kind: ResetGrantKind | "credit";
  /** The type name for a grant or a labelled credit, "Reset credit" for an unlabelled Codex credit. */
  kindLabel: string;
  label: string;
  /** Resets left (a grant) or credits available (Codex). */
  left: number;
  /** The grant itself, for the action and the state text. Absent for a Codex credit. */
  grant?: ResetGrant;
  /** Provider expiry (ISO) of a grant. */
  endsAt?: string;
  /** Codex: the expiry text that the gateway sent when it gave no list of credits. */
  expiresText?: string;
  /** Codex: each credit with its exact expiry. An expired credit stays: that state carries information. */
  expiries?: { id: string; label?: string; endsAt: string }[];
  /** The limit row that carries the credit: the spend dialogs need it. */
  result: ToolLimitResult;
}

export interface ResetLines {
  /** Credit lines in provider order. Empty when the account has no credit of any type. */
  credits: ResetCreditLine[];
  /** The Claude cooldown, only while it is in the future and the account has a credit. */
  cooldownUntil?: string;
  /** Prior reset data remains after a failed read, only with a credit to show. */
  stale: boolean;
  /** When the provider last listed the credits, only with a credit to show. */
  capturedAt?: string;
  /** The last automatic reset claim, only when one exists. */
  lastClaim?: AutoResetLastClaim;
  /** The one compact line for a list card ("Reset credits: 2 Full, 1 Fable only"), or null. */
  compact: string | null;
}

/** The inputs: an `Account` (its limit rows and claim) or any object with the same two fields. */
export interface ResetLinesInput {
  limits: readonly ToolLimitResult[];
  claim?: AutoResetLastClaim | undefined;
  /** A retired or excluded account shows no claim line (the pool does not reset it). */
  leftOut?: boolean;
  autoResetSupported?: boolean;
}

function grantLines(reset: ManualResetInfo, result: ToolLimitResult): ResetCreditLine[] {
  const lines: ResetCreditLine[] = [];
  for (const g of reset.grants ?? []) {
    if (!(g.resetsLeft > 0)) continue;
    lines.push({
      id: g.id, kind: g.kind, kindLabel: GRANT_KIND_LABEL[g.kind], label: g.label ?? g.id, left: g.resetsLeft, grant: g,
      ...(g.endsAt ? { endsAt: g.endsAt } : {}), result,
    });
  }
  return lines;
}

function codexLines(reset: ManualResetInfo, result: ToolLimitResult): ResetCreditLine[] {
  const expiries = reset.creditExpiries ?? [];
  const left = Math.max(reset.availableCount, 0);
  if (left === 0 && expiries.length === 0) return [];
  const kind: ResetCreditLine["kind"] = /\bfull\b/i.test(reset.label ?? "") ? "full" : /\bfable\b/i.test(reset.label ?? "") ? "fable" : "credit";
  return [{
    id: `${result.identity.name}/credit`, kind, kindLabel: kind === "credit" ? "Reset credit" : GRANT_KIND_LABEL[kind], label: reset.label ?? "Reset credit",
    left: left > 0 ? left : expiries.length,
    ...(expiries.length > 0 ? { expiries } : reset.expiresAt ? { expiresText: reset.expiresAt } : {}), result,
  }];
}

/** The compact summary of the credit lines, grouped by type, or null for none. */
export function compactCredits(credits: readonly ResetCreditLine[]): string | null {
  if (credits.length === 0) return null;
  const counts = new Map<string, number>();
  for (const c of credits) counts.set(c.kindLabel, (counts.get(c.kindLabel) ?? 0) + c.left);
  return `Reset credits: ${[...counts].map(([name, n]) => `${n} ${name}`).join(", ")}`;
}

/** The only place that decides which reset lines an account shows. */
export function visibleResetLines(input: ResetLinesInput, nowMs: number = Date.now()): ResetLines {
  const credits: ResetCreditLine[] = [];
  let cooldownUntil: string | undefined;
  let stale = false;
  let capturedAt: string | undefined;
  for (const result of input.limits) {
    const reset = result.manualReset;
    if (!reset) continue;
    const lines = reset.grants ? grantLines(reset, result) : codexLines(reset, result);
    if (lines.length === 0) continue;
    credits.push(...lines);
    if (reset.stale) stale = true;
    if (reset.grantsCapturedAt && (!capturedAt || reset.grantsCapturedAt > capturedAt)) capturedAt = reset.grantsCapturedAt;
    if (reset.cooldownUntil && Date.parse(reset.cooldownUntil) > nowMs) cooldownUntil = reset.cooldownUntil;
  }
  const hasCredit = credits.length > 0;
  return {
    credits,
    ...(hasCredit && cooldownUntil ? { cooldownUntil } : {}),
    stale: hasCredit && stale,
    ...(hasCredit && capturedAt ? { capturedAt } : {}),
    ...(input.claim && input.autoResetSupported !== false && !input.leftOut ? { lastClaim: input.claim } : {}),
    compact: compactCredits(credits),
  };
}
