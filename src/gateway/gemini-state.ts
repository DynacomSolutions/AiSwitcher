import type { ExtraUsageInfo } from "../cli/limits/types.ts";
import type { GeminiCreditBalance, GeminiResetSource } from "./gemini-wire.ts";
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

export interface GeminiHoldTiming {
  observedAt: number;
  model?: string;
  reset?: { at: number; source: GeminiResetSource };
  retry?: { at: number; source: "retry_after" | "retry_info" };
}

export interface GeminiHoldRow extends Omit<GeminiHold, "until"> {
  until: string;
  replica?: string;
  providerObservedAt?: string;
  providerReset?: { at: string; source: GeminiResetSource };
  providerRetry?: { at: string; source: "retry_after" | "retry_info" };
}

export interface GeminiCreditReading {
  balances: GeminiCreditBalance[];
  /** ISO time of the answer that carried them. */
  at: string;
}

/** How long a live model list is kept before a refresh read. */
const LIVE_MODELS_TTL_MS = 30_000;
/** A cached live model list is reused for this long at most before expiring. */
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
  private readonly modelGen = new Map<string, number>();

  /** Returns the cached live model ids for `app` if present and within the stale window, without triggering a network read. */
  cachedLiveModels(app: string, nowMs: number): ReadonlySet<string> | undefined {
    return staleIds(this.modelSets.get(app), nowMs);
  }

  /** Stores a freshly read live model list for `app` (for example from `GET /models`). */
  noteLiveModels(app: string, ids: Set<string>, nowMs: number): void {
    if (ids.size === 0) return;
    this.modelSets.set(app, { at: nowMs, ids });
  }

  /** Clears the cached live model list for `app` so the next read refreshes cleanly. */
  invalidateLiveModels(app: string): void {
    this.modelSets.delete(app);
    this.modelGen.set(app, (this.modelGen.get(app) ?? 0) + 1);
  }

  /**
   * The model ids of an app's live pool list (the list `GET models` answers). The list is read through `load` and kept for
   * 30 seconds; concurrent calls share one read. When a read fails, the last list is used (and kept) until the stale limit.
   */
  async liveModels(app: string, nowMs: number, load: () => Promise<Set<string>>): Promise<Set<string> | undefined> {
    const have = this.modelSets.get(app);
    if (have && nowMs - have.at < LIVE_MODELS_TTL_MS) return have.ids;
    const running = this.modelLoads.get(app);
    if (running) return (await running) ?? staleIds(this.modelSets.get(app), nowMs);
    const gen = this.modelGen.get(app) ?? 0;
    const read = load().then(
      (ids) => {
        if (ids.size === 0) return undefined;
        if ((this.modelGen.get(app) ?? 0) === gen) this.modelSets.set(app, { at: nowMs, ids });
        return ids;
      },
      () => undefined,
    );
    this.modelLoads.set(app, read);
    try {
      return (await read) ?? staleIds(this.modelSets.get(app), nowMs);
    } finally {
      if (this.modelLoads.get(app) === read) this.modelLoads.delete(app);
    }
  }

  private readonly credits = new Map<string, GeminiCreditReading>();
  private readonly holds = new Map<string, { hold: GeminiHold; timing?: GeminiHoldTiming }>();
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

  quotaGeneration(identity: string, family: string | undefined): number | undefined {
    return this.quotaGenerations.get(GeminiState.key(identity, family))?.generation;
  }

  setHold(identity: string, hold: GeminiHold, timing?: GeminiHoldTiming): void {
    this.holds.set(GeminiState.key(identity, hold.family), { hold, timing });
  }

  /** Ends the member-wide hold and the hold of one family (the family a served request belonged to). */
  clearHold(identity: string, family?: string): void {
    this.dropHold(identity);
    if (family !== undefined) this.dropHold(identity, family);
  }

  /** Ends exactly one hold: the member-wide one, or the one of `family`. */
  dropHold(identity: string, family?: string): void {
    this.holds.delete(GeminiState.key(identity, family));
  }

  private memberHolds(identity: string, nowMs: number): Array<{ hold: GeminiHold; timing?: GeminiHoldTiming }> {
    const out: Array<{ hold: GeminiHold; timing?: GeminiHoldTiming }> = [];
    const prefix = `${identity}\u0000`;
    for (const [k, entry] of this.holds) {
      if (!k.startsWith(prefix)) continue;
      if (entry.hold.until > nowMs) out.push(entry);
      else this.holds.delete(k);
    }
    return out;
  }

  /** Provider timing for an active account-wide or family hold. */
  timingOf(identity: string, family: string | undefined, nowMs: number): GeminiHoldTiming | undefined {
    const entry = this.holds.get(GeminiState.key(identity, family));
    return entry && entry.hold.until > nowMs ? entry.timing : undefined;
  }

  /** The active holds of one member and the active model backoffs. */
  holdsOf(identity: string, nowMs: number): GeminiHold[] {
    return [...this.memberHolds(identity, nowMs).map(({ hold }) => hold), ...this.modelBackoffs(nowMs)];
  }

  /** The holds of one member as a limits row shows them: ISO times, the family of a quota hold and the replica that holds them. */
  holdRowsOf(identity: string, nowMs: number): GeminiHoldRow[] {
    const entries = [...this.memberHolds(identity, nowMs), ...this.modelBackoffs(nowMs).map((hold) => ({ hold, timing: undefined }))];
    return entries.map(({ hold: h, timing }) => ({
      kind: h.kind,
      until: new Date(h.until).toISOString(),
      reason: h.reason,
      ...(h.model !== undefined ? { model: h.model } : {}),
      ...(h.family !== undefined ? { family: h.family } : {}),
      ...(timing ? { providerObservedAt: new Date(timing.observedAt).toISOString() } : {}),
      ...(timing?.reset ? { providerReset: { at: new Date(timing.reset.at).toISOString(), source: timing.reset.source } } : {}),
      ...(timing?.retry ? { providerRetry: { at: new Date(timing.retry.at).toISOString(), source: timing.retry.source } } : {}),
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
