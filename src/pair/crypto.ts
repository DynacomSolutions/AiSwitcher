import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual, type KeyObject } from "node:crypto";
import { fromBase64Url, KEY_TEXT_LENGTH, NONCE_TEXT_LENGTH, toBase64Url } from "./payload.ts";

/**
 * Sealing of one pairing grant to one device key.
 * - X25519 between the sender's fresh key and the device key; HKDF-SHA256 with the pairing nonce as salt and info `ais-pair-v1`;
 *   AES-256-GCM over the grant. The authenticated data binds `v1|mode|nonce|devicePub|senderEphemeralPub`, so a grant cannot be
 *   replayed to another device, nonce, mode or sender key.
 * - The HKDF output has 64 bytes: the first 32 are the AES key, the last 32 key the acknowledgement HMAC.
 * - The SAS is a 6-digit code over public values only. The device shows it, a person compares it with the console.
 */

export const PAIR_INFO = "ais-pair-v1";
export type PairMode = "lan" | "remote";

export class PairCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PairCryptoError";
  }
}

export interface SealedGrant {
  v: 1;
  /** The sender ephemeral public key, base64url of 32 bytes. */
  epk: string;
  /** AES-GCM IV, base64url of 12 bytes. */
  iv: string;
  /** Ciphertext followed by the 16-byte tag, base64url. */
  ct: string;
}

export interface DeviceKeyPair {
  /** Raw 32-byte public key. */
  pub: Uint8Array;
  priv: KeyObject;
}

// Fixed DER headers of an X25519 key: the 32 raw bytes follow.
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

function rawPublic(key: KeyObject): Uint8Array {
  const der = key.export({ type: "spki", format: "der" });
  return new Uint8Array(der.subarray(der.length - 32));
}

function publicKeyFromRaw(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) throw new PairCryptoError("public key must be 32 bytes");
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });
}

export function generateKeyPair(): DeviceKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return { pub: rawPublic(publicKey), priv: privateKey };
}

/** A key pair from a raw 32-byte private key (tests and recovery). */
export function keyPairFromPrivate(raw: Uint8Array): DeviceKeyPair {
  if (raw.length !== 32) throw new PairCryptoError("private key must be 32 bytes");
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
  // Node accepts a private KeyObject here and derives its public key; the type definitions do not list it.
  return { pub: rawPublic(createPublicKey(priv as unknown as Parameters<typeof createPublicKey>[0])), priv };
}

export const newNonce = (): string => toBase64Url(randomBytes(16));
export const keyText = (pub: Uint8Array): string => toBase64Url(pub);

function nonceBytes(nonce: string): Uint8Array {
  const b = nonce.length === NONCE_TEXT_LENGTH ? fromBase64Url(nonce) : undefined;
  if (!b || b.length !== 16) throw new PairCryptoError("nonce must be 16 bytes in base64url");
  return b;
}

function keyBytes(text: string): Uint8Array {
  const b = text.length === KEY_TEXT_LENGTH ? fromBase64Url(text) : undefined;
  if (!b || b.length !== 32) throw new PairCryptoError("key must be 32 bytes in base64url");
  return b;
}

/** The authenticated data of one grant. All parts are the base64url texts, so both sides build the same bytes. */
export function pairAad(mode: PairMode, nonce: string, devicePub: string, senderEphemeralPub: string): Buffer {
  return Buffer.from(`v1|${mode}|${nonce}|${devicePub}|${senderEphemeralPub}`, "utf8");
}

function deriveKeys(shared: Uint8Array, nonce: string): { aes: Buffer; ack: Buffer } {
  const out = Buffer.from(hkdfSync("sha256", shared, nonceBytes(nonce), PAIR_INFO, 64));
  return { aes: out.subarray(0, 32), ack: out.subarray(32, 64) };
}

/** The acknowledgement the device returns after it opened a grant. Keyed with the shared secret, so only the real device can make it. */
function ackTag(ackKey: Uint8Array, nonce: string, epk: string): string {
  return toBase64Url(createHmac("sha256", ackKey).update(`ack|v1|${nonce}|${epk}`).digest());
}

/**
 * True when `devicePub` is a usable X25519 device key: 32 bytes and not a low-order point. A trial DH with a throwaway key must
 * give a non-zero shared secret. Call it BEFORE a binding is made, so a failed seal cannot leave an orphaned active binding.
 */
