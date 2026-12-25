import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { migrate } from "../../src/gateway/pg-store.ts";
import { PgTranscriptIndex, type PartRecord } from "../../src/gateway/transcripts/index-store.ts";
import { PgMigratePlainIndex } from "../../src/gateway/transcripts/migrate-plain.ts";
import { UUID_A, UUID_B } from "./transcript-kit.ts";

const url = process.env.AIS_GATEWAY_TEST_DATABASE_URL;
const optOut = process.env.AIS_GATEWAY_TEST_NO_DATABASE === "1";

if (!url && process.env.CI && !optOut) {
  test("transcript migrate-plain pg tests need AIS_GATEWAY_TEST_DATABASE_URL in CI", () => {
    throw new Error("AIS_GATEWAY_TEST_DATABASE_URL is unset in CI; provide a Postgres service or set AIS_GATEWAY_TEST_NO_DATABASE=1");
  });
} else if (!url) {
  console.warn("SKIP transcript migrate-plain pg tests: AIS_GATEWAY_TEST_DATABASE_URL is not set");
  test.skip("transcript migrate-plain pg tests need AIS_GATEWAY_TEST_DATABASE_URL", () => {});
} else {
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!dbName.includes("test")) throw new Error(`refusing to use database "${dbName}": its name must contain "test"`);

  const admin = new SQL(url);
  const sql = new SQL(url, { max: 3 });
  const sha = (c: string): string => c.repeat(64).slice(0, 64);

  const part = (start: number, end: number, over: Partial<PartRecord> = {}): PartRecord => ({
    startOffset: start,
    endOffset: end,
    plainBytes: end - start,
    objectBytes: 24,
    lines: 1,
    sha256: sha("a"),
    storedSha256: sha("d"),
    encrypted: true,
    tailSha256: sha("b"),
    tailLen: Math.min(4096, end - start),
    objectKey: `claude/alpha/-srv-example-repo/${UUID_A}/${start}-${end}.n1.jsonl.gz.age`,
    firstEventAtMs: Date.UTC(2026, 2, 1, 9, 0, 0),
    lastEventAtMs: Date.UTC(2026, 2, 1, 9, 5, 0),
    ...over,
  });

  beforeEach(async () => {
    await migrate(url);
    await admin`TRUNCATE ais_transcript_file, ais_transcript_node RESTART IDENTITY CASCADE`;
  });
  afterEach(async () => {
    // cleanup handled by beforeEach truncate
  });
  afterAll(async () => {
    await sql.close();
    await admin.close();
  });

  describe("PgMigratePlainIndex", () => {
    test("lists by (file_id, start_offset), supports limit and after cursor, updates atomically with oldObjectKey, and tracks references", async () => {
      const txIndex = new PgTranscriptIndex(sql);
      const migrateIndex = new PgMigratePlainIndex(sql);

      const f1 = await txIndex.openFile("node-a", { tool: "claude", identity: "alpha", projectKey: "-srv-repo", sessionId: UUID_A }, 0, "a.jsonl");
      const f2 = await txIndex.openFile("node-a", { tool: "claude", identity: "alpha", projectKey: "-srv-repo", sessionId: UUID_B }, 0, "b.jsonl");

      const k1 = `claude/alpha/-srv-repo/${UUID_A}/0-100.n1.jsonl.gz.age`;
      const k2 = `claude/alpha/-srv-repo/${UUID_A}/100-200.n2.jsonl.gz.age`;
      const k3 = `claude/alpha/-srv-repo/${UUID_B}/0-50.n3.jsonl.gz.age`;

      await txIndex.commitPart(f1.id, part(0, 100, { objectKey: k1 }), { sha256: sha("c"), len: 100 });
      await txIndex.commitPart(f1.id, part(100, 200, { objectKey: k2 }), null);
      await txIndex.commitPart(f2.id, part(0, 50, { objectKey: k3 }), { sha256: sha("e"), len: 50 });

      const allEnc = await migrateIndex.listEncryptedParts();
      expect(allEnc.map((r) => [r.fileId, r.startOffset])).toEqual([
        [f1.id, 0],
        [f1.id, 100],
        [f2.id, 0],
      ]);

      const page1 = await migrateIndex.listEncryptedParts({ limit: 1 });
      expect(page1.map((r) => [r.fileId, r.startOffset])).toEqual([[f1.id, 0]]);

      const page2 = await migrateIndex.listEncryptedParts({
        after: { fileId: f1.id, startOffset: 0 },
        limit: 2,
      });
      expect(page2.map((r) => [r.fileId, r.startOffset])).toEqual([
        [f1.id, 100],
        [f2.id, 0],
      ]);

      expect(await migrateIndex.isObjectKeyReferenced(k1)).toBe(true);
      expect(await migrateIndex.isObjectKeyReferenced(k1.slice(0, -4))).toBe(false);

      // Wrong oldObjectKey refuses update.
      expect(
        await migrateIndex.markPartPlain(f1.id, 0, "wrong.jsonl.gz.age", {
          objectKey: k1.slice(0, -4),
          objectBytes: 18,
          storedSha256: sha("f"),
        }),
      ).toBe(false);

      // Matching (file_id, start_offset, encrypted=true, object_key) updates atomically.
      expect(
        await migrateIndex.markPartPlain(f1.id, 0, k1, {
          objectKey: k1.slice(0, -4),
          objectBytes: 18,
          storedSha256: sha("f"),
        }),
      ).toBe(true);

      // Re-run returns false (idempotent).
      expect(
        await migrateIndex.markPartPlain(f1.id, 0, k1, {
          objectKey: k1.slice(0, -4),
          objectBytes: 18,
          storedSha256: sha("f"),
        }),
      ).toBe(false);

      expect(await migrateIndex.isObjectKeyReferenced(k1)).toBe(false);
      expect(await migrateIndex.isObjectKeyReferenced(k1.slice(0, -4))).toBe(true);

      const plainRows = await migrateIndex.listPlainParts();
      expect(plainRows).toHaveLength(1);
      expect(plainRows[0]).toMatchObject({
        fileId: f1.id,
        startOffset: 0,
        objectKey: k1.slice(0, -4),
        objectBytes: 18,
        storedSha256: sha("f"),
      });

      const remainingEnc = await migrateIndex.listEncryptedParts();
      expect(remainingEnc.map((r) => [r.fileId, r.startOffset])).toEqual([
        [f1.id, 100],
        [f2.id, 0],
      ]);
    });
  });
}
