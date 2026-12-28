import { S3Client, type SQL } from "bun";
import { createHash } from "node:crypto";
import { createGunzip } from "node:zlib";
import type { ObjectStoreConfig } from "./config.ts";
import { sha256Hex } from "./seal.ts";

/**
 * One-time, idempotent migration helper that converts legacy `.age`-encrypted `ais_transcript_part` objects
 * in HoardDB to plain gzipped objects (`.jsonl.gz` / `.sqlite.gz`) and updates Postgres rows atomically.
 *
 * Deletion of old `.age` objects is a separate cleanup pass (`cleanupOldAgeObjects`) so live readers are never
 * raced during migration.
 *
 * Kept strictly separate from `object-store.ts` and `shipper.ts` so the shipper's append-only `ObjectStore`
 * interface never exposes a `delete` method.
 */

export interface PartCursor {
  fileId: number;
  startOffset: number;
}

export interface TranscriptPartMigrationRow {
  fileId: number;
  startOffset: number;
  objectKey: string;
  plainBytes: number;
  objectBytes: number;
  sha256: string;
  storedSha256: string | null;
}

export type EncryptedPartRow = TranscriptPartMigrationRow;

export interface ListPartsOptions {
  limit?: number;
  after?: PartCursor;
}

export interface MigratePlainStore {
  get(key: string): Promise<Uint8Array | undefined>;
  exists(key: string): Promise<boolean>;
  putGzip(key: string, bytes: Uint8Array): Promise<void>;
  deleteObject(key: string): Promise<void>;
}

export interface MigratePlainIndex {
  listEncryptedParts(opts?: ListPartsOptions): Promise<TranscriptPartMigrationRow[]>;
  listPlainParts(opts?: ListPartsOptions): Promise<TranscriptPartMigrationRow[]>;
  /**
   * Atomically updates the part row from encrypted `.age` to plain `.gz`.
   * Returns `true` when the row was updated (`encrypted = true` and `object_key = oldObjectKey` matched), `false` otherwise.
   */
  markPartPlain(
    fileId: number,
    startOffset: number,
    oldObjectKey: string,
    update: { objectKey: string; objectBytes: number; storedSha256: string },
  ): Promise<boolean>;
  /** Returns `true` if any row in `ais_transcript_part` still references `objectKey`. */
  isObjectKeyReferenced(objectKey: string): Promise<boolean>;
}

export interface MigrateTranscriptsPlainOptions {
  index: MigratePlainIndex;
  store: MigratePlainStore;
  ageIdentity: string;
  dryRun?: boolean;
  limit?: number;
  after?: PartCursor;
  concurrency?: number;
  log?: (message: string) => void;
}

export interface CleanupOldAgeOptions {
  index: MigratePlainIndex;
  store: MigratePlainStore;
  dryRun?: boolean;
  limit?: number;
  after?: PartCursor;
  concurrency?: number;
  log?: (message: string) => void;
}

export interface MigrateTranscriptsPlainResult {
  dryRun: boolean;
  mode: "migrate" | "delete-old";
  total: number;
  migrated: number;
  skipped: number;
  failed: number;
  deletedOld: number;
  wouldDeleteOld: number;
  deleteFailed: number;
  bytesBefore: number;
  bytesAfter: number;
  lastCursor?: string;
}

export const DEFAULT_MIGRATE_CONCURRENCY = 4;
export const MIN_MIGRATE_CONCURRENCY = 1;
export const MAX_MIGRATE_CONCURRENCY = 16;

const LEGACY_AGE_KEY_RE = /\.(?:jsonl|sqlite)\.gz\.age$/;
const PLAIN_GZ_KEY_RE = /\.(?:jsonl|sqlite)\.gz$/;

/** True only for legacy encrypted transcript part keys (`.jsonl.gz.age` or `.sqlite.gz.age`). */
export const isLegacyAgeKey = (key: string): boolean => LEGACY_AGE_KEY_RE.test(key);

/** Typed operational error whose message is safe to log (never contains endpoints, URLs, or secrets). */
export class MigrateError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "MigrateError";
  }
}

const partLabel = (row: Pick<TranscriptPartMigrationRow, "fileId" | "startOffset">): string =>
  `${row.fileId}:${row.startOffset}`;

const GZIP_MIN_BYTES = 18;

/**
 * Streams a gzipped part through `createGunzip` and SHA-256 without buffering the uncompressed payload in memory.
 * Stops immediately if decompressed output exceeds `expectedPlainBytes`.
 */
