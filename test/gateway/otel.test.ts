import { afterEach, describe, expect, test } from "bun:test";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { PrometheusMetrics, noopMetrics } from "../../src/gateway/metrics.ts";
import {
  OtelExporter,
  createOtelExporterFromEnv,
  formatTraceparent,
  msToUnixNanoString,
  parseTraceparent,
  randomSpanId,
  randomTraceId,
  resolveOtlpTracesEndpoint,
  type OtlpExportPayload,
  type OtlpSpan,
} from "../../src/gateway/otel.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

const NOW = new Date("2026-12-04T10:00:00.000Z");

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const exporters: OtelExporter[] = [];
const ledgers: LedgerBuffer[] = [];

afterEach(async () => {
  for (const exp of exporters.splice(0)) await exp.close();
  for (const l of ledgers.splice(0)) await l.close();
  for (const s of servers.splice(0)) await s.stop(true);
});

function attrMap(span: OtlpSpan): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const kv of span.attributes) {
    if ("stringValue" in kv.value) out[kv.key] = kv.value.stringValue;
    else if ("intValue" in kv.value) out[kv.key] = Number(kv.value.intValue);
  }
  return out;
}

function baseApp(over: Partial<GatewayApp> = {}): GatewayApp {
  return {
    name: "otel-app",
    owner: "owner",
    namespace: "agents", consumer: "agents",
    provider: "claude",
    style: "anthropic",
    target: { kind: "pin", identity: "alpha" },
    state: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

describe("gateway OTLP traceparent and endpoint config", () => {
  test("parses valid W3C traceparent and rejects invalid forms", () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const spanId = "00f067aa0ba902b7";
    expect(parseTraceparent(`00-${traceId}-${spanId}-01`)).toEqual({
      traceId,
      parentSpanId: spanId,
      traceFlags: "01",
    });
    expect(parseTraceparent(`  00-${traceId}-${spanId}-00  `)).toEqual({
      traceId,
      parentSpanId: spanId,
      traceFlags: "00",
    });
    expect(parseTraceparent(undefined)).toBeUndefined();
    expect(parseTraceparent("")).toBeUndefined();
    expect(parseTraceparent(`ff-${traceId}-${spanId}-01`)).toBeUndefined();
    expect(parseTraceparent(`01-${traceId}-${spanId}-01`)).toBeUndefined();
    expect(parseTraceparent(`00-${"0".repeat(32)}-${spanId}-01`)).toBeUndefined();
    expect(parseTraceparent(`00-${traceId}-${"0".repeat(16)}-01`)).toBeUndefined();
    expect(parseTraceparent(`00-${traceId.toUpperCase()}-${spanId}-01`)).toBeUndefined();
    expect(parseTraceparent("not-a-traceparent")).toBeUndefined();

    expect(formatTraceparent(traceId, spanId, "01")).toBe(`00-${traceId}-${spanId}-01`);
  });

  test("generates non-zero random IDs and exact nanosecond strings", () => {
    const tid = randomTraceId();
    const sid = randomSpanId();
    expect(tid).toMatch(/^[0-9a-f]{32}$/);
    expect(tid).not.toBe("0".repeat(32));
    expect(sid).toMatch(/^[0-9a-f]{16}$/);
    expect(sid).not.toBe("0".repeat(16));
    expect(msToUnixNanoString(1700000000123)).toBe("1700000000123000000");
  });

  test("resolves OTLP traces endpoint and stays disabled when unset", () => {
    expect(resolveOtlpTracesEndpoint({})).toBeUndefined();
    expect(createOtelExporterFromEnv({})).toBeUndefined();
    expect(resolveOtlpTracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "   " })).toBeUndefined();
    expect(resolveOtlpTracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "ftp://localhost:4318" })).toBeUndefined();

    expect(resolveOtlpTracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" })).toBe("http://127.0.0.1:4318/v1/traces");
    expect(resolveOtlpTracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318/" })).toBe("http://127.0.0.1:4318/v1/traces");
    expect(resolveOtlpTracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318/v1/traces" })).toBe("http://127.0.0.1:4318/v1/traces");
    expect(resolveOtlpTracesEndpoint({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4319/custom/traces",
    })).toBe("http://127.0.0.1:4319/custom/traces");
  });
});

