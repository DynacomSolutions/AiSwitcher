import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics, type GatewayMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { ApiStyle, GatewayApp, GatewayProvider, UsageRow } from "../../src/gateway/types.ts";

/** Synthetic end-to-end proof: the usage tap records tokens for Kimi and Z.ai answers, and a request with no tap result is visible. */
const NOW = new Date("2026-12-05T08:00:00.000Z");
const SESSION_KEY = "kimi-chat-SYNTHETIC_FIXTURE";
const sse = (...events: unknown[]): string => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";

async function run(provider: GatewayProvider, style: ApiStyle, path: string, answer: string, contentType: string, status = 200, requestModel = "m-synthetic", opts: { stream?: ReadableStream<Uint8Array>; cancelAfterFirstChunk?: boolean; reqBody?: string; method?: "GET" | "POST" } = {}) {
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
  const taps: Parameters<NonNullable<GatewayMetrics["usageTap"]>>[0][] = [];
  const metrics: GatewayMetrics = { ...noopMetrics, usageTap: (e) => void taps.push(e) };
  const logs: Array<Record<string, unknown>> = [];
  let forwardedBody: string | undefined;
  const deps = {
    store,
    ledger,
    creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE` }), loggedOut: async () => false } as unknown as GatewayDeps["creds"],
    fetch: (async (_url: unknown, init?: RequestInit) => {
      if (init?.body) forwardedBody = await new Response(init.body).text();
      return new Response(opts.stream ?? answer, { status, headers: { "content-type": contentType } });
    }) as typeof fetch,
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
    method: opts.method ?? "POST",
    headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", "x-session-id": SESSION_KEY },
    ...(opts.method !== "GET" ? { body: opts.reqBody ?? JSON.stringify({ model: requestModel, messages: [], max_tokens: 1, stream: true }) } : {}),
  });
  let responseBody: string | undefined;
  if (opts.cancelAfterFirstChunk) {
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 20));
  } else responseBody = await res.text();
  await ledger.close();
  return { rows: written, taps, status: res.status, forwardedBody, responseBody, log: logs.find((l) => l.event === "request") };
}

describe("usage tap through the gateway app, Kimi and Z.ai", () => {
  const kimiModel = "kimi-for-coding";
  const topUsage = {
    prompt_tokens: 50, completion_tokens: 6, total_tokens: 56, cached_tokens: 10,
    prompt_tokens_details: { cached_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 3 },
  };
  const choiceUsage = { prompt_tokens: 50, completion_tokens: 6, cached_tokens: 10, completion_tokens_details: { reasoning_tokens: 3 } };
  const topAnswer = { model: kimiModel, choices: [{ index: 0, message: { content: "x" } }], usage: topUsage };
  const choiceAnswer = { model: kimiModel, usage: {}, choices: [{ index: 0, message: { content: "x" }, usage: choiceUsage }] };

  test.each([
    ["anthropic", true, "top-level", { ...topAnswer, choices: [] }],
    ["openai", true, "choice", { ...choiceAnswer, choices: [{ index: 0, delta: {}, finish_reason: "stop", usage: choiceUsage }] }],
    ["anthropic", false, "choice", choiceAnswer],
    ["openai", false, "top-level", topAnswer],
  ] as const)("Kimi %s app records chat usage (streamed=%s, %s)", async (style, stream, _location, event) => {
    const first = { model: kimiModel, choices: [{ index: 0, delta: { content: "x" } }] };
    const answer = stream ? sse(first, event) : JSON.stringify(event);
    const reqBody = JSON.stringify({ model: kimiModel, stream });
    const { rows, taps, log, forwardedBody, responseBody } = await run(
      "kimi", style, "/v1/chat/completions", answer, stream ? "text/event-stream" : "application/json", 200, kimiModel, { reqBody },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      model: kimiModel, inputTokens: 40, outputTokens: 6, cacheReadTokens: 10, cacheWriteTokens: 0,
      reasoningTokens: 3, routeKind: "model", status: "ok", streamed: stream, identity: "alice", sessionKey: SESSION_KEY,
    });
    expect(rows[0]?.estCostUsd).toBeCloseTo((40 * 2 + 6 * 10 + 10 * 0.2) / 1_000_000, 12);
    expect(log).toMatchObject({ kind: "inference", tap: "ok" });
    expect(taps).toEqual([{ app: "tap-app", provider: "kimi", result: "ok" }]);
    expect(forwardedBody).toBe(reqBody);
    expect(responseBody).toBe(answer);
  });

  test.each([
    ["negative", false, -1, 6, undefined],
    ["fractional", true, 3.75, 6, 3],
    ["above output", false, 9, 6, 6],
    ["outside bigint range", true, 1e30, 6, 6],
    ["above the safe integer limit", false, 1e30, Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER],
  ] as const)("Kimi chat handles a reasoning count that is %s", async (_label, stream, count, output, expected) => {
    const reply = {
      ...topAnswer,
      usage: { ...topUsage, total_tokens: topUsage.prompt_tokens + output, completion_tokens: output, completion_tokens_details: { reasoning_tokens: count } },
    };
    const body = stream ? sse({ ...reply, choices: [] }) : JSON.stringify(reply);
    const reqBody = JSON.stringify({ model: kimiModel, stream });
    const { rows, responseBody } = await run(
      "kimi", "openai", "/chat/completions", body, stream ? "text/event-stream" : "application/json", 200, kimiModel, { reqBody },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ inputTokens: 40, outputTokens: output, identity: "alice", sessionKey: SESSION_KEY });
    if (expected === undefined) expect(rows[0]).not.toHaveProperty("reasoningTokens");
    else expect(rows[0]?.reasoningTokens).toBe(expected);
    expect(responseBody).toBe(body);
  });

  test("Kimi chat JSON without usage keeps the row and reports no usage", async () => {
    const reply = { model: kimiModel, choices: topAnswer.choices };
    const reqBody = JSON.stringify({ model: kimiModel, stream: false });
    const { rows, taps } = await run("kimi", "openai", "/chat/completions", JSON.stringify(reply), "application/json", 200, kimiModel, { reqBody });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, identity: "alice", sessionKey: SESSION_KEY,
    });
    expect(rows[0]).not.toHaveProperty("reasoningTokens");
    expect(taps).toEqual([{ app: "tap-app", provider: "kimi", result: "none", format: "json" }]);
  });

  test.each([
    ["GET", "/v1/models", { data: [] }],
    ["POST", "/v1/files", { status: "ok" }],
  ] as const)("Kimi %s %s stays out of the ledger", async (method, path, body) => {
    const { rows, taps, log, status } = await run("kimi", "anthropic", path, JSON.stringify(body), "application/json", 200, kimiModel, { method });
    expect(status).toBe(200);
    expect(log).toMatchObject({ kind: "meta" });
    expect(rows).toEqual([]);
    expect(taps).toEqual([]);
  });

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

  test.each([
    ["empty usage", {}, ["$.usage:object"]],
    ["unrecognised counters", { total_tokens: 42 }, ["$.usage.total_tokens:number"]],
    ["non-numeric counters", { input_tokens: "sk-SYNTHETIC_FIXTURE-private-counter" }, ["$.usage.input_tokens:string"]],
  ] as const)("Kimi Anthropic JSON with %s reports no usage", async (_label, usage, paths) => {
    const { log, taps } = await run("kimi", "anthropic", "/v1/messages", JSON.stringify({ usage }), "application/json");
    expect(log).toMatchObject({ tap: "none", responseShape: { format: "json", paths: expect.arrayContaining([...paths]) } });
    expect(JSON.stringify(log)).not.toContain("SYNTHETIC_FIXTURE");
    expect(taps).toEqual([{ app: "tap-app", provider: "kimi", result: "none", format: "json" }]);
  });

  test("a recognised zero reports ok and logs the usage shape", async () => {
    const usage = { cache_read_input_tokens: 0, total_tokens: 42 };
    const reply = { usage, content: "sk-SYNTHETIC_FIXTURE-private-reply" };
    for (const [body, contentType, format] of [
      [JSON.stringify(reply), "application/json", "json"],
      [sse({ type: "message_delta", ...reply }, { type: "message_stop" }), "text/event-stream", "sse"],
    ] as const) {
      const { rows, log, taps } = await run("kimi", "anthropic", "/v1/messages", body, contentType);
      expect(rows[0]).toMatchObject({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
      expect(log).toMatchObject({ tap: "ok", responseShape: { format, paths: expect.arrayContaining(["$.usage.cache_read_input_tokens:number", "$.usage.total_tokens:number"]) } });
      expect(JSON.stringify(log)).not.toContain("SYNTHETIC_FIXTURE");
      expect(taps).toEqual([{ app: "tap-app", provider: "kimi", result: "ok" }]);
    }
  });

  test("a cache-only hit reports ok without a zero-usage diagnostic", async () => {
    const answer = sse({ type: "message_start", message: { usage: { cache_read_input_tokens: 12 } } }, { type: "message_delta", usage: {} });
    const { rows, log, taps } = await run("kimi", "anthropic", "/v1/messages", answer, "text/event-stream");
    expect(rows[0]).toMatchObject({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 12, cacheWriteTokens: 0 });
    expect(log).toMatchObject({ tap: "ok" });
    expect(log).not.toHaveProperty("responseShape");
    expect(taps).toEqual([{ app: "tap-app", provider: "kimi", result: "ok" }]);
  });

  test("zero-usage diagnostics repeat only after the window for each app and provider", async () => {
    let now = NOW.getTime();
    const store = new MemoryGatewayStore();
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    const logs: Array<Record<string, unknown>> = [];
    const taps: string[] = [];
    const gateway = createGatewayApp({
      store,
      ledger,
      creds: {
        get: async () => ({ identity: "alice", accessToken: "SYNTHETIC_FIXTURE-tap-key" }),
        refreshAfter401: async () => { throw new Error("unexpected credential refresh"); },
      },
      usageFor: async () => undefined,
      poolMembers: async () => ["alice"],
      fetch: (async () => Response.json({ usage: { input_tokens: 0, output_tokens: 0 } })) as unknown as typeof fetch,
      now: () => new Date(now),
      metrics: { ...noopMetrics, usageTap: (result) => void taps.push(result.result) },
      log: (line) => logs.push(JSON.parse(line)),
    });
    const app: GatewayApp = { name: "tap-app", owner: "o", namespace: "ns", provider: "kimi", style: "anthropic", target: { kind: "pin", identity: "alice" }, state: "active", createdAt: NOW.toISOString() };
    const addApp = async (name: string) => {
      await store.putApp({ ...app, name });
      const token = generateToken();
      await store.addToken({ app: name, prefix: token.prefix, hash: token.hash, createdAt: NOW.toISOString() });
      return async () => {
        const res = await gateway.request(`http://gw.test/${name}/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" }, body: "{}" });
        expect(res.status).toBe(200);
        await res.arrayBuffer();
      };
    };
    const first = await addApp(app.name);
    const second = await addApp("other-app");
    const diagnostics = () => logs.filter((line) => line.event === "request" && line.responseShape).map((line) => [line.app, line.provider]);
    try {
      for (let i = 0; i < 12; i++) await first();
      expect(diagnostics()).toEqual([[app.name, "kimi"]]);
      await second();
      await store.putApp({ ...app, provider: "zai" });
      await first();
      const firstWindow = [[app.name, "kimi"], ["other-app", "kimi"], [app.name, "zai"]];
      expect(diagnostics()).toEqual(firstWindow);
      await store.putApp(app);
      now += 10 * 60_000 - 1;
      await first();
      expect(diagnostics()).toEqual(firstWindow);
      now += 1;
      await first();
      expect(diagnostics()).toEqual([...firstWindow, [app.name, "kimi"]]);
      expect(taps).toEqual(Array(16).fill("ok"));
      expect(logs.filter((line) => line.event === "request")).toHaveLength(16);
    } finally {
      await ledger.close();
    }
  });

  test("an answer without usage is counted as none, never silent", async () => {
    const secret = "sk-SYNTHETIC_FIXTURE-private-content";
    const answer = `event: response.created\ndata: {"response":{"id":"${secret}"}}\n\nevent: ${secret}\ndata: {"choices":[{"delta":{"content":"${secret}"},"index":1}]}\n\ndata: [DONE]\n\n`;
    const { taps, log, responseBody } = await run("kimi", "anthropic", `/v1/chat/completions?sample=${secret}`, answer, `text/event-stream; sample=${secret}`);
    expect(log).toMatchObject({
      tap: "none", method: "POST", path: "/tap-app/v1/chat/completions", stream: true, includeUsageSet: false,
      upstreamContentType: "text/event-stream",
      responseShape: {
        format: "sse", events: ["response.created", "other"],
        paths: ["$:object", "$.choices:array", "$.choices[]:object", "$.choices[].delta:object", "$.choices[].delta.content:string", "$.choices[].index:number"],
      },
    });
    expect(JSON.stringify(log)).not.toContain(secret);
    expect(responseBody).toBe(answer);
    expect(taps).toEqual([{ app: "tap-app", provider: "kimi", result: "none", format: "sse" }]);
  });

  test("a JSON body with no usage shows its shape and masks path identifiers", async () => {
    const secret = "sk-SYNTHETIC_FIXTURE-private-name";
    const { log } = await run("subq", "openai", `/v1/embeddings/${secret}`, JSON.stringify({ id: secret, [secret]: true }), "application/json", 201, "m-synthetic", { reqBody: '{"stream_options":{"include_usage":false}}' });
    expect(log).toMatchObject({
      tap: "none", method: "POST", path: "/tap-app/v1/embeddings/{id}", stream: false, includeUsageSet: true,
      upstreamContentType: "application/json", responseShape: { format: "json", paths: ["$:object", "$.*:boolean", "$.id:string"] },
    });
    expect(JSON.stringify(log)).not.toContain(secret);
  });

  test("unparseable success logs no body text", async () => {
    const secret = "sk-SYNTHETIC_FIXTURE-malformed";
    const { log, taps } = await run("subq", "openai", "/responses", secret, "application/json");
    expect(log).toMatchObject({
      tap: "unparseable", method: "POST", path: "/tap-app/responses", stream: true, includeUsageSet: false,
      upstreamContentType: "application/json", responseShape: { format: "json", data: "unparseable" },
    });
    expect(JSON.stringify(log)).not.toContain(secret);
    expect(taps).toEqual([{ app: "tap-app", provider: "subq", result: "unparseable", format: "json" }]);
  });

  test("an upstream error is not counted as a tap miss", async () => {
    const { taps } = await run("kimi", "openai", "/chat/completions", '{"error":{"message":"x"}}', "application/json", 500);
    expect(taps).toEqual([]);
  });
});

