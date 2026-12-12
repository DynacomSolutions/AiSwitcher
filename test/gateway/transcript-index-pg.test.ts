import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { SQL } from "bun";
import { migrate } from "../../src/gateway/pg-store.ts";
import { PgTranscriptIndex, readNodeStates, type PartRecord } from "../../src/gateway/transcripts/index-store.ts";
import { TranscriptShipper } from "../../src/gateway/transcripts/shipper.ts";
import { PgArchiveReadStore, TranscriptArchive } from "../../src/server/transcripts/archive.ts";
import { AGE, CLAUDE_A, MemoryStore, UUID_A, claudeLines, makeRoot, writeRel } from "./transcript-kit.ts";

const url = process.env.AIS_GATEWAY_TEST_DATABASE_URL;
const optOut = process.env.AIS_GATEWAY_TEST_NO_DATABASE === "1";

if (!url && process.env.CI && !optOut) {
  test("transcript index tests need AIS_GATEWAY_TEST_DATABASE_URL in CI", () => {
    throw new Error("AIS_GATEWAY_TEST_DATABASE_URL is unset in CI; provide a Postgres service or set AIS_GATEWAY_TEST_NO_DATABASE=1");
  });
} else if (!url) {
  console.warn("SKIP transcript index tests: AIS_GATEWAY_TEST_DATABASE_URL is not set");
  test.skip("transcript index tests need AIS_GATEWAY_TEST_DATABASE_URL", () => {});
} else {
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!dbName.includes("test")) throw new Error(`refusing to use database "${dbName}": its name must contain "test"`);

  const admin = new SQL(url);
  const sql = new SQL(url, { max: 3 });
  const roots: string[] = [];
  const ref = { tool: "claude", identity: "alpha", projectKey: "-srv-example-repo", sessionId: UUID_A };
  const sha = (c: string): string => c.repeat(64).slice(0, 64);

  const part = (start: number, end: number, over: Partial<PartRecord> = {}): PartRecord => ({
    startOffset: start,
    endOffset: end,
    plainBytes: end - start,
    objectBytes: 10,
    lines: 2,
    sha256: sha("a"),
    storedSha256: sha("d"),
    encrypted: true,
    tailSha256: sha("b"),
    tailLen: Math.min(4096, end - start),
    objectKey: `claude/alpha/-srv-example-repo/${UUID_A}/${start}-${end}.jsonl.gz`,
    firstEventAtMs: Date.UTC(2026, 2, 1, 9, 0, 0),
    lastEventAtMs: Date.UTC(2026, 2, 1, 9, 5, 0),
    ...over,
  });

  beforeEach(async () => {
    await migrate(url);
    await admin`TRUNCATE ais_transcript_file, ais_transcript_node RESTART IDENTITY CASCADE`;
  });
  afterEach(async () => {
    for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
  });
  afterAll(async () => {
    await sql.close();
    await admin.close();
  });

  describe("migration 0025", () => {
    test("creates the tables and runs twice without error", async () => {
      await migrate(url);
      await migrate(url);
      const t = await admin`SELECT to_regclass('ais_transcript_file') AS f, to_regclass('ais_transcript_part') AS p, to_regclass('ais_transcript_node') AS n`;
      expect(t[0]).toMatchObject({ f: "ais_transcript_file", p: "ais_transcript_part", n: "ais_transcript_node" });
      expect((await admin`SELECT version FROM schema_migrations WHERE version = '0025_transcripts'`).length).toBe(1);
    });
  });

  describe("PgArchiveReadStore (console reads)", () => {
    const insert = (node: string, generation: number, lastEvent: string, id = UUID_A) =>
      admin`INSERT INTO ais_transcript_file (node, tool, identity, project_key, session_id, generation, rel_path, shipped_bytes, last_event_at)
            VALUES (${node}, 'claude', 'alpha', '-srv-example-repo', ${id}, ${generation}, 'x.jsonl', 10, ${lastEvent}::timestamptz)`;

    test("find picks the newest copy by event time, not the highest generation of an old copy", async () => {
      await insert("node-a", 1, "2026-03-01T09:00:00Z");
      await insert("node-b", 0, "2026-03-02T09:00:00Z");
      const store = new PgArchiveReadStore(sql);
      expect((await store.find({ tool: "claude", identity: "alpha", sessionId: UUID_A }))?.node).toBe("node-b");
      // Equal times: the higher generation wins.
      await admin`UPDATE ais_transcript_file SET last_event_at = '2026-03-02T09:00:00Z'`;
      expect((await store.find({ tool: "claude", identity: "alpha", sessionId: UUID_A }))?.node).toBe("node-a");
      expect(await store.find({ tool: "claude", identity: "other", sessionId: UUID_A })).toBeUndefined();
    });

    test("find is served by the session id index", async () => {
      const plan = await admin.unsafe(`EXPLAIN SELECT id FROM ais_transcript_file f WHERE f.tool = 'claude' AND f.identity = 'alpha' AND f.session_id = 'x' AND f.shipped_bytes > 0 ORDER BY COALESCE(f.last_event_at, f.last_shipped_at) DESC NULLS LAST, f.generation DESC, f.id DESC LIMIT 1`);
      // A tiny table may still plan a scan, so the index is only forced for this check.
      await admin.unsafe("SET enable_seqscan = off");
      const forced = await admin.unsafe(`EXPLAIN SELECT id FROM ais_transcript_file f WHERE f.tool = 'claude' AND f.identity = 'alpha' AND f.session_id = 'x' AND f.shipped_bytes > 0 ORDER BY COALESCE(f.last_event_at, f.last_shipped_at) DESC NULLS LAST, f.generation DESC, f.id DESC LIMIT 1`);
      await admin.unsafe("RESET enable_seqscan");
      expect(plan.length).toBeGreaterThan(0);
      expect(JSON.stringify(forced)).toMatch(/ais_transcript_file_(session|tool_identity)/);
    });

    test("a read that outruns the statement timeout is cancelled by Postgres", async () => {
      class Probe extends PgArchiveReadStore {
        slow() {
          return this.bounded((tx) => tx.unsafe("SELECT pg_sleep(5)"));
        }
      }
      const started = Date.now();
      await expect(new Probe(sql, 200).slow()).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(3000);
    });
  });

  describe("PgTranscriptIndex", () => {
    test("opens a file once, moves the cursor by compare and set, and refuses a repeat", async () => {
      const index = new PgTranscriptIndex(sql);
      const a = await index.openFile("node-a", ref, 0, "claude/alpha.projects/x.jsonl");
      const again = await index.openFile("node-a", ref, 0, "claude/alpha.projects/x.jsonl");
      expect(again.id).toBe(a.id);
      expect(a.shippedBytes).toBe(0);
      expect(await index.commitPart(a.id, part(0, 100), { sha256: sha("c"), len: 100 })).toBe(true);
      // The same range again, and a range that skips ahead, are both refused and change nothing.
      expect(await index.commitPart(a.id, part(0, 100), null)).toBe(false);
      expect(await index.commitPart(a.id, part(150, 200), null)).toBe(false);
      expect(await index.commitPart(a.id, part(100, 250), null)).toBe(true);
      const [row] = await index.loadNode("node-a");
      expect(row).toMatchObject({ id: a.id, shippedBytes: 250, headSha256: sha("c"), headLen: 100, tailSha256: sha("b"), tailLen: 150, generation: 0 });
      expect(row!.firstEventAtMs).toBe(Date.UTC(2026, 2, 1, 9, 0, 0));
      expect(row!.lastEventAtMs).toBe(Date.UTC(2026, 2, 1, 9, 5, 0));
      const parts = await admin`SELECT start_offset, end_offset FROM ais_transcript_part WHERE file_id = ${a.id} ORDER BY start_offset`;
      expect(parts.map((p: { start_offset: unknown; end_offset: unknown }) => [Number(p.start_offset), Number(p.end_offset)])).toEqual([[0, 100], [100, 250]]);
    });

    test("loadNode gives the newest generation of each session, and the mark of a replaced one", async () => {
      const index = new PgTranscriptIndex(sql);
      const g0 = await index.openFile("node-a", ref, 0, "p");
      await index.commitPart(g0.id, part(0, 100), { sha256: sha("c"), len: 100 });
      await index.markDiverged(g0.id, "shrank from 100 to 10 bytes");
      const g1 = await index.openFile("node-a", ref, 1, "p");
      expect((await index.loadNode("node-a")).map((r) => [r.id, r.generation])).toEqual([[g1.id, 1]]);
      expect((await index.loadNode("node-b")).length).toBe(0);
      const old = await admin`SELECT diverged_at, divergence FROM ais_transcript_file WHERE id = ${g0.id}`;
      expect(old[0]!.diverged_at).not.toBeNull();
      expect(old[0]!.divergence).toContain("shrank");
    });

    test("saveNode keeps counts, adds failures and sets the import complete time once", async () => {
      const index = new PgTranscriptIndex(sql);
      const p = { filesTotal: 10, filesShipped: 4, bytesTotal: 1000, bytesShipped: 300, filesDiverged: 0, lastScanAtMs: Date.now(), complete: false };
      await index.saveNode("node-a", p, { failuresDelta: 2, lastError: "object store put failed (EIO)", shippedNow: true });
      let [n] = await readNodeStates(sql);
      expect(n).toMatchObject({ node: "node-a", filesTotal: 10, filesShipped: 4, failures: 2, importCompleteAtMs: null, lastError: "object store put failed (EIO)" });
      expect(n!.lastShipAtMs).not.toBeNull();
      await index.saveNode("node-a", { ...p, filesShipped: 10, bytesShipped: 1000, complete: true }, { failuresDelta: 1, shippedNow: false });
      [n] = await readNodeStates(sql);
      expect(n).toMatchObject({ filesShipped: 10, failures: 3, lastError: "object store put failed (EIO)" });
      const done = n!.importCompleteAtMs;
      expect(done).not.toBeNull();
      await index.saveNode("node-a", { ...p, filesShipped: 9, complete: false }, { failuresDelta: 0, shippedNow: false });
      expect((await readNodeStates(sql))[0]!.importCompleteAtMs).toBe(done);
      const firstCompleteAt = new Date("2026-03-01T09:00:00Z");
      await admin`UPDATE ais_transcript_node SET import_complete_at = ${firstCompleteAt} WHERE node = 'node-a'`;
      await index.saveNode("node-a", { ...p, filesShipped: 10, bytesShipped: 1000, complete: true }, { failuresDelta: 0, shippedNow: false });
      expect((await readNodeStates(sql))[0]!.importCompleteAtMs).toBe(firstCompleteAt.getTime());
    });
  });

  describe("shipper and console reader on Postgres", () => {
    test("ships a synthetic folder, resumes, and the archive reads it back with the ledger joined", async () => {
      const dir = await makeRoot();
      roots.push(dir);
      const first = claudeLines("a", 0, 6).join("\n") + "\n";
      await writeRel(dir, CLAUDE_A, first);
      const store = new MemoryStore();
      const make = () => new TranscriptShipper({ root: dir, node: "node-a", index: new PgTranscriptIndex(sql), store, concurrency: 2, flushGapMs: 0, settleMs: 60_000, partBytes: 2048, retryMs: 1000, recipient: AGE.recipient, log: () => undefined });
      const res = await make().scanOnce();
      expect(res).toMatchObject({ shippedParts: 1, filesTotal: 1, filesShipped: 1, complete: true });
      // A new shipper process: loads the cursor from Postgres and ships nothing again.
      expect((await make().scanOnce()).shippedParts).toBe(0);
      expect(store.puts).toHaveLength(1);

      await admin`INSERT INTO gateway_usage (ts, app, provider, identity, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd, status, http_status, latency_ms, streamed, session_key)
                  VALUES (now(), 'pool-a', 'claude', 'alpha', 'model-a-1', 10, 20, 0, 0, 0.5, 'ok', 200, 100, true, ${UUID_A})`;
      const archive = new TranscriptArchive(new PgArchiveReadStore(sql), store, { windowBytes: 4 * 1024 * 1024, ageIdentity: AGE.identity });
      const out = await archive.sessions({ limit: 10, sinceMs: Date.now() - 86_400_000 * 3650 });
      expect(out.sessions).toHaveLength(1);
      expect(out.sessions[0]).toMatchObject({ node: "node-a", tool: "claude", sessionId: UUID_A, generation: 0, parts: 1, divergedGenerations: 0 });
      expect(out.sessions[0]!.ledger).toMatchObject({ provider: "claude", app: "pool-a", turns: 1, tokens: 30, estimate: true });
      expect(out.nodes[0]).toMatchObject({ node: "node-a", importComplete: true });
      const t = await archive.transcript({ node: "node-a", tool: "claude", identity: "alpha", projectKey: "-srv-example-repo", sessionId: UUID_A });
      expect((t!.transcript as { totalTurns: number }).totalTurns).toBe(6);
      // The Sessions deep link names no node: found by tool, identity and session id.
      const byRef = await archive.transcriptByRef({ tool: "claude", identity: "alpha", sessionId: UUID_A });
      expect((byRef!.transcript as { totalTurns: number }).totalTurns).toBe(6);
      expect(await archive.transcriptByRef({ tool: "claude", identity: "alpha", sessionId: "nope" })).toBeUndefined();
      expect(await archive.transcriptByRef({ tool: "claude", identity: "other", sessionId: UUID_A })).toBeUndefined();
    });
  });
}
