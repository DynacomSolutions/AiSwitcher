import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { S3Client } from "bun";
import type { SessionPartRow } from "./session-store.ts";
import type { SessionsEnrichConfig } from "./enrich-config.ts";
import { readAborted } from "../transcripts/object-store.ts";

/** Why a part could not be read. The enrichment counts each kind and backs off from the file. */
export type PartErrorKind = "fetch" | "missing" | "decrypt" | "integrity" | "bad_key";

export class PartReadError extends Error {
  constructor(
    readonly kind: PartErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "PartReadError";
  }
}

/** Where encrypted part objects come from. */
export interface PartSource {
  /** The stored bytes of one object. Throws `PartReadError` (`fetch`, `missing` or `bad_key`). */
  read(objectKey: string, opts?: { signal?: AbortSignal }): Promise<Uint8Array>;
}

/** Bun S3 client against HoardDB object storage. It only reads (spike 0.2: Bun cannot send `If-None-Match`, and the console needs reads only). */
export class S3PartSource implements PartSource {
  private readonly client: S3Client;

  constructor(private readonly cfg: Pick<SessionsEnrichConfig, "endpoint" | "bucket" | "prefix" | "region" | "accessKeyId" | "secretAccessKey">) {
    this.client = new S3Client({
      endpoint: cfg.endpoint,
      bucket: cfg.bucket,
      region: cfg.region,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    });
  }

  async read(objectKey: string, opts: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
    if (!objectKey || objectKey.includes("..") || objectKey.startsWith("/") || !objectKey.startsWith(this.cfg.prefix)) {
      throw new PartReadError("bad_key", "the object key is outside the configured prefix");
    }
    try {
      // With a signal the object is read as a stream: an abort cancels the reader and closes the connection.
      if (opts.signal) return await readAborted(this.client.file(objectKey).stream(), opts.signal);
      return await this.client.file(objectKey).bytes();
    } catch (err) {
      const code = String((err as { code?: unknown })?.code ?? "");
      if (code === "NoSuchKey" || code === "ERR_S3_NO_SUCH_KEY" || /no such key|not found/i.test(String((err as Error)?.message ?? ""))) {
        throw new PartReadError("missing", "the part object does not exist");
      }
      // The message of a storage error can name the endpoint: keep only the code.
      throw new PartReadError("fetch", `the part object could not be read${code ? ` (${code})` : ""}`);
    }
  }
  async exists(objectKey: string, timeoutMs = 10_000): Promise<boolean> {
    if (!objectKey || objectKey.includes("..") || objectKey.startsWith("/") || !objectKey.startsWith(this.cfg.prefix)) {
      return false;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.client.file(objectKey).exists(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), timeoutMs);
        }),
      ]);
    } catch (err) {
      const code = String((err as { code?: unknown })?.code ?? "");
      if (code === "NoSuchKey" || code === "ERR_S3_NO_SUCH_KEY" || /no such key|not found/i.test(String((err as Error)?.message ?? ""))) {
        return false;
      }
      throw new PartReadError("fetch", `the part object could not be checked${code ? ` (${code})` : ""}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/** Decrypts one part: age, then gunzip, then the checks against the part row. Returns the plain bytes of the byte range. */
export async function decodePartBytes(stored: Uint8Array, part: Pick<SessionPartRow, "plainBytes" | "plainSha256">, identity: string): Promise<Uint8Array> {
  let gz: Uint8Array;
  try {
    // Loaded on first use: every `ais` process reads its imports at start, and only a gateway with the enrichment on needs age.
    const { Decrypter } = await import("age-encryption");
    const d = new Decrypter();
    d.addIdentity(identity);
    gz = await d.decrypt(stored);
  } catch {
    throw new PartReadError("decrypt", "the part could not be decrypted");
  }
  let plain: Uint8Array;
  try {
    plain = gunzipSync(gz, { maxOutputLength: Math.max(1, part.plainBytes) });
  } catch {
    throw new PartReadError("integrity", "the part is not valid gzip or is longer than its index row");
  }
  if (plain.byteLength !== part.plainBytes) throw new PartReadError("integrity", "the part has the wrong length");
  if (createHash("sha256").update(plain).digest("hex") !== part.plainSha256) throw new PartReadError("integrity", "the part hash differs from the index");
  return plain;
}

/** Decrypts one part (see `decodePartBytes`) and returns its plain text. */
export async function decodePart(stored: Uint8Array, part: SessionPartRow, identity: string): Promise<string> {
  return new TextDecoder().decode(await decodePartBytes(stored, part, identity));
}
