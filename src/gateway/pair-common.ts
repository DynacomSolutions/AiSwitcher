/**
 * Helpers shared by the two pairing routes: browser extension pairing (browser/pair.ts) and device pairing (device/pair.ts).
 * No identity or store logic lives here.
 */

import { classifyAddress, inDenyList, parseCidrList, parseConnectHost } from "./connect-guard.ts";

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

/** Reads a UTF-8 request body up to `maxBytes`, cancelling the stream and throwing `BodyTooLarge` as soon as the limit is exceeded. */
export async function readBoundedText(req: Request, maxBytes: number): Promise<string> {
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
  return Buffer.concat(chunks).toString("utf8");
}

/** Reads a small JSON object body. Throws BodyTooLarge past `maxBytes`; returns undefined for a body that is not a JSON object. */
export async function readJson(req: Request, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown> | undefined> {
  const text = await readBoundedText(req, maxBytes);
  try {
    const v: unknown = JSON.parse(text);
    return isObj(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Env: the proxy peers whose X-Forwarded-For is trusted (comma or space separated addresses and ranges, or `none`). Unset means every private, shared or loopback peer. */
export const TRUSTED_PROXIES_ENV = "AIS_GATEWAY_TRUSTED_PROXIES";

const TRUSTED_CLASSES: ReadonlySet<string> = new Set(["private", "unique-local", "shared-address-space", "loopback", "link-local"]);

/** The peer address as bytes: an IPv4-mapped IPv6 text (`::ffff:a.b.c.d`) reads as the IPv4 address. */
function peerBytes(peer: string): Uint8Array | undefined {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(peer);
  const parsed = parseConnectHost(mapped?.[1] ?? peer.replace(/^\[|\]$/g, ""));
  return parsed.kind === "ip" ? parsed.bytes : undefined;
}

/**
 * True when `peer` (the address of the TCP connection) is a proxy that appends the real client to X-Forwarded-For. Any other peer
 * is the client itself and may send a forged header. Unset env: only private, shared (CGNAT), link-local and loopback peers, which
 * a public client can never be; the in-cluster ingress is one. Set env: only the listed addresses and ranges; `none` trusts no peer.
 * An unreadable list trusts nobody.
 */
export function trustedProxyPeer(peer: string, envText: string | undefined = process.env[TRUSTED_PROXIES_ENV]): boolean {
  const bytes = peerBytes(peer);
  if (!bytes) return false;
  const text = envText?.trim();
  if (text === undefined || text === "") return TRUSTED_CLASSES.has(classifyAddress(bytes).class);
  if (text.toLowerCase() === "none") return false;
  try {
    return inDenyList(bytes, parseCidrList(text));
  } catch {
    return false;
  }
}

/**
 * The key a rate limit uses for one request. The connection's remote address (`env.ip`, set by the server) is the client, unless
 * that peer is a trusted proxy (`trustedProxyPeer`): then the rightmost x-forwarded-for entry (the proxy appends the real peer;
 * earlier entries are client controlled). A request without any `env.ip` key is an in-process call with no network peer (tests):
 * its header is used as sent. A server that cannot name the peer sets `ip` to "" and the header is then ignored.
 */
export function clientIp(req: Request, env: unknown): string {
  const peer = isObj(env) && "ip" in env ? (typeof env.ip === "string" ? env.ip : "") : undefined;
  if (peer === undefined || trustedProxyPeer(peer)) {
    const hops = req.headers.get("x-forwarded-for")?.split(",");
    const last = hops?.[hops.length - 1]?.trim();
    if (last) return last;
  }
  return peer || "unknown";
}
