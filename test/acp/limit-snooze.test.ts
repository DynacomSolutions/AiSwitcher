import { describe, expect, test } from "bun:test";
import { endpointFromEnv, endpointFromServers, IN_TURN_LIMIT_MIN_MS, isLimitFailure, LimitSnoozer, mcpCaller, RESUME_DELAY_MS, RESUME_PROMPT, resetFromRetryDelay, resetFromText, type McpCaller, type McpEndpoint } from "../../src/acp/limit-snooze.ts";
import { AcpRelay, type TurnFailure } from "../../src/acp/relay.ts";

const NOW = Date.parse("2026-11-20T12:00:00Z");
const RESET = "2026-11-20T15:00:00Z";
const EP: McpEndpoint = { url: "http://127.0.0.1:1/mcp", authorization: ["Bear", "er SYNTHETIC"].join("") };
const stdioServer = { name: "t3-code", command: "t3", args: ["acp-mcp-bridge"], env: [{ name: "T3_ACP_MCP_ENDPOINT", value: EP.url }, { name: "T3_ACP_MCP_AUTHORIZATION", value: EP.authorization }] };
const httpServer = { type: "http", name: "t3-code", url: EP.url, headers: [{ name: "Authorization", value: EP.authorization }] };

function setup(opts: { fail?: boolean; subagent?: boolean; delegated?: boolean; now?: () => number } = {}) {
  const calls: Array<[McpEndpoint, string, Record<string, unknown>]> = [];
  const logs: string[] = [];
  const caller: McpCaller = {
    async call(e, tool, args) {
      calls.push([e, tool, args]);
      if (opts.fail) throw new Error("MCP endpoint answered HTTP 500");
      if (tool === "schedule_task") return { scheduledTask: { scheduledTaskId: "task-1", boundThreadId: "thread-1" } };
      if (tool === "t3_thread_read") {
        // A native subagent: made by the provider. A delegated child: made through MCP and named by `delegatedFrom`.
        if (opts.delegated) return { thread: { relationshipToParent: "subagent", creationSource: "mcp", delegatedFrom: { threadId: "parent-1" } } };
        return { thread: { relationshipToParent: opts.subagent ? "subagent" : null, creationSource: opts.subagent ? "provider" : "web" } };
      }
      return {};
    },
  };
  const limit = new LimitSnoozer({ caller, now: opts.now ?? (() => NOW), log: (l) => logs.push(l) });
  return { calls, logs, limit };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

const newSession = (mcpServers: unknown[]) => JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers } });
const newAnswer = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "s1" } });
const prompt = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "hi" }] } });
const endTurn = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
const limited: TurnFailure = { message: `Usage limit reached. Resets at ${RESET}.`, code: "provider.rate_limit", status: 429 };

async function run(r: AcpRelay, id: number, servers: unknown[] = [stdioServer]) {
  r.fromClient(newSession(servers));
  await r.fromAgent(newAnswer);
  r.fromClient(prompt(id));
  return r.fromAgent(endTurn(id));
}
const relayWith = (limit: LimitSnoozer, failure: TurnFailure | "ok" | undefined) => new AcpRelay({ limit, adapter: { turnOutcome: async () => failure } });

describe("endpointFromServers", () => {
  test("stdio bridge env and http headers give the endpoint", () => {
    expect(endpointFromServers([stdioServer])).toEqual(EP);
    expect(endpointFromServers([httpServer])).toEqual(EP);
  });
  test("other servers give nothing", () => {
    expect(endpointFromServers([{ name: "other", url: "http://x", headers: [] }])).toBeUndefined();
    expect(endpointFromServers(undefined)).toBeUndefined();
  });
  test("plain-object headers/env, key/value pairs, httpUrl, and record mcpServers give the endpoint", () => {
    expect(endpointFromServers([{ name: "t3-code", url: EP.url, headers: { Authorization: EP.authorization } }])).toEqual(EP);
    expect(endpointFromServers([{ name: "t3-code", httpUrl: EP.url, headers: [{ key: "Authorization", value: EP.authorization }] }])).toEqual(EP);
    expect(endpointFromServers([{ name: "t3-code", command: "t3", args: ["acp-mcp-bridge"], env: { T3_ACP_MCP_ENDPOINT: EP.url, T3_ACP_MCP_AUTHORIZATION: EP.authorization } }])).toEqual(EP);
    expect(endpointFromServers({ "t3-code": { url: EP.url, headers: { authorization: EP.authorization } } })).toEqual(EP);
  });
  test("endpointFromEnv reads T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION", () => {
    expect(endpointFromEnv({ T3_ACP_MCP_ENDPOINT: EP.url, T3_ACP_MCP_AUTHORIZATION: EP.authorization })).toEqual(EP);
    expect(endpointFromEnv({ T3_ACP_MCP_ENDPOINT: EP.url })).toBeUndefined();
    expect(endpointFromEnv(undefined)).toBeUndefined();
  });
});

