import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { parsePartCursor } from "../../src/cli/gateway/migrate-transcripts-plain.ts";
import {
  cleanupOldAgeObjects,
  MigrateError,
  migrateTranscriptsPlain,
  S3MigratePlainStore,
  type ListPartsOptions,
  type MigratePlainIndex,
  type MigratePlainStore,
  type TranscriptPartMigrationRow,
} from "../../src/gateway/transcripts/migrate-plain.ts";
import { S3ObjectStore } from "../../src/gateway/transcripts/object-store.ts";
import { MAX_PART_PLAIN_BYTES, openPart, sealPart, sha256Hex } from "../../src/gateway/transcripts/seal.ts";
import { TranscriptShipper } from "../../src/gateway/transcripts/shipper.ts";
import { AGE, MemoryIndex, MemoryStore } from "./transcript-kit.ts";

class MemMigrateStore implements MigratePlainStore {
  readonly objects = new Map<string, Uint8Array>();
  readonly puts: string[] = [];
  readonly deletes: string[] = [];
  corruptPut?: (bytes: Uint8Array) => Uint8Array;

  async get(key: string): Promise<Uint8Array | undefined> {
    return this.objects.get(key)?.slice();
  }

  async exists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }

  async putGzip(key: string, bytes: Uint8Array): Promise<void> {
    const stored = this.corruptPut ? this.corruptPut(bytes) : bytes;
    this.objects.set(key, stored.slice());
    this.puts.push(key);
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
    this.deletes.push(key);
  }
}

interface MemRow extends TranscriptPartMigrationRow {
  encrypted: boolean;
}

class MemMigrateIndex implements MigratePlainIndex {
  readonly rows: MemRow[] = [];
  readonly updates: Array<{
    fileId: number;
    startOffset: number;
    oldObjectKey: string;
    objectKey: string;
    objectBytes: number;
    storedSha256: string;
  }> = [];
  forceSkipKeys = new Set<string>();

  private list(encrypted: boolean, opts?: ListPartsOptions): TranscriptPartMigrationRow[] {
    let filtered = this.rows
      .filter((r) => r.encrypted === encrypted)
      .sort((a, b) => a.fileId - b.fileId || a.startOffset - b.startOffset);
    if (opts?.after) {
      const { fileId, startOffset } = opts.after;
      filtered = filtered.filter((r) => r.fileId > fileId || (r.fileId === fileId && r.startOffset > startOffset));
    }
    if (opts?.limit !== undefined) {
      filtered = filtered.slice(0, opts.limit);
    }
    return filtered.map((r) => ({ ...r }));
  }

  async listEncryptedParts(opts?: ListPartsOptions): Promise<TranscriptPartMigrationRow[]> {
    return this.list(true, opts);
  }

  async listPlainParts(opts?: ListPartsOptions): Promise<TranscriptPartMigrationRow[]> {
    return this.list(false, opts);
  }

  async markPartPlain(
    fileId: number,
    startOffset: number,
    oldObjectKey: string,
    update: { objectKey: string; objectBytes: number; storedSha256: string },
  ): Promise<boolean> {
    if (this.forceSkipKeys.has(`${fileId}:${startOffset}`)) return false;
    const row = this.rows.find(
      (r) => r.fileId === fileId && r.startOffset === startOffset && r.encrypted && r.objectKey === oldObjectKey,
    );
    if (!row) return false;
    row.objectKey = update.objectKey;
    row.objectBytes = update.objectBytes;
    row.storedSha256 = update.storedSha256;
    row.encrypted = false;
    this.updates.push({ fileId, startOffset, oldObjectKey, ...update });
    return true;
  }

  async isObjectKeyReferenced(objectKey: string): Promise<boolean> {
    return this.rows.some((r) => r.objectKey === objectKey);
  }
}

