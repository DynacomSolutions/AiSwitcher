import { describe, expect, test } from "bun:test";
import {
  extractHistoricalHistoryEvents,
  type HistoricalTranscriptTotal,
  type HistoricalUsageEvent,
  type UnpricedProjectDayTotal,
} from "../../src/gateway/historical-ingest.ts";
import { snapshotModelDayCheck } from "../../src/gateway/historical-ledger-pg.ts";
import type { UsageHistoryStored } from "../../src/gateway/types.ts";

// All data is synthetic.
const GEN = "2026-11-20T00:00:00.000Z";
const MODEL = "model-one";

const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 0, estCostUsd: 0 };
const modelRow = (identity: string, firstDay: string, lastDay: string, over: Partial<UsageHistoryStored> = {}, provider = "codex"): UsageHistoryStored => ({
  source: "host-snapshot-models", generation: GEN, provider, identity, day: null, model: MODEL,
  ...zero, inputTokens: 1_000_003, outputTokens: 250_007, cacheReadTokens: 5_000_011, cacheWriteTokens: 13, estCostUsd: 100.123456,
  firstDay, lastDay, zone: "UTC", importedAt: GEN, ...over,
});
const weightRow = (identity: string, day: string, weight: number, provider = "codex"): UsageHistoryStored => ({
  source: "host-snapshot-daily-tokens", generation: GEN, provider, identity, day, model: null,
  ...zero, inputTokens: weight, firstDay: day, lastDay: day, zone: "UTC", importedAt: GEN,
});
const days = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let ms = Date.parse(`${from}T00:00:00Z`); ms <= Date.parse(`${to}T00:00:00Z`); ms += 86_400_000) out.push(new Date(ms).toISOString().slice(0, 10));
  return out;
};
const sum = (events: HistoricalUsageEvent[], pick: (e: HistoricalUsageEvent) => number): number => events.reduce((s, e) => s + pick(e), 0);
const micros = (events: HistoricalUsageEvent[]): number => Math.round(sum(events, (e) => e.estCostUsd ?? 0) * 1e6);
const eventDays = (events: HistoricalUsageEvent[]): string[] => events.map((e) => e.ts.slice(0, 10)).sort();

