import type { AutoResetLastClaim, AutoResetStatus } from "../../gateway/auto-reset-view.ts";
import type { GeminiUltraUsage } from "../../gateway/gemini-ultra-report.ts";
import type { Identity, ToolConfig } from "../../identities/types.ts";

/** Generic bucket derived from a window's actual duration/semantics, not
 * hardcoded per tool — a Codex "primary" window might be a 5h session or a
 * 7d week depending on the account, and Grok's currentPeriod.type might be
 * WEEKLY or MONTHLY depending on subscription tier. Whichever categories
 * turn up in real data are the only ones ever rendered — no empty rows for
 * categories nothing reported. */
export type LimitCategory = "session" | "week" | "month" | "other";

export interface LimitWindow {
  /** Raw/human label as reported by the tool, e.g. "session (5h)", "week (all)", "week (Fable)". */
  label: string;
  category: LimitCategory;
  usedPercent: number;
  /** Already human-formatted (tools return this in wildly different raw
   * shapes — unix seconds, ISO strings, locale strings — so each adapter
   * normalizes to one display string here rather than pushing that
   * conversion into the report renderer). */
  resetsAt?: string;
  /** Reset instant as epoch milliseconds, when the adapter knows it exactly. */
  resetsAtMs?: number;
  /** Extra free-text status, e.g. "credits depleted". */
  note?: string;
  /** A weekly window scoped to one model (claude `weekly_scoped`): the model's display name, e.g. "Fable". */
  model?: string;
}

/** "pending" is a display-only state a fetch result never actually settles
 * into — it's what limits/dispatch.ts's live TTY render seeds a row with
 * before that identity's fetch has resolved, so report.ts has something to
 * render a spinner for. No fetcher (claude-limits.ts etc.) ever returns it. */
export type LimitFetchStatus = "live" | "cached" | "unavailable" | "pending";

/**
 * Whether this identity is currently drawing on real, billed usage beyond its
 * included subscription/plan quota — the actual-money counterpart to `ais
 * usage`'s tokscale-estimated "token cost", which is never real spend (it's a
 * public-pricing valuation of token counts, paid or not). Only claude, codex,
 * and kimi have any such concept at all: confirmed live that zai's Coding
 * Plan hard-stops with no overage mechanism, and no evidence of one was found
 * for grok's consumer plan either — both fetchers simply never set this
 * field. `undefined` on a ToolLimitResult therefore means "not applicable to
 * this tool" OR "couldn't be determined this time", never "confirmed no
 * overage" — an absent field is not itself a negative result.
 */
export interface OverageInfo {
  /** True when extra/paid usage is currently active. Each fetcher's own
   * comment documents exactly what its source signal can and can't
   * distinguish (kimi's is a real spent-this-month figure; claude's is a
   * live status line; codex's is only a "blocked by a spend cap" signal, not
   * a confirmed "actively spending" one — see codex-limits.ts). */
  active: boolean;
  /** Human-readable status, rendered directly in the report (e.g. "using
   * extra usage", "extra usage: $4.20 of $20.00 cap this month"). */
  label: string;
  /** Real dollars spent on overage this period. Only kimi's API exposes an
   * actual figure — always undefined for claude/codex, which only expose a
   * boolean-ish status. */
  spentUsd?: number;
  /** Configured monthly overage spend cap, when known. Only kimi. */
  limitUsd?: number;
}

/**
 * A manual rate-limit reset the account can spend right now to wipe its
 * active usage window(s) early, instead of waiting for the scheduled
 * resetsAt rollover — e.g. OpenAI grants some Codex accounts "Full reset
 * (Weekly + 5 hr)" credits (confirmed live 2026-09-04: two team accounts on
 * this machine each held `rateLimitResetCredits.availableCount: 1` with one
 * `status: "available"` credit). This is an ACTION the user can take in the
 * provider's own UI/CLI, not a scheduled event; absence of this field means
 * the provider exposes no such concept or nothing is currently available.
 * Codex (reset credits) and Claude (`/limit-reset` grants) surface it;
 * other providers' adapters simply never set it.
 */
