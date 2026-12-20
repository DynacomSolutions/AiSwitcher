import type { PoolUsage } from "../identities/pool/adapter.ts";
import { formatLimitTimes } from "../shared/limit-times.ts";
import { GATEWAY_ERROR_HEADER } from "./errors.ts";
import { RESET_SETTLE_BUFFER_SEC } from "./native-limit.ts";

/**
 * The refusal the gateway gives when its own reserve is reached on every Gemini pool member (owner rule, 7 Dec 2026).
 * It has the native shape of a Google quota refusal, so the client snoozes until the reset and wakes after it: HTTP 429, `error.status`
 * RESOURCE_EXHAUSTED, an `ErrorInfo` with reason QUOTA_EXHAUSTED and the metadata `model`, `quotaResetTimeStamp` and `quotaResetDelay`,
 * a `RetryInfo` with `retryDelay`, and the `retry-after` header. The reset is computed from the usage windows of the requested
 * model; a refusal with no known reset is never built (the caller sends the request to Google instead).
 */
const ERROR_INFO = "type.googleapis.com/google.rpc.ErrorInfo";
const RETRY_INFO = "type.googleapis.com/google.rpc.RetryInfo";
const DOMAIN = "cloudcode-pa.googleapis.com";
export const GEMINI_RESERVE_REASON = "reserve";

export function geminiReserveResetAt(resetAtMs: number): number {
  return (Math.ceil(resetAtMs / 1000) + RESET_SETTLE_BUFFER_SEC) * 1000;
}

/**
 * The earliest time (epoch ms) at which a member of the pool is back under the reserve, by the resets of its own blocking windows, or
 * `undefined` when the pool cannot be refused: a member has headroom, no figure, a blocking window with no reset time, or its reset has passed.
 * `readings` are the readings as they apply to the requested model.
 */
export function earliestReserveReset(readings: ReadonlyArray<PoolUsage | undefined>, reservePercent: number, nowMs: number, creditsCover: (usage: PoolUsage) => boolean): number | undefined {
  if (readings.length === 0) return undefined;
  let earliest: number | undefined;
  for (const usage of readings) {
    if (!usage || usage.stale || usage.error || usage.noPlan) return undefined;
    const windows = (usage.windows ?? []).filter((w) => typeof w.utilization === "number" && Number.isFinite(w.utilization));
    if (windows.length === 0) return undefined;
    const blocking = windows.filter((w) => w.utilization >= Math.min(reservePercent, 99.999));
    if (blocking.length === 0 || creditsCover(usage)) return undefined; // this member has headroom
    let memberReset = 0;
    for (const w of blocking) {
      const at = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
      if (!Number.isFinite(at)) return undefined;
      memberReset = Math.max(memberReset, at);
    }
    if (earliest === undefined || memberReset < earliest) earliest = memberReset;
  }
  return earliest !== undefined && earliest > nowMs ? earliest : undefined;
}

/** The native refusal body of a limit with a known reset: ErrorInfo `QUOTA_EXHAUSTED`, a `RetryInfo` delay and the `retry-after` header. */
function refusalWithReset(message: string, model: string | undefined, resetSec: number, delay: number, reason: string): Response {
  const stamp = new Date(resetSec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const body = {
    error: {
      code: 429,
      // agy retains only the message in its error step. T3 reads "Resets in" there.
      message: message.replace("Resets at <reset>", `Resets in ${delay}s. Resets at ${stamp}`),
      status: "RESOURCE_EXHAUSTED",
      details: [
        { "@type": ERROR_INFO, reason: "QUOTA_EXHAUSTED", domain: DOMAIN, metadata: { ...(model !== undefined ? { model } : {}), quotaResetDelay: `${delay}s`, quotaResetTimeStamp: stamp } },
        { "@type": RETRY_INFO, retryDelay: `${delay}s` },
      ],
    },
  };
  return new Response(JSON.stringify(body), { status: 429, headers: { "content-type": "application/json", "retry-after": String(delay), [GATEWAY_ERROR_HEADER]: reason } });
}

/** The refusal. The reset is rounded up to a whole second and buffered unless it already includes the settle buffer. */
export function geminiReserveRefusal(model: string | undefined, resetAtMs: number, nowMs: number, buffered = false): Response {
  const resetSec = buffered ? Math.ceil(resetAtMs / 1000) : geminiReserveResetAt(resetAtMs) / 1000;
  const delay = Math.max(1, resetSec - Math.floor(nowMs / 1000));
  const local = `resets ${formatLimitTimes(resetSec * 1000)}`;
  // The message ends with the sentence the ACP relay reads (src/acp/relay.ts LIMIT_LINE), so T3 snoozes the thread until the reset.
  const message = `You've hit your rate limit (AIS gateway reserve${model !== undefined ? ` for ${model}` : ""}; ${local}). Resets at <reset>.`;
  return refusalWithReset(message, model, resetSec, delay, GEMINI_RESERVE_REASON);
}

export const GEMINI_ALLOWANCE_REASON = "allowance";

/**
 * The refusal when the plan allowance of EVERY Google AI Ultra pool member is used up (owner rule, 20 Dec 2026: a pool that is out of
 * allowance shows a usage limit with its resume time, never Google's raw error). With a reset it has the same native shape and the same last
 * sentence as the reserve refusal, so a client that snoozes on that sentence snoozes here too. With no reset (no reader could name one) it
 * says so and carries no reset field and no `retry-after`: a time is never guessed.
 */
export function geminiAllowanceRefusal(model: string | undefined, resetAtMs: number | undefined, nowMs: number): Response {
  if (resetAtMs !== undefined && resetAtMs > nowMs) {
    const resetSec = Math.ceil(resetAtMs / 1000);
    const delay = Math.max(1, resetSec - Math.floor(nowMs / 1000));
    const message = `You've hit your usage limit (Google AI Ultra plan allowance${model !== undefined ? ` for ${model}` : ""}; resets ${formatLimitTimes(resetSec * 1000)}). Resets at <reset>.`;
    return refusalWithReset(message, model, resetSec, delay, GEMINI_ALLOWANCE_REASON);
  }
  const message = `You've hit your usage limit (Google AI Ultra plan allowance${model !== undefined ? ` for ${model}` : ""}, every pool member). Reset time is unavailable.`;
  const body = { error: { code: 429, message, status: "RESOURCE_EXHAUSTED" } };
  return new Response(JSON.stringify(body), { status: 429, headers: { "content-type": "application/json", [GATEWAY_ERROR_HEADER]: GEMINI_ALLOWANCE_REASON } });
}