describe("stream usage injection", () => {
  const key = "AIS_GATEWAY_STREAM_USAGE_INJECT";
  const answer = sse({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } });
  const call = (provider: GatewayProvider, path: string, reqBody: string) =>
    run(provider, "openai", path, answer, "text/event-stream", 200, "m-synthetic", { reqBody });

  test("the unset and off flag forward the original bytes", async () => {
    const old = process.env[key];
    try {
      const body = '{ "stream": true, "messages": [] }';
      delete process.env[key];
      expect((await call("subq", "/chat/completions", body)).forwardedBody).toBe(body);
      process.env[key] = "0";
      expect((await call("kimi", "/chat/completions", body)).forwardedBody).toBe(body);
    } finally {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
  });

  test("the enabled flag adds only the missing option to SubQ and Kimi chat streams", async () => {
    const old = process.env[key];
    process.env[key] = "1";
    try {
      const subq = await call("subq", "/chat/completions", '{ "stream": true, "seed": 9007199254740993 }');
      expect(subq.forwardedBody).toBe('{"stream_options":{"include_usage":true}, "stream": true, "seed": 9007199254740993 }');
      expect(subq.responseBody).toBe(answer);
      expect(subq.rows[0]).toMatchObject({ inputTokens: 3, outputTokens: 1 });
      expect(subq.log).not.toHaveProperty("responseShape");

      process.env[key] = "true";
      const kimi = await call("kimi", "/chat/completions", '{"stream":true,"stream_options":{"other":1},"stream_\\u006fptions":{ "extra": 2 }}');
      expect(kimi.forwardedBody).toBe('{"stream":true,"stream_options":{"other":1},"stream_\\u006fptions":{"include_usage":true, "extra": 2 }}');
      expect((await call("kimi", "/chat/completions", '{"stream":true,"stream_options":{ }}')).forwardedBody).toBe('{"stream":true,"stream_options":{"include_usage":true }}');

      for (const body of [
        '{"stream":true,"stream_options":{"include_usage":true}}',
        '{"stream":true,"stream_options":{"include_usage":false}}',
        '{"stream":true,"stream_options":{"include_usage":null}}',
        '{"stream":false,"stream_options":{}}',
        '{"messages":[]}',
      ]) expect((await call("subq", "/chat/completions", body)).forwardedBody).toBe(body);
      expect((await call("subq", "/responses", '{"stream":true}')).forwardedBody).toBe('{"stream":true}');
      expect((await call("zai", "/chat/completions", '{"stream":true}')).forwardedBody).toBe('{"stream":true}');
    } finally {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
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
    m.usageTap({ app: "a", provider: "kimi", result: "none", format: "sse" });
    m.usageTap({ app: "a", provider: "kimi", result: "unparseable", format: "arbitrary" });
    m.usageTap({ app: "a", provider: "kimi", result: "weird", format: "json" });
    m.usageTap({ app: "a", provider: "kimi", result: "aborted" });
    const text = m.render();
    expect(text).toContain('ais_gateway_usage_tap_total{app="a",provider="kimi",result="none",format="sse"} 1');
    expect(text).toContain('ais_gateway_usage_tap_total{app="a",provider="kimi",result="unparseable",format="-"} 1');
    expect(text).toContain('ais_gateway_usage_tap_total{app="a",provider="kimi",result="absent",format="-"} 1');
    expect(text).toContain('ais_gateway_usage_tap_total{app="a",provider="kimi",result="aborted",format="-"} 1');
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

  test("a mappable Claude model name on a Z.ai or Kimi app is forwarded, not refused (a client may pin it)", async () => {
    for (const provider of ["zai", "kimi"] as const) {
      const { status } = await run(provider, "anthropic", "/v1/messages", anthropicAnswer("glm-5.4"), "text/event-stream", 200, "claude-sonnet-5-5");
      expect(status).toBe(200);
    }
  });

  test("the upstream echoes the Claude name: Z.ai row holds the GLM model, requested_model the Claude name", async () => {
    const { rows } = await run("zai", "anthropic", "/v1/messages", anthropicAnswer("claude-sonnet-5-5"), "text/event-stream", 200, "claude-sonnet-5-5");
    expect(rows[0]).toMatchObject({ model: "glm-5.3-flash", requestedModel: "claude-sonnet-5-5" });
  });

  test("the upstream names no model: Z.ai row holds the GLM model, requested_model the Claude name", async () => {
    const none = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 3, output_tokens: 1 } } })}\n\n`;
    const { rows } = await run("zai", "anthropic", "/v1/messages", none, "text/event-stream", 200, "claude-haiku-4-5");
    expect(rows[0]).toMatchObject({ model: "glm-5.3-flash", requestedModel: "claude-haiku-4-5" });
  });

  test("Kimi maps every Claude name to kimi-for-coding: the row is relabelled, nothing is refused", async () => {
    for (const echoed of ["claude-sonnet-5-5", undefined]) {
      const answer = sse({ ...(echoed ? { model: echoed } : {}), choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } });
      const { rows, status } = await run("kimi", "openai", "/chat/completions", answer, "text/event-stream", 200, "claude-sonnet-5-5");
      expect(status).toBe(200);
      expect(rows[0]).toMatchObject({ model: "kimi-for-coding", requestedModel: "claude-sonnet-5-5" });
    }
  });

  test("an unmappable Claude name on a Z.ai app is refused with a 400 that names the model", async () => {
    const { status, responseBody, forwardedBody, rows } = await run("zai", "anthropic", "/v1/messages", anthropicAnswer("glm-5.4"), "text/event-stream", 200, "claude-fable-5");
    expect(status).toBe(400);
    expect(forwardedBody).toBeUndefined();
    expect(responseBody).toMatchInlineSnapshot(`"{"type":"error","error":{"type":"invalid_request_error","message":"AIS gateway: model \\"claude-fable-5\\" is not accepted on a Z.ai route: no Claude model runs here. Send a glm-* model, or the Claude alias claude-opus, claude-sonnet or claude-haiku (a numeric version or snapshot date may follow)."}}"`);
    expect(rows[0]).toMatchObject({ status: "rejected", httpStatus: 400, requestedModel: "claude-fable-5" });
  });
});