describe("OtelExporter batching, drops, and redaction", () => {
  test("batches and flushes OTLP JSON spans to a loopback collector", async () => {
    const received: OtlpExportPayload[] = [];
    const collector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        expect(req.method).toBe("POST");
        expect(new URL(req.url).pathname).toBe("/v1/traces");
        expect(req.headers.get("content-type")).toBe("application/json");
        received.push((await req.json()) as OtlpExportPayload);
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    servers.push(collector);

    const exporter = new OtelExporter({
      endpoint: `http://127.0.0.1:${collector.port}/v1/traces`,
      serviceName: "ais-gateway-test",
      maxBatchSize: 2,
      flushIntervalMs: 60_000,
    });
    exporters.push(exporter);

    const t1 = exporter.startRequest(undefined);
    const t2 = exporter.startRequest(undefined);
    const t3 = exporter.startRequest(undefined);

    exporter.recordRootSpan({
      traceId: t1.traceId,
      spanId: t1.rootSpanId,
      startTimeMs: NOW.getTime(),
      endTimeMs: NOW.getTime() + 10,
      provider: "claude",
      model: "claude-sonnet-4-5",
      app: "app-a",
      identity: "id-a",
      routeKind: "model",
      httpStatus: 200,
      status: "ok",
    });
    exporter.recordRootSpan({
      traceId: t2.traceId,
      spanId: t2.rootSpanId,
      startTimeMs: NOW.getTime(),
      endTimeMs: NOW.getTime() + 20,
      provider: "codex",
      model: "gpt-5",
      app: "app-b",
      identity: "id-b",
      routeKind: "model",
      httpStatus: 200,
      status: "ok",
    });
    exporter.recordRootSpan({
      traceId: t3.traceId,
      spanId: t3.rootSpanId,
      startTimeMs: NOW.getTime(),
      endTimeMs: NOW.getTime() + 30,
      provider: "gemini",
      app: "app-c",
      identity: "id-c",
      routeKind: "model",
      httpStatus: 500,
      status: "upstream_error",
      reason: "upstream_failed",
    });

    await exporter.close();

    const allSpans = received.flatMap((p) => p.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
    expect(allSpans.length).toBe(3);
    expect(exporter.exported).toBe(3);
    expect(exporter.dropped).toBe(0);
    expect(received[0]?.resourceSpans[0]?.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "ais-gateway-test" } },
    ]);
  });

  test("enforces bounded queue drops and counts failed exports", async () => {
    const warnings: string[] = [];
    const failingCollector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("down", { status: 503 });
      },
    });
    servers.push(failingCollector);

    const exporter = new OtelExporter({
      endpoint: `http://127.0.0.1:${failingCollector.port}/v1/traces`,
      maxQueueSize: 3,
      maxBatchSize: 10,
      flushIntervalMs: 60_000,
      onWarn: (m) => warnings.push(m),
    });
    exporters.push(exporter);

    for (let i = 0; i < 5; i++) {
      const t = exporter.startRequest(undefined);
      exporter.recordRootSpan({
        traceId: t.traceId,
        spanId: t.rootSpanId,
        startTimeMs: NOW.getTime(),
        endTimeMs: NOW.getTime() + i,
        provider: "claude",
        app: "app",
        identity: "id",
        routeKind: "model",
        httpStatus: 200,
        status: "ok",
      });
    }

    expect(exporter.depth).toBe(3);
    expect(exporter.dropped).toBe(2);

    const metrics = new PrometheusMetrics({
      ledgerDepth: () => 0,
      ledgerDropped: () => 0,
      otelDropped: () => exporter.dropped,
      otelQueueDepth: () => exporter.depth,
    });
    expect(metrics.render()).toContain("ais_gateway_otel_spans_dropped_total 2");
    expect(metrics.render()).toContain("ais_gateway_otel_queue_depth 3");

    await exporter.flush();
    expect(exporter.depth).toBe(0);
    expect(exporter.dropped).toBe(5);
    expect(warnings.some((w) => w.includes("HTTP 503"))).toBe(true);

    await exporter.close();
    const afterClose = exporter.startRequest(undefined);
    exporter.recordRootSpan({
      traceId: afterClose.traceId,
      spanId: afterClose.rootSpanId,
      startTimeMs: NOW.getTime(),
      endTimeMs: NOW.getTime(),
      provider: "claude",
      app: "app",
      identity: "id",
      routeKind: "model",
      httpStatus: 200,
      status: "ok",
    });
    expect(exporter.dropped).toBe(6);
  });

  test("redacts secret-shaped strings passed into span metadata fields", async () => {
    const received: OtlpExportPayload[] = [];
    const collector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        received.push((await req.json()) as OtlpExportPayload);
        return new Response("{}", { status: 200 });
      },
    });
    servers.push(collector);

    const exporter = new OtelExporter({
      endpoint: `http://127.0.0.1:${collector.port}/v1/traces`,
      flushIntervalMs: 60_000,
    });
    exporters.push(exporter);

    const t = exporter.startRequest(undefined);
    exporter.recordRootSpan({
      traceId: t.traceId,
      spanId: t.rootSpanId,
      startTimeMs: NOW.getTime(),
      endTimeMs: NOW.getTime() + 5,
      provider: "claude",
      model: "sk-SYNTHETIC_FIXTURE_SECRET_MODEL",
      app: "app",
      identity: "id",
      routeKind: "model",
      httpStatus: 400,
      status: "rejected",
      reason: "Bearer SYNTHETIC_FIXTURE_TOKEN_VALUE",
    });

    await exporter.flush();
    const body = JSON.stringify(received);
    expect(body).not.toContain("SYNTHETIC_FIXTURE");
    const span = received[0]!.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
    const attrs = attrMap(span);
    expect(attrs["gen_ai.request.model"]).toBe("[redacted]");
    expect(attrs["ais.reason"]).toBe("[redacted]");
  });
});