describe("disjoint same-model history spans", () => {
  const a = modelRow("acct-a", "2026-08-01", "2026-08-03");
  const b = modelRow("acct-a", "2026-08-10", "2026-08-12");
  const weights = days("2026-08-01", "2026-08-15").map((d, i) => weightRow("acct-a", d, (i + 1) * 1000));
  const cutoff = new Map([["codex\u0000acct-a", "2026-11-18"]]);

  test("a weighted gap day between two spans gets no spend, and every counter is conserved", () => {
    const rows = [a, b, ...weights];
    const events = extractHistoricalHistoryEvents(rows, cutoff);
    const gap = days("2026-08-04", "2026-08-09").concat(days("2026-08-13", "2026-08-15"));
    for (const d of gap) expect(eventDays(events)).not.toContain(d);
    expect(eventDays(events)).toEqual([...days("2026-08-01", "2026-08-03"), ...days("2026-08-10", "2026-08-12")].sort());
    expect(sum(events, (e) => e.inputTokens)).toBe(2_000_006);
    expect(sum(events, (e) => e.outputTokens)).toBe(500_014);
    expect(sum(events, (e) => e.cacheReadTokens)).toBe(10_000_022);
    expect(sum(events, (e) => e.cacheWriteTokens)).toBe(26);
    expect(micros(events)).toBe(Math.round(2 * 100.123456 * 1e6));
    // Every emitted model day passes the publication guard.
    const covers = snapshotModelDayCheck(rows);
    for (const e of events) expect(covers("codex", "acct-a", MODEL, e.ts.slice(0, 10))).toBe(true);
    // Each span keeps its own spend.
    const first = events.filter((e) => e.ts < "2026-08-04");
    expect(sum(first, (e) => e.inputTokens)).toBe(1_000_003);
  });

  test("the old merged min/max range would have used the gap (regression guard for the weights fixture)", () => {
    const merged = modelRow("acct-a", "2026-08-01", "2026-08-12", { inputTokens: 2_000_006, outputTokens: 500_014, cacheReadTokens: 10_000_022, cacheWriteTokens: 26, estCostUsd: 200.246912 });
    const events = extractHistoricalHistoryEvents([merged, ...weights], cutoff);
    expect(eventDays(events)).toContain("2026-08-06");
  });

  test("adjacent and overlapping spans produce one event per supported day", () => {
    const adj = [modelRow("acct-a", "2026-08-01", "2026-08-05"), modelRow("acct-a", "2026-08-06", "2026-08-09"), modelRow("acct-a", "2026-08-08", "2026-08-10")];
    const events = extractHistoricalHistoryEvents([...adj, ...weights], cutoff);
    expect(eventDays(events)).toEqual(days("2026-08-01", "2026-08-10"));
    expect(sum(events, (e) => e.inputTokens)).toBe(3_000_009);
    expect(micros(events)).toBe(Math.round(3 * 100.123456 * 1e6));
  });

  test("a span with no weighted day keeps its spend on its own span date, never on a weighted day outside it", () => {
    const lone = modelRow("acct-a", "2026-07-01", "2026-07-03");
    const events = extractHistoricalHistoryEvents([lone, b, ...weights], cutoff);
    const loneEvents = events.filter((e) => e.ts < "2026-08-01");
    expect(loneEvents).toHaveLength(1);
    expect(loneEvents[0]!.ts.slice(0, 10)).toBe("2026-07-03");
    expect(sum(loneEvents, (e) => e.inputTokens)).toBe(1_000_003);
    expect(micros(loneEvents)).toBe(Math.round(100.123456 * 1e6));
    expect(eventDays(events.filter((e) => e.ts >= "2026-08-01"))).toEqual(days("2026-08-10", "2026-08-12"));
    expect(sum(events, (e) => e.cacheWriteTokens)).toBe(26);
    expect(micros(events)).toBe(Math.round(2 * 100.123456 * 1e6));
  });

  test("competing accounts never borrow each other's weighted days or spans", () => {
    const other = [modelRow("acct-b", "2026-08-04", "2026-08-06", { estCostUsd: 7.5 }), ...days("2026-08-01", "2026-08-15").map((d) => weightRow("acct-b", d, 5000))];
    const events = extractHistoricalHistoryEvents([a, b, ...weights, ...other], new Map([...cutoff, ["codex\u0000acct-b", "2026-11-18"]]));
    const mine = events.filter((e) => e.identity === "acct-a");
    const theirs = events.filter((e) => e.identity === "acct-b");
    expect(eventDays(mine)).toEqual([...days("2026-08-01", "2026-08-03"), ...days("2026-08-10", "2026-08-12")].sort());
    expect(eventDays(theirs)).toEqual(days("2026-08-04", "2026-08-06"));
    expect(micros(mine)).toBe(Math.round(2 * 100.123456 * 1e6));
    expect(micros(theirs)).toBe(7_500_000);
  });

  test("September cutoff: only weighted days before the cutoff and inside a span receive spend", () => {
    const sepA = modelRow("acct-a", "2026-08-28", "2026-08-30");
    const sepB = modelRow("acct-a", "2026-09-04", "2026-09-10");
    const w = days("2026-08-26", "2026-09-12").map((d) => weightRow("acct-a", d, 1000));
    const rows = [sepA, sepB, ...w];
    const events = extractHistoricalHistoryEvents(rows, new Map([["codex\u0000acct-a", "2026-09-08"]]));
    const covers = snapshotModelDayCheck(rows);
    for (const e of events) {
      const d = e.ts.slice(0, 10);
      expect(d < "2026-09-08").toBe(true);
      expect(covers("codex", "acct-a", MODEL, d)).toBe(true);
    }
    expect(eventDays(events)).toEqual([...days("2026-08-28", "2026-08-30"), ...days("2026-09-04", "2026-09-07")].sort());
    // The cutoff applies per interval: the first span lies wholly before it (kept in full) and the second keeps its own
    // pre-cutoff weight share (4 of 7 days inside it). The other span's weights never count for it.
    expect(Math.abs(sum(events, (e) => e.inputTokens) - Math.round(1_000_003 * (1 + 4 / 7)))).toBeLessThanOrEqual(4);
    expect(sum(events.filter((e) => e.ts < "2026-09-01"), (e) => e.inputTokens)).toBe(1_000_003);
  });

  test("a stored span set is never deleted: rows are only read, and zero-weight data still yields spend", () => {
    const snapshot = JSON.stringify([a, b, ...weights]);
    const rows = [a, b, ...weights];
    extractHistoricalHistoryEvents(rows, cutoff);
    expect(JSON.stringify(rows)).toBe(snapshot);
    const noWeights = extractHistoricalHistoryEvents([a, b], cutoff);
    expect(sum(noWeights, (e) => e.inputTokens)).toBe(2_000_006);
    expect(micros(noWeights)).toBe(Math.round(2 * 100.123456 * 1e6));
  });
});

