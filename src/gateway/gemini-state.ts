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
  /** Set for a quota hold: the model family that has no quota (`Gemini`, `Third-party`, `Argon`). Other families of the same member still serve. */
  family?: string;
}

export interface GeminiCreditReading {
  balances: GeminiCreditBalance[];
  /** ISO time of the answer that carried them. */
  at: string;
}

/** How long a live model list is kept for the model bound. */
const LIVE_MODELS_TTL_MS = 30_000;
/** A list that could not be read again is used for this long at most; later, the model bound answers 503. */
const LIVE_MODELS_STALE_MS = 10 * 60_000;

/** The last list when it is not older than the stale limit. */
function staleIds(have: { at: number; ids: Set<string> } | undefined, nowMs: number): Set<string> | undefined {
  return have && nowMs - have.at < LIVE_MODELS_STALE_MS ? have.ids : undefined;
}

export class GeminiState {
  /**
   * `replica` names the gateway replica (pod) that owns this memory. Holds and credit balances are per replica and are not shared
   * through the store, so every line the read-out builds from them says which replica saw it.
   */
  constructor(readonly replica?: string) {}

  private readonly modelSets = new Map<string, { at: number; ids: Set<string> }>();
  private readonly modelLoads = new Map<string, Promise<Set<string> | undefined>>();

  /**
   * The model ids of an app's live pool list (the list `GET models` answers), for the model bound of a Gemini model call. The list is
   * read through `load` and kept for 30 seconds; concurrent calls share one read. When a read fails, the last list is used (and kept), and
   * with no earlier list the answer is `undefined`: the caller says so, it never lets an unchecked model through.
   */
  async liveModels(app: string, nowMs: number, load: () => Promise<Set<string>>): Promise<Set<string> | undefined> {
    const have = this.modelSets.get(app);
    if (have && nowMs - have.at < LIVE_MODELS_TTL_MS) return have.ids;
    const running = this.modelLoads.get(app);
    if (running) return (await running) ?? staleIds(have, nowMs);
    const read = load().then(
      (ids) => {
        if (ids.size === 0) return undefined;
        this.modelSets.set(app, { at: nowMs, ids });
        return ids;
      },
      () => undefined,
    );
    this.modelLoads.set(app, read);
    try {
      return (await read) ?? staleIds(have, nowMs);
    } finally {
      this.modelLoads.delete(app);
    }
  }

  private readonly credits = new Map<string, GeminiCreditReading>();
  private readonly holds = new Map<string, GeminiHold>();
  private readonly capacity = new Map<string, GeminiHold>();
  private readonly quotaGenerations = new Map<string, { generation: number; recovered: boolean }>();
  private quotaSequence = 0;

  noteCredits(identity: string, balances: GeminiCreditBalance[], now: Date): void {
    this.credits.set(identity, { balances, at: now.toISOString() });
  }

  creditsOf(identity: string): GeminiCreditReading | undefined {
    return this.credits.get(identity);
  }

  private static key(identity: string, family: string | undefined): string {
    return `${identity}\u0000${family ?? ""}`;
  }

  noteQuotaRefusal(identity: string, family: string | undefined): number {
    const generation = ++this.quotaSequence;
    this.quotaGenerations.set(GeminiState.key(identity, family), { generation, recovered: false });
    return generation;
  }

  noteQuotaRecovery(identity: string, family: string | undefined, generation: number): void {
    const latest = this.quotaGenerations.get(GeminiState.key(identity, family));
    if (latest?.generation === generation) latest.recovered = true;
  }

  quotaRecoveredSince(identity: string, family: string | undefined, generation: number): boolean {
    const latest = this.quotaGenerations.get(GeminiState.key(identity, family));
    return latest !== undefined && latest.generation >= generation && latest.recovered;
  }

  setHold(identity: string, hold: GeminiHold): void {
    this.holds.set(GeminiState.key(identity, hold.family), hold);
  }

  /** Ends the member-wide hold and the hold of one family (the family a served request belonged to). */
  clearHold(identity: string, family?: string): void {
    this.holds.delete(GeminiState.key(identity, undefined));
    if (family !== undefined) this.holds.delete(GeminiState.key(identity, family));
  }

  /** Ends exactly one hold: the member-wide one, or the one of `family`. */
  dropHold(identity: string, family?: string): void {
    this.holds.delete(GeminiState.key(identity, family));
  }

  /** The holds that stand now for one member: its own holds (member-wide and per family) and every model with no capacity. */
  holdsOf(identity: string, nowMs: number): GeminiHold[] {
    const out: GeminiHold[] = [];
    const prefix = `${identity}\u0000`;
    for (const [k, h] of [...this.holds]) {
      if (!k.startsWith(prefix)) continue;
      if (h.until > nowMs) out.push(h);
      else this.holds.delete(k);
    }
    return [...out, ...this.modelBackoffs(nowMs)];
  }

  /** The holds of one member as a limits row shows them: ISO times, the family of a quota hold and the replica that holds them. */
  holdRowsOf(identity: string, nowMs: number): Array<{ kind: GeminiHoldKind; until: string; reason: string; model?: string; family?: string; replica?: string }> {
    return this.holdsOf(identity, nowMs).map((h) => ({
      kind: h.kind,
      until: new Date(h.until).toISOString(),
      reason: h.reason,
      ...(h.model !== undefined ? { model: h.model } : {}),
      ...(h.family !== undefined ? { family: h.family } : {}),
      ...(this.replica ? { replica: this.replica } : {}),
    }));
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
export function creditExtraUsage(reading: GeminiCreditReading | undefined, enabled: boolean, replica?: string): ExtraUsageInfo | undefined {
  const balance = reading?.balances.find((b) => b.creditType === GEMINI_CREDIT_TYPE);
  if (!reading || !balance) return undefined;
  const amount = Number.isInteger(balance.amount) ? String(balance.amount) : String(Math.round(balance.amount * 100) / 100);
  return {
    enabled,
    available: enabled && balance.amount > 0,
    label: `${enabled ? `Google One AI credits: ${amount} left` : `Google One AI credits: ${amount} left (not drawn: the owner setting is off)`}${replica ? `; seen by gateway replica ${replica} only` : ""}`,
    capturedAt: reading.at,
  };
}
