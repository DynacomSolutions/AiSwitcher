import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

/**
 * Part compression and optional encryption of the transcript archive. By default each part is stored as plain gzip
 * (`.jsonl.gz` / `.sqlite.gz`, `encrypted = false`). When `AIS_TRANSCRIPT_ENCRYPT=1` (or `true`), the part is gzip, then
 * age encrypted for the public recipient (`age1...`), matching the session store (`src/gateway/sessions/part-reader.ts`).
 * The shipper holds the public recipient only. The console holds an optional private identity (`AGE-SECRET-KEY-1...`)
 * to read legacy encrypted parts.
 *
 * Two hashes belong to a part: `sha256` over the plain bytes (checked after gunzip/decrypt) and `stored_sha256` over
 * the stored object bytes (checked before gunzip/decrypt, so a damaged object is refused without any decode).
 */

/** The largest plain part. The shipper never cuts a longer one, and the reader refuses a longer one. */
export const MAX_PART_PLAIN_BYTES = 32 * 1024 * 1024;
/** The largest stored object: gzip and age add a little to an incompressible part. */
export const MAX_PART_STORED_BYTES = MAX_PART_PLAIN_BYTES + 2 * 1024 * 1024;

export const sha256Hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

export interface SealedPart {
  stored: Uint8Array;
  storedSha256: string;
}

/** The public recipient of an age identity, for tests and for `.cluster` tooling that derives it. */
export async function recipientOf(identity: string): Promise<string> {
  const { identityToRecipient } = await import("age-encryption");
  return identityToRecipient(identity);
}

/** True when `recipient` looks like a public age recipient. Never accepts a secret key. */
export const isAgeRecipient = (recipient: string): boolean => /^age1[0-9a-z]{20,}$/.test(recipient);

/** gzip a plain part without age encryption. */
export function gzipPart(plain: Uint8Array): SealedPart {
  const stored = gzipSync(plain, { level: 6 });
  return { stored, storedSha256: sha256Hex(stored) };
}

/** gzip, then optionally age encrypt when `recipient` is provided. */
export async function sealPart(plain: Uint8Array, recipient?: string): Promise<SealedPart> {
  if (!recipient) return gzipPart(plain);
  const { Encrypter } = await import("age-encryption");
  const e = new Encrypter();
  e.addRecipient(recipient);
  const stored = await e.encrypt(gzipSync(plain, { level: 6 }));
  return { stored, storedSha256: sha256Hex(stored) };
}

export class SealError extends Error {
  constructor(readonly kind: "integrity" | "decrypt" | "too_large", message: string) {
    super(message);
    this.name = "SealError";
  }
}

export interface ExpectedPart {
  plainBytes: number;
  sha256: string;
  objectBytes?: number | undefined;
  /** Null or undefined for a part stored before encryption: it is gzip only. */
  storedSha256?: string | null | undefined;
  encrypted: boolean;
}

/**
 * Checks the stored bytes against the index row, decrypts, gunzips with an output limit and checks the plain bytes. A part
 * above the caps is refused before any decode.
 */
export async function openPart(stored: Uint8Array, want: ExpectedPart, identity: string | undefined): Promise<Uint8Array> {
  if (want.plainBytes > MAX_PART_PLAIN_BYTES || stored.byteLength > MAX_PART_STORED_BYTES) throw new SealError("too_large", "the part is over the read limit");
  if (want.storedSha256 && sha256Hex(stored) !== want.storedSha256) throw new SealError("integrity", "the stored part differs from the index");
  let gz: Uint8Array = stored;
  if (want.encrypted) {
    if (!identity) throw new SealError("decrypt", "no age identity is set (set AIS_TRANSCRIPT_AGE_IDENTITY)");
    try {
      const { Decrypter } = await import("age-encryption");
      const d = new Decrypter();
      d.addIdentity(identity);
      gz = await d.decrypt(stored);
    } catch {
      throw new SealError("decrypt", "the part could not be decrypted");
    }
  }
  let plain: Uint8Array;
  try {
    plain = gunzipSync(gz, { maxOutputLength: want.plainBytes });
  } catch {
    throw new SealError("integrity", "the part is not valid gzip or is longer than its row");
  }
  if (plain.byteLength !== want.plainBytes || sha256Hex(plain) !== want.sha256) throw new SealError("integrity", "the part failed its checksum");
  return plain;
}