export interface ManualResetInfo {
  /** How many resets can be used right now (the wire's own availableCount
   * where provided, else derived from the credits list). */
  availableCount: number;
  /** Provider's own title for the grant, e.g. "Full reset (Weekly + 5 hr)". */
  label?: string;
  /** When the grant itself expires, human-formatted by the adapter. */
  expiresAt?: string;
  /** Claude only: every reset grant the account holds (cedar_ember), usable or not, so Fable-only grants show too. */
  grants?: ResetGrant[];
  /** Claude only: the account cannot spend a reset before this instant (ISO). */
  cooldownUntil?: string;
  /** Claude only: when the provider last reported the grant list (ISO). Anthropic sends it only near a limit. */
  grantsCapturedAt?: string;
  /** True when prior reset data remains after the latest read failed or omitted it. */
  stale?: boolean;
  /** Codex only: each available credit with its exact expiry (ISO), for the reset-expiry push. */
  creditExpiries?: { id: string; label?: string; endsAt: string }[];
  /** Codex only: when the gateway read the credit list from OpenAI (ISO). A stale list keeps the time of its own read. */
  readAt?: string;
}

/** What one reset grant clears: every limit, only the Fable model's weekly limit, or something not recognised. */
export type ResetGrantKind = "full" | "fable" | "other";

/** One Claude reset grant from the usage body's `cedar_ember.grants` (or `exhausted`). */
export interface ResetGrant {
  id: string;
  label?: string;
  kind: ResetGrantKind;
  resetsLeft: number;
  /** Spendable right now (the wire's own usable_now when sent). */
  usableNow: boolean;
  paused: boolean;
  /** When the grant ends (ISO). */
  endsAt?: string;
}

/** Paid capacity past the standard windows: Claude extra usage, Codex credits. */
export interface ExtraUsageInfo {
  /** Switched on for the account. */
  enabled: boolean;
  /** Enabled and not exhausted: the account keeps working once its windows are at 100%. */
  available: boolean;
  /** Share of the monthly extra-usage cap spent, 0-100, when the provider reports one. */
  usedPercent?: number;
  label: string;
  /** Carried over from the last successful read because the current one failed; `capturedAt` is when that read happened. */
  stale?: boolean;
  capturedAt?: string;
}

/**
 * A hold the gateway sets on a member or a model (Gemini): a rate or quota hold of the member, or a model with no capacity.
 * It shows next to the windows, so a reader sees why a member rests and when it serves again.
 */
export interface LimitHold {
  kind: "rate" | "quota" | "model_capacity";
  /** ISO time when the hold ends. */
  until: string;
  /** A Google reason code or a short slug, never the upstream's message text. */
  reason: string;
  model?: string;
  /** Quota holds: the model family that has no quota; the other families of the member still serve. */
  family?: string;
  /** The gateway replica (pod) that set this hold. Holds live in the memory of one replica, so a different replica may not show it. */
  replica?: string;
}

/**
 * The gateway ledger of one account over a window: requests and tokens the gateway served for this identity only.
 * `ok` has activity, `no-activity` means the gateway saw no request in the window, `error` means the ledger could not be read.
 * It is usage, never a quota: it says nothing about what Google allows.
 */
export interface LimitLedger {
  status: "ok" | "no-activity" | "error";
  /** ISO start and end of the window. */
  since: string;
  until: string;
  days: number;
  requests?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  error?: string;
}

/** The tool of a limits row: a wrapped tool, or `gemini` (Google One AI Ultra), which has no wrapper and is read from the gateway only. */
export type LimitsToolName = ToolConfig["toolName"] | "gemini";

