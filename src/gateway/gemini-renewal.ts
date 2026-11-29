import { memberStoreRoot } from "../identities/gateway-members.ts";
import { isGeminiIdentityExcluded } from "../identities/gemini-eligibility.ts";
import { ensureFreshGeminiGrant, GEMINI_RENEW_BEFORE_MS, listGeminiIdentities, readGeminiBlocked, readGeminiRevoked, type EnsureOptions } from "../identities/gemini-grant.ts";
import { GeminiLoginError, isGoogleBlock } from "../identities/gemini-oauth.ts";

/**
 * Idle keep-alive of the stored Google One AI logins (provider "gemini"). One pass renews every login whose access token has
 * less than GEMINI_RENEW_BEFORE_MS left, through ensureFreshGeminiGrant, so the refresh lock and the single-use token rules
 * are the ones a request-time refresh follows. A dead login (invalid_grant) is marked and skipped on every later pass until a new
 * sign-in. An identity that Google blocked (403 TOS_VIOLATION or 412, marker login-blocked.json) is skipped with no call to Google
 * until a later sign-in. A retired identity, a pool or an identity that no registry holds (deleted) is not touched at all (gemini-eligibility.ts): no call, no counter.
 * Outcomes go to the keep-alive counter with provider "gemini": renewed, fresh, dead, blocked, failed.
 */

/** The pass runs on this tick; a token lives about an hour and is renewed with 10 minutes to spare. */
export const GEMINI_KEEP_ALIVE_TICK_MS = 5 * 60_000;

export type GeminiKeepAliveOutcome = "renewed" | "fresh" | "dead" | "blocked" | "failed";

export interface GeminiKeepAliveDeps {
  root?: string;
  now?: () => number;
  ensure?: (identity: string, opts: EnsureOptions) => ReturnType<typeof ensureFreshGeminiGrant>;
  metrics?: { keepAlive(provider: string, outcome: string): void };
  shouldStop?: () => boolean;
  /** True when the identity must be left alone (retired, a pool, or in no registry). Default: the registries (isGeminiIdentityExcluded). */
  excluded?: (identity: string) => Promise<boolean>;
  /** Logs a line without a token (identity, outcome, reason code). */
  log?: (line: string) => void;
  fetchImpl?: EnsureOptions["fetchImpl"];
}

export async function geminiKeepAliveOnce(deps: GeminiKeepAliveDeps = {}): Promise<Record<string, GeminiKeepAliveOutcome>> {
  const root = deps.root ?? memberStoreRoot();
  const now = deps.now ?? Date.now;
  const ensure = deps.ensure ?? ensureFreshGeminiGrant;
  const excluded = deps.excluded ?? ((identity: string) => isGeminiIdentityExcluded(identity));
  const out: Record<string, GeminiKeepAliveOutcome> = {};
  for (const identity of await listGeminiIdentities(root)) {
    if (deps.shouldStop?.()) break;
    // An eligibility error skips the identity: a renewal must never run for a login that may be retired or deleted.
    if (await excluded(identity).catch(() => true)) continue;
    let outcome: GeminiKeepAliveOutcome;
    if (await readGeminiRevoked(identity, root)) outcome = "dead";
    else if (await readGeminiBlocked(identity, root)) outcome = "blocked";
    else {
      try {
        const before = now();
        const grant = await ensure(identity, { root, now, renewBeforeMs: GEMINI_RENEW_BEFORE_MS, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) });
        outcome = grant.refreshedAt !== undefined && grant.refreshedAt >= before ? "renewed" : "fresh";
      } catch (err) {
        outcome = isGoogleBlock(err) ? "blocked" : err instanceof GeminiLoginError && (err.code === "invalid_grant" || err.code === "login_dead") ? "dead" : "failed";
        if (outcome === "failed") deps.log?.(`gateway: gemini keep-alive for ${identity} failed (${err instanceof GeminiLoginError ? err.code : "error"})`);
      }
    }
    out[identity] = outcome;
    deps.metrics?.keepAlive("gemini", outcome);
  }
  return out;
}
