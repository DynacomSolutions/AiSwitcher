import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { extractHistoricalHistoryEvents, extractHistoricalTranscriptEvents } from "../../src/gateway/historical-ingest.ts";
import { HISTORICAL_HISTORY_RECONCILE_VERSION, loadLivePoolCutoffs } from "../../src/gateway/historical-ingest-pg.ts";
import { readProjectsDiagnostics } from "../../src/gateway/projects-diagnostics-pg.ts";
import { TRANSCRIPT_METADATA_VERSION } from "../../src/gateway/transcripts/shipper.ts";
import type { UsageHistoryStored } from "../../src/gateway/types.ts";

function mockSql(answer: (text: string) => unknown[]): { sql: SQL; texts: string[] } {
  const texts: string[] = [];
  const run = (text: string): Promise<unknown[]> => {
    texts.push(text);
    return Promise.resolve(answer(text));
  };
  const tag = (strings: TemplateStringsArray): Promise<unknown[]> => run(strings.join("?"));
  const sql = Object.assign(tag, {
    unsafe: (text: string) => run(text),
    begin: (...args: unknown[]) => {
      const fn = args[args.length - 1] as (tx: unknown) => Promise<unknown>;
      return fn(sql);
    },
  });
  return { sql: sql as unknown as SQL, texts };
}