async function seedEncryptedPart(
  store: MemMigrateStore,
  index: MemMigrateIndex,
  fileId: number,
  startOffset: number,
  key: string,
  plainText: string,
): Promise<{ plain: Uint8Array; storedSha256: string }> {
  const plain = new TextEncoder().encode(plainText);
  const sealed = await sealPart(plain, AGE.recipient);
  store.objects.set(key, sealed.stored.slice());
  index.rows.push({
    fileId,
    startOffset,
    objectKey: key,
    plainBytes: plain.byteLength,
    objectBytes: sealed.stored.byteLength,
    sha256: sha256Hex(plain),
    storedSha256: sealed.storedSha256,
    encrypted: true,
  });
  return { plain, storedSha256: sealed.storedSha256 };
}

describe("ObjectStore append-only invariant and delete key guard", () => {
  test("S3ObjectStore exposes no delete method", () => {
    const s = new S3ObjectStore({
      endpoint: "http://store.example.com",
      bucket: "ais-agent-transcripts",
      region: "auto",
      accessKeyId: "SYNTHETIC_FIXTURE_id",
      secretAccessKey: "SYNTHETIC_FIXTURE_key",
    });
    expect("delete" in s).toBe(false);
    expect("deleteObject" in s).toBe(false);
  });

  test("S3MigratePlainStore.deleteObject refuses keys not ending in .jsonl.gz.age or .sqlite.gz.age", async () => {
    const s = new S3MigratePlainStore({
      endpoint: "http://store.example.com",
      bucket: "ais-agent-transcripts",
      region: "auto",
      accessKeyId: "SYNTHETIC_FIXTURE_id",
      secretAccessKey: "SYNTHETIC_FIXTURE_key",
    });
    for (const badKey of [
      "claude/a/_/s1/0-10.n1.jsonl.gz",
      "opencode/oc1/_/opencode.db/0-10.n1.sqlite.gz",
      "claude/a/_/s1/0-10.n1.txt.age",
      "claude/a/_/s1/0-10.n1.jsonl.age",
      "",
    ]) {
      try {
        await s.deleteObject(badKey);
        throw new Error(`expected deleteObject(${badKey}) to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(MigrateError);
        expect((err as MigrateError).code).toBe("unsafe_delete_key");
      }
    }
  });
});

describe("plain gzip shipping and reading", () => {
  test("ships JSONL and SQLite parts as plain .gz without any age recipient, and reads them without age identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "ais-plain-gz-"));
    const jsonlRel = "claude/alpha/-srv-p/s1.jsonl";
    const jsonlPath = join(root, "claude/alpha/projects/-srv-p/s1.jsonl");
    const dbPath = join(root, "opencode/oc1/data/opencode/opencode.db");
    await mkdir(dirname(jsonlPath), { recursive: true });
    await mkdir(dirname(dbPath), { recursive: true });

    const line = `${JSON.stringify({ type: "user", message: "hello plain gz", timestamp: "2026-12-25T00:00:00Z" })}\n`;
    await writeFile(jsonlPath, line);
    const db = new Database(dbPath);
    db.run("CREATE TABLE sessions (id TEXT PRIMARY KEY, body TEXT)");
    db.run("INSERT INTO sessions VALUES ('s1', 'plain sqlite')");
    db.close();

    const store = new MemoryStore();
    const index = new MemoryIndex();
    const shipper = new TranscriptShipper({
      root,
      node: "node-a",
      index,
      store,
      concurrency: 2,
      flushGapMs: 0,
      settleMs: 0,
      partBytes: 1024 * 1024,
      retryMs: 1000,
    });

    const res = await shipper.scanOnce();
    expect(res.failures).toBe(0);
    expect(res.shippedParts).toBe(2);

    const allParts = [...index.parts.values()].flat();
    expect(allParts).toHaveLength(2);
    for (const part of allParts) {
      expect(part.encrypted).toBe(false);
      expect(part.objectKey.endsWith(".age")).toBe(false);
      expect(part.objectKey.endsWith(".jsonl.gz") || part.objectKey.endsWith(".sqlite.gz")).toBe(true);
      const raw = (await store.get(part.objectKey))!;
      const plain = await openPart(raw, part, undefined);
      expect(plain.byteLength).toBe(part.plainBytes);
      expect(sha256Hex(plain)).toBe(part.sha256);
    }
    expect(jsonlRel).toContain("s1.jsonl");
  });

  test("openPart refuses encrypted=true without ageIdentity and names AIS_TRANSCRIPT_AGE_IDENTITY", async () => {
    const plain = new TextEncoder().encode("secret transcript line\n");
    const sealed = await sealPart(plain, AGE.recipient);
    await expect(
      openPart(
        sealed.stored,
        {
          plainBytes: plain.byteLength,
          sha256: sha256Hex(plain),
          storedSha256: sealed.storedSha256,
          encrypted: true,
        },
        undefined,
      ),
    ).rejects.toThrow(/AIS_TRANSCRIPT_AGE_IDENTITY/);

    const opened = await openPart(
      sealed.stored,
      {
        plainBytes: plain.byteLength,
        sha256: sha256Hex(plain),
        storedSha256: sealed.storedSha256,
        encrypted: true,
      },
      AGE.identity,
    );
    expect(new TextDecoder().decode(opened)).toBe("secret transcript line\n");
  });
});

describe("parsePartCursor", () => {
  test("parses valid <file_id>:<start_offset> and rejects malformed input", () => {
    expect(parsePartCursor(undefined)).toBeUndefined();
    expect(parsePartCursor("12:0")).toEqual({ fileId: 12, startOffset: 0 });
    expect(parsePartCursor(" 101:4096 ")).toEqual({ fileId: 101, startOffset: 4096 });
    expect(() => parsePartCursor("12")).toThrow(/--after/);
    expect(() => parsePartCursor("-1:0")).toThrow(/--after/);
    expect(() => parsePartCursor("abc:1")).toThrow(/--after/);
  });
});

describe("migrateTranscriptsPlain (pass 1)", () => {
  test("dry-run verifies and reports without uploading, updating Postgres, or deleting", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    await seedEncryptedPart(store, index, 1, 0, "claude/a/_/s1/0-20.n1.jsonl.gz.age", '{"msg":"hello world"}\n');

    const res = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
      dryRun: true,
    });

    expect(res.mode).toBe("migrate");
    expect(res.dryRun).toBe(true);
    expect(res.total).toBe(1);
    expect(res.migrated).toBe(1);
    expect(res.skipped).toBe(0);
    expect(res.failed).toBe(0);
    expect(res.deletedOld).toBe(0);
    expect(res.wouldDeleteOld).toBe(0);
    expect(res.deleteFailed).toBe(0);
    expect(res.bytesBefore).toBeGreaterThan(0);
    expect(res.bytesAfter).toBeGreaterThan(0);
    expect(res.lastCursor).toBe("1:0");
    expect(store.puts).toEqual([]);
    expect(store.deletes).toEqual([]);
    expect(index.updates).toEqual([]);
    expect(index.rows[0]!.encrypted).toBe(true);
  });

  test("migrates .age to plain .gz, updates DB, never deletes .age inline, and is idempotent on re-run", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    const jsonlKey = "claude/a/_/s1/0-100.n1.jsonl.gz.age";
    const sqliteKey = "opencode/oc1/_/opencode.db/0-200.n2.sqlite.gz.age";
    const p1 = await seedEncryptedPart(store, index, 1, 0, jsonlKey, '{"type":"user","text":"first"}\n');
    const p2 = await seedEncryptedPart(store, index, 2, 0, sqliteKey, "sqlite-binary-payload-SYNTHETIC_FIXTURE");

    const res = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
    });

    expect(res.total).toBe(2);
    expect(res.migrated).toBe(2);
    expect(res.failed).toBe(0);
    expect(res.deletedOld).toBe(0);
    expect(store.deletes).toEqual([]);
    expect(store.objects.has(jsonlKey)).toBe(true);
    expect(store.objects.has(sqliteKey)).toBe(true);
    expect(store.objects.has("claude/a/_/s1/0-100.n1.jsonl.gz")).toBe(true);
    expect(store.objects.has("opencode/oc1/_/opencode.db/0-200.n2.sqlite.gz")).toBe(true);

    for (const [row, expected] of [
      [index.rows[0]!, p1.plain],
      [index.rows[1]!, p2.plain],
    ] as const) {
      expect(row.encrypted).toBe(false);
      expect(row.objectKey.endsWith(".age")).toBe(false);
      const gz = store.objects.get(row.objectKey)!;
      expect(row.objectBytes).toBe(gz.byteLength);
      expect(row.storedSha256).toBe(sha256Hex(gz));
      const opened = await openPart(gz, row, undefined);
      expect(opened).toEqual(expected);
    }

    const rerun = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
    });
    expect(rerun.total).toBe(0);
    expect(rerun.migrated).toBe(0);
    expect(rerun.failed).toBe(0);
  });

  test("rejects DB update and never deletes when read-back verification fails (corrupted/truncated put)", async () => {
    const store = new MemMigrateStore();
    store.corruptPut = (bytes) => bytes.slice(0, Math.max(1, bytes.byteLength - 3));
    const index = new MemMigrateIndex();
    const key = "claude/a/_/s1/0-10.n1.jsonl.gz.age";
    await seedEncryptedPart(store, index, 1, 0, key, '{"corrupt":"test"}\n');

    const logs: string[] = [];
    const res = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
      log: (m) => logs.push(m),
    });

    expect(res.total).toBe(1);
    expect(res.migrated).toBe(0);
    expect(res.failed).toBe(1);
    expect(index.updates).toEqual([]);
    expect(index.rows[0]!.encrypted).toBe(true);
    expect(index.rows[0]!.objectKey).toBe(key);
    expect(store.deletes).toEqual([]);
    expect(store.objects.has(key)).toBe(true);
    expect(logs.some((l) => l.includes("read-back verification"))).toBe(true);
  });

  test("supports --after cursor pagination to advance past a failing row", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    await seedEncryptedPart(store, index, 1, 0, "claude/a/_/s1/0-10.bad.jsonl.gz.age", '{"bad":true}\n');
    index.rows[0]!.storedSha256 = "0".repeat(64);
    await seedEncryptedPart(store, index, 1, 10, "claude/a/_/s1/10-20.ok.jsonl.gz.age", '{"ok":true}\n');
    await seedEncryptedPart(store, index, 2, 0, "claude/a/_/s2/0-10.ok.jsonl.gz.age", '{"ok":2}\n');

    const first = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
      limit: 1,
    });
    expect(first.total).toBe(1);
    expect(first.failed).toBe(1);
    expect(first.lastCursor).toBe("1:0");

    const second = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
      after: parsePartCursor(first.lastCursor),
      limit: 2,
    });
    expect(second.total).toBe(2);
    expect(second.migrated).toBe(2);
    expect(second.failed).toBe(0);
    expect(second.lastCursor).toBe("2:0");
    expect(index.rows[0]!.encrypted).toBe(true);
    expect(index.rows[1]!.encrypted).toBe(false);
    expect(index.rows[2]!.encrypted).toBe(false);
  });

  test("rejects stored SHA-256 mismatch and non-.age keys without uploading or deleting", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    const badShaKey = "claude/a/_/s1/0-10.bad.jsonl.gz.age";
    await seedEncryptedPart(store, index, 1, 0, badShaKey, '{"ok":false}\n');
    index.rows[0]!.storedSha256 = "0".repeat(64);

    index.rows.push({
      fileId: 2,
      startOffset: 0,
      objectKey: "claude/a/_/s2/0-10.plain.jsonl.gz",
      plainBytes: 5,
      objectBytes: gzipSync(new Uint8Array([1, 2, 3, 4, 5])).byteLength,
      sha256: "1".repeat(64),
      storedSha256: null,
      encrypted: true,
    });

    const res = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
    });

    expect(res.total).toBe(2);
    expect(res.migrated).toBe(0);
    expect(res.failed).toBe(2);
    expect(store.puts).toEqual([]);
    expect(store.deletes).toEqual([]);
    expect(store.objects.has(badShaKey)).toBe(true);
    expect(index.rows[0]!.encrypted).toBe(true);
    expect(index.rows[1]!.encrypted).toBe(true);
  });

  test("counts skipped when markPartPlain returns false", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    await seedEncryptedPart(store, index, 1, 0, "claude/a/_/s1/0-10.n1.jsonl.gz.age", '{"k":1}\n');
    index.forceSkipKeys.add("1:0");

    const res = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
    });
    expect(res.total).toBe(1);
    expect(res.migrated).toBe(0);
    expect(res.skipped).toBe(1);
    expect(res.failed).toBe(0);
  });

  test("migrates legacy encrypted parts larger than MAX_PART_PLAIN_BYTES via streaming gunzip verification", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    const plainBytes = MAX_PART_PLAIN_BYTES + 1024 * 1024; // 33 MiB uncompressed, highly compressible
    const plain = new Uint8Array(plainBytes).fill(0x61); // 'a'
    const sealed = await sealPart(plain, AGE.recipient);
    const oldKey = "claude/a/_/s-large/0-34603008.n1.jsonl.gz.age";
    const plainKey = "claude/a/_/s-large/0-34603008.n1.jsonl.gz";
    store.objects.set(oldKey, sealed.stored.slice());
    index.rows.push({
      fileId: 107265,
      startOffset: 571823439,
      objectKey: oldKey,
      plainBytes,
      objectBytes: sealed.stored.byteLength,
      sha256: sha256Hex(plain),
      storedSha256: sealed.storedSha256,
      encrypted: true,
    });

    const res = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
    });

    expect(res.total).toBe(1);
    expect(res.migrated).toBe(1);
    expect(res.failed).toBe(0);
    expect(store.objects.has(plainKey)).toBe(true);
    expect(store.objects.has(oldKey)).toBe(true);
    expect(index.rows[0]!.encrypted).toBe(false);
    expect(index.rows[0]!.objectKey).toBe(plainKey);
    const gz = store.objects.get(plainKey)!;
    expect(index.rows[0]!.objectBytes).toBe(gz.byteLength);
    expect(index.rows[0]!.storedSha256).toBe(sha256Hex(gz));
  });

  test("rejects gzip payload that expands past plain_bytes and rejects negative plain_bytes", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    const actualPlain = new Uint8Array(2 * 1024 * 1024).fill(0x62);
    const sealed = await sealPart(actualPlain, AGE.recipient);
    const bombKey = "claude/a/_/s-bomb/0-100.n1.jsonl.gz.age";
    store.objects.set(bombKey, sealed.stored.slice());
    index.rows.push({
      fileId: 10,
      startOffset: 0,
      objectKey: bombKey,
      plainBytes: 1024, // smaller than actual decompressed length
      objectBytes: sealed.stored.byteLength,
      sha256: sha256Hex(actualPlain),
      storedSha256: sealed.storedSha256,
      encrypted: true,
    });

    const negKey = "claude/a/_/s-neg/0-100.n1.jsonl.gz.age";
    await seedEncryptedPart(store, index, 11, 0, negKey, '{"neg":true}\n');
    index.rows[1]!.plainBytes = -1;

    const logs: string[] = [];
    const res = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
      log: (m) => logs.push(m),
    });

    expect(res.total).toBe(2);
    expect(res.migrated).toBe(0);
    expect(res.failed).toBe(2);
    expect(store.puts).toEqual([]);
    expect(index.updates).toEqual([]);
    expect(logs.some((l) => l.includes("10:0") && l.includes("longer than plain_bytes"))).toBe(true);
    expect(logs.some((l) => l.includes("11:0") && l.includes("invalid plain_bytes"))).toBe(true);
  });
});

describe("cleanupOldAgeObjects (pass 2: --delete-old)", () => {
  test("two-pass cleanup dry-run reports wouldDeleteOld without deleting, then deletes after verification", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    const key1 = "claude/a/_/s1/0-10.n1.jsonl.gz.age";
    const key2 = "opencode/oc1/_/opencode.db/0-20.n2.sqlite.gz.age";
    await seedEncryptedPart(store, index, 1, 0, key1, '{"k":1}\n');
    await seedEncryptedPart(store, index, 2, 0, key2, "sqlite-payload");

    const pass1 = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
    });
    expect(pass1.migrated).toBe(2);
    expect(store.objects.has(key1)).toBe(true);
    expect(store.objects.has(key2)).toBe(true);

    const dry = await cleanupOldAgeObjects({
      index,
      store,
      dryRun: true,
    });
    expect(dry.mode).toBe("delete-old");
    expect(dry.dryRun).toBe(true);
    expect(dry.total).toBe(2);
    expect(dry.wouldDeleteOld).toBe(2);
    expect(dry.deletedOld).toBe(0);
    expect(dry.deleteFailed).toBe(0);
    expect(store.deletes).toEqual([]);

    const cleanup = await cleanupOldAgeObjects({
      index,
      store,
    });
    expect(cleanup.total).toBe(2);
    expect(cleanup.deletedOld).toBe(2);
    expect(cleanup.wouldDeleteOld).toBe(0);
    expect(cleanup.deleteFailed).toBe(0);
    expect(store.objects.has(key1)).toBe(false);
    expect(store.objects.has(key2)).toBe(false);

    // Re-run skips because old .age objects are already gone.
    const rerun = await cleanupOldAgeObjects({ index, store });
    expect(rerun.total).toBe(2);
    expect(rerun.skipped).toBe(2);
    expect(rerun.deletedOld).toBe(0);
    expect(rerun.deleteFailed).toBe(0);
  });

  test("skips deleting .age when plain object fails verification", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    const oldKey = "claude/a/_/s1/0-10.n1.jsonl.gz.age";
    const plainKey = "claude/a/_/s1/0-10.n1.jsonl.gz";
    await seedEncryptedPart(store, index, 1, 0, oldKey, '{"k":1}\n');
    await migrateTranscriptsPlain({ index, store, ageIdentity: AGE.identity });

    // Corrupt the plain object after migration.
    store.objects.set(plainKey, new Uint8Array([1, 2, 3]));

    const res = await cleanupOldAgeObjects({ index, store });
    expect(res.total).toBe(1);
    expect(res.deletedOld).toBe(0);
    expect(res.deleteFailed).toBe(1);
    expect(store.deletes).toEqual([]);
    expect(store.objects.has(oldKey)).toBe(true);
  });

  test("verifies oversized plain part via streaming gunzip fallback when storedSha256 is null", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    const plainBytes = MAX_PART_PLAIN_BYTES + 1024 * 1024;
    const plain = new Uint8Array(plainBytes).fill(0x63);
    const gz = gzipSync(plain, { level: 6 });
    const plainKey = "claude/a/_/s-large/0-34603008.n1.jsonl.gz";
    const oldKey = `${plainKey}.age`;
    store.objects.set(plainKey, gz.slice());
    store.objects.set(oldKey, new Uint8Array([1, 2, 3, 4]));
    index.rows.push({
      fileId: 107265,
      startOffset: 571823439,
      objectKey: plainKey,
      plainBytes,
      objectBytes: gz.byteLength,
      sha256: sha256Hex(plain),
      storedSha256: null,
      encrypted: false,
    });

    const res = await cleanupOldAgeObjects({ index, store });
    expect(res.total).toBe(1);
    expect(res.deletedOld).toBe(1);
    expect(res.deleteFailed).toBe(0);
    expect(store.objects.has(oldKey)).toBe(false);
    expect(store.objects.has(plainKey)).toBe(true);
  });

  test("skips deleting .age when any DB row still references oldKey", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    const oldKey = "claude/a/_/s1/0-10.n1.jsonl.gz.age";
    await seedEncryptedPart(store, index, 1, 0, oldKey, '{"k":1}\n');
    await migrateTranscriptsPlain({ index, store, ageIdentity: AGE.identity });

    // Another row still references the old .age key.
    index.rows.push({
      fileId: 99,
      startOffset: 0,
      objectKey: oldKey,
      plainBytes: 8,
      objectBytes: 20,
      sha256: "a".repeat(64),
      storedSha256: "b".repeat(64),
      encrypted: true,
    });

    const res = await cleanupOldAgeObjects({ index, store });
    expect(res.total).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.deletedOld).toBe(0);
    expect(res.deleteFailed).toBe(0);
    expect(store.deletes).toEqual([]);
    expect(store.objects.has(oldKey)).toBe(true);
  });
});
