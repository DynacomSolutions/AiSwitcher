import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { estimateCost, UsageTap } from "../../src/gateway/usage.ts";
import type { UsageStyle } from "../../src/gateway/providers/index.ts";

const fx = (name: string): Uint8Array => new Uint8Array(readFileSync(new URL(`../fixtures/gateway/usage/${name}`, import.meta.url)));

function tap(style: UsageStyle, ct: string, bytes: Uint8Array, size = bytes.length) {
  const t = new UsageTap(style, ct);
  for (let i = 0; i < bytes.length; i += size) t.write(bytes.subarray(i, i + size));
  return t.result();
}

describe("usage tap", () => {
  test("anthropic json usage", () => {
    expect(tap("anthropic", "application/json", fx("anthropic.json"))).toEqual({
      model: "claude-sonnet-4-5", inputTokens: 12, outputTokens: 34, cacheReadTokens: 78, cacheWriteTokens: 56,
    });
  });

  test("anthropic sse sums message_start and message_delta", () => {
    expect(tap("anthropic", "text/event-stream", fx("anthropic.sse"))).toEqual({
      model: "claude-sonnet-4-5", inputTokens: 10, outputTokens: 42, cacheReadTokens: 7, cacheWriteTokens: 5,
    });
  });

  test("openai responses sse reads response.completed usage", () => {
    // input excludes cached tokens: 100 prompt - 40 cached
    expect(tap("openai-responses", "text/event-stream", fx("openai-responses.sse"))).toEqual({
      model: "gpt-5", inputTokens: 60, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0,
    });
  });

  test("openai chat sse reads final usage chunk", () => {
    expect(tap("openai-chat", "text/event-stream", fx("openai-chat.sse"))).toEqual({
      model: "gpt-5", inputTokens: 20, outputTokens: 9, cacheReadTokens: 30, cacheWriteTokens: 0,
    });
  });

  test("event split across chunks parses", () => {
    const want = tap("anthropic", "text/event-stream", fx("anthropic.sse"));
    for (const size of [1, 2, 3, 7, 13]) {
      expect(tap("anthropic", "text/event-stream", fx("anthropic.sse"), size)).toEqual(want);
    }
    const j = tap("anthropic", "application/json", fx("anthropic.json"), 5);
    expect(j.cacheReadTokens).toBe(78);
  });

  test("unknown shape returns zero counts without throwing", () => {
    const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const enc = new TextEncoder();
    expect(tap("anthropic", "application/json", enc.encode("not json {"))).toEqual(zero);
    expect(tap("openai-chat", "application/json", enc.encode('{"usage":"x"}'))).toEqual(zero);
    expect(tap("openai-responses", "text/event-stream", enc.encode("data: {oops\n\ndata: [1]\n\ndata: null\n\n"))).toEqual(zero);
    expect(new UsageTap("anthropic", "").result()).toEqual(zero);
  });

  test("oversized json body (>4 MiB) preserves final usage via streaming scanner", () => {
    const enc = new TextEncoder();
    const bigText = "a".repeat(5 * 1024 * 1024);
    const body = enc.encode(
      `{"id":"msg_big","type":"message","model":"claude-sonnet-4-5","content":[{"type":"text","text":"${bigText}"}],"stop_reason":"end_turn","usage":{"input_tokens":123,"output_tokens":45,"cache_read_input_tokens":67,"cache_creation_input_tokens":89}}`,
    );
    const t = new UsageTap("anthropic", "application/json");
    for (let i = 0; i < body.length; i += 256 * 1024) t.write(body.subarray(i, i + 256 * 1024));
    expect(t.result()).toEqual({
      model: "claude-sonnet-4-5",
      inputTokens: 123,
      outputTokens: 45,
      cacheReadTokens: 67,
      cacheWriteTokens: 89,
    });
    expect(t.meta().stopReason).toBe("end_turn");
  });

  test("oversized openai-chat and gemini json bodies (>4 MiB) preserve final usage", () => {
    const enc = new TextEncoder();
    const bigText = "b".repeat(5 * 1024 * 1024);
    const chat = new UsageTap("openai-chat", "application/json");
    chat.write(enc.encode(`{"model":"gpt-5","choices":[{"message":{"content":"${bigText}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":50,"prompt_tokens_details":{"cached_tokens":40}}}`));
    expect(chat.result()).toEqual({ model: "gpt-5", inputTokens: 160, outputTokens: 50, cacheReadTokens: 40, cacheWriteTokens: 0 });
    expect(chat.meta().stopReason).toBe("stop");

    const gem = new UsageTap("gemini", "application/json");
    gem.write(enc.encode(`{"response":{"modelVersion":"gemini-2.5-pro","candidates":[{"content":{"parts":[{"text":"${bigText}"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":300,"candidatesTokenCount":75,"thoughtsTokenCount":25,"cachedContentTokenCount":100}}}`));
    expect(gem.result()).toEqual({ model: "gemini-2.5-pro", inputTokens: 200, outputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 0 });
    expect(gem.meta().stopReason).toBe("STOP");
  });

  test("oversized sse event (>1 MiB) preserves embedded usage and later events still parse", () => {
    const enc = new TextEncoder();
    const bigText = "x".repeat(2 * 1024 * 1024);
    // Single-line oversized OpenAI Responses completed event carrying final usage at the end.
    const responses = new UsageTap("openai-responses", "text/event-stream");
    const ev = enc.encode(
      `event: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-5","status":"completed","output":[{"type":"message","text":"${bigText}"}],"usage":{"input_tokens":500,"output_tokens":120,"input_tokens_details":{"cached_tokens":100}}}}\n\n`,
    );
    for (let i = 0; i < ev.length; i += 128 * 1024) responses.write(ev.subarray(i, i + 128 * 1024));
    expect(responses.result()).toEqual({ model: "gpt-5", inputTokens: 400, outputTokens: 120, cacheReadTokens: 100, cacheWriteTokens: 0 });
    expect(responses.isComplete()).toBe(true);

    // Oversized OpenAI Responses completed event without an explicit `event:` line still marks terminal via `"type":"response.completed"`.
    const responsesNoEventLine = new UsageTap("openai-responses", "text/event-stream");
    const evNoEventLine = enc.encode(
      `data: {"type":"response.completed","response":{"model":"gpt-5","status":"completed","output":[{"type":"message","text":"${"y".repeat(1536 * 1024)}"}],"usage":{"input_tokens":500,"output_tokens":120,"input_tokens_details":{"cached_tokens":100}}}}\n\n`,
    );
    for (let i = 0; i < evNoEventLine.length; i += 128 * 1024) responsesNoEventLine.write(evNoEventLine.subarray(i, i + 128 * 1024));
    expect(responsesNoEventLine.result()).toEqual({ model: "gpt-5", inputTokens: 400, outputTokens: 120, cacheReadTokens: 100, cacheWriteTokens: 0 });
    expect(responsesNoEventLine.isComplete()).toBe(true);

    // Oversized non-JSON event followed by a later valid event still parses the later event.
    const later = new UsageTap("anthropic", "text/event-stream");
    later.write(enc.encode("data: " + "x".repeat(3 * 1024 * 1024)));
    later.write(enc.encode("\n\ndata: " + '{"type":"message_delta","usage":{"output_tokens":3}}' + "\n\n"));
    expect(later.result().outputTokens).toBe(3);
  });
});

