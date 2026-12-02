import { describe, expect, test } from "bun:test";
import { runScan } from "../../src/server/scan-worker.ts";
import { isCachedScanKind } from "../../src/server/workers.ts";

describe("breakdownRollups scan kind", () => {
  test("runs in the scan child, returns a summary and is not served from a request cache", async () => {
    // The test home holds no identity registry, so there is nothing to build: the run still answers ok with a summary.
    const result = await runScan<{ updated: number; unchanged: number; failed: number; deferred: number }>({ kind: "breakdownRollups", budgetMs: 1_000 });
    expect(result.ok).toBe(true);
    expect(result.payload).toEqual({ updated: 0, unchanged: 0, failed: 0, deferred: 0 });
    expect(isCachedScanKind("breakdownRollups")).toBe(false);
  });
});
