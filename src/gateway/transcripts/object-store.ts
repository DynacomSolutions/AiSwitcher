import { S3Client } from "bun";
import type { ObjectStoreConfig } from "./config.ts";

/**
 * The object store the shipper writes and the console reads: HoardDB object storage over the S3 API (SigV4, Bun's built-in
 * client). The shipper never overwrites and never deletes an object: it checks `exists` first, and this interface has no
 * delete.
 */
export interface ObjectStore {
  /** Writes one object. The caller has checked that the key is free. */
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** The object bytes, or undefined when the key does not exist. */
  get(key: string, opts?: { signal?: AbortSignal }): Promise<Uint8Array | undefined>;
  exists(key: string): Promise<boolean>;
}

/** A store error, with the code only: a message from the driver can name the endpoint. */
export class ObjectStoreError extends Error {
  constructor(
    readonly op: "put" | "get" | "exists",
    readonly code: string,
  ) {
    super(`object store ${op} failed${code ? ` (${code})` : ""}`);
    this.name = "ObjectStoreError";
  }
}

const isMissing = (err: unknown): boolean => {
  const code = String((err as { code?: unknown })?.code ?? "");
  return code === "NoSuchKey" || code === "ERR_S3_NO_SUCH_KEY" || /no such key|not found/i.test(String((err as Error)?.message ?? ""));
};

/** Reads a stream to the end. An abort cancels the reader at once and drops what was read. */
export async function readAborted(stream: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<Uint8Array> {
  const reader = stream.getReader();
  const onAbort = (): void => void reader.cancel().catch(() => undefined);
  if (signal.aborted) onAbort();
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal.aborted) throw Object.assign(new Error("aborted"), { code: "ABORTED" });
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (signal.aborted) chunks.splice(0);
  }
  if (signal.aborted) throw Object.assign(new Error("aborted"), { code: "ABORTED" });
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

const withTimeout = async <T>(p: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client;

  constructor(cfg: ObjectStoreConfig, private readonly timeoutMs = 120_000) {
    this.client = new S3Client({
      endpoint: cfg.endpoint,
      bucket: cfg.bucket,
      region: cfg.region,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    });
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    try {
      await withTimeout(this.client.file(key).write(bytes, { type: "application/gzip" }), this.timeoutMs);
    } catch (err) {
      throw new ObjectStoreError("put", String((err as { code?: unknown })?.code ?? ""));
    }
  }

  async get(key: string, opts: { signal?: AbortSignal } = {}): Promise<Uint8Array | undefined> {
    const { signal } = opts;
    try {
      if (!signal) return await withTimeout(this.client.file(key).bytes(), this.timeoutMs);
      // With a signal the object is read as a stream: an abort cancels the reader, which closes the connection and drops the
      // chunks read so far. A read that is not aborted ends at the same time limit as before.
      return await withTimeout(readAborted(this.client.file(key).stream(), signal), this.timeoutMs);
    } catch (err) {
      if (signal?.aborted) throw new ObjectStoreError("get", "ABORTED");
      if (isMissing(err)) return undefined;
      throw new ObjectStoreError("get", String((err as { code?: unknown })?.code ?? ""));
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      return await withTimeout(this.client.file(key).exists(), this.timeoutMs);
    } catch (err) {
      throw new ObjectStoreError("exists", String((err as { code?: unknown })?.code ?? ""));
    }
  }
}
