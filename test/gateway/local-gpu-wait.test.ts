import { afterEach, describe, expect, test } from "bun:test";
import { createGatewayApp } from "../../src/gateway/app.ts";
import { CredentialCache } from "../../src/gateway/credentials.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import {
  PoolHoldGate,
  createKubeSessionLister,
  formatGpuWaitMessage,
  isTransientGpuError,
  type GpuAgentSession,
  type LocalGpuWaitConfig,
} from "../../src/gateway/local-gpu-wait.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { BASALT_CLUSTER_IDENTITY, BASALT_PROVIDER, DEFAULT_BASALT_MODEL } from "../../src/gateway/providers/basalt.ts";
import { DEFAULT_LOCALLLM_MODEL, LOCALLLM_CLUSTER_IDENTITY, LOCALLLM_PROVIDER } from "../../src/gateway/providers/localllm.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";

const BASALT_UPSTREAM = "http://basalt.example.invalid:8080/v1";
const LOCALLLM_UPSTREAM = "http://localllm.example.invalid:8080/v1";

const savedBasalt = process.env.AIS_BASALT_UPSTREAM;
const savedLocalLlm = process.env.AIS_LOCAL_LLM_URL;

afterEach(() => {
  if (savedBasalt === undefined) delete process.env.AIS_BASALT_UPSTREAM;
  else process.env.AIS_BASALT_UPSTREAM = savedBasalt;
  if (savedLocalLlm === undefined) delete process.env.AIS_LOCAL_LLM_URL;
  else process.env.AIS_LOCAL_LLM_URL = savedLocalLlm;
});

function connRefusedError(): Error {
  const err = new Error("Unable to connect. Is the computer able to access the url?") as Error & { code?: string };
  err.code = "ConnectionRefused";
  return err;
}

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

async function setupApp(opts: {
  provider: "basalt" | "localllm";
  fetchFn: typeof fetch;
  localGpuWait?: LocalGpuWaitConfig;
  drainSignal?: AbortSignal;
  now?: () => Date;
}) {
  if (opts.provider === "basalt") {
    process.env.AIS_BASALT_UPSTREAM = BASALT_UPSTREAM;
  } else {
    process.env.AIS_LOCAL_LLM_URL = LOCALLLM_UPSTREAM;
  }
  const store = new MemoryGatewayStore();
  const appName = opts.provider === "basalt" ? "agents-basalt" : "agents-localllm";
  await store.putApp({
    name: appName,
    owner: "test",
    namespace: "agents",
    provider: opts.provider,
    style: "openai",
    target: { kind: "pool" },
    state: "active",
    createdAt: "2026-12-09T00:00:00.000Z",
  });
  const minted = generateToken();
  await store.addToken({
    app: appName,
    prefix: minted.prefix,
    hash: minted.hash,
    createdAt: "2026-12-09T00:00:00.000Z",
  });
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 60_000 });
  const creds = new CredentialCache();
  const clusterIdentity = opts.provider === "basalt" ? BASALT_CLUSTER_IDENTITY : LOCALLLM_CLUSTER_IDENTITY;
  const app = createGatewayApp({
    store,
    ledger,
    creds,
    usageFor: async () => undefined,
    poolMembers: async () => [clusterIdentity],
    now: opts.now ?? (() => new Date("2026-12-09T12:00:00.000Z")),
    metrics: noopMetrics,
    log: () => undefined,
    fetch: opts.fetchFn,
    ...(opts.localGpuWait ? { localGpuWait: opts.localGpuWait } : {}),
    ...(opts.drainSignal ? { drainSignal: opts.drainSignal } : {}),
  });
  return { app, appName, token: minted.token, store, ledger };
}

