import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { BodyBudget, type ResponseBodyBudget } from "../../src/gateway/body-budget.ts";
import { GATEWAY_ERROR_HEADER } from "../../src/gateway/errors.ts";
import { passInteractionsResponse, translateInteractionsResponse } from "../../src/gateway/gemini-interactions.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { geminiAdapter } from "../../src/gateway/providers/gemini.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";

const enc = new TextEncoder();

/** Wraps a `BodyBudget` and records every `tryReserve` call and `inUse` trace for incremental-accounting assertions. */
function spyBudget(limit: number): {
  budget: BodyBudget;
  spy: ResponseBodyBudget;
  reservations: number[];
  inUseAfterReserve: number[];
  peakInUse: () => number;
} {
  const budget = new BodyBudget(limit);
  const reservations: number[] = [];
  const inUseAfterReserve: number[] = [];
  let peak = 0;
  const spy: ResponseBodyBudget = {
    get limit() {
      return budget.limit;
    },
    get inUse() {
      return budget.inUse;
    },
    tryReserve(bytes: number) {
      reservations.push(bytes);
      const rel = budget.tryReserve(bytes);
      inUseAfterReserve.push(budget.inUse);
      if (budget.inUse > peak) peak = budget.inUse;
      return rel;
    },
  };
  return { budget, spy, reservations, inUseAfterReserve, peakInUse: () => peak };
}

function chunkedStream(
  chunks: Uint8Array[],
  opts: { onCancel?: () => void; failAfterIndex?: number } = {},
): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (opts.failAfterIndex !== undefined && i === opts.failAfterIndex) {
        controller.error(new Error("upstream read boom"));
        return;
      }
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[i++]!);
    },
    cancel() {
      opts.onCancel?.();
    },
  });
}

