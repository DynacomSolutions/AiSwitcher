import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics, type GatewayMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { ApiStyle, GatewayApp, GatewayProvider, UsageRow } from "../../src/gateway/types.ts";

/** Synthetic end-to-end proof: the usage tap records tokens for Kimi and Z.ai answers, and a request with no tap result is visible. */
const NOW = new Date("2026-12-05T08:00:00.000Z");
const sse = (...events: unknown[]): string => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";

async function run(provider: GatewayProvider, style: ApiStyle, path: string, answer: string, contentType: string, status = 200, requestModel = "m-synthetic", opts: { stream?: ReadableStream<Uint8Array>; cancelAfterFirstChunk?: boolean; reqBody?: string } = {}) {
  const store = new MemoryGatewayStore();
  const written: UsageRow[] = [];
  const append = store.appendUsage.bind(store);
  store.appendUsage = async (rows: UsageRow[]) => {
    written.push(...rows);
    await append(rows);
  };
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const t = generateToken();
  const app: GatewayApp = { name: "tap-app", owner: "o", namespace: "ns", provider, style, target: { kind: "pin", identity: "alice" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" };
  await store.putApp(app);
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  const taps: Array<{ app: string; provider: string; result: string }> = [];
  const metrics = { ...noopMetrics, usageTap: (e: { app: string; provider: string; result: string }) => void taps.push(e) } as unknown as GatewayMetrics;
  const logs: Array<Record<string, unknown>> = [];
  const deps = {
    store,
    ledger,
    creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE` }), loggedOut: async () => false } as unknown as GatewayDeps["creds"],
    fetch: (async () => new Response(opts.stream ?? answer, { status, headers: { "content-type": contentType } })) as unknown as typeof fetch,
    now: () => NOW,
    metrics,
    log: (line: string) => {
      try {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // not JSON
      }
    },
    sleep: async () => {},
  } as unknown as GatewayDeps;
  const res = await createGatewayApp(deps).request(`http://gw.test/${app.name}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: requestModel, messages: [], max_tokens: 1, stream: true }),
  });
  if (opts.cancelAfterFirstChunk) {
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 20));
  } else await res.arrayBuffer();
  await ledger.flush();
  return { rows: written, taps, status: res.status, log: logs.find((l) => l.event === "request") };
}