describe("local GPU wait helpers", () => {
  test("isTransientGpuError identifies connection errors and ignores abort/credential errors", () => {
    expect(isTransientGpuError(connRefusedError())).toBe(true);
    expect(isTransientGpuError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))).toBe(true);
    expect(isTransientGpuError(Object.assign(new Error("reset"), { cause: { code: "ECONNRESET" } }))).toBe(true);
    expect(isTransientGpuError(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }))).toBe(true);
    expect(isTransientGpuError(new DOMException("aborted", "AbortError"))).toBe(false);
    expect(isTransientGpuError(new Error("invalid JSON"))).toBe(false);
  });

  test("formatGpuWaitMessage formats basalt and localllm status with and without active GPU sessions", () => {
    const nowMs = Date.parse("2026-12-09T12:05:30.000Z");
    const sessions: GpuAgentSession[] = [
      {
        metadata: { name: "media-render-42", creationTimestamp: "2026-12-09T12:00:00.000Z" },
        spec: { gpu: true, toolset: "media-gpu" },
        status: { phase: "Running", node: "hq", startedAt: "2026-12-09T12:02:15.000Z" },
      },
      {
        metadata: { name: "lora-train-7" },
        spec: { toolset: "lora-gpu" },
        status: { phase: "Running", node: "hq0", startedAt: "2026-12-09T12:04:30.000Z" },
      },
      {
        metadata: { name: "non-gpu-session" },
        spec: { gpu: false, toolset: "base" },
        status: { phase: "Running", node: "hq" },
      },
    ];

    expect(formatGpuWaitMessage("basalt", sessions, nowMs)).toBe(
      "Waiting for Basalt on hq RTX 5080: GPU busy with media-gpu session media-render-42 (running 3m 15s); resumes automatically when the GPU is free.",
    );
    expect(formatGpuWaitMessage("localllm", sessions, nowMs)).toBe(
      "Waiting for Local LLM on hq0/hq1: GPU busy with lora-gpu session lora-train-7 (running 1m); resumes automatically when the GPU is free.",
    );
    expect(formatGpuWaitMessage("basalt", [], nowMs)).toBe(
      "Waiting for Basalt on hq RTX 5080: reloading model weights; resumes automatically in ~20s.",
    );
    expect(formatGpuWaitMessage("localllm", [], nowMs)).toBe(
      "Waiting for Local LLM on hq0/hq1: reloading model weights; resumes automatically in ~20s.",
    );
  });

  test("createKubeSessionLister queries in-cluster agentsessions, caches results, and fails open outside k8s", async () => {
    const outside = createKubeSessionLister({ env: {} });
    expect(await outside()).toEqual([]);

    const noGroup = createKubeSessionLister({
      env: { KUBERNETES_SERVICE_HOST: "192.0.2.1", KUBERNETES_SERVICE_PORT: "443" },
      readFile: (p) => (p.endsWith("/token") ? "cluster-sa-stub\n" : "FAKE-CA"),
    });
    expect(await noGroup()).toEqual([]);

    let calls = 0;
    let nowMs = 1_000;
    const seenUrls: string[] = [];
    const seenAuth: Array<string | null> = [];
    const stubCred = "cluster-sa-stub";
    const lister = createKubeSessionLister({
      cacheMs: 5_000,
      now: () => nowMs,
      env: {
        KUBERNETES_SERVICE_HOST: "192.0.2.1",
        KUBERNETES_SERVICE_PORT: "443",
        AIS_GATEWAY_CHAT_GROUP: "agents.example.test",
      },
      readFile: (p) => (p.endsWith("/token") ? `${stubCred}\n` : "FAKE-CA"),
      kubeFetch: (async (input: string | URL | Request, init?: RequestInit) => {
        calls++;
        seenUrls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        seenAuth.push(new Headers(init?.headers).get("authorization"));
        return Response.json({
          items: [
            {
              metadata: { name: "media-job-1" },
              spec: { gpu: true, toolset: "media-gpu" },
              status: { phase: "Running", node: "hq" },
            },
          ],
        });
      }) as typeof fetch,
    });

    const first = await lister();
    expect(first).toHaveLength(1);
    expect(first[0]?.metadata?.name).toBe("media-job-1");
    expect(calls).toBe(1);
    expect(seenUrls[0]).toBe("https://192.0.2.1:443/apis/agents.example.test/v1alpha1/namespaces/agents/agentsessions");
    expect(seenAuth[0]).toBe(`Bearer ${stubCred}`);

    // Cached within 5s
    nowMs = 4_000;
    await lister();
    expect(calls).toBe(1);

    // Refreshes after 5s
    nowMs = 6_500;
    await lister();
    expect(calls).toBe(2);
  });
});

