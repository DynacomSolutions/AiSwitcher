import { Database } from "bun:sqlite";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Encrypter } from "age-encryption";
import { chmod, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { RESTORE_KINDS } from "../../src/gateway/admin-sessions-restore.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { SessionStore, type SessionPartRow, type SessionRestoreFile, type SessionsRestoreStore } from "../../src/gateway/sessions/session-store.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import {
  classifyTranscript,
  isSqliteTranscript,
  partObjectKey,
  walkTranscripts,
  type TranscriptFile,
} from "../../src/gateway/transcripts/classify.ts";
import {
  importBackupSessions,
  type BackupSessionFile,
  type ExistingTranscriptFile,
  type SessionImportSource,
} from "../../src/gateway/transcripts/import-sessions.ts";
import { openPart, sealPart, sha256Hex } from "../../src/gateway/transcripts/seal.ts";
import { TranscriptShipper, withSqliteSnapshot } from "../../src/gateway/transcripts/shipper.ts";
import { FakeObjects, makeKeys, sha, type Keys } from "./sessions-enrich-kit.ts";
import { AGE, CLAUDE_A, CODEX_C, makeRoot, MemoryIndex, MemoryStore, plainOfStored, UUID_A, writeRel } from "./transcript-kit.ts";

const roots: string[] = [];
const roDirs: string[] = [];

afterEach(async () => {
  for (const d of roDirs.splice(0)) await chmod(d, 0o755).catch(() => undefined);
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true }).catch(() => undefined);
});

async function root(): Promise<string> {
  const r = await makeRoot();
  roots.push(r);
  return r;
}