export interface ToolLimitResult {
  toolName: LimitsToolName;
  /** The upstream provider these windows belong to — the report's grouping
   * key, per the provider-first views rule (the tool/wrapper is collection
   * provenance, not a reporting dimension). For the six 1:1 tools this is
   * just providerForTool(toolName); the multi-provider clients (pi, opencode)
   * set one result per provider they can actually answer for, so a single Pi
   * identity can contribute a Kimi row and a Z.ai row at once. Canonical
   * aliases come from usage/providers.ts. */
  provider: string;
  identity: Identity;  windows: LimitWindow[];
  status: LimitFetchStatus;
  /** Human-readable reason when status is "unavailable" (not authenticated,
   * binary missing, RPC error, ...) — always set together with an empty
   * `windows` array. */
  error?: string;
  /** ISO timestamp of when this snapshot was actually captured — "now" for a
   * live fetch, the source data's own timestamp for a cached/log-scraped one. */
  capturedAt?: string;
  /** See OverageInfo. Absent whenever the tool has no overage concept, or a
   * live fetch didn't happen (pending/unavailable/cached results never set
   * this). */
  overage?: OverageInfo;
  /** See ManualResetInfo. Present only when the provider reports at least
   * one usable manual reset right now. */
  manualReset?: ManualResetInfo;
  /** The automatic reset setting of a pool row. */
  autoReset?: AutoResetStatus;
  /** The last claim that a pool made on this member. Read only: a member has no setting. */
  autoResetClaim?: AutoResetLastClaim;
  /** True when the Gateway credential store owns this provider identity. */
  gatewayManaged?: boolean;
  /** Claude gateway rows: the provider's usage body says the member has no 5-hour session limit (`five_hour` is null or missing). The console then shows a session row with no percentage. */
  noSessionLimit?: true;
  /** Claude gateway rows, only when the console is asked for raw bodies (`/api/limits?raw=1`): the last raw provider usage body, with ids, tokens and emails redacted. */
  providerBody?: unknown;
  /** When `providerBody` was read from the provider. */
  providerBodyAt?: string;
  /** True when the gateway reports the stored login dead (the provider refused its refresh token): only a new sign-in helps. */
  loginRevoked?: true;
  /** Gateway rows: true when the identity is in the provider's gateway pool, false when only a pinned app lists it. Absent: an older gateway that does not say. */
  gatewayPoolMember?: boolean;
  /** See ExtraUsageInfo. Present only on a live fetch that reported it. */
  extraUsage?: ExtraUsageInfo;
  /** Holds that stand now (Gemini). Absent when none. */
  holds?: LimitHold[];
  /** Google AI Ultra: the quota is unknown because AIS cannot read it. `error` holds the reason. This is no failure and no zero. */
  quotaUnknown?: true;
  /** Provider allowance from the account's last OpenClaw report. */
  geminiUltra?: GeminiUltraUsage;
  /** Gemini: this account's own gateway traffic over a window (ledger), never a quota figure. */
  ledger?: LimitLedger;
  /** Gemini: a live reading with a part missing, and why (for example Google gave no weekly limit). Shown next to the windows, never a failure. */
  note?: string;
  /** Short human-readable account plan label, e.g. "Max 20x", "Pro", "Team",
   * "Plus", "Standard", "Go". Set only from real wire data the provider
   * exposes (claude's profile plan, codex's planType, kimi's membership level,
   * zai's quota level, an active OpenCode Go quota read). Absent means the
   * provider exposes no plan or it could not be read: render nothing then,
   * never a guessed label. */
  plan?: string;
}

/** What a single-provider fetcher returns: a complete result EXCEPT the
 * provider stamp, which limits/collect.ts's singleToolFetcher applies from
 * the tool it fetched for (1:1 tools always map to one provider, so the
 * fetcher doesn't need to know its own tool name). The multi-provider
 * adapters (pi/opencode) construct full ToolLimitResults themselves — only
 * they know which upstream each answer came from. Typing the fetchers this
 * narrow keeps the stamping in exactly one place, compiler-enforced. */
export type FetchedLimitResult = Omit<ToolLimitResult, "provider">;