describe("basalt and localllm GPU wait hold", () => {
  test("streamed basalt request waits through ECONNREFUSED, emits status + keepalive + ready, and pipes upstream SSE seamlessly", async () => {
    const gate = new PoolHoldGate({ maxHeld: 10, maxBytes: 1024 * 1024 });
    let attempts = 0;
    let sessions: GpuAgentSession[] = [
      {
        metadata: { name: "media-gpu-job-9" },
        spec: { gpu: true, toolset: "media-gpu" },
        status: { phase: "Running", node: "hq", startedAt: "2026-12-09T11:58:00.000Z" },
      },
    ];

    const upstreamSse = [
      `data: ${JSON.stringify({ id: "chatcmpl-real", object: "chat.completion.chunk", model: DEFAULT_BASALT_MODEL, choices: [{ index: 0, delta: { content: "Hello from Basalt!" }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: "chatcmpl-real", object: "chat.completion.chunk", model: DEFAULT_BASALT_MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 42, completion_tokens: 11 } })}\n\n`,
      `data: [DONE]\n\n`,
    ];

    const { app, appName, token, store, ledger } = await setupApp({
      provider: BASALT_PROVIDER,
      localGpuWait: {
        gate,
        listAgentSessions: async () => sessions,
        limits: { replayMs: 35, keepaliveMs: 15, statusUpdateMs: 5_000, maxMs: 5_000 },
      },
      fetchFn: (async () => {
        attempts++;
        if (attempts === 1) {
          throw connRefusedError();
        }
        if (attempts === 2) {
          // GPU session finished, now reloading weights
          sessions = [];
          throw connRefusedError();
        }
        return makeSseResponse(upstreamSse);
      }) as unknown as typeof fetch,
    });

    const res = await app.request(`http://gw.example.test/${appName}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: DEFAULT_BASALT_MODEL, stream: true, messages: [{ role: "user", content: "hi" }] }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("x-ais-waiting-reason")).toBe("gpu_preempted");

    const text = await res.text();
    expect(attempts).toBe(3);
    expect(gate.held).toBe(0);
    expect(gate.bytes).toBe(0);

    // Keepalive comment emitted while waiting
    expect(text).toContain(": keepalive\n\n");

    // Parse all data frames
    const frames = text
      .split("\n\n")
      .map((block) => block.trim())
      .filter((block) => block.startsWith("data:"))
      .map((block) => block.slice(5).trim());

    expect(frames[frames.length - 1]).toBe("[DONE]");
    const parsed = frames.slice(0, -1).map((f) => JSON.parse(f) as { choices?: Array<{ delta?: { role?: string; reasoning_content?: string; content?: string } }> });

    // Initial waiting chunk with media-gpu session and role: assistant
    expect(parsed[0]?.choices?.[0]?.delta?.role).toBe("assistant");
    expect(parsed[0]?.choices?.[0]?.delta?.reasoning_content).toContain("[Waiting for GPU] Waiting for Basalt on hq RTX 5080: GPU busy with media-gpu session media-gpu-job-9 (running 2m)");

    // Transition chunk when GPU session finished -> reloading weights
    const reasoningTexts = parsed.map((p) => p.choices?.[0]?.delta?.reasoning_content ?? "").filter(Boolean);
    expect(reasoningTexts.some((t) => t.includes("reloading model weights"))).toBe(true);
    expect(reasoningTexts.some((t) => t.includes("[Waiting for GPU] Basalt is ready, resuming..."))).toBe(true);

    // Real upstream content chunk preserved
    const contentTexts = parsed.map((p) => p.choices?.[0]?.delta?.content ?? "").filter(Boolean);
    expect(contentTexts).toEqual(["Hello from Basalt!"]);

    // Usage recorded in ledger
    await ledger.flush();
    const rows = await store.usageByModel(new Date(0));
    const row = rows.find((r) => r.provider === BASALT_PROVIDER && r.model === DEFAULT_BASALT_MODEL);
    expect(row).toBeDefined();
    expect(row!.inputTokens).toBe(42);
    expect(row!.outputTokens).toBe(11);
  });

  test("non-streamed basalt request gets HTTP 503 with Retry-After: 15 and clear GPU waiting message", async () => {
    const { app, appName, token } = await setupApp({
      provider: BASALT_PROVIDER,
      localGpuWait: {
        listAgentSessions: async () => [
          {
            metadata: { name: "video-gen-3" },
            spec: { gpu: true, toolset: "media-gpu" },
            status: { phase: "Running", node: "hq", startedAt: "2026-12-09T11:59:10.000Z" },
          },
        ],
      },
      fetchFn: (async () => {
        throw connRefusedError();
      }) as unknown as typeof fetch,
    });

    const res = await app.request(`http://gw.example.test/${appName}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: DEFAULT_BASALT_MODEL, stream: false, messages: [{ role: "user", content: "hi" }] }),
    });

    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("15");
    expect(res.headers.get("x-ais-gateway-error")).toBe("gpu_preempted");
    const json = (await res.json()) as { error: { code: string; message: string; type: string } };
    expect(json.error.code).toBe("gpu_preempted");
    expect(json.error.type).toBe("server_error");
    expect(json.error.message).toContain("Waiting for Basalt on hq RTX 5080: GPU busy with media-gpu session video-gen-3 (running 50s)");
  });

  test("client abort while waiting closes stream cleanly and releases PoolHoldGate held and bytes to 0", async () => {
    const gate = new PoolHoldGate({ maxHeld: 10, maxBytes: 1024 * 1024 });
    const abortCtrl = new AbortController();

    const { app, appName, token } = await setupApp({
      provider: BASALT_PROVIDER,
      localGpuWait: {
        gate,
        listAgentSessions: async () => [],
        limits: { replayMs: 1_000, keepaliveMs: 1_000, statusUpdateMs: 5_000, maxMs: 60_000 },
      },
      fetchFn: (async () => {
        throw connRefusedError();
      }) as unknown as typeof fetch,
    });

    const req = new Request(`http://gw.example.test/${appName}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: DEFAULT_BASALT_MODEL, stream: true, messages: [{ role: "user", content: "hi" }] }),
      signal: abortCtrl.signal,
    });

    const res = await app.fetch(req);
    expect(res.status).toBe(200);
    expect(gate.held).toBe(1);
    expect(gate.bytes).toBeGreaterThan(0);

    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toContain("[Waiting for GPU]");

    abortCtrl.abort();

    const next = await reader.read();
    expect(next.done).toBe(true);
    expect(gate.held).toBe(0);
    expect(gate.bytes).toBe(0);
  });

  test("localllm behaves identically on ECONNREFUSED (streamed hold and non-streamed 503)", async () => {
    const gate = new PoolHoldGate({ maxHeld: 10, maxBytes: 1024 * 1024 });
    let attempts = 0;

    const { app, appName, token } = await setupApp({
      provider: LOCALLLM_PROVIDER,
      localGpuWait: {
        gate,
        listAgentSessions: async () => [
          {
            metadata: { name: "lora-fit-12" },
            spec: { toolset: "lora-gpu" },
            status: { phase: "Running", node: "hq1", startedAt: "2026-12-09T11:57:00.000Z" },
          },
        ],
        limits: { replayMs: 25, keepaliveMs: 500, statusUpdateMs: 5_000, maxMs: 5_000 },
      },
      fetchFn: (async () => {
        attempts++;
        if (attempts <= 2) throw connRefusedError();
        return makeSseResponse([
          `data: ${JSON.stringify({ id: "chatcmpl-local", object: "chat.completion.chunk", model: DEFAULT_LOCALLLM_MODEL, choices: [{ index: 0, delta: { content: "local ok" }, finish_reason: "stop" }] })}\n\n`,
          `data: [DONE]\n\n`,
        ]);
      }) as unknown as typeof fetch,
    });

    // Non-streamed -> 503
    const nonStreamRes = await app.request(`http://gw.example.test/${appName}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: DEFAULT_LOCALLLM_MODEL, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(nonStreamRes.status).toBe(503);
    expect(nonStreamRes.headers.get("retry-after")).toBe("15");
    const nonStreamJson = (await nonStreamRes.json()) as { error: { code: string; message: string } };
    expect(nonStreamJson.error.code).toBe("gpu_preempted");
    expect(nonStreamJson.error.message).toContain("Waiting for Local LLM on hq0/hq1: GPU busy with lora-gpu session lora-fit-12 (running 3m)");

    // Streamed -> 200 SSE hold then pipes real response
    const streamRes = await app.request(`http://gw.example.test/${appName}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: DEFAULT_LOCALLLM_MODEL, stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("x-ais-waiting-reason")).toBe("gpu_preempted");
    const bodyText = await streamRes.text();
    expect(bodyText).toContain("[Waiting for GPU] Waiting for Local LLM on hq0/hq1: GPU busy with lora-gpu session lora-fit-12");
    expect(bodyText).toContain("[Waiting for GPU] Local LLM is ready, resuming...");
    expect(bodyText).toContain("local ok");
    expect(bodyText).toContain("data: [DONE]");
    expect(gate.held).toBe(0);
    expect(gate.bytes).toBe(0);
  });

  test("gateway drain while waiting emits SSE error and releases PoolHoldGate", async () => {
    const gate = new PoolHoldGate({ maxHeld: 10, maxBytes: 1024 * 1024 });
    const drain = new AbortController();

    const { app, appName, token } = await setupApp({
      provider: BASALT_PROVIDER,
      drainSignal: drain.signal,
      localGpuWait: {
        gate,
        listAgentSessions: async () => [],
        limits: { replayMs: 2_000, keepaliveMs: 2_000, statusUpdateMs: 5_000, maxMs: 60_000 },
      },
      fetchFn: (async () => {
        throw connRefusedError();
      }) as unknown as typeof fetch,
    });

    const res = await app.request(`http://gw.example.test/${appName}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: DEFAULT_BASALT_MODEL, stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    setTimeout(() => drain.abort(), 20);

    const text = await res.text();
    expect(text).toContain("hold_drained");
    expect(text).toContain("data: [DONE]");
    expect(gate.held).toBe(0);
    expect(gate.bytes).toBe(0);
  });
});