async function createWalSqliteDb(dbPath: string, rows: Array<{ id: number; body: string }>): Promise<Database> {
  await mkdir(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE IF NOT EXISTS sessions (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  const stmt = db.prepare("INSERT OR REPLACE INTO sessions (id, body) VALUES (?, ?)");
  for (const row of rows) stmt.run(row.id, row.body);
  return db;
}

describe("all-provider SQLite + JSONL classification and online snapshot shipping", () => {
  test("classifies all 5 SQLite provider stores alongside existing JSONL formats", () => {
    expect(classifyTranscript("opencode/oc1/data/opencode/opencode.db")).toEqual({
      tool: "opencode",
      identity: "oc1",
      projectKey: "_",
      sessionId: "opencode.db",
      format: "sqlite",
    });
    expect(classifyTranscript("opencode/oc1/opencode.db")).toEqual({
      tool: "opencode",
      identity: "oc1",
      projectKey: "_",
      sessionId: "opencode.db",
      format: "sqlite",
    });
    expect(classifyTranscript("zai/z1/data/crush.db")).toEqual({
      tool: "zai",
      identity: "z1",
      projectKey: "_",
      sessionId: "crush.db",
      format: "sqlite",
    });
    expect(classifyTranscript("zai/z1/data/proj-a/crush.db")).toEqual({
      tool: "zai",
      identity: "z1",
      projectKey: "data/proj-a",
      sessionId: "crush.db",
      format: "sqlite",
    });
    expect(classifyTranscript("crush/c1/crush.db")).toEqual({
      tool: "crush",
      identity: "c1",
      projectKey: "_",
      sessionId: "crush.db",
      format: "sqlite",
    });
    expect(classifyTranscript("zcode/zc1/cli/db/db.sqlite")).toEqual({
      tool: "zcode",
      identity: "zc1",
      projectKey: "_",
      sessionId: "db.sqlite",
      format: "sqlite",
    });
    expect(classifyTranscript("grok/g1/session_search.sqlite")).toEqual({
      tool: "grok",
      identity: "g1",
      projectKey: "_",
      sessionId: "session_search.sqlite",
      format: "sqlite",
    });
    expect(classifyTranscript("cursor/cu1/User/globalStorage/state.vscdb")).toEqual({
      tool: "cursor",
      identity: "cu1",
      projectKey: "User/globalStorage",
      sessionId: "state.vscdb",
      format: "sqlite",
    });
    expect(classifyTranscript("grokbuild/gb1/User/workspaceStorage/hash123/state.vscdb")).toEqual({
      tool: "grokbuild",
      identity: "gb1",
      projectKey: "User/workspaceStorage/hash123",
      sessionId: "state.vscdb",
      format: "sqlite",
    });
    // Existing JSONL formats remain intact and non-sqlite.
    const claudeRef = classifyTranscript(CLAUDE_A)!;
    expect(isSqliteTranscript(claudeRef)).toBe(false);
    expect(partObjectKey(claudeRef, 0, 0, 100, "a1b2")).toEndWith(".jsonl.gz");
    expect(partObjectKey(claudeRef, 0, 0, 100, "a1b2", { encrypted: true })).toEndWith(".jsonl.gz.age");

    const sqliteRef = classifyTranscript("opencode/oc1/data/opencode/opencode.db")!;
    expect(isSqliteTranscript(sqliteRef)).toBe(true);
    expect(partObjectKey(sqliteRef, 0, 0, 4096, "a1b2")).toBe("opencode/oc1/_/opencode.db/0-4096.a1b2.sqlite.gz");
    expect(partObjectKey(sqliteRef, 0, 0, 4096, "a1b2", { encrypted: true })).toBe("opencode/oc1/_/opencode.db/0-4096.a1b2.sqlite.gz.age");
  });

  test("walks all SQLite stores alongside JSONL transcripts under one identities root", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, "{}\n");
    await writeRel(r, CODEX_C, "{}\n");
    const dbPaths = [
      "opencode/oc1/data/opencode/opencode.db",
      "zai/z1/data/crush.db",
      "zcode/zc1/cli/db/db.sqlite",
      "grok/g1/session_search.sqlite",
      "cursor/cu1/User/globalStorage/state.vscdb",
      "grokbuild/gb1/User/globalStorage/state.vscdb",
    ];
    for (const rel of dbPaths) {
      const db = await createWalSqliteDb(join(r, rel), [{ id: 1, body: `SYNTHETIC_FIXTURE_${rel}` }]);
      db.close();
    }

    const found = new Map<string, TranscriptFile>();
    for await (const f of walkTranscripts(r)) found.set(f.relPath, f);

    for (const rel of [CLAUDE_A, CODEX_C, ...dbPaths]) {
      expect(found.has(rel)).toBe(true);
    }
    for (const rel of dbPaths) {
      expect(found.get(rel)?.format).toBe("sqlite");
    }
  });

  test("ships live WAL SQLite databases cleanly via VACUUM INTO without locking or corruption, and versions updates", async () => {
    const r = await root();
    const rel = "opencode/oc1/data/opencode/opencode.db";
    const dbPath = join(r, rel);
    // Keep the writer connection open with uncommitted WAL frames!
    const writer = await createWalSqliteDb(dbPath, [
      { id: 1, body: "SYNTHETIC_FIXTURE_wal_row_1" },
      { id: 2, body: "SYNTHETIC_FIXTURE_wal_row_2" },
    ]);

    try {
      const index = new MemoryIndex();
      const store = new MemoryStore();
      let now = Date.now() + 60_000;
      const options = {
        root: r,
        node: "node-a",
        index,
        store,
        concurrency: 2,
        flushGapMs: 30_000,
        settleMs: 300_000,
        partBytes: 5000,
        retryMs: 30_000,
        recipient: AGE.recipient,
        now: () => now,
      };
      const shipper = new TranscriptShipper(options);

      // Pass 1: initial live WAL snapshot ships cleanly in contiguous parts.
      const s1 = await shipper.scanOnce();
      expect(s1.failures).toBe(0);
      expect(s1.shippedParts).toBeGreaterThan(0);
      expect(s1.complete).toBe(true);
      expect(index.files).toHaveLength(1);
      const g0 = index.files[0]!;
      expect(g0.generation).toBe(0);

      // Reassemble and decrypt all parts, then open as a live SQLite DB and verify all WAL rows are intact!
      const g0Parts = index.parts.get(g0.id)!;
      const chunks: Uint8Array[] = [];
      let offset = 0;
      expect(g0Parts.length).toBeGreaterThan(1);
      for (const p of g0Parts) {
        expect(p.startOffset).toBe(offset);
        expect(p.endOffset - p.startOffset).toBe(p.plainBytes);
        expect(p.plainBytes).toBeLessThanOrEqual(options.partBytes);
        offset = p.endOffset;
        expect(p.objectKey).toEndWith(".sqlite.gz.age");
        chunks.push(await plainOfStored(store.objects.get(p.objectKey)!));
      }
      expect(g0Parts.at(-1)!.plainBytes).toBeLessThan(options.partBytes);
      const restoredBytes = Buffer.concat(chunks);
      const checkDb = Database.deserialize(new Uint8Array(restoredBytes));
      expect(checkDb.query("SELECT id, body FROM sessions ORDER BY id").all()).toEqual([
        { id: 1, body: "SYNTHETIC_FIXTURE_wal_row_1" },
        { id: 2, body: "SYNTHETIC_FIXTURE_wal_row_2" },
      ]);
      checkDb.close();

      // Pass 2: unchanged database ships nothing.
      const s2 = await new TranscriptShipper(options).scanOnce();
      expect(s2.shippedParts).toBe(0);
      expect(s2.complete).toBe(true);
      expect(index.files).toHaveLength(1);

      // Write a new row to the live WAL database and advance past flushGapMs.
      writer.run("INSERT INTO sessions (id, body) VALUES (?, ?)", [3, "SYNTHETIC_FIXTURE_wal_row_3"]);
      now += 60_000;

      // Pass 3: ships updated snapshot as generation 1 while keeping generation 0 intact.
      const s3 = await shipper.scanOnce();
      expect(s3.failures).toBe(0);
      expect(s3.shippedParts).toBeGreaterThan(0);
      expect(index.files).toHaveLength(2);
      const g1 = index.files[1]!;
      expect(g1.generation).toBe(1);
      expect(g0.divergedAtMs).not.toBeNull();

      const g1Chunks: Uint8Array[] = [];
      for (const p of index.parts.get(g1.id)!) {
        g1Chunks.push(await plainOfStored(store.objects.get(p.objectKey)!));
      }
      const checkDb2 = Database.deserialize(new Uint8Array(Buffer.concat(g1Chunks)));
      expect(checkDb2.query("SELECT id, body FROM sessions ORDER BY id").all()).toEqual([
        { id: 1, body: "SYNTHETIC_FIXTURE_wal_row_1" },
        { id: 2, body: "SYNTHETIC_FIXTURE_wal_row_2" },
        { id: 3, body: "SYNTHETIC_FIXTURE_wal_row_3" },
      ]);
      checkDb2.close();
    } finally {
      writer.close();
    }
  });

  test.each(["upload failure", "stop request"])("cleans up and retries a partial SQLite upload after %s", async (reason) => {
    const r = await root();
    const temp = await root();
    const dbPath = join(r, "opencode", "oc1", "opencode.db");
    const body = "x".repeat(18_000);
    const writer = await createWalSqliteDb(dbPath, [{ id: 1, body }]);
    writer.close();

    const index = new MemoryIndex();
    const store = new MemoryStore();
    const options = {
      root: r, node: "node-a", index, store, concurrency: 1, flushGapMs: 0, settleMs: 0,
      partBytes: 4096, retryMs: 1000, recipient: AGE.recipient, snapshotTempDir: temp, log: () => undefined,
    };
    const shipper = new TranscriptShipper(options);
    const put = store.put.bind(store);
    const inFlightSnapshots: string[][] = [];
    store.put = async (key, bytes) => {
      const dirs = await readdir(temp);
      inFlightSnapshots.push(dirs.length === 1 ? await readdir(join(temp, dirs[0]!)) : []);
      await put(key, bytes);
      if (reason === "stop request") shipper.requestStop();
    };
    if (reason === "upload failure") store.failPut = () => store.puts.length === 1;
    const interrupted = await shipper.scanOnce();
    expect(interrupted.complete).toBe(false);
    expect(interrupted.failures).toBe(reason === "upload failure" ? 1 : 0);
    expect(store.puts).toHaveLength(1);
    expect(inFlightSnapshots[0]).toContain("snapshot.sqlite");
    expect(await readdir(temp)).toEqual([]);

    store.put = put;
    store.failPut = undefined;
    const retried = await new TranscriptShipper(options).scanOnce();
    expect(retried.failures).toBe(0);
    expect(retried.complete).toBe(true);
    expect(await readdir(temp)).toEqual([]);
    expect(index.files).toHaveLength(2);
    expect(index.files[0]!.shippedBytes).toBe(options.partBytes);
    const finalParts = index.parts.get(index.files[1]!.id)!;
    const chunks = await Promise.all(finalParts.map((part) => plainOfStored(store.objects.get(part.objectKey)!)));
    const restored = Database.deserialize(new Uint8Array(Buffer.concat(chunks)));
    try {
      expect(restored.query("SELECT id, body FROM sessions").all()).toEqual([{ id: 1, body }]);
    } finally {
      restored.close();
    }
  });

  test("snapshots a WAL SQLite database from a read-only directory without modifying the source", async () => {
    const r = await root();
    const dbDir = join(r, "zcode", "zc1", "cli", "db");
    const dbPath = join(dbDir, "db.sqlite");
    const writer = await createWalSqliteDb(dbPath, [{ id: 42, body: "SYNTHETIC_FIXTURE_ro_mount" }]);
    try {
      await chmod(dbDir, 0o555);
      roDirs.push(dbDir);
      const temp = await root();
      await withSqliteSnapshot(dbPath, temp, async (snapshotPath) => {
        const checkDb = new Database(snapshotPath, { readonly: true });
        try {
          expect(checkDb.query("SELECT id, body FROM sessions").all()).toEqual([
            { id: 42, body: "SYNTHETIC_FIXTURE_ro_mount" },
          ]);
        } finally {
          checkDb.close();
        }
      });
      expect(await readdir(temp)).toEqual([]);
    } finally {
      await chmod(dbDir, 0o755);
      writer.close();
    }
  });
});

