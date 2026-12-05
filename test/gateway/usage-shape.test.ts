import { expect, test } from "bun:test";
import { MAX_SHAPE_EVENTS, usageShape } from "../../src/gateway/usage-shape.ts";
import { UsageTap } from "../../src/gateway/usage.ts";

test("the shape keeps only sorted protocol paths and types to depth four", () => {
  const shape = usageShape({
    usage: null,
    choices: [{ index: 0, delta: { content: { text: "nested" } } }, { index: false }],
    model: "synthetic",
  }, "json");
  expect(shape.paths).toEqual([
    "$:object", "$.choices:array", "$.choices[]:object", "$.choices[].delta:object",
    "$.choices[].delta.content:object", "$.choices[].index:boolean", "$.choices[].index:number",
    "$.model:string", "$.usage:null",
  ]);
});

test("synthetic secrets in keys, values and SSE event names stay out of the shape", () => {
  for (let i = 0; i < 128; i++) {
    const secret = `sk-SYNTHETIC_FIXTURE-${Math.imul(i, 2654435761).toString(36)}-🔐`;
    const json = JSON.stringify({ id: secret, [secret]: { content: secret }, choices: [secret, { delta: { content: secret } }] });
    const tap = new UsageTap("openai-chat", "text/event-stream", "miss");
    tap.write(new TextEncoder().encode(`event: ${secret}\ndata: ${json}\n\n`));
    expect(tap.status()).toBe("none");
    const shape = tap.shape();
    expect(JSON.stringify(shape)).not.toContain("SYNTHETIC_FIXTURE");
    expect(shape.events).toEqual(["other"]);
    expect(shape.paths).toContain("$.*.content:string");
  }
});

test("wide JSON and long SSE streams stay within one KiB", () => {
  const leaf = Object.fromEntries(
    ["input_tokens_details", "output_tokens_details", "completion_tokens_details", "prompt_tokens_details", "content", "details"].map((key) => [key, "text"]),
  );
  const value = { response: { choices: { output: leaf, message: leaf, content: leaf, usage: leaf }, output: { choices: leaf, content: leaf, usage: leaf } } };
  const tap = new UsageTap("openai-chat", "text/event-stream", "miss");
  const start = "event: response.created\ndata: {}\n\n";
  const delta = "event: response.function_call_arguments.delta\ndata: {}\n\n";
  const end = `event: response.completed\ndata: ${JSON.stringify(value)}\n\n`;
  tap.write(new TextEncoder().encode(start + delta.repeat(100) + end + "data: [DONE]\n\n"));
  expect(tap.status()).toBe("none");
  const sse = tap.shape();
  expect(sse.events).toHaveLength(MAX_SHAPE_EVENTS);
  expect(sse.events?.[0]).toBe("response.created");
  expect(sse.events?.at(-1)).toBe("response.completed");
  for (const shape of [sse, usageShape(value, "json")]) {
    expect(shape.truncated).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(shape)).byteLength).toBeLessThanOrEqual(1024);
  }
});

test("an invalid last SSE data frame replaces the earlier shape", () => {
  const tap = new UsageTap("openai-chat", "text/event-stream", "miss");
  tap.write(new TextEncoder().encode('data: {"choices":[]}\n\ndata: broken\n\ndata: [DONE]\n\n'));
  expect(tap.status()).toBe("unparseable");
  expect(tap.shape()).toEqual({ format: "sse", events: ["message", "message"], data: "unparseable" });
});
