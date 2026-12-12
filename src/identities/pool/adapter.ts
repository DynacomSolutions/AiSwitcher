import type { Identity, ToolConfig } from "../types.ts";
import type { LockOptions } from "../claude-swap-lock.ts";
import type { ExtraUsageInfo, ManualResetInfo } from "../../cli/limits/types.ts";
import type { PoolIdentity } from "./swap-pool.ts";
import type { GeminiUltraUsage } from "../../gateway/gemini-ultra-report.ts";

/**
 * Provider-neutral swap pool contract. The core (ledger, chooseBest,
 * swapIfLimited, launcher hook, daemon loop) knows nothing about any
 * provider's credential layout; an adapter supplies the two provider-bound
 * halves: how to move credentials between a member and the pool folder, and
 * how to read a member's utilisation.
 */

export type SwapReason = "manual" | "auto" | "launch";

export interface SwapEvent {
  ts: string;
  pool: string;
  from: string | null;
  to: string;
  reason: SwapReason;
  /** A hard provider limit was observed for `from`; suppress it until reset. */
  hardLimitUntilMs?: number;
}

export type WriteBackOutcome =
  | "written"
  | "none-no-live-credentials"
  | "none-identical"
  | "none-member-newer"
  | "none-unknown-owner"
  | "none-account-mismatch"
  /** The owner's login belongs to the cluster gateway: a pool never writes a token back to it. */
  | "none-gateway-owned";

export interface SwapResult {
  pool: string;
  from: string | null;
  to: string;
  reason: SwapReason;
  /** True when the target was already active and credentials were in place. */
  noop: boolean;
  writeBack: WriteBackOutcome;
  notes: string[];
  /** Running sessions that cannot follow the swap (set by `notifySwapped`
   * for `liveSwap: false` adapters). */
  runningSessions?: number;
}

/** Minimum a usage reading must carry for the core to decide on it. */
export interface PoolUsage {
  status: "live" | "rate-limited" | "unavailable";
  /** Highest utilisation percent over the provider's windows, when known. */
  maxUtilization?: number;
  /** Optional per-window detail for display and generic reset scheduling. */
  windows?: Array<{
    label: string;
    utilization: number;
    resetsAt?: string;
    /** Set on a window that counts for one model only (e.g. "Fable"): it limits requests for that model, never the account. */
    model?: string;
  }>;
  /** Paid capacity the member can fall back on once its windows are full. */
  extraUsage?: ExtraUsageInfo;
  /** Claude reset grants (cedar_ember) of the member, for display and the console's spend buttons. */
  manualReset?: ManualResetInfo;
  /** Claude: the plan Anthropic reports for the login now (type and rate-limit tier), read again every hour. */
  plan?: { type: string; tier?: string; checkedAt: string; stale?: boolean };
  /** Other providers: the short plan display label from the limits fetch (codex planType, kimi membership, zai level). */
  planLabel?: string;
  error?: string;
  /** Gemini: a live reading with a part missing, and why (for example Google gave no weekly limit, so only the 5-hour limit shows). Never a failure. */
  note?: string;
  /** Gemini `google-ai-plan`: AIS cannot read the quota of this route, so the limit is unknown (never zero, never estimated). Holds and the ledger still show. */
  quotaUnknown?: true;
  /** Ultra monthly display data, separate from routing and reset windows. */
  geminiUltra?: GeminiUltraUsage;
  /** Internal binding to the AIS login generation. Never include it in an API response. */
  geminiUltraBinding?: string;
  retryAfterSeconds?: number;
  capturedAt: string;
  /** Gateway only: the last good figure, kept because the latest refresh failed or had no figure. Shown, never used to refuse. */
  stale?: boolean;
  /** Claude: the last raw provider usage body, redacted (no ids, tokens or emails). Only the admin limits route returns it. */
  providerBody?: unknown;
  /** Claude: when `providerBody` was read from the provider. */
  providerBodyAt?: string;
  /** Gateway only: the source answered and the member has no plan that can serve (no windows, or only untouched ones). It never blocks, never sets a reset and can never serve. */
  noPlan?: boolean;
}

export interface SwapCredentialsInput {
  pool: PoolIdentity;
  /** Live (non-retired) members of the pool. */
  members: Identity[];
  target: Identity;
  reason: SwapReason;
  lock?: LockOptions;
}

export interface PoolAdapter<U extends PoolUsage = PoolUsage> {
  tool: ToolConfig["toolName"];
  config: ToolConfig;
  /** True when a running session picks up swapped credentials on its next
   * turn (no restart needed). */
  liveSwap: boolean;
  /** Why an identity cannot be a pool member (e.g. not an OAuth login), or undefined. */
  memberProblem?(member: Identity): string | undefined;
  /** True when the pool folder already holds a credential store. */
  hasCredentials(configDir: string): boolean;
  /** Write back the pool's live grant to its owner, then atomically make the
   * pool folder carry the target's credentials. Does not touch the registry
   * or the ledger. */
  swapCredentials(input: SwapCredentialsInput): Promise<Omit<SwapResult, "reason">>;
  /** Utilisation of one member. `deps` is the caller's opaque dependency bag
   * (test hooks, fetch implementations). Never throws for provider errors. */
  fetchUsage(member: Identity, deps?: unknown): Promise<U>;
  /** Called by the core after the ledger append of a real swap. Best effort:
   * errors are swallowed. A `liveSwap: false` adapter uses it to tell running
   * sessions to relaunch; the returned count is surfaced on the result. */
  notifySwapped?(pool: PoolIdentity, from: string | null, to: string): Promise<{ sessions?: number } | void>;
  /** Repairs the pool folder if something outside the core damaged it (e.g. a
   * running session rewriting its own account, or a pool file holding another
   * member's grant). Called through the shared pool/heal.ts mechanic by the
   * scheduler each tick and by the launch check before its bootstrap/auto
   * decision, both under the pool lock. Optional. */
  heal?(pool: PoolIdentity, members: Identity[], lock?: LockOptions): Promise<string[]>;
}