describe("Bedrock project split on a fallback model date", () => {
  const evidence = (day: string, tokens: number, project: string): UnpricedProjectDayTotal => ({ identity: "acme-bedrock", day, project, tokens });
  const bedrockRows = (): UsageHistoryStored[] => [
    // The span lies wholly after the cutoff. Only the pre-cutoff weight on 2026-09-01 exists outside it.
    modelRow("acme-bedrock", "2026-09-15", "2026-09-20", { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 12.5 }, "bedrock"),
    weightRow("acme-bedrock", "2026-09-01", 1000, "bedrock"),
    weightRow("acme-bedrock", "2026-09-16", 1000, "bedrock"),
  ];
  const cut = new Map([["bedrock\u0000acme-bedrock", "2026-09-10"]]);

  test("a merged incomplete interval keeps every token and cost regardless of source order", () => {
    const day = "2026-09-09";
    const model = modelRow("acme-bedrock", day, day, {
      inputTokens: 70, outputTokens: 30, cacheReadTokens: 5, cacheWriteTokens: 7, estCostUsd: 2.75,
    }, "bedrock");
    const rows = [model, { ...model, firstDay: null }, weightRow("acme-bedrock", day, 200, "bedrock")];
    const original = extractHistoricalHistoryEvents(rows, cut);
    expect(original).toHaveLength(1);
    expect(original[0]).toMatchObject({
      project: null, inputTokens: 140, outputTokens: 60, cacheReadTokens: 10, cacheWriteTokens: 14, estCostUsd: 5.5,
    });
    for (const source of [rows, [...rows].reverse()]) {
      const rejected: string[][] = [];
      const preview = extractHistoricalHistoryEvents(source, cut, {
        unpricedProjectDays: [evidence(day, 200, "acme-org/acme-app")],
        onUnsupportedBedrockDay: (identity, date) => rejected.push([identity, date]),
      });
      expect(preview).toEqual(original);
      expect(rejected).toEqual([["acme-bedrock", day]]);
    }
  });

  test("a span wholly after the cutoff emits nothing and guesses no pre-cutoff anchor", () => {
    expect(extractHistoricalHistoryEvents(bedrockRows(), cut)).toEqual([]);
  });

  test("spend stays on one fallback date and project evidence for that date is not applied", () => {
    // The span straddles the cutoff and holds no weighted day, so only its date share is known: the date is a fallback.
    const rows = [
      modelRow("acme-bedrock", "2026-09-08", "2026-09-12", { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 12.5 }, "bedrock"),
      weightRow("acme-bedrock", "2026-09-01", 1000, "bedrock"),
    ];
    const plain = extractHistoricalHistoryEvents(rows, cut);
    expect(plain).toHaveLength(1);
    const fallbackDay = plain[0]!.ts.slice(0, 10);
    expect(fallbackDay < "2026-09-10").toBe(true);
    const tokens = plain[0]!.inputTokens + plain[0]!.outputTokens;
    const split = extractHistoricalHistoryEvents(rows, cut, {
      unpricedProjectDays: [evidence(fallbackDay, tokens, "acme-org/acme-app")],
    });
    // The evidence matches the scaled day exactly, so only the unsupported date blocks the split.
    expect(split).toHaveLength(1);
    expect(split[0]!.project).toBeNull();
    expect(split[0]!.inputTokens + split[0]!.outputTokens).toBe(tokens);
    expect(micros(split)).toBe(micros(plain));
  });

  test("a supported span day still takes the project split", () => {
    const rows = [
      modelRow("acme-bedrock", "2026-09-01", "2026-09-03", { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 12.5 }, "bedrock"),
      weightRow("acme-bedrock", "2026-09-02", 1000, "bedrock"),
    ];
    const split = extractHistoricalHistoryEvents(rows, cut, {
      unpricedProjectDays: [evidence("2026-09-02", 1500, "acme-org/acme-app")],
    });
    expect(split).toHaveLength(1);
    expect(split[0]!.project).toBe("acme-org/acme-app");
  });

  test("a span date inside the span but without any weighted day inside it is still unsupported", () => {
    const rows = [
      modelRow("acme-bedrock", "2026-09-01", "2026-09-01", { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 12.5 }, "bedrock"),
      weightRow("acme-bedrock", "2026-09-05", 1000, "bedrock"),
    ];
    const plain = extractHistoricalHistoryEvents(rows, cut);
    expect(plain).toHaveLength(1);
    expect(plain[0]!.ts.slice(0, 10)).toBe("2026-09-01");
    expect(plain[0]!.inputTokens + plain[0]!.outputTokens).toBe(1500);
    const split = extractHistoricalHistoryEvents(rows, cut, {
      unpricedProjectDays: [evidence("2026-09-01", 1500, "acme-org/acme-app")],
    });
    expect(split).toHaveLength(1);
    expect(split[0]!.project).toBeNull();
  });

  test("a blocked non-Bedrock account day does not block the same account name and day on Bedrock", () => {
    const rows = [
      modelRow("acme-bedrock", "2026-09-01", "2026-09-03", { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 12.5 }, "bedrock"),
      weightRow("acme-bedrock", "2026-09-02", 1000, "bedrock"),
      // Codex model span on the same identity and day with no weighted day inside it: its anchor is unsupported.
      modelRow("acme-bedrock", "2026-09-02", "2026-09-02", {}, "codex"),
    ];
    const split = extractHistoricalHistoryEvents(rows, new Map([["bedrock\u0000acme-bedrock", "2026-09-10"], ["codex\u0000acme-bedrock", "2026-09-10"]]), {
      unpricedProjectDays: [evidence("2026-09-02", 1500, "acme-org/acme-app")],
    });
    const bedrock = split.filter((e) => e.provider === "bedrock");
    expect(bedrock).toHaveLength(1);
    expect(bedrock[0]!.project).toBe("acme-org/acme-app");
    expect(split.filter((e) => e.provider === "codex").every((e) => e.project === null)).toBe(true);
  });
});