describe("BodyBudget.tryReserve", () => {
  test("reserves incrementally without queuing and rejects cleanly when exhausted", () => {
    const budget = new BodyBudget(10);
    const r1 = budget.tryReserve(4);
    expect(r1).toBeDefined();
    expect(budget.inUse).toBe(4);
    const r2 = budget.tryReserve(6);
    expect(r2).toBeDefined();
    expect(budget.inUse).toBe(10);
    expect(budget.tryReserve(1)).toBeUndefined();
    expect(budget.inUse).toBe(10);
    expect(budget.waiting).toBe(0);
    r1!();
    r1!(); // idempotent
    expect(budget.inUse).toBe(6);
    r2!();
    expect(budget.inUse).toBe(0);
  });

  test("rejects negative, fractional, or non-finite byte requests without mutating state", () => {
    const budget = new BodyBudget(10);
    expect(budget.tryReserve(-1)).toBeUndefined();
    expect(budget.tryReserve(1.5)).toBeUndefined();
    expect(budget.tryReserve(0.1)).toBeUndefined();
    expect(budget.tryReserve(Number.NaN)).toBeUndefined();
    expect(budget.tryReserve(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(budget.inUse).toBe(0);
  });

  test("intentionally skips queued reserve() waiters so response drains cannot deadlock", async () => {
    const budget = new BodyBudget(10);
    const hold = await budget.reserve(6);
    // Queue a large waiter (needs 8 bytes; only 4 free).
    let waiterGranted = false;
    const waiterPromise = budget.reserve(8).then((rel) => {
      waiterGranted = true;
      return rel;
    });
    expect(budget.waiting).toBe(1);
    expect(budget.inUse).toBe(6);

    // Response drain can still take the remaining 4 bytes without queuing behind the waiter.
    const drain = budget.tryReserve(4);
    expect(drain).toBeDefined();
    expect(budget.inUse).toBe(10);
    expect(waiterGranted).toBe(false);

    // Releasing both lets the queued waiter run.
    drain!();
    expect(budget.inUse).toBe(6);
    expect(waiterGranted).toBe(false);
    hold();
    const waiterRel = await waiterPromise;
    expect(waiterGranted).toBe(true);
    expect(budget.inUse).toBe(8);
    expect(budget.waiting).toBe(0);
    waiterRel();
    expect(budget.inUse).toBe(0);
  });
});

describe("Gemini non-streamed public response BodyBudget accounting (providers/gemini.ts)", () => {
  test("reserves bytes incrementally as chunks arrive and releases back to 0 on completion", async () => {
    const payload = JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "hello world from gemini" }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4 } } });
    const raw = enc.encode(payload);
    const c1 = raw.subarray(0, 40);
    const c2 = raw.subarray(40, 90);
    const c3 = raw.subarray(90);
    const { budget, spy, reservations, inUseAfterReserve, peakInUse } = spyBudget(1024);

    const res = await geminiAdapter.transformResponse!(
      new Response(chunkedStream([c1, c2, c3]), { status: 200, headers: { "content-type": "application/json" } }),
      { log: () => undefined, frame: "json", bodyBudget: spy },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { candidates: Array<{ content: { parts: Array<{ text: string }> } }> };
    expect(body.candidates[0]!.content.parts[0]!.text).toBe("hello world from gemini");

    // First 3 reservations are the incoming chunks in order, growing `inUse` monotonically before completion.
    expect(reservations.slice(0, 3)).toEqual([c1.length, c2.length, c3.length]);
    expect(inUseAfterReserve[0]).toBe(c1.length);
    expect(inUseAfterReserve[1]).toBe(c1.length + c2.length);
    expect(inUseAfterReserve[2]).toBe(raw.length);
    // Peak also accounts for assembled/unwrapped copy held alongside the raw bytes.
    expect(peakInUse()).toBeGreaterThan(raw.length);
    // All reserved bytes are deterministically released on completion.
    expect(budget.inUse).toBe(0);
    expect(budget.waiting).toBe(0);
  });

  test("rejects with 503 body_budget_exhausted, cancels upstream stream, and releases partial reservations to 0", async () => {
    const chunkA = enc.encode('{"response":{"candidates":[{"content":{"parts":[{"text":"' + "a".repeat(60));
    const chunkB = enc.encode("b".repeat(80));
    const chunkC = enc.encode("c".repeat(80) + '"}]}}]}}');
    let cancelled = false;
    // Budget fits chunkA (117 bytes) but not chunkA + chunkB.
    const { budget, spy, reservations } = spyBudget(chunkA.length + 10);

    const res = await geminiAdapter.transformResponse!(
      new Response(chunkedStream([chunkA, chunkB, chunkC], { onCancel: () => { cancelled = true; } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      { log: () => undefined, frame: "json", bodyBudget: spy },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("body_budget_exhausted");
    expect(cancelled).toBe(true);
    expect(reservations).toEqual([chunkA.length, chunkB.length]);
    expect(budget.inUse).toBe(0);
    expect(budget.waiting).toBe(0);
  });

  test("releases all reserved bytes when the unwrapped output copy exceeds remaining budget", async () => {
    const payload = JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "x".repeat(120) }] } }] } });
    const raw = enc.encode(payload);
    // Fits a single chunk (raw.length) with no copy step in readFull, but fails when reserving the unwrapped text copy.
    const { budget, spy } = spyBudget(raw.length + 10);

    const res = await geminiAdapter.transformResponse!(
      new Response(chunkedStream([raw]), { status: 200, headers: { "content-type": "application/json" } }),
      { log: () => undefined, frame: "json", bodyBudget: spy },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("body_budget_exhausted");
    expect(budget.inUse).toBe(0);
  });

  test("releases all reserved bytes back to 0 when upstream read throws mid-stream", async () => {
    const chunkA = enc.encode('{"response":{"candidates":[');
    const chunkB = enc.encode('{"content":{"parts":[{"text":"partial"}]}}');
    const { budget, spy, reservations } = spyBudget(1024);

    const res = await geminiAdapter.transformResponse!(
      new Response(chunkedStream([chunkA, chunkB], { failAfterIndex: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      { log: () => undefined, frame: "json", bodyBudget: spy },
    );

    expect(res.status).toBe(502);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_failure");
    expect(reservations).toEqual([chunkA.length]);
    expect(budget.inUse).toBe(0);
  });
});

describe("Gemini Interactions non-streamed response BodyBudget accounting (gemini-interactions.ts)", () => {
  test("passInteractionsResponse reserves JSON chunks incrementally, meters usage, and releases to 0", async () => {
    const answer = {
      id: "ix-budget-1",
      status: "completed",
      usage: { total_input_tokens: 12, total_output_tokens: 7 },
      steps: [{ type: "function_call", name: "lookup" }],
    };
    const raw = enc.encode(JSON.stringify(answer));
    const c1 = raw.subarray(0, 35);
    const c2 = raw.subarray(35, 80);
    const c3 = raw.subarray(80);
    const { budget, spy, reservations, inUseAfterReserve, peakInUse } = spyBudget(1024);
    const tapped: string[] = [];

    const res = await passInteractionsResponse(
      new Response(chunkedStream([c1, c2, c3]), { status: 200, headers: { "content-type": "application/json" } }),
      {
        model: "gemini-4-neon",
        tapWrite: (chunk) => tapped.push(new TextDecoder().decode(chunk)),
        bodyBudget: spy,
      },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(answer);
    expect(tapped.join("")).toContain('"promptTokenCount":12');
    expect(reservations.slice(0, 3)).toEqual([c1.length, c2.length, c3.length]);
    expect(inUseAfterReserve[0]).toBe(c1.length);
    expect(inUseAfterReserve[1]).toBe(c1.length + c2.length);
    expect(inUseAfterReserve[2]).toBe(raw.length);
    expect(peakInUse()).toBeGreaterThanOrEqual(raw.length * 2);
    expect(budget.inUse).toBe(0);
  });

  test("passInteractionsResponse rejects with 503, cancels stream, and releases all bytes on budget exhaustion", async () => {
    const c1 = enc.encode('{"id":"ix-1","status":"completed","pad":"' + "a".repeat(50));
    const c2 = enc.encode("b".repeat(80));
    const c3 = enc.encode("c".repeat(80) + '"}');
    let cancelled = false;
    const { budget, spy, reservations } = spyBudget(c1.length + 5);

    const res = await passInteractionsResponse(
      new Response(chunkedStream([c1, c2, c3], { onCancel: () => { cancelled = true; } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      { model: "gemini-4-neon", bodyBudget: spy },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("body_budget_exhausted");
    expect(cancelled).toBe(true);
    expect(reservations).toEqual([c1.length, c2.length]);
    expect(budget.inUse).toBe(0);
  });

  test("passInteractionsResponse releases all reserved bytes on upstream read error", async () => {
    const c1 = enc.encode('{"id":"ix-err","pad":"' + "a".repeat(40));
    const c2 = enc.encode("b".repeat(40) + '"}');
    const { budget, spy, reservations } = spyBudget(1024);

    const res = await passInteractionsResponse(
      new Response(chunkedStream([c1, c2], { failAfterIndex: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      { model: "gemini-4-neon", bodyBudget: spy },
    );

    expect(res.status).toBe(502);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_failure");
    expect(reservations).toEqual([c1.length]);
    expect(budget.inUse).toBe(0);
  });

  test("translateInteractionsResponse (frame=json) reserves buffered parts incrementally and releases to 0", async () => {
    const frames = [
      { event_type: "step.start", index: 0, step: { type: "model_output" } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "first part " } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "second part" } },
      { event_type: "interaction.completed", interaction: { status: "completed", usage: { total_input_tokens: 5, total_output_tokens: 4 } } },
    ];
    const sseChunks = frames.map((f) => enc.encode(`data: ${JSON.stringify(f)}\n\n`));
    const { budget, spy, reservations } = spyBudget(2048);

    const res = await translateInteractionsResponse(
      new Response(chunkedStream(sseChunks), { status: 200, headers: { "content-type": "text/event-stream" } }),
      { isCodeAssist: false, frame: "json", model: "gemini-4-neon", bodyBudget: spy },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { candidates: Array<{ content: { parts: Array<{ text: string }> } }> };
    expect(body.candidates[0]!.content.parts.map((p) => p.text).join("")).toBe("first part second part");
    expect(reservations.length).toBeGreaterThanOrEqual(3); // 2 parts + final serialised JSON
    expect(budget.inUse).toBe(0);
  });

  test("translateInteractionsResponse (frame=json) rejects with 503 and releases all bytes when budget is exhausted", async () => {
    const frames = [
      { event_type: "step.start", index: 0, step: { type: "model_output" } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "a".repeat(60) } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "b".repeat(80) } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "c".repeat(80) } },
    ];
    const sseChunks = frames.map((f) => enc.encode(`data: ${JSON.stringify(f)}\n\n`));
    let cancelled = false;
    const { budget, spy } = spyBudget(90);

    const res = await translateInteractionsResponse(
      new Response(chunkedStream(sseChunks, { onCancel: () => { cancelled = true; } }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      { isCodeAssist: false, frame: "json", model: "gemini-4-neon", bodyBudget: spy },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("body_budget_exhausted");
    expect(cancelled).toBe(true);
    expect(budget.inUse).toBe(0);
  });

  test("translateInteractionsResponse (frame=json) releases all reserved bytes if upstream stream errors", async () => {
    const frames = [
      { event_type: "step.start", index: 0, step: { type: "model_output" } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "partial text" } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "never reached" } },
    ];
    const sseChunks = frames.map((f) => enc.encode(`data: ${JSON.stringify(f)}\n\n`));
    const { budget, spy, reservations } = spyBudget(2048);

    await expect(
      translateInteractionsResponse(
        new Response(chunkedStream(sseChunks, { failAfterIndex: 2 }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
        { isCodeAssist: false, frame: "json", model: "gemini-4-neon", bodyBudget: spy },
      ),
    ).rejects.toThrow("upstream read boom");

    // Both raw SSE chunks and buffered parts were reserved before the error, and all were released.
    expect(reservations.length).toBeGreaterThanOrEqual(3);
    expect(budget.inUse).toBe(0);
  });

  test("large tool-call arguments (argsText) reserve incrementally and fail with 503 when budget is exhausted", async () => {
    const frames = [
      { event_type: "step.start", index: 0, step: { type: "function_call", id: "fc-1", name: "write_file" } },
      { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", delta: '{"data":"' + "a".repeat(60) } },
      { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", delta: "b".repeat(120) } },
      { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", delta: "c".repeat(120) + '"}' } },
      { event_type: "step.stop", index: 0 },
    ];
    const sseChunks = frames.map((f) => enc.encode(`data: ${JSON.stringify(f)}\n\n`));
    let cancelled = false;
    // Budget can hold the SSE line + first delta, but not the second large arguments_delta.
    const { budget, spy } = spyBudget(220);

    const res = await translateInteractionsResponse(
      new Response(chunkedStream(sseChunks, { onCancel: () => { cancelled = true; } }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      { isCodeAssist: false, frame: "json", model: "gemini-4-neon", bodyBudget: spy },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("body_budget_exhausted");
    expect(cancelled).toBe(true);
    expect(budget.inUse).toBe(0);
  });

  test("large tool-call arguments exceeding maxJsonAnswerBytes return 502 upstream_failure and release budget", async () => {
    const frames = [
      { event_type: "step.start", index: 0, step: { type: "function_call", id: "fc-1", name: "write_file" } },
      { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", delta: '{"data":"' + "a".repeat(200) + '"}' } },
      { event_type: "step.stop", index: 0 },
    ];
    const sseChunks = frames.map((f) => enc.encode(`data: ${JSON.stringify(f)}\n\n`));
    let cancelled = false;
    const { budget, spy } = spyBudget(10_000);

    const res = await translateInteractionsResponse(
      new Response(chunkedStream(sseChunks, { onCancel: () => { cancelled = true; } }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      { isCodeAssist: false, frame: "json", model: "gemini-4-neon", bodyBudget: spy, maxJsonAnswerBytes: 250 },
    );

    expect(res.status).toBe(502);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_failure");
    expect(cancelled).toBe(true);
    expect(budget.inUse).toBe(0);
  });

  test("large unterminated SSE line hits BodyBudget (503) and releases all reserved bytes", async () => {
    const c1 = enc.encode('data: {"event_type":"step.delta","delta":{"type":"text","text":"' + "x".repeat(60));
    const c2 = enc.encode("y".repeat(80));
    const c3 = enc.encode('"}}\n\n');
    let cancelled = false;
    const { budget, spy } = spyBudget(c1.length + 10);

    const res = await translateInteractionsResponse(
      new Response(chunkedStream([c1, c2, c3], { onCancel: () => { cancelled = true; } }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      { isCodeAssist: false, frame: "json", model: "gemini-4-neon", bodyBudget: spy },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("body_budget_exhausted");
    expect(cancelled).toBe(true);
    expect(budget.inUse).toBe(0);
  });

  test("large unterminated SSE line exceeding maxSseEventBytes returns 502 upstream_failure", async () => {
    const c1 = enc.encode('data: {"event_type":"step.delta","delta":{"type":"text","text":"' + "x".repeat(80));
    const c2 = enc.encode("y".repeat(80));
    let cancelled = false;
    const { budget, spy } = spyBudget(10_000);

    const res = await translateInteractionsResponse(
      new Response(chunkedStream([c1, c2], { onCancel: () => { cancelled = true; } }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      { isCodeAssist: false, frame: "json", model: "gemini-4-neon", bodyBudget: spy, maxSseEventBytes: 120 },
    );

    expect(res.status).toBe(502);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_failure");
    expect(cancelled).toBe(true);
    expect(budget.inUse).toBe(0);
  });
});

function stallingStream(firstChunk: Uint8Array, onCancel: () => void): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(firstChunk);
        return;
      }
      // Never resolves or closes until cancelled.
      return new Promise<void>(() => undefined);
    },
    cancel() {
      onCancel();
    },
  });
}

describe("Stream idle timeout on budgeted Gemini response reads", () => {
  test("passInteractionsResponse native JSON aborts on idle timeout and releases reserved bytes", async () => {
    let cancelled = false;
    const { budget, spy } = spyBudget(1024);
    const first = enc.encode('{"id":"ix-stall","pad":"' + "a".repeat(40));

    const res = await passInteractionsResponse(
      new Response(stallingStream(first, () => { cancelled = true; }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      { model: "gemini-4-neon", bodyBudget: spy, streamIdleTimeoutMs: 30 },
    );

    expect(res.status).toBe(504);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("stream_idle_timeout");
    expect(cancelled).toBe(true);
    expect(budget.inUse).toBe(0);
  });

  test("providers/gemini.ts readFull aborts on idle timeout and releases reserved bytes", async () => {
    let cancelled = false;
    const { budget, spy } = spyBudget(1024);
    const first = enc.encode('{"response":{"candidates":[{"content":{"parts":[{"text":"hi');

    const res = await geminiAdapter.transformResponse!(
      new Response(stallingStream(first, () => { cancelled = true; }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      { log: () => undefined, frame: "json", bodyBudget: spy, streamIdleTimeoutMs: 30 },
    );

    expect(res.status).toBe(504);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("stream_idle_timeout");
    expect(cancelled).toBe(true);
    expect(budget.inUse).toBe(0);
  });

  test("translateInteractionsResponse (frame=json) aborts on idle timeout and releases reserved bytes", async () => {
    let cancelled = false;
    const { budget, spy } = spyBudget(2048);
    const first = enc.encode(
      `data: ${JSON.stringify({ event_type: "step.start", index: 0, step: { type: "model_output" } })}\n\n` +
      `data: ${JSON.stringify({ event_type: "step.delta", index: 0, delta: { type: "text", text: "partial" } })}\n\n`,
    );

    const res = await translateInteractionsResponse(
      new Response(stallingStream(first, () => { cancelled = true; }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
      { isCodeAssist: false, frame: "json", model: "gemini-4-neon", bodyBudget: spy, streamIdleTimeoutMs: 30 },
    );

    expect(res.status).toBe(504);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("stream_idle_timeout");
    expect(cancelled).toBe(true);
    expect(budget.inUse).toBe(0);
  });
});

describe("Usage preservation on 503 after upstream completion", () => {
  test("providers/gemini.ts writes usage digest to tapWrite before returning 503 on unwrapped copy overflow", async () => {
    const payload = JSON.stringify({
      response: {
        candidates: [{ content: { parts: [{ text: "x".repeat(120) }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 19, candidatesTokenCount: 11 },
      },
    });
    const raw = enc.encode(payload);
    // Fits single chunk (raw.length), fails on reserving the unwrapped text copy.
    const { budget, spy } = spyBudget(raw.length + 10);
    const tapped: string[] = [];

    const res = await geminiAdapter.transformResponse!(
      new Response(chunkedStream([raw]), { status: 200, headers: { "content-type": "application/json" } }),
      { log: () => undefined, frame: "json", bodyBudget: spy, tapWrite: (c) => tapped.push(new TextDecoder().decode(c)) },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("body_budget_exhausted");
    expect(tapped.join("")).toContain('"promptTokenCount":19');
    expect(tapped.join("")).toContain('"candidatesTokenCount":11');
    expect(budget.inUse).toBe(0);
  });

  test("providers/gemini.ts writes usage digest to tapWrite before returning 503 on multi-chunk readFull assembled-copy overflow", async () => {
    const payload = JSON.stringify({
      response: {
        candidates: [{ content: { parts: [{ text: "y".repeat(120) }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 23, candidatesTokenCount: 14 },
      },
    });
    const raw = enc.encode(payload);
    const c1 = raw.subarray(0, 80);
    const c2 = raw.subarray(80);
    // Fits c1 + c2 (raw.length) during readFull, fails when reserving the assembled copy (another raw.length).
    const { budget, spy } = spyBudget(raw.length + 10);
    const tapped: string[] = [];

    const res = await geminiAdapter.transformResponse!(
      new Response(chunkedStream([c1, c2]), { status: 200, headers: { "content-type": "application/json" } }),
      { log: () => undefined, frame: "json", bodyBudget: spy, tapWrite: (c) => tapped.push(new TextDecoder().decode(c)) },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("body_budget_exhausted");
    expect(tapped.join("")).toContain('"promptTokenCount":23');
    expect(tapped.join("")).toContain('"candidatesTokenCount":14');
    expect(budget.inUse).toBe(0);
  });

  test("translateInteractionsResponse writes usage digest to tapWrite before returning 503 on serialised copy overflow", async () => {
    const text = "z".repeat(100);
    const frames = [
      { event_type: "step.start", index: 0, step: { type: "model_output" } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text } },
      { event_type: "interaction.completed", interaction: { status: "completed", usage: { total_input_tokens: 33, total_output_tokens: 17 } } },
    ];
    const sseChunks = frames.map((f) => enc.encode(`data: ${JSON.stringify(f)}\n\n`));
    // Enough to buffer the SSE chunks + part (~290 bytes peak), not enough to also reserve the final serialised JSON wrapper alongside the part (~350 bytes).
    const { budget, spy } = spyBudget(310);
    const tapped: string[] = [];

    const res = await translateInteractionsResponse(
      new Response(chunkedStream(sseChunks), { status: 200, headers: { "content-type": "text/event-stream" } }),
      { isCodeAssist: false, frame: "json", model: "gemini-4-neon", bodyBudget: spy, tapWrite: (c) => tapped.push(new TextDecoder().decode(c)) },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("body_budget_exhausted");
    expect(tapped.join("")).toContain('"promptTokenCount":33');
    expect(tapped.join("")).toContain('"candidatesTokenCount":17');
    expect(budget.inUse).toBe(0);
  });

  test("passInteractionsResponse writes usage digest to tapWrite before returning 503 on multi-chunk copy overflow", async () => {
    const answer = {
      id: "ix-usage-503",
      status: "completed",
      usage: { total_input_tokens: 41, total_output_tokens: 9 },
      steps: [{ type: "model_output", content: [{ type: "text", text: "w".repeat(80) }] }],
    };
    const raw = enc.encode(JSON.stringify(answer));
    const c1 = raw.subarray(0, 80);
    const c2 = raw.subarray(80);
    // Fits c1 + c2 (raw.length), fails when reserving assembled copy (another raw.length).
    const { budget, spy } = spyBudget(raw.length + 10);
    const tapped: string[] = [];

    const res = await passInteractionsResponse(
      new Response(chunkedStream([c1, c2]), { status: 200, headers: { "content-type": "application/json" } }),
      { model: "gemini-4-neon", bodyBudget: spy, tapWrite: (c) => tapped.push(new TextDecoder().decode(c)) },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("body_budget_exhausted");
    expect(tapped.join("")).toContain('"promptTokenCount":41');
    expect(tapped.join("")).toContain('"candidatesTokenCount":9');
    expect(budget.inUse).toBe(0);
  });
});

describe("Upstream provider error bodies bypass BodyBudget", () => {
  test("429 error body is preserved when BodyBudget is completely full", async () => {
    const budget = new BodyBudget(10);
    const hold = budget.tryReserve(10)!;
    const errBody = JSON.stringify({ error: { code: 429, message: "quota hit", status: "RESOURCE_EXHAUSTED" } });

    const res = await geminiAdapter.transformResponse!(
      new Response(errBody, { status: 429, headers: { "content-type": "application/json" } }),
      { log: () => undefined, frame: "json", bodyBudget: budget },
    );

    expect(res.status).toBe(429);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBeNull();
    expect(await res.text()).toContain("RESOURCE_EXHAUSTED");
    hold();
    expect(budget.inUse).toBe(0);
  });

  test("403 suspension error preserves upstream_suspended header when BodyBudget is completely full", async () => {
    const budget = new BodyBudget(10);
    const hold = budget.tryReserve(10)!;
    const errBody = JSON.stringify({
      error: {
        code: 403,
        message: "This account has been suspended for violation of Terms of Service",
        status: "PERMISSION_DENIED",
        details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TOS_VIOLATION" }],
      },
    });

    const res = await geminiAdapter.transformResponse!(
      new Response(errBody, { status: 403, headers: { "content-type": "application/json" } }),
      { log: () => undefined, frame: "json", bodyBudget: budget },
    );

    expect(res.status).toBe(403);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("upstream_suspended");
    hold();
    expect(budget.inUse).toBe(0);
  });
});

describe("End-to-end gateway app.ts BodyBudget & idle timeout wiring", () => {
  class CapturingStore extends MemoryGatewayStore {
    written: UsageRow[] = [];
    override async appendUsage(rows: UsageRow[]): Promise<void> {
      this.written.push(...rows);
      await super.appendUsage(rows);
    }
  }

  async function buildApp(opts: {
    bodyBudgetBytes: number;
    streamIdleTimeoutMs?: number;
    answer: () => Response | Promise<Response>;
    onStreamTimeout?: (labels: { provider: string; phase: "headers" | "idle" }) => void;
  }) {
    const store = new CapturingStore();
    const app: GatewayApp = {
      name: "gem",
      owner: "o",
      namespace: "agents",
      consumer: "agents",
      provider: "gemini",
      style: "gemini",
      target: { kind: "pool", route: "google-ai-plan" },
      state: "active",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    await store.putApp(app);
    const t = generateToken();
    await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: "2026-12-01T00:00:00.000Z" });
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    const deps: GatewayDeps = {
      store,
      ledger,
      bodyBudgetBytes: opts.bodyBudgetBytes,
      ...(opts.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: opts.streamIdleTimeoutMs } : {}),
      creds: {
        get: async (_p, identity) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, geminiRoute: "google-ai-plan" }),
        refreshAfter401: async (_p, identity) => ({ identity, accessToken: `tok-${identity}-new-SYNTHETIC_FIXTURE`, geminiRoute: "google-ai-plan" }),
        geminiRouteOf: async () => "google-ai-plan",
      },
      usageFor: async () => ({ status: "unavailable", windows: [], quotaUnknown: true, error: "unknown", capturedAt: "2026-12-01T00:00:00.000Z" }),
      poolMembers: async () => ["ultra-1"],
      fetch: (async () => await opts.answer()) as unknown as typeof fetch,
      now: () => new Date("2026-12-12T00:00:00.000Z"),
      metrics: {
        ...noopMetrics,
        ...(opts.onStreamTimeout ? { streamTimeout: opts.onStreamTimeout } : {}),
      },
      log: () => undefined,
    };
    const hono = createGatewayApp(deps);
    const post = (path: string, body: string) =>
      hono.request(`/gem${path}`, {
        method: "POST",
        headers: { "x-goog-api-key": t.token, "content-type": "application/json", "user-agent": "opencode/2.5.1" },
        body,
      });
    const rows = async () => {
      await ledger.flush();
      return store.written;
    };
    return { post, rows };
  }

  test("app.ts passes BodyBudget to transformResponse and returns 503 body_budget_exhausted on oversized native JSON response", async () => {
    const bigAnswer = JSON.stringify({
      id: "ix-big",
      status: "completed",
      usage: { total_input_tokens: 15, total_output_tokens: 6 },
      steps: [{ type: "model_output", content: [{ type: "text", text: "a".repeat(300) }] }],
    });
    const raw = enc.encode(bigAnswer);
    const c1 = raw.subarray(0, 120);
    const c2 = raw.subarray(120, 240);
    const c3 = raw.subarray(240);
    let cancelled = false;
    const { post } = await buildApp({
      bodyBudgetBytes: 200,
      answer: () =>
        new Response(chunkedStream([c1, c2, c3], { onCancel: () => { cancelled = true; } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const reqBody = JSON.stringify({ model: "gemini-4-neon", input: "hi", stream: false, store: false });
    const res = await post("/v1beta/interactions", reqBody);

    expect(res.status).toBe(503);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("body_budget_exhausted");
    expect(cancelled).toBe(true);
  });

  test("app.ts records usage in the ledger even when returning 503 after upstream completes native JSON", async () => {
    const answer = JSON.stringify({
      id: "ix-usage-e2e",
      status: "completed",
      usage: { total_input_tokens: 27, total_output_tokens: 13 },
      steps: [{ type: "model_output", content: [{ type: "text", text: "m".repeat(120) }] }],
    });
    const raw = enc.encode(answer);
    const c1 = raw.subarray(0, 100);
    const c2 = raw.subarray(100);
    // Fits request body (released once upstream headers arrive) and c1 + c2 (raw.length), fails on assembled copy.
    const { post, rows } = await buildApp({
      bodyBudgetBytes: raw.length + 10,
      answer: () =>
        new Response(chunkedStream([c1, c2]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const reqBody = JSON.stringify({ model: "gemini-4-neon", input: "hi", stream: false, store: false });
    const res = await post("/v1beta/interactions", reqBody);

    expect(res.status).toBe(503);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("body_budget_exhausted");
    await res.text();
    const written = await rows();
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      identity: "ultra-1",
      model: "gemini-4-neon",
      inputTokens: 27,
      outputTokens: 13,
      httpStatus: 503,
    });
  });

  test("app.ts threads streamIdleTimeoutMs into transformResponse for stalled native JSON", async () => {
    let cancelled = false;
    const first = enc.encode('{"id":"ix-stall-e2e","text":"' + "a".repeat(30));
    const { post } = await buildApp({
      bodyBudgetBytes: 2048,
      streamIdleTimeoutMs: 30,
      answer: () =>
        new Response(stallingStream(first, () => { cancelled = true; }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const reqBody = JSON.stringify({ model: "gemini-4-neon", input: "hi", stream: false, store: false });
    const res = await post("/v1beta/interactions", reqBody);

    expect(res.status).toBe(504);
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("stream_idle_timeout");
    expect(cancelled).toBe(true);
  });

  test("streamed Ultra (sse) succeeds with full output and ok + token counts when BodyBudget is completely full", async () => {
    let callNum = 0;
    let releaseStreamChunks!: () => void;
    const streamGate = new Promise<void>((resolve) => { releaseStreamChunks = resolve; });
    let holderEnteredFetch!: () => void;
    const holderReady = new Promise<void>((resolve) => { holderEnteredFetch = resolve; });
    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((resolve) => { releaseHolder = resolve; });

    const sseFrames = [
      { event_type: "step.start", index: 0, step: { type: "model_output" } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "streamed hello " } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "under full budget" } },
      { event_type: "interaction.completed", interaction: { status: "completed", usage: { total_input_tokens: 55, total_output_tokens: 21 } } },
    ];
    const sseChunks = sseFrames.map((f) => enc.encode(`data: ${JSON.stringify(f)}\n\n`));

    // Craft a second request whose body fills 100% of `bodyBudgetBytes` while waiting for upstream headers.
    const holderBody = JSON.stringify({ model: "gemini-4-neon", input: "h".repeat(320), stream: false, store: false });
    const holderBytes = Buffer.byteLength(holderBody, "utf8");

    const { post, rows } = await buildApp({
      bodyBudgetBytes: holderBytes,
      answer: async () => {
        callNum += 1;
        if (callNum === 1) {
          // Streamed Ultra response: emit the initial step.start frame so upstream headers/peek complete,
          // then wait until the holder fills 100% of BodyBudget before emitting the remaining SSE chunks.
          let idx = 0;
          const gated = new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (idx === 1) await streamGate;
              if (idx >= sseChunks.length) {
                controller.close();
                return;
              }
              controller.enqueue(sseChunks[idx++]!);
            },
          });
          return new Response(gated, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        // Second request holds the entire BodyBudget until the streamed Ultra response finishes.
        holderEnteredFetch();
        await holderGate;
        return new Response(JSON.stringify({ id: "ix-holder", status: "completed", steps: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const streamReqBody = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] });
    const streamRes = await post("/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse", streamReqBody);
    expect(streamRes.status).toBe(200);

    // Now fill 100% of BodyBudget with the concurrent holder request before letting any SSE bytes flow.
    const holderPromise = post("/v1beta/interactions", holderBody);
    await holderReady;

    releaseStreamChunks();
    const sseText = await streamRes.text();
    expect(sseText).toContain("streamed hello ");
    expect(sseText).toContain("under full budget");

    releaseHolder();
    const holderRes = await holderPromise;
    await holderRes.text();

    const written = await rows();
    const streamRow = written.find((r) => r.inputTokens === 55);
    expect(streamRow).toMatchObject({
      identity: "ultra-1",
      model: "gemini-4-neon",
      status: "ok",
      inputTokens: 55,
      outputTokens: 21,
      httpStatus: 200,
    });
  });

  test("streamed Ultra (sse) idle timeout is recorded as stream_idle_timeout and increments streamTimeout metric", async () => {
    let cancelled = false;
    const timeouts: Array<{ provider: string; phase: "headers" | "idle" }> = [];
    const first = enc.encode(
      `data: ${JSON.stringify({ event_type: "step.start", index: 0, step: { type: "model_output" } })}\n\n` +
      `data: ${JSON.stringify({ event_type: "step.delta", index: 0, delta: { type: "text", text: "before stall" } })}\n\n`,
    );

    const { post, rows } = await buildApp({
      bodyBudgetBytes: 2048,
      streamIdleTimeoutMs: 40,
      onStreamTimeout: (labels) => timeouts.push(labels),
      answer: () =>
        new Response(stallingStream(first, () => { cancelled = true; }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });

    const reqBody = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] });
    const res = await post("/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse", reqBody);
    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toThrow("upstream stream idle timeout");

    expect(cancelled).toBe(true);
    expect(timeouts).toEqual([{ provider: "gemini", phase: "idle" }]);
    const written = await rows();
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      identity: "ultra-1",
      model: "gemini-4-neon",
      status: "stream_idle_timeout",
      httpStatus: 200,
    });
  });
});
