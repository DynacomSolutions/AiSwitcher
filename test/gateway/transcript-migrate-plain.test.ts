import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  migrateTranscriptsPlain,
  type EncryptedPartRow,
  type MigratePlainIndex,
  type MigratePlainStore,
} from "../../src/gateway/transcripts/migrate-plain.ts";
import { S3ObjectStore } from "../../src/gateway/transcripts/object-store.ts";
import { openPart, sealPart, sha256Hex } from "../../src/gateway/transcripts/seal.ts";
import { TranscriptShipper } from "../../src/gateway/transcripts/shipper.ts";
import { AGE, MemoryIndex, MemoryStore } from "./transcript-kit.ts";

class MemMigrateStore implements MigratePlainStore {
  readonly objects = new Map<string, Uint8Array>();
  readonly puts: string[] = [];
  readonly deletes: string[] = [];

  async get(key: string): Promise<Uint8Array | undefined> {
    return this.objects.get(key)?.slice();
  }

  async putGzip(key: string, bytes: Uint8Array): Promise<void> {
    this.objects.set(key, bytes.slice());
    this.puts.push(key);
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
    this.deletes.push(key);
  }
}

interface MemRow extends EncryptedPartRow {
  encrypted: boolean;
}

class MemMigrateIndex implements MigratePlainIndex {
  readonly rows: MemRow[] = [];
  readonly updates: Array<{ id: number; objectKey: string; objectBytes: number; storedSha256: string }> = [];
  forceSkipIds = new Set<number>();

  async listEncryptedParts(limit?: number): Promise<EncryptedPartRow[]> {
    const filtered = this.rows.filter((r) => r.encrypted).sort((a, b) => a.id - b.id);
    return (limit !== undefined ? filtered.slice(0, limit) : filtered).map((r) => ({ ...r }));
  }

  async markPartPlain(
    id: number,
    update: { objectKey: string; objectBytes: number; storedSha256: string },
  ): Promise<boolean> {
    if (this.forceSkipIds.has(id)) return false;
    const row = this.rows.find((r) => r.id === id && r.encrypted);
    if (!row) return false;
    row.objectKey = update.objectKey;
    row.objectBytes = update.objectBytes;
    row.storedSha256 = update.storedSha256;
    row.encrypted = false;
    this.updates.push({ id, ...update });
    return true;
  }
}

async function seedEncryptedPart(
  store: MemMigrateStore,
  index: MemMigrateIndex,
  id: number,
  key: string,
  plainText: string,
): Promise<{ plain: Uint8Array; storedSha256: string }> {
  const plain = new TextEncoder().encode(plainText);
  const sealed = await sealPart(plain, AGE.recipient);
  store.objects.set(key, sealed.stored.slice());
  index.rows.push({
    id,
    fileId: 100 + id,
    objectKey: key,
    plainBytes: plain.byteLength,
    objectBytes: sealed.stored.byteLength,
    sha256: sha256Hex(plain),
    storedSha256: sealed.storedSha256,
    encrypted: true,
  });
  return { plain, storedSha256: sealed.storedSha256 };
}

describe("ObjectStore append-only invariant", () => {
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

    // Same part succeeds when ageIdentity is provided (mixed archive compatibility).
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

describe("migrateTranscriptsPlain", () => {
  test("dry-run verifies and reports without uploading, updating Postgres, or deleting", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    await seedEncryptedPart(store, index, 1, "claude/a/_/s1/0-20.n1.jsonl.gz.age", '{"msg":"hello world"}\n');

    const res = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
      dryRun: true,
      deleteOld: true,
    });

    expect(res.dryRun).toBe(true);
    expect(res.total).toBe(1);
    expect(res.migrated).toBe(1);
    expect(res.skipped).toBe(0);
    expect(res.failed).toBe(0);
    expect(res.deletedOld).toBe(0);
    expect(res.bytesBefore).toBeGreaterThan(0);
    expect(res.bytesAfter).toBeGreaterThan(0);
    expect(store.puts).toEqual([]);
    expect(store.deletes).toEqual([]);
    expect(index.updates).toEqual([]);
    expect(index.rows[0]!.encrypted).toBe(true);
  });

  test("migrates .age to plain .gz, updates DB, preserves .age by default, and is idempotent on re-run", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    const jsonlKey = "claude/a/_/s1/0-100.n1.jsonl.gz.age";
    const sqliteKey = "opencode/oc1/_/opencode.db/0-200.n2.sqlite.gz.age";
    const p1 = await seedEncryptedPart(store, index, 1, jsonlKey, '{"type":"user","text":"first"}\n');
    const p2 = await seedEncryptedPart(store, index, 2, sqliteKey, "sqlite-binary-payload-SYNTHETIC_FIXTURE");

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

    // Re-running is a no-op.
    const rerun = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
    });
    expect(rerun.total).toBe(0);
    expect(rerun.migrated).toBe(0);
    expect(rerun.failed).toBe(0);
  });

  test("with --delete-old, deletes old .age only after Postgres update commits; skips delete if row already migrated", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    const key1 = "claude/a/_/s1/0-10.n1.jsonl.gz.age";
    const key2 = "claude/a/_/s2/0-10.n2.jsonl.gz.age";
    await seedEncryptedPart(store, index, 1, key1, '{"k":1}\n');
    await seedEncryptedPart(store, index, 2, key2, '{"k":2}\n');
    index.forceSkipIds.add(2);

    const res = await migrateTranscriptsPlain({
      index,
      store,
      ageIdentity: AGE.identity,
      deleteOld: true,
    });

    expect(res.total).toBe(2);
    expect(res.migrated).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.deletedOld).toBe(1);
    expect(store.deletes).toEqual([key1]);
    expect(store.objects.has(key1)).toBe(false);
    expect(store.objects.has(key2)).toBe(true);
  });

  test("rejects stored SHA-256 mismatch and non-.age keys without uploading or deleting", async () => {
    const store = new MemMigrateStore();
    const index = new MemMigrateIndex();
    const badShaKey = "claude/a/_/s1/0-10.bad.jsonl.gz.age";
    await seedEncryptedPart(store, index, 1, badShaKey, '{"ok":false}\n');
    index.rows[0]!.storedSha256 = "0".repeat(64);

    index.rows.push({
      id: 2,
      fileId: 102,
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
      deleteOld: true,
    });

    expect(res.total).toBe(2);
    expect(res.migrated).toBe(0);
    expect(res.failed).toBe(2);
    expect(res.deletedOld).toBe(0);
    expect(store.puts).toEqual([]);
    expect(store.deletes).toEqual([]);
    expect(store.objects.has(badShaKey)).toBe(true);
    expect(index.rows[0]!.encrypted).toBe(true);
    expect(index.rows[1]!.encrypted).toBe(true);
  });
});