describe("alias rows, cutoff per interval, covered collisions and pool ties", () => {
  const MODEL_Z = "glm-synthetic";
  const zrow = (provider: string, first: string, last: string, cost: number): UsageHistoryStored =>
    modelRow("acct-z", first, last, { model: MODEL_Z, estCostUsd: cost }, provider);
  const everyDay = days("2026-08-01", "2026-09-20").map((d) => weightRow("acct-z", d, 10, "zai"));

  test("disjoint spans stored under two raw aliases both survive the alias dedupe", () => {
    const rows = [zrow("zai", "2026-08-01", "2026-08-03", 100), zrow("z-ai", "2026-09-15", "2026-09-20", 100)];
    const events = extractHistoricalHistoryEvents(rows, new Map());
    expect(sum(events, (e) => e.inputTokens)).toBe(2_000_006);
    expect(micros(events)).toBe(200_000_000);
  });

  test("an exact duplicate under the other alias is still dropped", () => {
    const rows = [zrow("zai", "2026-08-01", "2026-08-03", 100), zrow("z-ai", "2026-08-01", "2026-08-03", 100)];
    const events = extractHistoricalHistoryEvents(rows, new Map());
    expect(sum(events, (e) => e.inputTokens)).toBe(1_000_003);
    expect(micros(events)).toBe(100_000_000);
  });

  test("cutoff keeps the whole pre-cutoff span and none of the wholly post-cutoff span", () => {
    const rows = [zrow("zai", "2026-08-01", "2026-08-03", 100), zrow("z-ai", "2026-09-15", "2026-09-20", 100.5), ...everyDay];
    const events = extractHistoricalHistoryEvents(rows, new Map([["zai\u0000acct-z", "2026-09-10"]]));
    expect(micros(events)).toBe(100_000_000);
    expect(sum(events, (e) => e.inputTokens)).toBe(1_000_003);
    expect(eventDays(events)).toEqual(days("2026-08-01", "2026-08-03"));
  });

  test("adjacent aliases retain their own costs across the live cutoff", () => {
    const rows = [zrow("zai", "2026-09-09", "2026-09-09", 10), zrow("z-ai", "2026-09-10", "2026-09-10", 90), ...everyDay];
    const events = extractHistoricalHistoryEvents(rows, new Map([["zai\u0000acct-z", "2026-09-10"]]));
    expect(events.map(e => [e.ts.slice(0, 10), e.estCostUsd])).toEqual([["2026-09-09", 10]]);
  });

  test("distinct sub-micro costs are not duplicate alias records", () => {
    const rows = [zrow("zai", "2026-09-09", "2026-09-09", 1e-7), zrow("z-ai", "2026-09-09", "2026-09-09", 2e-7)];
    const events = extractHistoricalHistoryEvents(rows, new Map());
    expect(events.map(e => e.estCostUsd)).toEqual([3e-7]);
    expect(events[0]!.inputTokens).toBe(2_000_006);
  });

  test("a straddling span keeps only its own pre-cutoff share, apart from other spans of the model", () => {
    const rows = [zrow("zai", "2026-08-01", "2026-08-03", 100), zrow("zai", "2026-09-08", "2026-09-11", 40), ...everyDay];
    const events = extractHistoricalHistoryEvents(rows, new Map([["zai\u0000acct-z", "2026-09-10"]]));
    expect(micros(events)).toBe(120_000_000);
    expect(eventDays(events).filter((d) => d >= "2026-09-01")).toEqual(["2026-09-08", "2026-09-09"]);
  });

  test("a model without a list price keeps both stored cost and unpriced tokens on a shared day", () => {
    const day = "2026-09-09";
    const rows = [zrow("zai", day, day, 42), zrow("z-ai", day, day, 0)];
    const events = extractHistoricalHistoryEvents(rows, new Map());
    expect(events.map(e => e.estCostUsd)).toEqual([42, null]);
    expect(events[1]!.historicalKey).toBe(events[0]!.historicalKey + ":unpriced");
    expect(sum(events, e => e.inputTokens)).toBe(2_000_006);
  });

  test("a covered zero and an unpriced span on one model date never reprice the covered tokens", () => {
    const pricedModel = "gpt-5";
    const base = { model: pricedModel, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    // Two half-open rows share one anchor date: A carries a cost that a transcript covers fully, B carries no cost at all.
    const a = modelRow("acct-a", "2026-09-05", "", { ...base, estCostUsd: 3 });
    const b = modelRow("acct-a", "", "2026-09-05", { ...base, estCostUsd: 0 });
    const deduction: HistoricalTranscriptTotal = { ...zero, provider: "codex", identity: "acct-a", day: "2026-09-05", estCostUsd: 3 };
    const events = extractHistoricalHistoryEvents([a, b], new Map(), { transcriptTotals: [deduction] });
    expect(events).toHaveLength(1);
    expect(events[0]!.inputTokens).toBe(2_000_000);
    const one = extractHistoricalHistoryEvents([b], new Map());
    expect(one).toHaveLength(1);
    // Only B's own tokens are priced: the covered tokens of A add no phantom USD and B's price is kept.
    expect(one[0]!.estCostUsd!).toBeGreaterThan(0);
    expect(events[0]!.estCostUsd!).toBeCloseTo(one[0]!.estCostUsd!, 9);
  });

  test("an indivisible pool residual goes by a fixed key, not by input order", () => {
    const rowsFor = (ids: string[]): UsageHistoryStored[] =>
      ids.flatMap((id) => [
        { ...weightRow(id, "2026-09-01", 1), source: "host-snapshot-daily", estCostUsd: 1, inputTokens: 1, outputTokens: 0, model: "gpt-5" } as UsageHistoryStored,
      ]);
    const tr: HistoricalTranscriptTotal[] = [{ ...zero, provider: "codex", identity: "swap", day: "2026-09-01", inputTokens: 1, estCostUsd: 0 }];
    const run = (ids: string[]) => {
      const events = extractHistoricalHistoryEvents(rowsFor(ids), new Map(), { transcriptTotals: tr });
      return Object.fromEntries(events.map((e) => [e.identity, e.inputTokens]));
    };
    const fwd = run(["acct-a", "acct-b", "acct-c"]);
    const rev = run(["acct-c", "acct-b", "acct-a"]);
    expect(fwd).toEqual(rev);
    // Three accounts of one token each lose one token in total.
    expect(Object.values(fwd).reduce((s, v) => s + v, 0)).toBe(2);
  });
});

describe("scaling disjoint spans of one model once", () => {
  const unit = (first: string, last: string): UsageHistoryStored =>
    modelRow("acct-a", first, last, { inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1, estCostUsd: 1 });
  const cut = new Map([["codex\u0000acct-a", "2026-09-10"]]);

  test("one-token spans keep the rounded aggregate of their exact fractional shares", () => {
    // Span A lies wholly before the cutoff (share 1), span B straddles it with half its weight before (share 1/2),
    // span C lies wholly after it (share 0). Exact aggregate: 1.5 per counter, so 2 tokens and 1.5 dollars.
    const rows = [
      unit("2026-09-01", "2026-09-01"), unit("2026-09-05", "2026-09-12"), unit("2026-09-20", "2026-09-21"),
      weightRow("acct-a", "2026-09-01", 1), weightRow("acct-a", "2026-09-05", 1), weightRow("acct-a", "2026-09-10", 1), weightRow("acct-a", "2026-09-20", 5),
    ];
    const events = extractHistoricalHistoryEvents(rows, cut);
    expect(sum(events, (e) => e.inputTokens)).toBe(2);
    expect(sum(events, (e) => e.outputTokens)).toBe(2);
    expect(sum(events, (e) => e.cacheReadTokens)).toBe(2);
    expect(sum(events, (e) => e.cacheWriteTokens)).toBe(2);
    expect(micros(events)).toBe(1_500_000);
    expect(eventDays(events)).toEqual(["2026-09-01", "2026-09-05"]);
  });

  test("fractional dollars are apportioned over the spans without losing a micro-dollar", () => {
    const rows = [
      modelRow("acct-a", "2026-09-01", "2026-09-01", { estCostUsd: 1.000003 }),
      modelRow("acct-a", "2026-09-05", "2026-09-05", { estCostUsd: 0.5 }),
      modelRow("acct-a", "2026-09-08", "2026-09-11", { estCostUsd: 2.000001 }),
      weightRow("acct-a", "2026-09-01", 1), weightRow("acct-a", "2026-09-05", 1),
      ...["2026-09-08", "2026-09-09", "2026-09-10", "2026-09-11"].map((d) => weightRow("acct-a", d, 1)),
    ];
    const events = extractHistoricalHistoryEvents(rows, cut);
    // Third span: 2 of its 4 weighted days precede the cutoff.
    expect(sum(events, (e) => e.estCostUsd ?? 0)).toBeCloseTo(1.000003 + 0.5 + 2.000001 * 0.5, 9);
    expect(sum(events, (e) => e.inputTokens)).toBe(Math.round(2_500_007.5));
  });

  test("half-open rows never join into one fabricated full interval", () => {
    const first = modelRow("acct-a", "2026-09-01", "", { estCostUsd: 1 });
    const last = modelRow("acct-a", "", "2026-09-05", { estCostUsd: 1 });
    const weightsAll = days("2026-09-01", "2026-09-09").map((d) => weightRow("acct-a", d, 1));
    const events = extractHistoricalHistoryEvents([first, last, ...weightsAll], cut);
    // Two separate partial items: totals conserved, never a merged 1..5 Sep interval spreading only inside it.
    expect(micros(events)).toBe(2_000_000);
    expect(sum(events, (e) => e.inputTokens)).toBe(2_000_006);
  });
});

describe("explicit model cost survives scaling, weighting and deduction", () => {
  const PRICED = "gpt-5";
  const one = (model: string, day: string, cost: number): UsageHistoryStored =>
    modelRow("acct-a", day, day, { model, inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1, estCostUsd: cost });
  const w = (day: string): UsageHistoryStored => weightRow("acct-a", day, 4);
  const noCut = new Map<string, string>();
  const costs = (events: HistoricalUsageEvent[]): (number | null)[] => events.map((e) => e.estCostUsd);

  for (const model of [MODEL, PRICED]) {
    for (const [a, b] of [[0.0000004, 0.0000004], [0.000001, 0.000001], [0.0000015, 0.0000015]] as const) {
      test(`${model}: spans costing ${a} and ${b} keep their exact aggregate on each day`, () => {
        const events = extractHistoricalHistoryEvents([one(model, "2026-09-01", a), one(model, "2026-09-05", b), w("2026-09-01"), w("2026-09-05")], noCut)
          .sort((x, y) => x.ts.localeCompare(y.ts));
        expect(events).toHaveLength(2);
        const got = costs(events);
        expect(got.every((c) => c !== null && c > 0)).toBe(true);
        expect(got[0]! + got[1]!).toBeCloseTo(a + b, 15);
        expect(got[0]!).toBeCloseTo(a, 15);
        expect(got[1]!).toBeCloseTo(b, 15);
      });
    }
  }

  test("a priced model with a tiny explicit cost is never repriced from its tokens", () => {
    const events = extractHistoricalHistoryEvents([one(PRICED, "2026-09-01", 0.0000004), w("2026-09-01")], noCut);
    expect(events).toHaveLength(1);
    expect(events[0]!.estCostUsd).toBeCloseTo(0.0000004, 15);
  });

  test("a cost-only span with no tokens emits its sub-micro cost on its weighted day", () => {
    const row = modelRow("acct-a", "2026-09-01", "2026-09-01", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.0000003 });
    const events = extractHistoricalHistoryEvents([row, w("2026-09-01")], noCut);
    expect(events).toHaveLength(1);
    expect(events[0]!.estCostUsd).toBeCloseTo(0.0000003, 15);
  });

  test("a sub-micro cost spreads over weighted days and adds up exactly", () => {
    const row = modelRow("acct-a", "2026-09-01", "2026-09-02", { inputTokens: 2, outputTokens: 2, cacheReadTokens: 2, cacheWriteTokens: 2, estCostUsd: 0.0000009 });
    const events = extractHistoricalHistoryEvents([row, weightRow("acct-a", "2026-09-01", 1), weightRow("acct-a", "2026-09-02", 3)], noCut)
      .sort((x, y) => x.ts.localeCompare(y.ts));
    expect(events.map((e) => e.estCostUsd!)[0]).toBeCloseTo(0.000000225, 15);
    expect(events.map((e) => e.estCostUsd!)[1]).toBeCloseTo(0.000000675, 15);
  });

  test("deduction conserves each token counter at aggregate level across spans", () => {
    const rows = [one(MODEL, "2026-09-01", 1), one(MODEL, "2026-09-05", 1), w("2026-09-01"), w("2026-09-05")];
    const events = extractHistoricalHistoryEvents(rows, noCut, {
      transcriptTotals: [{ provider: "codex", identity: "acct-a", day: "2026-09-01", inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1, estCostUsd: 1 }],
    });
    expect(sum(events, (e) => e.inputTokens)).toBe(1);
    expect(sum(events, (e) => e.outputTokens)).toBe(1);
    expect(sum(events, (e) => e.cacheReadTokens)).toBe(1);
    expect(sum(events, (e) => e.cacheWriteTokens)).toBe(1);
    expect(sum(events, (e) => e.estCostUsd ?? 0)).toBeCloseTo(1, 12);
  });

  test("a fully deducted cost still emits an exact covered zero", () => {
    const events = extractHistoricalHistoryEvents([one(PRICED, "2026-09-01", 1), w("2026-09-01")], noCut, {
      transcriptTotals: [{ provider: "codex", identity: "acct-a", day: "2026-09-01", inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1, estCostUsd: 1, pricedInputTokens: 1, pricedOutputTokens: 1, pricedCacheReadTokens: 1, pricedCacheWriteTokens: 1 }],
    });
    for (const e of events) expect(e.estCostUsd).toBe(0);
  });
});