async function verifyGzipPlainStream(
  gz: Uint8Array,
  expectedPlainBytes: number,
  expectedSha256: string,
  invalidGzipMessage: string,
  checksumMismatchMessage: string,
): Promise<void> {
  if (!Number.isSafeInteger(expectedPlainBytes) || expectedPlainBytes < 0) {
    throw new MigrateError("invalid_gzip", invalidGzipMessage);
  }
  if (gz.byteLength < GZIP_MIN_BYTES || gz[0] !== 0x1f || gz[1] !== 0x8b) {
    throw new MigrateError("invalid_gzip", invalidGzipMessage);
  }

  await new Promise<void>((resolve, reject) => {
    const gunzip = createGunzip();
    const hash = createHash("sha256");
    let totalBytes = 0;
    let settled = false;

    const fail = (err: MigrateError): void => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      reject(err);
    };

    gunzip.on("data", (chunk: Uint8Array) => {
      if (settled) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > expectedPlainBytes) {
        fail(new MigrateError("invalid_gzip", invalidGzipMessage));
        return;
      }
      hash.update(chunk);
    });

    gunzip.on("error", () => {
      fail(new MigrateError("invalid_gzip", invalidGzipMessage));
    });

    gunzip.on("end", () => {
      if (settled) return;
      settled = true;
      if (totalBytes !== expectedPlainBytes || hash.digest("hex") !== expectedSha256) {
        reject(new MigrateError("plain_sha_mismatch", checksumMismatchMessage));
        return;
      }
      resolve();
    });

    gunzip.end(gz);
  });
}

const isMissing = (err: unknown): boolean => {
  const code = String((err as { code?: unknown })?.code ?? "");
  return code === "NoSuchKey" || code === "ERR_S3_NO_SUCH_KEY" || /no such key|not found/i.test(String((err as Error)?.message ?? ""));
};

const safeError = (err: unknown): string => {
  if (err instanceof MigrateError) return err.message;
  const e = err as { name?: unknown; code?: unknown } | null;
  const name = typeof e?.name === "string" ? e.name : "Error";
  const code = typeof e?.code === "string" || typeof e?.code === "number" ? ` (${e.code})` : "";
  return `${name}${code}`;
};

/** S3 store adapter scoped to the migration CLI only. Contains `deleteObject` guarded to `.jsonl.gz.age` / `.sqlite.gz.age`. */
export class S3MigratePlainStore implements MigratePlainStore {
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

  private async withTimeout<T>(p: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), this.timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    try {
      return await this.withTimeout(this.client.file(key).bytes());
    } catch (err) {
      if (isMissing(err)) return undefined;
      const code = String((err as { code?: unknown })?.code ?? "");
      throw new MigrateError("store_get", `store get failed${code ? ` (${code})` : ""}`);
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      return await this.withTimeout(this.client.file(key).exists());
    } catch (err) {
      if (isMissing(err)) return false;
      const code = String((err as { code?: unknown })?.code ?? "");
      throw new MigrateError("store_exists", `store exists failed${code ? ` (${code})` : ""}`);
    }
  }

  async putGzip(key: string, bytes: Uint8Array): Promise<void> {
    try {
      await this.withTimeout(this.client.file(key).write(bytes, { type: "application/gzip" }));
    } catch (err) {
      const code = String((err as { code?: unknown })?.code ?? "");
      throw new MigrateError("store_put", `store put failed${code ? ` (${code})` : ""}`);
    }
  }

  async deleteObject(key: string): Promise<void> {
    if (!isLegacyAgeKey(key)) {
      throw new MigrateError("unsafe_delete_key", "refusing to delete key that does not end with .jsonl.gz.age or .sqlite.gz.age");
    }
    try {
      await this.withTimeout(this.client.file(key).delete());
    } catch (err) {
      if (isMissing(err)) return;
      const code = String((err as { code?: unknown })?.code ?? "");
      throw new MigrateError("store_delete", `store delete failed${code ? ` (${code})` : ""}`);
    }
  }
}

type Row = Record<string, unknown>;

const mapRow = (r: Row): TranscriptPartMigrationRow => ({
  fileId: Number(r.file_id),
  startOffset: Number(r.start_offset),
  objectKey: String(r.object_key),
  plainBytes: Number(r.plain_bytes),
  objectBytes: Number(r.object_bytes),
  sha256: String(r.sha256),
  storedSha256: r.stored_sha256 === null || r.stored_sha256 === undefined ? null : String(r.stored_sha256),
});

/** Postgres index adapter for `ais_transcript_part`, keyed on `(file_id, start_offset)`. */
export class PgMigratePlainIndex implements MigratePlainIndex {
  constructor(private readonly sql: SQL) {}

