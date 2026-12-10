import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { extractHistoricalHistoryEvents } from "../../src/gateway/historical-ingest.ts";
import { HISTORICAL_HISTORY_RECONCILE_VERSION, loadLivePoolCutoffs } from "../../src/gateway/historical-ingest-pg.ts";
import { readProjectsDiagnostics } from "../../src/gateway/projects-diagnostics-pg.ts";
import { PROJECTS_ROLLUP_INSERT_SQL } from "../../src/gateway/projects-rollup-pg.ts";
import type { UsageHistoryStored } from "../../src/gateway/types.ts";

const LIVE = new Map([["claude\u0000acct-a", "2026-11-03"]]);

const histRow = (over: Partial<UsageHistoryStored>): UsageHistoryStored => ({
  source: "host-snapshot-daily",
  generation: "2026-11-10T00:00:00.000Z",
  provider: "anthropic",
  identity: "acct-a",
  day: "2026-10-09",
  model: "claude-sonnet-4-5-20250929",
  inputTokens: 10_000,
  outputTokens: 1_000,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  messages: 1,
  estCostUsd: 5,
  firstDay: "2026-10-09",
  lastDay: "2026-10-09",
  zone: "UTC",
  importedAt: "2026-11-10T00:00:00.000Z",
  ...over,
});

describe("loop 3 fix 1: pool cutoff uses a per-app lateral lookup", () => {
  test("no scan-and-group join over gateway_usage", async () => {
    const texts: string[] = [];
    const run = (t: string): Promise<unknown[]> => {
      texts.push(t);
      return Promise.resolve([]);
    };
    const sql = Object.assign((s: TemplateStringsArray) => run(s.join("?")), {
      unsafe: (t: string) => run(t),
      begin: (...a: unknown[]) => (a[a.length - 1] as (tx: unknown) => Promise<unknown>)(sql),
    });
    await loadLivePoolCutoffs(sql as unknown as SQL, new Map(), 1000);
    const q = texts.find((t) => t.includes("FROM gateway_apps a"))!;
    expect(q).toContain("CROSS JOIN LATERAL");
    expect(q).toContain("ORDER BY u.ts ASC");
    expect(q).toContain("LIMIT 1");
    expect(q).not.toContain("GROUP BY");
  });

  test("keeps an earlier direct cutoff of a pool member that is not the first pool row", async () => {
    const oct1 = Date.parse("2026-10-01T00:00:00Z");
    const nov3 = Date.parse("2026-11-03T00:00:00Z");
    const live = new Map([
      ["claude\u0000member-a", nov3],
      ["claude\u0000member-b", oct1],
    ]);
    const run = (t: string): Promise<unknown[]> => {
      if (t.includes("unnest")) return Promise.resolve([{ provider: "claude", identity: "member-b" }]);
      if (t.includes("FROM gateway_apps a")) {
        return Promise.resolve([{ provider: "claude", identity: "member-a", first_ts: new Date(nov3) }]);
      }
      return Promise.resolve([]);
    };
    const sql = Object.assign((s: TemplateStringsArray) => run(s.join("?")), {
      unsafe: (t: string) => run(t),
      begin: (...a: unknown[]) => (a[a.length - 1] as (tx: unknown) => Promise<unknown>)(sql),
    });
    const out = await loadLivePoolCutoffs(sql as unknown as SQL, live, 1000);
    expect(out.get("claude" as never)).toBe(oct1);
  });

  test("a cutoff failure never drops the roll-up parts", async () => {
    const run = (t: string): Promise<unknown[]> => {
      if (t.includes("FROM gateway_apps a") || t.includes("min(ts) AS first_ts")) {
        return Promise.reject(new Error("canceling statement due to statement timeout"));
      }
      return Promise.resolve([]);
    };
    const sql = Object.assign((s: TemplateStringsArray) => run(s.join("?")), {
      unsafe: (t: string) => run(t),
      begin: (...a: unknown[]) => (a[a.length - 1] as (tx: unknown) => Promise<unknown>)(sql),
    });
    const diag = await readProjectsDiagnostics(sql as unknown as SQL, new Date("2026-12-01T00:00:00Z"));
    expect(diag.liveCutoffs.identities).toEqual([]);
    expect(diag.liveCutoffs.pools).toEqual([]);
    expect(diag.liveCutoffs.error).toContain("statement timeout");
    expect(diag.postRollupUnattributed).toEqual([]);
    expect(diag.archiveCoverageByMonth).toEqual({ transcriptFiles: [], sessionFiles: [] });
  });
});

describe("loop 3 fix 2: dedicated-app default_project precedence", () => {
  test("the header, then the app default, then the session labels", () => {
    const start = PROJECTS_ROLLUP_INSERT_SQL.indexOf("resolved_primary AS");
    const coalesce = PROJECTS_ROLLUP_INSERT_SQL.indexOf("COALESCE(\n           r.project,", start);
    const dflt = PROJECTS_ROLLUP_INSERT_SQL.indexOf("lower(trim(ga.default_project))", coalesce);
    const sess = PROJECTS_ROLLUP_INSERT_SQL.indexOf("sp.project", coalesce);
    const win = PROJECTS_ROLLUP_INSERT_SQL.indexOf("wp.project", coalesce);
    expect(coalesce).toBeGreaterThan(start);
    expect(dflt).toBeGreaterThan(coalesce);
    expect(dflt).toBeLessThan(sess);
    expect(sess).toBeLessThan(win);
  });

  test("migration 0066 is registered in pg-store", async () => {
    const text = await Bun.file(new URL("../../src/gateway/pg-store.ts", import.meta.url)).text();
    expect(text).toContain("0066_usage_projects_dedicated_app_precedence_rewind.sql");
    expect(text).toContain('version: "0066_usage_projects_dedicated_app_precedence_rewind"');
  });

  test("migration 0066 rewinds the roll-up state", async () => {
    const text = await Bun.file(new URL("../../src/gateway/migrations/0066_usage_projects_dedicated_app_precedence_rewind.sql", import.meta.url)).text();
    expect(text).toContain("UPDATE gateway_usage_projects_state");
    expect(text).toContain("complete = false");
  });
});

describe("loop 3 fix 3: covered cost stays an exact zero", () => {
  const covered = { provider: "claude", identity: "swap", day: "2026-10-09", inputTokens: 0, outputTokens: 0, cacheReadTokens: 500_000, cacheWriteTokens: 0, estCostUsd: 5 } as const;

  test("a $5 row covered by cache-read tokens never reprices its remaining tokens", () => {
    const events = extractHistoricalHistoryEvents([histRow({})], LIVE, { transcriptTotals: [covered] });
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect(e.estCostUsd).toBe(0);
  });

  test("a residual below the $0.000001 epsilon emits $0, never a phantom repriced amount", () => {
    const events = extractHistoricalHistoryEvents([histRow({})], LIVE, {
      transcriptTotals: [{ ...covered, estCostUsd: 5 - 0.0000009 }],
    });
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect(e.estCostUsd).toBe(0);
  });

  test("the reconcile version is 7", () => {
    expect(HISTORICAL_HISTORY_RECONCILE_VERSION).toBe(7);
  });
});
