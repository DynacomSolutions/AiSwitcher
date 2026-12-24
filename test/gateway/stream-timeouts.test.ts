import { afterEach, describe, expect, test } from "bun:test";
import {
  createGatewayApp,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS,
  streamIdleTimeoutFromEnv,
  upstreamHeadersTimeoutFromEnv,
  type GatewayDeps,
} from "../../src/gateway/app.ts";
import { GATEWAY_ERROR_HEADER } from "../../src/gateway/errors.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

const T0 = new Date("2026-12-24T00:00:00.000Z");
const ENC = new TextEncoder();
const DEC = new TextDecoder();

function makeMetrics(): PrometheusMetrics {
  return new PrometheusMetrics({
    ledgerDepth: () => 0,
    ledgerDropped: () => 0,
  });
}

function metricValue(text: string, provider: string, phase: "headers" | "idle"): number {
  const re = new RegExp(`^ais_gateway_stream_timeouts_total\\{provider="${provider}",phase="${phase}"\\}\\s+(\\d+(?:\\.\\d+)?)$`, "m");
  const m = re.exec(text);
  return m ? Number(m[1]) : 0;
}

function requestLogs(lines: string[]): Array<Record<string, unknown>> {
  return lines
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    })
    .filter((obj): obj is Record<string, unknown> => obj !== undefined && obj.event === "request");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("gateway upstream headers timeout, stream idle timeout, and abort cleanup", () => {
  const ledgers: LedgerBuffer[] = [];

  afterEach(async () => {
    while (ledgers.length > 0) {
      await ledgers.pop()!.close();
    }
  });

  async function setup(
    app: GatewayApp,
    fetchImpl: typeof fetch,
    opts: { upstreamHeadersTimeoutMs?: number; streamIdleTimeoutMs?: number } = {},
  ) {
    const store = new MemoryGatewayStore();
    await store.putApp(app);
    const t = generateToken();
    await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: T0.toISOString() });
    const ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
    ledgers.push(ledger);
    const rows: Array<{ status: string; httpStatus: number; provider: string }> = [];
    const origPush = ledger.push.bind(ledger);
    ledger.push = ((r: { status: string; httpStatus: number; provider: string }) => {
      rows.push({ status: r.status, httpStatus: r.httpStatus, provider: r.provider });
      return origPush(r as never);
    }) as typeof ledger.push;
    const logs: string[] = [];
    const metrics = makeMetrics();
    const deps: GatewayDeps = {
      store,
      ledger,
      creds: {
        get: async (_p: string, id: string) => ({
          identity: id,
          accessToken: `tok-${id}`,
          ...(app.provider === "gemini" ? { projectId: "proj-test", geminiRoute: "antigravity" as const } : {}),
        }),
        refreshAfter401: async () => {
          throw new Error("unused");
        },
        ...(app.provider === "gemini" ? { geminiRouteOf: async () => "antigravity" as const } : {}),
      } as unknown as GatewayDeps["creds"],
      usageFor: async () => undefined,
      poolMembers: async () => ["acct-a"],
      fetch: fetchImpl,
      now: () => T0,
      metrics,
      log: (line) => logs.push(line),
      ...opts,
    };
    return { gw: createGatewayApp(deps), token: t.token, logs, metrics, rows };
  }

  function claudeApp(name = "claude-app"): GatewayApp {
    return {
      name,
      owner: "o",
      namespace: "agents",
      consumer: "agents",
      provider: "claude",
      style: "anthropic",
      target: { kind: "pin", identity: "acct-a" },
      state: "active",
      createdAt: T0.toISOString(),
    };
  }

  function codexApp(name = "codex-app"): GatewayApp {
    return {
      name,
      owner: "o",
      namespace: "agents",
      consumer: "agents",
      provider: "codex",
      style: "openai",
      target: { kind: "pin", identity: "acct-a" },
      state: "active",
      createdAt: T0.toISOString(),
    };
  }

  function geminiApp(name = "gemini-app"): GatewayApp {
    return {
      name,
      owner: "o",
      namespace: "agents",
      consumer: "agents",
      provider: "gemini",
      style: "gemini",
      target: { kind: "pin", identity: "acct-a" },
      state: "active",
      createdAt: T0.toISOString(),
    };
  }

  test("env parsers return defaults, accept 0 to disable, and ignore invalid values", () => {
    expect(upstreamHeadersTimeoutFromEnv({})).toBe(DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS);
    expect(streamIdleTimeoutFromEnv({})).toBe(DEFAULT_STREAM_IDLE_TIMEOUT_MS);
    expect(upstreamHeadersTimeoutFromEnv({ AIS_GATEWAY_UPSTREAM_HEADERS_TIMEOUT_MS: "0" })).toBe(0);
    expect(streamIdleTimeoutFromEnv({ AIS_GATEWAY_STREAM_IDLE_TIMEOUT_MS: "0" })).toBe(0);
    expect(upstreamHeadersTimeoutFromEnv({ AIS_GATEWAY_UPSTREAM_HEADERS_TIMEOUT_MS: "45000" })).toBe(45_000);
    expect(streamIdleTimeoutFromEnv({ AIS_GATEWAY_STREAM_IDLE_TIMEOUT_MS: "90000" })).toBe(90_000);
    expect(upstreamHeadersTimeoutFromEnv({ AIS_GATEWAY_UPSTREAM_HEADERS_TIMEOUT_MS: "-5" })).toBe(DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS);
    expect(streamIdleTimeoutFromEnv({ AIS_GATEWAY_STREAM_IDLE_TIMEOUT_MS: "not-a-number" })).toBe(DEFAULT_STREAM_IDLE_TIMEOUT_MS);
  });

  test("upstream headers timeout returns 504, aborts upstream fetch, logs durationMs, and increments metric", async () => {
    let upstreamSignal: AbortSignal | undefined;
    const { gw, token, logs, metrics, rows } = await setup(
      claudeApp(),
      ((_input, init) => {
        upstreamSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      { upstreamHeadersTimeoutMs: 60, streamIdleTimeoutMs: 200 },
    );

    const res = await gw.request("http://gw.test/claude-app/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.321",
      },
      body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
    });

    expect(res.status).toBe(504);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_headers_timeout");
    expect(upstreamSignal?.aborted).toBe(true);
    expect(metricValue(metrics.render(), "claude", "headers")).toBe(1);
    expect(metricValue(metrics.render(), "claude", "idle")).toBe(0);

    const reqLogs = requestLogs(logs);
    expect(reqLogs).toHaveLength(1);
    expect(reqLogs[0]?.status).toBe("upstream_headers_timeout");
    expect(reqLogs[0]?.http).toBe(504);
    expect(typeof reqLogs[0]?.durationMs).toBe("number");
    expect((reqLogs[0]?.durationMs as number) >= 40).toBe(true);
    expect(rows).toEqual([{ status: "upstream_headers_timeout", httpStatus: 504, provider: "claude" }]);
  });

  test("mid-stream chunk idle timeout aborts upstream, cancels reader, errors downstream, logs idleMs/durationMs, and increments metric", async () => {
    let upstreamSignal: AbortSignal | undefined;
    let upstreamCancelled = false;
    const { gw, token, logs, metrics, rows } = await setup(
      claudeApp(),
      (async (_input, init) => {
        upstreamSignal = init?.signal ?? undefined;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(ENC.encode('event: message_start\ndata: {"type":"message_start"}\n\n'));
            // Stall indefinitely without closing or emitting another chunk.
          },
          cancel() {
            upstreamCancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as typeof fetch,
      { upstreamHeadersTimeoutMs: 200, streamIdleTimeoutMs: 70 },
    );

    const res = await gw.request("http://gw.test/claude-app/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.321",
      },
      body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
    });

    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(DEC.decode(first.value)).toContain("message_start");

    let streamErr: unknown;
    try {
      await reader.read();
    } catch (err) {
      streamErr = err;
    }

    expect(streamErr).toBeInstanceOf(Error);
    expect((streamErr as Error).message).toContain("idle timeout");
    expect(upstreamSignal?.aborted).toBe(true);
    expect(upstreamCancelled).toBe(true);
    expect(metricValue(metrics.render(), "claude", "idle")).toBe(1);
    expect(metricValue(metrics.render(), "claude", "headers")).toBe(0);

    const reqLogs = requestLogs(logs);
    expect(reqLogs).toHaveLength(1);
    expect(reqLogs[0]?.status).toBe("stream_idle_timeout");
    expect(reqLogs[0]?.tap).toBe("aborted");
    expect(typeof reqLogs[0]?.durationMs).toBe("number");
    expect(typeof reqLogs[0]?.idleMs).toBe("number");
    expect((reqLogs[0]?.idleMs as number) >= 50).toBe(true);
    expect(rows).toEqual([{ status: "stream_idle_timeout", httpStatus: 200, provider: "claude" }]);
  });

  test("streaming request emitting chunks within the idle window succeeds even when total duration exceeds both timeouts", async () => {
    const { gw, token, logs, metrics } = await setup(
      claudeApp(),
      (async () => {
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(ENC.encode('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4","usage":{"input_tokens":5,"output_tokens":0}}}\n\n'));
            await delay(35);
            controller.enqueue(ENC.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n'));
            await delay(35);
            controller.enqueue(ENC.encode('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":3}}\n\n'));
            await delay(35);
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as unknown as typeof fetch,
      { upstreamHeadersTimeoutMs: 80, streamIdleTimeoutMs: 80 },
    );

    const res = await gw.request("http://gw.test/claude-app/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.321",
      },
      body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("message_start");
    expect(text).toContain("content_block_delta");
    expect(text).toContain("message_delta");
    expect(metricValue(metrics.render(), "claude", "headers")).toBe(0);
    expect(metricValue(metrics.render(), "claude", "idle")).toBe(0);

    const reqLogs = requestLogs(logs);
    expect(reqLogs).toHaveLength(1);
    expect(reqLogs[0]?.status).toBe("ok");
  });

  test("req.signal abort during open stream calls ctrl.abort(), cancels upstream reader, and clears idle timer", async () => {
    let upstreamSignal: AbortSignal | undefined;
    let upstreamCancelled = false;
    const { gw, token, logs, metrics } = await setup(
      claudeApp(),
      (async (_input, init) => {
        upstreamSignal = init?.signal ?? undefined;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(ENC.encode('event: message_start\ndata: {"type":"message_start"}\n\n'));
          },
          cancel() {
            upstreamCancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as typeof fetch,
      { upstreamHeadersTimeoutMs: 200, streamIdleTimeoutMs: 80 },
    );

    const reqCtrl = new AbortController();
    const res = await gw.request("http://gw.test/claude-app/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.321",
      },
      body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
      signal: reqCtrl.signal,
    });

    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    // Trigger a pending pull, then abort the client request signal before idle timeout fires.
    const pendingRead = reader.read().catch(() => ({ done: true, value: undefined }));
    reqCtrl.abort();
    await pendingRead;

    // Wait past streamIdleTimeoutMs to prove the idle timer was cleared and does not fire later.
    await delay(110);

    expect(upstreamSignal?.aborted).toBe(true);
    expect(upstreamCancelled).toBe(true);
    expect(metricValue(metrics.render(), "claude", "idle")).toBe(0);

    const reqLogs = requestLogs(logs);
    expect(reqLogs).toHaveLength(1);
    expect(reqLogs[0]?.status).toBe("client_aborted");
    expect(typeof reqLogs[0]?.durationMs).toBe("number");
  });

  test("setting timeouts to 0 disables both headers and idle timeouts cleanly", async () => {
    const { gw, token, logs, metrics } = await setup(
      claudeApp(),
      (async () => {
        await delay(60);
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(ENC.encode('event: message_start\ndata: {"type":"message_start"}\n\n'));
            await delay(60);
            controller.enqueue(ENC.encode('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":1}}\n\n'));
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as unknown as typeof fetch,
      { upstreamHeadersTimeoutMs: 0, streamIdleTimeoutMs: 0 },
    );

    const res = await gw.request("http://gw.test/claude-app/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.321",
      },
      body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("message_delta");
    expect(metricValue(metrics.render(), "claude", "headers")).toBe(0);
    expect(metricValue(metrics.render(), "claude", "idle")).toBe(0);
    expect(requestLogs(logs)[0]?.status).toBe("ok");
  });

  test("provider parity: Gemini and Codex enforce both headers timeout and mid-stream idle timeout", async () => {
    // 1. Gemini headers timeout
    {
      let aborted = false;
      const { gw, token, logs, metrics } = await setup(
        geminiApp(),
        ((_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("aborted", "AbortError"));
            }, { once: true });
          })) as typeof fetch,
        { upstreamHeadersTimeoutMs: 50, streamIdleTimeoutMs: 200 },
      );

      const res = await gw.request("http://gw.test/gemini-app/v1internal:streamGenerateContent?alt=sse", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "antigravity/1.5.20",
        },
        body: JSON.stringify({ model: "gemini-2.5-pro", request: { contents: [] } }),
      });

      expect(res.status).toBe(504);
      expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_headers_timeout");
      const json = (await res.json()) as { error?: { code?: number; status?: string } };
      expect(json.error?.code).toBe(504);
      expect(json.error?.status).toBe("DEADLINE_EXCEEDED");
      expect(aborted).toBe(true);
      expect(metricValue(metrics.render(), "gemini", "headers")).toBe(1);
      expect(requestLogs(logs)[0]?.status).toBe("upstream_headers_timeout");
    }

    // 2. Gemini mid-stream idle timeout
    {
      let aborted = false;
      let cancelled = false;
      const { gw, token, logs, metrics } = await setup(
        geminiApp(),
        (async (_input, init) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
          }, { once: true });
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(ENC.encode('data: {"response":{"candidates":[{"content":{"parts":[{"text":"hello"}]}}]}}\n\n'));
            },
            cancel() {
              cancelled = true;
            },
          });
          return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
        }) as typeof fetch,
        { upstreamHeadersTimeoutMs: 200, streamIdleTimeoutMs: 60 },
      );

      const res = await gw.request("http://gw.test/gemini-app/v1internal:streamGenerateContent?alt=sse", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "antigravity/1.5.20",
        },
        body: JSON.stringify({ model: "gemini-2.5-pro", request: { contents: [] } }),
      });

      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      await expect(reader.read()).rejects.toThrow("idle timeout");
      expect(aborted).toBe(true);
      expect(cancelled).toBe(true);
      expect(metricValue(metrics.render(), "gemini", "idle")).toBe(1);
      expect(requestLogs(logs)[0]?.status).toBe("stream_idle_timeout");
      expect(typeof requestLogs(logs)[0]?.idleMs).toBe("number");
    }

    // 3. Codex headers timeout
    {
      let aborted = false;
      const { gw, token, logs, metrics } = await setup(
        codexApp(),
        ((_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("aborted", "AbortError"));
            }, { once: true });
          })) as typeof fetch,
        { upstreamHeadersTimeoutMs: 50, streamIdleTimeoutMs: 200 },
      );

      const res = await gw.request("http://gw.test/codex-app/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "codex_cli_rs/0.114.0",
        },
        body: JSON.stringify({ model: "gpt-5.3-codex", stream: true, input: [] }),
      });

      expect(res.status).toBe(504);
      expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_headers_timeout");
      expect(aborted).toBe(true);
      expect(metricValue(metrics.render(), "codex", "headers")).toBe(1);
      expect(requestLogs(logs)[0]?.status).toBe("upstream_headers_timeout");
    }

    // 4. Codex mid-stream idle timeout
    {
      let aborted = false;
      let cancelled = false;
      const { gw, token, logs, metrics } = await setup(
        codexApp(),
        (async (_input, init) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
          }, { once: true });
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(ENC.encode('event: response.created\ndata: {"type":"response.created"}\n\n'));
            },
            cancel() {
              cancelled = true;
            },
          });
          return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
        }) as typeof fetch,
        { upstreamHeadersTimeoutMs: 200, streamIdleTimeoutMs: 60 },
      );

      const res = await gw.request("http://gw.test/codex-app/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "codex_cli_rs/0.114.0",
        },
        body: JSON.stringify({ model: "gpt-5.3-codex", stream: true, input: [] }),
      });

      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      await expect(reader.read()).rejects.toThrow("idle timeout");
      expect(aborted).toBe(true);
      expect(cancelled).toBe(true);
      expect(metricValue(metrics.render(), "codex", "idle")).toBe(1);
      expect(requestLogs(logs)[0]?.status).toBe("stream_idle_timeout");
      expect(typeof requestLogs(logs)[0]?.idleMs).toBe("number");
    }
  });
});