describe("fully deducted model cost is exact zero, partial residual is kept", () => {
  const day = "2026-09-01";
  const noCut = new Map<string, string>();
  const tr = (identity: string, estCostUsd: number, over: Partial<HistoricalTranscriptTotal> = {}): HistoricalTranscriptTotal => ({
    ...zero, provider: "codex", identity, day, estCostUsd, ...over,
  });
  const run = (cost: number, transcript: HistoricalTranscriptTotal, model = "gpt-5", id = "acct") =>
    extractHistoricalHistoryEvents([modelRow(id, day, day, { model, estCostUsd: cost }), weightRow(id, day, 1)], noCut, { transcriptTotals: [transcript] });

  for (const model of ["gpt-5", MODEL]) {
    test(`${model}: a sub-micro cost equal to the transcript cost never reprices`, () => {
      const events = run(4e-7, tr("acct", 4e-7), model);
      expect(events.length).toBeGreaterThan(0);
      for (const e of events) expect(e.estCostUsd).toBe(0);
    });
  }

  test("a positive cost fully deducted by a larger transcript cost is an exact zero", () => {
    for (const e of run(1, tr("acct", 3))) expect(e.estCostUsd).toBe(0);
  });

  test("float noise on an equal deduction is still exact zero", () => {
    for (const e of run(0.1 + 0.2, tr("acct", 0.3))) expect(e.estCostUsd).toBe(0);
  });

  test("a partial residual under a micro-dollar is kept unrepriced", () => {
    const events = run(2e-6, tr("acct", 1.5e-6));
    expect(events).toHaveLength(1);
    expect(events[0]!.estCostUsd!).toBeCloseTo(5e-7, 15);
    expect(run(1, tr("acct", 1 - 1e-10))[0]!.estCostUsd).toBeCloseTo(1e-10, 15);
    const half = run(1, tr("acct", 0.5));
    expect(half[0]!.estCostUsd!).toBeCloseTo(0.5, 12);
  });

  test("the pool path zeroes a fully deducted sub-micro cost and keeps a partial residual", () => {
    for (const pool of ["swap", "acme-pool"]) {
      for (const e of run(4e-7, tr(pool, 4e-7))) expect(e.estCostUsd).toBe(0);
      const partial = run(2e-6, tr(pool, 1.5e-6));
      expect(partial).toHaveLength(1);
      expect(partial[0]!.estCostUsd!).toBeCloseTo(5e-7, 15);
    }
  });

  test("the pool path conserves each counter and the cost over split spans", () => {
    const one = (d: string): UsageHistoryStored =>
      modelRow("acct-a", d, d, { model: "gpt-5", inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1, estCostUsd: 1 });
    const rows = [one("2026-09-01"), one("2026-09-05"), weightRow("acct-a", "2026-09-01", 4), weightRow("acct-a", "2026-09-05", 4)];
    // Two one-token spans, half of the first day deducted by the pool: per-item rounding would give 0 or 2 tokens.
    const events = extractHistoricalHistoryEvents(rows, noCut, {
      transcriptTotals: [{ ...zero, provider: "codex" as const, identity: "swap", day: "2026-09-01", inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1, estCostUsd: 1 }],
    });
    expect(sum(events, (e) => e.inputTokens)).toBe(1);
    expect(sum(events, (e) => e.outputTokens)).toBe(1);
    expect(sum(events, (e) => e.cacheReadTokens)).toBe(1);
    expect(sum(events, (e) => e.cacheWriteTokens)).toBe(1);
    expect(sum(events, (e) => e.estCostUsd ?? 0)).toBeCloseTo(1, 12);
  });
});