export function validDevicePub(devicePub: string): boolean {
  try {
    const device = publicKeyFromRaw(keyBytes(devicePub));
    const shared = diffieHellman({ privateKey: generateKeyPair().priv, publicKey: device });
    return shared.some((b) => b !== 0);
  } catch {
    return false;
  }
}

export interface SealResult {
  sealed: SealedGrant;
  /** The acknowledgement the sender expects back from the device. */
  expectedAck: string;
}

/** Seals `plaintext` to the device key. The sender key is fresh for every call and is dropped after it. */
export function sealGrant(input: { mode: PairMode; nonce: string; devicePub: string; plaintext: Uint8Array }): SealResult {
  const device = publicKeyFromRaw(keyBytes(input.devicePub));
  const eph = generateKeyPair();
  const epk = keyText(eph.pub);
  const shared = diffieHellman({ privateKey: eph.priv, publicKey: device });
  const keys = deriveKeys(shared, input.nonce);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keys.aes, iv);
  cipher.setAAD(pairAad(input.mode, input.nonce, input.devicePub, epk));
  const ct = Buffer.concat([cipher.update(input.plaintext), cipher.final(), cipher.getAuthTag()]);
  return { sealed: { v: 1, epk, iv: toBase64Url(iv), ct: toBase64Url(ct) }, expectedAck: ackTag(keys.ack, input.nonce, epk) };
}

export interface OpenResult {
  plaintext: Uint8Array;
  /** The acknowledgement to send back to the sender. */
  ack: string;
}

/** Opens a grant with the device private key. Throws PairCryptoError for any wrong key, nonce, mode, tag or shape. Never returns partial data. */
export function openGrant(input: { mode: PairMode; nonce: string; device: DeviceKeyPair; sealed: SealedGrant }): OpenResult {
  const { sealed } = input;
  if (sealed.v !== 1) throw new PairCryptoError("unknown grant version");
  try {
    const sender = publicKeyFromRaw(keyBytes(sealed.epk));
    const shared = diffieHellman({ privateKey: input.device.priv, publicKey: sender });
    const keys = deriveKeys(shared, input.nonce);
    const iv = fromBase64Url(sealed.iv);
    const ct = fromBase64Url(sealed.ct);
    if (!iv || iv.length !== 12 || !ct || ct.length < 16 || ct.length > 64 * 1024) throw new PairCryptoError("grant is malformed");
    const decipher = createDecipheriv("aes-256-gcm", keys.aes, iv);
    decipher.setAAD(pairAad(input.mode, input.nonce, keyText(input.device.pub), sealed.epk));
    decipher.setAuthTag(Buffer.from(ct.subarray(ct.length - 16)));
    const plaintext = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]);
    return { plaintext: new Uint8Array(plaintext), ack: ackTag(keys.ack, input.nonce, sealed.epk) };
  } catch (e) {
    if (e instanceof PairCryptoError) throw e;
    throw new PairCryptoError("grant could not be opened");
  }
}

/** Constant-time comparison of two acknowledgement texts. */
export function sameAck(expected: string, given: string): boolean {
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(given).digest();
  return timingSafeEqual(a, b);
}

/**
 * The 6-digit verification code of one pairing. It is a hash of public values: the mode, the device key and a context (the
 * nonce for LAN, the session id and nonce for remote). The device shows it and the console shows or asks for it, so a person
 * can see that both sides name the same pairing. It is not a secret.
 */
export function sasCode(mode: PairMode, devicePub: string, context: string): string {
  const h = createHash("sha256").update(`ais-pair-sas-v1|${mode}|${devicePub}|${context}`).digest();
  return String(h.readUInt32BE(0) % 1_000_000).padStart(6, "0");
}

/**
 * The LAN verification code. It binds the device key, the nonce AND the sender ephemeral key of the grant, so a person who compares
 * it on both sides also confirms that the key that sealed the grant is the one the console used. The device can compute it only
 * after it received the grant (the epk comes with it); the console gets it from the push answer.
 */
export function lanSasCode(devicePub: string, nonce: string, epk: string): string {
  return sasCode("lan", devicePub, `${nonce}|${epk}`);
}

/** True when a typed code equals the SAS (spaces and one hyphen in the middle allowed). */
export function sasMatches(expected: string, typed: string): boolean {
  const t = typed.replace(/[\s-]/g, "");
  if (!/^[0-9]{6}$/.test(t)) return false;
  return sameAck(expected, t);
}
