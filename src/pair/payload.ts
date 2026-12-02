// Pure: no Node or Bun imports, so the web console (apps/web) can import it to read a scanned QR.
/**
 * The text of a pairing QR code: `ais-pair:1:<base64url JSON>`, at most MAX_QR_BYTES bytes in all. There are two modes.
 * - `lan`: the device listens on private addresses. The QR holds its public key and a nonce. The console pushes the sealed
 *   grant to the device (reverse push), so the gateway needs no route from the device.
 * - `remote`: the QR names a gateway and a pairing session. It holds no secret. The device polls the gateway for the grant.
 * The QR never holds a token or a private key.
 */

export const PAIR_SCHEME = "ais-pair:1:";
export const MAX_QR_BYTES = 512;
export const MAX_LAN_IPS = 4;
export const LAN_PORT_MIN = 1024;
export const LAN_PORT_MAX = 65535;

export interface LanPairPayload {
  m: "lan";
  /** Literal addresses the device listens on (at most MAX_LAN_IPS). */
  ips: string[];
  port: number;
  /** The device X25519 public key, base64url of 32 bytes. */
  pub: string;
  /** Random 16 bytes, base64url. It is the HKDF salt and a part of the authenticated data. */
  nonce: string;
  /** Expiry, epoch seconds. */
  exp: number;
}

export interface RemotePairPayload {
  m: "remote";
  /** Gateway base URL. */
  g: string;
  /** Pairing session id. */
  s: string;
  /** Expiry, epoch seconds. */
  exp: number;
}

export type PairPayload = LanPairPayload | RemotePairPayload;

export type PayloadResult = { ok: true; payload: PairPayload } | { ok: false; error: string };

const B64URL = /^[A-Za-z0-9_-]+$/;
export const KEY_TEXT_LENGTH = 43; // base64url of 32 bytes, no padding
export const NONCE_TEXT_LENGTH = 22; // base64url of 16 bytes, no padding
const SESSION_ID = /^[A-Za-z0-9_-]{16,64}$/;

export function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The bytes of a base64url text, or undefined when it is not valid base64url. */
export function fromBase64Url(text: string): Uint8Array | undefined {
  if (!B64URL.test(text) || text.length % 4 === 1) return undefined;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  try {
    const bin = atob(padded);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

const utf8 = new TextEncoder();
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hasOnly = (o: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(o).every((k) => keys.includes(k));
const isEpoch = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const keyOfLength = (v: unknown, n: number, bytes: number): v is string => typeof v === "string" && v.length === n && fromBase64Url(v)?.length === bytes;

/** A gateway base URL: http or https, a host, no credentials, query or fragment. */
export function validGatewayUrl(text: string): boolean {
  if (text.length > 200) return false;
  try {
    const u = new URL(text);
    return (u.protocol === "https:" || u.protocol === "http:") && u.hostname !== "" && u.username === "" && u.password === "" && u.search === "" && u.hash === "";
  } catch {
    return false;
  }
}

/** Validates the shape of one payload. The LAN addresses are checked for range elsewhere (src/pair/lan-target.ts), not here. */
export function checkPayload(raw: unknown): PayloadResult {
  if (!isObj(raw)) return { ok: false, error: "payload must be an object" };
  if (raw.m === "lan") {
    if (!hasOnly(raw, ["m", "ips", "port", "pub", "nonce", "exp"])) return { ok: false, error: "unknown field in LAN payload" };
    const { ips, port, pub, nonce, exp } = raw;
    if (!Array.isArray(ips) || ips.length < 1 || ips.length > MAX_LAN_IPS || !ips.every((i) => typeof i === "string" && i.length > 0 && i.length <= 45)) return { ok: false, error: `ips must hold 1 to ${MAX_LAN_IPS} addresses` };
    if (typeof port !== "number" || !Number.isInteger(port) || port < LAN_PORT_MIN || port > LAN_PORT_MAX) return { ok: false, error: `port must be ${LAN_PORT_MIN} to ${LAN_PORT_MAX}` };
    if (!keyOfLength(pub, KEY_TEXT_LENGTH, 32)) return { ok: false, error: "pub must be a 32-byte key in base64url" };
    if (!keyOfLength(nonce, NONCE_TEXT_LENGTH, 16)) return { ok: false, error: "nonce must be 16 bytes in base64url" };
    if (!isEpoch(exp)) return { ok: false, error: "exp must be epoch seconds" };
    return { ok: true, payload: { m: "lan", ips: ips as string[], port, pub, nonce, exp } };
  }
  if (raw.m === "remote") {
    if (!hasOnly(raw, ["m", "g", "s", "exp"])) return { ok: false, error: "unknown field in remote payload" };
    const { g, s, exp } = raw;
    if (typeof g !== "string" || !validGatewayUrl(g)) return { ok: false, error: "g must be an http or https gateway URL" };
    if (typeof s !== "string" || !SESSION_ID.test(s)) return { ok: false, error: "s must be a session id" };
    if (!isEpoch(exp)) return { ok: false, error: "exp must be epoch seconds" };
    return { ok: true, payload: { m: "remote", g, s, exp } };
  }
  return { ok: false, error: "m must be lan or remote" };
}

/** The QR text of a payload. Throws when the shape is wrong or the text is longer than MAX_QR_BYTES. */
export function encodePayload(payload: PairPayload): string {
  const checked = checkPayload(payload);
  if (!checked.ok) throw new Error(checked.error);
  const text = `${PAIR_SCHEME}${toBase64Url(utf8.encode(JSON.stringify(checked.payload)))}`;
  if (utf8.encode(text).length > MAX_QR_BYTES) throw new Error(`pairing QR text is longer than ${MAX_QR_BYTES} bytes`);
  return text;
}

/** Reads QR text. Never throws: a bad text is `{ ok: false }` with a short message. */
export function decodePayload(text: string): PayloadResult {
  if (typeof text !== "string" || text.length > MAX_QR_BYTES) return { ok: false, error: "not a pairing QR" };
  const trimmed = text.trim();
  if (!trimmed.startsWith(PAIR_SCHEME)) return { ok: false, error: "not a pairing QR" };
  const bytes = fromBase64Url(trimmed.slice(PAIR_SCHEME.length));
  if (!bytes) return { ok: false, error: "pairing QR is not valid base64url" };
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { ok: false, error: "pairing QR does not hold JSON" };
  }
  return checkPayload(raw);
}

/** True while the payload has not expired. `nowMs` is epoch milliseconds. */
export const payloadLive = (p: PairPayload, nowMs: number): boolean => p.exp * 1000 > nowMs;
