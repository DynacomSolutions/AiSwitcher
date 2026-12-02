/**
 * Helpers shared by the two pairing routes: browser extension pairing (browser/pair.ts) and device pairing (device/pair.ts).
 * No identity or store logic lives here.
 */

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LEN = 8;
export const PAIR_LIMIT = 10;
export const PAIR_WINDOW_MS = 60_000;

export function generatePairingCode(): string {
  let out = "";
  // Rejection sampling keeps every character equally likely.
  const limit = 256 - (256 % CODE_ALPHABET.length);
  while (out.length < CODE_LEN) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < limit && out.length < CODE_LEN) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
    }
  }
  return out;
}

/**
 * Sliding-window limiter held in memory (single replica). A call only touches its own key; idle keys are swept
 * at most once per window, so cost per call stays amortised constant.
 */
export class PairRateLimiter {
  private hits = new Map<string, number[]>();
  private lastSweep = 0;
  constructor(private readonly now: () => number, private readonly limit = PAIR_LIMIT, private readonly windowMs = PAIR_WINDOW_MS) {}

  allow(key: string): boolean {
    const t = this.now();
    if (t - this.lastSweep >= this.windowMs) {
      this.lastSweep = t;
      for (const [k, v] of this.hits) if (t - (v[v.length - 1] ?? 0) >= this.windowMs) this.hits.delete(k);
    }
    const mine = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (mine.length >= this.limit) {
      this.hits.set(key, mine);
      return false;
    }
    mine.push(t);
    this.hits.set(key, mine);
    return true;
  }
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const MAX_BODY_BYTES = 4096;

export class BodyTooLarge extends Error {}

/** Reads a small JSON object body. Throws BodyTooLarge past `maxBytes`; returns undefined for a body that is not a JSON object. */
export async function readJson(req: Request, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown> | undefined> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLarge();
  const reader = req.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const r = await reader.read();
    if (r.done) break;
    size += r.value.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLarge();
    }
    chunks.push(r.value);
  }
  try {
    const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return isObj(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The rightmost x-forwarded-for entry (the proxy in front appends the real peer; earlier entries are client
 * controlled), else the connection's remote address (`env.ip`, set by the server).
 */
export function clientIp(req: Request, env: unknown): string {
  const hops = req.headers.get("x-forwarded-for")?.split(",");
  const last = hops?.[hops.length - 1]?.trim();
  if (last) return last;
  const ip = isObj(env) && typeof env.ip === "string" ? env.ip : "";
  return ip || "unknown";
}
