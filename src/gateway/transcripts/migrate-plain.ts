import { S3Client, type SQL } from "bun";
import { gunzipSync } from "node:zlib";
import type { ObjectStoreConfig } from "./config.ts";
import { MAX_PART_PLAIN_BYTES, MAX_PART_STORED_BYTES, sha256Hex } from "./seal.ts";

/**
 * One-time, idempotent migration helper that converts legacy `.age`-encrypted `ais_transcript_part` objects
 * in HoardDB to plain gzipped objects (`.jsonl.gz` / `.sqlite.gz`) and updates Postgres rows atomically.
 *
 * Kept strictly separate from `object-store.ts` and `shipper.ts` so the shipper's append-only `ObjectStore`
 * interface never exposes a `delete` method.
 */

export interface EncryptedPartRow {
  id: number;
  fileId: number;
  objectKey: string;
  plainBytes: number;
  objectBytes: number;
  sha256: string;
  storedSha256: string | null;
}

export interface MigratePlainStore {
  get(key: string): Promise<Uint8Array | undefined>;
  putGzip(key: string, bytes: Uint8Array): Promise<void>;
  deleteObject(key: string): Promise<void>;
}

export interface MigratePlainIndex {
  listEncryptedParts(limit?: number): Promise<EncryptedPartRow[]>;
  /**
   * Atomically updates the part row from encrypted `.age` to plain `.gz`.
   * Returns `true` when the row was updated (`encrypted = true` matched), `false` if already migrated.
   */
  markPartPlain(id: number, update: { objectKey: string; objectBytes: number; storedSha256: string }): Promise<boolean>;
}

export interface MigrateTranscriptsPlainOptions {
  index: MigratePlainIndex;
  store: MigratePlainStore;
  ageIdentity: string;
  dryRun?: boolean;
  deleteOld?: boolean;
  limit?: number;
  concurrency?: number;
  log?: (message: string) => void;
}

export interface MigrateTranscriptsPlainResult {
  dryRun: boolean;
  total: number;
  migrated: number;
  skipped: number;
  failed: number;
  deletedOld: number;
  bytesBefore: number;
  bytesAfter: number;
}

export const DEFAULT_MIGRATE_CONCURRENCY = 4;
export const MIN_MIGRATE_CONCURRENCY = 1;
export const MAX_MIGRATE_CONCURRENCY = 16;

const isMissing = (err: unknown): boolean => {
  const code = String((err as { code?: unknown })?.code ?? "");
  return code === "NoSuchKey" || code === "ERR_S3_NO_SUCH_KEY" || /no such key|not found/i.test(String((err as Error)?.message ?? ""));
};

const safeError = (err: unknown): string => {
  const e = err as { name?: unknown; code?: unknown; message?: unknown } | null;
  const name = typeof e?.name === "string" ? e.name : "Error";
  const code = typeof e?.code === "string" || typeof e?.code === "number" ? ` (${e.code})` : "";
  const msg = typeof e?.message === "string" ? e.message : "";
  if (/integrity|mismatch|checksum|gzip|decrypt|suffix|missing|over the read limit|age/i.test(msg)) {
    return msg;
  }
  return `${name}${code}`;
};

/** S3 store adapter scoped to the migration CLI only. Contains `deleteObject` for `--delete-old`. */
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
      throw new Error(`store get failed (${String((err as { code?: unknown })?.code ?? "")})`);
    }
  }

  async putGzip(key: string, bytes: Uint8Array): Promise<void> {
    try {
      await this.withTimeout(this.client.file(key).write(bytes, { type: "application/gzip" }));
    } catch (err) {
      throw new Error(`store put failed (${String((err as { code?: unknown })?.code ?? "")})`);
    }
  }

  async deleteObject(key: string): Promise<void> {
    try {
      await this.withTimeout(this.client.file(key).delete());
    } catch (err) {
      if (isMissing(err)) return;
      throw new Error(`store delete failed (${String((err as { code?: unknown })?.code ?? "")})`);
    }
  }
}

type Row = Record<string, unknown>;

/** Postgres index adapter for `ais_transcript_part`. */
export class PgMigratePlainIndex implements MigratePlainIndex {
  constructor(private readonly sql: SQL) {}

  async listEncryptedParts(limit?: number): Promise<EncryptedPartRow[]> {
    const rows = (
      limit !== undefined
        ? await this.sql.unsafe(
            `SELECT id, file_id, object_key, plain_bytes, object_bytes, sha256, stored_sha256
               FROM ais_transcript_part
              WHERE encrypted = true
              ORDER BY id ASC
              LIMIT $1`,
            [limit],
          )
        : await this.sql.unsafe(
            `SELECT id, file_id, object_key, plain_bytes, object_bytes, sha256, stored_sha256
               FROM ais_transcript_part
              WHERE encrypted = true
              ORDER BY id ASC`,
          )
    ) as Row[];
    return rows.map((r) => ({
      id: Number(r.id),
      fileId: Number(r.file_id),
      objectKey: String(r.object_key),
      plainBytes: Number(r.plain_bytes),
      objectBytes: Number(r.object_bytes),
      sha256: String(r.sha256),
      storedSha256: r.stored_sha256 === null || r.stored_sha256 === undefined ? null : String(r.stored_sha256),
    }));
  }

