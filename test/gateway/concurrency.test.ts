import { describe, expect, test } from "bun:test";
import {
  computePeakConcurrencySeries,
  mergeSessionRequestIntervals,
  parseConcurrencyParams,
  SESSION_INTERVAL_IDLE_CAP_MS,
  type SessionActivityInterval,
} from "../../src/gateway/concurrency.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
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
});

describe("console GET /api/agents/concurrency and loadGatewayConcurrency", () => {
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

    const res404 = await appUnsupported.request("http://127.0.0.1:47129/api/agents/concurrency?range=24h&granularity=1h", { headers });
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

    const resOk = await appOk.request("http://127.0.0.1:47129/api/agents/concurrency?range=24h&granularity=1h", { headers });
    expect(resOk.status).toBe(200);
    const jsonOk = (await resOk.json()) as { error: string | null; currentRunning: number | null; rangePeak: number | null; buckets: Array<{ peak: number }> };
    expect(jsonOk.error).toBeNull();
    expect(jsonOk.currentRunning).toBe(5);
    expect(jsonOk.rangePeak).toBe(5);
    expect(jsonOk.buckets[jsonOk.buckets.length - 1]!.peak).toBe(5);

    const badReq = await appOk.request("http://127.0.0.1:47129/api/agents/concurrency?range=bad", { headers });
    expect(badReq.status).toBe(400);
  });
});