describe("resetFromText", () => {
  test("future reset is read, past reset and no reset are not", () => {
    expect(resetFromText(`x Resets at ${RESET}.`, NOW)?.toISOString()).toBe("2026-11-20T15:00:00.000Z");
    expect(resetFromText("Resets at 2026-11-20T11:00:00Z.", NOW)).toBeUndefined();
    expect(resetFromText("limit reached", NOW)).toBeUndefined();
  });
  test("kimi-code 4-day retry notice is detected as a limit failure and parses its reset", () => {
    const now = Date.parse("2026-12-07T00:30:34.000Z");
    const text =
      "Model request failed; retrying (attempt 2)\nin 356471s · rate_limit · 429 · You've hit your usage limit (AIS gateway: no pool member has headroom below the reserve; resets 10:32 ICT Fri 11 Dec, 03:32 GMT Fri 11 Dec). Resets at 2026-12-11T03:31:45.000Z.";
    expect(isLimitFailure({ text })).toBe(true);
    expect(resetFromText(text, now)?.toISOString()).toBe("2026-12-11T03:31:45.000Z");
  });
  test("resetFromRetryDelay parses long kimi-code retry delays when Resets at was clipped", () => {
    const now = Date.parse("2026-12-07T15:26:47.000Z");
    const noticeText =
      "Model request failed; retrying (attempt 2)\nin 302698s · rate_limit · 429 · You've hit your usage limit (AIS gateway: synthetic)…";
    const chunkText =
      "Model request failed; retrying (attempt 2) · in 302698s · rate_limit · 429 · You've hit your usage limit (AIS gateway: synthetic)…";
    const expected = new Date(now + 302698 * 1000).toISOString();
    expect(resetFromRetryDelay(noticeText, now)?.toISOString()).toBe(expected);
    expect(resetFromRetryDelay(chunkText, now)?.toISOString()).toBe(expected);
    expect(resetFromRetryDelay("in 45s · rate_limit · 429 · You've hit your usage limit", now)).toBeUndefined();
    expect(resetFromRetryDelay("in 9999999s · rate_limit · 429 · You've hit your usage limit", now)).toBeUndefined();
    expect(resetFromRetryDelay("immediately · rate_limit · 429 · You've hit your usage limit", now)).toBeUndefined();
  });
});

