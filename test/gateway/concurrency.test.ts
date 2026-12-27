import { describe, expect, test } from "bun:test";
import {
  computePeakConcurrencySeries,
  mergeSessionRequestIntervals,
  noSessionIntervalKey,
  parseConcurrencyParams,
  SESSION_INTERVAL_IDLE_CAP_MS,
  type SessionActivityInterval,
} from "../../src/gateway/concurrency.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { PgGatewayStore } from "../../src/gateway/pg-store.ts";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { createApp } from "../../src/server/app.ts";
import { loadGatewayConcurrency, mapGatewayConcurrency } from "../../src/gateway/usage-view.ts";

const NOW = new Date("2026-12-27T06:35:00.000Z");

describe("parseConcurrencyParams", () => {
  test("defaults to 24h and 1h aligned to UTC bucket boundary", () => {
    const res = parseConcurrencyParams(undefined, undefined, NOW);
    expect(typeof res).toBe("object");
    if (typeof res === "string") return;
    expect(res.range).toBe("24h");
    expect(res.granularity).toBe("1h");
    expect(res.until.toISOString()).toBe("2026-12-27T07:00:00.000Z");
    expect(res.since.toISOString()).toBe("2026-12-26T07:00:00.000Z");
    expect(res.bucketMs).toBe(3600_000);
  });

  test("picks default granularity for each range", () => {
    const r7 = parseConcurrencyParams("7d", undefined, NOW);
    expect(typeof r7 !== "string" && r7.granularity).toBe("1h");
    const r30 = parseConcurrencyParams("30d", undefined, NOW);
    expect(typeof r30 !== "string" && r30.granularity).toBe("1d");
  });

  test("rejects invalid range, granularity, and incompatible combinations", () => {
    expect(typeof parseConcurrencyParams("90d", undefined, NOW)).toBe("string");
    expect(typeof parseConcurrencyParams("24h", "5m", NOW)).toBe("string");
    expect(typeof parseConcurrencyParams("24h", "1d", NOW)).toBe("string");
    expect(typeof parseConcurrencyParams("30d", "15m", NOW)).toBe("string");
    expect(typeof parseConcurrencyParams("7d", "15m", NOW)).toBe("string");
  });
});

describe("computePeakConcurrencySeries", () => {
  test("returns zero-filled buckets when there are no intervals", () => {
    const parsed = parseConcurrencyParams("24h", "1h", NOW);
    if (typeof parsed === "string") throw new Error(parsed);
    const out = computePeakConcurrencySeries([], parsed);
    expect(out.buckets).toHaveLength(24);
    expect(out.rangePeak).toBe(0);
    expect(out.rangePeakAt).toBeNull();
    expect(out.averagePeak).toBe(0);
    expect(out.totalSessions).toBe(0);
    expect(out.buckets.every((b) => b.peak === 0 && b.sessions === 0)).toBe(true);
  });

  test("computes exact overlapping peak across buckets via sweep-line", () => {
    const parsed = parseConcurrencyParams("24h", "1h", NOW);
    if (typeof parsed === "string") throw new Error(parsed);

    const t = (hhmm: string) => Date.parse(`2026-12-26T${hhmm}:00.000Z`);
    const intervals: SessionActivityInterval[] = [
      // Long-running session spanning 10:10 -> 13:40
      { sessionKey: "s1", startMs: t("10:10"), endMs: t("13:40") },
      // Overlaps s1 from 10:30 -> 11:20
      { sessionKey: "s2", startMs: t("10:30"), endMs: t("11:20") },
      // Overlaps s1 and s2 from 10:45 -> 10:55 => peak 3 in 10:00 bucket
      { sessionKey: "s3", startMs: t("10:45"), endMs: t("10:55") },
      // Back-to-back with s3: starts at exact end time 10:55 -> 11:15 => peak must stay 3, not 4
      { sessionKey: "s4", startMs: t("10:55"), endMs: t("11:15") },
      // Single-request instant at 12:15 (overlaps s1 => peak 2 in 12:00 bucket)
      { sessionKey: "s5", startMs: t("12:15"), endMs: t("12:15") },
    ];

    const out = computePeakConcurrencySeries(intervals, parsed);
    const byHour = new Map(out.buckets.map((b) => [b.ts, b]));

    expect(byHour.get("2026-12-26T09:00:00.000Z")?.peak).toBe(0);
    expect(byHour.get("2026-12-26T10:00:00.000Z")?.peak).toBe(3);
    expect(byHour.get("2026-12-26T10:00:00.000Z")?.sessions).toBe(4);
    expect(byHour.get("2026-12-26T11:00:00.000Z")?.peak).toBe(3);
    expect(byHour.get("2026-12-26T11:00:00.000Z")?.sessions).toBe(3);
    expect(byHour.get("2026-12-26T12:00:00.000Z")?.peak).toBe(2);
    expect(byHour.get("2026-12-26T12:00:00.000Z")?.sessions).toBe(2);
    expect(byHour.get("2026-12-26T13:00:00.000Z")?.peak).toBe(1);
    expect(byHour.get("2026-12-26T14:00:00.000Z")?.peak).toBe(0);

    expect(out.rangePeak).toBe(3);
    expect(out.rangePeakAt).toBe("2026-12-26T10:00:00.000Z");
    expect(out.totalSessions).toBe(5);
    expect(out.averagePeak).toBe(Math.round(((3 + 3 + 2 + 1) / 24) * 10) / 10);
  });

  test("folds live running count into latest bucket only when higher", () => {
    const parsed = parseConcurrencyParams("24h", "1h", NOW);
    if (typeof parsed === "string") throw new Error(parsed);
    const out = computePeakConcurrencySeries([], parsed, { currentLiveRunning: 4 });
    const last = out.buckets[out.buckets.length - 1]!;
    expect(last.peak).toBe(4);
    expect(out.rangePeak).toBe(4);
    expect(out.rangePeakAt).toBe(last.ts);
  });

  test("excludes uncovered and partially uncovered buckets when truncated so summaries have no false zeros", () => {
    const parsed = parseConcurrencyParams("24h", "1h", NOW);
    if (typeof parsed === "string") throw new Error(parsed);
    // coveredFrom is 2026-12-27T04:15:00.000Z => only buckets starting at 05:00 and 06:00 are fully covered.
    const t = (iso: string) => Date.parse(iso);
    const intervals: SessionActivityInterval[] = [
      { sessionKey: "s1", startMs: t("2026-12-27T05:00:00.000Z"), endMs: t("2026-12-27T06:30:00.000Z") },
      { sessionKey: "s2", startMs: t("2026-12-27T05:10:00.000Z"), endMs: t("2026-12-27T05:40:00.000Z") },
      { sessionKey: "s3", startMs: t("2026-12-27T06:05:00.000Z"), endMs: t("2026-12-27T06:25:00.000Z") },
      { sessionKey: "s4", startMs: t("2026-12-27T06:10:00.000Z"), endMs: t("2026-12-27T06:20:00.000Z") },
    ];
    const out = computePeakConcurrencySeries(intervals, parsed, {
      truncated: true,
      coveredFrom: "2026-12-27T04:15:00.000Z",
    });
    expect(out.truncated).toBe(true);
    expect(out.coveredFrom).toBe("2026-12-27T04:15:00.000Z");
    expect(out.buckets.map((b) => b.ts)).toEqual([
      "2026-12-27T05:00:00.000Z",
      "2026-12-27T06:00:00.000Z",
    ]);
    // 05:00 peak is 2, 06:00 peak is 3 => average must be 2.5, NOT diluted by 22 uncovered zeros.
    expect(out.rangePeak).toBe(3);
    expect(out.averagePeak).toBe(2.5);
  });
});

