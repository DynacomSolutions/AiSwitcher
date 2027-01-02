import { describe, expect, test } from "bun:test";
import { AcpRelay } from "../../src/acp/relay.ts";
import { matchChoice } from "../../src/acp/question-form.ts";
import { cancelOrphanedAsksFor, questionFormsFor } from "../../src/cli/gateway/t3-acp.ts";

// The form Kimi Code (@moonshot-ai/kimi-code 2.5.2, acp-server `questionRequestToElicitationParams`) sends for its
// AskUserQuestion tool. One field per question, `q<i>`: a string with `oneOf` {const, title, description} choices (a
// multi-select is an array with `items.anyOf`). The reply Kimi reads (`elicitationResponseToQuestionAnswers`) is
// `{action: "accept", content: {q<i>: <option label>}}`; a value that is not a declared label is dropped, and an accept
// with no kept answer is the tool result `User dismissed the question without answering.` Synthetic text only.
// Vendored, minimal: the keys of effect-acp's `ElicitationPropertySchema` in T3 Code v0.1.7
// (packages/effect-acp/src/_generated/schema.gen.ts). A key outside its type's list is stripped when T3 decodes the request.
const T3_017_PROPERTY_KEYS: Record<string, readonly string[]> = {
  string: ["type", "title", "description", "minLength", "maxLength", "pattern", "format", "default", "enum", "oneOf", "_meta"],
  array: ["type", "title", "description", "minItems", "maxItems", "items", "default", "_meta"],
};
/** What T3 0.1.7 keeps of a property after decoding, and the options its card builds from it (a top-level `enum` only). */
function t3Decoded017(property: Record<string, unknown>): { kept: Record<string, unknown>; options: string[] } {
  const allowed = T3_017_PROPERTY_KEYS[String(property.type)] ?? [];
  const kept = Object.fromEntries(Object.entries(property).filter(([k]) => allowed.includes(k)));
  return { kept, options: Array.isArray(kept.enum) ? (kept.enum as string[]) : [] };
}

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

  test("a form that closes without an answer logs the action and no answer text", async () => {
    const options = [
      { const: "Alpha", title: "Alpha", description: "First." },
      { const: "Beta", title: "Beta", description: "Second." },
    ];
    const form = JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "elicitation/create",
      params: { sessionId: "s1", toolCallId: "t1", mode: "form", message: "Pick one", requestedSchema: { type: "object", properties: { q0: { type: "string", title: "Pick", oneOf: options } }, required: ["q0"] } },
    });
    const { r, logs } = relay();
    await r.fromAgent(form);
    const ok = JSON.parse(r.fromClient(accept(5, { q0: "beta" }))!);
    expect(ok.result.content).toEqual({ q0: "Beta" });
    expect(logs.some((l) => l.includes("closed with action"))).toBe(false);
    await r.fromAgent(form);
    const cancelled = JSON.parse(r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 5, result: { action: "cancel", content: { q0: "secret typed words" } } }))!);
    expect(cancelled.result.action).toBe("cancel");
    expect(logs).toContain("acp-relay: question form closed with action cancel");
    expect(logs.join("\n")).not.toMatch(/secret typed words|Alpha|Beta/);
  });

  test("a start of a label is not a match (no prefix matching)", async () => {
    const { r } = relay();
    await r.fromAgent(kimiForm());
    expect(JSON.parse(r.fromClient(accept(7, { q0: "keep" }))!).result.content).toEqual({ q0: "keep" });
  });

  test("a multi-select is offered as a string field with enum, which T3 0.1.7 keeps and shows as options", async () => {
    const { r } = relay();
    const form = JSON.parse(kimiForm(8));
    form.params.requestedSchema.properties.q1 = { type: "array", title: "Scenes", minItems: 1, items: { anyOf: [{ const: "Intro", title: "Intro" }, { const: "Outro", title: "Outro" }] } };
    form.params.requestedSchema.required = ["q0", "q1"];
    form.params.message = "May I use more render jobs?\nWhich scenes?";
    const out = JSON.parse((await r.fromAgent(JSON.stringify(form)))[0]!);
    const q1 = out.params.requestedSchema.properties.q1;
    expect(q1).toEqual({ type: "string", title: "Scenes", description: "Which scenes?\nOptions: Intro, Outro", enum: ["Intro", "Outro"] });
    expect(out.params.requestedSchema.required).toEqual(["q0", "q1"]);
    // With T3 0.1.7's own property schema: nothing is stripped, and the card gets both options.
    expect(t3Decoded017(q1)).toEqual({ kept: q1, options: ["Intro", "Outro"] });
    // The shape Kimi sent would show no options at all: an array field has no `enum` in T3 0.1.7.
    expect(t3Decoded017({ ...q1, type: "array", items: { type: "string", enum: ["Intro", "Outro"] } }).options).toEqual([]);
    expect(t3Decoded017(JSON.parse(kimiForm()).params.requestedSchema.properties.q0).options).toEqual([]);
    expect(t3Decoded017(out.params.requestedSchema.properties.q0).options).toEqual(["Approve 20 jobs (Recommended)", "Keep current limit"]);
    // A picked label reaches Kimi as a one-item list; a typed list as several; a list answer is de-duplicated.
    expect(JSON.parse(r.fromClient(accept(8, { q0: "keep current limit", q1: "Outro" }))!).result.content).toEqual({ q0: "Keep current limit", q1: ["Outro"] });
    await r.fromAgent(JSON.stringify(form));
    expect(JSON.parse(r.fromClient(accept(8, { q1: ["Outro", "Intro", "Outro"] }))!).result.content).toEqual({ q1: ["Outro", "Intro"] });
  });

  test("a form without a message line for each question keeps only the title and options", async () => {
    const { r } = relay();
    const form = JSON.parse(kimiForm(8));
    form.params.requestedSchema.properties.q1 = { type: "array", title: "Scenes", description: "Pick scenes", items: { anyOf: [{ const: "Intro", title: "Intro" }] } };
    form.params.message = "one line only";
    const q1 = JSON.parse((await r.fromAgent(JSON.stringify(form)))[0]!).params.requestedSchema.properties.q1;
    expect(q1.description).toBe("Pick scenes\nOptions: Intro");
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

  test("multi-select typed as one string: comma parts must all match, else it is unmatched", async () => {
    const { r, logs } = relay();
    const form = () => {
      const f = JSON.parse(kimiForm(8));
      f.params.requestedSchema.properties = { q1: { type: "array", title: "Scenes", minItems: 1, items: { anyOf: [{ const: "Intro", title: "Intro" }, { const: "Outro, final", title: "Outro, final" }, { const: "Credits", title: "Credits" }] } } };
      return JSON.stringify(f);
    };
    for (const [typed, want] of [
      ["Intro", ["Intro"]],
      ["intro, credits", ["Intro", "Credits"]],
      ["Intro,Credits,intro", ["Intro", "Credits"]],
      ["Outro, final", ["Outro, final"]],
      ["Outro, final, Intro", undefined],
    ] as const) {
      await r.fromAgent(form());
      const back = JSON.parse(r.fromClient(accept(8, { q1: typed }))!);
      expect(back.result.content.q1).toEqual(want ?? typed);
    }
    expect(logs.filter((l) => l.includes("matches no option")).length).toBe(1);
    await r.fromAgent(form());
    expect(JSON.parse(r.fromClient(accept(8, { q1: "Intro, Nothing" }))!).result.content.q1).toBe("Intro, Nothing");
    await r.fromAgent(form());
    expect(JSON.parse(r.fromClient(accept(8, { q1: "Intro,, Credits" }))!).result.content.q1).toBe("Intro,, Credits");
  });

  test("two open forms are answered each with its own options", async () => {
    const { r } = relay();
    const second = JSON.parse(kimiForm(8));
    second.params.requestedSchema.properties.q0.oneOf = [{ const: "Blue", title: "Blue" }, { const: "Red (Recommended)", title: "Red (Recommended)" }];
    await r.fromAgent(kimiForm(7));
    await r.fromAgent(JSON.stringify(second));
    expect(JSON.parse(r.fromClient(accept(8, { q0: "yes" }))!).result.content).toEqual({ q0: "Red (Recommended)" });
    expect(JSON.parse(r.fromClient(accept(7, { q0: "keep current limit" }))!).result.content).toEqual({ q0: "Keep current limit" });
    expect((r as unknown as { forms: Map<string, unknown> }).forms.size).toBe(0);
  });
});

