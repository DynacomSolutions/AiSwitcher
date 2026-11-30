import { describe, expect, test } from "bun:test";
import { AcpRelay } from "../../src/acp/relay.ts";

// The form Kimi Code (@moonshot-ai/kimi-code 2.5.2, acp-server `questionRequestToElicitationParams`) sends for its
// AskUserQuestion tool. One field per question, `q<i>`: a string with `oneOf` {const, title, description} choices (a
// multi-select is an array with `items.anyOf`). The reply Kimi reads (`elicitationResponseToQuestionAnswers`) is
// `{action: "accept", content: {q<i>: <option label>}}`; a value that is not a declared label is dropped, and an accept
// with no kept answer is the tool result `User dismissed the question without answering.` Synthetic text only.
const OPTIONS = [
  { const: "Approve 20 jobs (Recommended)", title: "Approve 20 jobs (Recommended)", description: "Raise the limit to 20." },
  { const: "Keep current limit", title: "Keep current limit", description: "Stay at 10." },
];
const kimiForm = (id: number | string = 7, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "elicitation/create",
    params: {
      sessionId: "s1",
      toolCallId: "t1",
      mode: "form",
      message: "May I use more render jobs?",
      requestedSchema: { type: "object", properties: { q0: { type: "string", title: "Render budget", oneOf: OPTIONS }, ...extra }, required: ["q0"] },
    },
  });
const accept = (id: number | string, content: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", id, result: { action: "accept", content } });

function relay() {
  const logs: string[] = [];
  return { r: new AcpRelay({ questionForms: true, log: (l) => logs.push(l) }), logs };
}

describe("Kimi question forms", () => {
  test("the options reach the client as enum values, which is the only choice list T3's card reads", async () => {
    const { r } = relay();
    const out = await r.fromAgent(kimiForm());
    expect(out.length).toBe(1);
    const msg = JSON.parse(out[0]!);
    expect(msg.id).toBe(7);
    const q0 = msg.params.requestedSchema.properties.q0;
    expect(q0.type).toBe("string");
    expect(q0.title).toBe("Render budget");
    expect(q0.enum).toEqual(["Approve 20 jobs (Recommended)", "Keep current limit"]);
    expect(msg.params.message).toBe("May I use more render jobs?");
    expect(msg.params.requestedSchema.required).toEqual(["q0"]);
  });

  test("a picked option reaches Kimi as its declared label", async () => {
    const { r } = relay();
    await r.fromAgent(kimiForm());
    const back = JSON.parse(r.fromClient(accept(7, { q0: "Keep current limit" }))!);
    expect(back).toEqual({ jsonrpc: "2.0", id: 7, result: { action: "accept", content: { q0: "Keep current limit" } } });
  });

  test("free text that names an option reaches Kimi as that option's label", async () => {
    const { r } = relay();
    for (const [typed, want] of [
      ["keep current limit", "Keep current limit"],
      ["  Approve 20 jobs  ", "Approve 20 jobs (Recommended)"],
      ["2", "Keep current limit"],
      ["keep", "Keep current limit"],
      ["yes", "Approve 20 jobs (Recommended)"],
      ["Yes please", "Approve 20 jobs (Recommended)"],
    ] as const) {
      await r.fromAgent(kimiForm());
      const back = JSON.parse(r.fromClient(accept(7, { q0: typed }))!);
      expect(back.result.content).toEqual({ q0: want });
    }
  });

  test("free text that names no option is not guessed: it passes unchanged and the log says so", async () => {
    const { r, logs } = relay();
    await r.fromAgent(kimiForm());
    const back = JSON.parse(r.fromClient(accept(7, { q0: "Make it 15 instead" }))!);
    expect(back.result.content).toEqual({ q0: "Make it 15 instead" });
    expect(logs.some((l) => l.includes("matches no option"))).toBe(true);
  });

  test("an ambiguous text is not guessed", async () => {
    const { r } = relay();
    const form = JSON.parse(kimiForm());
    form.params.requestedSchema.properties.q0.oneOf = [{ const: "Keep A", title: "Keep A" }, { const: "Keep B", title: "Keep B" }];
    await r.fromAgent(JSON.stringify(form));
    expect(JSON.parse(r.fromClient(accept(7, { q0: "keep" }))!).result.content).toEqual({ q0: "keep" });
  });

  test("a form with several questions maps each answer; a multi-select offers its options and returns labels", async () => {
    const { r } = relay();
    const form = JSON.parse(kimiForm(8));
    form.params.requestedSchema.properties.q1 = { type: "array", title: "Scenes", minItems: 1, items: { anyOf: [{ const: "Intro", title: "Intro" }, { const: "Outro", title: "Outro" }] } };
    form.params.requestedSchema.required = ["q0", "q1"];
    const out = JSON.parse((await r.fromAgent(JSON.stringify(form)))[0]!);
    expect(out.params.requestedSchema.properties.q1.items).toEqual({ type: "string", enum: ["Intro", "Outro"] });
    expect(out.params.requestedSchema.properties.q1.type).toBe("array");
    const back = JSON.parse(r.fromClient(accept(8, { q0: "1", q1: ["Outro", "Intro"] }))!);
    expect(back.result.content).toEqual({ q0: "Approve 20 jobs (Recommended)", q1: ["Outro", "Intro"] });
  });

  test("cancel, decline and an unknown request id pass unchanged", async () => {
    const { r } = relay();
    await r.fromAgent(kimiForm());
    expect(JSON.parse(r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { action: "decline" } }))!)).toEqual({ jsonrpc: "2.0", id: 7, result: { action: "decline" } });
    expect(r.fromClient(accept(99, { q0: "yes" }))).toBeUndefined();
  });

  test("a form with other keys (plan approval) passes byte for byte", async () => {
    const { r } = relay();
    const plan = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "elicitation/create", params: { mode: "form", sessionId: "s1", message: "Exit plan mode", requestedSchema: { type: "object", properties: { approval: { type: "string", oneOf: [{ const: "approve", title: "Approve" }] } }, required: ["approval"] } } });
    expect(await r.fromAgent(plan)).toEqual([plan]);
  });
});