describe("post-clipEnd interval parity", () => {
  test("MemoryGatewayStore discards requests after clipEnd", async () => {
    const store = new MemoryGatewayStore();
    const clipEnd = new Date("2026-12-27T06:35:00.000Z");
    await store.appendUsage([
      {
        ts: "2026-12-27T06:30:00.000Z",
        app: "t3-claude",
        provider: "claude",
        identity: "acct-a",
        sessionKey: "valid",
        model: "claude-sonnet-4",
        routeKind: "model",
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estCostUsd: 0.001,
        status: "ok",
        httpStatus: 200,
        latencyMs: 500,
        streamed: true,
      },
      {
        // Strictly after clipEnd, before bucket `until` (07:00).
        ts: "2026-12-27T06:40:00.000Z",
        app: "t3-claude",
        provider: "claude",
        identity: "acct-a",
        sessionKey: "future",
        model: "claude-sonnet-4",
        routeKind: "model",
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estCostUsd: 0.001,
        status: "ok",
        httpStatus: 200,
        latencyMs: 500,
        streamed: true,
      },
    ]);
    const res = await store.sessionActivityIntervals(
      new Date("2026-12-26T07:00:00.000Z"),
      new Date("2026-12-27T07:00:00.000Z"),
      { clipEnd },
    );
    expect(res.intervals.map((i) => i.sessionKey)).toEqual(["claude\u0000valid"]);
  });

  test("PgGatewayStore filters ts <= clipEnd in SQL and discards any reversed intervals", async () => {
    let capturedSql = "";
    const fakeTx = Object.assign(
      async (strings: TemplateStringsArray, ..._values: unknown[]) => {
        capturedSql = strings.join("?");
        return [
          {
            provider: "claude",
            session_key: "reversed",
            first_ts: "2026-12-27T06:40:00.000Z",
            last_ts: "2026-12-27T06:35:00.000Z",
          },
          {
            provider: "claude",
            session_key: "valid",
            first_ts: "2026-12-27T06:30:00.000Z",
            last_ts: "2026-12-27T06:35:00.000Z",
          },
        ];
      },
      { unsafe: async () => [] },
    );
    const fakeSql = {
      begin: async (fn: (tx: typeof fakeTx) => Promise<unknown>) => fn(fakeTx),
    };
    const pgStore = new PgGatewayStore("", { sql: fakeSql as never });
    const res = await pgStore.sessionActivityIntervals(
      new Date("2026-12-26T07:00:00.000Z"),
      new Date("2026-12-27T07:00:00.000Z"),
      { clipEnd: new Date("2026-12-27T06:35:00.000Z") },
    );
    expect(capturedSql).toContain("AND ts <= ?::timestamptz");
    expect(capturedSql).toContain("MIN(start_ts) <= MAX(end_ts)");
    expect(res.intervals.map((i) => i.sessionKey)).toEqual(["claude\u0000valid"]);
  });
});

describe("mergeSessionRequestIntervals", () => {
  test("splits idle gaps longer than AGENT_ACTIVE_WINDOW_MS and keeps continuous bursts merged", () => {
    const t = (iso: string) => Date.parse(iso);
    const sinceMs = t("2026-12-26T00:00:00.000Z");
    const untilMs = t("2026-12-27T00:00:00.000Z");
    const res = mergeSessionRequestIntervals(
      [
        // Two requests 6 minutes apart => merged (active windows overlap).
        { sessionKey: "s1", tsMs: t("2026-12-26T10:00:00.000Z"), latencyMs: 2_000 },
        { sessionKey: "s1", tsMs: t("2026-12-26T10:06:00.000Z"), latencyMs: 1_000 },
        // Gap of 40 minutes => new separate island.
        { sessionKey: "s1", tsMs: t("2026-12-26T10:46:00.000Z"), latencyMs: 5_000 },
      ],
      { sinceMs, untilMs },
    );
    expect(res.truncated).toBe(false);
    expect(res.coveredFrom).toBeNull();
    // Sorted newest first.
    expect(res.intervals).toHaveLength(2);
    expect(res.intervals[0]).toEqual({
      sessionKey: "s1",
      startMs: t("2026-12-26T10:45:55.000Z"),
      endMs: t("2026-12-26T10:56:00.000Z"),
    });
    expect(res.intervals[1]).toEqual({
      sessionKey: "s1",
      startMs: t("2026-12-26T09:59:58.000Z"),
      endMs: t("2026-12-26T10:16:00.000Z"),
    });
  });

  test("preserves latency + active window on single-request sessions, clips to clipEnd, and caps latency", () => {
    const t = (iso: string) => Date.parse(iso);
    const sinceMs = t("2026-12-26T10:00:00.000Z");
    const untilMs = t("2026-12-26T11:00:00.000Z");
    const clipEndMs = t("2026-12-26T10:55:00.000Z");
    const res = mergeSessionRequestIntervals(
      [
        // Just before `since`: active window carries into [10:00, 10:05].
        { sessionKey: "before", tsMs: t("2026-12-26T09:55:00.000Z"), latencyMs: 3_000 },
        // Near `clipEnd`: end is clipped to clipEnd (10:55).
        { sessionKey: "recent", tsMs: t("2026-12-26T10:52:00.000Z"), latencyMs: 30_000 },
        // Huge latency (2h) is clamped to 15 minutes.
        { sessionKey: "long-lat", tsMs: t("2026-12-26T10:30:00.000Z"), latencyMs: 2 * 3600_000 },
      ],
      { sinceMs, untilMs, clipEndMs },
    );
    const byKey = new Map(res.intervals.map((i) => [i.sessionKey, i]));
    expect(byKey.get("before")?.endMs).toBe(t("2026-12-26T10:05:00.000Z"));
    expect(byKey.get("recent")).toEqual({
      sessionKey: "recent",
      startMs: t("2026-12-26T10:51:30.000Z"),
      endMs: clipEndMs,
    });
    expect(byKey.get("long-lat")).toEqual({
      sessionKey: "long-lat",
      startMs: t("2026-12-26T10:15:00.000Z"),
      endMs: t("2026-12-26T10:30:00.000Z") + SESSION_INTERVAL_IDLE_CAP_MS,
    });
  });

  test("truncation preserves newest intervals and surfaces coveredFrom", () => {
    const t = (iso: string) => Date.parse(iso);
    const sinceMs = t("2026-12-26T00:00:00.000Z");
    const untilMs = t("2026-12-27T00:00:00.000Z");
    const res = mergeSessionRequestIntervals(
      [
        { sessionKey: "old", tsMs: t("2026-12-26T02:00:00.000Z") },
        { sessionKey: "mid", tsMs: t("2026-12-26T12:00:00.000Z") },
        { sessionKey: "new", tsMs: t("2026-12-26T22:00:00.000Z") },
      ],
      { sinceMs, untilMs, maxRows: 2 },
    );
    expect(res.truncated).toBe(true);
    expect(res.intervals.map((i) => i.sessionKey)).toEqual(["new", "mid"]);
    expect(res.coveredFrom).toBe(new Date(t("2026-12-26T12:00:00.000Z") + SESSION_INTERVAL_IDLE_CAP_MS).toISOString());
  });
});

