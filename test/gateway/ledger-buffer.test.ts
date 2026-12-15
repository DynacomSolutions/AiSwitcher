import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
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
});