describe("typed text matching", () => {
  test("a number is not used when a label starts with a digit", () => {
    expect(matchChoice("1", ["2 workers", "1 worker"])).toBeUndefined();
    expect(matchChoice("2", ["2 workers", "1 worker"])).toBeUndefined();
    expect(matchChoice("1 worker", ["2 workers", "1 worker"])).toBe("1 worker");
    expect(matchChoice("#2", ["A", "B"])).toBe("B");
    expect(matchChoice("option 1", ["A", "B"])).toBe("A");
    expect(matchChoice("3", ["A", "B"])).toBeUndefined();
  });

  test("a negative word is never mapped, and the old forms 'no N' and 'No, 2' are no match", () => {
    expect(matchChoice("no", ["Now (Recommended)", "Tomorrow"])).toBeUndefined();
    expect(matchChoice("no", ["Yes (Recommended)", "No"])).toBe("No"); // the label itself, by rule (a)
    expect(matchChoice("no", ["Go (Recommended)", "Stop"])).toBeUndefined();
    expect(matchChoice("No, 2", ["A", "B"])).toBeUndefined();
    expect(matchChoice("no 2", ["A", "B"])).toBeUndefined();
    for (const w of ["nope", "not", "don't", "stop", "cancel"]) expect(matchChoice(w, ["A (Recommended)", "B"])).toBeUndefined();
  });

  test("a yes word maps to the Recommended option only when it is the one", () => {
    expect(matchChoice("ok", ["Okta SSO", "Password (Recommended)"])).toBe("Password (Recommended)");
    expect(matchChoice("do it", ["Do it later", "Ship now (Recommended)"])).toBeUndefined();
    expect(matchChoice("yes", ["A", "B"])).toBeUndefined();
    expect(matchChoice("yes", ["A (Recommended)", "B (Recommended)"])).toBeUndefined();
    for (const w of ["yes", "y", "ok", "okay", "approve", "approved", "go", "go ahead", "sure", "yes please", " YES "]) expect(matchChoice(w, ["A", "B (Recommended)"])).toBe("B (Recommended)");
  });

  test("a yes word is not mapped when another label holds it, or the Recommended label is negative", () => {
    expect(matchChoice("approve", ["Approve all", "Reject (Recommended)"])).toBeUndefined();
    expect(matchChoice("go", ["Go back", "Delete all (Recommended)"])).toBeUndefined();
    expect(matchChoice("yes", ["No (Recommended)", "Yes, but later"])).toBeUndefined();
    for (const neg of ["Do not ship", "Keep it", "Stop now", "Cancel it", "Decline", "Deny access", "Don't ship", "Reject it"]) expect(matchChoice("yes", [`${neg} (Recommended)`, "Other"])).toBeUndefined();
    expect(matchChoice("yes", ["Ship now (Recommended)", "Nothing"])).toBe("Ship now (Recommended)");
    expect(matchChoice("ok", ["Notify (Recommended)", "Later"])).toBe("Notify (Recommended)");
  });

  test("an option number is not used when any label holds a digit", () => {
    expect(matchChoice("option 2", ["Option 2: fast", "Option 1: slow"])).toBeUndefined();
    expect(matchChoice("#1", ["#2 hotfix", "#1 rollback"])).toBeUndefined();
    expect(matchChoice("2", ["v2 release", "v1 release"])).toBeUndefined();
    expect(matchChoice("1", ["Fast", "Slow v1"])).toBeUndefined();
    expect(matchChoice("#1 rollback", ["#2 hotfix", "#1 rollback"])).toBe("#1 rollback");
  });

  test("inner spaces are collapsed, and the full label is tried before the label without Recommended", () => {
    expect(matchChoice("keep   current\tlimit", ["Keep current limit", "Stop"])).toBe("Keep current limit");
    expect(matchChoice("ship", ["Ship (Recommended)", "Ship"])).toBe("Ship");
    expect(matchChoice("ship (recommended)", ["Ship (Recommended)", "Ship"])).toBe("Ship (Recommended)");
  });

  test("an exact label wins over a yes word, case and spaces ignored, with or without the Recommended suffix", () => {
    expect(matchChoice("YES", ["Yes", "Maybe (Recommended)"])).toBe("Yes");
    expect(matchChoice(" approve 20 jobs ", ["Approve 20 jobs (Recommended)", "Keep"])).toBe("Approve 20 jobs (Recommended)");
    expect(matchChoice("approve 20 jobs (recommended)", ["Approve 20 jobs (Recommended)", "Keep"])).toBe("Approve 20 jobs (Recommended)");
    expect(matchChoice("Keep", ["Keep A", "Keep B"])).toBeUndefined();
  });
});