describe("unified cross-node session restore fallback across providers", () => {
  const ADMIN = "adm-test-value-0001-0123456789abcdef";
  const RESTORE = "rst-test-value-0003-0123456789abcdef";
  let sessionKeys: Keys;
  let transcriptKeys: Keys;

  beforeAll(async () => {
    sessionKeys = await makeKeys();
    transcriptKeys = await makeKeys();
  });

  test("SessionStore.restoreFile and restorePart fall back to ais_transcript_* when absent from ais_session_*", async () => {
    const plain = new TextEncoder().encode('{"type":"user","text":"hello from gemini"}\n');
    const plainSha = sha256Hex(plain);
    const sealed = await sealPart(plain, transcriptKeys.recipient);

    // Fake SQL driver that simulates empty ais_session_* and populated ais_transcript_* for a Gemini session.
    const fakeSql = {
      unsafe: async (query: string, params: unknown[] = []) => {
        if (query.includes("FROM ais_session_file") || query.includes("FROM ais_session_part")) return [];
        if (query.includes("SELECT id, node, rel_path, generation, shipped_bytes")) {
          if (params[0] === "gemini" && params[1] === UUID_A) {
            return [
              {
                id: 77,
                node: "node-b",
                rel_path: `gemini/g1/agy-state/brain/${UUID_A}/.system_generated/logs/transcript.jsonl`,
                generation: 0,
                shipped_bytes: plain.byteLength,
                head_sha256: plainSha,
                last_event_at: new Date("2026-12-15T05:00:00Z"),
                last_shipped_at: new Date("2026-12-15T05:01:00Z"),
              },
            ];
          }
          return [];
        }
        if (query.includes("FROM ais_transcript_part") && query.includes("WHERE file_id = $1")) {
          return [
            {
              start_offset: 0,
              end_offset: plain.byteLength,
              lines: 1,
              plain_bytes: plain.byteLength,
              object_bytes: sealed.stored.byteLength,
              sha256: plainSha,
              stored_sha256: sealed.storedSha256,
              encrypted: true,
              object_key: `gemini/g1/_/${UUID_A}/0-${plain.byteLength}.0123456789abcdef01234567.jsonl.gz.age`,
            },
          ];
        }
        if (query.includes("SELECT DISTINCT node, rel_path")) {
          return [{ node: "node-b", rel_path: `gemini/g1/agy-state/brain/${UUID_A}/.system_generated/logs/transcript.jsonl` }];
        }
        if (query.includes("FROM ais_transcript_part p") && query.includes("JOIN ais_transcript_file f")) {
          if (params[0] === "gemini" && params[1] === UUID_A && params[2] === 0 && params[3] === 0) {
            return [
              {
                start_offset: 0,
                end_offset: plain.byteLength,
                lines: 1,
                plain_bytes: plain.byteLength,
                object_bytes: sealed.stored.byteLength,
                sha256: plainSha,
                stored_sha256: sealed.storedSha256,
                encrypted: true,
                object_key: `gemini/g1/_/${UUID_A}/0-${plain.byteLength}.0123456789abcdef01234567.jsonl.gz.age`,
              },
            ];
          }
          return [];
        }
        return [];
      },
    };

    const store = new SessionStore("postgres://unused", { sql: fakeSql as never });
    const file = await store.restoreFile("gemini", UUID_A);
    expect(file).not.toBeNull();
    expect(file!.committedBytes).toBe(plain.byteLength);
    expect(file!.parts).toHaveLength(1);
    expect(file!.parts[0]!.storage).toBe("transcript");
    expect(file!.parts[0]!.encrypted).toBe(true);
    expect(file!.paths).toEqual([
      { node: "node-b", root: "", relPath: `gemini/g1/agy-state/brain/${UUID_A}/.system_generated/logs/transcript.jsonl` },
    ]);

    const part = await store.restorePart("gemini", UUID_A, 0, 0);
    expect(part).not.toBeNull();
    expect(part!.storage).toBe("transcript");
    expect(part!.storedSha256).toBe(sealed.storedSha256);

    // Wire into the admin restore route with separate session and transcript buckets and keys!
    const sessionObjects = new FakeObjects();
    const transcriptObjects = new FakeObjects();
    transcriptObjects.objects.set(part!.objectKey, sealed.stored);

    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const app = createAdminApp({
      store: new MemoryGatewayStore(),
      adminToken: ADMIN,
      now: () => new Date(),
      metrics,
      sessionsRestore: {
        token: RESTORE,
        store,
        source: sessionObjects,
        identity: sessionKeys.identity,
        transcriptSource: transcriptObjects,
        transcriptIdentity: transcriptKeys.identity,
        metrics,
      },
    });

    const manifestRes = await app.request(`http://admin.test/sessions/v1/restore?kind=gemini&ref=${UUID_A}`, {
      headers: { authorization: `Bearer ${RESTORE}` },
    });
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as { kind: string; totalBytes: number };
    expect(manifest.kind).toBe("gemini");
    expect(manifest.totalBytes).toBe(plain.byteLength);

    const partRes = await app.request(`http://admin.test/sessions/v1/restore/part?kind=gemini&ref=${UUID_A}&generation=0&start=0`, {
      headers: { authorization: `Bearer ${RESTORE}` },
    });
    expect(partRes.status).toBe(200);
    expect(await partRes.text()).toBe('{"type":"user","text":"hello from gemini"}\n');
  });

  test("restore routes accept every unified provider kind", async () => {
    const transcriptObjects = new FakeObjects();
    const sessions = new Map<string, { file: SessionRestoreFile; part: SessionPartRow }>();

    for (const kind of RESTORE_KINDS) {
      const plain = new TextEncoder().encode(`payload-for-${kind}\n`);
      const sealed = await sealPart(plain, transcriptKeys.recipient);
      const objectKey = `${kind}/acct/_/sess-${kind}/0-${plain.byteLength}.0123456789abcdef01234567.jsonl.gz.age`;
      transcriptObjects.objects.set(objectKey, sealed.stored);
      const part: SessionPartRow = {
        startOffset: 0,
        endOffset: plain.byteLength,
        lines: 1,
        plainBytes: plain.byteLength,
        objectBytes: sealed.stored.byteLength,
        plainSha256: sha256Hex(plain),
        objectKey,
        storage: "transcript",
        encrypted: true,
        storedSha256: sealed.storedSha256,
      };
      sessions.set(`${kind}/sess-${kind}`, {
        file: {
          generation: 0,
          committedBytes: plain.byteLength,
          committedLines: 1,
          headSha256: part.plainSha256,
          updatedAt: Date.now(),
          parts: [part],
          paths: [{ node: "node-a", root: "", relPath: `${kind}/acct/sess-${kind}` }],
        },
        part,
      });
    }

    const fakeStore: SessionsRestoreStore = {
      restoreFile: async (kind, ref) => sessions.get(`${kind}/${ref}`)?.file ?? null,
      restorePart: async (kind, ref, gen, start) => (gen === 0 && start === 0 ? sessions.get(`${kind}/${ref}`)?.part ?? null : null),
    };

    const app = createAdminApp({
      store: new MemoryGatewayStore(),
      adminToken: ADMIN,
      now: () => new Date(),
      sessionsRestore: {
        token: RESTORE,
        store: fakeStore,
        transcriptSource: transcriptObjects,
        transcriptIdentity: transcriptKeys.identity,
      },
    });

    for (const kind of RESTORE_KINDS) {
      const mRes = await app.request(`http://admin.test/sessions/v1/restore?kind=${kind}&ref=sess-${kind}`, {
        headers: { authorization: `Bearer ${RESTORE}` },
      });
      expect(mRes.status).toBe(200);
      const pRes = await app.request(`http://admin.test/sessions/v1/restore/part?kind=${kind}&ref=sess-${kind}&generation=0&start=0`, {
        headers: { authorization: `Bearer ${RESTORE}` },
      });
      expect(pRes.status).toBe(200);
      expect(await pRes.text()).toBe(`payload-for-${kind}\n`);
    }
  });
});