  private async listByEncrypted(encrypted: boolean, opts?: ListPartsOptions): Promise<TranscriptPartMigrationRow[]> {
    const conds = [`encrypted = $1`];
    const params: unknown[] = [encrypted];
    if (opts?.after) {
      params.push(opts.after.fileId, opts.after.startOffset);
      conds.push(`(file_id, start_offset) > ($${params.length - 1}, $${params.length})`);
    }
    let limitSql = "";
    if (opts?.limit !== undefined) {
      params.push(opts.limit);
      limitSql = ` LIMIT $${params.length}`;
    }
    const rows = (await this.sql.unsafe(
      `SELECT file_id, start_offset, object_key, plain_bytes, object_bytes, sha256, stored_sha256
         FROM ais_transcript_part
        WHERE ${conds.join(" AND ")}
        ORDER BY file_id ASC, start_offset ASC${limitSql}`,
      params,
    )) as Row[];
    return rows.map(mapRow);
  }

  listEncryptedParts(opts?: ListPartsOptions): Promise<TranscriptPartMigrationRow[]> {
    return this.listByEncrypted(true, opts);
  }

  listPlainParts(opts?: ListPartsOptions): Promise<TranscriptPartMigrationRow[]> {
    return this.listByEncrypted(false, opts);
  }

  async markPartPlain(
    fileId: number,
    startOffset: number,
    oldObjectKey: string,
    update: { objectKey: string; objectBytes: number; storedSha256: string },
  ): Promise<boolean> {
    const rows = (await this.sql.unsafe(
      `UPDATE ais_transcript_part
          SET object_key = $1, object_bytes = $2, stored_sha256 = $3, encrypted = false
        WHERE file_id = $4 AND start_offset = $5 AND encrypted = true AND object_key = $6
        RETURNING file_id`,
      [update.objectKey, update.objectBytes, update.storedSha256, fileId, startOffset, oldObjectKey],
    )) as Row[];
    return rows.length > 0;
  }

  async isObjectKeyReferenced(objectKey: string): Promise<boolean> {
    const rows = (await this.sql.unsafe(
      `SELECT EXISTS(SELECT 1 FROM ais_transcript_part WHERE object_key = $1) AS used`,
      [objectKey],
    )) as Row[];
    return rows[0]?.used === true;
  }
}

/**
 * Pass 1: Decrypts `.age` transcript parts into plain `.jsonl.gz` / `.sqlite.gz`, verifies stored SHA-256,
 * gzip integrity, plain byte length and plain SHA-256, uploads the plain object, reads it back to verify
 * exact byte length and SHA-256, and only then updates Postgres atomically. Never deletes `.age` objects.
 */
export async function migrateTranscriptsPlain(
  opts: MigrateTranscriptsPlainOptions,
): Promise<MigrateTranscriptsPlainResult> {
  const dryRun = opts.dryRun === true;
  const concurrency = Math.min(
    Math.max(opts.concurrency ?? DEFAULT_MIGRATE_CONCURRENCY, MIN_MIGRATE_CONCURRENCY),
    MAX_MIGRATE_CONCURRENCY,
  );
  const log = opts.log ?? (() => undefined);

  const listOpts: ListPartsOptions = {
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts.after !== undefined ? { after: opts.after } : {}),
  };
  const rows = await opts.index.listEncryptedParts(listOpts);
  const lastRow = rows.at(-1);
  const result: MigrateTranscriptsPlainResult = {
    dryRun,
    mode: "migrate",
    total: rows.length,
    migrated: 0,
    skipped: 0,
    failed: 0,
    deletedOld: 0,
    wouldDeleteOld: 0,
    deleteFailed: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    ...(lastRow ? { lastCursor: partLabel(lastRow) } : {}),
  };

  if (rows.length === 0) return result;

  const { Decrypter } = await import("age-encryption");

  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const row = rows[next++];
      if (!row) return;
      const label = partLabel(row);
      try {
        if (!isLegacyAgeKey(row.objectKey)) {
          throw new MigrateError("invalid_key", `part ${label}: object key does not end with .jsonl.gz.age or .sqlite.gz.age`);
        }
        const plainKey = row.objectKey.slice(0, -4);
        if (!Number.isSafeInteger(row.plainBytes) || row.plainBytes < 0) {
          throw new MigrateError("invalid_gzip", `part ${label}: invalid plain_bytes metadata`);
        }

        let storedBytes: number;
        let gz: Uint8Array;
        {
          const stored = await opts.store.get(row.objectKey);
          if (!stored) {
            throw new MigrateError("missing_object", `part ${label}: encrypted object missing`);
          }
          if (row.storedSha256 && sha256Hex(stored) !== row.storedSha256) {
            throw new MigrateError("stored_sha_mismatch", `part ${label}: stored SHA-256 mismatch`);
          }
          storedBytes = stored.byteLength;
          try {
            const decrypter = new Decrypter();
            decrypter.addIdentity(opts.ageIdentity);
            gz = await decrypter.decrypt(stored);
          } catch {
            throw new MigrateError("decrypt_failed", `part ${label}: age decrypt failed`);
          }
        }

        await verifyGzipPlainStream(
          gz,
          row.plainBytes,
          row.sha256,
          `part ${label}: invalid gzip payload or longer than plain_bytes`,
          `part ${label}: plain checksum mismatch`,
        );

        const newStoredSha256 = sha256Hex(gz);
        const newObjectBytes = gz.byteLength;

        if (!dryRun) {
          await opts.store.putGzip(plainKey, gz);
          const readBack = await opts.store.get(plainKey);
          if (!readBack || readBack.byteLength !== newObjectBytes || sha256Hex(readBack) !== newStoredSha256) {
            throw new MigrateError("readback_verify", `part ${label}: uploaded plain object failed read-back verification`);
          }
          const updated = await opts.index.markPartPlain(row.fileId, row.startOffset, row.objectKey, {
            objectKey: plainKey,
            objectBytes: newObjectBytes,
            storedSha256: newStoredSha256,
          });
          if (!updated) {
            result.skipped += 1;
            continue;
          }
        }

        result.migrated += 1;
        result.bytesBefore += storedBytes;
        result.bytesAfter += newObjectBytes;
      } catch (err) {
        result.failed += 1;
        log(`part ${label}: ${safeError(err)}`);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(rows.length, concurrency) }, worker));
  return result;
}