describe("content-type sniffing", () => {
  const codex = { model: "gpt-5", inputTokens: 20, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 0 };
  test("sse with no content-type is read as sse, whole or in small chunks", () => {
    expect(tap("openai-responses", "", fx("codex-responses.sse"))).toEqual(codex);
    expect(tap("openai-responses", "", fx("codex-responses.sse"), 7)).toEqual(codex);
  });
  test("a content-type that is neither json nor event-stream is sniffed too", () => {
    expect(tap("openai-responses", "application/octet-stream", fx("codex-responses.sse"))).toEqual(codex);
  });
  test("leading whitespace and a comment line still mean sse", () => {
    const body = new TextEncoder().encode("\n  : keep-alive\n\n" + new TextDecoder().decode(fx("codex-responses.sse")));
    expect(tap("openai-responses", "", body)).toEqual(codex);
  });
  test("json with no content-type is still json", () => {
    expect(tap("anthropic", "", fx("anthropic.json"))).toEqual({ model: "claude-sonnet-4-5", inputTokens: 12, outputTokens: 34, cacheReadTokens: 78, cacheWriteTokens: 56 });
  });
  test("id: and retry: first lines mean sse", () => {
    const body = new TextDecoder().decode(fx("codex-responses.sse"));
    expect(tap("openai-responses", "", new TextEncoder().encode("id: 1\n" + body))).toEqual(codex);
    expect(tap("openai-responses", "", new TextEncoder().encode("retry: 3000\n\n" + body), 3)).toEqual(codex);
  });
  test("a plain-text body that starts like a field name is not sse", () => {
    for (const text of ["error: something broke", "error 500 internal", "data stream unavailable", "idle"]) {
      const t = new UsageTap("openai-responses", "");
      t.write(new TextEncoder().encode(text));
      expect(t.status()).toBe("unparseable");
      expect(t.isSse()).toBe(false);
    }
  });
  test("isSse reports the resolved mode", () => {
    const a = new UsageTap("openai-responses", "");
    a.write(fx("codex-responses.sse"));
    expect(a.isSse()).toBe(true);
    expect(new UsageTap("anthropic", "text/event-stream").isSse()).toBe(true);
    expect(new UsageTap("anthropic", "application/json").isSse()).toBe(false);
  });
  test("status is ok for a sniffed sse body", () => {
    const t = new UsageTap("openai-responses", "");
    t.write(fx("codex-responses.sse"));
    expect(t.status()).toBe("ok");
  });
});

