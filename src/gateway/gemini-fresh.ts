import type { PoolUsage } from "../identities/pool/adapter.ts";
import type { GatewayDeps } from "./app.ts";
import { GEMINI_SCOPES } from "./gemini-wire.ts";

/**
 * The usage reading a Gemini request decides on (owner rule, 7 Dec 2026): read when the request arrives, never an old figure.
 * One read for each member runs at a time on a replica (single flight), and its answer serves the requests of the next few seconds only.
 * A missing, stale, failed or late reading is never a reason to refuse: the reading is `undefined` (the request goes to Google) and the
 * degraded state is logged once for each member and cache window.
 */
export const GEMINI_FRESH_MEMO_MS = 5_000;
/** The longest wait for a refresh. A slower source counts as unavailable for this request. */
export const GEMINI_FRESH_READ_MS = 3_000;
/** A reading captured before this age is old, whatever its flags say. */
export const GEMINI_FRESH_MAX_AGE_MS = 90_000;

type Read = (provider: string, identity: string) => Promise<PoolUsage | undefined>;
interface Memo { at: number; promise: Promise<PoolUsage | undefined> }

const memos = new WeakMap<object, Map<string, Memo>>();

/** True for a reading that carries current figures: live (or rate-limited with figures), not stale, no error, captured recently. */
export function isFreshReading(reading: PoolUsage | undefined, nowMs: number): boolean {
  if (!reading || reading.stale || reading.error || reading.noPlan) return false;
  if (reading.status !== "live" && reading.status !== "rate-limited") return false;
  const at = Date.parse(reading.capturedAt);
  return Number.isFinite(at) && nowMs - at <= GEMINI_FRESH_MAX_AGE_MS;
}

/** A `usageFor` that gives a fresh reading for Gemini (and passes any other provider through). The memo belongs to the `base` deps object (one for each replica). */
export function geminiFreshUsage(base: Pick<GatewayDeps, "usageFor" | "refreshUsage" | "now">, log: (line: string) => void, appName: string): Read {
  let memo = memos.get(base);
  if (!memo) memos.set(base, (memo = new Map()));
  const cache = memo;
  return async (provider, identity) => {
    if (provider !== "gemini") return base.usageFor(provider as never, identity);
    const now = base.now().getTime();
    const hit = cache.get(identity);
    if (hit && now - hit.at < GEMINI_FRESH_MEMO_MS) return hit.promise;
    const promise = (async (): Promise<PoolUsage | undefined> => {
      let why: string | undefined;
      let reading: PoolUsage | undefined;
      try {
        // A Google AI Ultra login has no gating window: its reading is the monthly allowance, shown for the account and never a reason to
        // refuse. The reader starts OpenCode and needs seconds, so waiting for it here only slowed the request and logged `timeout`
        // (159 times in 3 h for two members, 20 Dec 2026). The refresh runs in the background. Google's own 429 is the signal.
        const cached = await base.usageFor("gemini", identity).catch(() => undefined);
        if (cached?.geminiUltra !== undefined || cached?.quotaUnknown === true) {
          if (base.refreshUsage) void base.refreshUsage("gemini", identity).catch(() => undefined);
          return undefined;
        }
        if (base.refreshUsage) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), GEMINI_FRESH_READ_MS); });
          try { await Promise.race([base.refreshUsage("gemini", identity), late]); } finally { if (timer) clearTimeout(timer); }
        }
        reading = await base.usageFor("gemini", identity);
      } catch (err) {
        why = err instanceof Error && err.message === "timeout" ? "timeout" : "read_failed";
        reading = undefined; // a failed or late refresh never falls back to the cache: the request goes to Google
      }
      if (reading && isFreshReading(reading, base.now().getTime())) {
        // Only the account windows gate a request. A window that names one model never vetoes (the model's own limit is Google's to state).
        return { ...reading, windows: (reading.windows ?? []).filter((w) => w.model === undefined || GEMINI_SCOPES.includes(w.model)) };
      }
      log(JSON.stringify({ event: "gemini_usage_degraded", app: appName, member: identity, reason: why ?? (reading ? (reading.stale ? "stale" : reading.error ? "error" : "old") : "missing") }));
      return undefined;
    })();
    cache.set(identity, { at: now, promise });
    return promise;
  };
}

