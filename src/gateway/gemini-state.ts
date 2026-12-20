import type { ExtraUsageInfo } from "../cli/limits/types.ts";
import { AGY_QUOTA_TTL_MS, type AgyQuotaReceipt } from "../shared/agy-quota.ts";
import type { GeminiCreditBalance } from "./gemini-wire.ts";
import { GEMINI_CREDIT_TYPE } from "./gemini-settings.ts";
import { SwrCache, type HoardKvClient, type SwrEnvelope } from "./kv-cache.ts";

/**
 * In-memory state of the Gemini provider that the limits read-out shows: the credit balances that answers carried
 * (`remainingCredits`) and the cached live model lists. Per replica, lost on a restart: observations, never decisions.
 * The gateway keeps no Gemini hold (owner rule, 7 Dec 2026): no request is refused from stored state.
 */

export interface GeminiCreditReading {
  balances: GeminiCreditBalance[];
  /** ISO time of the answer that carried them. */
  at: string;
}

/** How long a live model list stays fresh before background revalidation. */
const LIVE_MODELS_FRESH_MS = 10 * 60_000;
/** How long a cached live model list may serve stale while revalidating. */
const LIVE_MODELS_STALE_MS = 24 * 60 * 60_000;
/** Memory bound of the per-conversation prompt counts (see `notePromptTokens`). */
const PROMPT_COUNT_SESSIONS = 10_000;
const AGY_QUOTA_PREFIX = "gemini-agy-quota:";

function isQuotaReceipt(value: unknown): value is AgyQuotaReceipt {
  const receipt = value as Partial<AgyQuotaReceipt> | undefined;
  return Number.isSafeInteger(receipt?.startedAt) && (receipt?.resetAt === null || Number.isSafeInteger(receipt?.resetAt));
}

export class GeminiState {
  private readonly modelCache: SwrCache<string[]>;
  private readonly quotaReceipts: SwrCache<AgyQuotaReceipt>;
  private readonly modelSetCache = new Map<string, { list: string[]; set: Set<string> }>();

  /**
   * `replica` names the gateway replica (pod) that owns this memory. Credit balances are per replica and are not shared
   * through the store, so every line the read-out builds from them says which replica saw it.
   */
  constructor(readonly replica?: string, private readonly kv?: HoardKvClient) {
    this.quotaReceipts = new SwrCache({
      prefix: AGY_QUOTA_PREFIX,
      freshTtlMs: AGY_QUOTA_TTL_MS,
      staleTtlMs: AGY_QUOTA_TTL_MS,
      kv,
      validate: isQuotaReceipt,
    });
    this.modelCache = new SwrCache<string[]>({
      prefix: "gemini-models:",
      freshTtlMs: LIVE_MODELS_FRESH_MS,
      staleTtlMs: LIVE_MODELS_STALE_MS,
      kv,
      validate: (v): v is string[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string"),
    });
  }

  /**
   * The reset time (epoch ms) that the Ultra usage reader gave for a member whose plan allowance Google refused (per replica).
   * It is an observation of Google's own time, never a hold: no request is refused from it. It only spares the next refusal a read
   * of the slow reader. A time in the past is dropped.
   */
  private readonly allowanceResets = new Map<string, number>();

  noteAllowanceReset(app: string, member: string, resetAtMs: number): void {
    this.allowanceResets.set(JSON.stringify([app, member]), resetAtMs);
  }

  allowanceReset(app: string, member: string, nowMs: number): number | undefined {
    const key = JSON.stringify([app, member]);
    const at = this.allowanceResets.get(key);
    if (at === undefined) return undefined;
    if (at <= nowMs) {
      this.allowanceResets.delete(key);
      return undefined;
    }
    return at;
  }

  noteQuotaReceipt(app: string, key: string, model: string, receipt: AgyQuotaReceipt, nowMs: number): void {
    this.quotaReceipts.set(JSON.stringify([app, key, model]), receipt, nowMs);
  }

  async quotaReceipt(app: string, key: string, model: string, nowMs: number): Promise<AgyQuotaReceipt | undefined> {
    const cacheKey = JSON.stringify([app, key, model]);
    const local = this.quotaReceipts.peek(cacheKey, nowMs);
    if (!this.kv) return local;
    // A previous lookup may have read this key on another replica. Read KV again for the newest refusal.
    const shared = await this.kv.getJson<SwrEnvelope<AgyQuotaReceipt>>(AGY_QUOTA_PREFIX + cacheKey);
    if (shared && shared.freshUntil > nowMs && isQuotaReceipt(shared.value) && (!local || shared.value.startedAt >= local.startedAt)) return shared.value;
    return local;
  }

  private toSet(app: string, list: string[] | undefined): Set<string> | undefined {
    if (!list || list.length === 0) return undefined;
    const cached = this.modelSetCache.get(app);
    if (cached && cached.list === list) return cached.set;
    const set = new Set(list);
    this.modelSetCache.set(app, { list, set });
    return set;
  }

  /** Returns the cached live model ids for `app` if present and within the stale window, without triggering a network read. */
  cachedLiveModels(app: string, nowMs: number): ReadonlySet<string> | undefined {
    return this.toSet(app, this.modelCache.peek(app, nowMs));
  }

  /** Stores a freshly read live model list for `app` (for example from `GET /models`). */
  noteLiveModels(app: string, ids: Set<string>, nowMs: number): void {
    if (ids.size === 0) return;
    this.modelCache.set(app, [...ids], nowMs);
  }

  /** Clears the cached live model list for `app` so the next read refreshes cleanly. */
  invalidateLiveModels(app: string): void {
    this.modelSetCache.delete(app);
    this.modelCache.invalidate(app);
  }

  /**
   * The model ids of an app's live pool list (the list `GET models` answers). Backed by L1 memory and optional L2 HoardDB KV
   * with stale-while-revalidate: fresh hits return immediately, stale hits return immediately and revalidate in the background,
   * and concurrent misses share one upstream load.
   */
  async liveModels(app: string, nowMs: number, load: () => Promise<Set<string>>): Promise<Set<string> | undefined> {
    const list = await this.modelCache.get(
      app,
      async () => {
        const ids = await load();
        return ids.size > 0 ? [...ids] : undefined;
      },
      nowMs,
    );
    return this.toSet(app, list);
  }

  /**
   * The last prompt token count Google measured per conversation (app, session, model), from successful Google AI Ultra turns.
   * It is read only to prove a context overflow when Google answers its generic 400. Per replica, an observation, never a decision.
   * The map holds `PROMPT_COUNT_SESSIONS` entries at most (memory bound): the least recently noted conversation leaves first.
   */
  private readonly promptCounts = new Map<string, number>();

  notePromptTokens(app: string, session: string, model: string, tokens: number): void {
    if (!Number.isSafeInteger(tokens) || tokens <= 0) return;
    const key = JSON.stringify([app, session, model]);
    this.promptCounts.delete(key);
    this.promptCounts.set(key, tokens);
    while (this.promptCounts.size > PROMPT_COUNT_SESSIONS) {
      const oldest = this.promptCounts.keys().next().value;
      if (oldest === undefined) break;
      this.promptCounts.delete(oldest);
    }
  }

  lastPromptTokens(app: string, session: string, model: string): number | undefined {
    return this.promptCounts.get(JSON.stringify([app, session, model]));
  }

  private readonly credits = new Map<string, GeminiCreditReading>();

  noteCredits(identity: string, balances: GeminiCreditBalance[], now: Date): void {
    this.credits.set(identity, { balances, at: now.toISOString() });
  }

  creditsOf(identity: string): GeminiCreditReading | undefined {
    return this.credits.get(identity);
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