describe("usage tap edge cases", () => {
  const enc = new TextEncoder();
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const sse = (style: UsageStyle, text: string) => {
    const t = new UsageTap(style, "text/event-stream");
    t.write(enc.encode(text));
    return t;
  };

  test("anthropic max rule keeps input when message_delta sends zero", () => {
    const t = sse("anthropic", 'data: {"type":"message_start","message":{"usage":{"input_tokens":9,"output_tokens":1}}}\n\ndata: {"type":"message_delta","usage":{"input_tokens":0,"output_tokens":5}}\n\n');
    expect(t.result()).toEqual({ ...zero, inputTokens: 9, outputTokens: 5 });
  });

  test("lone CR terminators parse", () => {
    const t = sse("anthropic", 'data: {"type":"message_delta","usage":{"output_tokens":4}}\r\r');
    expect(t.result().outputTokens).toBe(4);
  });

  test("multi-line data event joins lines", () => {
    const t = sse("anthropic", 'data: {"type":"message_delta",\ndata: "usage":{"output_tokens":6}}\n\n');
    expect(t.result().outputTokens).toBe(6);
  });

  test("many empty data lines stay bounded and later events parse", () => {
    const t = new UsageTap("anthropic", "text/event-stream");
    const burst = enc.encode("data:\n".repeat(100_000));
    for (let i = 0; i < 20; i++) t.write(burst);
    t.write(enc.encode('\n' + 'data: {"type":"message_delta","usage":{"output_tokens":2}}\n\n'));
    expect(t.result().outputTokens).toBe(2);
    expect(t.status()).toBe("overflow");
  });

  test("status ok, none, unparseable, overflow", () => {
    expect(new UsageTap("anthropic", "application/json").status()).toBe("none");
    expect(sse("anthropic", 'data: {"type":"ping"}\n\n').status()).toBe("none");
    expect(sse("anthropic", 'data: {"type":"message_delta","usage":{"output_tokens":1}}\n\n').status()).toBe("ok");
    const bad = new UsageTap("anthropic", "application/json");
    bad.write(enc.encode("nope {"));
    expect(bad.status()).toBe("unparseable");
    expect(sse("openai-chat", "data: {oops\n\n").status()).toBe("unparseable");
    const big = new UsageTap("anthropic", "application/json");
    big.write(new Uint8Array(5 * 1024 * 1024));
    expect(big.status()).toBe("overflow");
  });
});

