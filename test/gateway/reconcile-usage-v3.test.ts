import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import type { SQL } from "bun";
import { storedProject } from "../../src/gateway/projects-rollup-pg.ts";
import { buildLedgerProjects } from "../../src/server/gateway-projects.ts";
import type { ProjectsDailyView } from "../../src/gateway/types.ts";
import {
  buildAttributeGatewaySql,
  buildAttributeHistoricalSql,
  buildDeactivateSql,
  buildRepriceSql,
  chunkGatewayOps,
  chunkOps,
  DEFAULT_BATCH_SIZE,
  parseCliArgs,
  parseManifestBuffer,
  parseManifestLine,
  RECONCILE_V3_VERSION,
  runReconcile,
  tsUsToIso,
  type AttributeGatewayOp,
  type ReconcileOp,
} from "../../scripts/reconcile-usage-v3.ts";

describe("exact folder support in rollup and ledger API", () => {
  test("storedProject preserves exact absolute folder paths starting with / before repo junk rules", () => {
    const expr = storedProject("project");
    expect(expr).toContain("CASE WHEN project LIKE '/%' THEN NULLIF(trim(project), '')");
    expect(expr.indexOf("LIKE '/%'")).toBeLessThan(expr.indexOf(".worktrees"));
    expect(expr).toContain("node_modules");
    expect(expr).toContain(".git");
  });

  test("buildLedgerProjects keeps exact folder paths without splitting into a fake GitHub org", () => {
    const view: ProjectsDailyView = {
      zone: "UTC",
      rolledThrough: "2026-12-10",
      projectDataFrom: "2026-12-01",
      backfilled: true,
      updatedAt: "2026-12-10T00:00:00.000Z",
      truncated: false,
      truncatedBefore: null,
      rows: [
        {
          day: "2026-12-09", provider: "claude", identity: "alice", client: "claude", project: "acme/widget",
          requests: 3, inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 5,
          estCostUsd: 2.5, unpricedRequests: 0, lastTs: "2026-12-09T12:00:00.000Z",
        },
        {
          day: "2026-12-09", provider: "claude", identity: "alice", client: "claude", project: "/srv/work/demo",
          requests: 2, inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0,
          estCostUsd: 1.25, unpricedRequests: 0, lastTs: "2026-12-09T13:00:00.000Z",
        },
        {
          day: "2026-12-09", provider: "codex", identity: "bob", client: "codex", project: "/app",
          requests: 1, inputTokens: 40, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0,
          estCostUsd: 0.5, unpricedRequests: 0, lastTs: "2026-12-09T14:00:00.000Z",
        },
        {
          day: "2026-12-09", provider: "codex", identity: "bob", client: "codex", project: "",
          requests: 1, inputTokens: 20, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0,
          estCostUsd: 0.25, unpricedRequests: 0, lastTs: "2026-12-09T15:00:00.000Z",
        },
      ],
    };

    const api = buildLedgerProjects(view);
    expect(api.rows).toHaveLength(4);
    expect(api.rows[0]).toMatchObject({ project: "acme/widget", repo: "acme/widget", org: "acme" });
    expect(api.rows[1]).toMatchObject({ project: "/srv/work/demo" });
    expect(api.rows[1]!.org).toBeUndefined();
    expect(api.rows[1]!.repo).toBeUndefined();
    expect(api.rows[2]).toMatchObject({ project: "/app" });
    expect(api.rows[2]!.org).toBeUndefined();
    expect(api.rows[2]!.repo).toBeUndefined();
    expect(api.rows[3]).toMatchObject({ project: "" });
    expect(api.rows[3]!.org).toBeUndefined();
    expect(api.rows[3]!.repo).toBeUndefined();
  });
});