describe("relay with the limit snooze", () => {
  test("limit failure with a future reset: snooze then one schedule, answer unchanged", async () => {
    const { limit, calls } = setup();
    const out = await run(relayWith(limit, limited), 5);
    expect(JSON.parse(out[0]!).error.message).toContain(`Resets at ${RESET}`);
    await tick();
    expect(calls.map((c) => c[1])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read"]);
    expect(calls[2]![2]).toEqual({ threadId: "thread-1", limit: 1, runLimit: 1, maxCharsPerItem: 1 });
    expect(calls[0]![0]).toEqual(EP);
    expect(calls[0]![2]).toEqual({ action: "snooze", snoozedUntil: "2026-11-20T15:00:00.000Z" });
    expect(calls[1]![2]).toEqual({ prompt: RESUME_PROMPT, schedule: { type: "once", runAt: new Date(Date.parse(RESET) + RESUME_DELAY_MS).toISOString() }, bindToCurrentThread: true, title: "Resume after usage limit" });
  });
  test("a JSON-RPC error with code -32003 and the reset in data also snoozes", async () => {
    const { limit, calls } = setup();
    const r = new AcpRelay({ limit });
    r.fromClient(newSession([httpServer]));
    await r.fromAgent(newAnswer);
    r.fromClient(prompt(6));
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 6, error: { code: -32003, message: "Internal error", data: { details: `Usage limit. Resets at ${RESET}.` } } }));
    await tick();
    expect(calls.length).toBe(3);
  });
  test("no reset, past reset, non-limit failure: no calls", async () => {
    for (const f of [{ message: "Usage limit reached.", status: 429 }, { message: "Too many. Resets at 2026-11-20T11:00:00Z.", status: 429 }, { message: `Bad request. Resets at ${RESET}.`, status: 400, code: "provider.api_error" }]) {
      const { limit, calls } = setup();
      await run(relayWith(limit, f), 5);
      await tick();
      expect(calls.length).toBe(0);
    }
  });
  test("duplicate failure gives one call set", async () => {
    const { limit, calls } = setup();
    const r = relayWith(limit, limited);
    await run(r, 5);
    r.fromClient(prompt(6));
    await r.fromAgent(endTurn(6));
    await tick();
    expect(calls.length).toBe(3);
  });
  test("no MCP server in session/new: no calls, one log line", async () => {
    const { limit, calls, logs } = setup();
    await run(relayWith(limit, limited), 5, []);
    await tick();
    expect(calls.length).toBe(0);
    expect(logs.length).toBe(1);
    expect(logs[0]).not.toContain(EP.url);
  });
  test("MCP errors never change the answer and log one line without the endpoint", async () => {
    const { limit, logs } = setup({ fail: true });
    const out = await run(relayWith(limit, limited), 5);
    expect(JSON.parse(out[0]!).error.data.status).toBe(429);
    await tick();
    expect(logs.length).toBe(1);
    expect(logs[0]).not.toContain(EP.url);
    expect(logs[0]).not.toContain("SYNTHETIC");
  });
});