describe("gateway proxy OTLP integration", () => {
  test("emits metadata-only root and attempt spans with traceparent propagation", async () => {
    const received: OtlpExportPayload[] = [];
    const collector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        received.push((await req.json()) as OtlpExportPayload);
        return new Response("{}", { status: 200 });
      },
    });
    servers.push(collector);

    const seenUpstreamHeaders: Headers[] = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seenUpstreamHeaders.push(new Headers(req.headers));
        await req.text();
        return new Response(
          JSON.stringify({
            id: "msg_1",
            type: "message",
            model: "claude-sonnet-4-5",
            content: [{ type: "text", text: "TOP_SECRET_RESPONSE_CONTENT_DO_NOT_EXPORT" }],
            usage: {
              input_tokens: 120,
              output_tokens: 45,
              cache_read_input_tokens: 30,
              cache_creation_input_tokens: 15,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    servers.push(upstream);

    const store = new MemoryGatewayStore();
    const appCfg = baseApp();
    await store.putApp(appCfg);
    const tok = generateToken();
    await store.addToken({ app: appCfg.name, prefix: tok.prefix, hash: tok.hash, createdAt: NOW.toISOString() });

    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    ledgers.push(ledger);

    const otel = new OtelExporter({
      endpoint: `http://127.0.0.1:${collector.port}/v1/traces`,
      flushIntervalMs: 60_000,
    });
    exporters.push(otel);

    const deps: GatewayDeps = {
      sleep: async () => {},
      store,
      ledger,
      otel,
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-SYNTHETIC_FIXTURE-${identity}` }),
        refreshAfter401: async (_p: string, identity: string) => ({ identity, accessToken: `fresh-SYNTHETIC_FIXTURE-${identity}` }),
      } as unknown as GatewayDeps["creds"],
      usageFor: async () => ({ status: "live", maxUtilization: 10, capturedAt: NOW.toISOString() }),
      poolMembers: async () => ["alpha"],
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, init);
      }) as typeof fetch,
      now: () => NOW,
      metrics: noopMetrics,
      log: () => {},
    };

    const gw = createGatewayApp(deps);
    const incomingTraceId = "11111111111111112222222222222222";
    const incomingParentId = "3333333333333333";
    const res = await gw.fetch(
      new Request(`http://gateway.test/${appCfg.name}/v1/messages?secret_q=DO_NOT_EXPORT_QUERY`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": tok.token,
          "user-agent": "claude-cli/2.1.321",
          "x-custom-secret": "DO_NOT_EXPORT_HEADER",
          traceparent: `00-${incomingTraceId}-${incomingParentId}-01`,
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-5",
          messages: [{ role: "user", content: "TOP_SECRET_PROMPT_CONTENT_DO_NOT_EXPORT" }],
        }),
      }),
    );
    expect(res.status).toBe(200);
    await res.text();
    await otel.flush();

    const spans = received.flatMap((p) => p.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
    expect(spans.length).toBe(2);

    const serialized = JSON.stringify(received);
    expect(serialized).not.toContain("TOP_SECRET_PROMPT_CONTENT_DO_NOT_EXPORT");
    expect(serialized).not.toContain("TOP_SECRET_RESPONSE_CONTENT_DO_NOT_EXPORT");
    expect(serialized).not.toContain("DO_NOT_EXPORT_HEADER");
    expect(serialized).not.toContain("DO_NOT_EXPORT_QUERY");
    expect(serialized).not.toContain(tok.token);
    expect(serialized).not.toContain("SYNTHETIC_FIXTURE");

    const root = spans.find((s) => s.name === "gen_ai.request");
    const child = spans.find((s) => s.name === "gen_ai.upstream.attempt");
    expect(root).toBeDefined();
    expect(child).toBeDefined();

    expect(root!.traceId).toBe(incomingTraceId);
    expect(root!.parentSpanId).toBe(incomingParentId);
    expect(child!.traceId).toBe(incomingTraceId);
    expect(child!.parentSpanId).toBe(root!.spanId);

    // Outgoing upstream request received propagated traceparent referencing the attempt child span.
    expect(seenUpstreamHeaders[0]?.get("traceparent")).toBe(`00-${incomingTraceId}-${child!.spanId}-01`);

    const rootAttrs = attrMap(root!);
    expect(rootAttrs["gen_ai.system"]).toBe("claude");
    expect(rootAttrs["gen_ai.provider.name"]).toBe("claude");
    expect(rootAttrs["gen_ai.request.model"]).toBe("claude-sonnet-4-5");
    expect(rootAttrs["ais.app"]).toBe("otel-app");
    expect(rootAttrs["ais.identity"]).toBe("alpha");
    expect(rootAttrs["ais.route_kind"]).toBe("model");
    expect(rootAttrs["http.response.status_code"]).toBe(200);
    expect(rootAttrs["ais.status"]).toBe("ok");
    expect(rootAttrs["gen_ai.usage.input_tokens"]).toBe(120);
    expect(rootAttrs["gen_ai.usage.output_tokens"]).toBe(45);
    expect(rootAttrs["gen_ai.usage.cache_read.input_tokens"]).toBe(30);
    expect(rootAttrs["gen_ai.usage.cache_creation.input_tokens"]).toBe(15);

    const childAttrs = attrMap(child!);
    expect(childAttrs["ais.attempt"]).toBe(1);
    expect(childAttrs["ais.identity"]).toBe("alpha");
    expect(childAttrs["http.response.status_code"]).toBe(200);
    expect(child!.status.code).toBe(1);
  });

  test("emits one child span per failover attempt with error status on failed attempt", async () => {
    const received: OtlpExportPayload[] = [];
    const collector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        received.push((await req.json()) as OtlpExportPayload);
        return new Response("{}", { status: 200 });
      },
    });
    servers.push(collector);

    let call = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        call += 1;
        await req.text();
        if (call === 1) {
          return new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }), {
            status: 429,
            headers: {
              "content-type": "application/json",
              "anthropic-ratelimit-unified-status": "rejected",
              "anthropic-ratelimit-unified-reset": String(Math.floor(NOW.getTime() / 1000) + 3600),
            },
          });
        }
        return new Response(
          JSON.stringify({
            id: "msg_2",
            type: "message",
            model: "claude-sonnet-4-5",
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    servers.push(upstream);

    const store = new MemoryGatewayStore();
    const appCfg = baseApp({ name: "pool-app", target: { kind: "pool" } });
    await store.putApp(appCfg);
    const tok = generateToken();
    await store.addToken({ app: appCfg.name, prefix: tok.prefix, hash: tok.hash, createdAt: NOW.toISOString() });

    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    ledgers.push(ledger);

    const otel = new OtelExporter({
      endpoint: `http://127.0.0.1:${collector.port}/v1/traces`,
      flushIntervalMs: 60_000,
    });
    exporters.push(otel);

    const usageMap: Record<string, PoolUsage> = {
      a: { status: "live", maxUtilization: 10, capturedAt: NOW.toISOString() },
      b: { status: "live", maxUtilization: 20, capturedAt: NOW.toISOString() },
    };

    const deps: GatewayDeps = {
      sleep: async () => {},
      store,
      ledger,
      otel,
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-SYNTHETIC_FIXTURE-${identity}` }),
        refreshAfter401: async (_p: string, identity: string) => ({ identity, accessToken: `fresh-SYNTHETIC_FIXTURE-${identity}` }),
      } as unknown as GatewayDeps["creds"],
      usageFor: async (_p, identity) => usageMap[identity],
      poolMembers: async () => ["a", "b"],
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, init);
      }) as typeof fetch,
      now: () => NOW,
      metrics: noopMetrics,
      log: () => {},
    };

    const gw = createGatewayApp(deps);
    const res = await gw.fetch(
      new Request(`http://gateway.test/${appCfg.name}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": tok.token, "user-agent": "claude-cli/2.1.321" },
        body: JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(res.status).toBe(200);
    await res.text();
    await otel.flush();

    const spans = received.flatMap((p) => p.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
    const root = spans.find((s) => s.name === "gen_ai.request")!;
    const attempts = spans
      .filter((s) => s.name === "gen_ai.upstream.attempt")
      .sort((x, y) => (attrMap(x)["ais.attempt"] as number) - (attrMap(y)["ais.attempt"] as number));

    expect(attempts.length).toBe(2);
    expect(root.parentSpanId).toBeUndefined();
    expect(root.traceId).toMatch(/^[0-9a-f]{32}$/);

    const a1 = attrMap(attempts[0]!);
    const a2 = attrMap(attempts[1]!);
    expect(attempts[0]!.traceId).toBe(root.traceId);
    expect(attempts[0]!.parentSpanId).toBe(root.spanId);
    expect(a1["ais.attempt"]).toBe(1);
    expect(a1["ais.identity"]).toBe("a");
    expect(a1["http.response.status_code"]).toBe(429);
    expect(attempts[0]!.status.code).toBe(2);

    expect(attempts[1]!.traceId).toBe(root.traceId);
    expect(attempts[1]!.parentSpanId).toBe(root.spanId);
    expect(a2["ais.attempt"]).toBe(2);
    expect(a2["ais.identity"]).toBe("b");
    expect(a2["http.response.status_code"]).toBe(200);
    expect(attempts[1]!.status.code).toBe(1);

    const rootAttrs = attrMap(root);
    expect(rootAttrs["ais.identity"]).toBe("b");
    expect(rootAttrs["ais.status"]).toBe("ok");
  });

  test("is a no-op with zero collector traffic when disabled", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        await req.text();
        return new Response(JSON.stringify({ id: "msg_noop", usage: { input_tokens: 1, output_tokens: 1 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    servers.push(upstream);

    const store = new MemoryGatewayStore();
    const appCfg = baseApp({ name: "noop-app" });
    await store.putApp(appCfg);
    const tok = generateToken();
    await store.addToken({ app: appCfg.name, prefix: tok.prefix, hash: tok.hash, createdAt: NOW.toISOString() });

    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    ledgers.push(ledger);

    let fetchCalls = 0;
    const gw = createGatewayApp({
      sleep: async () => {},
      store,
      ledger,
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-SYNTHETIC_FIXTURE-${identity}` }),
        refreshAfter401: async (_p: string, identity: string) => ({ identity, accessToken: `fresh-SYNTHETIC_FIXTURE-${identity}` }),
      } as unknown as GatewayDeps["creds"],
      usageFor: async () => ({ status: "live", maxUtilization: 10, capturedAt: NOW.toISOString() }),
      poolMembers: async () => ["alpha"],
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        fetchCalls += 1;
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, init);
      }) as typeof fetch,
      now: () => NOW,
      metrics: noopMetrics,
      log: () => {},
    });

    const res = await gw.fetch(
      new Request(`http://gateway.test/${appCfg.name}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": tok.token, "user-agent": "claude-cli/2.1.321" },
        body: JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(res.status).toBe(200);
    await res.text();
    expect(fetchCalls).toBe(1);
  });
});