describe("gateway admin GET /usage/concurrency", () => {
  test("splits idle gaps so non-overlapping requests do not inflate peak concurrency", async () => {
    const store = new MemoryGatewayStore();
    await store.appendUsage([
      {
        ts: "2026-12-26T15:05:00.000Z",
        app: "t3-claude",
        provider: "claude",
        identity: "acct-a",
        sessionKey: "sess-1",
        model: "claude-sonnet-4",
        routeKind: "model",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estCostUsd: 0.01,
        status: "ok",
        httpStatus: 200,
        latencyMs: 500,
        streamed: true,
      },
      {
        ts: "2026-12-26T15:45:00.000Z",
        app: "t3-claude",
        provider: "claude",
        identity: "acct-a",
        sessionKey: "sess-1",
        model: "claude-sonnet-4",
        routeKind: "model",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estCostUsd: 0.01,
        status: "ok",
        httpStatus: 200,
        latencyMs: 500,
        streamed: true,
      },
      {
        ts: "2026-12-26T15:20:00.000Z",
        app: "t3-codex",
        provider: "codex",
        identity: "acct-b",
        sessionKey: "sess-2",
        model: "gpt-5",
        routeKind: "model",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estCostUsd: 0.01,
        status: "ok",
        httpStatus: 200,
        latencyMs: 400,
        streamed: true,
      },
    ]);

    const admin = createAdminApp({
      store,
      adminToken: "SYNTHETIC_FIXTURE_admin_token_12345",
      now: () => NOW,
    });

    const bad = await admin.request("/usage/concurrency?range=99d", {
      headers: { authorization: "Bearer SYNTHETIC_FIXTURE_admin_token_12345" },
    });
    expect(bad.status).toBe(400);

    const badGran = await admin.request("/usage/concurrency?range=30d&granularity=15m", {
      headers: { authorization: "Bearer SYNTHETIC_FIXTURE_admin_token_12345" },
    });
    expect(badGran.status).toBe(400);

    const ok = await admin.request("/usage/concurrency?range=24h&granularity=1h", {
      headers: { authorization: "Bearer SYNTHETIC_FIXTURE_admin_token_12345" },
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { rangePeak: number; totalSessions: number; buckets: Array<{ ts: string; peak: number; sessions: number }> };
    // sess-1 ran 15:05->15:15 and 15:45->15:55; sess-2 ran 15:20->15:30.
    // Because the 40m gap splits sess-1 into two active islands, peak concurrency is 1, not 2,
    // while both distinct sessions still appear in the 15:00 bucket.
    expect(body.rangePeak).toBe(1);
    expect(body.totalSessions).toBe(2);
    const bucket15 = body.buckets.find((b) => b.ts === "2026-12-26T15:00:00.000Z");
    expect(bucket15?.peak).toBe(1);
    expect(bucket15?.sessions).toBe(2);

    const filtered = await admin.request("/usage/concurrency?range=24h&granularity=1h&provider=codex", {
      headers: { authorization: "Bearer SYNTHETIC_FIXTURE_admin_token_12345" },
    });
    expect(filtered.status).toBe(200);
    const filteredBody = (await filtered.json()) as { rangePeak: number; totalSessions: number };
    expect(filteredBody.rangePeak).toBe(1);
    expect(filteredBody.totalSessions).toBe(1);
  });

  test("caches responses per (range, granularity, provider) for 20s", async () => {
    const store = new MemoryGatewayStore();
    let calls = 0;
    const orig = store.sessionActivityIntervals.bind(store);
    store.sessionActivityIntervals = async (...args) => {
      calls++;
      return orig(...args);
    };
    let clock = NOW.getTime();
    const admin = createAdminApp({
      store,
      adminToken: "SYNTHETIC_FIXTURE_admin_token_12345",
      now: () => new Date(clock),
    });
    const auth = { headers: { authorization: "Bearer SYNTHETIC_FIXTURE_admin_token_12345" } };

    const r1 = await admin.request("/usage/concurrency?range=24h&granularity=1h", auth);
    expect(r1.status).toBe(200);
    expect(calls).toBe(1);

    // Within 20s TTL: cache hit.
    clock += 10_000;
    const r2 = await admin.request("/usage/concurrency?range=24h&granularity=1h", auth);
    expect(r2.status).toBe(200);
    expect(calls).toBe(1);

    // Different key: cache miss.
    const r3 = await admin.request("/usage/concurrency?range=7d&granularity=6h", auth);
    expect(r3.status).toBe(200);
    expect(calls).toBe(2);

    // After TTL expires: cache miss.
    clock += 15_000;
    const r4 = await admin.request("/usage/concurrency?range=24h&granularity=1h", auth);
    expect(r4.status).toBe(200);
    expect(calls).toBe(3);
  });

  test("invalidates cache across UTC bucket boundary rollover", async () => {
    const store = new MemoryGatewayStore();
    let calls = 0;
    const orig = store.sessionActivityIntervals.bind(store);
    store.sessionActivityIntervals = async (...args) => {
      calls++;
      return orig(...args);
    };
    let clock = Date.parse("2026-12-27T06:59:55.000Z");
    const admin = createAdminApp({
      store,
      adminToken: "SYNTHETIC_FIXTURE_admin_token_12345",
      now: () => new Date(clock),
    });
    const auth = { headers: { authorization: "Bearer SYNTHETIC_FIXTURE_admin_token_12345" } };

    const r1 = await admin.request("/usage/concurrency?range=24h&granularity=1h", auth);
    expect(r1.status).toBe(200);
    expect(calls).toBe(1);
    const b1 = (await r1.json()) as { until: string };
    expect(b1.until).toBe("2026-12-27T07:00:00.000Z");

    // 7 seconds later (still inside 20s TTL), we crossed 07:00:00 UTC bucket boundary.
    clock = Date.parse("2026-12-27T07:00:02.000Z");
    const r2 = await admin.request("/usage/concurrency?range=24h&granularity=1h", auth);
    expect(r2.status).toBe(200);
    expect(calls).toBe(2);
    const b2 = (await r2.json()) as { until: string };
    expect(b2.until).toBe("2026-12-27T08:00:00.000Z");
  });

  test("coalesces simultaneous cold requests with singleflight", async () => {
    const store = new MemoryGatewayStore();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const orig = store.sessionActivityIntervals.bind(store);
    store.sessionActivityIntervals = async (...args) => {
      calls++;
      await gate;
      return orig(...args);
    };
    const admin = createAdminApp({
      store,
      adminToken: "SYNTHETIC_FIXTURE_admin_token_12345",
      now: () => NOW,
    });
    const auth = { headers: { authorization: "Bearer SYNTHETIC_FIXTURE_admin_token_12345" } };

    const pending = Promise.all([
      admin.request("/usage/concurrency?range=24h&granularity=1h", auth),
      admin.request("/usage/concurrency?range=24h&granularity=1h", auth),
      admin.request("/usage/concurrency?range=24h&granularity=1h", auth),
    ]);
    await Promise.resolve();
    release();
    const responses = await pending;
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(calls).toBe(1);
  });
});

describe("console GET /api/dashboard/concurrency and loadGatewayConcurrency", () => {
  test("maps valid gateway response and marks 404 as unsupported", async () => {
    const view404 = await loadGatewayConcurrency(
      { range: "24h", granularity: "1h" },
      {
        admin: { url: "http://127.0.0.1:9999", token: "SYNTHETIC_FIXTURE_tok" },
        fetch: (async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch,
      },
    );
    expect(view404.unsupported).toBe(true);
    expect(view404.series).toBeNull();

    expect(mapGatewayConcurrency({ buckets: "bad" })).toBeNull();
    // Rejects malformed bucket values instead of fabricating zeros or dropping buckets.
    const baseValid = {
      range: "24h",
      granularity: "1h",
      since: "2026-12-26T07:00:00.000Z",
      until: "2026-12-27T07:00:00.000Z",
      bucketMs: 3600_000,
      rangePeak: 2,
      rangePeakAt: "2026-12-26T10:00:00.000Z",
      averagePeak: 0.5,
      totalSessions: 2,
      truncated: false,
      coveredFrom: null,
      buckets: [{ ts: "2026-12-26T10:00:00.000Z", endTs: "2026-12-26T11:00:00.000Z", peak: 2, sessions: 2 }],
    };
    expect(mapGatewayConcurrency(baseValid)).not.toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, buckets: [{ ts: "2026-12-26T10:00:00.000Z", endTs: "2026-12-26T11:00:00.000Z", peak: "bad", sessions: 1 }] })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, buckets: [{ ts: "2026-12-26T10:00:00.000Z", endTs: "2026-12-26T11:00:00.000Z", peak: null, sessions: 1 }] })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, buckets: [{ ts: "bad" }] })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, rangePeak: "oops" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, coveredFrom: 123 })).toBeNull();
    // Rejects null, empty string, and boolean coercion on numeric fields and invalid timestamps.
    expect(mapGatewayConcurrency({ ...baseValid, bucketMs: null })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, bucketMs: "" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, bucketMs: true })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, rangePeak: null })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, rangePeak: "" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, rangePeak: false })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, averagePeak: null })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, averagePeak: "" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, averagePeak: false })).toBeNull();
    // Allows null rangePeak/averagePeak only when truncated with 0 complete buckets.
    const truncatedEmpty = mapGatewayConcurrency({
      ...baseValid,
      truncated: true,
      coveredFrom: "2026-12-27T06:30:00.000Z",
      buckets: [],
      rangePeak: null,
      rangePeakAt: null,
      averagePeak: null,
    });
    expect(truncatedEmpty).not.toBeNull();
    expect(truncatedEmpty!.rangePeak).toBeNull();
    expect(truncatedEmpty!.averagePeak).toBeNull();
    expect(mapGatewayConcurrency({
      ...baseValid,
      truncated: false,
      buckets: [],
      rangePeak: null,
      rangePeakAt: null,
      averagePeak: null,
    })).toBeNull();
    // Rejects empty buckets when truncated === false even with numeric summaries.
    expect(mapGatewayConcurrency({
      ...baseValid,
      truncated: false,
      buckets: [],
      totalSessions: 9,
      rangePeak: 0,
      rangePeakAt: null,
      averagePeak: 0,
    })).toBeNull();
    // Rejects missing or invalid coveredFrom when truncated === true.
    expect(mapGatewayConcurrency({
      ...baseValid,
      truncated: true,
      coveredFrom: null,
    })).toBeNull();
    expect(mapGatewayConcurrency({
      ...baseValid,
      truncated: true,
      coveredFrom: "not-a-date",
    })).toBeNull();
    // Rejects non-boolean truncated values instead of silently coercing to false.
    expect(mapGatewayConcurrency({ ...baseValid, truncated: "true" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, truncated: 1 })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, truncated: null })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, truncated: undefined })).toBeNull();
    // Rejects numeric strings, impossible calendar dates, and out-of-window coveredFrom.
    expect(mapGatewayConcurrency({ ...baseValid, truncated: true, coveredFrom: "0" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, truncated: false, coveredFrom: "0" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, truncated: true, coveredFrom: "2026-02-31T00:00:00Z" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, truncated: true, coveredFrom: "2026-02-29T00:00:00.000Z" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, since: "2026-02-31T00:00:00Z" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, truncated: true, coveredFrom: "2026-12-26T06:59:59.999Z" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, truncated: true, coveredFrom: "2026-12-27T07:00:00.001Z" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, truncated: false, coveredFrom: "2026-12-26T06:59:59.999Z" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, truncated: false, coveredFrom: "2026-12-27T07:00:00.001Z" })).toBeNull();
    // Allows exact series window boundary values for coveredFrom.
    expect(mapGatewayConcurrency({ ...baseValid, truncated: true, coveredFrom: baseValid.since })).not.toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, truncated: true, coveredFrom: baseValid.until })).not.toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, totalSessions: null })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, totalSessions: "" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, totalSessions: false })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, buckets: [{ ...baseValid.buckets[0]!, peak: "" }] })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, buckets: [{ ...baseValid.buckets[0]!, peak: false }] })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, buckets: [{ ...baseValid.buckets[0]!, sessions: "" }] })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, buckets: [{ ...baseValid.buckets[0]!, sessions: false }] })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, since: "not-a-date" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, until: "" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, asOf: "bad" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, rangePeakAt: "bad" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, coveredFrom: "bad" })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, buckets: [{ ...baseValid.buckets[0]!, ts: "bad" }] })).toBeNull();
    expect(mapGatewayConcurrency({ ...baseValid, buckets: [{ ...baseValid.buckets[0]!, endTs: "bad" }] })).toBeNull();
  });

  test("console route proxies series, folds live running count, and degrades on older gateway", async () => {
    const baseDeps = {
      token: "SYNTHETIC_FIXTURE_console_tok",
      port: 47129,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
    };
    const headers = {
      host: "127.0.0.1:47129",
      authorization: "Bearer SYNTHETIC_FIXTURE_console_tok",
    };

    const appUnsupported = createApp({
      ...baseDeps,
      gatewayConcurrency: async () => ({ configured: true, series: null, unsupported: true }),
      gatewayAgents: async () => ({
        source: "gateway-sessions",
        rule: "test",
        windowMinutes: 10,
        asOf: NOW.toISOString(),
        total: 3,
        noSessionId: 0,
        groups: [],
        sessions: [],
        unlisted: [],
        truncated: false,
        idle: [],
        projects: [],
        notes: [],
        error: null,
      }),
    });

    const res404 = await appUnsupported.request("http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h", { headers });
    expect(res404.status).toBe(200);
    const json404 = (await res404.json()) as { unsupported?: boolean; currentRunning: number | null; rangePeak: number | null };
    expect(json404.unsupported).toBe(true);
    expect(json404.currentRunning).toBe(3);
    expect(json404.rangePeak).toBeNull();

    const parsed = parseConcurrencyParams("24h", "1h", NOW);
    if (typeof parsed === "string") throw new Error(parsed);
    const baseSeries = computePeakConcurrencySeries([], parsed);

    const appOk = createApp({
      ...baseDeps,
      gatewayConcurrency: async () => ({
        configured: true,
        series: { ...baseSeries, asOf: NOW.toISOString() },
      }),
      gatewayAgents: async () => ({
        source: "gateway-sessions",
        rule: "test",
        windowMinutes: 10,
        asOf: NOW.toISOString(),
        total: 5,
        noSessionId: 0,
        groups: [],
        sessions: [],
        unlisted: [],
        truncated: false,
        idle: [],
        projects: [],
        notes: [],
        error: null,
      }),
    });

    const resOk = await appOk.request("http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h", { headers });
    expect(resOk.status).toBe(200);
    const jsonOk = (await resOk.json()) as { error: string | null; currentRunning: number | null; rangePeak: number | null; buckets: Array<{ peak: number }> };
    expect(jsonOk.error).toBeNull();
    expect(jsonOk.currentRunning).toBe(5);
    expect(jsonOk.rangePeak).toBe(5);
    expect(jsonOk.buckets[jsonOk.buckets.length - 1]!.peak).toBe(5);

    const badReq = await appOk.request("http://127.0.0.1:47129/api/dashboard/concurrency?range=bad", { headers });
    expect(badReq.status).toBe(400);

    // Also verifies console drops uncovered/partially uncovered buckets when upstream reports truncation.
    const appTrunc = createApp({
      ...baseDeps,
      gatewayConcurrency: async () => ({
        configured: true,
        series: {
          ...baseSeries,
          asOf: NOW.toISOString(),
          truncated: true,
          coveredFrom: "2026-12-27T04:15:00.000Z",
          buckets: [
            { ts: "2026-12-27T03:00:00.000Z", endTs: "2026-12-27T04:00:00.000Z", peak: 0, sessions: 0 },
            { ts: "2026-12-27T04:00:00.000Z", endTs: "2026-12-27T05:00:00.000Z", peak: 0, sessions: 0 },
            { ts: "2026-12-27T05:00:00.000Z", endTs: "2026-12-27T06:00:00.000Z", peak: 2, sessions: 2 },
            { ts: "2026-12-27T06:00:00.000Z", endTs: "2026-12-27T07:00:00.000Z", peak: 4, sessions: 4 },
          ],
        },
      }),
      gatewayAgents: async () => ({
        source: "gateway-sessions",
        rule: "test",
        windowMinutes: 10,
        asOf: NOW.toISOString(),
        total: 1,
        noSessionId: 0,
        groups: [],
        sessions: [],
        unlisted: [],
        truncated: false,
        idle: [],
        projects: [],
        notes: [],
        error: null,
      }),
    });
    const resTrunc = await appTrunc.request("http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h", { headers });
    expect(resTrunc.status).toBe(200);
    const jsonTrunc = (await resTrunc.json()) as { truncated: boolean; rangePeak: number; averagePeak: number; buckets: Array<{ ts: string }> };
    expect(jsonTrunc.truncated).toBe(true);
    expect(jsonTrunc.buckets.map((b) => b.ts)).toEqual([
      "2026-12-27T05:00:00.000Z",
      "2026-12-27T06:00:00.000Z",
    ]);
    expect(jsonTrunc.rangePeak).toBe(4);
    expect(jsonTrunc.averagePeak).toBe(3);

    // When truncated with 0 complete buckets remaining, summaries must be null (never 0 / 0.0).
    const seriesTruncEmpty = computePeakConcurrencySeries([], parsed, {
      truncated: true,
      coveredFrom: "2026-12-27T06:30:00.000Z",
    });
    expect(seriesTruncEmpty.buckets).toHaveLength(0);
    expect(seriesTruncEmpty.rangePeak).toBeNull();
    expect(seriesTruncEmpty.averagePeak).toBeNull();

    const appTruncEmpty = createApp({
      ...baseDeps,
      gatewayConcurrency: async () => ({
        configured: true,
        series: { ...seriesTruncEmpty, asOf: NOW.toISOString() },
      }),
      gatewayAgents: async () => ({
        source: "gateway-sessions",
        rule: "test",
        windowMinutes: 10,
        asOf: NOW.toISOString(),
        total: 1,
        noSessionId: 0,
        groups: [],
        sessions: [],
        unlisted: [],
        truncated: false,
        idle: [],
        projects: [],
        notes: [],
        error: null,
      }),
    });
    const resTruncEmpty = await appTruncEmpty.request("http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h", { headers });
    expect(resTruncEmpty.status).toBe(200);
    const jsonTruncEmpty = (await resTruncEmpty.json()) as {
      truncated: boolean;
      rangePeak: number | null;
      averagePeak: number | null;
      buckets: Array<{ ts: string }>;
    };
    expect(jsonTruncEmpty.truncated).toBe(true);
    expect(jsonTruncEmpty.buckets).toHaveLength(0);
    expect(jsonTruncEmpty.rangePeak).toBeNull();
    expect(jsonTruncEmpty.averagePeak).toBeNull();
  });

  test("does not fold stale cached live count from previous bucket into latest bucket", async () => {
    const baseDeps = {
      token: "SYNTHETIC_FIXTURE_console_tok",
      port: 47129,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
    };
    const headers = {
      host: "127.0.0.1:47129",
      authorization: "Bearer SYNTHETIC_FIXTURE_console_tok",
    };
    const parsed = parseConcurrencyParams("24h", "1h", NOW);
    if (typeof parsed === "string") throw new Error(parsed);
    const baseSeries = computePeakConcurrencySeries([], parsed);

    const makeApp = (asOf: string, total: number) =>
      createApp({
        ...baseDeps,
        gatewayConcurrency: async () => ({
          configured: true,
          series: { ...baseSeries, asOf: NOW.toISOString() },
        }),
        gatewayAgents: async () => ({
          source: "gateway-sessions",
          rule: "test",
          windowMinutes: 10,
          asOf,
          total,
          noSessionId: 0,
          groups: [],
          sessions: [],
          unlisted: [],
          truncated: false,
          idle: [],
          projects: [],
          notes: [],
          error: null,
        }),
      });

    // Latest bucket is [2026-12-27T06:00:00.000Z, 2026-12-27T07:00:00.000Z).
    // Previous-hour cached snapshot must NOT raise the next hour's bucket peak from 0 to 1.
    const resStale = await makeApp("2026-12-27T05:59:59.999Z", 1).request(
      "http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h",
      { headers },
    );
    expect(resStale.status).toBe(200);
    const jsonStale = (await resStale.json()) as {
      currentRunning: number | null;
      rangePeak: number | null;
      averagePeak: number | null;
      buckets: Array<{ ts: string; peak: number }>;
    };
    expect(jsonStale.currentRunning).toBe(1);
    expect(jsonStale.buckets[jsonStale.buckets.length - 1]!.peak).toBe(0);
    expect(jsonStale.rangePeak).toBe(0);
    expect(jsonStale.averagePeak).toBe(0);

    // At the exact upper boundary (next bucket start), it must NOT fold either.
    const resBoundary = await makeApp("2026-12-27T07:00:00.000Z", 2).request(
      "http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h",
      { headers },
    );
    const jsonBoundary = (await resBoundary.json()) as { buckets: Array<{ peak: number }> };
    expect(jsonBoundary.buckets[jsonBoundary.buckets.length - 1]!.peak).toBe(0);

    // In-bucket timestamp folds cleanly into the latest bucket.
    const resInBucket = await makeApp("2026-12-27T06:00:00.000Z", 3).request(
      "http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h",
      { headers },
    );
    const jsonInBucket = (await resInBucket.json()) as {
      rangePeak: number | null;
      buckets: Array<{ peak: number }>;
    };
    expect(jsonInBucket.buckets[jsonInBucket.buckets.length - 1]!.peak).toBe(3);
    expect(jsonInBucket.rangePeak).toBe(3);
  });

  test("scopes live currentRunning and latest-bucket folding to the requested provider", async () => {
    const baseDeps = {
      token: "SYNTHETIC_FIXTURE_console_tok",
      port: 47129,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
    };
    const headers = {
      host: "127.0.0.1:47129",
      authorization: "Bearer SYNTHETIC_FIXTURE_console_tok",
    };
    const parsed = parseConcurrencyParams("24h", "1h", NOW);
    if (typeof parsed === "string") throw new Error(parsed);
    const baseSeries = computePeakConcurrencySeries([], parsed);

    // Only 1 Claude agent running; requesting provider=codex must report currentRunning: 0 and not fold 1 into the bucket.
    const appFiltered = createApp({
      ...baseDeps,
      gatewayConcurrency: async () => ({
        configured: true,
        series: { ...baseSeries, asOf: NOW.toISOString() },
      }),
      gatewayAgents: async () => ({
        source: "gateway-sessions",
        rule: "test",
        windowMinutes: 10,
        asOf: NOW.toISOString(),
        total: 1,
        noSessionId: 0,
        groups: [{ app: "app-a", provider: "claude", sessions: 1, noSessionId: 0, identities: [], lastSeen: NOW.toISOString() }],
        sessions: [],
        unlisted: [],
        truncated: false,
        idle: [],
        projects: [],
        notes: [],
        error: null,
      }),
    });
    const resCodex = await appFiltered.request(
      "http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h&provider=codex",
      { headers },
    );
    expect(resCodex.status).toBe(200);
    const jsonCodex = (await resCodex.json()) as {
      currentRunning: number | null;
      rangePeak: number | null;
      buckets: Array<{ peak: number }>;
    };
    expect(jsonCodex.currentRunning).toBe(0);
    expect(jsonCodex.buckets[jsonCodex.buckets.length - 1]!.peak).toBe(0);
    expect(jsonCodex.rangePeak).toBe(0);

    // Matching provider folds only that provider's live count (2 codex, not 2+1=3).
    const appMixed = createApp({
      ...baseDeps,
      gatewayConcurrency: async () => ({
        configured: true,
        series: { ...baseSeries, asOf: NOW.toISOString() },
      }),
      gatewayAgents: async () => ({
        source: "gateway-sessions",
        rule: "test",
        windowMinutes: 10,
        asOf: NOW.toISOString(),
        total: 3,
        noSessionId: 0,
        groups: [
          { app: "app-a", provider: "claude", sessions: 1, noSessionId: 0, identities: [], lastSeen: NOW.toISOString() },
          { app: "app-b", provider: "codex", sessions: 2, noSessionId: 0, identities: [], lastSeen: NOW.toISOString() },
        ],
        sessions: [],
        unlisted: [],
        truncated: false,
        idle: [],
        projects: [],
        notes: [],
        error: null,
      }),
    });
    const resMixed = await appMixed.request(
      "http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h&provider=codex",
      { headers },
    );
    expect(resMixed.status).toBe(200);
    const jsonMixed = (await resMixed.json()) as {
      currentRunning: number | null;
      rangePeak: number | null;
      buckets: Array<{ peak: number }>;
    };
    expect(jsonMixed.currentRunning).toBe(2);
    expect(jsonMixed.buckets[jsonMixed.buckets.length - 1]!.peak).toBe(2);
    expect(jsonMixed.rangePeak).toBe(2);

    // Truncated live snapshot cannot provide an accurate per-provider count -> null and no fold.
    const appTruncatedAgents = createApp({
      ...baseDeps,
      gatewayConcurrency: async () => ({
        configured: true,
        series: { ...baseSeries, asOf: NOW.toISOString() },
      }),
      gatewayAgents: async () => ({
        source: "gateway-sessions",
        rule: "test",
        windowMinutes: 10,
        asOf: NOW.toISOString(),
        total: 4,
        noSessionId: 0,
        groups: [{ app: "app-b", provider: "codex", sessions: 1, noSessionId: 0, identities: [], lastSeen: NOW.toISOString() }],
        sessions: [],
        unlisted: [],
        truncated: true,
        idle: [],
        projects: [],
        notes: [],
        error: null,
      }),
    });
    const resTruncAgents = await appTruncatedAgents.request(
      "http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h&provider=codex",
      { headers },
    );
    expect(resTruncAgents.status).toBe(200);
    const jsonTruncAgents = (await resTruncAgents.json()) as {
      currentRunning: number | null;
      buckets: Array<{ peak: number }>;
    };
    expect(jsonTruncAgents.currentRunning).toBeNull();
    expect(jsonTruncAgents.buckets[jsonTruncAgents.buckets.length - 1]!.peak).toBe(0);
  });

  test("exposes currentRunningAsOf from agents.asOf rather than series.asOf", async () => {
    const baseDeps = {
      token: "SYNTHETIC_FIXTURE_console_tok",
      port: 47129,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
    };
    const headers = {
      host: "127.0.0.1:47129",
      authorization: "Bearer SYNTHETIC_FIXTURE_console_tok",
    };
    const parsed = parseConcurrencyParams("24h", "1h", NOW);
    if (typeof parsed === "string") throw new Error(parsed);
    const seriesAsOf = "2026-12-27T06:35:00.000Z";
    const agentsAsOf = "2026-12-27T06:34:12.000Z";
    const baseSeries = computePeakConcurrencySeries([], parsed);

    const app = createApp({
      ...baseDeps,
      gatewayConcurrency: async () => ({
        configured: true,
        series: { ...baseSeries, asOf: seriesAsOf },
      }),
      gatewayAgents: async () => ({
        source: "gateway-sessions",
        rule: "test",
        windowMinutes: 10,
        asOf: agentsAsOf,
        total: 3,
        noSessionId: 0,
        groups: [{ app: "app-a", provider: "claude", sessions: 3, noSessionId: 0, identities: [], lastSeen: agentsAsOf }],
        sessions: [],
        unlisted: [],
        truncated: false,
        idle: [],
        projects: [],
        notes: [],
        error: null,
      }),
    });
    const res = await app.request(
      "http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h",
      { headers },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      asOf: string;
      currentRunning: number | null;
      currentRunningAsOf: string | null;
    };
    expect(json.asOf).toBe(seriesAsOf);
    expect(json.currentRunning).toBe(3);
    expect(json.currentRunningAsOf).toBe(agentsAsOf);

    const appNullRunning = createApp({
      ...baseDeps,
      gatewayConcurrency: async () => ({
        configured: true,
        series: { ...baseSeries, asOf: seriesAsOf },
      }),
      gatewayAgents: async () => ({
        source: "gateway-sessions",
        rule: "test",
        windowMinutes: 10,
        asOf: agentsAsOf,
        total: null,
        noSessionId: 0,
        groups: [],
        sessions: [],
        unlisted: [],
        truncated: false,
        idle: [],
        projects: [],
        notes: [],
        error: "unavailable",
      }),
    });
    const resNull = await appNullRunning.request(
      "http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h",
      { headers },
    );
    expect(resNull.status).toBe(200);
    const jsonNull = (await resNull.json()) as {
      asOf: string;
      currentRunning: number | null;
      currentRunningAsOf: string | null;
    };
    expect(jsonNull.asOf).toBe(seriesAsOf);
    expect(jsonNull.currentRunning).toBeNull();
    expect(jsonNull.currentRunningAsOf).toBeNull();
  });
});

