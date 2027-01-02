import { describe, expect, test } from "bun:test";
import { BodyBudget, type ResponseBodyBudget } from "../../src/gateway/body-budget.ts";
import { GATEWAY_ERROR_HEADER } from "../../src/gateway/errors.ts";
import { passInteractionsResponse, translateInteractionsResponse } from "../../src/gateway/gemini-interactions.ts";
import { geminiAdapter } from "../../src/gateway/providers/gemini.ts";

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

  test("rejects negative or non-finite byte requests without mutating state", () => {
    const budget = new BodyBudget(10);
    expect(budget.tryReserve(-1)).toBeUndefined();
    expect(budget.tryReserve(Number.NaN)).toBeUndefined();
    expect(budget.tryReserve(Number.POSITIVE_INFINITY)).toBeUndefined();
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
    const chunkB = enc.encode("b".repeat(80) + '"}]}}]}}');
    let cancelled = false;
    // Budget fits chunkA (117 bytes) but not chunkA + chunkB.
    const { budget, spy, reservations } = spyBudget(chunkA.length + 10);

    const res = await geminiAdapter.transformResponse!(
      new Response(chunkedStream([chunkA, chunkB], { onCancel: () => { cancelled = true; } }), {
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
    const c2 = enc.encode("b".repeat(80) + '"}');
    let cancelled = false;
    const { budget, spy, reservations } = spyBudget(c1.length + 5);

    const res = await passInteractionsResponse(
      new Response(chunkedStream([c1, c2], { onCancel: () => { cancelled = true; } }), {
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

    expect(reservations.length).toBe(1);
    expect(budget.inUse).toBe(0);
  });
});
