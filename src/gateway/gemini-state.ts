import type { ExtraUsageInfo } from "../cli/limits/types.ts";
import type { GeminiCreditBalance } from "./gemini-wire.ts";
import { GEMINI_CREDIT_TYPE } from "./gemini-settings.ts";

/**
 * In-memory state of the Gemini provider that the limits read-out shows: the credit balances that answers carried
 * (`remainingCredits`) and the holds the proxy set (a member held for a rate limit or a quota, a model with no capacity).
 * Both are per replica and are lost on a restart: they are observations, not decisions. A hold also ends by itself at its time.
 */

export type GeminiHoldKind = "rate" | "quota" | "model_capacity";

export interface GeminiHold {
  kind: GeminiHoldKind;
  /** Epoch ms when the hold ends. */
  until: number;
  /** The ErrorInfo reason or a short slug, never a message text from the upstream. */
  reason: string;
  /** Set for `model_capacity`: the model that has no room. */
  model?: string;
}

export interface GeminiCreditReading {
  balances: GeminiCreditBalance[];
  /** ISO time of the answer that carried them. */
  at: string;
}

export class GeminiState {
  private readonly credits = new Map<string, GeminiCreditReading>();
  private readonly holds = new Map<string, GeminiHold>();
  private readonly capacity = new Map<string, GeminiHold>();

  noteCredits(identity: string, balances: GeminiCreditBalance[], now: Date): void {
    this.credits.set(identity, { balances, at: now.toISOString() });
  }

  creditsOf(identity: string): GeminiCreditReading | undefined {
    return this.credits.get(identity);
  }

  setHold(identity: string, hold: GeminiHold): void {
    this.holds.set(identity, hold);
  }

  clearHold(identity: string): void {
    this.holds.delete(identity);
  }

  /** The holds that stand now for one member: its own hold and every model with no capacity. */
  holdsOf(identity: string, nowMs: number): GeminiHold[] {
    const out: GeminiHold[] = [];
    const own = this.holds.get(identity);
    if (own) {
      if (own.until > nowMs) out.push(own);
      else this.holds.delete(identity);
    }
    return [...out, ...this.modelBackoffs(nowMs)];
  }

  setModelBackoff(model: string, until: number, reason: string): void {
    this.capacity.set(model, { kind: "model_capacity", until, reason, model });
  }

  /** The end of the backoff of one model, or undefined when it has none now. */
  modelBackoffUntil(model: string | undefined, nowMs: number): number | undefined {
    if (model === undefined) return undefined;
    const b = this.capacity.get(model);
    if (!b) return undefined;
    if (b.until <= nowMs) {
      this.capacity.delete(model);
      return undefined;
    }
    return b.until;
  }

  modelBackoffs(nowMs: number): GeminiHold[] {
    for (const [model, b] of [...this.capacity]) if (b.until <= nowMs) this.capacity.delete(model);
    return [...this.capacity.values()];
  }
}

/**
 * The credit balance as "paid capacity past the plan windows" (the same block Claude extra usage and Codex credits use).
 * `enabled` says whether the owner setting sends `enabledCreditTypes`: with it off the balance is shown but Google does not draw it.
 */
export function creditExtraUsage(reading: GeminiCreditReading | undefined, enabled: boolean): ExtraUsageInfo | undefined {
  const balance = reading?.balances.find((b) => b.creditType === GEMINI_CREDIT_TYPE);
  if (!reading || !balance) return undefined;
  const amount = Number.isInteger(balance.amount) ? String(balance.amount) : String(Math.round(balance.amount * 100) / 100);
  return {
    enabled,
    available: enabled && balance.amount > 0,
    label: enabled ? `Google One AI credits: ${amount} left` : `Google One AI credits: ${amount} left (not drawn: the owner setting is off)`,
    capturedAt: reading.at,
  };
}