describe("no-session-id interval parity and live concurrency samples", () => {
  test("MemoryGatewayStore includes null/empty sessionKey as 1 synthetic interval per (app, provider, identity)", async () => {
    const store = new MemoryGatewayStore();
    const rowBase = {
      model: "claude-sonnet-4",
      routeKind: "model" as const,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estCostUsd: 0.001,
      status: "ok" as const,
      httpStatus: 200,
      latencyMs: 500,
      streamed: true,
    };
    await store.appendUsage([
      { ...rowBase, ts: "2026-12-26T15:00:00.000Z", app: "app-a", provider: "claude", identity: "acct-1" },
      { ...rowBase, ts: "2026-12-26T15:02:00.000Z", app: "app-a", provider: "claude", identity: "acct-1", sessionKey: "" },
      { ...rowBase, ts: "2026-12-26T15:01:00.000Z", app: "app-b", provider: "claude", identity: "acct-1" },
      { ...rowBase, ts: "2026-12-26T15:01:00.000Z", app: "app-a", provider: "claude", identity: "-" },
      { ...rowBase, ts: "2026-12-26T15:01:00.000Z", app: "app-a", provider: "claude", identity: "acct-1", routeKind: "side" },
    ]);
    const res = await store.sessionActivityIntervals(
      new Date("2026-12-26T14:00:00.000Z"),
      new Date("2026-12-26T16:00:00.000Z"),
      { clipEnd: NOW },
    );
    const keys = res.intervals.map((i) => i.sessionKey).sort();
    expect(keys).toEqual([
      `claude\u0000${noSessionIntervalKey("app-a", "acct-1")}`,
      `claude\u0000${noSessionIntervalKey("app-b", "acct-1")}`,
    ]);
  });

  test("PgGatewayStore SQL removes session_key IS NOT NULL and coalesces null/empty via chr(31)", async () => {
    let capturedSql = "";
    const fakeTx = Object.assign(
      async (strings: TemplateStringsArray, ..._values: unknown[]) => {
        capturedSql = strings.join("?");
        return [
          {
            provider: "claude",
            session_key: noSessionIntervalKey("app-a", "acct-1"),
            first_ts: "2026-12-26T15:00:00.000Z",
            last_ts: "2026-12-26T15:12:00.000Z",
          },
        ];
      },
      { unsafe: async () => [] },
    );
    const pgStore = new PgGatewayStore("", { sql: { begin: async (fn: (tx: typeof fakeTx) => Promise<unknown>) => fn(fakeTx) } as never });
    const res = await pgStore.sessionActivityIntervals(
      new Date("2026-12-26T14:00:00.000Z"),
      new Date("2026-12-26T16:00:00.000Z"),
      { clipEnd: NOW },
    );
    expect(capturedSql).not.toContain("session_key IS NOT NULL");
    expect(capturedSql).toContain("COALESCE(NULLIF(session_key, ''), 'no-session:' || chr(31) || app || chr(31) || identity)");
    expect(res.intervals.map((i) => i.sessionKey)).toEqual([`claude\u0000${noSessionIntervalKey("app-a", "acct-1")}`]);
  });

  test("recordConcurrencySample uses GREATEST on 30s slots and concurrencySamplePeaks buckets by provider", async () => {
    const store = new MemoryGatewayStore();
    await store.recordConcurrencySample({
      sampledAt: new Date("2026-12-26T15:00:10.000Z"),
      total: 180,
      byProvider: { claude: 150, codex: 30 },
    });
    // Same 30s slot, lower total must NOT lower peak; higher codex raises codex peak.
    await store.recordConcurrencySample({
      sampledAt: new Date("2026-12-26T15:00:25.000Z"),
      total: 120,
      byProvider: { claude: 100, codex: 45 },
    });
    // Next slot in same hour with higher total.
    await store.recordConcurrencySample({
      sampledAt: new Date("2026-12-26T15:05:00.000Z"),
      total: 205,
      byProvider: { claude: 165, codex: 40 },
    });

    const since = new Date("2026-12-26T14:00:00.000Z");
    const until = new Date("2026-12-26T17:00:00.000Z");
    const allPeaks = await store.concurrencySamplePeaks(since, until, 3600_000);
    expect(allPeaks.get(Date.parse("2026-12-26T15:00:00.000Z"))).toBe(205);
    expect(allPeaks.get(Date.parse("2026-12-26T16:00:00.000Z"))).toBeUndefined();

    const codexPeaks = await store.concurrencySamplePeaks(since, until, 3600_000, { provider: "codex" });
    expect(codexPeaks.get(Date.parse("2026-12-26T15:00:00.000Z"))).toBe(45);
  });

  test("POST /usage/concurrency/sample validates payloads and GET /usage/concurrency merges sample peaks", async () => {
    const store = new MemoryGatewayStore(() => NOW.getTime());
    const admin = createAdminApp({
      store,
      adminToken: "SYNTHETIC_FIXTURE_admin_token_12345",
      now: () => NOW,
    });
    const auth = { authorization: "Bearer SYNTHETIC_FIXTURE_admin_token_12345", "content-type": "application/json" };

    // Reject invalid payloads.
    for (const payload of [
      {},
      { total: -1 },
      { total: 1.5 },
      { total: 10, sampledAt: "not-a-date" },
      { total: 10, sampledAt: "2026-02-30T12:00:00.000Z" },
      { total: 10, sampledAt: "2026-12-27T06:41:00.000Z" }, // > 5 min in the future relative to NOW
      { total: 10, sampledAt: "2026-11-20T06:34:00.000Z" }, // > 35 days old relative to NOW
      { total: 10, byProvider: { claude: -5 } },
      { total: 10, byProvider: { unknown_vendor: 1 } },
      { total: 10, byProvider: { claude: 11 } },
      { total: 10, byProvider: { claude: 6, codex: 5 } },
      { total: 10, byProvider: "bad" },
    ]) {
      const bad = await admin.request("/usage/concurrency/sample", {
        method: "POST",
        headers: auth,
        body: JSON.stringify(payload),
      });
      expect(bad.status).toBe(400);
    }

    // Synthetic fixture: seed 1 active session (~1 peak) in 15:00 bucket, then post a snapshot of 205.
    await store.appendUsage([
      {
        ts: "2026-12-26T15:10:00.000Z",
        app: "agents-claude",
        provider: "claude",
        identity: "acct-a",
        sessionKey: "s1",
        model: "claude-sonnet-4",
        routeKind: "model",
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estCostUsd: 0.001,
        status: "ok",
        httpStatus: 200,
        latencyMs: 500,
        streamed: true,
      },
    ]);
    const okPost = await admin.request("/usage/concurrency/sample", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        sampledAt: "2026-12-26T15:59:00.000Z",
        total: 205,
        byProvider: { claude: 182, codex: 23 },
      }),
    });
    expect(okPost.status).toBe(200);

    const res = await admin.request("/usage/concurrency?range=24h&granularity=1h", {
      headers: { authorization: auth.authorization },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      rangePeak: number;
      rangePeakAt: string;
      averagePeak: number;
      buckets: Array<{ ts: string; peak: number; sessions: number }>;
    };
    const b15 = body.buckets.find((b) => b.ts === "2026-12-26T15:00:00.000Z");
    expect(b15?.peak).toBe(205);
    expect(b15?.sessions).toBe(1);
    expect(body.rangePeak).toBe(205);
    expect(body.rangePeakAt).toBe("2026-12-26T15:00:00.000Z");
    expect(body.averagePeak).toBe(Math.round((205 / 24) * 10) / 10);

    // Posting a higher sample for the same bucket immediately invalidates concurrencyCache.
    const higherPost = await admin.request("/usage/concurrency/sample", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        sampledAt: "2026-12-26T15:59:30.000Z",
        total: 210,
        byProvider: { claude: 185, codex: 25 },
      }),
    });
    expect(higherPost.status).toBe(200);
    const refreshed = (await (await admin.request("/usage/concurrency?range=24h&granularity=1h", {
      headers: { authorization: auth.authorization },
    })).json()) as { rangePeak: number };
    expect(refreshed.rangePeak).toBe(210);

    const codexRes = await admin.request("/usage/concurrency?range=24h&granularity=1h&provider=codex", {
      headers: { authorization: auth.authorization },
    });
    expect(codexRes.status).toBe(200);
    const codexBody = (await codexRes.json()) as { rangePeak: number };
    expect(codexBody.rangePeak).toBe(25);
  });

  test("preserves persisted samplePeaks in buckets earlier than coveredFrom when intervals are truncated", () => {
    const params = parseConcurrencyParams("24h", "1h", NOW);
    expect(typeof params).toBe("object");
    if (typeof params === "string") return;

    const earlyBucketMs = Date.parse("2026-12-26T10:00:00.000Z");
    const samplePeaks = new Map<number, number>([[earlyBucketMs, 205]]);
    const series = computePeakConcurrencySeries(
      [],
      params,
      {
        truncated: true,
        coveredFrom: "2026-12-27T05:00:00.000Z",
        samplePeaks,
      },
    );
    expect(series.truncated).toBe(true);
    expect(series.coveredFrom).toBe("2026-12-27T05:00:00.000Z");
    expect(series.buckets.find((b) => Date.parse(b.ts) === earlyBucketMs)?.peak).toBe(205);
    expect(series.buckets.find((b) => Date.parse(b.ts) === earlyBucketMs)?.sampled).toBe(true);
    expect(series.rangePeak).toBe(205);
    expect(series.rangePeakAt).toBe("2026-12-26T10:00:00.000Z");
    // 1 early bucket with sample + 2 covered buckets (05:00, 06:00).
    expect(series.buckets.length).toBe(3);
    expect(series.averagePeak).toBe(Math.round((205 / 3) * 10) / 10);
  });

  test("overlapping GET cannot repopulate stale concurrency cache after POST /usage/concurrency/sample", async () => {
    const store = new MemoryGatewayStore(() => NOW.getTime());
    let releaseFirstRead: (() => void) | undefined;
    const origSamplePeaks = store.concurrencySamplePeaks.bind(store);
    let readCount = 0;
    store.concurrencySamplePeaks = async (...args) => {
      readCount += 1;
      const res = await origSamplePeaks(...args);
      if (readCount === 1) {
        await new Promise<void>((resolve) => { releaseFirstRead = resolve; });
      }
      return res;
    };
    const admin = createAdminApp({
      store,
      adminToken: "SYNTHETIC_FIXTURE_admin_token_12345",
      now: () => NOW,
    });
    const auth = { authorization: "Bearer SYNTHETIC_FIXTURE_admin_token_12345" };

    const firstGetPromise = admin.request("/usage/concurrency?range=24h&granularity=1h", {
      headers: { authorization: auth.authorization },
    });
    // Wait until the first GET is paused inside concurrencySamplePeaks.
    await new Promise((r) => setTimeout(r, 10));
    expect(releaseFirstRead).toBeDefined();

    // POST a sample of 205 while the first GET is in flight.
    const postRes = await admin.request("/usage/concurrency/sample", {
      method: "POST",
      headers: { authorization: auth.authorization, "content-type": "application/json" },
      body: JSON.stringify({ sampledAt: "2026-12-27T06:15:00.000Z", total: 205 }),
    });
    expect(postRes.status).toBe(200);

    // Release the paused first GET; it returns its pre-POST snapshot but must NOT poison the cache.
    releaseFirstRead?.();
    const firstBody = (await (await firstGetPromise).json()) as { rangePeak: number };
    expect(firstBody.rangePeak).toBe(0);

    // Subsequent GET must observe 205 immediately without waiting for TTL expiry.
    const secondRes = await admin.request("/usage/concurrency?range=24h&granularity=1h", {
      headers: { authorization: auth.authorization },
    });
    expect(secondRes.status).toBe(200);
    const secondBody = (await secondRes.json()) as { rangePeak: number };
    expect(secondBody.rangePeak).toBe(205);
  });

  test("excludes legacy null-route probe rows with no model and zero tokens from historical concurrency", async () => {
    const store = new MemoryGatewayStore(() => NOW.getTime());
    await store.appendUsage([
      {
        ts: "2026-12-26T15:10:00.000Z",
        app: "agents-claude",
        provider: "claude",
        identity: "acct-probe",
        model: undefined,
        routeKind: undefined,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estCostUsd: 0,
        status: "ok",
        httpStatus: 200,
        latencyMs: 50,
        streamed: false,
      },
    ]);
    const params = parseConcurrencyParams("24h", "1h", NOW);
    expect(typeof params).toBe("object");
    if (typeof params === "string") return;
    const { intervals } = await store.sessionActivityIntervals(params.since, params.until, { clipEnd: NOW });
    expect(intervals).toEqual([]);
    const series = computePeakConcurrencySeries(intervals, params);
    expect(series.rangePeak).toBe(0);
  });
});