describe("reconcile-usage-v3 CLI and manifest parsing", () => {
  test("parseCliArgs parses defaults and flags", () => {
    expect(parseCliArgs(["--manifest", "/tmp/m.ndjson"])).toEqual({
      manifest: "/tmp/m.ndjson",
      apply: false,
      batchSize: DEFAULT_BATCH_SIZE,
      databaseUrl: undefined,
    });
    expect(parseCliArgs(["--manifest=/tmp/m.ndjson.gz", "--apply", "--batch-size=2500"])).toEqual({
      manifest: "/tmp/m.ndjson.gz",
      apply: true,
      batchSize: 2500,
      databaseUrl: undefined,
    });
    expect(() => parseCliArgs([])).toThrow("--manifest");
    expect(() => parseCliArgs(["--manifest", "a.ndjson", "--batch-size", "0"])).toThrow("--batch-size");
    expect(() => parseCliArgs(["--manifest", "a.ndjson", "--bogus"])).toThrow("unknown argument");
  });

  test("tsUsToIso preserves exact microsecond precision", () => {
    expect(tsUsToIso(1_765_000_000_123_456)).toBe("2025-12-06T05:46:40.123456Z");
    expect(tsUsToIso(1_765_000_000_000_001)).toBe("2025-12-06T05:46:40.000001Z");
    expect(tsUsToIso(0)).toBe("1970-01-01T00:00:00.000000Z");
  });

  test("parseManifestBuffer reads plain and gzipped NDJSON for all four ops", () => {
    const lines = [
      JSON.stringify({ op: "deactivate", ts: "2026-12-01T10:00:00.000Z", historicalKey: "hh:claude:alice:2026-12-01", reason: "superseded" }),
      "",
      JSON.stringify({ op: "reprice", ts: "2026-12-02T10:00:00.000Z", historicalKey: "tr:claude:1", estCostUsd: 1.23, cacheWrite1hTokens: 500 }),
      JSON.stringify({ op: "attribute_historical", ts: "2026-12-03T10:00:00.000Z", historicalKey: "tr:codex:2", project: "/app" }),
      JSON.stringify({
        op: "attribute_gateway", tsUs: 1_765_000_000_123_456, provider: "claude", identity: "alice",
        app: "cli", model: "claude-sonnet-4-5", inputTokens: 100, outputTokens: 50,
        cacheReadTokens: 20, cacheWriteTokens: 10, project: "acme/widget", estCostUsd: 0.42,
      }),
    ].join("\n");

    const plainOps = parseManifestBuffer(Buffer.from(lines, "utf8"), "manifest.ndjson");
    const gzOps = parseManifestBuffer(gzipSync(Buffer.from(lines, "utf8")), "manifest.ndjson.gz");
    expect(plainOps).toHaveLength(4);
    expect(gzOps).toEqual(plainOps);
    expect(plainOps[1]).toMatchObject({ op: "reprice", estCostUsd: 1.23, cacheWrite1hTokens: 500 });
    expect(plainOps[2]).toMatchObject({ op: "attribute_historical", project: "/app" });
    expect(plainOps[3]).toMatchObject({ op: "attribute_gateway", project: "acme/widget", estCostUsd: 0.42 });
  });

  test("parseManifestLine rejects invalid records", () => {
    expect(() => parseManifestLine("{not json", 1)).toThrow("line 1");
    expect(() => parseManifestLine(JSON.stringify({ op: "delete" }), 2)).toThrow("unsupported op");
    expect(() => parseManifestLine(JSON.stringify({ op: "deactivate", ts: "not-a-date", historicalKey: "k", reason: "r" }), 3)).toThrow("invalid ISO timestamp");
    expect(() => parseManifestLine(JSON.stringify({ op: "reprice", ts: "2026-12-01T00:00:00Z", historicalKey: "k", estCostUsd: -1, cacheWrite1hTokens: -5 }), 4)).toThrow("non-negative integer");
  });

  test("chunkOps and chunkGatewayOps keep identical microsecond tuples in the same batch", () => {
    expect(chunkOps([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    const base: AttributeGatewayOp = {
      op: "attribute_gateway", tsUs: 1_765_000_000_000_000, provider: "claude", identity: "alice",
      app: "cli", model: "m", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0,
      project: "acme/a",
    };
    const ops: AttributeGatewayOp[] = [
      { ...base, tsUs: 1_765_000_000_000_001, project: "acme/one" },
      { ...base, project: "acme/dup-1" },
      { ...base, tsUs: 1_765_000_000_000_002, project: "acme/two" },
      { ...base, project: "acme/dup-2" },
    ];
    const batches = chunkGatewayOps(ops, 2);
    // The two duplicate tuples must stay together in one batch so ROW_NUMBER() aligns 1-to-1.
    const dupBatch = batches.find((b) => b.some((o) => o.project === "acme/dup-1"));
    expect(dupBatch?.map((o) => o.project)).toEqual(["acme/dup-1", "acme/dup-2"]);
  });
});

describe("reconcile-usage-v3 SQL builders and runner", () => {
  test("SQL builders never contain DELETE and use jsonb_to_recordset($1::text::jsonb)", () => {
    const queries = [
      buildDeactivateSql(false),
      buildDeactivateSql(true),
      buildRepriceSql(false, false),
      buildRepriceSql(true, false),
      buildRepriceSql(false, true),
      buildRepriceSql(true, true),
      buildAttributeHistoricalSql(false),
      buildAttributeHistoricalSql(true),
      buildAttributeGatewaySql(false),
      buildAttributeGatewaySql(true),
    ];
    for (const q of queries) {
      expect(q.toUpperCase()).not.toContain("DELETE");
      expect(q).toContain("jsonb_to_recordset($1::text::jsonb)");
      expect(q).not.toContain("jsonb_array_elements_text");
    }
    expect(buildDeactivateSql(true)).toContain("SET historical_active = false");
    expect(buildRepriceSql(true, true)).toContain("cache_write_1h_tokens");
    expect(buildRepriceSql(true, false)).not.toContain("cache_write_1h_tokens =");
    expect(buildAttributeGatewaySql(true)).toContain("g.tableoid = m.row_tableoid");
    expect(buildAttributeGatewaySql(true)).toContain("g.ctid = m.row_ctid");
    expect(buildAttributeGatewaySql(true)).toContain("g.app <> 'historical-ingest'");
  });

  function createMockSql(responses: Array<{ matched_rows: number; usd_before: number; usd_after: number; min_ts: string | null }>) {
    const calls: Array<{ kind: "tagged" | "unsafe" | "begin"; sql: string; args?: unknown[] }> = [];
    let unsafeIdx = 0;

    const tagged = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?").replace(/\s+/g, " ").trim();
      calls.push({ kind: "tagged", sql: text, args: values });
      if (text.includes("information_schema.columns")) return Promise.resolve([{ has_col: true }]);
      if (text.includes("INSERT INTO gateway_usage_history_repairs")) return Promise.resolve([{ id: "42" }]);
      return Promise.resolve([]);
    };

    const sqlFn = Object.assign(tagged, {
      unsafe: (query: string, params: unknown[] = []) => {
        calls.push({ kind: "unsafe", sql: query, args: params });
        const row = responses[unsafeIdx++] ?? { matched_rows: 0, usd_before: 0, usd_after: 0, min_ts: null };
        return Promise.resolve([row]);
      },
      begin: async <T>(fn: (tx: SQL) => Promise<T>): Promise<T> => {
        calls.push({ kind: "begin", sql: "BEGIN" });
        return await fn(sqlFn as unknown as SQL);
      },
    });

    return { sql: sqlFn as unknown as SQL, calls };
  }

  const sampleOps: ReconcileOp[] = [
    { op: "deactivate", ts: "2026-12-01T10:00:00.000Z", historicalKey: "hh:claude:alice:2026-12-01", reason: "dup" },
    { op: "deactivate", ts: "2026-12-01T11:00:00.000Z", historicalKey: "hh:claude:alice:missing", reason: "dup" },
    { op: "reprice", ts: "2026-12-02T10:00:00.000Z", historicalKey: "tr:claude:1", estCostUsd: 3.5 },
    { op: "attribute_historical", ts: "2026-12-03T10:00:00.000Z", historicalKey: "tr:codex:2", project: "/app" },
    {
      op: "attribute_gateway", tsUs: 1_765_000_000_123_456, provider: "claude", identity: "alice",
      app: "cli", model: "claude-sonnet-4-5", inputTokens: 100, outputTokens: 50,
      cacheReadTokens: 20, cacheWriteTokens: 10, project: "acme/widget", estCostUsd: 1.25,
    },
  ];

  test("runReconcile dry-run computes counts and USD deltas without writing or rewinding", async () => {
    const { sql, calls } = createMockSql([
      { matched_rows: 1, usd_before: 10.0, usd_after: 0.0, min_ts: "2026-12-01T10:00:00.000Z" },
      { matched_rows: 1, usd_before: 2.0, usd_after: 3.5, min_ts: "2026-12-02T10:00:00.000Z" },
      { matched_rows: 1, usd_before: 4.0, usd_after: 4.0, min_ts: "2026-12-03T10:00:00.000Z" },
      { matched_rows: 1, usd_before: 1.0, usd_after: 1.25, min_ts: "2025-12-06T05:46:40.123456Z" },
    ]);

    const summary = await runReconcile(sql, sampleOps, { apply: false, batchSize: 100, manifestLabel: "test.ndjson" });
    expect(summary.mode).toBe("dry-run");
    expect(summary.repairId).toBeNull();
    expect(summary.projectsRewound).toBe(false);
    expect(summary.byOp.deactivate).toEqual({ ops: 2, matched: 1, unmatched: 1, usdBefore: 10, usdAfter: 0, usdDelta: -10 });
    expect(summary.byOp.reprice).toEqual({ ops: 1, matched: 1, unmatched: 0, usdBefore: 2, usdAfter: 3.5, usdDelta: 1.5 });
    expect(summary.byOp.attribute_historical).toEqual({ ops: 1, matched: 1, unmatched: 0, usdBefore: 4, usdAfter: 4, usdDelta: 0 });
    expect(summary.byOp.attribute_gateway).toEqual({ ops: 1, matched: 1, unmatched: 0, usdBefore: 1, usdAfter: 1.25, usdDelta: 0.25 });
    expect(summary.totals).toEqual({ ops: 5, matched: 4, unmatched: 1, usdBefore: 17, usdAfter: 8.75, usdDelta: -8.25 });
    expect(summary.minTs).toBe("2025-12-06T05:46:40.123456Z");

    expect(calls.some((c) => c.sql.includes("INSERT INTO gateway_usage_history_repairs"))).toBe(false);
    expect(calls.some((c) => c.kind === "begin")).toBe(false);
    expect(calls.some((c) => c.sql.includes("UPDATE gateway_usage_projects_state"))).toBe(false);
  });

  test("runReconcile apply creates repair row (v15), authorises writer + repair_id per tx, and rewinds projects state", async () => {
    const { sql, calls } = createMockSql([
      { matched_rows: 1, usd_before: 10.0, usd_after: 0.0, min_ts: "2026-12-01T10:00:00.000Z" },
      { matched_rows: 1, usd_before: 2.0, usd_after: 3.5, min_ts: "2026-12-02T10:00:00.000Z" },
      { matched_rows: 1, usd_before: 4.0, usd_after: 4.0, min_ts: "2026-12-03T10:00:00.000Z" },
      { matched_rows: 1, usd_before: 1.0, usd_after: 1.25, min_ts: "2025-12-06T05:46:40.123456Z" },
    ]);

    const summary = await runReconcile(sql, sampleOps, { apply: true, batchSize: 100, manifestLabel: "/tmp/v3.ndjson.gz" });
    expect(summary.mode).toBe("apply");
    expect(summary.repairId).toBe("42");
    expect(summary.projectsRewound).toBe(true);
    expect(summary.minTs).toBe("2025-12-06T05:46:40.123456Z");

    const repairInsert = calls.find((c) => c.sql.includes("INSERT INTO gateway_usage_history_repairs"));
    expect(repairInsert).toBeDefined();
    expect(repairInsert!.args?.[0]).toBe(RECONCILE_V3_VERSION);
    expect(RECONCILE_V3_VERSION).toBe(15);

    const writerAuths = calls.filter((c) => c.sql.includes("set_config('ais.history_writer'"));
    const repairIdSets = calls.filter((c) => c.sql.includes("set_config('ais.history_repair_id'"));
    expect(writerAuths).toHaveLength(4);
    expect(repairIdSets).toHaveLength(4);
    expect(repairIdSets.every((c) => c.args?.[0] === "42")).toBe(true);

    const rewind = calls.find((c) => c.sql.includes("UPDATE gateway_usage_projects_state"));
    expect(rewind).toBeDefined();
    expect(rewind!.args).toContain("2025-12-06T05:46:40.123456Z");

    expect(calls.every((c) => !c.sql.toUpperCase().includes("DELETE"))).toBe(true);
  });
});
