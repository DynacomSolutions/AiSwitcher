import { afterEach, describe, expect, test } from "bun:test";
import {
  createGatewayApp,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS,
  REPLAY_LIMIT_BYTES,
  streamIdleTimeoutFromEnv,
  upstreamHeadersTimeoutFromEnv,
  type GatewayDeps,
} from "../../src/gateway/app.ts";
import { GatewayCredentialError, RefreshCooldownError } from "../../src/gateway/credentials.ts";
import { GATEWAY_ERROR_HEADER } from "../../src/gateway/errors.ts";
import { LOCAL_IDLE_MS } from "../../src/gateway/local.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";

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

function failoverLogs(lines: string[]): Array<Record<string, unknown>> {
  return lines
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    })
    .filter((obj): obj is Record<string, unknown> => obj !== undefined && obj.event === "failover");
}

function failoverMetricValue(text: string, app: string, reason: string): number {
  const re = new RegExp(`^ais_gateway_failovers_total\\{app="${app}",reason="${reason}"\\}\\s+(\\d+(?:\\.\\d+)?)$`, "m");
  const m = re.exec(text);
  return m ? Number(m[1]) : 0;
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
    opts: {
      upstreamHeadersTimeoutMs?: number;
      streamIdleTimeoutMs?: number;
      poolMembers?: string[];
      credFailFor?: string[];
      onCredGet?: (id: string) => void;
      refreshAfter401?: (provider: string, id: string, oldToken: string) => Promise<{ identity: string; accessToken: string }>;
      usageFor?: GatewayDeps["usageFor"];
      geminiRoute?: "antigravity" | "google-ai-plan";
    } = {},
  ) {
    const store = new MemoryGatewayStore();
    await store.putApp(app);
    const t = generateToken();
    await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: T0.toISOString() });
    const ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
    ledgers.push(ledger);
    const rows: Array<{
      status: string;
      httpStatus: number;
      provider: string;
      identity: string;
      attempt?: number;
      attemptKey?: string;
      inputTokens?: number;
      outputTokens?: number;
    }> = [];
    const origPush = ledger.push.bind(ledger);
    ledger.push = ((r: {
      status: string;
      httpStatus: number;
      provider: string;
      identity: string;
      attempt?: number;
      attemptKey?: string;
      inputTokens?: number;
      outputTokens?: number;
    }) => {
      rows.push({
        status: r.status,
        httpStatus: r.httpStatus,
        provider: r.provider,
        identity: r.identity,
        ...(r.attempt !== undefined ? { attempt: r.attempt } : {}),
        ...(r.attemptKey ? { attemptKey: r.attemptKey } : {}),
        ...(r.inputTokens !== undefined ? { inputTokens: r.inputTokens } : {}),
        ...(r.outputTokens !== undefined ? { outputTokens: r.outputTokens } : {}),
      });
      return origPush(r as never);
    }) as typeof ledger.push;
    const logs: string[] = [];
    const metrics = makeMetrics();
    const members = opts.poolMembers ?? ["acct-a"];
    const failSet = new Set(opts.credFailFor ?? []);
    const deps: GatewayDeps = {
      store,
      ledger,
      creds: {
        get: async (_p: string, id: string) => {
          opts.onCredGet?.(id);
          if (failSet.has(id)) {
            throw new GatewayCredentialError("no-credential", app.provider, id);
          }
          return {
            identity: id,
            accessToken: `tok-${id}`,
            ...(app.provider === "gemini" ? { projectId: "proj-test", geminiRoute: opts.geminiRoute ?? ("antigravity" as const) } : {}),
          };
        },
        refreshAfter401: opts.refreshAfter401 ?? (async () => {
          throw new Error("unused");
        }),
        ...(app.provider === "gemini" ? { geminiRouteOf: async () => opts.geminiRoute ?? ("antigravity" as const) } : {}),
      } as unknown as GatewayDeps["creds"],
      usageFor: opts.usageFor ?? (async () => undefined),
      poolMembers: async () => members,
      fetch: fetchImpl,
      now: () => T0,
      metrics,
      log: (line) => logs.push(line),
      upstreamHeadersTimeoutMs: opts.upstreamHeadersTimeoutMs,
      streamIdleTimeoutMs: opts.streamIdleTimeoutMs,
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

  test("env parsers return defaults (300s headers), accept 0 to disable, and ignore invalid values", () => {
    expect(DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS).toBe(300_000);
    expect(upstreamHeadersTimeoutFromEnv({})).toBe(300_000);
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
    expect(rows.map(({ status, httpStatus, provider, identity }) => ({ status, httpStatus, provider, identity }))).toEqual([
      { status: "upstream_headers_timeout", httpStatus: 504, provider: "claude", identity: "acct-a" },
    ]);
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
    expect(rows.map(({ status, httpStatus, provider, identity }) => ({ status, httpStatus, provider, identity }))).toEqual([
      { status: "stream_idle_timeout", httpStatus: 200, provider: "claude", identity: "acct-a" },
    ]);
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
            controller.enqueue(ENC.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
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
            controller.enqueue(ENC.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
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

  test("pool failover on upstream headers timeout succeeds on second healthy member (Gemini, Claude, Codex, Kimi, Z.ai, Grok parity)", async () => {
    const cases: Array<{
      name: string;
      app: GatewayApp;
      url: string;
      userAgent: string;
      body: string;
      okBody: string;
      okText: string;
    }> = [
      {
        name: "gemini",
        app: { ...geminiApp("gemini-pool"), target: { kind: "pool" } },
        url: "http://gw.test/gemini-pool/v1internal:streamGenerateContent?alt=sse",
        userAgent: "antigravity/1.5.20",
        body: JSON.stringify({ model: "gemini-2.5-pro", request: { contents: [] } }),
        okBody: 'data: {"response":{"candidates":[{"content":{"parts":[{"text":"recovered-gemini"}]},"finishReason":"STOP"}]}}\n\n',
        okText: "recovered-gemini",
      },
      {
        name: "claude",
        app: { ...claudeApp("claude-pool"), target: { kind: "pool" } },
        url: "http://gw.test/claude-pool/v1/messages",
        userAgent: "claude-cli/2.1.321",
        body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
        okBody: 'event: message_start\ndata: {"type":"message_start"}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"recovered-claude"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
        okText: "recovered-claude",
      },
      {
        name: "codex",
        app: { ...codexApp("codex-pool"), target: { kind: "pool" } },
        url: "http://gw.test/codex-pool/v1/responses",
        userAgent: "codex_cli_rs/0.114.0",
        body: JSON.stringify({ model: "gpt-5.3-codex", stream: true, input: [] }),
        okBody: 'event: response.created\ndata: {"type":"response.created"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","text":"recovered-codex"}}\n\n',
        okText: "recovered-codex",
      },
      {
        name: "kimi",
        app: {
          name: "kimi-pool",
          owner: "o",
          namespace: "agents",
          consumer: "agents",
          provider: "kimi",
          style: "anthropic",
          target: { kind: "pool" },
          state: "active",
          createdAt: T0.toISOString(),
        },
        url: "http://gw.test/kimi-pool/v1/messages",
        userAgent: "kimi-cli/1.0.0",
        body: JSON.stringify({ model: "kimi-k2", stream: true, messages: [] }),
        okBody: 'event: message_start\ndata: {"type":"message_start"}\n\ndata: recovered-kimi\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
        okText: "recovered-kimi",
      },
      {
        name: "zai",
        app: {
          name: "zai-pool",
          owner: "o",
          namespace: "agents",
          consumer: "agents",
          provider: "zai",
          style: "anthropic",
          target: { kind: "pool" },
          state: "active",
          createdAt: T0.toISOString(),
        },
        url: "http://gw.test/zai-pool/v1/messages",
        userAgent: "crush/1.0.0",
        body: JSON.stringify({ model: "glm-4.7", stream: true, messages: [] }),
        okBody: 'event: message_start\ndata: {"type":"message_start"}\n\ndata: recovered-zai\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
        okText: "recovered-zai",
      },
      {
        name: "grok",
        app: {
          name: "grok-pool",
          owner: "o",
          namespace: "agents",
          consumer: "agents",
          provider: "grok",
          style: "openai",
          target: { kind: "pool" },
          state: "active",
          createdAt: T0.toISOString(),
        },
        url: "http://gw.test/grok-pool/v1/chat/completions",
        userAgent: "grok-cli/1.0.0",
        body: JSON.stringify({ model: "grok-3", stream: true, messages: [] }),
        okBody: 'data: {"choices":[{"delta":{"content":"recovered-grok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        okText: "recovered-grok",
      },
    ];

    for (const c of cases) {
      const signals: AbortSignal[] = [];
      const authHeaders: string[] = [];
      const { gw, token, logs, metrics, rows } = await setup(
        c.app,
        ((_input, init) => {
          const auth = new Headers(init?.headers).get("authorization") ?? "";
          authHeaders.push(auth);
          const signal = init?.signal ?? undefined;
          if (signal) signals.push(signal);
          if (authHeaders.length === 1) {
            return new Promise<Response>((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
            });
          }
          return Promise.resolve(
            new Response(c.okBody, { status: 200, headers: { "content-type": "text/event-stream" } }),
          );
        }) as typeof fetch,
        {
          upstreamHeadersTimeoutMs: 50,
          streamIdleTimeoutMs: 200,
          poolMembers: ["acct-a", "acct-b"],
        },
      );

      const res = await gw.request(c.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": c.userAgent,
        },
        body: c.body,
      });

      expect(res.status, `${c.name} should recover with 200`).toBe(200);
      expect(await res.text(), `${c.name} body`).toContain(c.okText);
      expect(authHeaders.length, `${c.name} attempts`).toBe(2);
      expect(authHeaders[0], `${c.name} first member`).not.toBe(authHeaders[1]);
      expect(signals.length).toBe(2);
      expect(signals[0]?.aborted, `${c.name} first stalled fetch aborted`).toBe(true);
      expect(signals[1]?.aborted, `${c.name} failover fetch stays alive`).toBe(false);

      const foLogs = failoverLogs(logs);
      expect(foLogs.length, `${c.name} failover log`).toBe(1);
      expect(foLogs[0]?.reason).toBe("upstream_headers_timeout");
      expect(foLogs[0]?.from).not.toBe(foLogs[0]?.to);
      expect(failoverMetricValue(metrics.render(), c.app.name, "upstream_headers_timeout")).toBe(1);
      expect(metricValue(metrics.render(), c.app.provider, "headers")).toBe(0);

      expect(rows.some((r) => r.status === "upstream_error" && r.httpStatus === 504)).toBe(true);
      expect(rows.some((r) => r.status === "ok" && r.httpStatus === 200)).toBe(true);
    }
  });

  test("pool failover on upstream headers timeout is bounded to 1 retry (2 total attempts) and returns 504, never 500", async () => {
    const signals: AbortSignal[] = [];
    const { gw, token, logs, metrics, rows } = await setup(
      { ...geminiApp("gemini-pool-all-stall"), target: { kind: "pool" } },
      ((_input, init) => {
        const signal = init?.signal ?? undefined;
        if (signal) signals.push(signal);
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 200,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
      },
    );

    const res = await gw.request("http://gw.test/gemini-pool-all-stall/v1internal:streamGenerateContent?alt=sse", {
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
    // Bounded to 1 failover retry = 2 total attempts even though 3 members exist.
    expect(signals.length).toBe(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(true);
    expect(metricValue(metrics.render(), "gemini", "headers")).toBe(1);
    const reqLogs = requestLogs(logs);
    expect(reqLogs).toHaveLength(1);
    expect(reqLogs[0]?.status).toBe("upstream_headers_timeout");
    expect(reqLogs[0]?.http).toBe(504);
    expect(rows).toHaveLength(2);
    expect(rows.some((r) => r.status === "upstream_error" && r.httpStatus === 504)).toBe(true);
    expect(rows.some((r) => r.status === "upstream_headers_timeout" && r.httpStatus === 504)).toBe(true);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(2);
    expect(rows.some((r) => r.httpStatus === 500)).toBe(false);
  });

  test("single-member pool stall writes exactly 1 ledger row with unique attemptKey", async () => {
    const { gw, token, metrics, rows } = await setup(
      { ...claudeApp("claude-single-pool"), target: { kind: "pool" } },
      ((_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        })) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 200,
        poolMembers: ["acct-a"],
      },
    );

    const res = await gw.request("http://gw.test/claude-single-pool/v1/messages", {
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
    expect(metricValue(metrics.render(), "claude", "headers")).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("upstream_headers_timeout");
    expect(rows[0]?.httpStatus).toBe(504);
    expect(rows[0]?.attemptKey).toBeTruthy();
  });

  test("quota 429 followed by headers timeout returns 504 upstream_headers_timeout, never a false 429", async () => {
    let calls = 0;
    const { gw, token, metrics, rows } = await setup(
      { ...claudeApp("claude-quota-then-stall"), target: { kind: "pool" } },
      ((_input, init) => {
        calls++;
        if (calls === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "usage limit reached" } }),
              { status: 429, headers: { "content-type": "application/json", "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": String(Math.floor(T0.getTime() / 1000) + 3600) } },
            ),
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 200,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
      },
    );

    const res = await gw.request("http://gw.test/claude-quota-then-stall/v1/messages", {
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
    expect(calls).toBe(3); // 1 quota + 2 stalled attempts (bounded by MAX_HEADERS_TIMEOUT_FAILOVERS = 1)
    expect(metricValue(metrics.render(), "claude", "headers")).toBe(1);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(3);
    expect(rows.every((r) => Boolean(r.attemptKey))).toBe(true);
    expect(rows.filter((r) => r.httpStatus === 429)).toHaveLength(1);
    expect(rows.filter((r) => r.httpStatus === 504)).toHaveLength(2);
    expect(rows.filter((r) => r.status === "upstream_headers_timeout")).toHaveLength(1);
  });

  test("headers timeout followed by quota 429 returns 504 upstream_headers_timeout, never a false 429", async () => {
    let calls = 0;
    const { gw, token, metrics, rows } = await setup(
      { ...claudeApp("claude-stall-then-quota"), target: { kind: "pool" } },
      ((_input, init) => {
        calls++;
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "usage limit reached" } }),
            { status: 429, headers: { "content-type": "application/json", "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": String(Math.floor(T0.getTime() / 1000) + 3600) } },
          ),
        );
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 200,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/claude-stall-then-quota/v1/messages", {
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
    expect(calls).toBe(2);
    expect(metricValue(metrics.render(), "claude", "headers")).toBe(1);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(2);
    expect(rows.every((r) => Boolean(r.attemptKey))).toBe(true);
    expect(rows.some((r) => r.status === "upstream_error" && r.httpStatus === 429 && r.identity === "acct-b")).toBe(true);
    expect(rows.some((r) => r.status === "upstream_headers_timeout" && r.httpStatus === 504 && r.identity === "acct-a")).toBe(true);
  });

  test("headers timeout followed by credential failure writes exactly 1 row with unique attemptKey", async () => {
    let calls = 0;
    const { gw, token, metrics, rows } = await setup(
      { ...claudeApp("claude-stall-then-cred"), target: { kind: "pool" } },
      ((_input, init) => {
        calls++;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 200,
        poolMembers: ["acct-a", "acct-b"],
        credFailFor: ["acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/claude-stall-then-cred/v1/messages", {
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
    expect(calls).toBe(1);
    expect(metricValue(metrics.render(), "claude", "headers")).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("upstream_headers_timeout");
    expect(rows[0]?.httpStatus).toBe(504);
    expect(rows[0]?.identity).toBe("acct-a");
    expect(rows[0]?.attemptKey).toBeTruthy();
  });

  test("Codex unsupported-model 400 followed by headers timeout flushes pending timeout row with unique attemptKeys", async () => {
    let calls = 0;
    const { gw, token, rows } = await setup(
      { ...codexApp("codex-unsupported-then-stall"), target: { kind: "pool" } },
      ((_input, init) => {
        calls++;
        if (calls === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ detail: "The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account." }),
              { status: 400, headers: { "content-type": "application/json" } },
            ),
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 200,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/codex-unsupported-then-stall/v1/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.114.0",
      },
      body: JSON.stringify({ model: "gpt-5.3-codex", stream: true, input: [] }),
    });

    expect(res.status).toBe(400);
    await res.text();
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBeNull();
    expect(calls).toBe(2);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(2);
    expect(rows.every((r) => Boolean(r.attemptKey))).toBe(true);
    expect(rows.some((r) => r.status === "upstream_error" && r.httpStatus === 400 && r.identity === "acct-a")).toBe(true);
    expect(rows.some((r) => r.status === "upstream_error" && r.httpStatus === 504 && r.identity === "acct-b")).toBe(true);
  });

  test("Gemini long capacity 503 followed by headers timeout flushes pending timeout row with unique attemptKeys", async () => {
    let calls = 0;
    const { gw, token, rows } = await setup(
      { ...geminiApp("gemini-caplong-then-stall"), target: { kind: "pool" } },
      ((_input, init) => {
        calls++;
        if (calls === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error: {
                  code: 503,
                  status: "UNAVAILABLE",
                  message: "m",
                  details: [
                    { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "MODEL_CAPACITY_EXHAUSTED", domain: "cloudcode-pa.googleapis.com" },
                    { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "120s" },
                  ],
                },
              }),
              { status: 503, headers: { "content-type": "application/json" } },
            ),
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 200,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/gemini-caplong-then-stall/v1internal:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "antigravity/1.5.20",
      },
      body: JSON.stringify({ model: "gemini-2.5-pro", request: { contents: [] } }),
    });

    expect(res.status).toBe(503);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBeNull();
    expect(calls).toBe(2);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(2);
    expect(rows.every((r) => Boolean(r.attemptKey))).toBe(true);
    expect(rows.some((r) => r.httpStatus === 503 && r.identity === "acct-a")).toBe(true);
    expect(rows.some((r) => r.status === "upstream_error" && r.httpStatus === 504 && r.identity === "acct-b")).toBe(true);
  });

  test("Gemini 404 retry followed by headers timeout records exact rows with unique attemptKeys", async () => {
    let modelCalls = 0;
    const { gw, token, metrics, rows } = await setup(
      { ...geminiApp("gemini-404-then-stall"), target: { kind: "pool" } },
      ((input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("fetchAvailableModels")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ models: { "gemini-2.5-pro": {} } }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }
        modelCalls++;
        if (modelCalls === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ error: { code: 404, status: "NOT_FOUND", message: "model not found" } }),
              { status: 404, headers: { "content-type": "application/json" } },
            ),
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 200,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/gemini-404-then-stall/v1internal:streamGenerateContent?alt=sse", {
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
    expect(modelCalls).toBe(2);
    expect(metricValue(metrics.render(), "gemini", "headers")).toBe(1);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(2);
    expect(rows.every((r) => Boolean(r.attemptKey))).toBe(true);
    expect(rows.some((r) => r.status === "upstream_error" && r.httpStatus === 404 && r.identity === "acct-a")).toBe(true);
    expect(rows.some((r) => r.status === "upstream_headers_timeout" && r.httpStatus === 504 && r.identity === "acct-b")).toBe(true);
  });

  test("headers timeout followed by provider 500 passes the 500 through", async () => {
    let calls = 0;
    const { gw, token, metrics } = await setup(
      { ...claudeApp("claude-stall-then-500"), target: { kind: "pool" } },
      ((_input, init) => {
        calls++;
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ type: "error", error: { type: "api_error", message: "boom" } }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
        );
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 200,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/claude-stall-then-500/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.321",
      },
      body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
    });

    expect(res.status).toBe(500);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBeNull();
    expect(calls).toBe(2);
    expect(metricValue(metrics.render(), "claude", "headers")).toBe(0);
  });

  test("credential failure on A, headers timeout on B, healthy C succeeds on C", async () => {
    let calls = 0;
    const { gw, token, metrics } = await setup(
      { ...claudeApp("claude-cred-stall-ok"), target: { kind: "pool" } },
      ((_input, init) => {
        calls++;
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        return Promise.resolve(
          new Response('event: message_start\ndata: {"type":"message_start"}\n\n', {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        );
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 200,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
        credFailFor: ["acct-a"],
      },
    );

    const res = await gw.request("http://gw.test/claude-cred-stall-ok/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.321",
      },
      body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
    });

    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    expect(metricValue(metrics.render(), "claude", "headers")).toBe(0);
  });

  test("client abort during second failover attempt returns 499", async () => {
    const reqCtrl = new AbortController();
    let calls = 0;
    const { gw, token, rows } = await setup(
      { ...claudeApp("claude-abort-second"), target: { kind: "pool" } },
      ((_input, init) => {
        calls++;
        if (calls === 2) {
          setTimeout(() => reqCtrl.abort(), 15);
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 60,
        streamIdleTimeoutMs: 200,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/claude-abort-second/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.321",
      },
      body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
      signal: reqCtrl.signal,
    });

    expect(res.status).toBe(499);
    expect(calls).toBe(2);
    expect(rows.some((r) => r.status === "client_aborted" && r.httpStatus === 499)).toBe(true);
  });

  test("codex stall followed by HTTP 200 SSE quota error returns 504 and preserves SSE usage tokens", async () => {
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      {
        name: "codex-stall-sse-quota",
        owner: "o",
        namespace: "agents",
        consumer: "agents",
        provider: "codex",
        style: "openai",
        target: { kind: "pool" },
        state: "active",
        createdAt: T0.toISOString(),
      },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-a") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        return Promise.resolve(
          new Response(
            'event: response.failed\ndata: {"type":"response.failed","response":{"model":"gpt-5.4","status":"failed","error":{"code":"usage_limit_reached","message":"usage limit reached"},"usage":{"input_tokens":120,"output_tokens":10}}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
        );
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/codex-stall-sse-quota/v1/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.114.0",
      },
      body: JSON.stringify({ model: "gpt-5.4", stream: true, input: [] }),
    });
    await res.text();

    expect(calls).toEqual(["acct-a", "acct-b"]);
    expect(res.status).toBe(504);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_headers_timeout");
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(2);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 200 && r.inputTokens === 120 && r.outputTokens === 10)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 504 && r.status === "upstream_headers_timeout")).toBe(true);
  });

  test("stall followed by client abort attributes 499 to aborted member without duplicating attemptKeys", async () => {
    const reqCtrl = new AbortController();
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...claudeApp("claude-stall-abort-attribution"), target: { kind: "pool" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-b") {
          setTimeout(() => reqCtrl.abort(), 15);
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/claude-stall-abort-attribution/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.321",
      },
      body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
      signal: reqCtrl.signal,
    });

    expect(res.status).toBe(499);
    expect(calls).toEqual(["acct-a", "acct-b"]);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(2);
    expect(rows.every((r) => Boolean(r.attemptKey) && calls[(r.attempt ?? 0) - 1] === r.identity)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 504 && r.status === "upstream_error")).toBe(true);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 499 && r.status === "client_aborted")).toBe(true);
  });

  test("stall followed by abort during credential lookup emits one unique 499 row", async () => {
    const reqCtrl = new AbortController();
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...claudeApp("claude-stall-abort-cred"), target: { kind: "pool" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b"],
        credFailFor: ["acct-b"],
        onCredGet: (id) => {
          if (id === "acct-b") reqCtrl.abort();
        },
      },
    );

    const res = await gw.request("http://gw.test/claude-stall-abort-cred/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.321",
      },
      body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
      signal: reqCtrl.signal,
    });

    expect(res.status).toBe(499);
    expect(calls).toEqual(["acct-a"]);
    expect(rows).toHaveLength(1);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(1);
    expect(rows[0]?.identity).toBe("acct-a");
    expect(rows[0]?.httpStatus).toBe(499);
    expect(rows[0]?.status).toBe("client_aborted");
  });

  test("gemini stall followed by short capacity backoff obeys retry bound without sleeping", async () => {
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...geminiApp("gemini-stall-short-cap-bound"), target: { kind: "pool" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-a") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                code: 503,
                status: "UNAVAILABLE",
                message: "m",
                details: [
                  { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "MODEL_CAPACITY_EXHAUSTED", domain: "cloudcode-pa.googleapis.com" },
                  { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "1s" },
                ],
              },
            }),
            { status: 503, headers: { "content-type": "application/json" } },
          ),
        );
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
      },
    );

    const res = await gw.request("http://gw.test/gemini-stall-short-cap-bound/v1internal:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "antigravity/1.5.20",
      },
      body: JSON.stringify({ model: "gemini-2.5-pro", request: { contents: [] } }),
    });

    await res.text();
    expect(res.status).toBe(504);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_headers_timeout");
    expect(calls).toEqual(["acct-a", "acct-b"]);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(2);
    expect(rows.every((r) => Boolean(r.attemptKey) && calls[(r.attempt ?? 0) - 1] === r.identity)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 504)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 503)).toBe(true);
  });

  test("stall followed by ECONNREFUSED records distinct ledger rows for both upstream calls", async () => {
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...claudeApp("claude-stall-net"), target: { kind: "pool" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-a") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        return Promise.reject(Object.assign(new TypeError("connection refused"), { code: "ECONNREFUSED" }));
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/claude-stall-net/v1/messages", {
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
    expect(calls).toEqual(["acct-a", "acct-b"]);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(2);
    expect(rows.every((r) => Boolean(r.attemptKey) && calls[(r.attempt ?? 0) - 1] === r.identity)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 502 && r.status === "upstream_error")).toBe(true);
    expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 504 && r.status === "upstream_headers_timeout")).toBe(true);
  });

  test("gemini 404, 404, stall preserves intermediate tried members and never retries acct-b", async () => {
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...geminiApp("gemini-404-404-stall"), target: { kind: "pool" } },
      ((input, init) => {
        const url = new URL(String(input));
        if (url.pathname.includes("fetchAvailableModels")) {
          return Promise.resolve(
            new Response(JSON.stringify({ models: { "gemini-2.5-pro": {} } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-c") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: 404, status: "NOT_FOUND", message: "model not found" } }), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
        );
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
      },
    );

    const res = await gw.request("http://gw.test/gemini-404-404-stall/v1internal:streamGenerateContent?alt=sse", {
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
    expect(calls).toEqual(["acct-a", "acct-b", "acct-c"]);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(3);
    expect(rows.every((r) => Boolean(r.attemptKey) && calls[(r.attempt ?? 0) - 1] === r.identity)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 404 && r.status === "upstream_error")).toBe(true);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 404 && r.status === "upstream_error")).toBe(true);
    expect(rows.some((r) => r.identity === "acct-c" && r.httpStatus === 504 && r.status === "upstream_headers_timeout")).toBe(true);
  });

  test("Codex SSE quota -> stall -> abort preserves 120/10 usage and records 3 unique ledger rows", async () => {
    const reqCtrl = new AbortController();
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...codexApp("codex-sse-quota-stall-abort"), target: { kind: "pool" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-a") {
          return Promise.resolve(
            new Response(
              'event: response.failed\ndata: {"type":"response.failed","response":{"model":"gpt-5.4","status":"failed","error":{"code":"usage_limit_reached","message":"usage limit reached"},"usage":{"input_tokens":120,"output_tokens":10}}}\n\n',
              { status: 200, headers: { "content-type": "text/event-stream" } },
            ),
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          if (who === "acct-c") setTimeout(() => reqCtrl.abort(), 15);
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
      },
    );

    const res = await gw.request("http://gw.test/codex-sse-quota-stall-abort/v1/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.114.0",
      },
      body: JSON.stringify({ model: "gpt-5.4", stream: true, input: [] }),
      signal: reqCtrl.signal,
    });

    expect(res.status).toBe(499);
    expect(calls).toEqual(["acct-a", "acct-b", "acct-c"]);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(3);
    expect(rows.every((r) => Boolean(r.attemptKey) && calls[(r.attempt ?? 0) - 1] === r.identity)).toBe(true);
    const quotaRow = rows.find((r) => r.identity === "acct-a");
    expect(quotaRow?.inputTokens).toBe(120);
    expect(quotaRow?.outputTokens).toBe(10);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 504)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-c" && r.httpStatus === 499 && r.status === "client_aborted")).toBe(true);
  });

  test("stall -> ECONNREFUSED -> ECONNREFUSED -> 200 stops after 2 total attempts", async () => {
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...claudeApp("claude-stall-net-net-ok"), target: { kind: "pool" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-a") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        if (who === "acct-b" || who === "acct-c") {
          return Promise.reject(Object.assign(new TypeError("connection refused"), { code: "ECONNREFUSED" }));
        }
        return Promise.resolve(
          new Response(JSON.stringify({ id: "msg_1", model: "claude-sonnet-4", content: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b", "acct-c", "acct-d"],
      },
    );

    const res = await gw.request("http://gw.test/claude-stall-net-net-ok/v1/messages", {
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
    expect(calls).toEqual(["acct-a", "acct-b"]);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(2);
    expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 504 && r.status === "upstream_headers_timeout")).toBe(true);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 502 && r.status === "upstream_error")).toBe(true);
  });

  test("gemini 404 -> 404 -> ECONNREFUSED records all 3 distinct ledger rows", async () => {
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...geminiApp("gemini-404-404-net"), target: { kind: "pool" } },
      ((input, init) => {
        const url = new URL(String(input));
        if (url.pathname.includes("fetchAvailableModels")) {
          return Promise.resolve(
            new Response(JSON.stringify({ models: { "gemini-2.5-pro": {} } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-c") {
          return Promise.reject(Object.assign(new TypeError("connection refused"), { code: "ECONNREFUSED" }));
        }
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: 404, status: "NOT_FOUND", message: "model not found" } }), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
        );
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
      },
    );

    const res = await gw.request("http://gw.test/gemini-404-404-net/v1internal:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "antigravity/1.5.20",
      },
      body: JSON.stringify({ model: "gemini-2.5-pro", request: { contents: [] } }),
    });

    expect(calls).toEqual(["acct-a", "acct-b", "acct-c"]);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(3);
    expect(rows.every((r) => Boolean(r.attemptKey) && calls[(r.attempt ?? 0) - 1] === r.identity)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 404 && r.status === "upstream_error")).toBe(true);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 404 && r.status === "upstream_error")).toBe(true);
    expect(rows.some((r) => r.identity === "acct-c" && r.httpStatus === 502 && r.status === "upstream_error")).toBe(true);
    expect(res.status).toBe(502);
  });

  test("client abort completing during credential lookup writes no phantom attempt row", async () => {
    const reqCtrl = new AbortController();
    const calls: string[] = [];
    const app = { ...claudeApp("claude-abort-during-cred-get"), target: { kind: "pool" as const } };
    const store = new MemoryGatewayStore();
    await store.putApp(app);
    const issued = generateToken();
    await store.addToken({ app: app.name, prefix: issued.prefix, hash: issued.hash, createdAt: T0.toISOString() });
    const ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
    const rows: UsageRow[] = [];
    const origPush = ledger.push.bind(ledger);
    ledger.push = (row) => {
      rows.push(row);
      return origPush(row);
    };
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const gw = createGatewayApp({
      store,
      ledger,
      metrics,
      now: () => T0,
      log: () => {},
      upstreamHeadersTimeoutMs: 40,
      streamIdleTimeoutMs: 300,
      creds: {
        get: async (_provider, id) => {
          if (id === "acct-b") {
            await new Promise((r) => setTimeout(r, 10));
            reqCtrl.abort();
          }
          return { identity: id, accessToken: `tok-${id}` };
        },
        refreshAfter401: async (_provider, id) => ({ identity: id, accessToken: `tok-${id}` }),
      },
      poolMembers: async () => ["acct-a", "acct-b"],
      usageFor: async () => undefined,
      fetch: ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
    });
    try {
      const res = await gw.request("http://gw.test/claude-abort-during-cred-get/v1/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${issued.token}`,
          "content-type": "application/json",
          "user-agent": "claude-cli/2.1.321",
        },
        body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
        signal: reqCtrl.signal,
      });
      expect(res.status).toBe(499);
      expect(calls).toEqual(["acct-a"]);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.identity).toBe("acct-a");
      expect(rows[0]?.httpStatus).toBe(499);
      expect(rows[0]?.status).toBe("client_aborted");
    } finally {
      await ledger.close();
    }
  });

  test("non-replayable body returns 504 with 1 attempt", async () => {
    let calls = 0;
    const { gw, token, metrics } = await setup(
      { ...claudeApp("claude-non-replayable"), target: { kind: "pool" } },
      ((_input, init) => {
        calls++;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 200,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(ENC.encode(JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [{ role: "user", content: "hi" }] })));
        controller.close();
      },
    });
    const res = await gw.request("http://gw.test/claude-non-replayable/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "content-length": String(REPLAY_LIMIT_BYTES + 1),
        "user-agent": "claude-cli/2.1.321",
      },
      body: streamBody,
    });

    expect(res.status).toBe(504);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_headers_timeout");
    expect(calls).toBe(1);
    expect(metricValue(metrics.render(), "claude", "headers")).toBe(1);
  });

  test("Codex SSE quota -> stall -> abort during creds.get records 2 unique rows with no duplicate attempt 1", async () => {
    const reqCtrl = new AbortController();
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...codexApp("codex-sse-quota-stall-abort-cred"), target: { kind: "pool" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-a") {
          return Promise.resolve(
            new Response(
              'event: response.failed\ndata: {"type":"response.failed","response":{"model":"gpt-5.4","status":"failed","error":{"code":"usage_limit_reached","message":"usage limit reached"},"usage":{"input_tokens":120,"output_tokens":10}}}\n\n',
              { status: 200, headers: { "content-type": "text/event-stream" } },
            ),
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
        credFailFor: ["acct-c"],
        onCredGet: (id) => {
          if (id === "acct-c") reqCtrl.abort();
        },
      },
    );

    const res = await gw.request("http://gw.test/codex-sse-quota-stall-abort-cred/v1/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.114.0",
      },
      body: JSON.stringify({ model: "gpt-5.4", stream: true, input: [] }),
      signal: reqCtrl.signal,
    });

    expect(res.status).toBe(499);
    expect(calls).toEqual(["acct-a", "acct-b"]);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(2);
    expect(rows.every((r) => Boolean(r.attemptKey) && calls[(r.attempt ?? 0) - 1] === r.identity)).toBe(true);
    const quotaRow = rows.find((r) => r.identity === "acct-a");
    expect(quotaRow?.inputTokens).toBe(120);
    expect(quotaRow?.outputTokens).toBe(10);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 504)).toBe(true);
  });

  test("Claude stall -> 401 -> refresh failure stops at 2 attempts and records both 504 and 401", async () => {
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...claudeApp("claude-stall-401-refresh-fail"), target: { kind: "pool" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-a") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        if (who === "acct-b") {
          return Promise.resolve(
            new Response(JSON.stringify({ error: { type: "authentication_error", message: "expired" } }), {
              status: 401,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
        refreshAfter401: async (_provider, id) => {
          throw new GatewayCredentialError("refresh-failed", "claude", id);
        },
      },
    );

    const res = await gw.request("http://gw.test/claude-stall-401-refresh-fail/v1/messages", {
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
    expect(calls).toEqual(["acct-a", "acct-b"]);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(2);
    expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 504 && r.status === "upstream_headers_timeout")).toBe(true);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 401 && r.status === "upstream_error")).toBe(true);
  });

  test("Gemini writeTrajectoryAcls does not replay on headers timeout", async () => {
    const calls: string[] = [];
    const { gw, token, metrics } = await setup(
      { ...geminiApp("gemini-write-acls-no-replay"), target: { kind: "pool" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/gemini-write-acls-no-replay/v1internal:writeTrajectoryAcls", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "antigravity/1.5.20",
      },
      body: JSON.stringify({ trajectoryId: "t1" }),
    });

    expect(res.status).toBe(504);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_headers_timeout");
    expect(calls).toEqual(["acct-a"]);
    expect(metricValue(metrics.render(), "gemini", "headers")).toBe(1);
  });

  test("Gemini stall -> 404 -> client abort records all 3 attempts including the 404", async () => {
    const reqCtrl = new AbortController();
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...geminiApp("gemini-stall-404-abort"), target: { kind: "pool" } },
      ((input, init) => {
        const url = new URL(String(input));
        if (url.pathname.includes("fetchAvailableModels")) {
          return Promise.resolve(
            new Response(JSON.stringify({ models: { "gemini-2.5-pro": {} } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-a") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        if (who === "acct-b") {
          return Promise.resolve(
            new Response(JSON.stringify({ error: { code: 404, status: "NOT_FOUND", message: "model not found" } }), {
              status: 404,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        reqCtrl.abort();
        return Promise.reject(new DOMException("aborted", "AbortError"));
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
      },
    );

    const res = await gw.request("http://gw.test/gemini-stall-404-abort/v1internal:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "antigravity/1.5.20",
      },
      body: JSON.stringify({ model: "gemini-2.5-pro", request: { contents: [] } }),
      signal: reqCtrl.signal,
    });

    // When headersTimeoutFailovers is already at MAX_HEADERS_TIMEOUT_FAILOVERS (1),
    // the 404 on acct-b must NOT trigger a nested retry to acct-c.
    await res.text();
    expect(calls).toEqual(["acct-a", "acct-b"]);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(2);
    expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 504)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 404)).toBe(true);
  });

  test("Gemini 404 -> 404 -> client abort in retryGeminiTransient404 records intermediate 404 row", async () => {
    const reqCtrl = new AbortController();
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...geminiApp("gemini-404-404-abort"), target: { kind: "pool" } },
      ((input, init) => {
        const url = new URL(String(input));
        if (url.pathname.includes("fetchAvailableModels")) {
          return Promise.resolve(
            new Response(JSON.stringify({ models: { "gemini-2.5-pro": {} } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-a" || who === "acct-b") {
          return Promise.resolve(
            new Response(JSON.stringify({ error: { code: 404, status: "NOT_FOUND", message: "model not found" } }), {
              status: 404,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        reqCtrl.abort();
        return Promise.reject(new DOMException("aborted", "AbortError"));
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 200,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
      },
    );

    const res = await gw.request("http://gw.test/gemini-404-404-abort/v1internal:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "antigravity/1.5.20",
      },
      body: JSON.stringify({ model: "gemini-2.5-pro", request: { contents: [] } }),
      signal: reqCtrl.signal,
    });

    expect(res.status).toBe(499);
    expect(calls).toEqual(["acct-a", "acct-b", "acct-c"]);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(3);
    expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 404)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 404)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-c" && r.httpStatus === 499 && r.status === "client_aborted")).toBe(true);
  });

  test("abort during refreshAfter401 creates no phantom attempt", async () => {
    const reqCtrl = new AbortController();
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...claudeApp("claude-abort-during-refresh"), target: { kind: "pin", identity: "acct-a" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        return Promise.resolve(
          new Response(JSON.stringify({ error: { type: "authentication_error", message: "expired" } }), {
            status: 401,
            headers: { "content-type": "application/json" },
          }),
        );
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 200,
        streamIdleTimeoutMs: 300,
        refreshAfter401: async (_provider, id) => {
          reqCtrl.abort();
          return { identity: id, accessToken: `tok-${id}-refreshed` };
        },
      },
    );

    const res = await gw.request("http://gw.test/claude-abort-during-refresh/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.321",
      },
      body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
      signal: reqCtrl.signal,
    });

    expect(res.status).toBe(499);
    expect(calls).toEqual(["acct-a"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.attempt).toBe(1);
    expect(rows[0]?.httpStatus).toBe(401);
  });

  test("LOCAL_IDLE_MS fits two full default upstream headers timeouts with margin", () => {
    expect(LOCAL_IDLE_MS).toBeGreaterThanOrEqual(2 * DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS + 60_000);
  });

  test("headers timeout followed by 401 refresh success does not dispatch a 3rd upstream request (Claude & Gemini)", async () => {
    for (const c of [
      {
        name: "claude",
        app: { ...claudeApp("claude-timeout-401-refresh"), target: { kind: "pool" as const } },
        path: "/claude-timeout-401-refresh/v1/messages",
        ua: "claude-cli/2.1.321",
        body: JSON.stringify({ model: "claude-sonnet-4", stream: true, messages: [] }),
      },
      {
        name: "gemini",
        app: { ...geminiApp("gemini-timeout-401-refresh"), target: { kind: "pool" as const } },
        path: "/gemini-timeout-401-refresh/v1internal:streamGenerateContent?alt=sse",
        ua: "antigravity/1.5.20",
        body: JSON.stringify({ model: "gemini-2.5-pro", request: { contents: [] } }),
      },
    ]) {
      const calls: string[] = [];
      let refreshCalls = 0;
      const { gw, token, rows } = await setup(
        c.app,
        ((_input, init) => {
          const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1]?.replace("-refreshed", "") ?? "";
          calls.push(who);
          if (who === "acct-a") {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
            });
          }
          return Promise.resolve(
            new Response(JSON.stringify({ error: { type: "authentication_error", message: "expired" } }), {
              status: 401,
              headers: { "content-type": "application/json" },
            }),
          );
        }) as typeof fetch,
        {
          upstreamHeadersTimeoutMs: 40,
          streamIdleTimeoutMs: 300,
          poolMembers: ["acct-a", "acct-b", "acct-c"],
          refreshAfter401: async (_provider, id) => {
            refreshCalls++;
            return { identity: id, accessToken: `tok-${id}-refreshed` };
          },
        },
      );

      const res = await gw.request(`http://gw.test${c.path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": c.ua,
        },
        body: c.body,
      });

      await res.text();
      expect(res.status, c.name).toBe(401);
      expect(refreshCalls, c.name).toBe(1);
      expect(calls, c.name).toEqual(["acct-a", "acct-b"]);
      expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 504), c.name).toBe(true);
      expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 401), c.name).toBe(true);
    }
  });

  test("Gemini Ultra interactions request with store: true does not replay on headers timeout", async () => {
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...geminiApp("gemini-ultra-store-timeout"), target: { kind: "pool", route: "google-ai-plan" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b"],
        geminiRoute: "google-ai-plan",
      },
    );

    const res = await gw.request("http://gw.test/gemini-ultra-store-timeout/v1beta/interactions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "opencode/1.0",
      },
      body: JSON.stringify({ model: "gemini-4-pro", input: "hello", store: true }),
    });

    expect(res.status).toBe(504);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_headers_timeout");
    expect(calls).toEqual(["acct-a"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.identity).toBe("acct-a");
    expect(rows[0]?.status).toBe("upstream_headers_timeout");
    expect(rows[0]?.httpStatus).toBe(504);
  });

  test("Grok Build BidiAppend does not replay on headers timeout", async () => {
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      {
        name: "grokbuild-bidi-timeout",
        owner: "o",
        namespace: "agents",
        consumer: "agents",
        provider: "grokbuild",
        style: "cursor",
        target: { kind: "pool" },
        state: "active",
        createdAt: T0.toISOString(),
      },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/grokbuild-bidi-timeout/aiserver.v1.BidiService/BidiAppend", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/connect+proto",
        "connect-protocol-version": "1",
        "x-request-id": "req-bidi-timeout-1",
      },
      body: new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x02, 0x01, 0x02]),
    });

    expect(res.status).toBe(504);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_headers_timeout");
    expect(calls).toEqual(["acct-a"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.identity).toBe("acct-a");
    expect(rows[0]?.status).toBe("upstream_headers_timeout");
    expect(rows[0]?.httpStatus).toBe(504);
  });

  test("Gemini 404 -> 401 (refresh fails) -> headers timeout records all 3 attempts", async () => {
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...geminiApp("gemini-404-401-timeout"), target: { kind: "pool" } },
      ((input, init) => {
        const url = new URL(String(input));
        if (url.pathname.includes("fetchAvailableModels")) {
          return Promise.resolve(
            new Response(JSON.stringify({ models: { "gemini-2.5-pro": {} } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-a") {
          return Promise.resolve(
            new Response(JSON.stringify({ error: { code: 404, status: "NOT_FOUND", message: "model not found" } }), {
              status: 404,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        if (who === "acct-b") {
          return Promise.resolve(
            new Response(JSON.stringify({ error: { code: 401, status: "UNAUTHENTICATED", message: "expired" } }), {
              status: 401,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
        refreshAfter401: async (_provider, id) => {
          throw new RefreshCooldownError("gemini", id);
        },
      },
    );

    const res = await gw.request("http://gw.test/gemini-404-401-timeout/v1internal:streamGenerateContent?alt=sse", {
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
    expect(calls).toEqual(["acct-a", "acct-b", "acct-c"]);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.attemptKey)).size).toBe(3);
    expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 404)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 401)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-c" && r.httpStatus === 504 && r.status === "upstream_headers_timeout")).toBe(true);
  });

  test("Gemini capacity retry abort on member B attributes 499 to member B, not member A", async () => {
    const reqCtrl = new AbortController();
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...geminiApp("gemini-capacity-abort"), target: { kind: "pool" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-a") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error: {
                  code: 503,
                  status: "UNAVAILABLE",
                  message: "No capacity available for model",
                  details: [
                    { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "MODEL_CAPACITY_EXHAUSTED" },
                    { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "0.01s" },
                  ],
                },
              }),
              { status: 503, headers: { "content-type": "application/json" } },
            ),
          );
        }
        reqCtrl.abort();
        return Promise.reject(new DOMException("aborted", "AbortError"));
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 200,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/gemini-capacity-abort/v1internal:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "antigravity/1.5.20",
      },
      body: JSON.stringify({ model: "gemini-2.5-pro", request: { contents: [] } }),
      signal: reqCtrl.signal,
    });

    expect(res.status).toBe(499);
    expect(calls).toEqual(["acct-a", "acct-b"]);
    expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 503)).toBe(true);
    expect(rows.some((r) => r.identity === "acct-b" && r.httpStatus === 499 && r.status === "client_aborted")).toBe(true);
    expect(rows.some((r) => r.identity === "acct-a" && r.httpStatus === 499)).toBe(false);
  });

  test("Codex SSE quota(A) -> timeout(B) -> success(C) emits timeout failover telemetry", async () => {
    const calls: string[] = [];
    const { gw, token, logs, metrics } = await setup(
      { ...codexApp("codex-quota-timeout-success"), target: { kind: "pool" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-a") {
          return Promise.resolve(
            new Response(
              JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }),
              { status: 429, headers: { "content-type": "application/json" } },
            ),
          );
        }
        if (who === "acct-b") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        return Promise.resolve(
          new Response(
            "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r1\"}}\n\nevent: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\nevent: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":10,\"output_tokens\":2}}}\n\n",
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
        );
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
      },
    );

    const res = await gw.request("http://gw.test/codex-quota-timeout-success/v1/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.114.0",
      },
      body: JSON.stringify({ model: "gpt-5.3-codex", stream: true, input: [] }),
    });

    expect(res.status).toBe(200);
    await res.text();
    expect(calls).toEqual(["acct-a", "acct-b", "acct-c"]);
    const rendered = metrics.render();
    expect(failoverMetricValue(rendered, "codex-quota-timeout-success", "quota")).toBe(1);
    expect(failoverMetricValue(rendered, "codex-quota-timeout-success", "upstream_headers_timeout")).toBe(1);
    const foLogs = failoverLogs(logs);
    expect(foLogs.some((l) => l.reason === "quota" && l.from === "acct-a" && l.to === "acct-c")).toBe(true);
    expect(foLogs.some((l) => l.reason === "upstream_headers_timeout" && l.from === "acct-b" && l.to === "acct-c")).toBe(true);
  });

  test("Gemini Ultra interactions request with omitted store defaults to storing and does not replay on headers timeout", async () => {
    const calls: string[] = [];
    const { gw, token, rows } = await setup(
      { ...geminiApp("gemini-ultra-default-store-timeout"), target: { kind: "pool", route: "google-ai-plan" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b"],
        geminiRoute: "google-ai-plan",
      },
    );

    const res = await gw.request("http://gw.test/gemini-ultra-default-store-timeout/v1beta/interactions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "opencode/1.0",
      },
      body: JSON.stringify({ model: "gemini-4-pro", input: "hello" }),
    });

    expect(res.status).toBe(504);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_headers_timeout");
    expect(calls).toEqual(["acct-a"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("upstream_headers_timeout");
  });

  test("escaped JSON key for store: true does not replay on headers timeout", async () => {
    const calls: string[] = [];
    const { gw, token } = await setup(
      { ...codexApp("codex-escaped-store-timeout"), target: { kind: "pool" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b"],
      },
    );

    const res = await gw.request("http://gw.test/codex-escaped-store-timeout/v1/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.114.0",
      },
      body: "{\"model\":\"gpt-5.3-codex\",\"input\":[],\"\\u0073tore\":true}",
    });

    expect(res.status).toBe(504);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_headers_timeout");
    expect(calls).toEqual(["acct-a"]);
  });

  test("quota(A) -> timeout(B) -> HTTP 500(C) emits timeout failover telemetry", async () => {
    const calls: string[] = [];
    const { gw, token, logs, metrics } = await setup(
      { ...codexApp("codex-quota-timeout-500"), target: { kind: "pool" } },
      ((_input, init) => {
        const who = new Headers(init?.headers).get("authorization")?.split("tok-")[1] ?? "";
        calls.push(who);
        if (who === "acct-a") {
          return Promise.resolve(
            new Response(
              JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }),
              { status: 429, headers: { "content-type": "application/json" } },
            ),
          );
        }
        if (who === "acct-b") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ error: { type: "server_error", message: "boom" } }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
        );
      }) as typeof fetch,
      {
        upstreamHeadersTimeoutMs: 40,
        streamIdleTimeoutMs: 300,
        poolMembers: ["acct-a", "acct-b", "acct-c"],
      },
    );

    const res = await gw.request("http://gw.test/codex-quota-timeout-500/v1/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.114.0",
      },
      body: JSON.stringify({ model: "gpt-5.3-codex", stream: true, input: [] }),
    });

    expect(res.status).toBe(500);
    await res.text();
    expect(calls).toEqual(["acct-a", "acct-b", "acct-c"]);
    const rendered = metrics.render();
    expect(failoverMetricValue(rendered, "codex-quota-timeout-500", "upstream_headers_timeout")).toBe(1);
    const foLogs = failoverLogs(logs);
    expect(foLogs.some((l) => l.reason === "upstream_headers_timeout" && l.from === "acct-b" && l.to === "acct-c")).toBe(true);
  });
});