const histRow = (over: Partial<UsageHistoryStored>): UsageHistoryStored => ({
  source: "host-snapshot-daily",
  generation: "2026-11-10T00:00:00.000Z",
  provider: "anthropic",
  identity: "acct-a",
  day: "2026-10-09",
  model: null,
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

const LIVE = new Map([
  ["claude\u0000acct-a", "2026-11-03"],
  ["claude\u0000acct-b", "2026-11-03"],
]);

describe("loop 2 fix 1: default_project precedence", () => {
  test("the rollup applies the app default before the inferred window and app-day labels", async () => {
    const src = await Bun.file(new URL("../../src/gateway/projects-rollup-pg.ts", import.meta.url)).text();
    const start = src.indexOf("resolved_primary AS");
    const dflt = src.indexOf("lower(trim(ga.default_project))", start);
    const win = src.indexOf("wp.project", start);
    expect(dflt).toBeGreaterThan(start);
    expect(dflt).toBeLessThan(win);
    const base = src.indexOf("), base AS", start);
    expect(src.slice(base, src.indexOf("), top AS", base))).not.toContain("default_project");
  });
});

describe("loop 2 fix 2: hh: reconciliation accounting", () => {
  test("a source row whose cost is fully covered emits no phantom residual from other token categories", () => {
    const events = extractHistoricalHistoryEvents([histRow({ estCostUsd: 5 })], LIVE, {
      transcriptTotals: [
        { provider: "claude", identity: "swap", day: "2026-10-09", inputTokens: 0, outputTokens: 0, cacheReadTokens: 500_000, cacheWriteTokens: 0, estCostUsd: 5 },
      ],
    });
    expect(events.reduce((s, e) => s + (e.estCostUsd ?? 0), 0)).toBe(0);
    expect(events).toHaveLength(0);
  });

  test("pool coverage carries from the daily bucket to the model bucket", () => {
    const rows = [
      histRow({ identity: "acct-a", estCostUsd: 10, inputTokens: 10_000, outputTokens: 0 }),
      histRow({
        source: "host-snapshot-models", identity: "acct-b", day: null, model: "claude-sonnet-4-5-20250929",
        estCostUsd: 10, inputTokens: 10_000, outputTokens: 0, firstDay: "2026-10-01", lastDay: "2026-10-31",
      }),
    ];
    const events = extractHistoricalHistoryEvents(rows, LIVE, {
      transcriptTotals: [
        { provider: "claude", identity: "swap", day: "2026-10-09", inputTokens: 20_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 20 },
      ],
    });
    expect(events.reduce((s, e) => s + (e.estCostUsd ?? 0), 0)).toBeCloseTo(0, 6);
  });

  test("leftover pool coverage on one day never reduces hh:models spend on an unrelated day", () => {
    const rows = [
      histRow({ identity: "acct-a", day: "2026-10-09", estCostUsd: 10, inputTokens: 10_000, outputTokens: 0 }),
      histRow({
        source: "host-snapshot-models", identity: "acct-b", day: null, model: "claude-sonnet-4-5-20250929",
        estCostUsd: 10, inputTokens: 10_000, outputTokens: 0, firstDay: "2026-10-20", lastDay: "2026-10-20",
      }),
    ];
    const events = extractHistoricalHistoryEvents(rows, LIVE, {
      transcriptTotals: [
        { provider: "claude", identity: "swap", day: "2026-10-09", inputTokens: 20_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 20 },
      ],
    });
    const models = events.filter((e) => e.historicalKey?.startsWith("hh:models:"));
    expect(models.reduce((s, e) => s + (e.estCostUsd ?? 0), 0)).toBeCloseTo(10, 6);
  });

  test("the reconcile version is 6", () => {
    expect(HISTORICAL_HISTORY_RECONCILE_VERSION).toBe(6);
  });
});

describe("loop 2 fix 3: cutoff queries", () => {
  test("the pool cutoff reads a target stored as a JSONB string or object", async () => {
    const { sql, texts } = mockSql(() => []);
    await loadLivePoolCutoffs(sql, new Map(), 1000);
    const q = texts.find((t) => t.includes("JOIN gateway_apps"))!;
    expect(q).toContain("jsonb_typeof(a.target) = 'string'");
    expect(q).toContain("(a.target #>> '{}')::jsonb");
  });
});

describe("loop 2 fix 4: Claude metadata-only cwd", () => {
  test("a metadata-only line with an exact cwd sets the project of later usage lines", () => {
    const text = [
      JSON.stringify({ type: "summary", cwd: "/srv/old/acme/ergon" }),
      JSON.stringify({
        timestamp: "2026-10-10T10:00:00.000Z",
        requestId: "req-1",
        message: { id: "msg-1", model: "claude-sonnet-4-5-20250929", usage: { input_tokens: 100, output_tokens: 10 } },
      }),
    ].join("\n") + "\n";
    const events = extractHistoricalTranscriptEvents({ tool: "claude", identity: "acct-a", sessionId: "sess-1", projectKey: "_", text, knownProjects: ["acme/ergon"] });
    expect(events).toHaveLength(1);
    expect(events[0]!.project).toBe("acme/ergon");
  });

  test("the metadata version is bumped so unresolved files are scanned again", () => {
    expect(TRANSCRIPT_METADATA_VERSION).toBe(3);
  });
});

describe("loop 2 fix 5: diagnostics", () => {
  test("it reports post-rollup unattributed rows and archive coverage by month", async () => {
    const { sql, texts } = mockSql((t) => {
      if (t.includes("gateway_usage_projects_state")) return [{ zone: "UTC" }];
      if (t.includes("gateway_usage_projects_daily")) return [{ month: "2026-05", provider: "claude", identity: "acct-a", cost: 3, requests: 2, tokens: 90 }];
      if (t.includes("FROM ais_transcript_file") && t.includes("to_char")) return [{ month: "2026-04", tool: "claude", has_project: true, files: 4 }];
      if (t.includes("FROM ais_session_file")) return [{ month: "2026-04", tool: "codex", has_project: false, files: 1 }];
      return [];
    });
    const d = await readProjectsDiagnostics(sql, new Date("2026-12-10T00:00:00Z"));
    expect(d.postRollupUnattributed).toEqual([{ month: "2026-05", provider: "claude", identity: "acct-a", estCostUsd: 3, requests: 2, tokens: 90 }]);
    expect(d.postRollupUnattributedTotals).toEqual([{ month: "2026-05", estCostUsd: 3, requests: 2, tokens: 90 }]);
    expect(d.archiveCoverageByMonth.transcriptFiles).toEqual([{ month: "2026-04", tool: "claude", hasProject: true, files: 4 }]);
    expect(d.archiveCoverageByMonth.sessionFiles).toEqual([{ month: "2026-04", tool: "codex", hasProject: false, files: 1 }]);
    expect(texts.some((t) => t.includes("project = ''") && t.includes("zone ="))).toBe(true);
    expect(texts.some((t) => t.includes("project = ''") && t.includes("LIMIT"))).toBe(true);
  });
});