describe("resume task lifecycle", () => {
  test("a prompt that ends well before the reset deletes the resume task, and a later limit can snooze again", async () => {
    const { limit, calls } = setup();
    const r = relayWith(limit, limited);
    await run(r, 5);
    await tick();
    const ok = new AcpRelay({ limit, adapter: { turnOutcome: async () => "ok" } });
    ok.fromClient(newSession([stdioServer]));
    await ok.fromAgent(newAnswer);
    ok.fromClient(prompt(8));
    await ok.fromAgent(endTurn(8));
    await tick();
    const del = calls.filter((c) => c[1] === "delete_scheduled_task");
    expect(del.length).toBe(1);
    expect(del[0]![2]).toEqual({ scheduledTaskId: "task-1" });
    r.fromClient(prompt(9));
    await r.fromAgent(endTurn(9));
    await tick();
    expect(calls.filter((c) => c[1] === "schedule_task").length).toBe(2);
  });
  test("a prompt that ends well after the resume time deletes nothing", async () => {
    let now = NOW;
    const { limit, calls } = setup({ now: () => now });
    await run(relayWith(limit, limited), 5);
    await tick();
    now = Date.parse(RESET) + RESUME_DELAY_MS + 1;
    limit.onSuccess("s1");
    await tick();
    expect(calls.some((c) => c[1] === "delete_scheduled_task")).toBe(false);
  });
  test("a provider-native subagent thread keeps the snooze and loses the resume task", async () => {
    const { limit, calls, logs } = setup({ subagent: true });
    await run(relayWith(limit, limited), 5);
    await tick();
    expect(calls.map((c) => c[1])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read", "delete_scheduled_task"]);
    expect(logs[0]).toContain("subagent");
  });
  test("a delegated child (relationship subagent, delegatedFrom) keeps both the snooze and its own resume", async () => {
    const { limit, calls, logs } = setup({ delegated: true });
    await run(relayWith(limit, limited), 5);
    await tick();
    expect(calls.map((c) => c[1])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read"]);
    expect(calls[1]![2]).toMatchObject({ bindToCurrentThread: true, schedule: { type: "once", runAt: "2026-11-20T15:00:30.000Z" } });
    expect(logs[0]).toContain("resume scheduled");
  });
  test("a reset more than 8 days away is ignored", () => {
    expect(resetFromText("Resets at 2026-11-28T12:00:01Z.", NOW)).toBeUndefined();
    expect(resetFromText("Resets at 2026-11-28T11:59:59Z.", NOW)).toBeDefined();
  });
});

describe("in-turn limit snooze", () => {
  const failure = { text: `You've hit your usage limit (SYNTHETIC_FIXTURE). Resets at ${RESET}.`, status: 429, code: "provider.rate_limit" };
  test("snoozes and schedules once, and a cancelled end does not delete the resume", async () => {
    const { limit, calls } = setup();
    limit.setEndpoint("s1", EP);
    expect(limit.onInTurnLimit("s1", failure)).toBe(true);
    await tick();
    expect(calls.map((c) => c[1])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read"]);
    expect(calls[0]![2]).toEqual({ action: "snooze", snoozedUntil: "2026-11-20T15:00:00.000Z" });
    expect(limit.onInTurnLimit("s1", failure)).toBe(false); // one snooze per session and reset
    await tick();
    expect(calls.length).toBe(3);
    limit.onSuccess("s1"); // the cancelled turn ends ok: the resume must survive
    await tick();
    expect(calls.some((c) => c[1] === "delete_scheduled_task")).toBe(false);
  });
  test("a provider-native subagent thread keeps the snooze and loses the resume", async () => {
    const { limit, calls, logs } = setup({ subagent: true });
    limit.setEndpoint("s1", EP);
    expect(limit.onInTurnLimit("s1", failure)).toBe(true);
    await tick();
    expect(calls.map((c) => c[1])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read", "delete_scheduled_task"]);
    expect(logs[0]).toContain("subagent");
  });
  test("onInTurnLimit accepts explicit resetAt when trailing Resets at was truncated", async () => {
    const { limit, calls } = setup();
    limit.setEndpoint("s1", EP);
    const resetAt = new Date(Date.parse(RESET));
    expect(limit.onInTurnLimit("s1", { text: "in 10800s · rate_limit · 429 · You've hit your usage limit (SYNTHETIC_FIXTURE)…", resetAt })).toBe(true);
    await tick();
    expect(calls.map((c) => c[1])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read"]);
    expect(calls[0]![2]).toEqual({ action: "snooze", snoozedUntil: "2026-11-20T15:00:00.000Z" });
  });
  test("no reset, a non-limit failure, or no endpoint: nothing happens", async () => {
    const { limit, calls } = setup();
    limit.setEndpoint("s1", EP);
    expect(limit.onInTurnLimit("s1", { text: "Usage limit reached.", status: 429 })).toBe(false);
    expect(limit.onInTurnLimit("s1", { text: `Bad request. Resets at ${RESET}.`, status: 400, code: "provider.api_error" })).toBe(false);
    await tick();
    expect(calls.length).toBe(0);
    const other = setup();
    expect(other.limit.onInTurnLimit("s1", failure)).toBe(false); // no endpoint known
    await tick();
    expect(other.calls.length).toBe(0);
  });
  test("onInTurnLimit rejects resetAt and text resets at or below IN_TURN_LIMIT_MIN_MS", async () => {
    const { limit, calls } = setup();
    limit.setEndpoint("s1", EP);
    const exactBoundary = new Date(NOW + IN_TURN_LIMIT_MIN_MS);
    expect(limit.onInTurnLimit("s1", { text: "in 120s · rate_limit · 429 · You've hit your usage limit (SYNTHETIC_FIXTURE)…", resetAt: exactBoundary })).toBe(false);
    expect(limit.onInTurnLimit("s1", { text: "in 45s · rate_limit · 429 · You've hit your usage limit (SYNTHETIC_FIXTURE)…", resetAt: new Date(NOW + 45_000) })).toBe(false);
    expect(limit.onInTurnLimit("s1", { text: `You've hit your usage limit (SYNTHETIC_FIXTURE). Resets at ${exactBoundary.toISOString()}.`, status: 429 })).toBe(false);
    await tick();
    expect(calls.length).toBe(0);
    expect(limit.onInTurnLimit("s1", { text: "in 121s · rate_limit · 429 · You've hit your usage limit (SYNTHETIC_FIXTURE)…", resetAt: new Date(NOW + IN_TURN_LIMIT_MIN_MS + 1) })).toBe(true);
    await tick();
    expect(calls.filter((c) => c[1] === "t3_thread_organize").length).toBe(1);
  });
  test("advancing clock: repeated truncated retry delays and exact turn-end reset do not double-snooze", async () => {
    let now = Date.parse("2026-12-07T15:26:47.553Z");
    const { limit, calls } = setup({ now: () => now });
    limit.setEndpoint("s1", EP);
    const makeTruncated = (secs: number) =>
      `in ${secs}s · rate_limit · 429 · You've hit your usage limit (SYNTHETIC_FIXTURE)…`;
    const firstText = makeTruncated(302698);
    expect(limit.onInTurnLimit("s1", { text: firstText, resetAt: resetFromRetryDelay(firstText, now) })).toBe(true);
    now += 1;
    expect(limit.onInTurnLimit("s1", { text: firstText, resetAt: resetFromRetryDelay(firstText, now) })).toBe(false);
    now += 5_300;
    const secondText = makeTruncated(302693);
    expect(limit.onInTurnLimit("s1", { text: secondText, resetAt: resetFromRetryDelay(secondText, now) })).toBe(false);
    now += 2_000;
    limit.onFailure("s1", { text: "You've hit your usage limit (SYNTHETIC_FIXTURE). Resets at 2026-12-11T03:31:45.000Z.", status: 429, code: "provider.rate_limit" });
    await tick();
    expect(calls.filter((c) => c[1] === "t3_thread_organize").length).toBe(1);
    expect(calls.filter((c) => c[1] === "schedule_task").length).toBe(1);
  });
  test("advancing clock: genuine later reset after earlier snooze passes or after onSuccess snoozes again", async () => {
    let now = Date.parse("2026-12-07T15:26:47.553Z");
    const { limit, calls } = setup({ now: () => now });
    limit.setEndpoint("s1", EP);
    const firstText = "in 302698s · rate_limit · 429 · You've hit your usage limit (SYNTHETIC_FIXTURE)…";
    expect(limit.onInTurnLimit("s1", { text: firstText, resetAt: resetFromRetryDelay(firstText, now) })).toBe(true);
    await tick();
    expect(calls.filter((c) => c[1] === "schedule_task").length).toBe(1);
    // Advance past the first reset (2026-12-11T03:31:45.553Z) and hit a new limit.
    now = Date.parse("2026-12-11T03:32:20.000Z");
    const secondReset = "2026-12-11T08:32:20.000Z";
    expect(limit.onInTurnLimit("s1", { text: `You've hit your usage limit (SYNTHETIC_FIXTURE). Resets at ${secondReset}.`, status: 429 })).toBe(true);
    await tick();
    expect(calls.filter((c) => c[1] === "t3_thread_organize").length).toBe(2);
    expect(calls.filter((c) => c[1] === "schedule_task").length).toBe(2);

    // An onFailure snooze cleared by onSuccess before its reset allows snoozing again cleanly.
    let now2 = NOW;
    const second = setup({ now: () => now2 });
    second.limit.setEndpoint("s1", EP);
    second.limit.onFailure("s1", { text: `You've hit your usage limit (SYNTHETIC_FIXTURE). Resets at ${RESET}.`, status: 429 });
    await tick();
    expect(second.calls.filter((c) => c[1] === "schedule_task").length).toBe(1);
    now2 += 5 * 60_000;
    second.limit.onSuccess("s1");
    await tick();
    expect(second.calls.filter((c) => c[1] === "delete_scheduled_task").length).toBe(1);
    now2 += 60_000;
    second.limit.onFailure("s1", { text: `You've hit your usage limit (SYNTHETIC_FIXTURE). Resets at ${RESET}.`, status: 429 });
    await tick();
    expect(second.calls.filter((c) => c[1] === "t3_thread_organize").length).toBe(2);
    expect(second.calls.filter((c) => c[1] === "schedule_task").length).toBe(2);
  });
});

describe("native Grok limit notification", () => {
  const complete = (stopReason: string, agentResult?: unknown) => JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/session/prompt_complete", params: { sessionId: "s1", stopReason, agentResult } });
  test("rate_limit with the reset in agentResult snoozes", async () => {
    const { limit, calls } = setup();
    const r = new AcpRelay({ limit });
    r.fromClient(newSession([stdioServer]));
    await r.fromAgent(newAnswer);
    const out = await r.fromAgent(complete("rate_limit", `You've hit your usage limit. Resets at ${RESET}.`));
    expect(out.length).toBe(1);
    await tick();
    expect(calls.map((c) => c[1]).slice(0, 2)).toEqual(["t3_thread_organize", "schedule_task"]);
  });
  test("rate_limit with the reset only in an earlier message chunk snoozes", async () => {
    const { limit, calls } = setup();
    const r = new AcpRelay({ limit });
    r.fromClient(newSession([stdioServer]));
    await r.fromAgent(newAnswer);
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Limit. Resets at ${RESET}.` } } } }));
    await r.fromAgent(complete("rate_limit"));
    await tick();
    expect(calls.length).toBeGreaterThan(1);
  });
  test("rate_limit with no reset text does nothing", async () => {
    const { limit, calls } = setup();
    const r = new AcpRelay({ limit });
    r.fromClient(newSession([stdioServer]));
    await r.fromAgent(newAnswer);
    await r.fromAgent(complete("rate_limit"));
    await tick();
    expect(calls.length).toBe(0);
  });
});

describe("idle permission answer", () => {
  const perm = JSON.stringify({ jsonrpc: "2.0", id: "p1", method: "session/request_permission", params: { sessionId: "s1", options: [{ optionId: "a", kind: "allow_once" }] } });
  test("off: the request reaches the client unchanged and the relay sends nothing", async () => {
    const sent: string[] = [];
    const r = new AcpRelay({ toAgent: (l) => sent.push(l), answerIdlePermissions: false });
    expect(await r.fromAgent(perm)).toEqual([perm]);
    expect(sent).toEqual([]);
  });
  test("on (default): the relay answers it itself", async () => {
    const sent: string[] = [];
    const r = new AcpRelay({ toAgent: (l) => sent.push(l) });
    expect(await r.fromAgent(perm)).toEqual([]);
    expect(sent.length).toBe(1);
  });
});

describe("mcpCaller", () => {
  test("initialize, initialized, tools/call with the session header and authorization", async () => {
    const seen: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = [];
    const f = async (_u: string, init: { headers: Record<string, string>; body: string }) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      seen.push({ body, headers: init.headers });
      if (body.id === undefined) return new Response("", { status: 202 });
      return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} })}\n\n`, { headers: { "content-type": "text/event-stream", "mcp-session-id": "m1" } });
    };
    await mcpCaller(f as never).call(EP, "schedule_task", { a: 1 });
    expect(seen.map((s) => s.body.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(seen[2]!.headers["mcp-session-id"]).toBe("m1");
    expect(seen[2]!.headers.authorization).toBe(EP.authorization);
    expect(seen[2]!.body.params).toEqual({ name: "schedule_task", arguments: { a: 1 } });
  });
  test("a tool error result throws", async () => {
    const f = async (_u: string, init: { body: string }) => {
      const b = JSON.parse(init.body) as { id?: number; method: string };
      return b.id === undefined ? new Response("", { status: 202 }) : Response.json({ jsonrpc: "2.0", id: b.id, result: b.method === "tools/call" ? { isError: true } : {} });
    };
    await expect(mcpCaller(f as never).call(EP, "t", {})).rejects.toThrow("tool t");
  });
  test("deferred tool falls back to tool_call on JSON-RPC unknown-tool error or isError text", async () => {
    for (const mode of ["rpc", "isError"] as const) {
      const toolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
      const f = async (_u: string, init: { body: string }) => {
        const b = JSON.parse(init.body) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
        if (b.id === undefined) return new Response("", { status: 202 });
        if (b.method === "initialize") return Response.json({ jsonrpc: "2.0", id: b.id, result: {} }, { headers: { "mcp-session-id": "m2" } });
        if (b.method === "tools/call") {
          toolCalls.push({ name: b.params!.name!, arguments: b.params!.arguments! });
          if (b.params?.name === "schedule_task") {
            return mode === "rpc"
              ? Response.json({ jsonrpc: "2.0", id: b.id, error: { code: -32602, message: "Unknown tool: schedule_task" } })
              : Response.json({ jsonrpc: "2.0", id: b.id, result: { isError: true, content: [{ type: "text", text: "Unknown tool: schedule_task; use tool_call" }] } });
          }
          if (b.params?.name === "tool_call") {
            return Response.json({ jsonrpc: "2.0", id: b.id, result: { content: [{ type: "text", text: JSON.stringify({ result: { scheduledTask: { scheduledTaskId: "task-9", boundThreadId: "thread-9" } } }) }] } });
          }
        }
        return Response.json({ jsonrpc: "2.0", id: b.id, result: {} });
      };
      const data = await mcpCaller(f as never).call(EP, "schedule_task", { schedule: { type: "once", runAt: RESET } });
      expect(toolCalls).toEqual([
        { name: "schedule_task", arguments: { schedule: { type: "once", runAt: RESET } } },
        { name: "tool_call", arguments: { name: "schedule_task", arguments: { schedule: { type: "once", runAt: RESET } } } },
      ]);
      expect(data).toEqual({ result: { scheduledTask: { scheduledTaskId: "task-9", boundThreadId: "thread-9" } } });
    }
  });
  test("tool error details and logs never leak endpoint URLs or bearer tokens", async () => {
    const secret = ["Bear", "er SYNTHETIC_FIXTURE_TOKEN_123456"].join("");
    const logs: string[] = [];
    const f = async (_u: string, init: { body: string }) => {
      const b = JSON.parse(init.body) as { id?: number; method: string };
      if (b.id === undefined) return new Response("", { status: 202 });
      if (b.method === "tools/call") {
        return Response.json({ jsonrpc: "2.0", id: b.id, result: { isError: true, content: [{ type: "text", text: `Failed at ${EP.url} with ${secret}` }] } });
      }
      return Response.json({ jsonrpc: "2.0", id: b.id, result: {} });
    };
    const limit = new LimitSnoozer({
      caller: mcpCaller(f as never),
      now: () => NOW,
      log: (l) => logs.push(l),
      env: { T3_ACP_MCP_ENDPOINT: EP.url, T3_ACP_MCP_AUTHORIZATION: secret },
    });
    expect(limit.onInTurnLimit("s-env", { text: `You've hit your weekly limit (SYNTHETIC_FIXTURE). Resets at ${RESET}.`, status: 429 })).toBe(true);
    await limit.flushSession("s-env");
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain("t3_thread_organize");
    expect(logs[0]).not.toContain(EP.url);
    expect(logs[0]).not.toContain("SYNTHETIC_FIXTURE_TOKEN_123456");
  });
  test("OrchestratorMcpFailure error details are not truncated in logs and expose the extracted failure reason", async () => {
    const logs: string[] = [];
    const payload = JSON.stringify({
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "Thread mcp:launch:SYNTHETIC_FIXTURE_THREAD has a queued run and cannot be snoozed.",
    });
    const f = async (_u: string, init: { body: string }) => {
      const b = JSON.parse(init.body) as { id?: number; method: string };
      if (b.id === undefined) return new Response("", { status: 202 });
      if (b.method === "tools/call") {
        return Response.json({ jsonrpc: "2.0", id: b.id, result: { isError: true, content: [{ type: "text", text: payload }] } });
      }
      return Response.json({ jsonrpc: "2.0", id: b.id, result: {} });
    };
    const limit = new LimitSnoozer({
      caller: mcpCaller(f as never),
      now: () => NOW,
      log: (l) => logs.push(l),
    });
    limit.setEndpoint("s-queued", EP);
    expect(limit.onInTurnLimit("s-queued", { text: `You've hit your weekly limit (SYNTHETIC_FIXTURE). Resets at ${RESET}.`, status: 429 })).toBe(true);
    await limit.flushSession("s-queued");
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain("acp-relay: snooze failed (t3_thread_organize):");
    expect(logs[0]).toContain("OrchestratorMcpFailure");
    expect(logs[0]).toContain("has a queued run and cannot be snoozed.");
    expect(limit.lastSnoozeOutcome("s-queued")).toEqual({
      status: "failed",
      reason: "Thread mcp:launch:SYNTHETIC_FIXTURE_THREAD has a queued run and cannot be snoozed",
    });
  });
});

describe("LimitSnoozer flush and env fallback", () => {
  test("env fallback resolves endpoint without session setup, and flushSession awaits slow calls", async () => {
    const calls: Array<[McpEndpoint, string, Record<string, unknown>]> = [];
    const caller: McpCaller = {
      async call(e, tool, args) {
        await new Promise((r) => setTimeout(r, 30));
        calls.push([e, tool, args]);
        if (tool === "schedule_task") return { scheduledTask: { scheduledTaskId: "task-1", boundThreadId: "thread-1" } };
        return {};
      },
    };
    const limit = new LimitSnoozer({ caller, now: () => NOW, env: { T3_ACP_MCP_ENDPOINT: EP.url, T3_ACP_MCP_AUTHORIZATION: EP.authorization } });
    expect(limit.onInTurnLimit("s-unregistered", { text: `You've hit your weekly limit. Resets at ${RESET}.`, status: 429 })).toBe(true);
    expect(calls.length).toBe(0);
    await limit.flushSession("s-unregistered");
    expect(calls.map((c) => c[1])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read"]);
    expect(calls[0]![0]).toEqual(EP);
    expect(calls[1]![2]).toMatchObject({ schedule: { type: "once", runAt: "2026-11-20T15:00:30.000Z" }, bindToCurrentThread: true });
  });
  test("flushSession respects bounded timeout when MCP hangs", async () => {
    const caller: McpCaller = { call: () => new Promise(() => {}) };
    const limit = new LimitSnoozer({ caller, now: () => NOW, flushTimeoutMs: 40 });
    limit.setEndpoint("s1", EP);
    expect(limit.onInTurnLimit("s1", { text: `You've hit your weekly limit. Resets at ${RESET}.`, status: 429 })).toBe(true);
    const t0 = Date.now();
    await limit.flushSession("s1");
    expect(Date.now() - t0).toBeLessThan(500);
  });
  test("failed t3_thread_organize clears activeSnooze so a retry can succeed", async () => {
    let failFirst = true;
    const calls: string[] = [];
    const logs: string[] = [];
    const caller: McpCaller = {
      async call(_e, tool) {
        calls.push(tool);
        if (failFirst) {
          failFirst = false;
          throw new Error("MCP endpoint answered HTTP 503");
        }
        return tool === "schedule_task" ? { scheduledTask: { scheduledTaskId: "task-1", boundThreadId: "thread-1" } } : {};
      },
    };
    const limit = new LimitSnoozer({ caller, now: () => NOW, log: (l) => logs.push(l) });
    limit.setEndpoint("s1", EP);
    expect(limit.onInTurnLimit("s1", { text: `You've hit your weekly limit. Resets at ${RESET}.`, status: 429 })).toBe(true);
    await limit.flushSession("s1");
    expect(logs[0]).toContain("t3_thread_organize");
    expect(limit.onInTurnLimit("s1", { text: `You've hit your weekly limit. Resets at ${RESET}.`, status: 429 })).toBe(true);
    await limit.flushSession("s1");
    expect(calls).toEqual(["t3_thread_organize", "t3_thread_organize", "schedule_task", "t3_thread_read"]);
  });
});
