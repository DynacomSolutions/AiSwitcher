import { describe, expect, test } from "bun:test";
import { AgyQuota } from "../../src/acp/agy-quota.ts";
import { LimitSnoozer, RESUME_DELAY_MS } from "../../src/acp/limit-snooze.ts";
import { AcpRelay } from "../../src/acp/relay.ts";
import { GeminiState } from "../../src/gateway/gemini-state.ts";
import { HoardKvClient } from "../../src/gateway/kv-cache.ts";
import { RESET_SETTLE_BUFFER_SEC } from "../../src/gateway/native-limit.ts";
import { AGY_QUOTA_HEADER, AGY_QUOTA_PATH } from "../../src/shared/agy-quota.ts";
import { INFO, RETRY, T0, limitBody, ok, rig, type Rig } from "./helpers/gemini-rig.ts";

const BASE = "http://gw.test/gem";
const MODEL = "gemini-4-neon";
const MEDIUM = MODEL + "-medium";
const HIGH = MODEL + "-high";
const OTHER = "gemini-2.5-flash-lite";
const SESSION = "session-synthetic";
const RESET = T0 + 60 * 60_000;
const QUOTA = "\n⚠ You have exhausted your quota on this model.\n";
const iso = (ms: number) => new Date(ms).toISOString();
const line = (msg: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", ...msg });
const end = (id: number) => line({ id, result: { stopReason: "end_turn" } });
const update = (kind: string, extra: Record<string, unknown> = {}) =>
  line({ method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate: kind, ...extra } } });
const chunk = (text: string) => update("agent_message_chunk", { content: { type: "text", text } });
const quota = (reset?: number, model = MODEL) => limitBody(429, "RESOURCE_EXHAUSTED", [
  INFO("QUOTA_EXHAUSTED", { model, ...(reset === undefined ? {} : { quotaResetTimeStamp: iso(reset) }) }),
  RETRY("20s"),
]);

async function setup(r: Rig, lookup: Rig = r, selectedModel = MODEL) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const lookups: URL[] = [];
  const limit = new LimitSnoozer({
    now: () => r.clock,
    caller: { async call(_ep, tool, args) {
      calls.push([tool, args]);
      return tool === "schedule_task" ? { scheduledTaskId: "task-synthetic" } : {};
    } },
  });
  limit.setEndpoint(SESSION, { url: "http://mcp.test/", authorization: "SYNTHETIC_FIXTURE" });
  const quotaLookup = new AgyQuota(BASE, (async (input, init) => {
    const url = new URL(String(input));
    lookups.push(url);
    return lookup.gw.request(url, init);
  }) as typeof fetch);
  const relay = new AcpRelay({ limit, limitInMessage: true, agyQuota: quotaLookup, now: () => r.clock });
  const authId = "ais-agent-run-gateway-auth";
  const request = line({ id: authId, method: "authenticate", params: { methodId: "gateway", _meta: { gateway: { baseUrl: BASE, headers: { Authorization: `Bearer ${r.token}` } } } } });
  const headers = JSON.parse(relay.fromClient(request)!).params._meta.gateway.headers;
  expect(headers[AGY_QUOTA_HEADER]).toMatch(/^[a-f0-9]{32}$/);
  await relay.fromAgent(line({ id: authId, result: {} }));
  relay.fromClient(line({ id: 1, method: "session/new", params: {} }));
  await relay.fromAgent(line({ id: 1, result: { sessionId: SESSION, configOptions: [{ id: "model", category: "model", currentValue: selectedModel }] } }));
  const start = (id: number) => relay.fromClient(line({ id, method: "session/prompt", params: { sessionId: SESSION } }));
  const send = (model = MODEL, thinkingLevel?: "medium" | "high", withReceipt = true) => r.gw.request(`${BASE}/v1beta/models/${model}:${thinkingLevel ? "streamGenerateContent?alt=sse" : "generateContent"}`, {
    method: "POST",
    headers: { ...(withReceipt ? headers : { Authorization: headers.Authorization }), "content-type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: "Synthetic request" }] }],
      ...(thinkingLevel ? { generationConfig: { thinkingConfig: { thinkingLevel } } } : {}),
    }),
  });
  const receipt = (model: string) => r.gw.request(BASE + AGY_QUOTA_PATH + "?model=" + model, { headers });
  const finish = async (id: number) => JSON.parse((await relay.fromAgent(end(id)))[0]!) as { error?: { message: string; data: { code: string; resetAt?: string } } };
  return { relay, limit, calls, lookups, headers, start, send, receipt, finish };
}