describe("Bedrock split keeps subnanodollar cost", () => {
  const day = "2026-09-01";
  const split = (cost: number, evidence: { tokens: number; project: string }[]) => {
    const rows = [
      modelRow("acct", day, day, { ...zero, inputTokens: 10, estCostUsd: cost }, "bedrock"),
      weightRow("acct", day, 1, "bedrock"),
    ];
    return extractHistoricalHistoryEvents(rows, new Map(), { unpricedProjectDays: evidence.map((e) => ({ identity: "acct", day, ...e })) });
  };

  test("mixed named and blank shares add up to the exact stored cost", () => {
    for (const cost of [1.234567890123, 4e-7, 5.1568928]) {
      const events = split(cost, [{ tokens: 7, project: "acme/widget" }, { tokens: 3, project: "" }]);
      expect(events.map((e) => e.project ?? "")).toEqual(["", "acme/widget"]);
      expect(sum(events, (e) => e.inputTokens)).toBe(10);
      expect(sum(events, (e) => e.estCostUsd ?? 0)).toBeCloseTo(cost, 14);
      const named = events.find((e) => e.project === "acme/widget")!;
      expect(named.estCostUsd!).toBeCloseTo(cost * 0.7, 14);
    }
  });

  test("the cost is not truncated to a nanodollar", () => {
    const events = split(1.234567890123, [{ tokens: 5, project: "a/x" }, { tokens: 5, project: "b/y" }]);
    expect(sum(events, (e) => e.estCostUsd ?? 0)).not.toBe(1.23456789);
    expect(sum(events, (e) => e.estCostUsd ?? 0)).toBeCloseTo(1.234567890123, 14);
  });
});
