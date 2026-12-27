import { afterEach, describe, expect, test } from "bun:test";
import {
  clearMetricsPodFloorCache,
  loadHistoricalPodFloor,
} from "../../src/server/metrics-concurrency.ts";
import {
  providerCountsFromAgents,
  startConcurrencySampler,
} from "../../src/server/concurrency-sampler.ts";
import { createApp } from "../../src/server/app.ts";
import type { GatewayAgentsDto } from "../../src/server/types.ts";

const NOW = new Date("2026-12-27T06:35:00.000Z");
const SINCE = new Date("2026-12-26T07:00:00.000Z");
const UNTIL = new Date("2026-12-27T07:00:00.000Z");
const HOUR_MS = 3600_000;

afterEach(() => {
  clearMetricsPodFloorCache();
});

describe("metrics-concurrency loadHistoricalPodFloor", () => {
  test("returns null when AIS_METRICS_QUERY_URL or AIS_AGENT_PODS_GROUP is unset or provider is filtered", async () => {
    let called = 0;
    const fakeFetch = async () => {
      called += 1;
      return Response.json({ status: "success", data: { result: [] } });
    };
    const base = { range: "24h" as const, granularity: "1h" as const, since: SINCE, until: UNTIL, bucketMs: HOUR_MS };
    expect(await loadHistoricalPodFloor(base, { env: {}, fetch: fakeFetch })).toBeNull();
    expect(await loadHistoricalPodFloor(base, { env: { AIS_METRICS_QUERY_URL: "http://metrics.example.test" }, fetch: fakeFetch })).toBeNull();
    expect(await loadHistoricalPodFloor({ ...base, provider: "claude" }, { env: { AIS_METRICS_QUERY_URL: "http://metrics.example.test", AIS_AGENT_PODS_GROUP: "example.test" }, fetch: fakeFetch })).toBeNull();
    expect(called).toBe(0);
  });

  test("parses VictoriaMetrics query_range response with half-open subquery bounds so exact-boundary peaks stay in the next bucket", async () => {
    let seenUrl = "";
    const bucketStartIso = "2026-12-26T17:00:00.000Z";
    const nextBucketStartIso = "2026-12-26T18:00:00.000Z";
    // Subquery `[3540s:60s]` evaluated at `bucketStart + 3540` covers `[bucketStart, bucketStart + 3540]`
    // (strictly `< nextBucketStart`), so a peak at `18:00:00Z` only lands in `[18:00, 19:00)`.
    const eval1Sec = Date.parse(bucketStartIso) / 1000 + 3540;
    const eval2Sec = Date.parse(nextBucketStartIso) / 1000 + 3540;
    const peaks = await loadHistoricalPodFloor(
      { range: "24h", granularity: "1h", since: SINCE, until: UNTIL, bucketMs: HOUR_MS },
      {
        env: {
          AIS_METRICS_QUERY_URL: "http://metrics.example.test/",
          AIS_AGENT_PODS_GROUP: "example.test",
        },
        now: () => NOW.getTime(),
        fetch: async (url) => {
          seenUrl = url;
          return Response.json({
            status: "success",
            data: {
              result: [
                {
                  values: [
                    [eval1Sec, "182"],
                    [eval2Sec, "205"],
                  ],
                },
              ],
            },
          });
        },
      },
    );
    const parsedUrl = new URL(seenUrl);
    expect(seenUrl).toContain("http://metrics.example.test/api/v1/query_range?");
    expect(seenUrl).toContain("kube_pod_status_phase");
    expect(seenUrl).toContain("kube_pod_labels");
    expect(seenUrl).toContain("label_app_kubernetes_io_managed_by");
    expect(seenUrl).toContain("label_example_test_provider");
    expect(seenUrl).toContain("kube_pod_deletion_timestamp");
    expect(seenUrl).toContain(encodeURIComponent("[3540s:60s]"));
    expect(Number(parsedUrl.searchParams.get("start"))).toBe(SINCE.getTime() / 1000 + 3540);
    expect(Number(parsedUrl.searchParams.get("end"))).toBe(UNTIL.getTime() / 1000 - 60);
    expect(peaks?.get(Date.parse(bucketStartIso))).toBe(182);
    expect(peaks?.get(Date.parse(nextBucketStartIso))).toBe(205);
  });

  test("rejects AIS_METRICS_QUERY_URL with query string, fragment, or non-http protocol", async () => {
    let called = 0;
    const fakeFetch = async () => {
      called += 1;
      return Response.json({ status: "success", data: { result: [] } });
    };
    const base = { range: "24h" as const, granularity: "1h" as const, since: SINCE, until: UNTIL, bucketMs: HOUR_MS };
    for (const badUrl of [
      "ftp://metrics.example.test",
      "http://metrics.example.test?extra=1",
      "http://metrics.example.test#frag",
    ]) {
      expect(await loadHistoricalPodFloor(base, {
        env: { AIS_METRICS_QUERY_URL: badUrl, AIS_AGENT_PODS_GROUP: "example.test" },
        fetch: fakeFetch,
      })).toBeNull();
    }
    expect(called).toBe(0);
  });

  test("returns null gracefully on 500, malformed JSON, and network errors", async () => {
    const base = { range: "24h" as const, granularity: "1h" as const, since: SINCE, until: UNTIL, bucketMs: HOUR_MS };
    const env = { AIS_METRICS_QUERY_URL: "http://metrics.example.test", AIS_AGENT_PODS_GROUP: "example.test" };

    expect(await loadHistoricalPodFloor(base, {
      env,
      now: () => NOW.getTime(),
      fetch: async () => new Response("boom", { status: 500 }),
    })).toBeNull();

    clearMetricsPodFloorCache();
    expect(await loadHistoricalPodFloor(base, {
      env,
      now: () => NOW.getTime(),
      fetch: async () => new Response("{bad json", { status: 200 }),
    })).toBeNull();

    clearMetricsPodFloorCache();
    expect(await loadHistoricalPodFloor(base, {
      env,
      now: () => NOW.getTime(),
      fetch: async () => { throw new Error("timeout"); },
    })).toBeNull();
  });

  test("GET /api/dashboard/concurrency merges pod floor before computing summaries and never fails on pod floor error", async () => {
    const token = "SYNTHETIC_FIXTURE_console_token_12345";
    const headers = { host: "127.0.0.1:47129", authorization: `Bearer ${token}` };
    const b1 = "2026-12-26T17:00:00.000Z";
    const b2 = "2026-12-26T18:00:00.000Z";
    const app = createApp({
      token,
      port: 47129,
      startedAt: NOW.getTime(),
      gatewayConcurrency: async () => ({
        configured: true,
        series: {
          asOf: NOW.toISOString(),
          range: "24h",
          granularity: "1h",
          since: b1,
          until: "2026-12-26T19:00:00.000Z",
          bucketMs: HOUR_MS,
          rangePeak: 110,
          rangePeakAt: b1,
          averagePeak: 95,
          totalSessions: 120,
          truncated: false,
          coveredFrom: null,
          buckets: [
            { ts: b1, endTs: b2, peak: 110, sessions: 110 },
            { ts: b2, endTs: "2026-12-26T19:00:00.000Z", peak: 80, sessions: 80 },
          ],
        },
      }),
      gatewayAgents: async () => null as unknown as GatewayAgentsDto,
      historicalPodFloor: async () => new Map([[Date.parse(b1), 205]]),
    });

    const res = await app.request("http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h", { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rangePeak: number; rangePeakAt: string; averagePeak: number; buckets: Array<{ ts: string; peak: number }> };
    expect(body.buckets[0]?.peak).toBe(205);
    expect(body.buckets[1]?.peak).toBe(80);
    expect(body.rangePeak).toBe(205);
    expect(body.rangePeakAt).toBe(b1);
    expect(body.averagePeak).toBe(142.5);

    const failingApp = createApp({
      token,
      port: 47129,
      startedAt: NOW.getTime(),
      gatewayConcurrency: async () => ({
        configured: true,
        series: {
          asOf: NOW.toISOString(),
          range: "24h",
          granularity: "1h",
          since: b1,
          until: "2026-12-26T19:00:00.000Z",
          bucketMs: HOUR_MS,
          rangePeak: 110,
          rangePeakAt: b1,
          averagePeak: 95,
          totalSessions: 120,
          truncated: false,
          coveredFrom: null,
          buckets: [
            { ts: b1, endTs: b2, peak: 110, sessions: 110 },
            { ts: b2, endTs: "2026-12-26T19:00:00.000Z", peak: 80, sessions: 80 },
          ],
        },
      }),
      gatewayAgents: async () => null as unknown as GatewayAgentsDto,
      historicalPodFloor: async () => { throw new Error("metrics down"); },
    });
    const resFallback = await failingApp.request("http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h", { headers });
    expect(resFallback.status).toBe(200);
    const fallbackBody = (await resFallback.json()) as { rangePeak: number };
    expect(fallbackBody.rangePeak).toBe(110);
  });

  test("GET /api/dashboard/concurrency persists observed live peaks so transient spikes between sampler ticks do not revert", async () => {
    const token = "SYNTHETIC_FIXTURE_console_token_live_peak";
    const headers = { host: "127.0.0.1:47129", authorization: `Bearer ${token}` };
    const b1 = "2026-12-27T06:00:00.000Z";
    const b1End = "2026-12-27T07:00:00.000Z";
    let persistedPeak = 190;
    let liveTotal = 207;
    const posted: Array<{ sampledAt: string; total: number; byProvider?: Record<string, number> }> = [];
    const app = createApp({
      token,
      port: 47129,
      startedAt: NOW.getTime(),
      gatewayConcurrency: async () => ({
        configured: true,
        series: {
          asOf: NOW.toISOString(),
          range: "24h",
          granularity: "1h",
          since: b1,
          until: b1End,
          bucketMs: HOUR_MS,
          rangePeak: persistedPeak,
          rangePeakAt: b1,
          averagePeak: persistedPeak,
          totalSessions: 50,
          truncated: false,
          coveredFrom: null,
          buckets: [{ ts: b1, endTs: b1End, peak: persistedPeak, sessions: 50, sampled: true }],
        },
      }),
      gatewayAgents: async () => ({
        source: "gateway-sessions",
        rule: "test",
        windowMinutes: 10,
        asOf: NOW.toISOString(),
        total: liveTotal,
        noSessionId: 0,
        truncated: false,
        sessions: [],
        unlisted: [],
        idle: [],
        projects: [],
        notes: [],
        error: null,
        groups: [{ app: "a", provider: "claude", sessions: liveTotal, noSessionId: 0, lastSeen: NOW.toISOString(), identities: [] }],
      }),
      postConcurrencySample: async (sample) => {
        posted.push(sample);
        persistedPeak = Math.max(persistedPeak, sample.total);
        return { ok: true, configured: true };
      },
    });

    // Request 1 observes live spike 207 > 190 and persists it.
    const r1 = await app.request("http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h", { headers });
    expect(r1.status).toBe(200);
    const body1 = (await r1.json()) as { rangePeak: number; buckets: Array<{ peak: number }> };
    expect(body1.rangePeak).toBe(207);
    expect(body1.buckets[0]?.peak).toBe(207);
    expect(posted).toEqual([{ sampledAt: NOW.toISOString(), total: 207, byProvider: { claude: 207 } }]);

    // Request 2 sees live drop back to 190 — peak stays at 207 and does not revert.
    liveTotal = 190;
    const r2 = await app.request("http://127.0.0.1:47129/api/dashboard/concurrency?range=24h&granularity=1h", { headers });
    expect(r2.status).toBe(200);
    const body2 = (await r2.json()) as { rangePeak: number; buckets: Array<{ peak: number }> };
    expect(body2.rangePeak).toBe(207);
    expect(body2.buckets[0]?.peak).toBe(207);
    expect(posted.length).toBe(1);
  });
});

describe("concurrency-sampler", () => {
  test("extracts per-provider counts and posts valid agent snapshots", async () => {
    const posted: Array<{ sampledAt?: string; total: number; byProvider?: Record<string, number> }> = [];
    const agents: GatewayAgentsDto = {
      source: "gateway-sessions",
      rule: "test",
      windowMinutes: 10,
      asOf: NOW.toISOString(),
      total: 205,
      noSessionId: 3,
      truncated: false,
      sessions: [],
      unlisted: [],
      idle: [],
      projects: [],
      notes: [],
      error: null,
      groups: [
        { app: "a", provider: "claude", sessions: 120, noSessionId: 2, lastSeen: NOW.toISOString(), identities: [] },
        { app: "b", provider: "claude", sessions: 50, noSessionId: 0, lastSeen: NOW.toISOString(), identities: [] },
        { app: "c", provider: "codex", sessions: 35, noSessionId: 1, lastSeen: NOW.toISOString(), identities: [] },
      ],
    };
    expect(providerCountsFromAgents(agents)).toEqual({ claude: 170, codex: 35 });

    const sampler = startConcurrencySampler({
      readAgents: async () => agents,
      postSample: async (s) => {
        posted.push(s);
        return { ok: true, configured: true };
      },
      intervalMs: 60_000,
    });
    try {
      await sampler.tick();
      expect(posted).toEqual([
        { sampledAt: NOW.toISOString(), total: 205, byProvider: { claude: 170, codex: 35 } },
      ]);
    } finally {
      sampler.stop();
    }
  });

  test("skips truncated, errored, or null agent snapshots", async () => {
    let calls = 0;
    const base: GatewayAgentsDto = {
      source: "gateway-sessions",
      rule: "test",
      windowMinutes: 10,
      asOf: NOW.toISOString(),
      total: null,
      noSessionId: 0,
      truncated: false,
      sessions: [],
      unlisted: [],
      idle: [],
      projects: [],
      notes: [],
      error: null,
      groups: [],
    };
    const variants: Array<GatewayAgentsDto | null> = [
      null,
      { ...base, total: null },
      { ...base, total: 10, error: "admin unreachable" },
      { ...base, total: 500, truncated: true },
    ];
    for (const v of variants) {
      const s = startConcurrencySampler({
        readAgents: async () => v,
        postSample: async () => { calls += 1; return { ok: true, configured: true }; },
        intervalMs: 60_000,
      });
      await s.tick();
      s.stop();
    }
    expect(calls).toBe(0);
  });

  test("does not post sample if stop() is called while readAgents() is in flight", async () => {
    let posted = 0;
    let resolveRead: ((v: GatewayAgentsDto) => void) | undefined;
    const sampler = startConcurrencySampler({
      readAgents: () => new Promise<GatewayAgentsDto>((resolve) => { resolveRead = resolve; }),
      postSample: async () => { posted += 1; return { ok: true, configured: true }; },
      intervalMs: 60_000,
    });
    const pendingTick = sampler.tick();
    sampler.stop();
    resolveRead?.({
      source: "gateway-sessions",
      rule: "test",
      windowMinutes: 10,
      asOf: NOW.toISOString(),
      total: 42,
      noSessionId: 0,
      truncated: false,
      sessions: [],
      unlisted: [],
      idle: [],
      projects: [],
      notes: [],
      error: null,
      groups: [],
    });
    await pendingTick;
    expect(posted).toBe(0);
  });

  test("filters unrecognised pod fallback provider labels while preserving total", () => {
    const counts = providerCountsFromAgents({
      groups: [
        { app: "agents-claude", provider: "claude", sessions: 204, noSessionId: 0, identities: [], lastSeen: null },
        { app: "", provider: "pi", sessions: 1, noSessionId: 0, identities: [], lastSeen: null },
        { app: "", provider: "zcode", sessions: 2, noSessionId: 0, identities: [], lastSeen: null },
      ],
    });
    expect(counts).toEqual({ claude: 204 });
  });

  test("rejects AIS_METRICS_QUERY_URL with empty query or fragment delimiter", async () => {
    let called = false;
    for (const badUrl of ["http://metrics.example.test:8427?", "http://metrics.example.test:8427#"]) {
      const res = await loadHistoricalPodFloor(
        { range: "24h", granularity: "1h", since: SINCE, until: UNTIL, bucketMs: HOUR_MS },
        {
          env: { AIS_METRICS_QUERY_URL: badUrl, AIS_AGENT_PODS_GROUP: "agents.example.test" },
          fetch: async () => { called = true; return new Response("ok"); },
        },
      );
      expect(res).toBeNull();
    }
    expect(called).toBe(false);
  });

  test("preserves sampled buckets before coveredFrom in GET /api/dashboard/concurrency", async () => {
    const token = "SYNTHETIC_FIXTURE_console_token_12345";
    const app = createApp({
      token,
      port: 47129,
      startedAt: NOW.getTime(),
      gatewayConcurrency: async () => ({
        configured: true,
        series: {
          asOf: NOW.toISOString(),
          range: "24h",
          granularity: "1h",
          since: "2026-12-26T07:00:00.000Z",
          until: "2026-12-27T07:00:00.000Z",
          bucketMs: HOUR_MS,
          rangePeak: 205,
          rangePeakAt: "2026-12-26T10:00:00.000Z",
          averagePeak: 68.3,
          totalSessions: 1,
          truncated: true,
          coveredFrom: "2026-12-27T05:00:00.000Z",
          buckets: [
            { ts: "2026-12-26T10:00:00.000Z", endTs: "2026-12-26T11:00:00.000Z", peak: 205, sessions: 0, sampled: true },
            { ts: "2026-12-27T05:00:00.000Z", endTs: "2026-12-27T06:00:00.000Z", peak: 0, sessions: 0 },
            { ts: "2026-12-27T06:00:00.000Z", endTs: "2026-12-27T07:00:00.000Z", peak: 0, sessions: 0 },
          ],
        },
      }),
      gatewayAgents: async () => null as unknown as GatewayAgentsDto,
    });
    const res = await app.request("/api/dashboard/concurrency?range=24h&granularity=1h", {
      headers: { host: "127.0.0.1:47129", authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rangePeak: number | null; averagePeak: number | null; truncated: boolean; buckets: Array<{ ts: string; peak: number; sampled?: boolean }> };
    expect(body.truncated).toBe(true);
    expect(body.rangePeak).toBe(205);
    expect(body.averagePeak).toBe(68.3);
    expect(body.buckets.length).toBe(3);
    expect(body.buckets[0]?.sampled).toBe(true);
  });
});