/**
 * Pass 2 (`--delete-old`): Safe cleanup pass over `encrypted = false` rows after a grace period.
 * For each plain part:
 *   1. Derives `oldKey = object_key + ".age"` and checks whether it exists in the store.
 *   2. Reads the plain object and verifies its byte length and SHA-256 against the DB row.
 *   3. Confirms no row in `ais_transcript_part` still references `oldKey`.
 *   4. Deletes `oldKey` (unless `dryRun`), counting `deletedOld` / `wouldDeleteOld` and `deleteFailed` separately.
 */
export async function cleanupOldAgeObjects(
  opts: CleanupOldAgeOptions,
): Promise<MigrateTranscriptsPlainResult> {
  const dryRun = opts.dryRun === true;
  const concurrency = Math.min(
    Math.max(opts.concurrency ?? DEFAULT_MIGRATE_CONCURRENCY, MIN_MIGRATE_CONCURRENCY),
    MAX_MIGRATE_CONCURRENCY,
  );
  const log = opts.log ?? (() => undefined);

  const listOpts: ListPartsOptions = {
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts.after !== undefined ? { after: opts.after } : {}),
  };
  const rows = await opts.index.listPlainParts(listOpts);
  const lastRow = rows.at(-1);
  const result: MigrateTranscriptsPlainResult = {
    dryRun,
    mode: "delete-old",
    total: rows.length,
    migrated: 0,
    skipped: 0,
    failed: 0,
    deletedOld: 0,
    wouldDeleteOld: 0,
    deleteFailed: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    ...(lastRow ? { lastCursor: partLabel(lastRow) } : {}),
  };

  if (rows.length === 0) return result;

  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const row = rows[next++];
      if (!row) return;
      const label = partLabel(row);
      try {
        if (!PLAIN_GZ_KEY_RE.test(row.objectKey)) {
          result.skipped += 1;
          continue;
        }
        const oldKey = `${row.objectKey}.age`;
        if (!isLegacyAgeKey(oldKey)) {
          result.skipped += 1;
          continue;
        }

        const oldExists = await opts.store.exists(oldKey);
        if (!oldExists) {
          result.skipped += 1;
          continue;
        }

        const plainObj = await opts.store.get(row.objectKey);
        if (!plainObj) {
          throw new MigrateError("plain_missing", `part ${label}: plain object missing; refusing to delete old .age`);
        }
        if (row.objectBytes > 0 && plainObj.byteLength !== row.objectBytes) {
          throw new MigrateError("plain_size_mismatch", `part ${label}: plain object size mismatch; refusing to delete old .age`);
        }
        if (row.storedSha256) {
          if (sha256Hex(plainObj) !== row.storedSha256) {
            throw new MigrateError("plain_stored_sha_mismatch", `part ${label}: plain object stored SHA-256 mismatch; refusing to delete old .age`);
          }
        } else {
          await verifyGzipPlainStream(
            plainObj,
            row.plainBytes,
            row.sha256,
            `part ${label}: plain object is invalid gzip; refusing to delete old .age`,
            `part ${label}: plain checksum mismatch; refusing to delete old .age`,
          );
        }

        if (await opts.index.isObjectKeyReferenced(oldKey)) {
          result.skipped += 1;
          continue;
        }

        if (dryRun) {
          result.wouldDeleteOld += 1;
        } else {
          await opts.store.deleteObject(oldKey);
          result.deletedOld += 1;
        }
      } catch (err) {
        result.deleteFailed += 1;
        log(`cleanup part ${label}: ${safeError(err)}`);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(rows.length, concurrency) }, worker));
  return result;
}