describe("relay wiring", () => {
  test("question forms are on for zcode and kimi-code only", () => {
    expect(questionFormsFor("zcode")).toBe(true);
    expect(questionFormsFor("kimi-code")).toBe(true);
    for (const id of ["grok-build", "glm-acp-agent", "gemini", "opencode", "kimi", ""]) expect(questionFormsFor(id)).toBe(false);
  });

  test("cancelOrphanedAsks is on for agy, zcode, and opencode", () => {
    expect(cancelOrphanedAsksFor("agy")).toBe(true);
    expect(cancelOrphanedAsksFor("zcode")).toBe(true);
    expect(cancelOrphanedAsksFor("opencode")).toBe(true);
    for (const id of ["kimi-code", "grok-build", "glm-acp-agent", "gemini", ""]) expect(cancelOrphanedAsksFor(id)).toBe(false);
  });
});

describe("yes word and cautious Recommended labels", () => {
  test("a curly apostrophe and other negative words block the yes rule", () => {
    expect(matchChoice("yes", ["Don\u2019t ship yet (Recommended)", "Ship now"])).toBeUndefined();
    expect(matchChoice("yes", ["Skip the migration (Recommended)", "Migrate"])).toBeUndefined();
    expect(matchChoice("yes", ["Won\u2019t fix (Recommended)", "Fix"])).toBeUndefined();
    expect(matchChoice("yes", ["Ship now (Recommended)", "Wait"])).toBe("Ship now (Recommended)");
  });
});
