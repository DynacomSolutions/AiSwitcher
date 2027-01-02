import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SEGMENT_MAX_ROWS, LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import type { UsageRow } from "../../src/gateway/types.ts";

function row(i: number): UsageRow {
  return {
    ts: "2026-11-02T01:00:00.000Z",
    app: "a",
    provider: "codex",
    identity: "id1",
    inputTokens: i,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    status: "ok",
    httpStatus: 200,
    latencyMs: 1,
    streamed: false,
  };
}

class FailingStore extends MemoryGatewayStore {
  override async appendUsage(): Promise<void> {
    throw new Error("db down");
  }
}

class CountingStore extends MemoryGatewayStore {
  batches: number[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.batches.push(rows.length);
    await super.appendUsage(rows);
  }
}

describe("LedgerBuffer", () => {
  test("buffer flushes in batches", async () => {
    const store = new CountingStore();
    const b = new LedgerBuffer(store, { max: 100, flushMs: 60_000 });
    for (let i = 1; i <= 5; i++) b.push(row(i));
    expect(b.depth).toBe(5);
    await b.flush();
    expect(b.depth).toBe(0);
    expect(store.batches).toEqual([5]);
    expect(await store.usageSince("a", new Date(0))).toBe(15);
    await b.close();
  });

  test("timer flushes without an explicit call", async () => {
    const store = new CountingStore();
    const b = new LedgerBuffer(store, { max: 100, flushMs: 10 });
    b.push(row(1));
    await Bun.sleep(80);
    expect(b.depth).toBe(0);
    await b.close();
  });

  test("buffer overflow counts drops", async () => {
    const b = new LedgerBuffer(new FailingStore(), { max: 3, flushMs: 60_000 });
    for (let i = 1; i <= 5; i++) b.push(row(i));
    expect(b.depth).toBe(3);
    expect(b.dropped).toBe(2);
    await b.close();
  });

  test("failed flush keeps rows for retry", async () => {
    const b = new LedgerBuffer(new FailingStore(), { max: 10, flushMs: 60_000 });
    b.push(row(1));
    await b.flush();
    expect(b.depth).toBe(1);
    await b.close();
  });

  test("close flushes remaining rows", async () => {
    const store = new MemoryGatewayStore();
    const b = new LedgerBuffer(store, { max: 100, flushMs: 60_000 });
    b.push(row(7));
    await b.close();
    expect(await store.usageSince("a", new Date(0))).toBe(7);
  });

  test("a poison row is discarded and good rows behind it still land", async () => {
    class PoisonStore extends MemoryGatewayStore {
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        if (rows.some((r) => r.inputTokens === 1.5)) throw Object.assign(new Error("bad row"), { code: "22003" });
        await super.appendUsage(rows);
      }
    }
    const store = new PoisonStore();
    const b = new LedgerBuffer(store, { max: 100, flushMs: 60_000 });
    b.push(row(1.5));
    b.push(row(10));
    b.push(row(20));
    b.push(row(30));
    await b.flush();
    expect(b.depth).toBe(0);
    expect(b.dropped).toBe(1);
    expect(await store.usageSince("a", new Date(0))).toBe(60);
    await b.close();
  });

  test("close counts unwritten rows as dropped and push after close drops", async () => {
    const b = new LedgerBuffer(new FailingStore(), { max: 10, flushMs: 60_000 });
    b.push(row(1));
    b.push(row(2));
    await b.close();
    expect(b.dropped).toBe(2);
    expect(b.depth).toBe(0);
    b.push(row(3));
    expect(b.dropped).toBe(3);
    expect(b.depth).toBe(0);
  });

  test("a flap on one row requeues it and the untried rows instead of dropping", async () => {
    class FlapStore extends MemoryGatewayStore {
      calls = 0;
      failSingleCall = 0;
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        this.calls++;
        if (this.calls === 1) throw Object.assign(new Error("bad row"), { code: "22003" });
        if (this.calls === this.failSingleCall) throw new Error("connection reset");
        await super.appendUsage(rows);
      }
    }
    const store = new FlapStore();
    store.failSingleCall = 3; // call 1 = batch, call 2 = first single row, call 3 = second single row
    const b = new LedgerBuffer(store, { max: 100, flushMs: 60_000 });
    for (const n of [1, 2, 3, 4]) b.push(row(n));
    await b.flush();
    expect(b.dropped).toBe(0);
    expect(b.depth).toBe(3);
    await b.flush();
    expect(b.depth).toBe(0);
    expect(b.dropped).toBe(0);
    expect(await store.usageSince("a", new Date(0))).toBe(10);
    await b.close();
  });
});

describe("ledger logging", () => {
  test("a flush failure logs a class or code, never the error message", async () => {
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => void warns.push(a.join(" "));
    try {
      class Leaky extends MemoryGatewayStore {
        override async appendUsage(): Promise<void> {
          throw Object.assign(new Error("connect postgres://user:hunter2@db/x refused"), { code: "ECONNREFUSED" });
        }
      }
      const b = new LedgerBuffer(new Leaky(), { max: 10, flushMs: 3_600_000 });
      b.push(row(1));
      await b.flush();
      await b.close();
    } finally {
      console.warn = orig;
    }
    const all = warns.join("\n");
    expect(all).toContain("ECONNREFUSED");
    expect(all).not.toContain("hunter2");
  });

  test("a rejected row logs the SQLSTATE, never the message", async () => {
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => void warns.push(a.join(" "));
    try {
      class Poison extends MemoryGatewayStore {
        override async appendUsage(): Promise<void> {
          throw Object.assign(new Error("value 'hunter2' too long"), { errno: "22001" });
        }
      }
      const b = new LedgerBuffer(new Poison(), { max: 10, flushMs: 3_600_000 });
      b.push(row(1));
      await b.flush();
      await b.close();
    } finally {
      console.warn = orig;
    }
    const all = warns.join("\n");
    expect(all).toContain("22001");
    expect(all).not.toContain("hunter2");
  });
});