describe("usage tap through the gateway app, Kimi and Z.ai", () => {
  test("Kimi chat stream with the usage in the last choice records its tokens", async () => {
    const answer = sse({ model: "kimi-for-coding", choices: [{ index: 0, delta: { content: "x" } }] }, { model: "kimi-for-coding", choices: [{ index: 0, delta: {}, finish_reason: "stop", usage: { prompt_tokens: 50, completion_tokens: 6, cached_tokens: 10 } }] });
    const { rows, taps, log } = await run("kimi", "openai", "/chat/completions", answer, "text/event-stream");
    expect(rows[0]).toMatchObject({ provider: "kimi", inputTokens: 40, outputTokens: 6, cacheReadTokens: 10, status: "ok" });
    expect(log).toMatchObject({ tap: "ok" });
    expect(taps).toEqual([{ app: "tap-app", provider: "kimi", result: "ok" }]);
  });

  test("Z.ai chat stream with top-level usage records its tokens", async () => {
    const answer = sse({ model: "glm-5.4", choices: [{ index: 0, delta: { content: "x" } }] }, { model: "glm-5.4", choices: [], usage: { prompt_tokens: 30, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 5 } } });
    const { rows, taps } = await run("zai", "openai", "/chat/completions", answer, "text/event-stream");
    expect(rows[0]).toMatchObject({ provider: "zai", inputTokens: 25, outputTokens: 4, cacheReadTokens: 5 });
    expect(taps[0]).toMatchObject({ result: "ok" });
  });

  test("Z.ai and Kimi Anthropic streams record their tokens", async () => {
    const answer = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model: "glm-5.4", usage: { input_tokens: 12, output_tokens: 1 } } })}\n\nevent: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 9 } })}\n\n`;
    for (const provider of ["zai", "kimi"] as const) {
      const { rows } = await run(provider, "anthropic", "/v1/messages", answer, "text/event-stream");
      expect(rows[0]).toMatchObject({ inputTokens: 12, outputTokens: 9 });
    }
  });

  test("an answer without usage is counted as none, never silent", async () => {
    const { taps, log } = await run("kimi", "openai", "/chat/completions", sse({ model: "kimi-for-coding", choices: [{ index: 0, delta: { content: "x" } }] }), "text/event-stream");
    expect(log).toMatchObject({ tap: "none" });
    expect(taps).toEqual([{ app: "tap-app", provider: "kimi", result: "none" }]);
  });

  test("an upstream error is not counted as a tap miss", async () => {
    const { taps } = await run("kimi", "openai", "/chat/completions", '{"error":{"message":"x"}}', "application/json", 500);
    expect(taps).toEqual([]);
  });
});

describe("usage tap, cut answers and side calls", () => {
  const enc = new TextEncoder();
  test("a Kimi chat stream that the client cancels after one chunk is no tap miss", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(sse({ model: "kimi-for-coding", choices: [{ index: 0, delta: { content: "x" } }] }).split("\n\n")[0] + "\n\n"));
      },
      pull: () => new Promise(() => undefined),
    });
    const { taps, log } = await run("kimi", "openai", "/chat/completions", "", "text/event-stream", 200, "m-synthetic", { stream, cancelAfterFirstChunk: true });
    expect(taps.some((t) => t.result === "none")).toBe(false);
    expect(taps).toEqual([{ app: "tap-app", provider: "kimi", result: "aborted" }]);
    expect(log).toMatchObject({ tap: "aborted" });
  });

  test("a stream_error inside a 200 answer is no tap miss", async () => {
    const answer = `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`;
    const { taps, rows } = await run("zai", "anthropic", "/v1/messages", answer, "text/event-stream");
    expect(rows[0]).toMatchObject({ status: "stream_error" });
    expect(taps.some((t) => t.result === "none")).toBe(false);
    expect(taps).toEqual([{ app: "tap-app", provider: "zai", result: "aborted" }]);
  });

  test("a top-level cached_tokens survives an empty prompt_tokens_details", async () => {
    const answer = sse({ model: "kimi-for-coding", choices: [], usage: { prompt_tokens: 100, completion_tokens: 1, cached_tokens: 80, prompt_tokens_details: {} } });
    const { rows } = await run("kimi", "openai", "/chat/completions", answer, "text/event-stream");
    expect(rows[0]).toMatchObject({ cacheReadTokens: 80, inputTokens: 20 });
  });
});

describe("usage tap counter", () => {
  test("renders by app, provider and result; an unknown result counts as absent", async () => {
    const { PrometheusMetrics } = await import("../../src/gateway/metrics.ts");
    const m = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    m.usageTap({ app: "a", provider: "kimi", result: "none" });
    m.usageTap({ app: "a", provider: "kimi", result: "weird" });
    m.usageTap({ app: "a", provider: "kimi", result: "aborted" });
    const text = m.render();
    expect(text).toContain('ais_gateway_usage_tap_total{app="a",provider="kimi",result="none"} 1');
    expect(text).toContain('ais_gateway_usage_tap_total{app="a",provider="kimi",result="absent"} 1');
    expect(text).toContain('ais_gateway_usage_tap_total{app="a",provider="kimi",result="aborted"} 1');
  });
});

describe("served model and requested model", () => {
  const anthropicAnswer = (model: string): string => `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model, usage: { input_tokens: 3, output_tokens: 1 } } })}\n\n`;

  test("the row names the model the upstream reported and keeps the requested name apart", async () => {
    const { rows, status } = await run("zai", "anthropic", "/v1/messages", anthropicAnswer("glm-5.4"), "text/event-stream", 200, "claude-sonnet-5-5");
    expect(status).toBe(200);
    expect(rows[0]).toMatchObject({ model: "glm-5.4", requestedModel: "claude-sonnet-5-5" });
  });

  test("when the answer names no model the requested name is the model", async () => {
    const { rows } = await run("kimi", "openai", "/chat/completions", sse({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } }), "text/event-stream", 200, "kimi-for-coding");
    expect(rows[0]).toMatchObject({ model: "kimi-for-coding", requestedModel: "kimi-for-coding" });
  });

  test("a Claude model name on a Z.ai or Kimi app is forwarded, not refused (a client may pin it)", async () => {
    for (const provider of ["zai", "kimi"] as const) {
      const { status } = await run(provider, "anthropic", "/v1/messages", anthropicAnswer("glm-5.4"), "text/event-stream", 200, "claude-sonnet-5-5");
      expect(status).toBe(200);
    }
  });
});