describe("agy truncated quota through the Gemini gateway and ACP relay", () => {
  test("the split final notice after tool output recovers the earliest provider reset across replicas and schedules one wake", async () => {
    const storage = new Map<string, unknown>();
    const kv = new HoardKvClient({ baseUrl: "http://kv.test", fetch: (async (input, init) => {
      const key = new URL(String(input)).pathname;
      if (init?.method === "PUT") {
        storage.set(key, JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }
      return storage.has(key) ? Response.json(storage.get(key)) : new Response(null, { status: 404 });
    }) as typeof fetch });
    const state = new GeminiState("a", kv);
    state.noteLiveModels("gem", new Set([MODEL, HIGH]), T0);
    const r = await rig((_c, who) => quota(who === "a" ? RESET + 90_000 : RESET), { extraDeps: { geminiState: state } });
    const lookup = await rig(() => { throw Error("lookup must not call Google"); }, { extraDeps: { store: r.store, geminiState: new GeminiState("b", kv) } });
    const p = await setup(r, lookup, HIGH);
    p.start(2);
    const tool = update("tool_call", { toolCallId: "synthetic-tool" });
    expect(await p.relay.fromAgent(chunk("I will check."))).toEqual([chunk("I will check.")]);
    expect(await p.relay.fromAgent(tool)).toEqual([tool]);
    expect(await p.relay.fromAgent(update("tool_call_update", { toolCallId: "synthetic-tool", status: "completed" }))).toHaveLength(1);
    expect((await p.send(MODEL, "high")).status).toBe(429);
    const generation = r.calls.filter((call) => call.url.includes(":streamGenerateContent"));
    expect(generation).toHaveLength(2);
    expect(generation.every((call) => !call.headers.has(AGY_QUOTA_HEADER) && call.body.includes(HIGH))).toBe(true);
    for (const piece of ["\n⚠ You have ", "exhausted your quota", " on this model.", "\n"]) {
      expect(await p.relay.fromAgent(chunk(piece))).toEqual([]);
    }
    expect((await p.finish(2)).error?.data).toMatchObject({ code: "usage_limit", resetAt: iso(RESET) });
    expect(p.calls).toEqual([
      ["t3_thread_organize", { action: "snooze", snoozedUntil: iso(RESET) }],
      ["schedule_task", expect.objectContaining({ schedule: { type: "once", runAt: iso(RESET + RESUME_DELAY_MS) } })],
    ]);
    expect(p.lookups[0]?.pathname).toBe("/gem" + AGY_QUOTA_PATH);
    r.clock += 1_000;
    p.start(3);
    expect((await p.send(MODEL, "high")).status).toBe(429);
    expect(await p.relay.fromAgent(chunk(QUOTA))).toEqual([]);
    expect((await p.finish(3)).error?.data.resetAt).toBe(iso(RESET));
    expect(p.calls).toHaveLength(2);
  });

  test("a reserve reset wakes once and the next turn streams normally when capacity returns", async () => {
    const r = await rig(() => ok("recovered"), { readingFor: () => ({
      status: "live", capturedAt: iso(r.clock),
      windows: [{ label: "five-hour", model: "Gemini", utilization: r.clock < RESET ? 100 : 10, resetsAt: iso(r.clock < RESET ? RESET : RESET + 60_000) }],
    }) });
    r.state.noteLiveModels("gem", new Set([MODEL, MEDIUM, HIGH]), T0);
    const p = await setup(r, r, MEDIUM);
    p.start(2);
    const response = await p.send(MODEL, "medium");
    expect(response.status).toBe(429);
    const reserveReset = RESET + RESET_SETTLE_BUFFER_SEC * 1000;
    expect(await response.json()).toMatchObject({
      error: { details: expect.arrayContaining([expect.objectContaining({ metadata: expect.objectContaining({ model: MEDIUM }) })]) },
    });
    expect(r.calls).toHaveLength(0);
    expect((await p.receipt(MODEL)).status).toBe(404);
    expect((await p.receipt(HIGH)).status).toBe(404);
    expect(await p.relay.fromAgent(chunk(QUOTA))).toEqual([]);
    expect((await p.finish(2)).error?.data.resetAt).toBe(iso(reserveReset));
    expect(p.lookups.map((url) => url.searchParams.get("model"))).toEqual([MEDIUM]);
    expect(p.calls).toEqual([
      ["t3_thread_organize", { action: "snooze", snoozedUntil: iso(reserveReset) }],
      ["schedule_task", expect.objectContaining({ schedule: { type: "once", runAt: iso(reserveReset + RESUME_DELAY_MS) }, bindToCurrentThread: true })],
    ]);
    r.clock += 1_000;
    p.start(3);
    expect((await p.send(MODEL, "medium")).status).toBe(429);
    expect(await p.relay.fromAgent(chunk(QUOTA))).toEqual([]);
    expect((await p.finish(3)).error?.data.resetAt).toBe(iso(reserveReset));
    r.clock = reserveReset + RESUME_DELAY_MS;
    p.start(4);
    expect((await p.send(MODEL, "medium")).status).toBe(200);
    expect(await p.relay.fromAgent(chunk("Recovered."))).toEqual([chunk("Recovered.")]);
    expect(await p.relay.fromAgent(end(4))).toEqual([end(4)]);
    await p.limit.flush();
    expect(p.calls).toHaveLength(2);
  });

  test.each(["pin", "pool"] as const)("%s keeps the generic 429 reset from the app reserve without verifying a receipt", async (kind) => {
    const later = RESET + 90_000;
    const r = await rig(() => limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { model: MODEL })]), {
      members: ["a"],
      app: { target: kind === "pin" ? { kind, identity: "a" } : { kind }, reservePercent: 80 },
      readingFor: () => ({
        status: "live", capturedAt: iso(T0),
        windows: [
          { label: "five-hour", model: "Gemini", utilization: 95, resetsAt: iso(RESET) },
          { label: "seven-day", model: "Gemini", utilization: 90, resetsAt: iso(later) },
          // With one blocking window missing its reset, preflight lets the provider answer.
          { label: "weekly", model: "Gemini", utilization: 85 },
        ],
      }),
    });
    const p = await setup(r);
    const withoutReceipt = await p.send(MODEL, undefined, false);
    expect(withoutReceipt.status).toBe(429);
    expect(withoutReceipt.headers.get("retry-after")).toBe(String((later - T0) / 1000 + RESET_SETTLE_BUFFER_SEC));
    const body = await withoutReceipt.text();
    expect(body).toContain(iso(later + RESET_SETTLE_BUFFER_SEC * 1000).replace(".000Z", "Z"));
    p.start(2);
    const withReceipt = await p.send();
    expect(withReceipt.status).toBe(429);
    expect(await withReceipt.text()).toBe(body);
    expect(await (await p.receipt(MODEL)).json()).toEqual({ startedAt: T0, resetAt: null });
    expect(await p.relay.fromAgent(chunk(QUOTA))).toEqual([]);
    expect((await p.finish(2)).error?.data.resetAt).toBeUndefined();
    expect(p.calls).toEqual([]);
  });

  test("a missing or unrelated reset gives an honest error after two read-only lookups and no wake", async () => {
    const r = await rig((c) => c.body.includes(OTHER) ? quota(RESET, OTHER) : quota(), { members: ["a"] });
    const p = await setup(r);
    p.start(2);
    expect((await p.send(OTHER)).status).toBe(429);
    expect((await p.send()).status).toBe(429);
    expect(await p.relay.fromAgent(chunk(QUOTA))).toEqual([]);
    const result = await p.finish(2);
    expect(result.error?.message).toContain("Reset time is unavailable.");
    expect(result.error?.data.code).toBe("usage_limit");
    expect(result.error?.data.resetAt).toBeUndefined();
    expect(p.lookups.map((url) => url.searchParams.get("model"))).toEqual([MODEL, MODEL]);
    expect(p.calls).toEqual([]);
  });

  test("quotes, surrounding prose and normal streaming never use the quota lookup", async () => {
    const p = await setup(await rig(() => ok("normal")));
    const pieces = ["Here is a quote:\n", `> ${QUOTA.trim()}\n`, "End of quote."];
    p.start(2);
    for (const piece of pieces) expect(await p.relay.fromAgent(chunk(piece))).toEqual([chunk(piece)]);
    expect(await p.relay.fromAgent(end(2))).toEqual([end(2)]);
    p.start(3);
    expect(await p.relay.fromAgent(chunk("You have exhausted your quota on this model."))).toEqual([chunk("You have exhausted your quota on this model.")]);
    expect(await p.relay.fromAgent(end(3))).toEqual([end(3)]);
    expect(p.lookups).toEqual([]);
    expect(p.calls).toEqual([]);
  });

  test("the receipt requires the app token and relay key, and a later prompt cannot reuse it", async () => {
    const r = await rig(() => quota(RESET), { members: ["a"] });
    const p = await setup(r);
    const url = BASE + AGY_QUOTA_PATH + "?model=" + MODEL;
    p.start(2);
    expect((await p.send()).status).toBe(429);
    expect((await r.gw.request(url, { headers: { [AGY_QUOTA_HEADER]: p.headers[AGY_QUOTA_HEADER] } })).status).toBe(401);
    expect((await r.gw.request(url, { headers: { ...p.headers, [AGY_QUOTA_HEADER]: "0".repeat(32) } })).status).toBe(404);
    expect(await p.relay.fromAgent(chunk("Finished."))).toEqual([chunk("Finished.")]);
    expect(await p.relay.fromAgent(end(2))).toEqual([end(2)]);
    r.clock += 1_000;
    p.start(3);
    await p.relay.fromAgent(chunk(QUOTA));
    expect((await p.finish(3)).error?.data.resetAt).toBeUndefined();
    expect(p.lookups).toHaveLength(2);
    expect(p.calls).toEqual([]);
  });
});