describe("idempotent backup-client -> ais_transcript_* deduplicated importer", () => {
  let sessionKeys: Keys;

  beforeAll(async () => {
    sessionKeys = await makeKeys();
  });

  async function encryptSessionPart(plainText: string, key: string, objects: FakeObjects): Promise<{ plain: Uint8Array; stored: Uint8Array; sha256: string }> {
    const plain = new TextEncoder().encode(plainText);
    const e = new Encrypter();
    e.addRecipient(sessionKeys.recipient);
    const stored = await e.encrypt(Bun.gzipSync(plain));
    objects.objects.set(key, stored);
    return { plain, stored, sha256: sha(plain) };
  }

  function memorySource(sessionFiles: BackupSessionFile[], transcriptIndex: MemoryIndex): SessionImportSource {
    return {
      listSessionFiles: async () => sessionFiles,
      findExistingTranscriptFiles: async (tool, sessionId): Promise<ExistingTranscriptFile[]> =>
        transcriptIndex.files
          .filter((f) => f.tool === tool && f.sessionId === sessionId)
          .map((f) => ({
            id: f.id,
            node: f.node,
            tool: f.tool,
            identity: f.identity,
            projectKey: f.projectKey,
            sessionId: f.sessionId,
            generation: f.generation,
            shippedBytes: f.shippedBytes,
            headSha256: f.headSha256,
            parts: (transcriptIndex.parts.get(f.id) ?? []).map((p) => ({
              startOffset: p.startOffset,
              endOffset: p.endOffset,
              plainBytes: p.plainBytes,
              sha256: p.sha256,
            })),
          })),
    };
  }

  test("imports missing sessions, appends newer parts, dedupes exact matches, supports dry-run, and never deletes source data", async () => {
    const sessionObjects = new FakeObjects();
    const transcriptStore = new MemoryStore();
    const transcriptIndex = new MemoryIndex();

    // Session 1: Missing from ais_transcript_* -> must be imported in full.
    const s1p0 = await encryptSessionPart('{"type":"user","text":"missing-1"}\n', "objects/v1/claude/s1/g0/0.gz.age", sessionObjects);
    const s1p1 = await encryptSessionPart('{"type":"assistant","text":"missing-2"}\n', "objects/v1/claude/s1/g0/1.gz.age", sessionObjects);

    // Session 2: Already present identically in ais_transcript_* -> must be deduped.
    const s2p0 = await encryptSessionPart('{"type":"user","text":"already-there"}\n', "objects/v1/codex/s2/g0/0.gz.age", sessionObjects);
    const existingS2 = await transcriptIndex.openFile(
      "node-a",
      { tool: "codex", identity: "beta", projectKey: "_", sessionId: "sess-2" },
      0,
      "codex/beta/sessions/rollout-sess-2.jsonl",
    );
    const s2Sealed = await sealPart(s2p0.plain, AGE.recipient);
    await transcriptIndex.commitPart(
      existingS2.id,
      {
        startOffset: 0,
        endOffset: s2p0.plain.byteLength,
        plainBytes: s2p0.plain.byteLength,
        objectBytes: s2Sealed.stored.byteLength,
        lines: 1,
        sha256: s2p0.sha256,
        storedSha256: s2Sealed.storedSha256,
        encrypted: true,
        tailSha256: s2p0.sha256,
        tailLen: s2p0.plain.byteLength,
        objectKey: "codex/beta/_/sess-2/0-end.existing.jsonl.gz.age",
        firstEventAtMs: null,
        lastEventAtMs: null,
      },
      { sha256: s2p0.sha256, len: s2p0.plain.byteLength },
    );

    // Session 3: Part 0 already in ais_transcript_*, Part 1 is newer in backup-client -> only Part 1 imported!
    const s3p0 = await encryptSessionPart('{"type":"user","text":"part-0"}\n', "objects/v1/claude/s3/g0/0.gz.age", sessionObjects);
    const s3p1 = await encryptSessionPart('{"type":"assistant","text":"part-1-newer"}\n', "objects/v1/claude/s3/g0/1.gz.age", sessionObjects);
    const existingS3 = await transcriptIndex.openFile(
      "node-a",
      { tool: "claude", identity: "alpha", projectKey: "-srv-repo", sessionId: "sess-3" },
      0,
      "projects/-srv-repo/sess-3.jsonl",
    );
    const s3Sealed0 = await sealPart(s3p0.plain, AGE.recipient);
    await transcriptIndex.commitPart(
      existingS3.id,
      {
        startOffset: 0,
        endOffset: s3p0.plain.byteLength,
        plainBytes: s3p0.plain.byteLength,
        objectBytes: s3Sealed0.stored.byteLength,
        lines: 1,
        sha256: s3p0.sha256,
        storedSha256: s3Sealed0.storedSha256,
        encrypted: true,
        tailSha256: s3p0.sha256,
        tailLen: s3p0.plain.byteLength,
        objectKey: "claude/alpha/-srv-repo/sess-3/0-end.existing.jsonl.gz.age",
        firstEventAtMs: null,
        lastEventAtMs: null,
      },
      { sha256: s3p0.sha256, len: s3p0.plain.byteLength },
    );

    const backupFiles: BackupSessionFile[] = [
      {
        id: 1,
        node: "node-a",
        root: "/data",
        relPath: "projects/-srv-repo/sess-1.jsonl",
        generation: 0,
        kind: "claude",
        identity: "alpha",
        project: "org/repo",
        sessionRef: "sess-1",
        committedBytes: s1p0.plain.byteLength + s1p1.plain.byteLength,
        headSha256: s1p0.sha256,
        startedAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_010_000,
        parts: [
          {
            startOffset: 0,
            endOffset: s1p0.plain.byteLength,
            lines: 1,
            plainBytes: s1p0.plain.byteLength,
            objectBytes: s1p0.stored.byteLength,
            plainSha256: s1p0.sha256,
            objectKey: "objects/v1/claude/s1/g0/0.gz.age",
          },
          {
            startOffset: s1p0.plain.byteLength,
            endOffset: s1p0.plain.byteLength + s1p1.plain.byteLength,
            lines: 1,
            plainBytes: s1p1.plain.byteLength,
            objectBytes: s1p1.stored.byteLength,
            plainSha256: s1p1.sha256,
            objectKey: "objects/v1/claude/s1/g0/1.gz.age",
          },
        ],
      },
      {
        id: 2,
        node: "node-a",
        root: "/data",
        relPath: "sessions/rollout-sess-2.jsonl",
        generation: 0,
        kind: "codex",
        identity: "beta",
        project: null,
        sessionRef: "sess-2",
        committedBytes: s2p0.plain.byteLength,
        headSha256: s2p0.sha256,
        startedAtMs: null,
        updatedAtMs: null,
        parts: [
          {
            startOffset: 0,
            endOffset: s2p0.plain.byteLength,
            lines: 1,
            plainBytes: s2p0.plain.byteLength,
            objectBytes: s2p0.stored.byteLength,
            plainSha256: s2p0.sha256,
            objectKey: "objects/v1/codex/s2/g0/0.gz.age",
          },
        ],
      },
      {
        id: 3,
        node: "node-a",
        root: "/data",
        relPath: "projects/-srv-repo/sess-3.jsonl",
        generation: 0,
        kind: "claude",
        identity: "alpha",
        project: null,
        sessionRef: "sess-3",
        committedBytes: s3p0.plain.byteLength + s3p1.plain.byteLength,
        headSha256: s3p0.sha256,
        startedAtMs: null,
        updatedAtMs: null,
        parts: [
          {
            startOffset: 0,
            endOffset: s3p0.plain.byteLength,
            lines: 1,
            plainBytes: s3p0.plain.byteLength,
            objectBytes: s3p0.stored.byteLength,
            plainSha256: s3p0.sha256,
            objectKey: "objects/v1/claude/s3/g0/0.gz.age",
          },
          {
            startOffset: s3p0.plain.byteLength,
            endOffset: s3p0.plain.byteLength + s3p1.plain.byteLength,
            lines: 1,
            plainBytes: s3p1.plain.byteLength,
            objectBytes: s3p1.stored.byteLength,
            plainSha256: s3p1.sha256,
            objectKey: "objects/v1/claude/s3/g0/1.gz.age",
          },
        ],
      },
      // Session 4: Empty/0-byte session -> skipped.
      {
        id: 4,
        node: "node-a",
        root: "/data",
        relPath: "projects/-srv-repo/empty.jsonl",
        generation: 0,
        kind: "claude",
        identity: "alpha",
        project: null,
        sessionRef: "sess-empty",
        committedBytes: 0,
        headSha256: "",
        startedAtMs: null,
        updatedAtMs: null,
        parts: [],
      },
    ];

    const source = memorySource(backupFiles, transcriptIndex);
    const baseOpts = {
      source,
      sessionObjects,
      sessionAgeIdentity: sessionKeys.identity,
      transcriptIndex,
      transcriptStore,
      transcriptRecipient: AGE.recipient,
    };

    // 1. Dry run reports exact counts without writing a single object or index row.
    const dry = await importBackupSessions({ ...baseOpts, dryRun: true });
    expect(dry).toEqual({
      dryRun: true,
      scanned: 4,
      imported: 2,
      deduped: 1,
      skipped: 1,
      partsScanned: 5,
      partsImported: 3,
      partsDeduped: 2,
      bytesImported: s1p0.plain.byteLength + s1p1.plain.byteLength + s3p1.plain.byteLength,
      errors: 0,
    });
    expect(transcriptStore.puts).toHaveLength(0);
    expect(transcriptIndex.files).toHaveLength(2);

    // 2. Real import copies the 3 missing parts and leaves source objects untouched.
    const sourceObjectCountBefore = sessionObjects.objects.size;
    const run1 = await importBackupSessions({ ...baseOpts, dryRun: false });
    expect(run1).toEqual({
      dryRun: false,
      scanned: 4,
      imported: 2,
      deduped: 1,
      skipped: 1,
      partsScanned: 5,
      partsImported: 3,
      partsDeduped: 2,
      bytesImported: s1p0.plain.byteLength + s1p1.plain.byteLength + s3p1.plain.byteLength,
      errors: 0,
    });
    expect(transcriptStore.puts).toHaveLength(3);
    // Zero deletion on source bucket or source list.
    expect(sessionObjects.objects.size).toBe(sourceObjectCountBefore);
    expect(backupFiles).toHaveLength(4);

    // Verify imported bytes decrypt cleanly with the transcript age identity and match original content.
    const importedS1 = transcriptIndex.files.find((f) => f.sessionId === "sess-1")!;
    expect(importedS1.shippedBytes).toBe(s1p0.plain.byteLength + s1p1.plain.byteLength);
    const s1Parts = transcriptIndex.parts.get(importedS1.id)!;
    expect(s1Parts).toHaveLength(2);
    const decoded0 = await openPart(transcriptStore.objects.get(s1Parts[0]!.objectKey)!, s1Parts[0]!, AGE.identity);
    const decoded1 = await openPart(transcriptStore.objects.get(s1Parts[1]!.objectKey)!, s1Parts[1]!, AGE.identity);
    expect(new TextDecoder().decode(decoded0)).toBe('{"type":"user","text":"missing-1"}\n');
    expect(new TextDecoder().decode(decoded1)).toBe('{"type":"assistant","text":"missing-2"}\n');

    // Verify Session 3 appended part 1 onto its existing generation 0 without creating a duplicate generation.
    const s3Parts = transcriptIndex.parts.get(existingS3.id)!;
    expect(s3Parts).toHaveLength(2);
    const decodedS3P1 = await openPart(transcriptStore.objects.get(s3Parts[1]!.objectKey)!, s3Parts[1]!, AGE.identity);
    expect(new TextDecoder().decode(decodedS3P1)).toBe('{"type":"assistant","text":"part-1-newer"}\n');

    // 3. Second run is strictly idempotent: 0 imported, 3 deduped, 0 new objects written.
    const run2 = await importBackupSessions({ ...baseOpts, dryRun: false });
    expect(run2).toEqual({
      dryRun: false,
      scanned: 4,
      imported: 0,
      deduped: 3,
      skipped: 1,
      partsScanned: 5,
      partsImported: 0,
      partsDeduped: 5,
      bytesImported: 0,
      errors: 0,
    });
    expect(transcriptStore.puts).toHaveLength(3);
  });
});
