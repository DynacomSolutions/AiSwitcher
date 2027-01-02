import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { CONNECT_FLAG_END_STREAM, encodeConnectFrame } from "../../src/gateway/connect-rpc.ts";
import { ProtoWriter } from "../../src/gateway/gemini-live-proto.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { extractThoughtLevel, normalizeComparableModel } from "../../src/gateway/telemetry-labels.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { ApiStyle, GatewayApp, GatewayProvider, UsageRow } from "../../src/gateway/types.ts";
import { isCyberPolicyViolation } from "../../src/gateway/upstream-error.ts";
import { UsageTap } from "../../src/gateway/usage.ts";

const ENC = new TextEncoder();
const NOW = new Date("2027-01-02T06:00:00.000Z");
const FOUR_MIB = 4 * 1024 * 1024;

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

function bedrockFrame(payload: string): Uint8Array {
  const body = Buffer.from(payload, "utf8");
  const total = 16 + body.length;
  const out = Buffer.alloc(total);
  out.writeUInt32BE(total, 0);
  out.writeUInt32BE(0, 4);
  body.copy(out, 12);
  return out;
}

async function setupRig(opts: {
  provider: GatewayProvider;
  style: ApiStyle;
  name?: string;
  fetchImpl: typeof fetch;
}) {
  const store = new CapturingStore();
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
  const logs: Array<Record<string, unknown>> = [];
  const appRecord: GatewayApp = {
    name: opts.name ?? `test-${opts.provider}`,
    owner: "o",
    namespace: "agents",
    consumer: "agents",
    provider: opts.provider,
    style: opts.style,
    target: { kind: "pin", identity: "acct-a" },
    state: "active",
    createdAt: NOW.toISOString(),
  };
  await store.putApp(appRecord);
  const tok = generateToken();
  await store.addToken({ app: appRecord.name, prefix: tok.prefix, hash: tok.hash, createdAt: NOW.toISOString() });

  const deps: GatewayDeps = {
    store,
    ledger,
    metrics,
    creds: {
      get: async (_p, identity) => ({
        identity,
        accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`,
        ...(opts.provider === "gemini" ? { projectId: "SYNTHETIC_FIXTURE-proj", geminiRoute: "antigravity" as const } : {}),
        ...(opts.provider === "bedrock" ? { apiKey: "bk-SYNTHETIC_FIXTURE", region: "us-east-1" } : {}),
      }),
      refreshAfter401: async (_p, identity) => ({
        identity,
        accessToken: `tok-${identity}-fresh-SYNTHETIC_FIXTURE`,
      }),
      loggedOut: async () => false,
    },
    usageFor: async () => ({ status: "live", maxUtilization: 10, capturedAt: NOW.toISOString() }),
    poolMembers: async () => ["acct-a"],
    fetch: opts.fetchImpl,
    now: () => NOW,
    log: (line) => {
      try {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Ignore non-JSON log lines.
      }
    },
  };

  const gw = createGatewayApp(deps);
  const rows = async (): Promise<UsageRow[]> => {
    await ledger.flush();
    return store.written;
  };
  return { gw, token: tok.token, app: appRecord, metrics, logs, rows };
}

describe("ASTRA-16: incomplete_stream detection across SSE and framed protocols", () => {
  test("UsageTap.isStreamed() distinguishes SSE, sniffed SSE, Bedrock eventstream, and ConnectRPC from JSON", () => {
    expect(new UsageTap("anthropic", "text/event-stream").isStreamed()).toBe(true);
    expect(new UsageTap("bedrock", "application/vnd.amazon.eventstream").isStreamed()).toBe(true);
    expect(new UsageTap("cursor", "application/connect+proto").isStreamed()).toBe(true);
    expect(new UsageTap("cursor", "application/connect+json").isStreamed()).toBe(true);
    expect(new UsageTap("anthropic", "application/json").isStreamed()).toBe(false);
    expect(new UsageTap("openai-chat", "application/json").isStreamed()).toBe(false);

    const sniffedSse = new UsageTap("openai-responses", "");
    sniffedSse.write(ENC.encode('data: {"type":"response.in_progress"}\n\n'));
    expect(sniffedSse.isStreamed()).toBe(true);
    expect(sniffedSse.isComplete()).toBe(false);

    const sniffedJson = new UsageTap("openai-chat", "");
    sniffedJson.write(ENC.encode('{"model":"m","usage":{"prompt_tokens":1,"completion_tokens":2}}'));
    expect(sniffedJson.isStreamed()).toBe(false);
  });

  test("Anthropic SSE: completed records ok; truncated clean EOF records incomplete_stream with partial tokens once; disconnected records client_aborted; in-body error records stream_error", async () => {
    // 1. Completed SSE
    const completedSse =
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":50,"output_tokens":1}}}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    const rOk = await setupRig({
      provider: "claude",
      style: "anthropic",
      fetchImpl: (async () => new Response(completedSse, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch,
    });
    const resOk = await rOk.gw.request(`http://gw.test/${rOk.app.name}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${rOk.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.358" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, messages: [] }),
    });
    expect(await resOk.text()).toBe(completedSse);
    expect(await rOk.rows()).toHaveLength(1);
    expect((await rOk.rows())[0]).toMatchObject({ status: "ok", inputTokens: 50, outputTokens: 20, streamed: true });

    // 2. Truncated clean EOF (no message_stop)
    const truncatedSse =
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":50,"output_tokens":1}}}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":12}}\n\n';
    const rTrunc = await setupRig({
      provider: "claude",
      style: "anthropic",
      fetchImpl: (async () => new Response(truncatedSse, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch,
    });
    const resTrunc = await rTrunc.gw.request(`http://gw.test/${rTrunc.app.name}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${rTrunc.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.358" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, messages: [] }),
    });
    expect(resTrunc.status).toBe(200);
    expect(await resTrunc.text()).toBe(truncatedSse);
    const truncRows = await rTrunc.rows();
    expect(truncRows).toHaveLength(1);
    expect(truncRows[0]).toMatchObject({
      status: "incomplete_stream",
      httpStatus: 200,
      inputTokens: 50,
      outputTokens: 12,
      streamed: true,
    });
    expect(rTrunc.logs.find((l) => l.event === "request")).toMatchObject({
      status: "incomplete_stream",
      tap: "aborted",
    });
    expect(rTrunc.metrics.render()).toContain('ais_gateway_requests_total{app="test-claude",provider="claude",identity="acct-a",status="incomplete_stream",model="claude-sonnet-4-6",thought_level="none"} 1');
    expect(rTrunc.metrics.render()).toContain('ais_gateway_tokens_total{app="test-claude",provider="claude",identity="acct-a",kind="input",model="claude-sonnet-4-6",thought_level="none"} 50');

    // 3. Disconnected mid-stream before message_stop -> client_aborted
    const rDisc = await setupRig({
      provider: "claude",
      style: "anthropic",
      fetchImpl: (async () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(ENC.encode('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":33,"output_tokens":1}}}\n\n'));
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }) as unknown as typeof fetch,
    });
    const ac = new AbortController();
    const resDisc = await rDisc.gw.request(`http://gw.test/${rDisc.app.name}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${rDisc.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.358" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, messages: [] }),
      signal: ac.signal,
    });
    const reader = resDisc.body!.getReader();
    await reader.read();
    ac.abort();
    await reader.cancel().catch(() => undefined);
    const discRows = await rDisc.rows();
    expect(discRows).toHaveLength(1);
    expect(discRows[0]).toMatchObject({ status: "client_aborted", inputTokens: 33, streamed: true });

    // 4. In-body stream_error takes precedence over incomplete_stream
    const errSse =
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":10,"output_tokens":1}}}\n\n' +
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
    const rErr = await setupRig({
      provider: "claude",
      style: "anthropic",
      fetchImpl: (async () => new Response(errSse, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch,
    });
    const resErr = await rErr.gw.request(`http://gw.test/${rErr.app.name}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${rErr.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.358" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, messages: [] }),
    });
    await resErr.text();
    expect((await rErr.rows())[0]).toMatchObject({ status: "stream_error", inputTokens: 10 });
  });

  test("Codex Responses, Gemini SSE, OpenAI Chat SSE, Bedrock eventstream, and ConnectRPC detect incomplete_stream vs ok", async () => {
    // Codex truncated Responses stream
    const rCodex = await setupRig({
      provider: "codex",
      style: "openai",
      fetchImpl: (async () =>
        new Response('event: response.created\ndata: {"type":"response.created","response":{"model":"gpt-6.3-astra","status":"in_progress"}}\n\n', {
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    });
    await (await rCodex.gw.request(`http://gw.test/${rCodex.app.name}/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${rCodex.token}`, "content-type": "application/json", "user-agent": "codex_cli_rs/0.180.0" },
      body: JSON.stringify({ model: "gpt-6.3-astra", stream: true, input: [] }),
    })).text();
    expect((await rCodex.rows())[0]).toMatchObject({ status: "incomplete_stream", streamed: true });

    const rCodexOk = await setupRig({
      provider: "codex",
      style: "openai",
      fetchImpl: (async () =>
        new Response(
          `event: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-6.3-astra","status":"completed","output":[{"type":"message","text":"${"x".repeat(1536 * 1024)}"}],"usage":{"input_tokens":600,"output_tokens":150,"input_tokens_details":{"cached_tokens":100}}}}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )) as unknown as typeof fetch,
    });
    const resCodexOk = await rCodexOk.gw.request(`http://gw.test/${rCodexOk.app.name}/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${rCodexOk.token}`, "content-type": "application/json", "user-agent": "codex_cli_rs/0.180.0" },
      body: JSON.stringify({ model: "gpt-6.3-astra", stream: true, input: [] }),
    });
    expect(resCodexOk.status).toBe(200);
    await resCodexOk.text();
    expect((await rCodexOk.rows())[0]).toMatchObject({
      status: "ok",
      inputTokens: 500,
      outputTokens: 150,
      cacheReadTokens: 100,
      streamed: true,
    });

    // Gemini blocked prompt (promptFeedback.blockReason without candidates) -> ok, not incomplete_stream
    const rGemBlocked = await setupRig({
      provider: "gemini",
      style: "gemini",
      fetchImpl: (async () =>
        new Response('data: {"response":{"modelVersion":"gemini-4-neon","promptFeedback":{"blockReason":"SAFETY"},"usageMetadata":{"promptTokenCount":42,"candidatesTokenCount":0}}}\n\n', {
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    });
    await (await rGemBlocked.gw.request(`http://gw.test/${rGemBlocked.app.name}/v1internal:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { authorization: `Bearer ${rGemBlocked.token}`, "content-type": "application/json", "user-agent": "antigravity/1.6.7" },
      body: JSON.stringify({ model: "gemini-4-neon", request: { contents: [] } }),
    })).text();
    expect((await rGemBlocked.rows())[0]).toMatchObject({ status: "ok", inputTokens: 42, outputTokens: 0, streamed: true });

    // Gemini truncated SSE (intermediate usageMetadata without finishReason)
    const rGem = await setupRig({
      provider: "gemini",
      style: "gemini",
      fetchImpl: (async () =>
        new Response('data: {"response":{"modelVersion":"gemini-4-neon","candidates":[{"content":{"parts":[{"text":"partial"}]}}],"usageMetadata":{"promptTokenCount":80,"candidatesTokenCount":7}}}\n\n', {
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    });
    await (await rGem.gw.request(`http://gw.test/${rGem.app.name}/v1internal:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { authorization: `Bearer ${rGem.token}`, "content-type": "application/json", "user-agent": "antigravity/1.6.7" },
      body: JSON.stringify({ model: "gemini-4-neon", request: { contents: [] } }),
    })).text();
    expect((await rGem.rows())[0]).toMatchObject({ status: "incomplete_stream", inputTokens: 80, outputTokens: 7, streamed: true });

    // OpenAI Chat SSE: truncated without finish_reason/[DONE] -> incomplete_stream; with finish_reason/[DONE] -> ok
    const rChatTrunc = await setupRig({
      provider: "grok",
      style: "openai",
      fetchImpl: (async () =>
        new Response('data: {"model":"grok-4.6","choices":[{"index":0,"delta":{"content":"partial"}}],"usage":{"prompt_tokens":18,"completion_tokens":3}}\n\n', {
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    });
    await (await rChatTrunc.gw.request(`http://gw.test/${rChatTrunc.app.name}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${rChatTrunc.token}`, "content-type": "application/json", "user-agent": "grok-cli/1.0.79" },
      body: JSON.stringify({ model: "grok-4.6", stream: true, messages: [] }),
    })).text();
    expect((await rChatTrunc.rows())[0]).toMatchObject({ status: "incomplete_stream", inputTokens: 18, outputTokens: 3, streamed: true });

    const rChatOk = await setupRig({
      provider: "grok",
      style: "openai",
      fetchImpl: (async () =>
        new Response(
          'data: {"model":"grok-4.6","choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":18,"completion_tokens":6}}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        )) as unknown as typeof fetch,
    });
    await (await rChatOk.gw.request(`http://gw.test/${rChatOk.app.name}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${rChatOk.token}`, "content-type": "application/json", "user-agent": "grok-cli/1.0.79" },
      body: JSON.stringify({ model: "grok-4.6", stream: true, messages: [] }),
    })).text();
    expect((await rChatOk.rows())[0]).toMatchObject({ status: "ok", inputTokens: 18, outputTokens: 6, streamed: true });

    // Bedrock InvokeModelWithResponseStream: truncated before message_stop -> incomplete_stream; with message_stop -> ok
    const startB64 = Buffer.from('{"type":"message_start","message":{"model":"claude","usage":{"input_tokens":14,"output_tokens":2}}}', "utf8").toString("base64");
    const stopB64 = Buffer.from('{"type":"message_stop"}', "utf8").toString("base64");
    const rBedrock = await setupRig({
      provider: "bedrock",
      style: "anthropic",
      fetchImpl: (async () =>
        new Response(bedrockFrame(JSON.stringify({ bytes: startB64 })), {
          headers: { "content-type": "application/vnd.amazon.eventstream" },
        })) as unknown as typeof fetch,
    });
    await (await rBedrock.gw.request(`http://gw.test/${rBedrock.app.name}/model/anthropic.claude-sonnet-4-6/invoke-with-response-stream`, {
      method: "POST",
      headers: { authorization: `Bearer ${rBedrock.token}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    })).arrayBuffer();
    expect((await rBedrock.rows())[0]).toMatchObject({ status: "incomplete_stream", inputTokens: 14, outputTokens: 2, streamed: true });

    const rBedrockOk = await setupRig({
      provider: "bedrock",
      style: "anthropic",
      fetchImpl: (async () =>
        new Response(
          Buffer.concat([
            bedrockFrame(JSON.stringify({ bytes: startB64 })),
            bedrockFrame(JSON.stringify({ bytes: stopB64 })),
          ]),
          { headers: { "content-type": "application/vnd.amazon.eventstream" } },
        )) as unknown as typeof fetch,
    });
    await (await rBedrockOk.gw.request(`http://gw.test/${rBedrockOk.app.name}/model/anthropic.claude-sonnet-4-6/invoke-with-response-stream`, {
      method: "POST",
      headers: { authorization: `Bearer ${rBedrockOk.token}`, "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    })).arrayBuffer();
    expect((await rBedrockOk.rows())[0]).toMatchObject({ status: "ok", inputTokens: 14, outputTokens: 2, streamed: true });

    // Grok Build ConnectRPC truncated without CONNECT_FLAG_END_STREAM
    const usageWriter = new ProtoWriter();
    usageWriter.writeVarint(1, 25);
    usageWriter.writeVarint(2, 5);
    const serverMsg = new ProtoWriter();
    serverMsg.writeMessage(12, usageWriter.finish());
    const partialFrame = encodeConnectFrame(serverMsg.finish(), 0x00);
    const completeFrame = new Uint8Array(Buffer.concat([partialFrame, encodeConnectFrame(ENC.encode("{}"), CONNECT_FLAG_END_STREAM)]));

    const rCursorTrunc = await setupRig({
      provider: "grokbuild",
      style: "cursor",
      fetchImpl: (async () => new Response(partialFrame, { headers: { "content-type": "application/connect+proto" } })) as unknown as typeof fetch,
    });
    await (await rCursorTrunc.gw.request(`http://gw.test/${rCursorTrunc.app.name}/agent.v1.AgentService/RunSSE`, {
      method: "POST",
      headers: { authorization: `Bearer ${rCursorTrunc.token}`, "content-type": "application/connect+proto" },
      body: new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x00]),
    })).arrayBuffer();
    expect((await rCursorTrunc.rows())[0]).toMatchObject({ status: "incomplete_stream", inputTokens: 25, outputTokens: 5, streamed: true });

    const rCursorOk = await setupRig({
      provider: "grokbuild",
      style: "cursor",
      fetchImpl: (async () => new Response(completeFrame, { headers: { "content-type": "application/connect+proto" } })) as unknown as typeof fetch,
    });
    await (await rCursorOk.gw.request(`http://gw.test/${rCursorOk.app.name}/agent.v1.AgentService/RunSSE`, {
      method: "POST",
      headers: { authorization: `Bearer ${rCursorOk.token}`, "content-type": "application/connect+proto" },
      body: new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x00]),
    })).arrayBuffer();
    expect((await rCursorOk.rows())[0]).toMatchObject({ status: "ok", inputTokens: 25, outputTokens: 5, streamed: true });
  });

  test("non-streaming JSON responses still record ok", async () => {
    const rJson = await setupRig({
      provider: "claude",
      style: "anthropic",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ model: "claude-sonnet-4-6", usage: { input_tokens: 15, output_tokens: 4 } }), {
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    const res = await rJson.gw.request(`http://gw.test/${rJson.app.name}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${rJson.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.358" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }),
    });
    expect(res.status).toBe(200);
    await res.text();
    expect((await rJson.rows())[0]).toMatchObject({ status: "ok", inputTokens: 15, outputTokens: 4, streamed: false });
  });
});

describe("OPUS-03: ais_gateway_model_mismatch_total and mismatch logging", () => {
  test("normalizeComparableModel ignores models/ prefix, Gemini thought-level suffixes, and case", () => {
    expect(normalizeComparableModel("models/GEMINI-4-NEON-HIGH")).toBe("gemini-4-neon");
    expect(normalizeComparableModel("gemini-4-neon-medium")).toBe("gemini-4-neon");
    expect(normalizeComparableModel("gemini-4-neon")).toBe("gemini-4-neon");
    expect(normalizeComparableModel("gemini-4-neon-s")).toBe("gemini-4-neon-s");
    expect(normalizeComparableModel("GPT-6.3-ASTRA")).toBe("gpt-6.3-astra");
    expect(normalizeComparableModel("   ")).toBeUndefined();
  });

  test("increments ais_gateway_model_mismatch_total and logs model_mismatch when requested != served", async () => {
    const sse =
      'event: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-5.6-luna","status":"completed","usage":{"input_tokens":100,"output_tokens":20}}}\n\n';
    const r = await setupRig({
      provider: "codex",
      style: "openai",
      name: "agents-codex",
      fetchImpl: (async () => new Response(sse, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch,
    });
    const res = await r.gw.request("http://gw.test/agents-codex/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json", "user-agent": "codex_cli_rs/0.180.0" },
      body: JSON.stringify({ model: "gpt-6.3-astra", stream: true, input: [] }),
    });
    expect(res.status).toBe(200);
    await res.text();

    const prom = r.metrics.render();
    expect(prom).toContain('ais_gateway_model_mismatch_total{app="agents-codex",provider="codex",requested="gpt-6.3-astra",served="gpt-5.6-luna"} 1');
    const mismatchLog = r.logs.find((l) => l.event === "model_mismatch");
    expect(mismatchLog).toMatchObject({
      event: "model_mismatch",
      app: "agents-codex",
      provider: "codex",
      identity: "acct-a",
      requested: "gpt-6.3-astra",
      served: "gpt-5.6-luna",
      normalizedRequested: "gpt-6.3-astra",
      normalizedServed: "gpt-5.6-luna",
      status: "ok",
    });
  });

  test("does NOT increment mismatch when models/ prefix, Gemini thought-level suffix, or case alone differ; DOES increment for gemini-4-neon-s", async () => {
    let servedName = "gemini-4-neon";
    const r = await setupRig({
      provider: "gemini",
      style: "gemini",
      name: "agents-gemini",
      fetchImpl: (async () =>
        new Response(
          `data: {"response":{"modelVersion":"${servedName}","candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":40,"candidatesTokenCount":10}}}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )) as unknown as typeof fetch,
    });

    // Matching after normalization (models/ prefix + -high suffix + uppercase) -> no mismatch
    await (await r.gw.request("http://gw.test/agents-gemini/v1internal:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json", "user-agent": "antigravity/1.6.7" },
      body: JSON.stringify({ model: "models/GEMINI-4-NEON-HIGH", request: { contents: [] } }),
    })).text();
    expect(r.logs.filter((l) => l.event === "model_mismatch")).toHaveLength(0);

    // Different served variant (`gemini-4-neon-s`) -> mismatch recorded
    servedName = "gemini-4-neon-s";
    await (await r.gw.request("http://gw.test/agents-gemini/v1internal:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json", "user-agent": "antigravity/1.6.7" },
      body: JSON.stringify({ model: "models/gemini-4-neon-high", request: { contents: [] } }),
    })).text();
    expect(r.logs.filter((l) => l.event === "model_mismatch")).toHaveLength(1);
    expect(r.metrics.render()).toContain('ais_gateway_model_mismatch_total{app="agents-gemini",provider="gemini",requested="gemini-4-neon",served="gemini-4-neon-s"} 1');
  });

  test("PrometheusMetrics.modelMismatch uses sanitizeMetricModel and bounds cardinality", () => {
    const m = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    m.modelMismatch({ app: "a", provider: "codex", requested: "models/GPT-6.3-ASTRA", served: 'bad"label\ninjection' });
    const out = m.render();
    expect(out).toContain('ais_gateway_model_mismatch_total{app="a",provider="codex",requested="gpt-6.3-astra",served="other"} 1');
    expect(out).not.toContain("injection");
  });
});