  async markPartPlain(
    id: number,
    update: { objectKey: string; objectBytes: number; storedSha256: string },
  ): Promise<boolean> {
    const rows = (await this.sql.unsafe(
      `UPDATE ais_transcript_part
          SET object_key = $1, object_bytes = $2, stored_sha256 = $3, encrypted = false
        WHERE id = $4 AND encrypted = true
        RETURNING id`,
      [update.objectKey, update.objectBytes, update.storedSha256, id],
    )) as Row[];
    return rows.length > 0;
  }
}

/**
 * Decrypts `.age` transcript parts into plain `.jsonl.gz` / `.sqlite.gz`, verifies stored SHA-256, gzip integrity,
 * plain byte length and plain SHA-256 before uploading, updates Postgres atomically with `WHERE encrypted = true`,
 * and only deletes the old `.age` object after the Postgres update commits (when `deleteOld` is enabled).
 */
export async function migrateTranscriptsPlain(
  opts: MigrateTranscriptsPlainOptions,
): Promise<MigrateTranscriptsPlainResult> {
  const dryRun = opts.dryRun === true;
  const deleteOld = opts.deleteOld === true && !dryRun;
  const concurrency = Math.min(
    Math.max(opts.concurrency ?? DEFAULT_MIGRATE_CONCURRENCY, MIN_MIGRATE_CONCURRENCY),
    MAX_MIGRATE_CONCURRENCY,
  );
  const log = opts.log ?? (() => undefined);

  const rows = await opts.index.listEncryptedParts(opts.limit);
  const result: MigrateTranscriptsPlainResult = {
    dryRun,
    total: rows.length,
    migrated: 0,
    skipped: 0,
    failed: 0,
    deletedOld: 0,
    bytesBefore: 0,
    bytesAfter: 0,
  };

  if (rows.length === 0) return result;

  const { Decrypter } = await import("age-encryption");

  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const row = rows[next++];
      if (!row) return;
      try {
        if (!row.objectKey.endsWith(".age")) {
          throw new Error(`part ${row.id}: object key does not end with .age suffix`);
        }
        const plainKey = row.objectKey.slice(0, -4);
        if (row.plainBytes > MAX_PART_PLAIN_BYTES || row.objectBytes > MAX_PART_STORED_BYTES) {
          throw new Error(`part ${row.id}: part is over the read limit`);
        }

        const stored = await opts.store.get(row.objectKey);
        if (!stored) {
          throw new Error(`part ${row.id}: encrypted object missing`);
        }
        if (stored.byteLength > MAX_PART_STORED_BYTES) {
          throw new Error(`part ${row.id}: encrypted object is over the read limit`);
        }
        if (row.storedSha256 && sha256Hex(stored) !== row.storedSha256) {
          throw new Error(`part ${row.id}: stored SHA-256 mismatch`);
        }

        let gz: Uint8Array;
        try {
          const decrypter = new Decrypter();
          decrypter.addIdentity(opts.ageIdentity);
          gz = await decrypter.decrypt(stored);
        } catch {
          throw new Error(`part ${row.id}: age decrypt failed`);
        }

        let plain: Uint8Array;
        try {
          plain = gunzipSync(gz, { maxOutputLength: row.plainBytes });
        } catch {
          throw new Error(`part ${row.id}: invalid gzip payload or longer than plain_bytes`);
        }
        if (plain.byteLength !== row.plainBytes || sha256Hex(plain) !== row.sha256) {
          throw new Error(`part ${row.id}: plain checksum mismatch`);
        }

        const newStoredSha256 = sha256Hex(gz);
        const newObjectBytes = gz.byteLength;

        if (!dryRun) {
          await opts.store.putGzip(plainKey, gz);
          const updated = await opts.index.markPartPlain(row.id, {
            objectKey: plainKey,
            objectBytes: newObjectBytes,
            storedSha256: newStoredSha256,
          });
          if (!updated) {
            result.skipped += 1;
            continue;
          }
          if (deleteOld) {
            await opts.store.deleteObject(row.objectKey);
            result.deletedOld += 1;
          }
        }

        result.migrated += 1;
        result.bytesBefore += stored.byteLength;
        result.bytesAfter += newObjectBytes;
      } catch (err) {
        result.failed += 1;
        log(`part ${row.id}: ${safeError(err)}`);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(rows.length, concurrency) }, worker));
  return result;
}