describe("LedgerBuffer durable spool", () => {
  const dirs: string[] = [];
  const makeSpool = (): string => {
    const d = mkdtempSync(join(tmpdir(), "ais-ledger-spool-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("overflow spills oldest rows to disk and replays all rows with zero loss on recovery", async () => {
    const spoolDir = makeSpool();
    class ToggleStore extends MemoryGatewayStore {
      down = true;
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        if (this.down) throw new Error("db down");
        await super.appendUsage(rows);
      }
    }
    const store = new ToggleStore();
    const b = new LedgerBuffer(store, { max: 3, flushMs: 60_000, spoolDir });
    for (let i = 1; i <= 10; i++) b.push(row(i));
    expect(b.depth).toBe(3);
    expect(b.dropped).toBe(0);
    expect(b.spooled).toBe(7);
    expect(b.spooledDepth).toBe(7);

    // Flush while DB is still down: nothing lost.
    await b.flush();
    expect(b.dropped).toBe(0);
    expect(b.replayed).toBe(0);

    // DB recovers: flush replays spooled rows and in-memory rows in order.
    store.down = false;
    await b.flush();
    expect(b.depth).toBe(0);
    expect(b.spooledDepth).toBe(0);
    expect(b.dropped).toBe(0);
    expect(b.replayed).toBe(7);
    expect(await store.usageSince("a", new Date(0))).toBe(55);
    await b.close();
  });

  test("shutdown with DB down spools unwritten and late rows, then restart replays every row once", async () => {
    const spoolDir = makeSpool();
    const b1 = new LedgerBuffer(new FailingStore(), { max: 10, flushMs: 60_000, spoolDir });
    for (const n of [10, 20, 30]) b1.push(row(n));
    await b1.close();
    // Even a late in-flight push after close is spooled rather than dropped.
    b1.push(row(40));
    expect(b1.dropped).toBe(0);
    expect(b1.depth).toBe(0);
    expect(b1.spooled).toBe(4);

    // Simulated restart with a fresh LedgerBuffer pointing at the same spoolDir and a healthy store.
    const healthy = new MemoryGatewayStore();
    const b2 = new LedgerBuffer(healthy, { max: 10, flushMs: 60_000, spoolDir });
    expect(b2.spooledDepth).toBe(4);
    await b2.flush();
    expect(b2.spooledDepth).toBe(0);
    expect(b2.replayed).toBe(4);
    expect(b2.dropped).toBe(0);
    expect(await healthy.usageSince("a", new Date(0))).toBe(100);
    // Second flush does not duplicate anything.
    await b2.flush();
    expect(await healthy.usageSince("a", new Date(0))).toBe(100);
    await b2.close();
  });

  test("poison DB data-error rows are quarantined to rejected.jsonl while good rows land", async () => {
    const spoolDir = makeSpool();
    class PoisonStore extends MemoryGatewayStore {
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        if (rows.some((r) => r.inputTokens === 1.5)) throw Object.assign(new Error("bad row"), { code: "22003" });
        await super.appendUsage(rows);
      }
    }
    const store = new PoisonStore();
    const b = new LedgerBuffer(store, { max: 10, flushMs: 60_000, spoolDir });
    b.push(row(1.5));
    b.push(row(10));
    b.push(row(20));
    await b.flush();
    expect(b.depth).toBe(0);
    expect(b.dropped).toBe(0);
    expect(b.quarantined).toBe(1);
    expect(await store.usageSince("a", new Date(0))).toBe(30);
    const rejected = readFileSync(join(spoolDir, "rejected.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rejected).toHaveLength(1);
    expect(rejected[0].error).toContain("22003");
    expect(rejected[0].row.inputTokens).toBe(1.5);
    await b.close();
  });

  test("duplicate entry IDs in an inflight spool file are deduplicated on replay", async () => {
    const spoolDir = makeSpool();
    const dup = JSON.stringify({ id: "dup-id-1", row: row(42) });
    const other = JSON.stringify({ id: "ok-id-2", row: row(8) });
    writeFileSync(join(spoolDir, "inflight-000001-000001.jsonl"), `${dup}\n${dup}\n${other}\n`, "utf8");

    const store = new MemoryGatewayStore();
    const b = new LedgerBuffer(store, { max: 10, flushMs: 60_000, spoolDir });
    await b.flush();
    expect(b.replayed).toBe(2);
    expect(b.dropped).toBe(0);
    expect(await store.usageSince("a", new Date(0))).toBe(50);
    await b.close();
  });

  test("metrics expose spooled, replayed, spooled depth, and quarantined counters", async () => {
    const spoolDir = makeSpool();
    const b = new LedgerBuffer(new FailingStore(), { max: 1, flushMs: 60_000, spoolDir });
    b.push(row(1));
    b.push(row(2));
    const m = new PrometheusMetrics({
      ledgerDepth: () => b.depth,
      ledgerDropped: () => b.dropped,
      ledgerSpooled: () => b.spooled,
      ledgerReplayed: () => b.replayed,
      ledgerSpooledDepth: () => b.spooledDepth,
      ledgerQuarantined: () => b.quarantined,
    });
    const rendered = m.render();
    expect(rendered).toContain("ais_gateway_ledger_spooled_total 1");
    expect(rendered).toContain("ais_gateway_ledger_replayed_total 0");
    expect(rendered).toContain("ais_gateway_ledger_spooled_depth 1");
    expect(rendered).toContain("ais_gateway_ledger_quarantined_total 0");
    await b.close();
  });

  test("rotates spool into <= 1,000-row lexicographically ordered segments across 2,750+ rows and deletes them on replay", async () => {
    const spoolDir = makeSpool();
    const receivedTokens: number[] = [];
    class ToggleOrderStore extends MemoryGatewayStore {
      down = true;
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        if (this.down) throw new Error("db down");
        for (const r of rows) receivedTokens.push(r.inputTokens);
        await super.appendUsage(rows);
      }
    }
    const store = new ToggleOrderStore();
    const b = new LedgerBuffer(store, { max: 10, flushMs: 60_000, spoolDir });

    const totalRows = 2_760;
    for (let i = 1; i <= totalRows; i++) b.push(row(i));

    expect(b.depth).toBe(10);
    expect(b.spooled).toBe(2_750);
    expect(b.spooledDepth).toBe(2_750);
    expect(b.dropped).toBe(0);

    const segFiles = readdirSync(spoolDir).sort();
    expect(segFiles).toHaveLength(3);
    for (const f of segFiles) {
      expect(f).toMatch(/^seg-\d{15}-\d{6}\.jsonl$/);
    }
    // Verify lexicographical order matches chronological write order and each segment is <= 1,000 rows.
    const counts = segFiles.map((f) => readFileSync(join(spoolDir, f), "utf8").trim().split("\n").length);
    expect(counts).toEqual([DEFAULT_SEGMENT_MAX_ROWS, DEFAULT_SEGMENT_MAX_ROWS, 750]);

    store.down = false;
    await b.flush();

    expect(b.depth).toBe(0);
    expect(b.spooledDepth).toBe(0);
    expect(b.replayed).toBe(2_750);
    expect(b.dropped).toBe(0);
    expect(b.replayedIdCount).toBe(0);
    expect(readdirSync(spoolDir)).toEqual([]);
    expect(receivedTokens).toHaveLength(totalRows);
    for (let i = 0; i < totalRows; i++) {
      expect(receivedTokens[i]).toBe(i + 1);
    }
    await b.close();
  });

  test("streaming replay deletes each completed segment and clears replayedIds per segment", async () => {
    const spoolDir = makeSpool();
    const observedIdCounts: number[] = [];
    const observedFileCounts: number[] = [];
    let bufferRef: LedgerBuffer | undefined;

    class ObservingStore extends MemoryGatewayStore {
      down = true;
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        if (this.down) throw new Error("db down");
        if (bufferRef) {
          observedIdCounts.push(bufferRef.replayedIdCount);
          observedFileCounts.push(
            readdirSync(spoolDir).filter((f) => (f.startsWith("seg-") || f.startsWith("inflight-")) && f.endsWith(".jsonl")).length,
          );
        }
        await super.appendUsage(rows);
      }
    }

    const store = new ObservingStore();
    const b = new LedgerBuffer(store, { max: 5, flushMs: 60_000, spoolDir });
    bufferRef = b;

    // 2,500 spooled rows -> 3 segments: 1000, 1000, 500 (5 batches of 500 + 1 batch of 5 in-memory).
    for (let i = 1; i <= 2_505; i++) b.push(row(i));
    expect(readdirSync(spoolDir).filter((f) => f.startsWith("seg-"))).toHaveLength(3);

    store.down = false;
    await b.flush();

    // Batch 1 (seg 1, first 500): 0 tracked IDs, 3 files on disk.
    // Batch 2 (seg 1, next 500): 500 tracked IDs, 3 files on disk.
    // Batch 3 (seg 2, first 500): seg 1 deleted & IDs cleared -> 0 tracked IDs, 2 files on disk.
    // Batch 4 (seg 2, next 500): 500 tracked IDs, 2 files on disk.
    // Batch 5 (seg 3, 500): seg 2 deleted & IDs cleared -> 0 tracked IDs, 1 file on disk.
    // Batch 6 (in-memory 5): seg 3 deleted & IDs cleared -> 0 tracked IDs, 0 files on disk.
    expect(observedIdCounts).toEqual([0, 500, 0, 500, 0, 0]);
    expect(observedFileCounts).toEqual([3, 3, 2, 2, 1, 0]);
    expect(b.replayedIdCount).toBe(0);
    expect(b.spooledDepth).toBe(0);
    expect(b.replayed).toBe(2_500);
    await b.close();
  });

  test("partial failure recovery mid-segment checkpoints committed batch without losing or duplicating rows", async () => {
    const spoolDir = makeSpool();
    const receivedTokens: number[] = [];

    class MidSegmentFailStore extends MemoryGatewayStore {
      failOnBatch = 0;
      batchCalls = 0;
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        this.batchCalls += 1;
        if (this.failOnBatch > 0 && this.batchCalls === this.failOnBatch) {
          throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
        }
        for (const r of rows) receivedTokens.push(r.inputTokens);
        await super.appendUsage(rows);
      }
    }

    const store = new MidSegmentFailStore();
    const b = new LedgerBuffer(store, { max: 10, flushMs: 60_000, spoolDir });
    // 2,200 spooled rows -> 3 segments: 1000, 1000, 200, plus 10 in memory.
    for (let i = 1; i <= 2_210; i++) b.push(row(i));
    expect(b.spooledDepth).toBe(2_200);

    // Fail on the 2nd batch (rows 501..1000 inside segment 1).
    store.failOnBatch = 2;
    await b.flush();

    expect(b.replayed).toBe(500);
    expect(b.spooledDepth).toBe(1_700);
    expect(b.dropped).toBe(0);

    const remainingDataFiles = readdirSync(spoolDir).filter((f) => f.endsWith(".jsonl")).sort();
    expect(remainingDataFiles).toHaveLength(3);
    expect(readdirSync(spoolDir).some((f) => f.endsWith(".tmp"))).toBe(false);
    // Segment 1 has a durable .ckpt sidecar recording the byte offset after batch 1.
    const ckptPath = join(spoolDir, `${remainingDataFiles[0]}.ckpt`);
    expect(existsSync(ckptPath)).toBe(true);
    const ckpt = JSON.parse(readFileSync(ckptPath, "utf8")) as { offset: number };
    expect(ckpt.offset).toBeGreaterThan(0);

    // DB recovers: retry resumes segment 1 from .ckpt (remaining 500 rows), then segments 2 & 3, then in-memory 10.
    store.failOnBatch = 0;
    await b.flush();

    expect(b.depth).toBe(0);
    expect(b.spooledDepth).toBe(0);
    expect(b.replayed).toBe(2_200);
    expect(b.dropped).toBe(0);
    expect(b.replayedIdCount).toBe(0);
    expect(readdirSync(spoolDir)).toEqual([]);
    expect(receivedTokens).toHaveLength(2_210);
    for (let i = 0; i < 2_210; i++) {
      expect(receivedTokens[i]).toBe(i + 1);
    }
    await b.close();
  });

  test("partial failure during data-error row isolation in a segment preserves remaining rows without duplication", async () => {
    const spoolDir = makeSpool();
    const receivedTokens: number[] = [];

    class IsolateThenFlapStore extends MemoryGatewayStore {
      flapped = false;
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        if (rows.length > 1 && rows.some((r) => r.inputTokens === 3)) {
          throw Object.assign(new Error("bad row"), { code: "22003" });
        }
        if (rows.length === 1 && rows[0]?.inputTokens === 3) {
          throw Object.assign(new Error("bad row"), { code: "22003" });
        }
        if (!this.flapped && rows.length === 1 && rows[0]?.inputTokens === 6) {
          this.flapped = true;
          throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
        }
        for (const r of rows) receivedTokens.push(r.inputTokens);
        await super.appendUsage(rows);
      }
    }

    const store = new IsolateThenFlapStore();
    const b = new LedgerBuffer(store, { max: 1, flushMs: 60_000, spoolDir });
    // Push 11 rows: rows 1..10 spool, row 11 stays in memory.
    for (let i = 1; i <= 11; i++) b.push(row(i));
    expect(b.spooledDepth).toBe(10);

    await b.flush();
    // Rows 1, 2 replayed; row 3 quarantined; rows 4, 5 replayed; row 6 flapped -> rows 6..10 rewritten.
    expect(b.replayed).toBe(4);
    expect(b.quarantined).toBe(1);
    expect(b.spooledDepth).toBe(5);
    expect(receivedTokens).toEqual([1, 2, 4, 5]);

    await b.flush();
    expect(b.replayed).toBe(9);
    expect(b.quarantined).toBe(1);
    expect(b.spooledDepth).toBe(0);
    expect(b.depth).toBe(0);
    expect(b.replayedIdCount).toBe(0);
    expect(receivedTokens).toEqual([1, 2, 4, 5, 6, 7, 8, 9, 10, 11]);
    await b.close();
  });

  test("running spooledDepth count stays accurate across restarts and cleans up stale .tmp files", async () => {
    const spoolDir = makeSpool();
    const b1 = new LedgerBuffer(new FailingStore(), { max: 10, flushMs: 60_000, spoolDir });
    // Spill 1,500 rows (1,000 + 500) and run multiple failed flushes while spilling more rows.
    for (let i = 1; i <= 1_510; i++) b1.push(row(i));
    await b1.flush();
    for (let i = 1_511; i <= 2_260; i++) b1.push(row(i));
    await b1.flush();
    await b1.close(); // Spills remaining 10 in-memory rows too.

    expect(b1.spooled).toBe(2_260);
    expect(b1.spooledDepth).toBe(2_260);
    expect(b1.dropped).toBe(0);

    // Simulate a stale crash temp file left behind before restart.
    const existingSegs = readdirSync(spoolDir).filter((f) => f.startsWith("seg-")).sort();
    writeFileSync(join(spoolDir, `${existingSegs[0]}.tmp`), '{"id":"stale","row":{}}\n', "utf8");

    // Simulated restart: fresh LedgerBuffer scans disk without readFileSync and cleans up stale .tmp.
    const receivedTokens: number[] = [];
    class RecordingStore extends MemoryGatewayStore {
      down = true;
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        if (this.down) throw new Error("db down");
        for (const r of rows) receivedTokens.push(r.inputTokens);
        await super.appendUsage(rows);
      }
    }
    const store = new RecordingStore();
    const b2 = new LedgerBuffer(store, { max: 5, flushMs: 60_000, spoolDir });
    expect(b2.spooledDepth).toBe(2_260);
    expect(readdirSync(spoolDir).some((f) => f.endsWith(".tmp"))).toBe(false);

    // Spill 100 more rows after restart; new segment must sort strictly after pre-restart segments.
    for (let i = 2_261; i <= 2_365; i++) b2.push(row(i));
    expect(b2.spooledDepth).toBe(2_360);
    const allSegs = readdirSync(spoolDir).filter((f) => f.startsWith("seg-")).sort();
    const lastExisting = existingSegs[existingSegs.length - 1] as string;
    const newestSeg = allSegs[allSegs.length - 1] as string;
    expect(newestSeg > lastExisting).toBe(true);

    store.down = false;
    await b2.flush();
    expect(b2.spooledDepth).toBe(0);
    expect(b2.depth).toBe(0);
    expect(b2.replayed).toBe(2_360);
    expect(b2.replayedIdCount).toBe(0);
    expect(receivedTokens).toHaveLength(2_365);
    for (let i = 0; i < 2_365; i++) {
      expect(receivedTokens[i]).toBe(i + 1);
    }
    await b2.close();
  });

  test("backwards compatibility: streams legacy inflight and pending.jsonl files first, preserves tail on partial failure, handles UTF-8 and >64KiB lines", async () => {
    const spoolDir = makeSpool();
    // 1) Pre-existing legacy inflight file (300 rows: 1..300)
    const inflightLines: string[] = [];
    for (let i = 1; i <= 300; i++) {
      inflightLines.push(JSON.stringify({ id: `legacy-inf-${i}`, row: row(i) }));
    }
    writeFileSync(join(spoolDir, "inflight-1700000000000-000001.jsonl"), `${inflightLines.join("\n")}\n`, "utf8");

    // 2) Pre-existing legacy single pending.jsonl (1,250 valid rows: 301..1550 + 1 corrupt line + UTF-8 + >64KiB row)
    const pendingLines: string[] = [];
    const hugeLabel = "x".repeat(70 * 1024);
    for (let i = 301; i <= 1_550; i++) {
      const r = row(i);
      if (i === 305) r.project = "thai-utf8-\u0e01\u0e02\u0e04-\u0e2a\u0e27\u0e31\u0e2a\u0e14\u0e35";
      if (i === 310) r.model = `model-${hugeLabel}`;
      pendingLines.push(JSON.stringify({ id: `legacy-pend-${i}`, row: r }));
      if (i === 600) pendingLines.push("{not-valid-json");
    }
    writeFileSync(join(spoolDir, "pending.jsonl"), `${pendingLines.join("\n")}\n`, "utf8");

    const received: UsageRow[] = [];
    class LegacyRecoveryStore extends MemoryGatewayStore {
      failOnBatch = 0;
      batchCalls = 0;
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        this.batchCalls += 1;
        if (this.failOnBatch > 0 && this.batchCalls === this.failOnBatch) {
          throw Object.assign(new Error("db hiccup"), { code: "ECONNRESET" });
        }
        received.push(...rows);
        await super.appendUsage(rows);
      }
    }

    const store = new LegacyRecoveryStore();
    const b = new LedgerBuffer(store, { max: 5, flushMs: 60_000, spoolDir });
    // Startup count: 300 (inflight) + 1250 (valid pending) + 1 (corrupt line) = 1551.
    expect(b.spooledDepth).toBe(1_551);

    // Push 15 new rows before flush: 10 spill into a new segmented file (1551..1560), 5 stay in memory (1561..1565).
    for (let i = 1_551; i <= 1_565; i++) b.push(row(i));
    expect(b.spooledDepth).toBe(1_561);

    // Batch 1 = original inflight (300 rows) succeeds & deletes original inflight file.
    // Batch 2 = rotated pending.jsonl (now inflight-*) rows 301..800 (500 rows + 1 corrupt line) succeeds & writes .ckpt.
    // Batch 3 = rotated inflight-* rows 801..1300 fails -> .ckpt preserves progress at row 800.
    store.failOnBatch = 3;
    await b.flush();

    expect(b.replayed).toBe(800);
    expect(b.quarantined).toBe(1);
    expect(b.spooledDepth).toBe(760); // 750 remaining in rotated inflight-* + 10 in seg-*.jsonl
    const filesMid = readdirSync(spoolDir).sort();
    expect(filesMid).not.toContain("inflight-1700000000000-000001.jsonl");
    expect(filesMid).not.toContain("pending.jsonl");
    const rotatedInflight = filesMid.filter((f) => f.startsWith("inflight-") && f.endsWith(".jsonl"));
    expect(rotatedInflight).toHaveLength(1);
    expect(filesMid).toContain(`${rotatedInflight[0]}.ckpt`);
    expect(filesMid.filter((f) => f.startsWith("seg-") && f.endsWith(".jsonl"))).toHaveLength(1);

    // Recover DB and finish draining rotated inflight-* -> seg-*.jsonl -> in-memory rows.
    store.failOnBatch = 0;
    await b.flush();

    expect(b.spooledDepth).toBe(0);
    expect(b.depth).toBe(0);
    expect(b.replayed).toBe(1_560);
    expect(b.quarantined).toBe(1);
    expect(b.dropped).toBe(0);
    expect(b.replayedIdCount).toBe(0);
    expect(readdirSync(spoolDir).filter((f) => f !== "rejected.jsonl")).toEqual([]);
    expect(received).toHaveLength(1_565);
    for (let i = 0; i < 1_565; i++) {
      expect(received[i]?.inputTokens).toBe(i + 1);
    }
    expect(received[304]?.project).toBe("thai-utf8-\u0e01\u0e02\u0e04-\u0e2a\u0e27\u0e31\u0e2a\u0e14\u0e35");
    expect(received[309]?.model).toBe(`model-${hugeLabel}`);
    await b.close();
  });

  test("concurrent spills during replay open a new segment and are never lost", async () => {
    const spoolDir = makeSpool();
    const receivedTokens: number[] = [];
    let bufferRef: LedgerBuffer | undefined;
    let pushedDuringReplay = false;

    class ConcurrentSpillStore extends MemoryGatewayStore {
      down = true;
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        if (this.down) throw new Error("db down");
        if (!pushedDuringReplay && bufferRef) {
          pushedDuringReplay = true;
          // Push more rows while the first segment is actively being replayed.
          for (let i = 21; i <= 40; i++) bufferRef.push(row(i));
        }
        for (const r of rows) receivedTokens.push(r.inputTokens);
        await super.appendUsage(rows);
      }
    }

    const store = new ConcurrentSpillStore();
    const b = new LedgerBuffer(store, { max: 5, flushMs: 60_000, spoolDir });
    bufferRef = b;
    for (let i = 1; i <= 20; i++) b.push(row(i));

    store.down = false;
    await b.flush();

    expect(b.depth).toBe(0);
    expect(b.spooledDepth).toBe(0);
    expect(b.dropped).toBe(0);
    expect(b.replayedIdCount).toBe(0);
    expect(readdirSync(spoolDir)).toEqual([]);
    expect(receivedTokens).toHaveLength(40);
    const sorted = [...receivedTokens].sort((a, bVal) => a - bVal);
    for (let i = 0; i < 40; i++) {
      expect(sorted[i]).toBe(i + 1);
    }
    await b.close();
  });

  test("crash mid-replay of a >10,000-row legacy inflight file and mid-segment resumes from .ckpt with 0 duplicates, 0 lost rows, and accurate spooledDepth", async () => {
    const spoolDir = makeSpool();
    const totalLegacy = 12_000;
    const legacyLines: string[] = [];
    for (let i = 1; i <= totalLegacy; i++) {
      legacyLines.push(JSON.stringify({ id: `big-legacy-${i}`, row: row(i) }));
    }
    writeFileSync(join(spoolDir, "inflight-1700000000000-000001.jsonl"), `${legacyLines.join("\n")}\n`, "utf8");

    // Also spill a 1,000-row segment right after the legacy file.
    const totalSeg = 1_000;
    const segLines: string[] = [];
    for (let i = totalLegacy + 1; i <= totalLegacy + totalSeg; i++) {
      segLines.push(JSON.stringify({ id: `big-seg-${i}`, row: row(i) }));
    }
    writeFileSync(join(spoolDir, "seg-001700000000001-000001.jsonl"), `${segLines.join("\n")}\n`, "utf8");

    const receivedTokens: number[] = [];
    class CrashAfterNBatchesStore extends MemoryGatewayStore {
      failAfterBatches = 0;
      batchesCommitted = 0;
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        if (this.failAfterBatches > 0 && this.batchesCommitted >= this.failAfterBatches) {
          throw Object.assign(new Error("simulated crash"), { code: "ECONNRESET" });
        }
        for (const r of rows) receivedTokens.push(r.inputTokens);
        await super.appendUsage(rows);
        this.batchesCommitted += 1;
      }
    }

    const store = new CrashAfterNBatchesStore();
    // Phase 1: commit 22 batches (11,000 rows > MAX_REPLAYED_IDS=10,000) of the 12,000-row legacy file, then crash.
    store.failAfterBatches = 22;
    const b1 = new LedgerBuffer(store, { max: 10, flushMs: 60_000, spoolDir });
    expect(b1.spooledDepth).toBe(13_000);
    await b1.flush();
    expect(b1.replayed).toBe(11_000);
    expect(b1.spooledDepth).toBe(2_000);

    // Simulate process crash by abandoning b1 without close() and starting a fresh LedgerBuffer b2.
    // Phase 2: commit 3 more batches (remaining 1,000 of legacy file + first 500 of seg-001), then crash mid-segment.
    store.failAfterBatches = 25;
    const b2 = new LedgerBuffer(store, { max: 10, flushMs: 60_000, spoolDir });
    expect(b2.spooledDepth).toBe(2_000);
    await b2.flush();
    expect(b2.replayed).toBe(1_500);
    expect(b2.spooledDepth).toBe(500);
    expect(existsSync(join(spoolDir, "inflight-1700000000000-000001.jsonl"))).toBe(false);
    expect(existsSync(join(spoolDir, "inflight-1700000000000-000001.jsonl.ckpt"))).toBe(false);
    expect(existsSync(join(spoolDir, "seg-001700000000001-000001.jsonl"))).toBe(false);
    expect(
      readdirSync(spoolDir).some((f) => f.startsWith("inflight-seg-001700000000001-000001-") && f.endsWith(".jsonl.ckpt")),
    ).toBe(true);

    // Phase 3: fresh LedgerBuffer b3 finishes the remaining 500 rows of the segment cleanly.
    store.failAfterBatches = 0;
    const b3 = new LedgerBuffer(store, { max: 10, flushMs: 60_000, spoolDir });
    expect(b3.spooledDepth).toBe(500);
    await b3.flush();
    expect(b3.replayed).toBe(500);
    expect(b3.spooledDepth).toBe(0);
    expect(b3.dropped).toBe(0);
    expect(readdirSync(spoolDir)).toEqual([]);

    expect(receivedTokens).toHaveLength(13_000);
    for (let i = 0; i < 13_000; i++) {
      expect(receivedTokens[i]).toBe(i + 1);
    }
    await b3.close();
  });

  test("failed checkpoint write (ENOSPC) mid-replay stops replay immediately and retries cleanly once writable without duplicates", async () => {
    const spoolDir = makeSpool();
    const receivedTokens: number[] = [];
    class RecordingStore extends MemoryGatewayStore {
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        for (const r of rows) receivedTokens.push(r.inputTokens);
        await super.appendUsage(rows);
      }
    }

    class FlakyCkptBuffer extends LedgerBuffer {
      failCkptOnCall = 0;
      ckptCalls = 0;
      protected override writeCheckpoint(filePath: string, offset: number): void {
        this.ckptCalls += 1;
        if (this.failCkptOnCall > 0 && this.ckptCalls === this.failCkptOnCall) {
          throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        }
        super.writeCheckpoint(filePath, offset);
      }
    }

    const store = new RecordingStore();
    const b = new FlakyCkptBuffer(store, { max: 5, flushMs: 60_000, spoolDir });
    // 1,500 spooled rows -> 2 segments (1,000 + 500 = 3 batches of 500).
    for (let i = 1; i <= 1_505; i++) b.push(row(i));

    // Fail checkpoint write on batch 1 -> replay must halt immediately (batch 2 must NOT run).
    b.failCkptOnCall = 1;
    await b.flush();
    expect(receivedTokens).toHaveLength(500);
    expect(b.replayed).toBe(500);
    expect(b.replayedIdCount).toBe(500);
    expect(b.spooledDepth).toBe(1_500); // Durable depth unchanged until checkpoint persists.

    // Disk becomes writable again: retry skips already-committed batch 1 via replayedIds,
    // writes checkpoints for the rest, and commits rows 501..1505 with zero duplicates.
    b.failCkptOnCall = 0;
    await b.flush();
    expect(b.depth).toBe(0);
    expect(b.spooledDepth).toBe(0);
    expect(b.replayed).toBe(1_500);
    expect(b.replayedIdCount).toBe(0);
    expect(readdirSync(spoolDir)).toEqual([]);
    expect(receivedTokens).toHaveLength(1_505);
    for (let i = 0; i < 1_505; i++) {
      expect(receivedTokens[i]).toBe(i + 1);
    }
    await b.close();
  });

  test("failed unlink on a >10,000-row file across multiple flushes uses .ckpt at EOF to prevent any duplicates", async () => {
    const spoolDir = makeSpool();
    const totalRows = 12_000;
    const lines: string[] = [];
    for (let i = 1; i <= totalRows; i++) {
      lines.push(JSON.stringify({ id: `unlink-fail-${i}`, row: row(i) }));
    }
    const legacyName = "inflight-1700000000000-000002.jsonl";
    writeFileSync(join(spoolDir, legacyName), `${lines.join("\n")}\n`, "utf8");

    const receivedTokens: number[] = [];
    class RecordingStore extends MemoryGatewayStore {
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        for (const r of rows) receivedTokens.push(r.inputTokens);
        await super.appendUsage(rows);
      }
    }

    class FlakyUnlinkBuffer extends LedgerBuffer {
      failUnlink = true;
      protected override unlinkSpoolFile(filePath: string): void {
        if (this.failUnlink) {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        }
        super.unlinkSpoolFile(filePath);
      }
    }

    const store = new RecordingStore();
    const b = new FlakyUnlinkBuffer(store, { max: 10, flushMs: 60_000, spoolDir });
    expect(b.spooledDepth).toBe(totalRows);

    // Flush 1: replays all 12,000 rows, writes .ckpt at EOF, then unlink fails.
    await b.flush();
    expect(receivedTokens).toHaveLength(totalRows);
    expect(b.replayed).toBe(totalRows);
    expect(b.spooledDepth).toBe(0);
    expect(existsSync(join(spoolDir, legacyName))).toBe(true);
    expect(existsSync(join(spoolDir, `${legacyName}.ckpt`))).toBe(true);

    // Flush 2 (still failing unlink) and a fresh instance Flush 3: .ckpt at EOF prevents any re-insertion.
    await b.flush();
    expect(receivedTokens).toHaveLength(totalRows);

    const b2 = new FlakyUnlinkBuffer(store, { max: 10, flushMs: 60_000, spoolDir });
    expect(b2.spooledDepth).toBe(0);
    await b2.flush();
    expect(receivedTokens).toHaveLength(totalRows);

    // Once unlink succeeds, both data file and .ckpt are removed cleanly.
    b2.failUnlink = false;
    await b2.flush();
    expect(receivedTokens).toHaveLength(totalRows);
    expect(readdirSync(spoolDir)).toEqual([]);
    await b.close();
    await b2.close();
  });

  test("concurrent external append to pending.jsonl during flush is never lost because pending.jsonl is renamed to inflight-* first", async () => {
    const spoolDir = makeSpool();
    const initialLines = [
      JSON.stringify({ id: "old-proc-1", row: row(1) }),
      JSON.stringify({ id: "old-proc-2", row: row(2) }),
    ];
    writeFileSync(join(spoolDir, "pending.jsonl"), `${initialLines.join("\n")}\n`, "utf8");

    const receivedTokens: number[] = [];
    let appendedConcurrently = false;
    class ConcurrentAppendStore extends MemoryGatewayStore {
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        if (!appendedConcurrently) {
          appendedConcurrently = true;
          // pending.jsonl must already be renamed to inflight-* before the DB await!
          expect(existsSync(join(spoolDir, "pending.jsonl"))).toBe(false);
          expect(readdirSync(spoolDir).some((f) => f.startsWith("inflight-") && f.endsWith(".jsonl"))).toBe(true);
          // Simulate an older-version process shutting down and appending to pending.jsonl during the DB await.
          appendFileSync(
            join(spoolDir, "pending.jsonl"),
            `${JSON.stringify({ id: "old-proc-late-3", row: row(3) })}\n`,
            "utf8",
          );
        }
        for (const r of rows) receivedTokens.push(r.inputTokens);
        await super.appendUsage(rows);
      }
    }

    const store = new ConcurrentAppendStore();
    const b = new LedgerBuffer(store, { max: 10, flushMs: 60_000, spoolDir });
    await b.flush();

    expect(appendedConcurrently).toBe(true);
    expect(b.replayed).toBe(3);
    expect(b.spooledDepth).toBe(0);
    expect(b.dropped).toBe(0);
    expect(readdirSync(spoolDir)).toEqual([]);
    expect(receivedTokens).toEqual([1, 2, 3]);
    await b.close();
  });

  test("cross-batch replayedIds prevents duplicating a committed batch when post-commit checkpoint persistence fails before retry", async () => {
    const spoolDir = makeSpool();
    const lines: string[] = [];
    for (let i = 1; i <= 1_200; i++) {
      lines.push(JSON.stringify({ id: `xbatch-${i}`, row: row(i) }));
    }
    const segName = "seg-001700000000010-000001.jsonl";
    writeFileSync(join(spoolDir, segName), `${lines.join("\n")}\n`, "utf8");

    const receivedTokens: number[] = [];
    class RecordingStore extends MemoryGatewayStore {
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        for (const r of rows) receivedTokens.push(r.inputTokens);
        await super.appendUsage(rows);
      }
    }

    class FailSecondCkptBuffer extends LedgerBuffer {
      ckptWrites = 0;
      failOnWrite = 2;
      protected override writeCheckpoint(filePath: string, offset: number): void {
        this.ckptWrites += 1;
        if (this.ckptWrites === this.failOnWrite) {
          throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
        }
        super.writeCheckpoint(filePath, offset);
      }
    }

    const store = new RecordingStore();
    const b = new FailSecondCkptBuffer(store, { max: 10, flushMs: 60_000, spoolDir });

    // Flush 1: batch 1 (rows 1..500) commits + checkpoints; batch 2 (rows 501..1000) commits to DB
    // but its checkpoint write fails -> replay halts with rows 501..1000 tracked in replayedIds.
    await b.flush();
    expect(receivedTokens).toHaveLength(1_000);
    expect(b.replayedIdCount).toBe(1_000);

    // Flush 2: resumes from batch 1's .ckpt (row 501), skips rows 501..1000 via replayedIds,
    // commits only batch 3 (rows 1001..1200), and finishes with 0 duplicates.
    await b.flush();
    expect(receivedTokens).toHaveLength(1_200);
    expect(b.replayed).toBe(1_200);
    expect(b.spooledDepth).toBe(0);
    expect(b.replayedIdCount).toBe(0);
    expect(readdirSync(spoolDir)).toEqual([]);
    for (let i = 0; i < 1_200; i++) {
      expect(receivedTokens[i]).toBe(i + 1);
    }
    await b.close();
  });

  test("orphan .ckpt and .ckpt.tmp sidecars without matching .jsonl files are removed at startup", async () => {
    const spoolDir = makeSpool();
    const validSeg = "seg-001700000000020-000001.jsonl";
    const line1 = `${JSON.stringify({ id: "keep-1", row: row(1) })}\n`;
    const line2 = `${JSON.stringify({ id: "keep-2", row: row(2) })}\n`;
    writeFileSync(join(spoolDir, validSeg), `${line1}${line2}`, "utf8");
    writeFileSync(join(spoolDir, `${validSeg}.ckpt`), `${JSON.stringify({ offset: Buffer.byteLength(line1, "utf8") })}\n`, "utf8");
    writeFileSync(join(spoolDir, `${validSeg}.ckpt.tmp`), '{"offset":0}\n', "utf8");
    writeFileSync(join(spoolDir, "seg-001700000000019-000001.jsonl.ckpt"), '{"offset":100}\n', "utf8");
    writeFileSync(join(spoolDir, "inflight-1700000000000-000099.jsonl.ckpt"), '{"offset":50}\n', "utf8");
    writeFileSync(join(spoolDir, "inflight-1700000000000-000099.jsonl.ckpt.tmp"), '{"offset":50}\n', "utf8");

    const store = new MemoryGatewayStore();
    const b = new LedgerBuffer(store, { max: 10, flushMs: 60_000, spoolDir });

    // Orphan .ckpt and .ckpt.tmp files are cleaned up; valid segment's .ckpt stays and startup spooledDepth counts only unread lines (1).
    expect(b.spooledDepth).toBe(1);
    expect(readdirSync(spoolDir).sort()).toEqual([validSeg, `${validSeg}.ckpt`]);

    await b.flush();
    expect(b.replayed).toBe(1);
    expect(b.spooledDepth).toBe(0);
    expect(await store.usageSince("a", new Date(0))).toBe(2);
    expect(readdirSync(spoolDir)).toEqual([]);
    await b.close();
  });

  test("25+ consecutive checkpoint write failures on a >10,000-row file produce 0 duplicates once disk recovers", async () => {
    const spoolDir = makeSpool();
    const totalRows = 12_000;
    const lines: string[] = [];
    for (let i = 1; i <= totalRows; i++) {
      lines.push(JSON.stringify({ id: `enospc-loop-${i}`, row: row(i) }));
    }
    writeFileSync(join(spoolDir, "inflight-1700000000000-000010.jsonl"), `${lines.join("\n")}\n`, "utf8");

    const receivedTokens: number[] = [];
    class RecordingStore extends MemoryGatewayStore {
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        for (const r of rows) receivedTokens.push(r.inputTokens);
        await super.appendUsage(rows);
      }
    }

    class PersistentEnospcBuffer extends LedgerBuffer {
      failCkpt = true;
      ckptAttempts = 0;
      protected override writeCheckpoint(filePath: string, offset: number): void {
        this.ckptAttempts += 1;
        if (this.failCkpt) {
          throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        }
        super.writeCheckpoint(filePath, offset);
      }
    }

    const store = new RecordingStore();
    const b = new PersistentEnospcBuffer(store, { max: 10, flushMs: 60_000, spoolDir });
    expect(b.spooledDepth).toBe(totalRows);

    // Run 30 consecutive flushes while checkpoint writes fail.
    // Flush 1 commits batch 1 (500 rows) and fails its checkpoint.
    // Flushes 2..30 must attempt to write batch 1's pending checkpoint FIRST and halt
    // before committing any further batch, preventing replayedIds FIFO eviction.
    for (let attempt = 1; attempt <= 30; attempt++) {
      await b.flush();
      expect(receivedTokens).toHaveLength(500);
      expect(b.replayedIdCount).toBe(500);
    }
    expect(b.ckptAttempts).toBe(30);

    // Disk becomes writable again: replay writes the pending checkpoint, then drains all remaining rows with 0 duplicates.
    b.failCkpt = false;
    await b.flush();

    expect(receivedTokens).toHaveLength(totalRows);
    expect(b.replayed).toBe(totalRows);
    expect(b.spooledDepth).toBe(0);
    expect(b.replayedIdCount).toBe(0);
    expect(b.dropped).toBe(0);
    expect(readdirSync(spoolDir)).toEqual([]);
    for (let i = 0; i < totalRows; i++) {
      expect(receivedTokens[i]).toBe(i + 1);
    }
    await b.close();
  });

  test("concurrent external late append to seg-*.jsonl during flush is never lost and pre-existing .ckpt is carried across rename", async () => {
    const spoolDir = makeSpool();
    const segName = "seg-001700000000050-000001.jsonl";
    const line1 = `${JSON.stringify({ id: "seg-race-1", row: row(1) })}\n`;
    const line2 = `${JSON.stringify({ id: "seg-race-2", row: row(2) })}\n`;
    writeFileSync(join(spoolDir, segName), `${line1}${line2}`, "utf8");
    // Pre-existing checkpoint after line 1 must be carried across the atomic rename so row 1 is not duplicated.
    writeFileSync(join(spoolDir, `${segName}.ckpt`), `${JSON.stringify({ offset: Buffer.byteLength(line1, "utf8") })}\n`, "utf8");

    const receivedTokens: number[] = [];
    let appendedConcurrently = false;
    class ConcurrentSegAppendStore extends MemoryGatewayStore {
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        if (!appendedConcurrently) {
          appendedConcurrently = true;
          // seg-*.jsonl and its .ckpt must already be renamed to inflight-seg-* before the DB await.
          expect(existsSync(join(spoolDir, segName))).toBe(false);
          expect(existsSync(join(spoolDir, `${segName}.ckpt`))).toBe(false);
          const filesNow = readdirSync(spoolDir);
          expect(filesNow.some((f) => f.startsWith("inflight-seg-001700000000050-000001-") && f.endsWith(".jsonl"))).toBe(true);
          expect(filesNow.some((f) => f.startsWith("inflight-seg-001700000000050-000001-") && f.endsWith(".jsonl.ckpt"))).toBe(true);
          // Simulate another closing process appending a late row to the original seg-*.jsonl filename during the DB await.
          appendFileSync(join(spoolDir, segName), `${JSON.stringify({ id: "seg-race-late-3", row: row(3) })}\n`, "utf8");
        }
        for (const r of rows) receivedTokens.push(r.inputTokens);
        await super.appendUsage(rows);
      }
    }

    const store = new ConcurrentSegAppendStore();
    const b = new LedgerBuffer(store, { max: 10, flushMs: 60_000, spoolDir });
    expect(b.spooledDepth).toBe(1); // Only line 2 is unread past the .ckpt at startup.
    await b.flush();

    expect(appendedConcurrently).toBe(true);
    expect(receivedTokens).toEqual([2, 3]);
    expect(b.replayed).toBe(2);
    expect(b.spooledDepth).toBe(0);
    expect(b.dropped).toBe(0);
    expect(readdirSync(spoolDir)).toEqual([]);
    await b.close();
  });

  test("corrupt spool lines are quarantined exactly once across repeated DB and checkpoint failures", async () => {
    const spoolDir = makeSpool();
    const lines = [
      "{corrupt-leading-line",
      JSON.stringify({ id: "good-1", row: row(10) }),
      "{corrupt-mid-batch-line",
      JSON.stringify({ id: "good-2", row: row(20) }),
      '{"missing":"row-field"}',
    ];
    writeFileSync(join(spoolDir, "inflight-1700000000000-000020.jsonl"), `${lines.join("\n")}\n`, "utf8");

    class ToggleFailStore extends MemoryGatewayStore {
      down = true;
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        if (this.down) throw Object.assign(new Error("db down"), { code: "ECONNREFUSED" });
        await super.appendUsage(rows);
      }
    }

    class ToggleCkptBuffer extends LedgerBuffer {
      failCkpt = true;
      protected override writeCheckpoint(filePath: string, offset: number): void {
        if (this.failCkpt) {
          throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
        }
        super.writeCheckpoint(filePath, offset);
      }
    }

    const store = new ToggleFailStore();
    const b = new ToggleCkptBuffer(store, { max: 10, flushMs: 60_000, spoolDir });

    // 1) Checkpoint failing: even across 10 failed flushes, nothing is quarantined yet.
    for (let i = 0; i < 10; i++) {
      await b.flush();
    }
    expect(b.quarantined).toBe(0);
    expect(existsSync(join(spoolDir, "rejected.jsonl"))).toBe(false);

    // 2) Checkpoint writable, DB still down for 20 consecutive flushes:
    //    leading corrupt line is checkpointed + quarantined ONCE on flush 1;
    //    mid-batch and trailing corrupt lines are deferred until their covering batch commits.
    b.failCkpt = false;
    for (let i = 0; i < 20; i++) {
      await b.flush();
    }
    expect(b.quarantined).toBe(1);
    const rejectedMid = readFileSync(join(spoolDir, "rejected.jsonl"), "utf8").trim().split("\n");
    expect(rejectedMid).toHaveLength(1);
    expect(JSON.parse(rejectedMid[0] as string).raw).toBe("{corrupt-leading-line");

    // 3) DB recovers: remaining two corrupt lines are quarantined exactly once, good rows commit.
    store.down = false;
    await b.flush();

    expect(b.replayed).toBe(2);
    expect(b.quarantined).toBe(3);
    expect(b.spooledDepth).toBe(0);
    expect(await store.usageSince("a", new Date(0))).toBe(30);
    const rejectedFinal = readFileSync(join(spoolDir, "rejected.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { raw: string; error: string });
    expect(rejectedFinal).toHaveLength(3);
    expect(rejectedFinal.map((r) => r.raw)).toEqual([
      "{corrupt-leading-line",
      "{corrupt-mid-batch-line",
      '{"missing":"row-field"}',
    ]);
    expect(readdirSync(spoolDir)).toEqual(["rejected.jsonl"]);
    await b.close();
  });

  test(".ckpt validation rejects out-of-range and non-line-boundary offsets and uses atomic .ckpt.tmp rename", async () => {
    // 1) offset > fileSize is rejected/ignored (replays from 0).
    const spoolDir1 = makeSpool();
    const file1 = "inflight-1700000000000-000030.jsonl";
    const line1 = `${JSON.stringify({ id: "oob-1", row: row(7) })}\n`;
    const line2 = `${JSON.stringify({ id: "oob-2", row: row(13) })}\n`;
    const content1 = `${line1}${line2}`;
    writeFileSync(join(spoolDir1, file1), content1, "utf8");
    writeFileSync(join(spoolDir1, `${file1}.ckpt`), `${JSON.stringify({ offset: Buffer.byteLength(content1, "utf8") + 100 })}\n`, "utf8");

    const store1 = new MemoryGatewayStore();
    const b1 = new LedgerBuffer(store1, { max: 10, flushMs: 60_000, spoolDir: spoolDir1 });
    expect(b1.spooledDepth).toBe(2);
    await b1.flush();
    expect(b1.replayed).toBe(2);
    expect(await store1.usageSince("a", new Date(0))).toBe(20);
    expect(readdirSync(spoolDir1)).toEqual([]);
    await b1.close();

    // 2) non-line-boundary offset (mid-JSON on line 1) is rejected/ignored (replays from 0 without corrupting line 1).
    const spoolDir2 = makeSpool();
    const file2 = "inflight-1700000000000-000031.jsonl";
    writeFileSync(join(spoolDir2, file2), content1, "utf8");
    writeFileSync(join(spoolDir2, `${file2}.ckpt`), `${JSON.stringify({ offset: 5 })}\n`, "utf8");

    const store2 = new MemoryGatewayStore();
    const b2 = new LedgerBuffer(store2, { max: 10, flushMs: 60_000, spoolDir: spoolDir2 });
    expect(b2.spooledDepth).toBe(2);
    await b2.flush();
    expect(b2.replayed).toBe(2);
    expect(b2.quarantined).toBe(0);
    expect(await store2.usageSince("a", new Date(0))).toBe(20);
    expect(readdirSync(spoolDir2)).toEqual([]);
    await b2.close();

    // 3) atomic .ckpt.tmp -> .ckpt rename leaves no .ckpt.tmp behind and persists valid JSON offset.
    const spoolDir3 = makeSpool();
    const lines3: string[] = [];
    for (let i = 1; i <= 700; i++) {
      lines3.push(JSON.stringify({ id: `atomic-${i}`, row: row(i) }));
    }
    const file3 = "inflight-1700000000000-000032.jsonl";
    writeFileSync(join(spoolDir3, file3), `${lines3.join("\n")}\n`, "utf8");
    // Pre-existing stale .ckpt.tmp from a simulated crash during rename must be cleaned up without disturbing replay.
    writeFileSync(join(spoolDir3, `${file3}.ckpt.tmp`), '{"offset":999999', "utf8");

    class FailSecondBatchStore extends MemoryGatewayStore {
      calls = 0;
      override async appendUsage(rows: UsageRow[]): Promise<void> {
        this.calls += 1;
        if (this.calls === 2) throw Object.assign(new Error("transient"), { code: "ECONNRESET" });
        await super.appendUsage(rows);
      }
    }

    const store3 = new FailSecondBatchStore();
    const b3 = new LedgerBuffer(store3, { max: 10, flushMs: 60_000, spoolDir: spoolDir3 });
    expect(existsSync(join(spoolDir3, `${file3}.ckpt.tmp`))).toBe(false);
    await b3.flush();

    // After batch 1 commits and batch 2 fails: .ckpt exists with exact byte offset of line 500, no .ckpt.tmp remains.
    expect(existsSync(join(spoolDir3, `${file3}.ckpt`))).toBe(true);
    expect(existsSync(join(spoolDir3, `${file3}.ckpt.tmp`))).toBe(false);
    const expectedOffset = Buffer.byteLength(`${lines3.slice(0, 500).join("\n")}\n`, "utf8");
    const parsedCkpt = JSON.parse(readFileSync(join(spoolDir3, `${file3}.ckpt`), "utf8")) as { offset: number };
    expect(parsedCkpt.offset).toBe(expectedOffset);

    await b3.flush();
    expect(b3.replayed).toBe(700);
    expect(readdirSync(spoolDir3)).toEqual([]);
    await b3.close();
  });
});