describe("errors inside a 200 body", () => {
  const enc = new TextEncoder();
  const feed = (style: UsageStyle, text: string, ct = "text/event-stream", size = 7) => {
    const t = new UsageTap(style, ct);
    const b = enc.encode(text);
    for (let i = 0; i < b.length; i += size) t.write(b.subarray(i, i + size));
    return t;
  };

  test("responses `error` event keeps type, code and message", () => {
    const t = feed("openai-responses", 'event: error\ndata: {"type":"error","code":"server_error","message":"The model failed SYNTHETIC_FIXTURE","param":null}\n\n');
    expect(t.streamError()).toEqual({ event: "error", code: "server_error", message: "The model failed SYNTHETIC_FIXTURE" });
  });

  test("responses `response.failed` reads the nested error and the response id", () => {
    const t = feed("openai-responses", 'data: {"type":"response.failed","response":{"id":"resp_abc","status":"failed","error":{"code":"rate_limit_exceeded","message":"Slow down"}}}\n\n');
    expect(t.streamError()).toEqual({ event: "response.failed", code: "rate_limit_exceeded", message: "Slow down", requestId: "resp_abc" });
  });

  test("responses `response.failed` without an error object is still an error", () => {
    expect(feed("openai-responses", 'data: {"type":"response.failed","response":{"status":"failed"}}\n\n').streamError()).toEqual({ event: "response.failed" });
  });

  test("an error event with no message is still found", () => {
    expect(feed("openai-responses", 'data: {"type":"error"}\n\n').streamError()).toEqual({ event: "error" });
    expect(feed("anthropic", 'event: error\ndata: {"type":"error"}\n\n').streamError()).toEqual({ event: "error" });
    expect(feed("openai-chat", 'data: {"error":{"code":"x"}}\n\n').streamError()).toEqual({ event: "error", code: "x" });
  });

  test("anthropic `event: error` keeps error type, message and request id", () => {
    const t = feed("anthropic", 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_123"}\n\n');
    expect(t.streamError()).toEqual({ event: "error", type: "overloaded_error", message: "Overloaded", requestId: "req_123" });
  });

  test("anthropic error event named only by its SSE event line", () => {
    expect(feed("anthropic", 'event: error\ndata: {"error":{"type":"api_error","message":"boom"}}\n\n').streamError()).toMatchObject({ event: "error", type: "api_error", message: "boom" });
  });

  test("chat completions error chunk", () => {
    const t = feed("openai-chat", 'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"error":{"message":"upstream timeout","type":"server_error","code":"timeout"}}\n\n');
    expect(t.streamError()).toEqual({ event: "error", type: "server_error", code: "timeout", message: "upstream timeout" });
  });

  test("chat completions error as a plain string, and a failed non-streamed responses body", () => {
    expect(feed("openai-chat", 'data: {"error":"bad gateway"}\n\n').streamError()).toEqual({ event: "error", message: "bad gateway" });
    const body = '{"object":"response","status":"failed","error":{"code":"server_error","message":"x"}}';
    expect(feed("openai-responses", body, "application/json", 11).streamError()).toEqual({ event: "response.failed", code: "server_error", message: "x" });
  });

  test("healthy streams and null errors are not errors", () => {
    expect(feed("openai-responses", 'data: {"type":"response.completed","response":{"model":"gpt-5","error":null,"usage":{"input_tokens":1,"output_tokens":1}}}\n\n').streamError()).toBeUndefined();
    expect(feed("openai-chat", 'data: {"error":null,"choices":[]}\n\ndata: [DONE]\n\n').streamError()).toBeUndefined();
    expect(feed("openai-chat", 'data: {"error":{}}\n\n').streamError()).toBeUndefined();
    expect(feed("anthropic", 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n').streamError()).toBeUndefined();
  });

  test("the first error wins, the message is redacted and cut, and counts stay readable", () => {
    const long = `${"word ".repeat(200)}Bearer SYNTHETIC_FIXTURE_abcdefgh`;
    const t = feed("openai-responses", `data: {"type":"error","message":${JSON.stringify(long)}}\n\ndata: {"type":"error","message":"second"}\n\n`);
    const e = t.streamError()!;
    expect(e.message!.length).toBeLessThanOrEqual(300);
    expect(e.message).not.toContain("second");
    expect(feed("openai-responses", 'data: {"type":"error","message":"auth Bearer SYNTHETIC_FIXTURE_abcdefgh"}\n\n').streamError()!.message).toBe("auth Bearer [redacted]");
  });

  test("an event name does not leak into the next event", () => {
    expect(feed("anthropic", 'event: error\ndata: {"type":"error"}\n\nevent: ping\ndata: {"type":"ping"}\n\n').streamError()).toEqual({ event: "error" });
    expect(feed("anthropic", 'event: ping\ndata: {"type":"ping"}\n\n').streamError()).toBeUndefined();
  });

  test("gemini array-wrapped SSE error frame after valid usage chunks is captured", () => {
    const wire =
      'data: {"response":{"modelVersion":"gemini-synthetic-1","candidates":[{"content":{"parts":[{"text":"hello"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":1534}}}\n\n' +
      'data: [{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}]\n\n';
    const t = feed("gemini", wire);
    expect(t.result()).toEqual({ model: "gemini-synthetic-1", inputTokens: 100, outputTokens: 1534, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(t.status()).toBe("ok");
    expect(t.streamError()).toEqual({ event: "error", code: "400", message: "Request contains an invalid argument." });
  });

  test("bare JSON error line appended to an SSE stream (object or array) is captured", () => {
    const usageFrame =
      'data: {"response":{"modelVersion":"gemini-synthetic-1","usageMetadata":{"promptTokenCount":50,"candidatesTokenCount":200}}}\n\n';
    const objTap = feed("gemini", `${usageFrame}{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}\n`);
    expect(objTap.result()).toEqual({ model: "gemini-synthetic-1", inputTokens: 50, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(objTap.status()).toBe("ok");
    expect(objTap.streamError()).toEqual({ event: "error", code: "400", message: "Request contains an invalid argument." });

    const arrTap = feed("gemini", `${usageFrame}[{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}]`);
    expect(arrTap.result()).toEqual({ model: "gemini-synthetic-1", inputTokens: 50, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(arrTap.status()).toBe("ok");
    expect(arrTap.streamError()).toEqual({ event: "error", code: "400", message: "Request contains an invalid argument." });
  });
});

describe("estimateCost", () => {
  const c = { model: "glm-4.6", inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 };
  test("unknown model or missing model is undefined", () => {
    expect(estimateCost("zai", { ...c, model: "nope-9" })).toBeUndefined();
    expect(estimateCost("claude", { ...c, model: undefined })).toBeUndefined();
    expect(estimateCost("claude", { ...c, model: "nope-9" })).toBeUndefined();
  });
  test("known zai model prices", () => {
    expect(estimateCost("zai", c)).toBeGreaterThan(0);
  });
  test("zai cache reads use the cached rate", () => {
    const cost = estimateCost("zai", { ...c, inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 });
    expect(cost).toBeCloseTo(0.11, 6);
  });
});

describe("usage tap, Moonshot (Kimi) chat shape", () => {
  const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
  const chunk = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`;

  test("reads the usage that sits in the last choice of a stream", () => {
    const sse =
      chunk({ model: "kimi-for-coding", choices: [{ index: 0, delta: { content: "x" }, finish_reason: null }] }) +
      chunk({ model: "kimi-for-coding", choices: [{ index: 0, delta: {}, finish_reason: "stop", usage: { prompt_tokens: 120, completion_tokens: 7, total_tokens: 127, cached_tokens: 100 } }] }) +
      "data: [DONE]\n\n";
    const t = new UsageTap("openai-chat", "text/event-stream");
    t.write(enc(sse));
    expect(t.status()).toBe("ok");
    expect(t.result()).toEqual({ model: "kimi-for-coding", inputTokens: 20, outputTokens: 7, cacheReadTokens: 100, cacheWriteTokens: 0 });
  });

  test("reads the usage that sits in the choice of a plain JSON answer", () => {
    const body = JSON.stringify({ model: "kimi-for-coding", choices: [{ index: 0, message: { role: "assistant", content: "x" }, finish_reason: "stop", usage: { prompt_tokens: 5, completion_tokens: 2 } }] });
    const t = new UsageTap("openai-chat", "application/json");
    t.write(enc(body));
    expect(t.status()).toBe("ok");
    expect(t.result()).toMatchObject({ inputTokens: 5, outputTokens: 2 });
  });

  test("the top-level usage wins over a choice usage", () => {
    const sse = chunk({ model: "m", choices: [{ index: 0, usage: { prompt_tokens: 1, completion_tokens: 1 } }], usage: { prompt_tokens: 9, completion_tokens: 4 } });
    const t = new UsageTap("openai-chat", "text/event-stream");
    t.write(enc(sse));
    expect(t.result()).toMatchObject({ inputTokens: 9, outputTokens: 4 });
  });
});

describe("anthropic 1-hour ephemeral cache write parsing and pricing", () => {
  const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

  test("parses ephemeral_1h_input_tokens from Anthropic JSON response and prices 1h vs 5m split", () => {
    const body = JSON.stringify({
      id: "msg_1h_json",
      type: "message",
      model: "claude-opus-4-6",
      usage: {
        input_tokens: 100_000,
        output_tokens: 10_000,
        cache_read_input_tokens: 200_000,
        cache_creation_input_tokens: 500_000,
        cache_creation: {
          ephemeral_5m_input_tokens: 200_000,
          ephemeral_1h_input_tokens: 300_000,
        },
      },
    });
    const counts = tap("anthropic", "application/json", enc(body));
    expect(counts).toEqual({
      model: "claude-opus-4-6",
      inputTokens: 100_000,
      outputTokens: 10_000,
      cacheReadTokens: 200_000,
      cacheWriteTokens: 500_000,
      cacheWrite1hTokens: 300_000,
    });
    // claude-opus-4-6: in 5, out 25, cr 0.5, cw5m 6.25, cw1h 10 (2 * 5).
    const expected = (100_000 * 5 + 10_000 * 25 + 200_000 * 0.5 + 200_000 * 6.25 + 300_000 * 10) / 1_000_000;
    expect(estimateCost("claude", counts)).toBeCloseTo(expected, 10);
  });

  test("preserves ephemeral_1h_input_tokens across Anthropic SSE message_start and message_delta", () => {
    const sse =
      "event: message_start\n" +
      'data: {"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":50,"output_tokens":1,"cache_read_input_tokens":20,"cache_creation_input_tokens":1000,"cache_creation":{"ephemeral_1h_input_tokens":1000,"ephemeral_5m_input_tokens":0}}}}\n\n' +
      "event: message_delta\n" +
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":40,"cache_creation_input_tokens":1000,"cache_creation":{"ephemeral_1h_input_tokens":0}}}\n\n';
    const counts = tap("anthropic", "text/event-stream", enc(sse), 17);
    expect(counts).toEqual({
      model: "claude-sonnet-4-6",
      inputTokens: 50,
      outputTokens: 40,
      cacheReadTokens: 20,
      cacheWriteTokens: 1000,
      cacheWrite1hTokens: 1000,
    });
    // claude-sonnet-4-6: in 3, out 15, cr 0.3, cw1h 6 (2 * 3).
    const expected = (50 * 3 + 40 * 15 + 20 * 0.3 + 1000 * 6) / 1_000_000;
    expect(estimateCost("claude", counts)).toBeCloseTo(expected, 10);
  });

  test("omits cacheWrite1hTokens when ephemeral_1h_input_tokens is 0 or absent", () => {
    const body = JSON.stringify({
      type: "message",
      model: "claude-sonnet-4-6",
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 100,
        cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 0 },
      },
    });
    const counts = tap("anthropic", "application/json", enc(body));
    expect(counts).toEqual({
      model: "claude-sonnet-4-6",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 100,
    });
    expect("cacheWrite1hTokens" in counts).toBe(false);
  });
});

describe("UsageTap.isComplete() across all usage styles", () => {
  const encoder = new TextEncoder();
  const enc = (s: string): Uint8Array => encoder.encode(s);
  const connectFrame = (flags: number, payload: string): Uint8Array => {
    const body = Buffer.from(payload, "utf8");
    const out = new Uint8Array(5 + body.length);
    out[0] = flags;
    new DataView(out.buffer).setUint32(1, body.length, false);
    out.set(body, 5);
    return out;
  };

  const bedrockFrame = (payload: string): Uint8Array => {
    const body = Buffer.from(payload, "utf8");
    const total = 16 + body.length;
    const out = Buffer.alloc(total);
    out.writeUInt32BE(total, 0);
    out.writeUInt32BE(0, 4);
    body.copy(out, 12);
    return out;
  };

  test("anthropic: message_start sets status ok but not complete; message_stop completes", () => {
    const t = new UsageTap("anthropic", "text/event-stream");
    t.write(enc('event: message_start\ndata: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":9,"output_tokens":1}}}\n\n'));
    expect(t.status()).toBe("ok");
    expect(t.isComplete()).toBe(false);
    t.write(enc('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n'));
    expect(t.status()).toBe("ok");
    expect(t.isComplete()).toBe(false);
    t.write(enc('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
    expect(t.status()).toBe("ok");
    expect(t.isComplete()).toBe(true);
  });

  test("openai-responses: incomplete mid-stream is false; response.completed and response.incomplete complete", () => {
    const t1 = new UsageTap("openai-responses", "text/event-stream");
    t1.write(enc('event: response.in_progress\ndata: {"type":"response.in_progress","response":{"status":"in_progress"}}\n\n'));
    expect(t1.status()).toBe("none");
    expect(t1.isComplete()).toBe(false);
    t1.write(enc('event: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-5","status":"completed","usage":{"input_tokens":10,"output_tokens":4}}}\n\n'));
    expect(t1.status()).toBe("ok");
    expect(t1.isComplete()).toBe(true);

    const t2 = new UsageTap("openai-responses", "text/event-stream");
    t2.write(enc('event: response.incomplete\ndata: {"type":"response.incomplete","response":{"model":"gpt-5","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":10,"output_tokens":4}}}\n\n'));
    expect(t2.status()).toBe("ok");
    expect(t2.isComplete()).toBe(true);
  });

  test("openai-chat: mid-stream usage without finish_reason or [DONE] is not complete", () => {
    const t = new UsageTap("openai-chat", "text/event-stream");
    t.write(enc('data: {"model":"m","choices":[{"index":0,"delta":{"content":"hi"}}],"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\n'));
    expect(t.status()).toBe("ok");
    expect(t.isComplete()).toBe(false);
    t.write(enc('data: {"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'));
    expect(t.status()).toBe("ok");
    expect(t.isComplete()).toBe(true);

    const tDone = new UsageTap("openai-chat", "text/event-stream");
    tDone.write(enc('data: {"model":"m","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n'));
    expect(tDone.isComplete()).toBe(false);
    tDone.write(enc("data: [DONE]\n\n"));
    expect(tDone.status()).toBe("ok");
    expect(tDone.isComplete()).toBe(true);
  });

  test("gemini: intermediate usageMetadata chunk is not complete; finishReason or promptFeedback.blockReason completes", () => {
    const t = new UsageTap("gemini", "text/event-stream");
    t.write(enc('data: {"response":{"modelVersion":"gemini-2.5","candidates":[{"content":{"parts":[{"text":"hi"}]}}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":1}}}\n\n'));
    expect(t.status()).toBe("ok");
    expect(t.isComplete()).toBe(false);
    t.write(enc('data: {"response":{"modelVersion":"gemini-2.5","candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":4}}}\n\n'));
    expect(t.status()).toBe("ok");
    expect(t.isComplete()).toBe(true);

    const tBlocked = new UsageTap("gemini", "text/event-stream");
    tBlocked.write(enc('data: {"response":{"modelVersion":"gemini-2.5","promptFeedback":{"blockReason":"SAFETY"},"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":0}}}\n\n'));
    expect(tBlocked.status()).toBe("ok");
    expect(tBlocked.isComplete()).toBe(true);
    expect(tBlocked.meta().stopReason).toBe("SAFETY");
  });

  test("bedrock: InvokeModel message_start is not complete until message_stop; Converse completes on stopReason + usage", () => {
    const tInvoke = new UsageTap("bedrock", "application/vnd.amazon.eventstream");
    const startB64 = Buffer.from('{"type":"message_start","message":{"model":"claude","usage":{"input_tokens":7,"output_tokens":1}}}', "utf8").toString("base64");
    const stopB64 = Buffer.from('{"type":"message_stop"}', "utf8").toString("base64");
    tInvoke.write(bedrockFrame(JSON.stringify({ bytes: startB64 })));
    expect(tInvoke.status()).toBe("ok");
    expect(tInvoke.isComplete()).toBe(false);
    tInvoke.write(bedrockFrame(JSON.stringify({ bytes: stopB64 })));
    expect(tInvoke.status()).toBe("ok");
    expect(tInvoke.isComplete()).toBe(true);

    const tConverse = new UsageTap("bedrock", "application/vnd.amazon.eventstream");
    tConverse.write(bedrockFrame(JSON.stringify({ stopReason: "end_turn" })));
    expect(tConverse.isComplete()).toBe(true);
    expect(tConverse.status()).toBe("none");
    tConverse.write(bedrockFrame(JSON.stringify({ usage: { inputTokens: 10, outputTokens: 3, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 } })));
    expect(tConverse.status()).toBe("ok");
    expect(tConverse.isComplete()).toBe(true);
  });

  test("cursor: mid-stream tokenDelta is not complete; END_STREAM frame completes", () => {
    const t = new UsageTap("cursor", "application/connect+json");
    t.write(connectFrame(0x00, JSON.stringify({ model: "cursor-model", usage: { inputTokens: 6, outputTokens: 2 } })));
    expect(t.status()).toBe("ok");
    expect(t.isComplete()).toBe(false);
    t.write(connectFrame(0x02, JSON.stringify({})));
    expect(t.status()).toBe("ok");
    expect(t.isComplete()).toBe(true);
  });
});