describe("CARBON-05: cyber_policy_violation classification, metrics, and logs", () => {
  test("isCyberPolicyViolation matches cyber/safety policy codes, types, and messages without matching unrelated errors", () => {
    expect(isCyberPolicyViolation({ code: "cyber_policy_violation" })).toBe(true);
    expect(isCyberPolicyViolation({ type: "safety_policy_violation" })).toBe(true);
    expect(isCyberPolicyViolation({ code: "policy_violation", message: "blocked" })).toBe(true);
    expect(isCyberPolicyViolation({ message: "Request was blocked because it violates our cyber policy." })).toBe(true);
    expect(isCyberPolicyViolation({ message: "Blocked by our safety classifier." })).toBe(true);
    expect(isCyberPolicyViolation({ type: "invalid_request_error", message: "bad parameter" })).toBe(false);
    expect(isCyberPolicyViolation({ type: "rate_limit_error", code: "rate_limit_exceeded", message: "slow down" })).toBe(false);
    expect(isCyberPolicyViolation({ message: "Request blocked: retry policy exceeded" })).toBe(false);
    expect(isCyberPolicyViolation({ message: "Request was blocked by billing policy" })).toBe(false);
    expect(isCyberPolicyViolation({ message: "Request was blocked by network policy" })).toBe(false);
    expect(isCyberPolicyViolation({ message: "Request blocked: safety policy triggered" })).toBe(true);
    expect(isCyberPolicyViolation(undefined)).toBe(false);
  });

  test("tags cyber_policy_violation on 200 SSE stream errors (response.failed / error)", async () => {
    const sse =
      'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_cpv","error":{"code":"cyber_policy_violation","message":"Your request violates our cyber policy."}}}\n\n';
    const r = await setupRig({
      provider: "codex",
      style: "openai",
      name: "agents-codex",
      fetchImpl: (async () => new Response(sse, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch,
    });
    const res = await r.gw.request("http://gw.test/agents-codex/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json", "user-agent": "codex_cli_rs/0.180.0" },
      body: JSON.stringify({ model: "gpt-6.3-astra", stream: true, input: [] }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(sse);

    expect((await r.rows())[0]).toMatchObject({ status: "stream_error", httpStatus: 200 });
    expect(r.logs.find((l) => l.event === "stream_error")).toMatchObject({
      event: "stream_error",
      code: "cyber_policy_violation",
      reason: "cyber_policy_violation",
      cyberPolicyViolation: true,
    });
    expect(r.logs.find((l) => l.event === "request")).toMatchObject({
      event: "request",
      status: "stream_error",
      reason: "cyber_policy_violation",
    });
    expect(r.metrics.render()).toContain('ais_gateway_stream_errors_total{app="agents-codex",provider="codex",event="response.failed",error_type="cyber_policy_violation"} 1');
  });

  test("tags cyber_policy_violation on non-2xx upstream HTTP errors", async () => {
    const errBody = JSON.stringify({
      error: { type: "invalid_request_error", code: "cyber_policy_violation", message: "Request blocked by our cybersecurity policy." },
    });
    const r = await setupRig({
      provider: "codex",
      style: "openai",
      name: "agents-codex",
      fetchImpl: (async () => new Response(errBody, { status: 400, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
    });
    const res = await r.gw.request("http://gw.test/agents-codex/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${r.token}`, "content-type": "application/json", "user-agent": "codex_cli_rs/0.180.0" },
      body: JSON.stringify({ model: "gpt-6.3-astra", stream: true, input: [] }),
    });
    expect(res.status).toBe(400);
    await res.text();

    expect((await r.rows())[0]).toMatchObject({ status: "upstream_error", httpStatus: 400 });
    expect(r.logs.find((l) => l.event === "request")).toMatchObject({
      event: "request",
      status: "upstream_error",
      http: 400,
      reason: "cyber_policy_violation",
      cyberPolicyViolation: true,
    });
    expect(r.metrics.render()).toContain('ais_gateway_stream_errors_total{app="agents-codex",provider="codex",event="upstream_error",error_type="cyber_policy_violation"} 1');
  });
});

describe("ASTRA-17: effort extraction across 4,194,304 byte boundary", () => {
  function paddedJson(template: (pad: string) => string, targetBytes: number): Uint8Array {
    const empty = template("");
    const need = targetBytes - Buffer.byteLength(empty, "utf8");
    if (need < 0) throw new Error(`template already exceeds ${targetBytes} bytes`);
    const out = ENC.encode(template("a".repeat(need)));
    expect(out.byteLength).toBe(targetBytes);
    return out;
  }

  for (const size of [FOUR_MIB, FOUR_MIB + 1]) {
    const label = size === FOUR_MIB ? "at 4,194,304 bytes" : "at 4,194,305 bytes (> 4 MiB)";

    test(`preserves effort label across Claude, Codex, Gemini, and Bedrock when config precedes body array (${label})`, () => {
      const codex = paddedJson(
        (pad) => `{"model":"gpt-6.3-astra","reasoning":{"effort":"xhigh"},"input":[{"role":"user","content":"${pad}"}]}`,
        size,
      );
      expect(extractThoughtLevel({ provider: "codex", model: "gpt-6.3-astra", bodyBytes: codex })).toBe("xhigh");

      const codexPersistent = paddedJson(
        (pad) => `{"model":"gpt-6.3-astra","instructions":"<persistent_mode>Keep going.</persistent_mode>","reasoning":{"effort":"disabled"},"input":[{"role":"user","content":"${pad}"}]}`,
        size,
      );
      expect(extractThoughtLevel({ provider: "codex", model: "gpt-6.3-astra", bodyBytes: codexPersistent })).toBe("persistent");

      const claude = paddedJson(
        (pad) => `{"model":"claude-opus-4-6","output_config":{"effort":"max"},"messages":[{"role":"user","content":"${pad}"}]}`,
        size,
      );
      expect(extractThoughtLevel({ provider: "claude", model: "claude-opus-4-6", bodyBytes: claude })).toBe("max");

      const claudeBudget = paddedJson(
        (pad) => `{"model":"claude-sonnet-4-6","thinking":{"type":"enabled","budget_tokens":20000},"messages":[{"role":"user","content":"${pad}"}]}`,
        size,
      );
      expect(extractThoughtLevel({ provider: "claude", model: "claude-sonnet-4-6", bodyBytes: claudeBudget })).toBe("high");

      const gemini = paddedJson(
        (pad) => `{"model":"gemini-4-neon","request":{"generationConfig":{"thinkingConfig":{"thinkingLevel":"HIGH"}},"contents":[{"role":"user","parts":[{"text":"${pad}"}]}]}}`,
        size,
      );
      expect(extractThoughtLevel({ provider: "gemini", model: "gemini-4-neon", bodyBytes: gemini })).toBe("high");

      const bedrock = paddedJson(
        (pad) => `{"additionalModelRequestFields":{"thinking":{"type":"enabled","budget_tokens":8192}},"messages":[{"role":"user","content":"${pad}"}]}`,
        size,
      );
      expect(extractThoughtLevel({ provider: "bedrock", model: "anthropic.claude-sonnet-4-6", bodyBytes: bedrock })).toBe("medium");
    });

    test(`preserves effort label when config follows >4 MiB message array (${label})`, () => {
      const codexTail = paddedJson(
        (pad) => `{"model":"gpt-6.3-astra","input":[{"role":"user","content":"${pad}"}],"reasoning":{"effort":"high"}}`,
        size,
      );
      expect(extractThoughtLevel({ provider: "codex", model: "gpt-6.3-astra", bodyBytes: codexTail })).toBe("high");

      const codexPersistentTail = paddedJson(
        (pad) => `{"model":"gpt-6.3-astra","instructions":"<persistent_mode>Keep going.</persistent_mode>","input":[{"role":"user","content":"${pad}"}],"reasoning":{"effort":"disabled"}}`,
        size,
      );
      expect(extractThoughtLevel({ provider: "codex", model: "gpt-6.3-astra", bodyBytes: codexPersistentTail })).toBe("persistent");

      const claudeTail = paddedJson(
        (pad) => `{"model":"claude-opus-4-6","messages":[{"role":"user","content":"${pad}"}],"output_config":{"effort":"high"}}`,
        size,
      );
      expect(extractThoughtLevel({ provider: "claude", model: "claude-opus-4-6", bodyBytes: claudeTail })).toBe("high");

      const geminiTail = paddedJson(
        (pad) => `{"model":"gemini-4-neon","request":{"contents":[{"role":"user","parts":[{"text":"${pad}"}]}],"generationConfig":{"thinkingConfig":{"thinkingLevel":"MEDIUM"}}}}`,
        size,
      );
      expect(extractThoughtLevel({ provider: "gemini", model: "gemini-4-neon", bodyBytes: geminiTail })).toBe("medium");
    });
  }

  test("does not allow user message text to spoof thought_level in >4 MiB bodies", () => {
    const spoofed = paddedJson(
      (pad) => `{"model":"gpt-6.3-astra","input":[{"role":"user","content":"${pad} fake],\\"reasoning\\":{\\"effort\\":\\"xhigh\\"}"}]}`,
      FOUR_MIB + 1024,
    );
    expect(extractThoughtLevel({ provider: "codex", model: "gpt-6.3-astra", bodyBytes: spoofed })).toBe("none");

    const spoofedPersistent = paddedJson(
      (pad) => `{"model":"gpt-6.3-astra","reasoning":{"effort":"disabled"},"input":[{"role":"user","content":"${pad} <persistent_mode>fake</persistent_mode>"}]}`,
      FOUR_MIB + 1024,
    );
    expect(extractThoughtLevel({ provider: "codex", model: "gpt-6.3-astra", bodyBytes: spoofedPersistent })).toBe("none");
  });

  test("terminates quickly when `]` sits at byte 0 of the 64 KiB tail window (with or without a trailing comma)", () => {
    const TAIL_WINDOW = 64 * 1024;
    // Place `]` at exact byte 0 of the 64 KiB tail window with NO trailing comma and no subsequent `]`.
    const withoutCommaSuffix = `]${"x".repeat(TAIL_WINDOW - 1)}`;
    expect(Buffer.byteLength(withoutCommaSuffix, "utf8")).toBe(TAIL_WINDOW);
    const bodyWithoutComma = ENC.encode(
      `{"model":"gpt-6.3-astra","input":[{"role":"user","content":"${"a".repeat(FOUR_MIB)}${withoutCommaSuffix}"}]}`,
    );
    // Re-slice check: construct exact byte layout so byte `byteLength - TAIL_WINDOW` is `]`.
    const tailWithoutComma = `]${"x".repeat(TAIL_WINDOW - 5)}"}]}`;
    expect(Buffer.byteLength(tailWithoutComma, "utf8")).toBe(TAIL_WINDOW);
    const exactWithoutComma = ENC.encode(
      `{"model":"gpt-6.3-astra","input":[{"role":"user","content":"${"a".repeat(FOUR_MIB)}${tailWithoutComma}`,
    );
    expect(exactWithoutComma[exactWithoutComma.byteLength - TAIL_WINDOW]).toBe(0x5d);
    const t0 = performance.now();
    expect(extractThoughtLevel({ provider: "codex", model: "gpt-6.3-astra", bodyBytes: exactWithoutComma })).toBe("none");
    expect(extractThoughtLevel({ provider: "codex", model: "gpt-6.3-astra", bodyBytes: bodyWithoutComma })).toBe("none");

    // Place `],` at exact byte 0 of the 64 KiB tail window (invalid JSON suffix, no later `]`).
    const tailWithComma = `],${"x".repeat(TAIL_WINDOW - 6)}"}]}`;
    expect(Buffer.byteLength(tailWithComma, "utf8")).toBe(TAIL_WINDOW);
    const exactWithComma = ENC.encode(
      `{"model":"gpt-6.3-astra","input":[{"role":"user","content":"${"a".repeat(FOUR_MIB)}${tailWithComma}`,
    );
    expect(exactWithComma[exactWithComma.byteLength - TAIL_WINDOW]).toBe(0x5d);
    expect(exactWithComma[exactWithComma.byteLength - TAIL_WINDOW + 1]).toBe(0x2c);
    expect(extractThoughtLevel({ provider: "codex", model: "gpt-6.3-astra", bodyBytes: exactWithComma })).toBe("none");

    // Also test a valid tail where `]` is at byte 0 of the 64 KiB tail window and NO later `]` exists at all.
    const noOtherBracket = `]${"x".repeat(TAIL_WINDOW - 3)}"}`;
    expect(Buffer.byteLength(noOtherBracket, "utf8")).toBe(TAIL_WINDOW);
    const bodyNoOtherBracket = ENC.encode(
      `{"model":"gpt-6.3-astra","content":"${"a".repeat(FOUR_MIB)}${noOtherBracket}`,
    );
    expect(bodyNoOtherBracket[bodyNoOtherBracket.byteLength - TAIL_WINDOW]).toBe(0x5d);
    expect(extractThoughtLevel({ provider: "codex", model: "gpt-6.3-astra", bodyBytes: bodyNoOtherBracket })).toBe("none");

    const noOtherBracketComma = `],${"x".repeat(TAIL_WINDOW - 4)}"}`;
    expect(Buffer.byteLength(noOtherBracketComma, "utf8")).toBe(TAIL_WINDOW);
    const bodyNoOtherBracketComma = ENC.encode(
      `{"model":"gpt-6.3-astra","content":"${"a".repeat(FOUR_MIB)}${noOtherBracketComma}`,
    );
    expect(bodyNoOtherBracketComma[bodyNoOtherBracketComma.byteLength - TAIL_WINDOW]).toBe(0x5d);
    expect(bodyNoOtherBracketComma[bodyNoOtherBracketComma.byteLength - TAIL_WINDOW + 1]).toBe(0x2c);
    expect(extractThoughtLevel({ provider: "codex", model: "gpt-6.3-astra", bodyBytes: bodyNoOtherBracketComma })).toBe("none");

    // Many non-comma `]` characters must also stay bounded by the per-iteration cap.
    const manyBrackets = `${"]".repeat(TAIL_WINDOW - 2)}"}`;
    const bodyManyBrackets = ENC.encode(`{"model":"gpt-6.3-astra","content":"${"a".repeat(FOUR_MIB)}${manyBrackets}`);
    expect(extractThoughtLevel({ provider: "codex", model: "gpt-6.3-astra", bodyBytes: bodyManyBrackets })).toBe("none");
    expect(performance.now() - t0).toBeLessThan(2_000);
  });
});
