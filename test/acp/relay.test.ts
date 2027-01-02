import { describe, expect, test } from "bun:test";
import { AcpRelay, AUTO_ANSWER_MS, DEFAULT_LOOPBACK_RETRY_DELAYS_MS, DEFAULT_SESSION_RESUME_TIMEOUT_MS, DEFAULT_TURN_BUSY_RETRY_DELAYS_MS, extractTurnFailedNotice, formatElapsed, isLoopbackEconnrefused, mayBeInvalidArgMessage, mayBeLimitMessage, mayBeNetworkIssueMessage, mayBeTurnFailedMessage, BUSY_TURN_NOTICE, describeError, EMPTY_TURN_NOTICE, ERROR_SOURCE, failureMessage, inTurnLimitNotice, isGenericMidstreamInvalidArgument, isInvalidArgWarningLine, isNetworkIssueWarningLine, isPendingSessionId, isTransientNetworkIssueError, isTurnAgentBusyError, limitTextAtEnd, MAX_MIDSTREAM_INVALID_ARGUMENT_RETRIES, SESSION_RESUME_ERROR_CODE, TURN_FAILED_CODE, TURN_FAILED_HOLD_MAX, type TurnFailure, type TurnOutcome } from "../../src/acp/relay.ts";
import { LineSplitter } from "../../src/acp/relay-process.ts";
import { LimitSnoozer, mcpCaller, type McpCaller, type McpEndpoint } from "../../src/acp/limit-snooze.ts";
import { limitMessage } from "../../src/gateway/native-limit.ts";

const prompt = (id: number | string, sessionId = "s1") => JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "SYNTHETIC_FIXTURE prompt" }] } });
const update = (kind: string, sessionId = "s1") => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: kind, content: { type: "text", text: "x" } } } });
const endTurn = (id: number | string, stopReason = "end_turn") => JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason } });
const failed: TurnFailure = { message: "Invalid request Error", code: "provider.api_error", status: 400, retryable: false };

function relay(failure?: TurnOutcome | (() => Promise<TurnOutcome>)) {
  const asked: Array<[string, unknown]> = [];
  const logs: string[] = [];
  let marks = 0;
  const r = new AcpRelay({
    log: (l) => logs.push(l),
    adapter: {
      promptStarting: (sessionId: string) => `${sessionId}#${++marks}`,
      turnOutcome: async (sessionId: string, mark: unknown) => {
        asked.push([sessionId, mark]);
        return typeof failure === "function" ? failure() : failure;
      },
    },
  });
  return { r, asked, logs };
}

describe("a turn the agent says ended normally", () => {
  test("a failed turn answered end_turn becomes a JSON-RPC error with the reason", async () => {
    const { r, asked, logs } = relay(failed);
    r.fromClient(prompt(7));
    const out = await r.fromAgent(endTurn(7));
    expect(out.length).toBe(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: { code: TURN_FAILED_CODE, message: "Turn failed: Invalid request Error (HTTP 400, provider.api_error)", data: { source: ERROR_SOURCE, code: "provider.api_error", status: 400, retryable: false } },
    });
    expect(asked).toEqual([["s1", "s1#1"]]); // the mark taken before the prompt went to the agent
    expect(logs).toEqual(["acp-relay: failed turn reported as an error (provider.api_error, HTTP 400)"]);
  });

  test("a failed turn is an error even when the agent sent output first", async () => {
    const { r } = relay(failed);
    r.fromClient(prompt(1));
    expect(await r.fromAgent(update("agent_thought_chunk"))).toEqual([update("agent_thought_chunk")]);
    expect(JSON.parse((await r.fromAgent(endTurn(1)))[0]!).error.code).toBe(TURN_FAILED_CODE);
  });

  test("a good turn passes unchanged, byte for byte", async () => {
    const { r, logs } = relay(undefined);
    r.fromClient(prompt(1));
    const chunk = update("agent_message_chunk");
    expect(await r.fromAgent(chunk)).toEqual([chunk]);
    const spaced = '{"jsonrpc":"2.0",  "id":1,"result":{"stopReason":"end_turn","usage":{"x":1}}}';
    expect(await r.fromAgent(spaced)).toEqual([spaced]);
    expect(logs).toEqual([]);
  });

  test("a turn the agent's records say ended well never gets a notice, with or without output", async () => {
    const { r, logs } = relay("ok");
    r.fromClient(prompt(1));
    expect(await r.fromAgent(endTurn(1))).toEqual([endTurn(1)]); // for example a command that prints nothing
    r.fromClient(prompt(2));
    await r.fromAgent(update("agent_message_chunk"));
    expect(await r.fromAgent(endTurn(2))).toEqual([endTurn(2)]);
    expect(logs).toEqual([]);
  });

  test("a turn with no output, when nothing is known about its end, gets a notice before its answer", async () => {
    const { r } = relay(undefined);
    r.fromClient(prompt("p-1", "s9"));
    await r.fromAgent(update("usage_update", "s9")); // not output
    await r.fromAgent(update("agent_message_chunk", "other-session"));
    const out = await r.fromAgent(endTurn("p-1"));
    expect(out.length).toBe(2);
    expect(JSON.parse(out[0]!)).toEqual({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s9", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: EMPTY_TURN_NOTICE } } } });
    expect(out[1]).toBe(endTurn("p-1"));
  });

  test("an agent with no adapter gets the notice rule only", async () => {
    const r = new AcpRelay();
    r.fromClient(prompt(1));
    expect((await r.fromAgent(endTurn(1))).length).toBe(2);
    r.fromClient(prompt(2));
    await r.fromAgent(update("tool_call"));
    expect(await r.fromAgent(endTurn(2))).toEqual([endTurn(2)]);
  });

  test("an adapter that throws never breaks the turn", async () => {
    const { r } = relay(async () => {
      throw new Error("log unreadable");
    });
    r.fromClient(prompt(1));
    await r.fromAgent(update("agent_message_chunk"));
    expect(await r.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    const broken = new AcpRelay({
      adapter: {
        promptStarting: () => {
          throw new Error("no log");
        },
        turnOutcome: async (_s: string, mark: unknown) => (mark === undefined ? failed : "ok"),
      },
    });
    broken.fromClient(prompt(2));
    expect(JSON.parse((await broken.fromAgent(endTurn(2)))[0]!).error.code).toBe(TURN_FAILED_CODE);
  });

  test("other stop reasons pass unchanged and the adapter is not asked", async () => {
    for (const reason of ["cancelled", "max_tokens", "refusal", "max_turn_requests"]) {
      const { r, asked } = relay(failed);
      r.fromClient(prompt(1));
      expect(await r.fromAgent(endTurn(1, reason))).toEqual([endTurn(1, reason)]);
      expect(asked).toEqual([]);
    }
  });
});

describe("a turn the agent answers with an error", () => {
  const rpcError = (error: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, error });

  test("a generic message is replaced by the detail in data", async () => {
    const { r, asked } = relay(failed);
    r.fromClient(prompt(1));
    const out = await r.fromAgent(rpcError({ code: -32603, message: "Internal error", data: { details: "API error (status 429): rate limit reached" } }));
    expect(JSON.parse(out[0]!)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "API error (status 429): rate limit reached", data: { details: "API error (status 429): rate limit reached" } } });
    expect(asked).toEqual([]);
  });

  test("describeError: where the detail is read from, and when nothing changes", () => {
    expect(describeError({ code: -32603, message: "Internal error", data: "upstream said no" })?.message).toBe("upstream said no");
    expect(describeError({ code: -32603, message: "Internal error", data: { error: { message: "nested reason" } } })?.message).toBe("nested reason");
    expect(describeError({ code: -32000, message: "Authentication required", data: { message: "run login" } })?.message).toBe("Authentication required: run login");
    expect(describeError({ code: -32603, message: "Provider failed: bad key", data: { details: "bad key" } })).toBeUndefined();
    expect(describeError({ code: -32603, message: "Internal error" })).toBeUndefined();
    expect(describeError({ code: -32603, message: "Internal error", data: { status: 500 } })).toBeUndefined();
    expect(describeError("nope")).toBeUndefined();
  });

  test("an error with nothing to add passes unchanged", async () => {
    const { r } = relay(failed);
    r.fromClient(prompt(1));
    const line = rpcError({ code: -32602, message: "Invalid params" });
    expect(await r.fromAgent(line)).toEqual([line]);
  });

  test("secrets in a reason never reach the client, and a long reason is cut", () => {
    const m = describeError({ code: -32603, message: "Internal error", data: `bad key sk-SYNTHETIC_FIXTURE_0123456789abcdef ${"word ".repeat(300)}` })?.message as string;
    expect(m.startsWith("bad key [redacted] word")).toBe(true);
    expect(m.length).toBe(500);
    expect(failureMessage({ message: "Bearer SYNTHETIC_FIXTURE.tok-en refused", retryable: true })).toBe("Turn failed: Bearer [redacted] refused (the agent's retries ran out)");
    expect(failureMessage({ message: "Request timed out" })).toBe("Turn failed: Request timed out");
  });
});

describe("everything else", () => {
  test("lines that are not answers to a prompt pass unchanged", async () => {
    const { r, asked } = relay(failed);
    const before = '{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}';
    expect(await r.fromAgent(before)).toEqual([before]); // no prompt seen yet
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x" } }));
    r.fromClient(prompt(2));
    for (const line of [
      '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"s1"}}',
      '{"jsonrpc":"2.0","id":2,"method":"session/request_permission","params":{"sessionId":"s1"}}', // the agent's own request with the same id
      "not json at all",
      "[1,2]",
      "",
    ]) {
      expect(await r.fromAgent(line)).toEqual([line]);
    }
    expect(asked).toEqual([]);
    expect(JSON.parse((await r.fromAgent(endTurn(2)))[0]!).error.code).toBe(TURN_FAILED_CODE);
    // the prompt is answered once: a second answer with the same id is not a prompt answer
    expect(await r.fromAgent(endTurn(2))).toEqual([endTurn(2)]);
  });

  test("number and string ids are different requests", async () => {
    const { r } = relay(failed);
    r.fromClient(prompt("1"));
    expect(await r.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    expect(JSON.parse((await r.fromAgent(endTurn("1")))[0]!).error).toBeDefined();
  });

  test("output is counted per session", async () => {
    const { r } = relay(undefined);
    r.fromClient(prompt(1, "a"));
    r.fromClient(prompt(2, "b"));
    await r.fromAgent(update("agent_message_chunk", "b"));
    expect((await r.fromAgent(endTurn(1))).length).toBe(2); // session a had no output
    expect(await r.fromAgent(endTurn(2))).toEqual([endTurn(2)]);
  });

  test("two prompts in flight in one session: output after the first counts for it", async () => {
    const { r } = relay(undefined);
    r.fromClient(prompt(1));
    r.fromClient(prompt(2)); // a queued message, before the first had any output
    await r.fromAgent(update("agent_message_chunk"));
    expect(await r.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    const out2 = await r.fromAgent(endTurn(2));
    expect(out2).toHaveLength(2);
    expect(JSON.parse(out2[0]!).method).toBe("_ais/steer_receipt");
    expect(out2[1]).toBe(endTurn(2));
    // output of an earlier turn does not count for a later one
    r.fromClient(prompt(3));
    expect((await r.fromAgent(endTurn(3))).length).toBe(2);
  });

  test("a client line that is not a prompt is ignored", () => {
    const { r } = relay(failed);
    r.fromClient('{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"s1"}}');
    r.fromClient('broken "session/prompt" {');
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", method: "session/prompt", params: { sessionId: "s1" } })); // no id
  });
});

describe("LineSplitter", () => {
  test("keeps the bytes of each line across chunks", () => {
    const s = new LineSplitter();
    const text = (bufs: Buffer[]) => bufs.map((b) => b.toString("utf8"));
    expect(text(s.push(Buffer.from('{"a":1}\n{"b"')))).toEqual(['{"a":1}']);
    expect(text(s.push(Buffer.from(":")))).toEqual([]);
    const euro = Buffer.from("2€}\n\nlast");
    expect(text(s.push(euro.subarray(0, 2)))).toEqual([]); // cut inside a multi-byte character
    expect(text(s.push(euro.subarray(2)))).toEqual(['{"b":2€}', ""]);
    expect(s.rest().toString()).toBe("last");
    expect(s.rest().length).toBe(0);
  });
});

const OPTIONS = [
  { optionId: "approve", name: "Approve once", kind: "allow_once" },
  { optionId: "approve_for_session", name: "Approve for this session", kind: "allow_always" },
  { optionId: "reject", name: "Reject", kind: "reject_once" },
];
const askPermission = (id: number | string, sessionId = "s1") =>
  JSON.stringify({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId, options: OPTIONS, toolCall: { toolCallId: `t${id}`, title: "mcp__t3-code__delegate_task" } } });
const answer = (id: number | string, optionId?: string) =>
  JSON.stringify({ jsonrpc: "2.0", id, result: { outcome: optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId } } });

function permissionRelay() {
  const toAgent: string[] = [];
  const logs: string[] = [];
  let clock = 1_000;
  const r = new AcpRelay({ log: (l) => logs.push(l), toAgent: (l) => toAgent.push(l), now: () => clock });
  return { r, toAgent, logs, tick: (ms: number) => (clock += ms) };
}

describe("permission requests (fake rejections, 18 Nov 2026)", () => {
  test("regression: a turn the agent started itself asks permission; the client never gets it and it is never a rejection", async () => {
    const { r, toAgent, logs } = permissionRelay();
    // A finished background task woke the agent: no prompt is open. T3 Code would select the reject option.
    expect(await r.fromAgent(askPermission(40))).toEqual([]);
    expect(toAgent.map((l) => JSON.parse(l))).toEqual([{ jsonrpc: "2.0", id: 40, result: { outcome: { outcome: "cancelled" } } }]);
    expect(JSON.stringify(toAgent)).not.toContain("reject");
    expect(logs).toEqual(["acp-relay: permission asked with no prompt open, nobody can answer: cancelled"]);
  });

  test("a session whose client approves at once (full access) is approved the same way with no prompt open", async () => {
    const { r, toAgent, tick } = permissionRelay();
    r.fromClient(prompt(1));
    expect(await r.fromAgent(askPermission(10))).toEqual([askPermission(10)]); // inside a run: to the client
    tick(12);
    r.fromClient(answer(10, "approve"));
    await r.fromAgent(update("agent_message_chunk"));
    await r.fromAgent(endTurn(1));
    expect(await r.fromAgent(askPermission(11))).toEqual([]);
    expect(JSON.parse(toAgent[0]!)).toEqual({ jsonrpc: "2.0", id: 11, result: { outcome: { outcome: "selected", optionId: "approve" } } });
  });

  test("the same kind is chosen: a client that approves for the session at once gets that option", async () => {
    const { r, toAgent } = permissionRelay();
    r.fromClient(prompt(1));
    await r.fromAgent(askPermission(10));
    r.fromClient(answer(10, "approve_for_session"));
    await r.fromAgent(endTurn(1));
    await r.fromAgent(askPermission(11));
    expect(JSON.parse(toAgent[0]!).result.outcome.optionId).toBe("approve_for_session");
  });

  test("an approval a person gave (slower than AUTO_ANSWER_MS) is never repeated without them", async () => {
    const { r, toAgent, tick } = permissionRelay();
    r.fromClient(prompt(1));
    await r.fromAgent(askPermission(10));
    tick(AUTO_ANSWER_MS + 1);
    r.fromClient(answer(10, "approve"));
    await r.fromAgent(endTurn(1));
    await r.fromAgent(askPermission(11));
    expect(JSON.parse(toAgent[0]!).result.outcome).toEqual({ outcome: "cancelled" });
  });

  test("a client that rejected or cancelled the last request is not taken as approving", async () => {
    for (const last of ["reject", undefined]) {
      const { r, toAgent } = permissionRelay();
      r.fromClient(prompt(1));
      await r.fromAgent(askPermission(10));
      r.fromClient(answer(10, "approve"));
      await r.fromAgent(askPermission(12));
      r.fromClient(answer(12, last));
      await r.fromAgent(endTurn(1));
      await r.fromAgent(askPermission(11));
      expect(JSON.parse(toAgent[0]!).result.outcome).toEqual({ outcome: "cancelled" });
    }
  });

  test("auto-approval is per session", async () => {
    const { r, toAgent } = permissionRelay();
    r.fromClient(prompt(1, "a"));
    await r.fromAgent(askPermission(10, "a"));
    r.fromClient(answer(10, "approve"));
    await r.fromAgent(endTurn(1));
    await r.fromAgent(askPermission(11, "b"));
    expect(JSON.parse(toAgent[0]!).result.outcome).toEqual({ outcome: "cancelled" });
  });

  test("without a way to answer the agent, the request goes to the client as before", async () => {
    const r = new AcpRelay({});
    expect(await r.fromAgent(askPermission(5))).toEqual([askPermission(5)]);
  });
});

describe("a turn the agent started itself", () => {
  test("output with no prompt open makes the next empty answer say the agent is busy", async () => {
    const { r, logs } = permissionRelay();
    expect(await r.fromAgent(update("tool_call"))).toEqual([update("tool_call")]); // passed unchanged
    r.fromClient(prompt(1));
    const out = await r.fromAgent(endTurn(1)); // the agent queued the message and answered at once
    expect(JSON.parse(out[0]!).params.update.content.text).toBe(BUSY_TURN_NOTICE);
    expect(out[1]).toBe(endTurn(1));
    expect(logs).toContain("acp-relay: empty turn while the agent is busy on its own, notice added");
  });

  test("a prompt with output ends the busy state", async () => {
    const { r } = permissionRelay();
    await r.fromAgent(update("tool_call"));
    r.fromClient(prompt(1));
    await r.fromAgent(update("agent_message_chunk"));
    expect(await r.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    r.fromClient(prompt(2));
    expect(JSON.parse((await r.fromAgent(endTurn(2)))[0]!).params.update.content.text).toBe(EMPTY_TURN_NOTICE);
  });
});

describe("in-turn limit watch", () => {
  const NOW = Date.parse("2026-11-24T12:00:00Z");
  const RESET = "2026-11-27T03:31:45.000Z";
  const EP: McpEndpoint = { url: "http://127.0.0.1:1/mcp", authorization: ["Bear", "er SYNTHETIC"].join("") };
  const longFailure: TurnFailure = { message: `You've hit your usage limit (SYNTHETIC_FIXTURE). Resets at ${RESET}.`, code: "APIProviderRateLimitError", status: 429 };
  const tick = () => new Promise((r) => setTimeout(r, 5));

  function watchRelay(failure: TurnFailure | undefined, withInTurn = true, outcome?: TurnOutcome) {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const caller: McpCaller = {
      async call(_e, tool, args) {
        calls.push([tool, args]);
        if (tool === "schedule_task") return { scheduledTask: { scheduledTaskId: "task-1", boundThreadId: "thread-1" } };
        if (tool === "t3_thread_read") return { thread: { relationshipToParent: null } };
        return {};
      },
    };
    const limit = new LimitSnoozer({ caller, now: () => NOW, log: () => {} });
    limit.setEndpoint("s1", EP);
    const toAgent: string[] = [];
    const logs: string[] = [];
    const adapter = { promptStarting: () => 0, ...(withInTurn ? { inTurnLimit: async () => failure } : {}), ...(outcome !== undefined ? { turnOutcome: async () => outcome } : {}) };
    const r = new AcpRelay({ adapter, limit, toAgent: (l) => toAgent.push(l), log: (l) => logs.push(l), now: () => NOW });
    return { r, calls, toAgent, logs };
  }

  test("a long limit inside an open prompt snoozes, gives a notice and cancels the turn", async () => {
    const { r, calls, toAgent } = watchRelay(longFailure);
    r.fromClient(prompt(1));
    const out = await r.watchInTurnLimits();
    expect(out.length).toBe(1);
    const notice = JSON.parse(out[0]!);
    expect(notice.method).toBe("session/update");
    expect(notice.params.update.sessionUpdate).toBe("agent_message_chunk");
    expect(notice.params.update.content.text).toBe(inTurnLimitNotice("2026-11-27T03:31:45.000Z"));
    expect(JSON.parse(toAgent[0]!)).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } });
    await tick();
    expect(calls.map((c) => c[0])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read"]);
    expect(calls[0]![1]).toEqual({ action: "snooze", snoozedUntil: "2026-11-27T03:31:45.000Z" });
  });

  test("a second pass sends nothing more (one snooze, notice and cancel per reset)", async () => {
    const { r, calls, toAgent } = watchRelay(longFailure);
    r.fromClient(prompt(1));
    expect((await r.watchInTurnLimits()).length).toBe(1);
    expect((await r.watchInTurnLimits()).length).toBe(0);
    await tick();
    expect(toAgent.length).toBe(1);
    expect(calls.length).toBe(3);
  });

  test("no open prompt, no inTurnLimit, or no limit found: no notice, cancel or call", async () => {
    const noPrompt = watchRelay(longFailure);
    expect(await noPrompt.r.watchInTurnLimits()).toEqual([]);
    expect(noPrompt.toAgent).toEqual([]);
    const noMethod = watchRelay(longFailure, false);
    noMethod.r.fromClient(prompt(1));
    expect(await noMethod.r.watchInTurnLimits()).toEqual([]);
    const noLimit = watchRelay(undefined);
    noLimit.r.fromClient(prompt(1));
    expect(await noLimit.r.watchInTurnLimits()).toEqual([]);
    await tick();
    expect(noPrompt.calls.length + noMethod.calls.length + noLimit.calls.length).toBe(0);
  });

  test("a cancelled end that reads ok keeps the resume and does not snooze again", async () => {
    const { r, calls } = watchRelay(longFailure, true, "ok");
    r.fromClient(prompt(1));
    await r.watchInTurnLimits();
    await tick();
    expect(await r.fromAgent(endTurn(1))).toEqual([endTurn(1)]); // the cancelled answer passes unchanged
    await tick();
    expect(calls.filter((c) => c[0] === "delete_scheduled_task").length).toBe(0);
    expect(calls.filter((c) => c[0] === "t3_thread_organize").length).toBe(1);
  });

  test("a cancelled end that still reads failed does not snooze a second time", async () => {
    const { r, calls } = watchRelay(longFailure, true, longFailure);
    r.fromClient(prompt(1));
    await r.watchInTurnLimits();
    await tick();
    const out = await r.fromAgent(endTurn(1));
    expect(JSON.parse(out[0]!).error.code).toBe(TURN_FAILED_CODE); // the failed answer still becomes an error
    await tick();
    expect(calls.filter((c) => c[0] === "t3_thread_organize").length).toBe(1); // the done set dedupes
  });
});

describe("in-turn limit from session/update stream (remote pod without wire.jsonl)", () => {
  const NOW = Date.parse("2026-12-07T00:30:34.000Z");
  const RESET = "2026-12-11T03:31:45.000Z";
  const RETRY_TEXT =
    `Model request failed; retrying (attempt 2)\nin 356471s · rate_limit · 429 · You've hit your usage limit (AIS gateway: no pool member has headroom below the reserve; resets 10:32 ICT Fri 11 Dec, 03:32 GMT Fri 11 Dec). Resets at ${RESET}.`;
  const EP: McpEndpoint = { url: "http://127.0.0.1:1/mcp", authorization: ["Bear", "er SYNTHETIC"].join("") };
  const tick = () => new Promise((r) => setTimeout(r, 5));

  function streamRelay(
    adapter?: { inTurnLimit?: () => Promise<TurnFailure | undefined>; turnOutcome?: () => Promise<TurnOutcome> },
    now: () => number = () => NOW,
  ) {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const caller: McpCaller = {
      async call(_e, tool, args) {
        calls.push([tool, args]);
        if (tool === "schedule_task") return { scheduledTask: { scheduledTaskId: "task-1", boundThreadId: "thread-1" } };
        if (tool === "t3_thread_read") return { thread: { relationshipToParent: null } };
        return {};
      },
    };
    const limit = new LimitSnoozer({ caller, now, log: () => {} });
    limit.setEndpoint("s1", EP);
    const toAgent: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({ ...(adapter ? { adapter } : {}), limit, toAgent: (l) => toAgent.push(l), log: (l) => logs.push(l), now });
    return { r, calls, toAgent, logs };
  }

  test("long usage-limit retry in agent_message_chunk snoozes, notifies and cancels without wire.jsonl", async () => {
    const { r, calls, toAgent } = streamRelay();
    r.fromClient(prompt(1));
    const retryLine = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: RETRY_TEXT } } },
    });
    const out = await r.fromAgent(retryLine);
    expect(out.length).toBe(2);
    expect(out[0]).toBe(retryLine);
    expect(JSON.parse(out[1]!).params.update.content.text).toBe(inTurnLimitNotice(RESET));
    expect(JSON.parse(toAgent[0]!)).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } });
    await tick();
    expect(calls.map((c) => c[0])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read"]);
    expect(calls[0]![1]).toEqual({ action: "snooze", snoozedUntil: RESET });
    expect(calls[1]![1]).toMatchObject({ bindToCurrentThread: true, schedule: { type: "once", runAt: "2026-12-11T03:32:15.000Z" } });
    expect(await r.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
  });

  test("kimi-code 2.9.0 ACP notice update (title + description) snoozes, cancels and resumes across session/resume, session/load and session/fork", async () => {
    const LIVE_NOW = Date.parse("2026-12-07T15:26:47.553Z");
    const LIVE_DESCRIPTION =
      `in 302698s · rate_limit · 429 · You've hit your usage limit (AIS gateway: no pool member has headroom below the reserve; resets 10:32 ICT Fri 11 Dec, 03:32 GMT Fri 11 Dec). Resets at ${RESET}.`;
    const stdioServer = {
      name: "t3-code",
      command: "t3",
      args: ["acp-mcp-bridge"],
      env: [
        { name: "T3_ACP_MCP_ENDPOINT", value: EP.url },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: EP.authorization },
      ],
    };
    const modes: Array<"resume" | "load" | "fork"> = ["resume", "load", "fork"];
    for (const mode of modes) {
      const calls: Array<[string, Record<string, unknown>]> = [];
      const caller: McpCaller = {
        async call(_e, tool, args) {
          calls.push([tool, args]);
          if (tool === "schedule_task") return { scheduledTask: { scheduledTaskId: "task-1", boundThreadId: "thread-1" } };
          if (tool === "t3_thread_read") return { thread: { relationshipToParent: null } };
          return {};
        },
      };
      const limit = new LimitSnoozer({ caller, now: () => LIVE_NOW, log: () => {} });
      const toAgent: string[] = [];
      const r = new AcpRelay({ limit, toAgent: (l) => toAgent.push(l), now: () => LIVE_NOW });
      let sid = "s-live";
      if (mode === "fork") {
        r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [stdioServer] } }));
        await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "s-parent" } }));
        r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/fork", params: { sessionId: "s-parent", cwd: "/x" } }));
        await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { sessionId: "s-forked" } }));
        sid = "s-forked";
      } else {
        r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: `session/${mode}`, params: { sessionId: sid, cwd: "/x", mcpServers: [stdioServer] } }));
      }
      r.fromClient(prompt(3, sid));
      // Exact wire shape emitted by kimi-code 2.9.0 retryingToSessionUpdate() when notices capability is negotiated.
      const noticeLine = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "notice",
            severity: "warning",
            title: "Model request failed; retrying (attempt 2)",
            description: LIVE_DESCRIPTION,
          },
        },
      });
      const out = await r.fromAgent(noticeLine);
      expect(out.length).toBe(2);
      expect(out[0]).toBe(noticeLine);
      expect(JSON.parse(out[1]!).params.update.content.text).toBe(inTurnLimitNotice(RESET));
      expect(JSON.parse(toAgent[0]!)).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
      await tick();
      expect(calls.map((c) => c[0])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read"]);
      expect(calls[0]![1]).toEqual({ action: "snooze", snoozedUntil: RESET });
      expect(calls[1]![1]).toMatchObject({ bindToCurrentThread: true, schedule: { type: "once", runAt: "2026-12-11T03:32:15.000Z" } });
      expect(await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } }))).toEqual([
        JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } }),
      ]);
    }
  });

  test("kimi-code 2.9.0 240-char truncated retry notice falls back to in <N>s delay", async () => {
    const { r, calls, toAgent } = streamRelay();
    r.fromClient(prompt(1));
    // kimi-code caps description at 240 chars (`${detail.slice(0, 239)}…`), which can clip the trailing Resets at timestamp.
    const truncated =
      "in 356471s · APIProviderRateLimitError · 429 · You've hit your usage limit (AIS gateway: no pool member has headroom below the reserve; resets 10:32 ICT Fri 11 Dec, 03:32 GMT Fri 11 Dec; (reset after 99h 1m)). Resets at 2026-12-11T03:3…";
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Model request failed; retrying (attempt 2)",
          description: truncated,
        },
      },
    });
    const expectedReset = new Date(NOW + 356471 * 1000).toISOString();
    const out = await r.fromAgent(line);
    expect(out.length).toBe(2);
    expect(out[0]).toBe(line);
    expect(JSON.parse(out[1]!).params.update.content.text).toBe(inTurnLimitNotice(expectedReset));
    expect(JSON.parse(toAgent[0]!)).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } });
    await tick();
    expect(calls[0]![1]).toEqual({ action: "snooze", snoozedUntil: expectedReset });
  });

  test("advancing clock: repeated 240-char truncated retry notices with decremented delays produce one snooze, notice and cancel", async () => {
    let clock = Date.parse("2026-12-07T15:26:47.553Z");
    const { r, calls, toAgent } = streamRelay(undefined, () => clock);
    r.fromClient(prompt(1));
    const truncatedNotice = (attempt: number, secs: number) =>
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "notice",
            severity: "warning",
            title: `Model request failed; retrying (attempt ${attempt})`,
            description: `in ${secs}s · APIProviderRateLimitError · 429 · You've hit your usage limit (AIS gateway: SYNTHETIC_FIXTURE no pool member has headroom; resets 10:32 ICT Fri 11 Dec, 03:32 GMT Fri 11 Dec). Resets at 2026-12-11T03:3…`,
          },
        },
      });
    const firstExpectedReset = new Date(clock + 302698 * 1000).toISOString();
    const first = truncatedNotice(2, 302698);
    const out1 = await r.fromAgent(first);
    expect(out1.length).toBe(2);
    expect(out1[0]).toBe(first);
    expect(JSON.parse(out1[1]!).params.update.content.text).toBe(inTurnLimitNotice(firstExpectedReset));

    // Second truncated notice arrives 4.4s later with decremented delay: shifts computed reset by +400ms.
    clock += 4_400;
    const second = truncatedNotice(3, 302694);
    expect(await r.fromAgent(second)).toEqual([second]);

    // Third truncated notice arrives 10.2s later with decremented delay: shifts computed reset by -800ms.
    clock += 10_200;
    const third = truncatedNotice(4, 302683);
    expect(await r.fromAgent(third)).toEqual([third]);

    await tick();
    expect(toAgent.length).toBe(1);
    expect(JSON.parse(toAgent[0]!)).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } });
    expect(calls.filter((c) => c[0] === "t3_thread_organize").length).toBe(1);
    expect(calls.filter((c) => c[0] === "schedule_task").length).toBe(1);
  });

  test("advancing clock: truncated in-turn notice (.553Z) followed by exact Resets at (.000Z) turn-end failure does not double-snooze, and a later reset snoozes again", async () => {
    let clock = Date.parse("2026-12-07T15:26:47.553Z");
    const exactEndFailure: TurnFailure = {
      message: `You've hit your usage limit (AIS gateway: SYNTHETIC_FIXTURE). Resets at ${RESET}.`,
      code: "APIProviderRateLimitError",
      status: 429,
    };
    const { r, calls, toAgent } = streamRelay({ turnOutcome: async () => exactEndFailure }, () => clock);
    r.fromClient(prompt(1));
    const truncatedLine = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Model request failed; retrying (attempt 2)",
          description:
            "in 302698s · APIProviderRateLimitError · 429 · You've hit your usage limit (AIS gateway: SYNTHETIC_FIXTURE no pool member has headroom; resets 10:32 ICT Fri 11 Dec, 03:32 GMT Fri 11 Dec). Resets at 2026-12-11T03:3…",
        },
      },
    });
    const out1 = await r.fromAgent(truncatedLine);
    expect(out1.length).toBe(2);
    expect(JSON.parse(out1[1]!).params.update.content.text).toBe(inTurnLimitNotice("2026-12-11T03:31:45.553Z"));

    // Turn ends 3s later with exact .000Z reset: turn still reports an error, but snooze and schedule_task stay deduplicated.
    clock += 3_000;
    const endOut = await r.fromAgent(endTurn(1));
    expect(JSON.parse(endOut[0]!).error.code).toBe(TURN_FAILED_CODE);
    await tick();
    expect(toAgent.length).toBe(1);
    expect(calls.filter((c) => c[0] === "t3_thread_organize").length).toBe(1);
    expect(calls.filter((c) => c[0] === "schedule_task").length).toBe(1);

    // After the earlier reset passes, a genuine new in-turn limit snoozes cleanly again.
    clock = Date.parse("2026-12-11T03:32:30.200Z");
    r.fromClient(prompt(2));
    const laterLine = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Model request failed; retrying (attempt 2)",
          description:
            "in 18000s · APIProviderRateLimitError · 429 · You've hit your usage limit (AIS gateway: SYNTHETIC_FIXTURE no pool member has headroom)…",
        },
      },
    });
    const laterExpectedReset = new Date(clock + 18000 * 1000).toISOString();
    const out2 = await r.fromAgent(laterLine);
    expect(out2.length).toBe(2);
    expect(JSON.parse(out2[1]!).params.update.content.text).toBe(inTurnLimitNotice(laterExpectedReset));
    await tick();
    expect(toAgent.length).toBe(2);
    expect(calls.filter((c) => c[0] === "t3_thread_organize").length).toBe(2);
    expect(calls.filter((c) => c[0] === "schedule_task").length).toBe(2);
  });

  test("long usage-limit retry in system_notice fields snoozes, cancels and suppresses empty-turn notice", async () => {
    const payloads: Array<Record<string, unknown>> = [
      { sessionUpdate: "system_notice", message: RETRY_TEXT },
      { sessionUpdate: "system_notice", text: RETRY_TEXT },
      { sessionUpdate: "system_notice", system_notice: RETRY_TEXT },
      { sessionUpdate: "system_notice", content: { type: "text", text: RETRY_TEXT } },
    ];
    for (const payload of payloads) {
      const { r, calls, toAgent } = streamRelay();
      r.fromClient(prompt(1));
      const line = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: payload } });
      const out = await r.fromAgent(line);
      expect(out.length).toBe(2);
      expect(out[0]).toBe(line);
      expect(JSON.parse(out[1]!).params.update.content.text).toBe(inTurnLimitNotice(RESET));
      expect(JSON.parse(toAgent[0]!)).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } });
      await tick();
      expect(calls[0]![1]).toEqual({ action: "snooze", snoozedUntil: RESET });
      // No local wire.jsonl and no output updates: the cancelled end_turn must not add EMPTY_TURN_NOTICE.
      expect(await r.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    }
  });

  test("deduplicates repeated stream updates and fallback wire.jsonl polling", async () => {
    const { r, calls, toAgent } = streamRelay({
      inTurnLimit: async () => ({ message: RETRY_TEXT, code: "APIProviderRateLimitError", status: 429 }),
    });
    r.fromClient(prompt(1));
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "system_notice", message: RETRY_TEXT } },
    });
    expect((await r.fromAgent(line)).length).toBe(2);
    expect((await r.fromAgent(line)).length).toBe(1);
    expect(await r.watchInTurnLimits()).toEqual([]);
    await tick();
    expect(toAgent.length).toBe(1);
    expect(calls.filter((c) => c[0] === "t3_thread_organize").length).toBe(1);
  });

  test("does not snooze on short burst retries, non-limit notices, closed prompts or tool outputs", async () => {
    const shortReset = "2026-12-07T00:31:19.000Z"; // 45s away (< 2 min)
    const shortRetry =
      `Model request failed; retrying (attempt 2)\nin 45s · rate_limit · 429 · You've hit your usage limit (AIS gateway: synthetic). Resets at ${shortReset}.`;
    const nonLimit = "Model request failed; retrying (attempt 2)\nin 300s · 500 · Internal server error";

    const cases: Array<{ open: boolean; update: Record<string, unknown> }> = [
      { open: true, update: { sessionUpdate: "system_notice", message: shortRetry } },
      { open: true, update: { sessionUpdate: "notice", severity: "warning", title: "Model request failed; retrying (attempt 2)", description: `in 45s · rate_limit · 429 · You've hit your usage limit (AIS gateway: synthetic). Resets at ${shortReset}.` } },
      { open: true, update: { sessionUpdate: "notice", severity: "warning", title: "Model request failed; retrying (attempt 2)", description: "in 45s · rate_limit · 429 · You've hit your usage limit (AIS gateway: synthetic)…" } },
      { open: true, update: { sessionUpdate: "notice", severity: "warning", title: "Model request failed; retrying (attempt 2)", description: "in 300s · internal_error · 500 · Internal server error" } },
      { open: true, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: shortRetry } } },
      { open: true, update: { sessionUpdate: "system_notice", message: nonLimit } },
      { open: false, update: { sessionUpdate: "system_notice", message: RETRY_TEXT } },
      { open: false, update: { sessionUpdate: "notice", severity: "warning", title: "Model request failed; retrying (attempt 2)", description: `in 356471s · rate_limit · 429 · You've hit your usage limit (AIS gateway: synthetic). Resets at ${RESET}.` } },
      { open: true, update: { sessionUpdate: "tool_call_update", content: { type: "text", text: RETRY_TEXT } } },
      { open: true, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: RETRY_TEXT } } },
    ];
    for (const c of cases) {
      const { r, calls, toAgent } = streamRelay();
      if (c.open) r.fromClient(prompt(1));
      const line = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: c.update } });
      expect(await r.fromAgent(line)).toEqual([line]);
      await tick();
      expect(toAgent).toEqual([]);
      expect(calls).toEqual([]);
    }
  });

  test("awaits slow t3_thread_organize and one-shot schedule_task before sending session/cancel or returning the notice", async () => {
    const events: string[] = [];
    const calls: Array<[string, Record<string, unknown>]> = [];
    const caller: McpCaller = {
      async call(_e, tool, args) {
        await new Promise((res) => setTimeout(res, 25));
        calls.push([tool, args]);
        events.push(`mcp:${tool}`);
        if (tool === "schedule_task") return { scheduledTask: { scheduledTaskId: "task-1", boundThreadId: "thread-1" } };
        if (tool === "t3_thread_read") return { thread: { relationshipToParent: null, creationSource: "web" } };
        return {};
      },
    };
    const limit = new LimitSnoozer({ caller, now: () => NOW, log: () => {} });
    const r = new AcpRelay({
      limit,
      now: () => NOW,
      toAgent: (l) => events.push(`toAgent:${JSON.parse(l).method}`),
    });
    const server = { name: "t3-code", command: "t3", args: ["acp-mcp-bridge"], env: [{ name: "T3_ACP_MCP_ENDPOINT", value: EP.url }, { name: "T3_ACP_MCP_AUTHORIZATION", value: EP.authorization }] };
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [server] } }));
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "s1" } }));
    r.fromClient(prompt(1));
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "system_notice", message: RETRY_TEXT } },
    });
    const out = await r.fromAgent(line);
    events.push("returned");
    expect(out.length).toBe(2);
    expect(JSON.parse(out[1]!).params.update.content.text).toBe(inTurnLimitNotice(RESET));
    expect(events).toEqual(["mcp:t3_thread_organize", "mcp:schedule_task", "mcp:t3_thread_read", "toAgent:session/cancel", "returned"]);
    expect(calls[0]![1]).toEqual({ action: "snooze", snoozedUntil: RESET });
    expect(calls[1]![1]).toMatchObject({
      bindToCurrentThread: true,
      schedule: { type: "once", runAt: "2026-12-11T03:32:15.000Z" },
    });
  });

  test("in-turn snooze success logs thread snoozed and emits the snoozed notice", async () => {
    const logs: string[] = [];
    const toAgent: string[] = [];
    const caller: McpCaller = {
      async call(_e, tool) {
        if (tool === "schedule_task") return { scheduledTask: { scheduledTaskId: "task-1", boundThreadId: "thread-1" } };
        if (tool === "t3_thread_read") return { thread: { relationshipToParent: null, creationSource: "web" } };
        return {};
      },
    };
    const limit = new LimitSnoozer({ caller, now: () => NOW, log: (l) => logs.push(l) });
    const r = new AcpRelay({ limit, now: () => NOW, log: (l) => logs.push(l), toAgent: (l) => toAgent.push(l) });
    const server = { name: "t3-code", command: "t3", args: ["acp-mcp-bridge"], env: [{ name: "T3_ACP_MCP_ENDPOINT", value: EP.url }, { name: "T3_ACP_MCP_AUTHORIZATION", value: EP.authorization }] };
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [server] } }));
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "s1" } }));
    r.fromClient(prompt(1));
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "system_notice", message: RETRY_TEXT } },
    });
    const out = await r.fromAgent(line);
    expect(out.length).toBe(2);
    expect(JSON.parse(out[1]!).params.update.content.text).toBe(
      `[Usage limit reached. The turn was stopped and this thread is snoozed until the reset. Resets at ${RESET}.]`,
    );
    expect(logs).toContain(`acp-relay: in-turn usage limit, thread snoozed until ${RESET}, turn cancelled`);
    expect(JSON.parse(toAgent[0]!)).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } });
  });

  test("in-turn snooze failure (OrchestratorMcpFailure queued run) emits honest notice and full error log", async () => {
    const logs: string[] = [];
    const toAgent: string[] = [];
    const errorPayload = JSON.stringify({
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "Thread mcp:launch:SYNTHETIC_FIXTURE_THREAD has a queued run and cannot be snoozed.",
    });
    const fetchStub = async (_u: string, init: { body: string }) => {
      const b = JSON.parse(init.body) as { id?: number; method: string };
      if (b.id === undefined) return new Response("", { status: 202 });
      if (b.method === "tools/call") {
        return Response.json({ jsonrpc: "2.0", id: b.id, result: { isError: true, content: [{ type: "text", text: errorPayload }] } });
      }
      return Response.json({ jsonrpc: "2.0", id: b.id, result: {} });
    };
    const limit = new LimitSnoozer({ caller: mcpCaller(fetchStub as never), now: () => NOW, log: (l) => logs.push(l) });
    const r = new AcpRelay({ limit, now: () => NOW, log: (l) => logs.push(l), toAgent: (l) => toAgent.push(l) });
    const server = { name: "t3-code", command: "t3", args: ["acp-mcp-bridge"], env: [{ name: "T3_ACP_MCP_ENDPOINT", value: EP.url }, { name: "T3_ACP_MCP_AUTHORIZATION", value: EP.authorization }] };
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [server] } }));
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "s1" } }));
    r.fromClient(prompt(1));
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "system_notice", message: RETRY_TEXT } },
    });
    const out = await r.fromAgent(line);
    expect(out.length).toBe(2);
    const expectedReason = "Thread mcp:launch:SYNTHETIC_FIXTURE_THREAD has a queued run and cannot be snoozed";
    expect(JSON.parse(out[1]!).params.update.content.text).toBe(
      `[Usage limit reached. The turn was stopped, but auto-snooze failed (${expectedReason}). Resets at ${RESET}.]`,
    );
    expect(logs.some((l) => l.startsWith("acp-relay: snooze failed (t3_thread_organize):") && l.includes("has a queued run and cannot be snoozed."))).toBe(true);
    expect(logs).toContain(`acp-relay: in-turn usage limit, auto-snooze failed (${expectedReason}), turn cancelled`);
    expect(logs.some((l) => l.includes("thread snoozed until"))).toBe(false);
    expect(JSON.parse(toAgent[0]!)).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } });
  });

  test("in-turn snooze timeout emits honest auto-snooze failed notice and log", async () => {
    const logs: string[] = [];
    const toAgent: string[] = [];
    const caller: McpCaller = { call: () => new Promise(() => {}) };
    const limit = new LimitSnoozer({ caller, now: () => NOW, log: (l) => logs.push(l), flushTimeoutMs: 30 });
    const r = new AcpRelay({ limit, now: () => NOW, log: (l) => logs.push(l), toAgent: (l) => toAgent.push(l) });
    const server = { name: "t3-code", command: "t3", args: ["acp-mcp-bridge"], env: [{ name: "T3_ACP_MCP_ENDPOINT", value: EP.url }, { name: "T3_ACP_MCP_AUTHORIZATION", value: EP.authorization }] };
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [server] } }));
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "s1" } }));
    r.fromClient(prompt(1));
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "system_notice", message: RETRY_TEXT } },
    });
    const out = await r.fromAgent(line);
    expect(out.length).toBe(2);
    expect(JSON.parse(out[1]!).params.update.content.text).toBe(
      `[Usage limit reached. The turn was stopped, but auto-snooze failed (snooze timed out). Resets at ${RESET}.]`,
    );
    expect(logs).toContain("acp-relay: in-turn usage limit, auto-snooze failed (snooze timed out), turn cancelled");
    expect(JSON.parse(toAgent[0]!)).toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } });
  });
});

describe("a usage limit shown as the final chat message (agy, board 24.507)", () => {
  const NOW = Date.parse("2026-12-01T12:00:00Z");
  const RESET = "2026-12-01T16:03:50.000Z";
  // The gateway's own text, as agy 1.5.20 shows it (measured 1 Dec 2026): a warning sign and a new line around it.
  const LIMIT = `You've hit your usage limit (AIS gateway: SYNTHETIC_FIXTURE no pool member has headroom; resets 23:04 ICT Tue 1 Dec, 16:04 GMT Tue 1 Dec). Resets at ${RESET}.`;
  const EP: McpEndpoint = { url: "http://127.0.0.1:1/mcp", authorization: ["Bear", "er SYNTHETIC"].join("") };
  const stdioServer = { name: "t3-code", command: "t3", args: ["acp-mcp-bridge"], env: [{ name: "T3_ACP_MCP_ENDPOINT", value: EP.url }, { name: "T3_ACP_MCP_AUTHORIZATION", value: EP.authorization }] };
  const chunk = (text: string, sessionId = "s1") => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });

  function setup(opts: { limitInMessage?: boolean; delegated?: boolean } = {}) {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const logs: string[] = [];
    const caller: McpCaller = {
      async call(_e, tool, args) {
        calls.push([tool, args]);
        if (tool === "schedule_task") return { scheduledTask: { scheduledTaskId: "task-1", boundThreadId: "child-1" } };
        if (tool === "t3_thread_read") return { thread: { relationshipToParent: "subagent", creationSource: opts.delegated === false ? "provider" : "mcp", ...(opts.delegated === false ? {} : { delegatedFrom: { threadId: "parent-1" } }) } };
        return {};
      },
    };
    const limit = new LimitSnoozer({ caller, now: () => NOW, log: (l) => logs.push(l) });
    const r = new AcpRelay({ limit, log: (l) => logs.push(l), ...(opts.limitInMessage === false ? {} : { limitInMessage: true }), now: () => NOW });
    return { r, calls, logs };
  }
  const settle = () => new Promise((res) => setTimeout(res, 5));
  async function turn(r: AcpRelay, id: number, texts: string[]) {
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [stdioServer] } }));
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "s1" } }));
    r.fromClient(prompt(id));
    for (const t of texts) await r.fromAgent(chunk(t));
    return r.fromAgent(endTurn(id));
  }

  test("the exact agy output ends as a JSON-RPC error, never as a completed turn", async () => {
    const { r } = setup();
    const out = await turn(r, 3, [`\n⚠ ${LIMIT}\n`]);
    expect(out.length).toBe(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: { code: TURN_FAILED_CODE, message: LIMIT, data: { source: ERROR_SOURCE, code: "usage_limit", status: 429, retryable: true, resetAt: RESET } },
    });
  });

  test("the thread is snoozed until the reset and a resume is scheduled at the reset plus 30 s", async () => {
    const { r, calls } = setup();
    await turn(r, 3, [`\n⚠ ${LIMIT}\n`]);
    await settle();
    expect(calls.map((c) => c[0])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read"]);
    expect(calls[0]![1]).toEqual({ action: "snooze", snoozedUntil: RESET });
    expect(calls[1]![1]).toMatchObject({ bindToCurrentThread: true, schedule: { type: "once", runAt: "2026-12-01T16:04:20.000Z" } });
  });

  test("a delegated child keeps its own resume; a provider-native subagent loses it", async () => {
    const child = setup();
    await turn(child.r, 3, [`⚠ ${LIMIT}`]);
    await settle();
    expect(child.calls.some((c) => c[0] === "delete_scheduled_task")).toBe(false);
    const native = setup({ delegated: false });
    await turn(native.r, 3, [`⚠ ${LIMIT}`]);
    await settle();
    expect(native.calls.map((c) => c[0])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read", "delete_scheduled_task"]);
  });

  test("the text may arrive in several chunks", async () => {
    const { r, calls } = setup();
    const out = await turn(r, 3, ["\n⚠ ", LIMIT.slice(0, 40), LIMIT.slice(40), "\n"]);
    expect(JSON.parse(out[0]!).error.message).toBe(LIMIT);
    await settle();
    expect(calls[0]![0]).toBe("t3_thread_organize");
  });

  test("work done before the limit does not hide it", async () => {
    const { r } = setup();
    const out = await turn(r, 3, ["I read three files.\n", `\n⚠ ${LIMIT}\n`]);
    expect(JSON.parse(out[0]!).error.message).toBe(LIMIT);
  });

  test("no wake is scheduled for a reset past the trusted horizon, but the turn still is not completed", async () => {
    const { r, calls } = setup();
    const far = LIMIT.replace(RESET, "2026-12-20T16:03:50.000Z");
    const out = await turn(r, 3, [`⚠ ${far}`]);
    expect(JSON.parse(out[0]!).error.data.resetAt).toBeUndefined();
    await settle();
    expect(calls).toEqual([]);
  });

  test("a reset already in the past schedules nothing", async () => {
    const { r, calls } = setup();
    await turn(r, 3, [`⚠ ${LIMIT.replace(RESET, "2026-12-01T11:00:00.000Z")}`]);
    await settle();
    expect(calls).toEqual([]);
  });

  test("a model that talks about a limit mid-answer, a normal final answer, and a next turn pass unchanged", async () => {
    const { r, calls } = setup();
    const answer = endTurn(4);
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [stdioServer] } }));
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "s1" } }));
    r.fromClient(prompt(4));
    await r.fromAgent(chunk(`The log said: ${LIMIT} That is old.`));
    expect(await r.fromAgent(answer)).toEqual([answer]);
    r.fromClient(prompt(5));
    await r.fromAgent(chunk(`⚠ ${LIMIT}`));
    expect(JSON.parse((await r.fromAgent(endTurn(5)))[0]!).error).toBeDefined();
    r.fromClient(prompt(6)); // the tail of the limited turn never leaks into the next one
    await r.fromAgent(chunk("Done."));
    expect(await r.fromAgent(endTurn(6))).toEqual([endTurn(6)]);
    await settle();
    expect(calls.filter((c) => c[0] === "t3_thread_organize").length).toBe(1);
  });

  test("a rate limit text (a short hold of the pool) is read too", async () => {
    const { r, calls } = setup();
    const rate = `You've hit your rate limit (AIS gateway: no pool member has headroom below the reserve; resets 19:01 ICT Tue 1 Dec, 12:01 GMT Tue 1 Dec). Resets at 2026-12-01T12:00:45.000Z.`;
    const out = await turn(r, 3, [`⚠ ${rate}`]);
    expect(JSON.parse(out[0]!).error.message).toBe(rate);
    await settle();
    expect(calls[0]![1]).toEqual({ action: "snooze", snoozedUntil: "2026-12-01T12:00:45.000Z" });
  });

  test("the gateway's per-model limit text (a 7-minute Google reset) ends as a usage_limit error and snoozes for 7 minutes only", async () => {
    const { r, calls } = setup();
    const resetSec = (NOW + 7 * 60_000) / 1000;
    const text = limitMessage("rate", resetSec, "AIS gateway: Google limits model gemini-lite-synthetic on every pool member for now");
    const out = await turn(r, 3, [`\n⚠ ${text}\n`]);
    const error = JSON.parse(out[0]!);
    expect(error).toEqual({ jsonrpc: "2.0", id: 3, error: { code: TURN_FAILED_CODE, message: text, data: { source: ERROR_SOURCE, code: "usage_limit", status: 429, retryable: true, resetAt: "2026-12-01T12:07:00.000Z" } } });
    await settle();
    expect(calls[0]![1]).toEqual({ action: "snooze", snoozedUntil: "2026-12-01T12:07:00.000Z" });
    expect(calls[1]![1]).toMatchObject({ schedule: { type: "once", runAt: "2026-12-01T12:07:30.000Z" } });
  });

  /** Everything the client receives for one agent turn, in order, as the process writes it. */
  async function wire(r: AcpRelay, id: number, texts: string[]): Promise<Array<Record<string, any>>> {
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [stdioServer] } }));
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "s1" } }));
    r.fromClient(prompt(id));
    const sent: string[] = [];
    for (const t of texts) sent.push(...(await r.fromAgent(chunk(t))));
    sent.push(...(await r.fromAgent(endTurn(id))));
    return sent.map((l) => JSON.parse(l));
  }
  const chunkTexts = (msgs: Array<Record<string, any>>): string[] => msgs.filter((m) => m.method === "session/update").map((m) => m.params.update.content.text);

  test("the limit line never reaches T3 as chat: it gets the usage_limit error only (one chunk, and a split text)", async () => {
    const perModel = limitMessage("rate", (NOW + 7 * 60_000) / 1000, "AIS gateway: Google limits model gemini-lite-synthetic on every pool member for now");
    for (const pieces of [[`\n⚠ ${perModel}\n`], ["\n⚠ ", perModel.slice(0, 20), perModel.slice(20), "\n"]]) {
      const { r } = setup();
      const msgs = await wire(r, 3, pieces);
      expect(chunkTexts(msgs)).toEqual([]);
      expect(msgs).toHaveLength(1);
      expect(msgs[0]).toMatchObject({ id: 3, error: { code: TURN_FAILED_CODE, data: { code: "usage_limit", resetAt: "2026-12-01T12:07:00.000Z" } } });
    }
  });

  test("normal text is released at once, and a text that only starts like the limit line is released with its held chunks, in order", async () => {
    const { r } = setup();
    const plain = await wire(r, 3, ["Hello ", "world"]);
    expect(chunkTexts(plain)).toEqual(["Hello ", "world"]);
    expect(plain[2]).toMatchObject({ id: 3, result: { stopReason: "end_turn" } });
    const lookalike = setup();
    const msgs = await wire(lookalike.r, 3, ["You've hit ", "your goal", " today."]);
    expect(chunkTexts(msgs)).toEqual(["You've hit ", "your goal", " today."]);
    // The first chunk of a normal answer is not delayed at all.
    const first = setup();
    first.r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [stdioServer] } }));
    await first.r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "s1" } }));
    first.r.fromClient(prompt(3));
    expect((await first.r.fromAgent(chunk("I will start."))).length).toBe(1);
  });

  test("a message that begins like the limit line and then ends the turn is shown, not lost", async () => {
    const { r } = setup();
    const msgs = await wire(r, 3, ["You've hit "]);
    expect(chunkTexts(msgs)).toEqual(["You've hit "]);
    expect(msgs[1]).toMatchObject({ id: 3, result: { stopReason: "end_turn" } });
  });

  test("the sentence followed by more text, or after a tool call, is shown as it was", async () => {
    const { r } = setup();
    const more = await wire(r, 3, [LIMIT, " And then I went on."]);
    expect(chunkTexts(more)).toEqual([LIMIT, " And then I went on."]);
    const second = setup();
    second.r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [stdioServer] } }));
    await second.r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "s1" } }));
    second.r.fromClient(prompt(4));
    expect(await second.r.fromAgent(chunk("You've hit your "))).toEqual([]);
    const tool = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "t" } } });
    expect((await second.r.fromAgent(tool)).length).toBe(2);
  });

  test("when the agent ends while a message is held, the process can still write it", async () => {
    const { r } = setup();
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [stdioServer] } }));
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { sessionId: "s1" } }));
    r.fromClient(prompt(3));
    expect(await r.fromAgent(chunk("You've hit your usage"))).toEqual([]);
    expect(r.takeHeldLines().length).toBe(1);
    expect(r.takeHeldLines()).toEqual([]);
  });

  test("mayBeLimitMessage holds only a prefix of the sentence or the whole sentence", () => {
    expect(mayBeLimitMessage("")).toBe(true);
    expect(mayBeLimitMessage("\n⚠ You")).toBe(true);
    expect(mayBeLimitMessage("You've hit your 5")).toBe(true);
    expect(mayBeLimitMessage("You’ve hit your 5-hour limit (x")).toBe(true);
    expect(mayBeLimitMessage(LIMIT)).toBe(true);
    expect(mayBeLimitMessage(`${LIMIT}\n`)).toBe(true);
    expect(mayBeLimitMessage(`${LIMIT} more`)).toBe(false);
    expect(mayBeLimitMessage("You've hit your goal")).toBe(false);
    expect(mayBeLimitMessage("Hello")).toBe(false);
    expect(mayBeLimitMessage("You've hit your usage limit (a\nb)")).toBe(false);
  });

  test("without the option (every other agent) the same output passes unchanged", async () => {
    const { r, calls } = setup({ limitInMessage: false });
    const out = await turn(r, 3, [`⚠ ${LIMIT}`]);
    expect(out).toEqual([endTurn(3)]);
    await settle();
    expect(calls).toEqual([]);
  });

  test("limitTextAtEnd needs the gateway sentence and its reset on the last line", () => {
    expect(limitTextAtEnd(`\n⚠ ${LIMIT}\n`)).toBe(LIMIT);
    expect(limitTextAtEnd(LIMIT)).toBe(LIMIT);
    expect(limitTextAtEnd(`${LIMIT} and more`)).toBeUndefined();
    expect(limitTextAtEnd("You've hit your head. Resets at 2026-12-01T16:03:50.000Z.")).toBeUndefined();
    expect(limitTextAtEnd("⚠ You have exhausted your quota on this model.")).toBeUndefined();
    expect(limitTextAtEnd(undefined)).toBeUndefined();
  });
});

describe("asks the client never answers (agy, 2 Dec 2026)", () => {
  const elicit = (id: number | string, sessionId = "s1") =>
    JSON.stringify({ jsonrpc: "2.0", id, method: "elicitation/create", params: { sessionId, mode: "form", message: "SYNTHETIC_FIXTURE question", requestedSchema: { type: "object", properties: { q: { type: "string" } } } } });
  const elicitAnswer = (id: number | string, action = "accept") => JSON.stringify({ jsonrpc: "2.0", id, result: { action, content: { q: "a" } } });
  const cancelNote = (sessionId = "s1") => ({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });

  function setup(opts: { cancelOrphanedAsks?: boolean } = {}) {
    const toAgent: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({ log: (l) => logs.push(l), toAgent: (l) => toAgent.push(l), ...(opts.cancelOrphanedAsks === false ? {} : { cancelOrphanedAsks: true }) });
    return { r, toAgent, logs };
  }

  test("an unanswered elicitation is cancelled without session/cancel before the next prompt; the late answer is dropped", async () => {
    const { r, toAgent, logs } = setup();
    expect(r.fromClient(prompt(1))).toBeUndefined();
    expect(await r.fromAgent(elicit("5"))).toEqual([elicit("5")]); // the client gets the card unchanged
    expect(toAgent).toEqual([]);
    // T3 closed the card without a response; the next message arrives.
    expect(r.fromClient(prompt(2))).toBeUndefined(); // the prompt itself passes unchanged
    expect(r.consumeOrphanCancelled()).toBe(true);
    expect(r.consumeOrphanCancelled()).toBe(false);
    expect(toAgent.map((l) => JSON.parse(l))).toEqual([{ jsonrpc: "2.0", id: "5", result: { action: "cancel" } }]);
    expect(logs).toContain("acp-relay: cancelled orphaned elicitation 5 of session s1 before new prompt");
    // A late answer to the cancelled id is dropped, once.
    expect(r.fromClient(elicitAnswer("5"))).toBeNull();
    expect(r.fromClient(elicitAnswer("5"))).toBeUndefined();
    expect(toAgent.length).toBe(1);
  });

  test("an unanswered permission request is cancelled the same way without session/cancel", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(1));
    await r.fromAgent(askPermission(9));
    r.fromClient(prompt(2));
    expect(r.consumeOrphanCancelled()).toBe(true);
    expect(toAgent.map((l) => JSON.parse(l))).toEqual([{ jsonrpc: "2.0", id: 9, result: { outcome: { outcome: "cancelled" } } }]);
    expect(r.fromClient(answer(9, "approve"))).toBeNull();
  });

  test("an ask the client answered is left alone: no cancel and no dropped line", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(1));
    await r.fromAgent(elicit("5"));
    expect(r.fromClient(elicitAnswer("5"))).toBeUndefined();
    r.fromClient(prompt(2));
    expect(toAgent).toEqual([]);
  });

  test("an ask of a finished prompt, or of a cancelled session, is not cancelled later", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(1));
    await r.fromAgent(elicit("5"));
    await r.fromAgent(endTurn(1));
    r.fromClient(prompt(2));
    expect(toAgent).toEqual([]);
    await r.fromAgent(elicit("6"));
    r.fromClient(JSON.stringify(cancelNote()));
    r.fromClient(prompt(3));
    expect(toAgent).toEqual([]);
  });

  test("asks are cancelled per session only", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(1, "a"));
    await r.fromAgent(elicit("5", "a"));
    r.fromClient(prompt(2, "b"));
    expect(toAgent).toEqual([]);
    r.fromClient(prompt(3, "a"));
    expect(toAgent.map((l) => JSON.parse(l))).toEqual([{ jsonrpc: "2.0", id: "5", result: { action: "cancel" } }]);
  });

  test("an elicitation with no session id belongs to the only open prompt's session", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(1));
    const noSession = JSON.stringify({ jsonrpc: "2.0", id: 5, method: "elicitation/create", params: { mode: "form", message: "SYNTHETIC_FIXTURE" } });
    await r.fromAgent(noSession);
    r.fromClient(prompt(2));
    expect(JSON.parse(toAgent[0]!)).toEqual({ jsonrpc: "2.0", id: 5, result: { action: "cancel" } });
  });

  test("without the option (every other agent) nothing is cancelled and no answer is dropped", async () => {
    const { r, toAgent } = setup({ cancelOrphanedAsks: false });
    r.fromClient(prompt(1));
    await r.fromAgent(elicit("5"));
    r.fromClient(prompt(2));
    expect(toAgent).toEqual([]);
    expect(r.fromClient(elicitAnswer("5"))).toBeUndefined();
  });

  test("$/cancelRequest clears pending asks and resetAfterAgentRestart marks dead-child asks stale", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(1));
    await r.fromAgent(elicit("5"));
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: "5" } }));
    r.fromClient(prompt(2));
    expect(toAgent).toEqual([]);

    // Dead-child elicitation cleaned up on restart: late answer is dropped and no orphan cancel is sent.
    await r.fromAgent(elicit("6"));
    expect(r.takeCancelledPrompts()).toEqual([1]);
    expect(r.hasPrompt(1)).toBe(false);
    expect(r.hasPrompt(2)).toBe(true);
    r.resetAfterAgentRestart();
    expect(r.fromClient(elicitAnswer("6"))).toBeNull();
    r.fromClient(prompt(3));
    expect(toAgent).toEqual([]);
  });
});

describe("an empty turn the client cancelled or steered", () => {
  const cancel = (sessionId = "s1") => JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  const cancelRequest = (id: number | string) => JSON.stringify({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } });

  test("session/cancel then an empty end_turn gets no notice", async () => {
    const { r } = relay(undefined);
    r.fromClient(prompt(1));
    r.fromClient(cancel());
    expect(await r.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
  });

  test("$/cancelRequest then an empty end_turn gets no notice", async () => {
    const { r } = relay(undefined);
    r.fromClient(prompt(1));
    r.fromClient(cancelRequest(1));
    expect(await r.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
  });

  test("a cancel of another session does not hide the notice", async () => {
    const { r } = relay(undefined);
    r.fromClient(prompt(1));
    r.fromClient(cancel("other"));
    expect((await r.fromAgent(endTurn(1))).length).toBe(2);
  });

  test("a steer ends the first prompt silently, the second still gets the notice when empty", async () => {
    const { r } = relay(undefined);
    r.fromClient(prompt(1));
    r.fromClient(prompt(2));
    expect(await r.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    const out = await r.fromAgent(endTurn(2));
    expect(out.length).toBe(3);
    expect(JSON.parse(out[0]!).params.update.content.text).toBe(EMPTY_TURN_NOTICE);
    expect(JSON.parse(out[1]!).method).toBe("_ais/steer_receipt");
    expect(JSON.parse(out[1]!).params.state).toBe("unconsumed_on_turn_end");
    expect(out[2]).toBe(endTurn(2));
  });

  test("an uncancelled empty end_turn still gets the notice", async () => {
    const { r } = relay(undefined);
    r.fromClient(prompt(1));
    const out = await r.fromAgent(endTurn(1));
    expect(JSON.parse(out[0]!).params.update.content.text).toBe(EMPTY_TURN_NOTICE);
  });
});

describe("mid-stream generic INVALID_ARGUMENT (code 400) recovery (agy)", () => {
  const generic400 = (id: number | string, message = "INVALID_ARGUMENT (code 400): Request contains an invalid argument.") =>
    JSON.stringify({ jsonrpc: "2.0", id, error: { code: TURN_FAILED_CODE, message } });
  const generic400InData = (id: number | string) =>
    JSON.stringify({ jsonrpc: "2.0", id, error: { code: TURN_FAILED_CODE, message: "Internal error", data: "INVALID_ARGUMENT (code 400): Request contains an invalid argument." } });

  function setup(opts: { recover?: boolean; maxRetries?: number } = {}) {
    const toAgent: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      toAgent: (line) => toAgent.push(line),
      log: (line) => logs.push(line),
      recoverMidstreamInvalidArgument: opts.recover ?? true,
      ...(opts.maxRetries !== undefined ? { maxMidstreamInvalidArgumentRetries: opts.maxRetries } : {}),
    });
    return { r, toAgent, logs };
  }

  test("matcher recognises generic INVALID_ARGUMENT (code 400) and rejects specific 400s", () => {
    expect(isGenericMidstreamInvalidArgument("INVALID_ARGUMENT (code 400): Request contains an invalid argument.")).toBe(true);
    expect(isGenericMidstreamInvalidArgument("invalid_argument: request contains an invalid argument")).toBe(true);
    expect(isGenericMidstreamInvalidArgument("code 400: Request contains an invalid argument.")).toBe(true);
    expect(isGenericMidstreamInvalidArgument("INVALID_ARGUMENT (code 400): Request contains an invalid argument: unsupported mime type")).toBe(false);
    expect(isGenericMidstreamInvalidArgument("INVALID_ARGUMENT (code 400): Request payload size exceeds the limit")).toBe(false);
    expect(isGenericMidstreamInvalidArgument("INVALID_ARGUMENT (code 400): Invalid tool schema in declaration")).toBe(false);
    expect(isGenericMidstreamInvalidArgument("Request contains an invalid argument.")).toBe(false);
  });

  test("recovers in-place with continue after model output or tool calls and completes the turn cleanly", async () => {
    const { r, toAgent, logs } = setup();
    r.fromClient(prompt(7));
    expect((await r.fromAgent(update("agent_thought_chunk"))).length).toBe(1);
    expect((await r.fromAgent(update("tool_call"))).length).toBe(1);

    // Mid-stream generic 400 is swallowed and replaced with an in-place "continue" prompt.
    expect(await r.fromAgent(generic400(7))).toEqual([]);
    expect(r.hasPrompt(7)).toBe(true);
    expect(toAgent).toHaveLength(1);
    const retryReq = JSON.parse(toAgent[0]!);
    expect(retryReq).toMatchObject({
      jsonrpc: "2.0",
      method: "session/prompt",
      params: { sessionId: "s1", prompt: [{ type: "text", text: "continue" }] },
    });

    // Continued turn streams more output and finishes cleanly with the client's original prompt id.
    expect((await r.fromAgent(update("agent_message_chunk"))).length).toBe(1);
    const finalOut = await r.fromAgent(endTurn(retryReq.id));
    expect(finalOut).toHaveLength(1);
    expect(JSON.parse(finalOut[0]!)).toEqual({ jsonrpc: "2.0", id: 7, result: { stopReason: "end_turn" } });
    expect(r.hasPrompt(7)).toBe(false);
    expect(logs.some((l) => l.includes('retrying in-place with "continue" (attempt 1/'))).toBe(true);
  });

  test("recovers when generic 400 detail arrives in JSON-RPC error.data", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(8));
    await r.fromAgent(update("agent_message_chunk"));
    expect(await r.fromAgent(generic400InData(8))).toEqual([]);
    expect(toAgent).toHaveLength(1);
    const retryReq = JSON.parse(toAgent[0]!);
    const finalOut = await r.fromAgent(endTurn(retryReq.id));
    expect(JSON.parse(finalOut[0]!)).toEqual({ jsonrpc: "2.0", id: 8, result: { stopReason: "end_turn" } });
  });

  test("pre-model generic 400 (no output or tool calls yet) fails honestly without retry", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(9));
    const errLine = generic400(9);
    const out = await r.fromAgent(errLine);
    expect(out).toEqual([errLine]);
    expect(toAgent).toEqual([]);
    expect(r.hasPrompt(9)).toBe(false);
  });

  test("specific non-generic 400 after model output fails honestly without retry", async () => {
    const { r, toAgent } = setup();
    for (const [id, msg] of [
      [10, "INVALID_ARGUMENT (code 400): Request payload size exceeds the limit."],
      [11, "INVALID_ARGUMENT (code 400): Invalid tool schema."],
      [12, "INVALID_ARGUMENT (code 400): Unsupported MIME type: application/octet-stream"],
    ] as const) {
      r.fromClient(prompt(id));
      await r.fromAgent(update("agent_message_chunk"));
      const errLine = generic400(id, msg);
      const out = await r.fromAgent(errLine);
      expect(out).toEqual([errLine]);
      expect(toAgent).toEqual([]);
      expect(r.hasPrompt(id)).toBe(false);
    }
  });

  test("exhausted retry bound fails honestly with the client prompt id", async () => {
    const { r, toAgent, logs } = setup({ maxRetries: 2 });
    r.fromClient(prompt(13));
    await r.fromAgent(update("tool_call"));

    // First failure -> retry 1/2.
    expect(await r.fromAgent(generic400(13))).toEqual([]);
    const retry1 = JSON.parse(toAgent[0]!);

    // Second failure -> retry 2/2.
    expect(await r.fromAgent(generic400(retry1.id))).toEqual([]);
    const retry2 = JSON.parse(toAgent[1]!);

    // Third failure -> exhausted, returns error mapped back to original prompt id 13.
    const out = await r.fromAgent(generic400(retry2.id));
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 13,
      error: { code: TURN_FAILED_CODE, message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument." },
    });
    expect(toAgent).toHaveLength(2);
    expect(r.hasPrompt(13)).toBe(false);
    expect(logs.some((l) => l.includes("persisted after 2 retries"))).toBe(true);
  });

  test("default retry cap matches MAX_MIDSTREAM_INVALID_ARGUMENT_RETRIES and option off passes through unchanged", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(14));
    await r.fromAgent(update("agent_message_chunk"));
    let currentId: number | string = 14;
    for (let i = 0; i < MAX_MIDSTREAM_INVALID_ARGUMENT_RETRIES; i++) {
      expect(await r.fromAgent(generic400(currentId))).toEqual([]);
      currentId = JSON.parse(toAgent[i]!).id;
    }
    const out = await r.fromAgent(generic400(currentId));
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!).id).toBe(14);
    expect(toAgent).toHaveLength(MAX_MIDSTREAM_INVALID_ARGUMENT_RETRIES);

    const disabled = setup({ recover: false });
    disabled.r.fromClient(prompt(15));
    await disabled.r.fromAgent(update("agent_message_chunk"));
    const errLine = generic400(15);
    expect(await disabled.r.fromAgent(errLine)).toEqual([errLine]);
    expect(disabled.toAgent).toEqual([]);
  });

  const textChunk = (text: string, sessionId = "s1") =>
    JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });

  test("warning matcher and hold-back helper accept agy warning variants and reject specific 400s and prose", () => {
    expect(isInvalidArgWarningLine("\n⚠ Request contains an invalid argument.\n")).toBe(true);
    expect(isInvalidArgWarningLine("⚠\uFE0F Request contains an invalid argument")).toBe(true);
    expect(isInvalidArgWarningLine("INVALID_ARGUMENT (code 400): Request contains an invalid argument.")).toBe(true);
    expect(isInvalidArgWarningLine("\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n")).toBe(true);
    expect(isInvalidArgWarningLine("Request contains an invalid argument.")).toBe(false);
    expect(isInvalidArgWarningLine("⚠ Request contains an invalid argument: invalid schema")).toBe(false);
    expect(isGenericMidstreamInvalidArgument("\n⚠ Request contains an invalid argument.\n")).toBe(true);
    expect(isGenericMidstreamInvalidArgument("⚠ Request contains an invalid argument: invalid schema")).toBe(false);

    expect(mayBeInvalidArgMessage("\n⚠ ")).toBe(true);
    expect(mayBeInvalidArgMessage("\n⚠ Request contains an ")).toBe(true);
    expect(mayBeInvalidArgMessage("\n⚠ Request contains an invalid argument.\n")).toBe(true);
    expect(mayBeInvalidArgMessage("\n⚠\uFE0F Request contains an invalid argument")).toBe(true);
    expect(mayBeInvalidArgMessage("INVALID_ARGUMENT (code 400): Request contains an ")).toBe(true);
    expect(mayBeInvalidArgMessage("⚠ Warning: check the logs")).toBe(false);
    expect(mayBeInvalidArgMessage("⚠ Request contains an invalid argument: bad schema")).toBe(false);
    expect(mayBeInvalidArgMessage("\n", true)).toBe(false);
    expect(mayBeInvalidArgMessage("\n⚠ ", true)).toBe(true);
  });

  test("suppresses leaked warning chunk when agy emits tool_call + warning + JSON-RPC INVALID_ARGUMENT (code 400)", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(20));
    expect((await r.fromAgent(update("tool_call"))).length).toBe(1);
    // Warning chunk is held back, never forwarded to client.
    expect(await r.fromAgent(textChunk("\n⚠ Request contains an invalid argument.\n"))).toEqual([]);
    // JSON-RPC error triggers recovery and discards the held warning.
    expect(await r.fromAgent(generic400(20))).toEqual([]);
    expect(toAgent).toHaveLength(1);
    const retryReq = JSON.parse(toAgent[0]!);
    expect(retryReq.params).toEqual({ sessionId: "s1", prompt: [{ type: "text", text: "continue" }] });
    // Recovered turn outputs cleanly and finishes with original prompt id.
    const good = textChunk("Recovered cleanly.");
    expect(await r.fromAgent(good)).toEqual([good]);
    const finalOut = await r.fromAgent(endTurn(retryReq.id));
    expect(finalOut).toHaveLength(1);
    expect(JSON.parse(finalOut[0]!)).toEqual({ jsonrpc: "2.0", id: 20, result: { stopReason: "end_turn" } });
  });

  test("suppresses warning chunk and recovers when agy emits tool_call + warning + end_turn (no JSON-RPC error)", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(21));
    expect((await r.fromAgent(update("tool_call"))).length).toBe(1);
    expect(await r.fromAgent(textChunk("\n⚠ Request contains an invalid argument.\n"))).toEqual([]);
    expect(await r.fromAgent(endTurn(21))).toEqual([]);
    expect(toAgent).toHaveLength(1);
    const retryReq = JSON.parse(toAgent[0]!);
    expect(retryReq.params).toEqual({ sessionId: "s1", prompt: [{ type: "text", text: "continue" }] });
    const good = textChunk("All done.");
    expect(await r.fromAgent(good)).toEqual([good]);
    const finalOut = await r.fromAgent(endTurn(retryReq.id));
    expect(JSON.parse(finalOut[0]!)).toEqual({ jsonrpc: "2.0", id: 21, result: { stopReason: "end_turn" } });
  });

  test("holds and suppresses chunked warning delivery across multiple agent_message_chunk updates", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(22));
    expect((await r.fromAgent(update("tool_call"))).length).toBe(1);
    expect(await r.fromAgent(textChunk("\n⚠ "))).toEqual([]);
    expect(await r.fromAgent(textChunk("Request contains an "))).toEqual([]);
    expect(await r.fromAgent(textChunk("invalid argument.\n"))).toEqual([]);
    expect(await r.fromAgent(generic400(22))).toEqual([]);
    expect(toAgent).toHaveLength(1);
    const retryReq = JSON.parse(toAgent[0]!);
    const finalOut = await r.fromAgent(endTurn(retryReq.id));
    expect(JSON.parse(finalOut[0]!)).toEqual({ jsonrpc: "2.0", id: 22, result: { stopReason: "end_turn" } });
  });

  test("suppresses warning chunk arriving mid-message after normal prose", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(23));
    const prose = textChunk("Working on it.");
    expect(await r.fromAgent(prose)).toEqual([prose]);
    expect(await r.fromAgent(textChunk("\n⚠ "))).toEqual([]);
    expect(await r.fromAgent(textChunk("Request contains an invalid argument.\n"))).toEqual([]);
    expect(await r.fromAgent(endTurn(23))).toEqual([]);
    expect(toAgent).toHaveLength(1);
    const retryReq = JSON.parse(toAgent[0]!);
    const finalOut = await r.fromAgent(endTurn(retryReq.id));
    expect(JSON.parse(finalOut[0]!)).toEqual({ jsonrpc: "2.0", id: 23, result: { stopReason: "end_turn" } });
  });

  test("retries exhausted surfaces the error honestly for both JSON-RPC error and end_turn warning", async () => {
    // JSON-RPC error path
    const rpc = setup({ maxRetries: 1 });
    rpc.r.fromClient(prompt(24));
    await rpc.r.fromAgent(update("tool_call"));
    expect(await rpc.r.fromAgent(textChunk("\n⚠ Request contains an invalid argument.\n"))).toEqual([]);
    expect(await rpc.r.fromAgent(generic400(24))).toEqual([]);
    const retry1 = JSON.parse(rpc.toAgent[0]!);
    const warnLine = textChunk("\n⚠ Request contains an invalid argument.\n");
    expect(await rpc.r.fromAgent(warnLine)).toEqual([]);
    const outRpc = await rpc.r.fromAgent(generic400(retry1.id));
    expect(outRpc).toHaveLength(2);
    expect(outRpc[0]).toBe(warnLine);
    expect(JSON.parse(outRpc[1]!)).toMatchObject({ id: 24, error: { code: TURN_FAILED_CODE, message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument." } });

    // end_turn warning path converts exhausted turn into a JSON-RPC error instead of silent end_turn
    const end = setup({ maxRetries: 1 });
    end.r.fromClient(prompt(25));
    await end.r.fromAgent(update("tool_call"));
    expect(await end.r.fromAgent(textChunk("\n⚠ Request contains an invalid argument.\n"))).toEqual([]);
    expect(await end.r.fromAgent(endTurn(25))).toEqual([]);
    const endRetry1 = JSON.parse(end.toAgent[0]!);
    expect(await end.r.fromAgent(textChunk("\n⚠ Request contains an invalid argument.\n"))).toEqual([]);
    const outEnd = await end.r.fromAgent(endTurn(endRetry1.id));
    expect(outEnd).toHaveLength(1);
    expect(JSON.parse(outEnd[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 25,
      error: {
        code: TURN_FAILED_CODE,
        message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
        data: { source: ERROR_SOURCE, code: "invalid_argument", status: 400 },
      },
    });
  });

  test("pre-model warning (no prior output/tool calls) does not retry and converts end_turn into a structured error", async () => {
    // Pre-model warning + JSON-RPC error (with limitInMessage enabled too, as on agy) must not retry.
    const toAgent: string[] = [];
    const r = new AcpRelay({ toAgent: (l) => toAgent.push(l), limitInMessage: true, recoverMidstreamInvalidArgument: true });
    r.fromClient(prompt(26));
    const p1 = textChunk("\n⚠ ");
    const p2 = textChunk("Request contains an invalid argument.\n");
    expect(await r.fromAgent(p1)).toEqual([]);
    expect(await r.fromAgent(p2)).toEqual([]);
    const errLine = generic400(26);
    expect(await r.fromAgent(errLine)).toEqual([p1, p2, errLine]);
    expect(toAgent).toEqual([]);

    // Pre-model warning + end_turn (single chunk) must NOT retry, must suppress the warning chunk, and must fail the turn.
    r.fromClient(prompt(261));
    expect(await r.fromAgent(textChunk("⚠ Request contains an invalid argument."))).toEqual([]);
    const outSingle = await r.fromAgent(endTurn(261));
    expect(outSingle).toHaveLength(1);
    expect(JSON.parse(outSingle[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 261,
      error: {
        code: TURN_FAILED_CODE,
        message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
        data: { source: ERROR_SOURCE, code: "invalid_argument", status: 400 },
      },
    });
    expect(toAgent).toEqual([]);

    // Pre-model warning + end_turn (chunked with leading newline) must also suppress and fail without retry.
    r.fromClient(prompt(262));
    expect(await r.fromAgent(textChunk("\n⚠ "))).toEqual([]);
    expect(await r.fromAgent(textChunk("Request contains an invalid argument.\n"))).toEqual([]);
    const outChunked = await r.fromAgent(endTurn(262));
    expect(outChunked).toHaveLength(1);
    expect(JSON.parse(outChunked[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 262,
      error: {
        code: TURN_FAILED_CODE,
        message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
        data: { source: ERROR_SOURCE, code: "invalid_argument", status: 400 },
      },
    });
    expect(toAgent).toEqual([]);

    // Specific 400 after tool_call is released immediately and fails honestly without retry.
    const spec = setup();
    spec.r.fromClient(prompt(27));
    await spec.r.fromAgent(update("tool_call"));
    const specificWarn = textChunk("\n⚠ Request contains an invalid argument: invalid schema\n");
    expect(await spec.r.fromAgent(specificWarn)).toEqual([specificWarn]);
    const specificErr = generic400(27, "INVALID_ARGUMENT (code 400): Request contains an invalid argument: invalid schema");
    expect(await spec.r.fromAgent(specificErr)).toEqual([specificErr]);
    expect(spec.toAgent).toEqual([]);
  });

  test("normal prose starting with warning sign is released immediately without getting stuck", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(28));
    await r.fromAgent(update("tool_call"));
    const single = textChunk("⚠ Warning: check the logs");
    expect(await r.fromAgent(single)).toEqual([single]);

    // Also when split across chunks: "⚠ " then "Warning: check the logs"
    const r2 = setup();
    r2.r.fromClient(prompt(29));
    await r2.r.fromAgent(update("tool_call"));
    const c1 = textChunk("⚠ ");
    const c2 = textChunk("Warning: check the logs");
    expect(await r2.r.fromAgent(c1)).toEqual([]);
    expect(await r2.r.fromAgent(c2)).toEqual([c1, c2]);
    expect(await r2.r.fromAgent(endTurn(29))).toEqual([endTurn(29)]);
    expect(toAgent).toEqual([]);
    expect(r2.toAgent).toEqual([]);
  });

  test("network issue matcher and hold-back helper accept agy warning variants and reject prose", () => {
    expect(isNetworkIssueWarningLine("⚠ There was a network issue connecting to the server, please try again.")).toBe(true);
    expect(isNetworkIssueWarningLine("\n⚠\uFE0F There was a network issue connecting to the server, please try again\n")).toBe(true);
    expect(isNetworkIssueWarningLine("There was a network issue connecting to the server, please try again.")).toBe(false);
    expect(isNetworkIssueWarningLine("⚠ There was a network issue connecting to the server, please try again. Extra text.")).toBe(false);
    expect(isTransientNetworkIssueError("There was a network issue connecting to the server, please try again.")).toBe(true);
    expect(isTransientNetworkIssueError("⚠ There was a network issue connecting to the server, please try again.")).toBe(true);
    expect(isTransientNetworkIssueError("There was a network issue connecting to the server, please try again: certificate revoked")).toBe(false);

    expect(mayBeNetworkIssueMessage("\n⚠ ")).toBe(true);
    expect(mayBeNetworkIssueMessage("\n⚠ There was a network issue ")).toBe(true);
    expect(mayBeNetworkIssueMessage("⚠\uFE0F There was a network issue connecting to the server, please try again.\n")).toBe(true);
    expect(mayBeNetworkIssueMessage("There was a network issue connecting to the server, please try again.")).toBe(false);
    expect(mayBeNetworkIssueMessage("⚠ Warning: there was a network issue")).toBe(false);
    expect(mayBeNetworkIssueMessage("\n", true)).toBe(false);
    expect(mayBeNetworkIssueMessage("\n⚠ ", true)).toBe(true);
  });

  test("holds and recovers in-place with continue when agy emits network issue warning after tool calls or real output", async () => {
    const toAgent: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({ toAgent: (l) => toAgent.push(l), log: (l) => logs.push(l), limitInMessage: true, recoverMidstreamInvalidArgument: true });

    // After tool_call, split across chunks, followed by end_turn.
    r.fromClient(prompt(30));
    expect((await r.fromAgent(update("tool_call"))).length).toBe(1);
    expect(await r.fromAgent(textChunk("\n⚠ "))).toEqual([]);
    expect(await r.fromAgent(textChunk("There was a network issue "))).toEqual([]);
    expect(await r.fromAgent(textChunk("connecting to the server, please try again.\n"))).toEqual([]);
    expect(await r.fromAgent(endTurn(30))).toEqual([]);
    expect(toAgent).toHaveLength(1);
    const retry1 = JSON.parse(toAgent[0]!);
    expect(retry1.params).toEqual({ sessionId: "s1", prompt: [{ type: "text", text: "continue" }] });
    const recovered = textChunk("Continued after reconnect.");
    expect(await r.fromAgent(recovered)).toEqual([recovered]);
    expect(JSON.parse((await r.fromAgent(endTurn(retry1.id)))[0]!)).toEqual({ jsonrpc: "2.0", id: 30, result: { stopReason: "end_turn" } });
    expect(logs.some((l) => l.includes("transient network issue") && l.includes('retrying in-place with "continue"'))).toBe(true);

    // After real prose output, followed by standalone warning + end_turn.
    r.fromClient(prompt(31));
    const prose = textChunk("Checking the build.");
    expect(await r.fromAgent(prose)).toEqual([prose]);
    expect(await r.fromAgent(textChunk("\n⚠ There was a network issue connecting to the server, please try again.\n"))).toEqual([]);
    expect(await r.fromAgent(endTurn(31))).toEqual([]);
    expect(toAgent).toHaveLength(2);
    const retry2 = JSON.parse(toAgent[1]!);
    expect(JSON.parse((await r.fromAgent(endTurn(retry2.id)))[0]!)).toEqual({ jsonrpc: "2.0", id: 31, result: { stopReason: "end_turn" } });

    // As a JSON-RPC error after tool_call.
    r.fromClient(prompt(32));
    await r.fromAgent(update("tool_call"));
    expect(await r.fromAgent(generic400(32, "There was a network issue connecting to the server, please try again."))).toEqual([]);
    expect(toAgent).toHaveLength(3);
    const retry3 = JSON.parse(toAgent[2]!);
    expect(JSON.parse((await r.fromAgent(endTurn(retry3.id)))[0]!)).toEqual({ jsonrpc: "2.0", id: 32, result: { stopReason: "end_turn" } });
  });

  test("network issue retries exhausted converts end_turn into a structured JSON-RPC error", async () => {
    const { r, toAgent, logs } = setup({ maxRetries: 1 });
    r.fromClient(prompt(33));
    await r.fromAgent(update("tool_call"));
    expect(await r.fromAgent(textChunk("⚠ There was a network issue connecting to the server, please try again."))).toEqual([]);
    expect(await r.fromAgent(endTurn(33))).toEqual([]);
    const retry1 = JSON.parse(toAgent[0]!);
    expect(await r.fromAgent(textChunk("⚠ There was a network issue connecting to the server, please try again."))).toEqual([]);
    const out = await r.fromAgent(endTurn(retry1.id));
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 33,
      error: {
        code: TURN_FAILED_CODE,
        message: "There was a network issue connecting to the server, please try again.",
        data: { source: ERROR_SOURCE, code: "network_issue", retryable: true },
      },
    });
    expect(logs.some((l) => l.includes("transient network issue persisted after 1 retries"))).toBe(true);
  });

  test("network issue retries exhausted after real prose holds mid-message warning and fails turn", async () => {
    const { r, toAgent, logs } = setup({ maxRetries: 1 });
    r.fromClient(prompt(331));
    const prose = textChunk("Checking the cluster state.");
    expect(await r.fromAgent(prose)).toEqual([prose]);
    expect(await r.fromAgent(textChunk("\n⚠ There was a network issue connecting to the server, please try again."))).toEqual([]);
    expect(await r.fromAgent(endTurn(331))).toEqual([]);
    expect(toAgent).toHaveLength(1);
    const retry1 = JSON.parse(toAgent[0]!);
    const prose2 = textChunk("Still checking.");
    expect(await r.fromAgent(prose2)).toEqual([prose2]);
    expect(await r.fromAgent(textChunk("\n⚠ There was a network issue connecting to the server, please try again."))).toEqual([]);
    const out = await r.fromAgent(endTurn(retry1.id));
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 331,
      error: {
        code: TURN_FAILED_CODE,
        message: "There was a network issue connecting to the server, please try again.",
        data: { source: ERROR_SOURCE, code: "network_issue", retryable: true },
      },
    });
    expect(logs.some((l) => l.includes("transient network issue persisted after 1 retries"))).toBe(true);
  });

  test("zero-output network issue warning + end_turn suppresses warning and fails turn without retry", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({ toAgent: (l) => toAgent.push(l), limitInMessage: true, recoverMidstreamInvalidArgument: true });

    // Single chunk
    r.fromClient(prompt(35));
    expect(await r.fromAgent(textChunk("⚠ There was a network issue connecting to the server, please try again."))).toEqual([]);
    const out = await r.fromAgent(endTurn(35));
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 35,
      error: {
        code: TURN_FAILED_CODE,
        message: "There was a network issue connecting to the server, please try again.",
        data: { source: ERROR_SOURCE, code: "network_issue", retryable: true },
      },
    });
    expect(toAgent).toEqual([]);

    // Split across chunks with leading newline
    r.fromClient(prompt(36));
    expect(await r.fromAgent(textChunk("\n⚠ "))).toEqual([]);
    expect(await r.fromAgent(textChunk("There was a network issue connecting to the server, please try again.\n"))).toEqual([]);
    const outChunked = await r.fromAgent(endTurn(36));
    expect(outChunked).toHaveLength(1);
    expect(JSON.parse(outChunked[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 36,
      error: {
        code: TURN_FAILED_CODE,
        message: "There was a network issue connecting to the server, please try again.",
        data: { source: ERROR_SOURCE, code: "network_issue", retryable: true },
      },
    });
    expect(toAgent).toEqual([]);
  });

  test("normal prose starting with warning sign on a zero-output turn is released normally and completes with end_turn", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({ toAgent: (l) => toAgent.push(l), limitInMessage: true, recoverMidstreamInvalidArgument: true });

    // Single chunk
    r.fromClient(prompt(37));
    const single = textChunk("⚠ Note: here is the summary");
    expect(await r.fromAgent(single)).toEqual([single]);
    expect(await r.fromAgent(endTurn(37))).toEqual([endTurn(37)]);
    expect(toAgent).toEqual([]);

    // Split across chunks ("⚠ " then "Note: here is the summary")
    r.fromClient(prompt(38));
    const c1 = textChunk("⚠ ");
    const c2 = textChunk("Note: here is the summary");
    expect(await r.fromAgent(c1)).toEqual([]);
    expect(await r.fromAgent(c2)).toEqual([c1, c2]);
    expect(await r.fromAgent(endTurn(38))).toEqual([endTurn(38)]);
    expect(toAgent).toEqual([]);
  });

  test("normal prose mentioning network issue is never held or swallowed", async () => {
    const { r, toAgent } = setup();
    r.fromClient(prompt(34));
    await r.fromAgent(update("tool_call"));
    const plain = textChunk("There was a network issue connecting to the server, please try again.");
    expect(await r.fromAgent(plain)).toEqual([plain]);
    const prose = textChunk("I investigated the network issue and fixed the retry logic.");
    expect(await r.fromAgent(prose)).toEqual([prose]);
    expect(await r.fromAgent(endTurn(34))).toEqual([endTurn(34)]);
    expect(toAgent).toEqual([]);
  });
});

describe("silence keepalive and active tool progress (mo-6c8iie)", () => {
  const toolUpdate = (sessionUpdate: "tool_call" | "tool_call_update", extra: Record<string, unknown>, sessionId = "s1") =>
    JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate, ...extra } } });

  test("formatElapsed formats seconds, minutes and hours cleanly", () => {
    expect(formatElapsed(-5)).toBe("0s");
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(950)).toBe("0s");
    expect(formatElapsed(45_000)).toBe("45s");
    expect(formatElapsed(60_000)).toBe("1m");
    expect(formatElapsed(90_000)).toBe("1m 30s");
    expect(formatElapsed(3_600_000)).toBe("1h");
    expect(formatElapsed(3_720_000)).toBe("1h 2m");
  });

  test("returns nothing when no prompt is open or when the prompt is cancelled", async () => {
    const now = 1_000_000;
    const r = new AcpRelay({ now: () => now });
    expect(await r.buildKeepaliveLines()).toEqual([]);

    r.fromClient(prompt(1));
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }));
    expect(await r.buildKeepaliveLines()).toEqual([]);
  });

  test("emits non-polluting empty agent_thought_chunk keepalive when no tool call is open", async () => {
    let now = 1_000_000;
    const r = new AcpRelay({ now: () => now });
    r.fromClient(prompt(1));
    now += 30_000;
    const lines = await r.buildKeepaliveLines();
    expect(lines).toHaveLength(1);
    const msg = JSON.parse(lines[0]!);
    expect(msg).toEqual({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "" },
          _meta: { "ais/keepalive": true, elapsedMs: 30_000 },
        },
      },
    });
    // Keepalive must never count as real agent output.
    const done = await r.fromAgent(endTurn(1));
    expect(done).toHaveLength(2);
    expect(JSON.parse(done[0]!).params.update.content.text).toBe(EMPTY_TURN_NOTICE);
  });

  test("tracks active tool calls and emits redacted tool_call_update heartbeats with live output", async () => {
    let now = 1_000_000;
    let nextOutput: string | undefined;
    const r = new AcpRelay({
      now: () => now,
      adapter: {
        promptStarting: () => ({ mark: 1 }),
        pollToolOutput: async () => nextOutput,
      },
    });
    r.fromClient(prompt(1));
    await r.fromAgent(toolUpdate("tool_call", { toolCallId: "tc-1", title: "Run tests", kind: "execute", status: "pending" }));
    expect(r.activeToolCalls("s1")).toHaveLength(1);

    // Pending tool preserves its tracked "pending" status and does not overwrite title.
    now += 15_000;
    const hbPending = JSON.parse((await r.buildKeepaliveLines())[0]!);
    expect(hbPending).toEqual({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "pending",
          _meta: { "ais/keepalive": true, elapsedMs: 15_000 },
        },
      },
    });

    await r.fromAgent(toolUpdate("tool_call_update", { toolCallId: "tc-1", status: "in_progress" }));
    now += 45_000;
    const hb1 = JSON.parse((await r.buildKeepaliveLines())[0]!);
    expect(hb1).toEqual({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "in_progress",
          _meta: { "ais/keepalive": true, elapsedMs: 60_000 },
        },
      },
    });

    // Live command output is included, preserves newlines, accumulates across polls, and redacts secrets.
    nextOutput = "line 1\nrunning with Authorization: Bearer SYNTHETIC_FIXTURE_secret_token_1234567890\n";
    now += 30_000;
    const hb2 = JSON.parse((await r.buildKeepaliveLines())[0]!);
    expect(hb2.params.update.sessionUpdate).toBe("tool_call_update");
    expect(hb2.params.update.status).toBe("in_progress");
    expect(hb2.params.update.title).toBeUndefined();
    const streamed = hb2.params.update.content[0].content.text as string;
    expect(streamed).not.toContain("SYNTHETIC_FIXTURE_secret_token_1234567890");
    expect(streamed).toContain("line 1\nrunning with");

    nextOutput = "line 3\n";
    now += 30_000;
    const hb3 = JSON.parse((await r.buildKeepaliveLines())[0]!);
    expect(hb3.params.update.content[0].content.text).toContain("line 1\nrunning with");
    expect(hb3.params.update.content[0].content.text).toContain("\nline 3");

    // Completing the tool call removes it from active tracking.
    await r.fromAgent(toolUpdate("tool_call_update", { toolCallId: "tc-1", status: "completed" }));
    expect(r.activeToolCalls("s1")).toHaveLength(0);

    // Completing the prompt clears any remaining tool calls.
    await r.fromAgent(toolUpdate("tool_call", { toolCallId: "tc-2", title: "Lint", status: "in_progress" }));
    expect(r.activeToolCalls("s1")).toHaveLength(1);
    await r.fromAgent(endTurn(1));
    expect(r.activeToolCalls("s1")).toHaveLength(0);
    expect(await r.buildKeepaliveLines()).toEqual([]);
  });

  test("does not emit a stray keepalive if the prompt closes, is cancelled, or the tool finishes during pollToolOutput", async () => {
    // Case 1: prompt ends during pollToolOutput.
    {
      let finishPoll!: (value: string | undefined) => void;
      const r = new AcpRelay({
        adapter: {
          promptStarting: () => ({}),
          pollToolOutput: () => new Promise<string | undefined>((res) => { finishPoll = res; }),
        },
      });
      r.fromClient(prompt(1));
      await r.fromAgent(toolUpdate("tool_call", { toolCallId: "tc-1", title: "Build", status: "in_progress" }));
      const pending = r.buildKeepaliveLines();
      await r.fromAgent(endTurn(1));
      finishPoll("late output\n");
      expect(await pending).toEqual([]);
    }

    // Case 2: session/cancel arrives during pollToolOutput.
    {
      let finishPoll!: (value: string | undefined) => void;
      const r = new AcpRelay({
        adapter: {
          promptStarting: () => ({}),
          pollToolOutput: () => new Promise<string | undefined>((res) => { finishPoll = res; }),
        },
      });
      r.fromClient(prompt(1));
      await r.fromAgent(toolUpdate("tool_call", { toolCallId: "tc-1", title: "Build", status: "in_progress" }));
      const pending = r.buildKeepaliveLines();
      r.fromClient(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }));
      finishPoll("late output\n");
      expect(await pending).toEqual([]);
    }

    // Case 3: tool completes during pollToolOutput -> must never reopen the finished tool card.
    {
      let finishPoll!: (value: string | undefined) => void;
      const r = new AcpRelay({
        adapter: {
          promptStarting: () => ({}),
          pollToolOutput: () => new Promise<string | undefined>((res) => { finishPoll = res; }),
        },
      });
      r.fromClient(prompt(1));
      await r.fromAgent(toolUpdate("tool_call", { toolCallId: "tc-1", title: "Build", status: "in_progress" }));
      const pending = r.buildKeepaliveLines();
      await r.fromAgent(toolUpdate("tool_call_update", { toolCallId: "tc-1", status: "completed" }));
      finishPoll("late output\n");
      expect(await pending).toEqual([]);
    }

    // Case 4: filterValidKeepalives drops entries for a finished session or completed tool even if another session stays open.
    {
      const r = new AcpRelay();
      r.fromClient(prompt(1, "s1"));
      r.fromClient(prompt(2, "s2"));
      await r.fromAgent(toolUpdate("tool_call", { toolCallId: "tc-a", title: "A", status: "in_progress" }, "s1"));
      await r.fromAgent(toolUpdate("tool_call", { toolCallId: "tc-b", title: "B", status: "in_progress" }, "s2"));
      const entries = await r.buildKeepaliveEntries();
      expect(entries).toHaveLength(2);
      await r.fromAgent(toolUpdate("tool_call_update", { toolCallId: "tc-a", status: "completed" }, "s1"));
      const valid = r.filterValidKeepalives(entries);
      expect(valid).toHaveLength(1);
      expect(JSON.parse(valid[0]!).params.sessionId).toBe("s2");
    }
  });

  test("steer drops previous turn tools, late statusless update cannot reopen completed tool, and filterValidKeepalives rejects stale tool status", async () => {
    let now = 10_000;
    const r = new AcpRelay({ now: () => now });

    // 1. Steer: prompt 1 opens tool `old`, prompt 2 steers, late in_progress update for `old` arrives before prompt 1 cancels.
    r.fromClient(prompt(1));
    await r.fromAgent(toolUpdate("tool_call", { toolCallId: "old", title: "Old Build", status: "in_progress" }));
    await r.fromAgent(toolUpdate("tool_call", { toolCallId: "done", title: "Old Lint", status: "in_progress" }));
    await r.fromAgent(toolUpdate("tool_call_update", { toolCallId: "done", status: "completed" }));
    expect(r.activeToolCalls("s1")).toHaveLength(1);
    r.fromClient(prompt(2));
    expect(r.activeToolCalls("s1")).toHaveLength(0);
    // Late turn-1 updates after steer must not reopen either `old` or `done`.
    await r.fromAgent(toolUpdate("tool_call_update", { toolCallId: "old", status: "in_progress" }));
    await r.fromAgent(toolUpdate("tool_call_update", { toolCallId: "done", title: "Old Lint (late)" }));
    expect(r.activeToolCalls("s1")).toHaveLength(0);
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "cancelled" } }));
    now = 40_000;
    const afterSteer = await r.buildKeepaliveLines();
    expect(afterSteer).toHaveLength(1);
    expect(JSON.parse(afterSteer[0]!).params.update.sessionUpdate).toBe("agent_thought_chunk");

    // 2. Late statusless tool_call_update after completed cannot reopen the finished tool card.
    await r.fromAgent(toolUpdate("tool_call", { toolCallId: "tc-done", title: "Lint", status: "in_progress" }));
    await r.fromAgent(toolUpdate("tool_call_update", { toolCallId: "tc-done", status: "completed" }));
    expect(r.activeToolCalls("s1")).toHaveLength(0);
    await r.fromAgent(toolUpdate("tool_call_update", { toolCallId: "tc-done", title: "Lint (late)" }));
    expect(r.activeToolCalls("s1")).toHaveLength(0);

    // 3. filterValidKeepalives drops a queued `pending` keepalive after the tool transitioned to `in_progress`.
    await r.fromAgent(toolUpdate("tool_call", { toolCallId: "tc-status", title: "Deploy", status: "pending" }));
    const entries = await r.buildKeepaliveEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.toolStatus).toBe("pending");
    await r.fromAgent(toolUpdate("tool_call_update", { toolCallId: "tc-status", status: "in_progress" }));
    expect(r.filterValidKeepalives(entries)).toEqual([]);
  });

  test("resetAfterAgentRestart clears tracked active tool calls", async () => {
    const r = new AcpRelay();
    r.fromClient(prompt(1));
    await r.fromAgent(toolUpdate("tool_call", { toolCallId: "tc-1", title: "Build", status: "in_progress" }));
    expect(r.activeToolCalls("s1")).toHaveLength(1);
    r.resetAfterAgentRestart();
    expect(r.activeToolCalls("s1")).toHaveLength(0);
  });
});

describe("pending: session fail-fast and bounded session/load|resume timeouts (mo-wxpkpd)", () => {
  test("isPendingSessionId matches pending: prefix only", () => {
    expect(isPendingSessionId("pending:")).toBe(true);
    expect(isPendingSessionId("pending:thread:abc123")).toBe(true);
    expect(isPendingSessionId("session_real_123")).toBe(false);
    expect(isPendingSessionId("my-pending:123")).toBe(false);
  });

  test("DEFAULT_SESSION_RESUME_TIMEOUT_MS is 45 seconds", () => {
    expect(DEFAULT_SESSION_RESUME_TIMEOUT_MS).toBe(45_000);
  });

  test("pending: session/load and session/resume fail fast (0 ms) without forwarding to agent", () => {
    const toClient: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({ toClient: (l) => toClient.push(l), log: (l) => logs.push(l) });

    for (const [id, method, sessionId] of [
      [1, "session/load", "pending:thread:SYNTHETIC_FIXTURE_1"],
      ["req-2", "session/resume", "pending:SYNTHETIC_FIXTURE_2"],
    ] as const) {
      const req = JSON.stringify({ jsonrpc: "2.0", id, method, params: { sessionId, cwd: "/work" } });
      expect(r.fromClient(req)).toBeNull();
    }

    expect(toClient).toHaveLength(2);
    expect(JSON.parse(toClient[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: SESSION_RESUME_ERROR_CODE,
        message: "Session not found: placeholder pending sessionId cannot be resumed",
        data: { source: ERROR_SOURCE, reason: "pending_session_id", method: "session/load", sessionId: "pending:thread:SYNTHETIC_FIXTURE_1" },
      },
    });
    expect(JSON.parse(toClient[1]!)).toEqual({
      jsonrpc: "2.0",
      id: "req-2",
      error: {
        code: SESSION_RESUME_ERROR_CODE,
        message: "Session not found: placeholder pending sessionId cannot be resumed",
        data: { source: ERROR_SOURCE, reason: "pending_session_id", method: "session/resume", sessionId: "pending:SYNTHETIC_FIXTURE_2" },
      },
    });
    expect(logs.some((l) => l.includes("0 ms fail-fast"))).toBe(true);
  });

  test("pending: session/load does not trigger browserEntry injection or buffer leak without toClient", () => {
    let browserCalled = false;
    const r = new AcpRelay({
      browserEntry: () => {
        browserCalled = true;
        return { name: "ais-browser", type: "http", url: "http://example.invalid/mcp" };
      },
    });
    expect(r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "session/load", params: { sessionId: "pending:thread:x", cwd: "/w" } }))).toBeNull();
    expect(browserCalled).toBe(false);
    const buffered = r.takeClientLines();
    expect(buffered).toHaveLength(1);
    expect(JSON.parse(buffered[0]!).error.data.reason).toBe("pending_session_id");
    expect(r.takeClientLines()).toEqual([]);
  });

  test("stale session/resume times out with bounded error and suppresses late agent response", async () => {
    const toClient: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      toClient: (l) => toClient.push(l),
      log: (l) => logs.push(l),
      sessionResumeTimeoutMs: 40,
    });

    const req = JSON.stringify({ jsonrpc: "2.0", id: 42, method: "session/resume", params: { sessionId: "real_sess_stale", cwd: "/w" } });
    expect(r.fromClient(req)).toBeUndefined();
    expect(toClient).toEqual([]);

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(toClient).toHaveLength(1);
    expect(JSON.parse(toClient[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 42,
      error: {
        code: SESSION_RESUME_ERROR_CODE,
        message: "session/resume timed out after 0s for session real_sess_stale",
        data: { source: ERROR_SOURCE, reason: "session_resume_timeout", method: "session/resume", sessionId: "real_sess_stale", timeoutMs: 40 },
      },
    });

    // Late response from the child must be dropped (no double reply).
    expect(await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 42, result: { sessionId: "real_sess_stale" } }))).toEqual([]);
    expect(logs.some((l) => l.includes("dropped late response"))).toBe(true);
    r.clearSessionLoadTimers();
  });

  test("normal fast session/load passes through unchanged and clears timeout timer", async () => {
    const toClient: string[] = [];
    const r = new AcpRelay({
      toClient: (l) => toClient.push(l),
      sessionResumeTimeoutMs: 60,
    });

    const req = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/load", params: { sessionId: "real_sess_fast", cwd: "/w" } });
    expect(r.fromClient(req)).toBeUndefined();

    // Response contains no "session/" substring, testing the fromAgent fast-path guard.
    const resp = JSON.stringify({ jsonrpc: "2.0", id: 7, result: {} });
    expect(await r.fromAgent(resp)).toEqual([resp]);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(toClient).toEqual([]);
  });

  test("resetAfterAgentRestart settles pending session/load with agent_restarted error and cancels timer", async () => {
    const toClient: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      toClient: (l) => toClient.push(l),
      log: (l) => logs.push(l),
      sessionResumeTimeoutMs: 60,
    });

    const req = JSON.stringify({ jsonrpc: "2.0", id: 55, method: "session/load", params: { sessionId: "real_sess_exit0", cwd: "/w" } });
    expect(r.fromClient(req)).toBeUndefined();
    r.resetAfterAgentRestart();

    expect(toClient).toHaveLength(1);
    expect(JSON.parse(toClient[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 55,
      error: {
        code: SESSION_RESUME_ERROR_CODE,
        message: "session/load aborted: agent process restarted while loading session real_sess_exit0",
        data: { source: ERROR_SOURCE, reason: "agent_restarted", method: "session/load", sessionId: "real_sess_exit0" },
      },
    });
    expect(logs.some((l) => l.includes("agent process restarted"))).toBe(true);

    // Timer was cancelled: no second error after the timeout window passes.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(toClient).toHaveLength(1);
  });

  test("reusing a JSON-RPC request id after a session/load timeout does not drop the new reply", async () => {
    const toClient: string[] = [];
    const r = new AcpRelay({
      toClient: (l) => toClient.push(l),
      sessionResumeTimeoutMs: 30,
    });

    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "session/load", params: { sessionId: "real_sess_old", cwd: "/w" } }));
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(toClient).toHaveLength(1);

    // Reusing id 99 for a new session/load must clear the stale timeout marker so its valid reply passes through.
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "session/load", params: { sessionId: "real_sess_new", cwd: "/w" } }));
    const ok = JSON.stringify({ jsonrpc: "2.0", id: 99, result: {} });
    expect(await r.fromAgent(ok)).toEqual([ok]);
    r.clearSessionLoadTimers();
  });
});

describe("turn.agent_busy retry on session/prompt (mo-1dbrbp)", () => {
  const busyError = (id: number | string, overrides?: Record<string, unknown>) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32600,
        message: "Invalid request",
        data: { code: "turn.agent_busy", message: "another turn is already in progress" },
        ...overrides,
      },
    });

  test("isTurnAgentBusyError matches turn.agent_busy and busy message, rejects unrelated errors", () => {
    expect(isTurnAgentBusyError({ code: -32600, message: "Invalid request", data: { code: "turn.agent_busy", message: "another turn is already in progress" } })).toBe(true);
    expect(isTurnAgentBusyError({ code: -32600, message: "Invalid request", data: { code: "TURN.AGENT_BUSY" } })).toBe(true);
    expect(isTurnAgentBusyError({ code: -32600, message: "another turn is already in progress" })).toBe(true);
    expect(isTurnAgentBusyError({ code: -32600, message: "Invalid request", data: "Another Turn Is Already In Progress" })).toBe(true);

    // Negative cases: unrelated Invalid request, malformed params, permission wait, non-objects.
    expect(isTurnAgentBusyError({ code: -32600, message: "Invalid request", data: { message: "missing sessionId" } })).toBe(false);
    expect(isTurnAgentBusyError({ code: -32602, message: "Invalid params" })).toBe(false);
    expect(isTurnAgentBusyError({ code: -32603, message: "the running prompt is waiting for a permission or question answer" })).toBe(false);
    expect(isTurnAgentBusyError("another turn is already in progress")).toBe(false);
    expect(isTurnAgentBusyError(null)).toBe(false);
  });

  test("retries transient turn.agent_busy with default options (provider parity) and returns only final end_turn", async () => {
    const toAgent: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      log: (l) => logs.push(l),
    });
    expect(DEFAULT_TURN_BUSY_RETRY_DELAYS_MS).toEqual([250, 500, 1000, 1500, 2000]);

    const origPrompt = prompt(42, "s1");
    r.fromClient(origPrompt);

    // First rejection with default options: suppressed, 250ms timer scheduled.
    expect(await r.fromAgent(busyError(42))).toEqual([]);
    expect(r.hasPrompt(42)).toBe(true);
    await new Promise((res) => setTimeout(res, 290));
    expect(toAgent).toHaveLength(1);
    const retry1 = JSON.parse(toAgent[0]!);
    expect(retry1.method).toBe("session/prompt");
    expect(retry1.id).not.toBe(42);
    expect(retry1.params).toEqual(JSON.parse(origPrompt).params);

    // Retry1 succeeds with text + end_turn mapped back to client id 42.
    await r.fromAgent(update("agent_message_chunk", "s1"));
    const finalOut = await r.fromAgent(endTurn(retry1.id));
    expect(finalOut).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 42, result: { stopReason: "end_turn" } })]);
    expect(r.hasPrompt(42)).toBe(false);
    expect(logs).toEqual([
      "acp-relay: turn.agent_busy on session/prompt; retrying in 250ms (attempt 1/5)",
    ]);
  });

  test("retries multiple consecutive turn.agent_busy rejections with configured backoff", async () => {
    const toAgent: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      log: (l) => logs.push(l),
      turnBusyRetryDelaysMs: [5, 5, 5],
    });

    const origPrompt = prompt(43, "s1");
    r.fromClient(origPrompt);
    expect(await r.fromAgent(busyError(43))).toEqual([]);
    await new Promise((res) => setTimeout(res, 20));
    const retry1 = JSON.parse(toAgent[0]!);
    expect(await r.fromAgent(busyError(retry1.id))).toEqual([]);
    await new Promise((res) => setTimeout(res, 20));
    const retry2 = JSON.parse(toAgent[1]!);
    expect(retry2.id).not.toBe(retry1.id);
    expect(retry2.params).toEqual(JSON.parse(origPrompt).params);

    await r.fromAgent(update("agent_message_chunk", "s1"));
    const finalOut = await r.fromAgent(endTurn(retry2.id));
    expect(finalOut).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 43, result: { stopReason: "end_turn" } })]);
    expect(logs).toEqual([
      "acp-relay: turn.agent_busy on session/prompt; retrying in 5ms (attempt 1/3)",
      "acp-relay: turn.agent_busy on session/prompt; retrying in 5ms (attempt 2/3)",
    ]);
  });

  test("surfaces final JSON-RPC error honestly when retries are exhausted", async () => {
    const toAgent: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      log: (l) => logs.push(l),
      turnBusyRetryDelaysMs: [5, 5],
    });

    r.fromClient(prompt(7, "s1"));
    expect(await r.fromAgent(busyError(7))).toEqual([]);
    await new Promise((res) => setTimeout(res, 20));
    const retry1 = JSON.parse(toAgent[0]!);

    expect(await r.fromAgent(busyError(retry1.id))).toEqual([]);
    await new Promise((res) => setTimeout(res, 20));
    const retry2 = JSON.parse(toAgent[1]!);

    const out = await r.fromAgent(busyError(retry2.id));
    expect(out).toHaveLength(1);
    const parsed = JSON.parse(out[0]!);
    expect(parsed.id).toBe(7);
    expect(parsed.error.code).toBe(-32600);
    expect(parsed.error.data.code).toBe("turn.agent_busy");
    expect(r.hasPrompt(7)).toBe(false);
    expect(logs.some((l) => l.includes("persisted after 2 retries"))).toBe(true);
  });

  test("session/cancel during pending retry backoff cancels timer and synthesizes cancelled response immediately", async () => {
    const toAgent: string[] = [];
    const toClient: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      toClient: (l) => toClient.push(l),
      log: (l) => logs.push(l),
      turnBusyRetryDelaysMs: [80],
    });

    r.fromClient(prompt(11, "s1"));
    expect(await r.fromAgent(busyError(11))).toEqual([]);
    expect(r.hasPrompt(11)).toBe(true);

    r.fromClient(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }));
    expect(r.hasPrompt(11)).toBe(false);
    expect(toClient).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 11, result: { stopReason: "cancelled" } })]);

    await new Promise((res) => setTimeout(res, 110));
    expect(toAgent).toEqual([]);
    expect(logs.some((l) => l.includes("cancelled pending turn.agent_busy retry"))).toBe(true);
  });

  test("resetAfterAgentRestart clears pending busy-retry timer without dropping open prompt", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      turnBusyRetryDelaysMs: [60],
    });

    r.fromClient(prompt(15, "s1"));
    expect(await r.fromAgent(busyError(15))).toEqual([]);
    r.resetAfterAgentRestart();
    expect(r.hasPrompt(15)).toBe(true);

    await new Promise((res) => setTimeout(res, 90));
    expect(toAgent).toEqual([]);

    // After restart, replayed prompt answering the original id completes normally.
    await r.fromAgent(update("agent_message_chunk", "s1"));
    expect(await r.fromAgent(endTurn(15))).toEqual([endTurn(15)]);
  });

  test("does not retry unrelated -32600 error, but does retry turn.agent_busy even after prior session output", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      turnBusyRetryDelaysMs: [15],
    });

    r.fromClient(prompt(1, "s1"));
    const invalid = JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32600, message: "Invalid request", data: { message: "bad session" } } });
    const out = await r.fromAgent(invalid);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!).error.message).toBe("Invalid request: bad session");
    expect(toAgent).toEqual([]);

    // Output from another/prior turn arriving before rejection or during backoff must NOT suppress turn.agent_busy retries.
    r.fromClient(prompt(2, "s1"));
    await r.fromAgent(update("agent_message_chunk", "s1"));
    expect(await r.fromAgent(busyError(2))).toEqual([]);
    await r.fromAgent(update("agent_message_chunk", "s1"));
    await new Promise((res) => setTimeout(res, 35));
    expect(toAgent).toHaveLength(1);
    const retry1 = JSON.parse(toAgent[0]!);
    expect(retry1.method).toBe("session/prompt");
    expect(retry1.id).not.toBe(2);
    expect(await r.fromAgent(endTurn(retry1.id))).toEqual([
      JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: EMPTY_TURN_NOTICE } } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } }),
    ]);
  });

  test("usage limit during pending turn.agent_busy backoff settles prompt cleanly without hanging", async () => {
    const NOW = Date.parse("2026-12-26T12:00:00Z");
    const RESET = "2026-12-26T16:00:00.000Z";
    const caller: McpCaller = {
      async call(_e, tool) {
        if (tool === "schedule_task") return { scheduledTask: { scheduledTaskId: "t-1", boundThreadId: "th-1" } };
        if (tool === "t3_thread_read") return { thread: { relationshipToParent: null } };
        return {};
      },
    };
    const limit = new LimitSnoozer({ caller, now: () => NOW, log: () => {} });
    limit.setEndpoint("s1", { url: "http://127.0.0.1:1/mcp", authorization: ["Bear", "er SYNTHETIC"].join("") });
    const toAgent: string[] = [];
    const toClient: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      toClient: (l) => toClient.push(l),
      limit,
      now: () => NOW,
      turnBusyRetryDelaysMs: [80],
    });

    r.fromClient(prompt(33, "s1"));
    expect(await r.fromAgent(busyError(33))).toEqual([]);
    expect(r.hasPrompt(33)).toBe(true);

    const retryNotice = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Model request failed; retrying (attempt 2)",
          description: `in 14400s · rate_limit · 429 · You've hit your usage limit (SYNTHETIC_FIXTURE). Resets at ${RESET}.`,
        },
      },
    });
    const out = await r.fromAgent(retryNotice);
    expect(out.length).toBe(2);
    expect(r.hasPrompt(33)).toBe(false);
    expect(toClient).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 33, result: { stopReason: "cancelled" } })]);

    await new Promise((res) => setTimeout(res, 110));
    expect(toAgent.every((l) => JSON.parse(l).method !== "session/prompt")).toBe(true);
  });

  test("refreshes adapter promptStarting mark and outputAtStart before each turn.agent_busy retry", async () => {
    const toAgent: string[] = [];
    const askedMarks: unknown[] = [];
    let markSeq = 0;
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      turnBusyRetryDelaysMs: [10],
      adapter: {
        promptStarting: () => ++markSeq,
        turnOutcome: async (_sid, mark) => {
          askedMarks.push(mark);
          // Mark 1 would see the prior turn's failure; mark 2 (taken right before retry) sees ok.
          return mark === 1 ? failed : "ok";
        },
      },
    });

    r.fromClient(prompt(19, "s1"));
    // Prior turn emits output before this prompt is rejected as busy.
    await r.fromAgent(update("agent_message_chunk", "s1"));
    expect(await r.fromAgent(busyError(19))).toEqual([]);

    await new Promise((res) => setTimeout(res, 25));
    expect(toAgent).toHaveLength(1);
    const retry1 = JSON.parse(toAgent[0]!);
    expect(markSeq).toBe(2);

    // Retry finishes cleanly without emitting output: mark 2 returns "ok", so no failure and no empty-turn notice.
    const out = await r.fromAgent(endTurn(retry1.id));
    expect(out).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 19, result: { stopReason: "end_turn" } })]);
    expect(askedMarks).toEqual([2]);
  });

  test("cancel after retry was sent returns cancelled instead of raw turn.agent_busy error", async () => {
    const toAgent: string[] = [];
    const toClient: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      toClient: (l) => toClient.push(l),
      turnBusyRetryDelaysMs: [10],
    });

    r.fromClient(prompt(25, "s1"));
    expect(await r.fromAgent(busyError(25))).toEqual([]);
    await new Promise((res) => setTimeout(res, 25));
    expect(toAgent).toHaveLength(1);
    const retry1 = JSON.parse(toAgent[0]!);

    // Client cancels while retry1 is in flight on the child.
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }));
    expect(toClient).toEqual([]);

    const out = await r.fromAgent(busyError(retry1.id));
    expect(out).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 25, result: { stopReason: "cancelled" } })]);
    expect(r.hasPrompt(25)).toBe(false);
  });

  test("$/cancelRequest and $/cancel_request cancel during backoff and rewrite id after retry is sent", async () => {
    // 1. $/cancel_request (requestId) during backoff cancels immediately without sending retry.
    const toAgent1: string[] = [];
    const toClient1: string[] = [];
    const r1 = new AcpRelay({
      toAgent: (l) => toAgent1.push(l),
      toClient: (l) => toClient1.push(l),
      turnBusyRetryDelaysMs: [80],
    });
    r1.fromClient(prompt(51, "s1"));
    expect(await r1.fromAgent(busyError(51))).toEqual([]);
    const cancelDuringBackoff = JSON.stringify({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 51 } });
    expect(r1.fromClient(cancelDuringBackoff)).toBeUndefined();
    expect(r1.hasPrompt(51)).toBe(false);
    expect(toClient1).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 51, result: { stopReason: "cancelled" } })]);
    await new Promise((res) => setTimeout(res, 100));
    expect(toAgent1).toEqual([]);

    // 2. $/cancelRequest (id) after retry was sent rewrites params.id to __ais_relay_busy_*.
    const toAgent2: string[] = [];
    const r2 = new AcpRelay({
      toAgent: (l) => toAgent2.push(l),
      turnBusyRetryDelaysMs: [10],
    });
    r2.fromClient(prompt(52, "s1"));
    expect(await r2.fromAgent(busyError(52))).toEqual([]);
    await new Promise((res) => setTimeout(res, 25));
    const retry2 = JSON.parse(toAgent2[0]!);
    const rewritten2 = r2.fromClient(JSON.stringify({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 52 } }));
    expect(rewritten2).toBeDefined();
    expect(JSON.parse(rewritten2!)).toEqual({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: retry2.id } });

    // 3. $/cancel_request (requestId) after retry was sent rewrites params.requestId to __ais_relay_busy_*.
    const toAgent3: string[] = [];
    const r3 = new AcpRelay({
      toAgent: (l) => toAgent3.push(l),
      turnBusyRetryDelaysMs: [10],
    });
    r3.fromClient(prompt(53, "s1"));
    expect(await r3.fromAgent(busyError(53))).toEqual([]);
    await new Promise((res) => setTimeout(res, 25));
    const retry3 = JSON.parse(toAgent3[0]!);
    const rewritten3 = r3.fromClient(JSON.stringify({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 53 } }));
    expect(rewritten3).toBeDefined();
    expect(JSON.parse(rewritten3!)).toEqual({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: retry3.id } });
  });

  test("retries turn.agent_busy returned for a mid-stream continue prompt", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      recoverMidstreamInvalidArgument: true,
      turnBusyRetryDelaysMs: [5],
    });

    r.fromClient(prompt(5, "s1"));
    await r.fromAgent(update("agent_message_chunk", "s1"));
    const mid400 = JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      error: { code: -32603, message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument." },
    });
    expect(await r.fromAgent(mid400)).toEqual([]);
    expect(toAgent).toHaveLength(1);
    const cont = JSON.parse(toAgent[0]!);
    expect(cont.params.prompt[0].text).toBe("continue");

    // The continue prompt hits turn.agent_busy once, then succeeds.
    expect(await r.fromAgent(busyError(cont.id))).toEqual([]);
    await new Promise((res) => setTimeout(res, 20));
    expect(toAgent).toHaveLength(2);
    const contRetry = JSON.parse(toAgent[1]!);
    expect(contRetry.id).not.toBe(cont.id);
    expect(contRetry.params.prompt[0].text).toBe("continue");

    const done = await r.fromAgent(endTurn(contRetry.id));
    expect(done).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 5, result: { stopReason: "end_turn" } })]);
  });

  test("steer during pending retry backoff cancels the first prompt immediately without clobbering the second", async () => {
    const toAgent: string[] = [];
    const toClient: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      toClient: (l) => toClient.push(l),
      turnBusyRetryDelaysMs: [60],
    });

    r.fromClient(prompt(1, "s1"));
    expect(await r.fromAgent(busyError(1))).toEqual([]);
    r.fromClient(prompt(2, "s1"));
    expect(r.hasPrompt(1)).toBe(false);
    expect(r.hasPrompt(2)).toBe(true);
    expect(toClient).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "cancelled" } })]);

    await new Promise((res) => setTimeout(res, 80));
    expect(toAgent).toEqual([]);
    await r.fromAgent(update("agent_message_chunk", "s1"));
    const out2 = await r.fromAgent(endTurn(2));
    expect(out2).toHaveLength(2);
    expect(JSON.parse(out2[0]!).params).toMatchObject({ promptRequestId: 2, state: "consumed" });
    expect(out2[1]).toBe(endTurn(2));
  });
});

describe("Turn failed notice suppression and loopback ECONNREFUSED retry (mo-4dp7q5)", () => {
  const ECONN_REASON = "ECONNREFUSED Cannot connect to API: connect ECONNREFUSED 127.0.0.1:40429 (Turn execution failed)";
  const ECONN_NOTICE = `[Turn failed: ${ECONN_REASON}. This reply was not completed — resolve the cause above, then resend.]`;
  const IPV6_REASON = "connect ECONNREFUSED [::1]:40429";
  const IPV6_NOTICE = `[Turn failed: ${IPV6_REASON}. This reply was not completed — resolve the cause above, then resend.]`;
  const textChunk = (text: string, sessionId = "s1") =>
    JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });

  test("helpers: extractTurnFailedNotice, mayBeTurnFailedMessage, and isLoopbackEconnrefused", () => {
    expect(extractTurnFailedNotice(ECONN_NOTICE)).toBe(ECONN_REASON);
    expect(extractTurnFailedNotice(IPV6_NOTICE)).toBe(IPV6_REASON);
    expect(extractTurnFailedNotice("[Turn failed: tools[3].name is invalid]")).toBe("tools[3].name is invalid");
    expect(extractTurnFailedNotice("[Turn failed: API key invalid]")).toBe("API key invalid");
    expect(extractTurnFailedNotice("  [Turn failed: timeout]\n")).toBe("timeout");
    expect(extractTurnFailedNotice("Here is a note: [Turn failed: example] in prose.")).toBeUndefined();
    expect(extractTurnFailedNotice("[Turn failed: tools[3].name is invalid] extra prose")).toBeUndefined();
    expect(extractTurnFailedNotice("[Turn failed: Unexpected token ']' in JSON]")).toBe("Unexpected token ']' in JSON");
    expect(extractTurnFailedNotice("[Turn failed: Unexpected token '[' in JSON]")).toBe("Unexpected token '[' in JSON");
    expect(
      extractTurnFailedNotice(
        "[Turn failed: Unexpected token ']' in JSON. This reply was not completed — resolve the cause above, then resend.]",
      ),
    ).toBe("Unexpected token ']' in JSON");
    expect(
      extractTurnFailedNotice(
        "[Turn failed: Unexpected token '[' in JSON. This reply was not completed — resolve the cause above, then resend.]",
      ),
    ).toBe("Unexpected token '[' in JSON");
    expect(extractTurnFailedNotice("[Turn failed: ]")).toBeUndefined();
    expect(extractTurnFailedNotice("[Click here](https://example.com)")).toBeUndefined();

    expect(mayBeTurnFailedMessage("[")).toBe(true);
    expect(mayBeTurnFailedMessage("[Turn failed: partial")).toBe(true);
    expect(mayBeTurnFailedMessage("[Turn failed: connect ECONNREFUSED [::1]")).toBe(true);
    expect(mayBeTurnFailedMessage(ECONN_NOTICE)).toBe(true);
    expect(mayBeTurnFailedMessage(IPV6_NOTICE)).toBe(true);
    expect(mayBeTurnFailedMessage("[Turn failed: tools[3].name is invalid]")).toBe(true);
    expect(mayBeTurnFailedMessage("[Turn failed: Unexpected token ']' in JSON]")).toBe(true);
    expect(mayBeTurnFailedMessage("[Turn failed: Unexpected token '[' in JSON]")).toBe(true);
    expect(mayBeTurnFailedMessage("[Click here](https://example.com)")).toBe(false);
    expect(mayBeTurnFailedMessage("[Turn failed: done] extra prose")).toBe(false);
    expect(mayBeTurnFailedMessage("[Turn failed: tools[3].name is invalid] extra prose")).toBe(false);
    expect(mayBeTurnFailedMessage("[", true)).toBe(false);
    expect(mayBeTurnFailedMessage("[Turn failed: x", true)).toBe(true);

    expect(isLoopbackEconnrefused(ECONN_REASON)).toBe(true);
    expect(isLoopbackEconnrefused(IPV6_REASON)).toBe(true);
    expect(isLoopbackEconnrefused("connect ECONNREFUSED localhost:8080")).toBe(true);
    expect(isLoopbackEconnrefused("connect ECONNREFUSED [::1]:3000")).toBe(true);
    expect(isLoopbackEconnrefused("127.0.0.1:40429 ECONNREFUSED")).toBe(true);
    expect(isLoopbackEconnrefused("connect ECONNREFUSED 192.0.2.5:443")).toBe(false);
    expect(isLoopbackEconnrefused("connect ECONNREFUSED [2001:db8::1]:443")).toBe(false);
    expect(isLoopbackEconnrefused("connect ECONNREFUSED notlocalhost:80")).toBe(false);
    expect(isLoopbackEconnrefused("connect ECONNREFUSED api.localhost:80")).toBe(false);
    expect(isLoopbackEconnrefused("connect ECONNREFUSED 2127.0.0.1:80")).toBe(false);
    expect(isLoopbackEconnrefused("Invalid API key")).toBe(false);
    expect(DEFAULT_LOOPBACK_RETRY_DELAYS_MS).toEqual([500, 1500]);
    expect(TURN_FAILED_HOLD_MAX).toBeGreaterThan(1000);
  });

  test("suppresses standalone [Turn failed: ECONNREFUSED ...] + end_turn, retries up to 2 times, and succeeds cleanly", async () => {
    const toAgent: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      log: (l) => logs.push(l),
      loopbackRetryDelaysMs: [5, 10],
    });

    r.fromClient(prompt(1, "s1"));
    expect(await r.fromAgent(textChunk(ECONN_NOTICE, "s1"))).toEqual([]);
    expect(await r.fromAgent(endTurn(1))).toEqual([]);
    expect(r.hasPrompt(1)).toBe(true);

    await new Promise((res) => setTimeout(res, 20));
    expect(toAgent).toHaveLength(1);
    const retry1 = JSON.parse(toAgent[0]!);
    expect(retry1.method).toBe("session/prompt");
    expect(retry1.id).not.toBe(1);
    expect(retry1.params.prompt[0].text).toBe("SYNTHETIC_FIXTURE prompt");

    expect(await r.fromAgent(textChunk(ECONN_NOTICE, "s1"))).toEqual([]);
    expect(await r.fromAgent(endTurn(retry1.id))).toEqual([]);

    await new Promise((res) => setTimeout(res, 25));
    expect(toAgent).toHaveLength(2);
    const retry2 = JSON.parse(toAgent[1]!);
    expect(retry2.id).not.toBe(retry1.id);

    const okChunk = textChunk("Recovered reply", "s1");
    expect(await r.fromAgent(okChunk)).toEqual([okChunk]);
    expect(await r.fromAgent(endTurn(retry2.id))).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } })]);
    expect(r.hasPrompt(1)).toBe(false);
    expect(logs.some((l) => l.includes("attempt 1/2"))).toBe(true);
    expect(logs.some((l) => l.includes("attempt 2/2"))).toBe(true);
  });

  test("[::1]:<port> loopback ECONNREFUSED retries and promotes cleanly on exhaustion", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      loopbackRetryDelaysMs: [5],
    });

    r.fromClient(prompt(51, "s1"));
    expect(await r.fromAgent(textChunk(IPV6_NOTICE, "s1"))).toEqual([]);
    expect(await r.fromAgent(endTurn(51))).toEqual([]);

    await new Promise((res) => setTimeout(res, 20));
    expect(toAgent).toHaveLength(1);
    const retry1 = JSON.parse(toAgent[0]!);

    expect(await r.fromAgent(textChunk(IPV6_NOTICE, "s1"))).toEqual([]);
    const out = await r.fromAgent(endTurn(retry1.id));
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 51,
      error: {
        code: TURN_FAILED_CODE,
        message: IPV6_REASON,
        data: { source: ERROR_SOURCE, code: "ECONNREFUSED", retryable: true },
      },
    });
  });

  test("inner brackets (tools[3].name is invalid) are held, suppressed, and promoted without leaking prose", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      loopbackRetryDelaysMs: [5],
    });

    r.fromClient(prompt(52, "s1"));
    expect(await r.fromAgent(textChunk("[Turn failed: tools[3].name is invalid]", "s1"))).toEqual([]);
    const out = await r.fromAgent(endTurn(52));
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 52,
      error: {
        code: TURN_FAILED_CODE,
        message: "tools[3].name is invalid",
        data: { source: ERROR_SOURCE, code: "turn_failed", retryable: false },
      },
    });
    expect(toAgent).toEqual([]);
  });

  test("retry exhaustion emits structured JSON-RPC error with real ECONNREFUSED reason and zero leaked prose", async () => {
    const toAgent: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      log: (l) => logs.push(l),
      loopbackRetryDelaysMs: [5, 5],
    });

    r.fromClient(prompt(7, "s1"));
    expect(await r.fromAgent(textChunk(ECONN_NOTICE, "s1"))).toEqual([]);
    expect(await r.fromAgent(endTurn(7))).toEqual([]);

    await new Promise((res) => setTimeout(res, 20));
    const retry1 = JSON.parse(toAgent[0]!);
    expect(await r.fromAgent(textChunk(ECONN_NOTICE, "s1"))).toEqual([]);
    expect(await r.fromAgent(endTurn(retry1.id))).toEqual([]);

    await new Promise((res) => setTimeout(res, 20));
    const retry2 = JSON.parse(toAgent[1]!);
    expect(await r.fromAgent(textChunk(ECONN_NOTICE, "s1"))).toEqual([]);
    const out = await r.fromAgent(endTurn(retry2.id));
    expect(out).toHaveLength(1);
    const parsed = JSON.parse(out[0]!);
    expect(parsed).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: {
        code: TURN_FAILED_CODE,
        message: ECONN_REASON,
        data: { source: ERROR_SOURCE, code: "ECONNREFUSED", retryable: true },
      },
    });
    expect(r.hasPrompt(7)).toBe(false);
    expect(logs.some((l) => l.includes("persisted after 2 retries"))).toBe(true);
  });

  test("non-retryable [Turn failed: <reason>] does not retry, suppresses raw chunk, and promotes error", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      loopbackRetryDelaysMs: [5, 5],
    });

    r.fromClient(prompt(3, "s1"));
    const nonRetryable = "[Turn failed: Authentication failed: invalid API key. This reply was not completed — resolve the cause above, then resend.]";
    expect(await r.fromAgent(textChunk(nonRetryable, "s1"))).toEqual([]);
    const out = await r.fromAgent(endTurn(3));
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: {
        code: TURN_FAILED_CODE,
        message: "Authentication failed: invalid API key",
        data: { source: ERROR_SOURCE, code: "turn_failed", retryable: false },
      },
    });
    await new Promise((res) => setTimeout(res, 20));
    expect(toAgent).toEqual([]);
  });

  test("generic JSON-RPC error 'Provider turn failed.' promotes captured [Turn failed: ...] reason and suppresses chunk", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      loopbackRetryDelaysMs: [],
    });

    r.fromClient(prompt(4, "s1"));
    expect(await r.fromAgent(textChunk(ECONN_NOTICE, "s1"))).toEqual([]);
    const genericErr = JSON.stringify({ jsonrpc: "2.0", id: 4, error: { code: -32603, message: "Provider turn failed." } });
    const out = await r.fromAgent(genericErr);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 4,
      error: {
        code: TURN_FAILED_CODE,
        message: ECONN_REASON,
        data: { source: ERROR_SOURCE, code: "ECONNREFUSED", retryable: true },
      },
    });
    expect(toAgent).toEqual([]);
  });

  test("non-generic error preserves captured [Turn failed: ...] reason instead of dropping it", async () => {
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });
    r.fromClient(prompt(53, "s1"));
    expect(await r.fromAgent(textChunk("[Turn failed: invalid API key]", "s1"))).toEqual([]);
    const specificErr = JSON.stringify({ jsonrpc: "2.0", id: 53, error: { code: -32603, message: "Turn execution failed" } });
    const out = await r.fromAgent(specificErr);
    expect(out).toHaveLength(1);
    const parsed = JSON.parse(out[0]!);
    expect(parsed.error.message).toBe("Turn execution failed: invalid API key");
    expect(parsed.error.code).toBe(-32603);
  });

  test("non-end_turn stopReason (refusal) preserves held notice reason instead of dropping it silently", async () => {
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });

    // Case 1: notice directly held when refusal arrives.
    r.fromClient(prompt(54, "s1"));
    const noticeChunk = textChunk("[Turn failed: content policy refusal]", "s1");
    expect(await r.fromAgent(noticeChunk)).toEqual([]);
    const refusal = JSON.stringify({ jsonrpc: "2.0", id: 54, result: { stopReason: "refusal" } });
    const out1 = await r.fromAgent(refusal);
    expect(out1).toEqual([noticeChunk, refusal]);

    // Case 2: notice already captured before a non-message usage_update when refusal arrives.
    r.fromClient(prompt(55, "s1"));
    expect(await r.fromAgent(textChunk("[Turn failed: quota refusal]", "s1"))).toEqual([]);
    const usage = update("usage_update", "s1");
    expect(await r.fromAgent(usage)).toEqual([usage]);
    const refusal2 = JSON.stringify({ jsonrpc: "2.0", id: 55, result: { stopReason: "refusal" } });
    const out2 = await r.fromAgent(refusal2);
    expect(out2).toHaveLength(2);
    expect(JSON.parse(out2[0]!).params.update.content.text).toContain("quota refusal");
    expect(out2[1]).toBe(refusal2);
  });

  test("real output after [Turn failed: ...] notice clears stale turnFailedReason so turn succeeds", async () => {
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });
    r.fromClient(prompt(56, "s1"));
    expect(await r.fromAgent(textChunk("[Turn failed: transient hiccup]", "s1"))).toEqual([]);
    const tool = update("tool_call", "s1");
    expect(await r.fromAgent(tool)).toEqual([tool]);
    const answer = textChunk("Real final answer", "s1");
    expect(await r.fromAgent(answer)).toEqual([answer]);
    expect(await r.fromAgent(endTurn(56))).toEqual([endTurn(56)]);
  });

  test("agent restart clears stale turnFailedReason before replay succeeds", async () => {
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });
    r.fromClient(prompt(57, "s1"));
    expect(await r.fromAgent(textChunk("[Turn failed: old child crashed]", "s1"))).toEqual([]);
    const usage = update("usage_update", "s1");
    expect(await r.fromAgent(usage)).toEqual([usage]);
    r.resetAfterAgentRestart();
    const ok = textChunk("Replayed answer", "s1");
    expect(await r.fromAgent(ok)).toEqual([ok]);
    expect(await r.fromAgent(endTurn(57))).toEqual([endTurn(57)]);
  });

  test("after a steer, old turn's [Turn failed: ...] notice does not fail the new prompt", async () => {
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });
    r.fromClient(prompt(58, "s1"));
    // Steer with prompt 59 while prompt 58 is still open.
    r.fromClient(prompt(59, "s1"));
    // Old turn's notice + usage_update arrives before prompt 58 completes.
    expect(await r.fromAgent(textChunk("[Turn failed: old turn aborted]", "s1"))).toEqual([]);
    const usage = update("usage_update", "s1");
    expect(await r.fromAgent(usage)).toEqual([usage]);
    expect(await r.fromAgent(endTurn(58))).toEqual([endTurn(58)]);
    // Prompt 59 finishes cleanly with end_turn and must NOT be turned into an error.
    const ok = textChunk("Steered reply", "s1");
    expect(await r.fromAgent(ok)).toEqual([ok]);
    const out59 = await r.fromAgent(endTurn(59));
    expect(out59).toHaveLength(2);
    expect(JSON.parse(out59[0]!).params).toMatchObject({ promptRequestId: 59, state: "consumed" });
    expect(out59[1]).toBe(endTurn(59));
  });

  test("late real output during loopback backoff cancels retry instead of resending prompt", async () => {
    const toAgent: string[] = [];
    const toClient: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      toClient: (l) => toClient.push(l),
      log: (l) => logs.push(l),
      loopbackRetryDelaysMs: [40],
    });

    r.fromClient(prompt(60, "s1"));
    expect(await r.fromAgent(textChunk(ECONN_NOTICE, "s1"))).toEqual([]);
    expect(await r.fromAgent(endTurn(60))).toEqual([]);
    expect(r.hasPrompt(60)).toBe(true);

    // Late real output arrives during the 40ms backoff window.
    const lateChunk = textChunk("Late real output", "s1");
    expect(await r.fromAgent(lateChunk)).toEqual([lateChunk]);

    await new Promise((res) => setTimeout(res, 65));
    expect(toAgent).toEqual([]);
    expect(r.hasPrompt(60)).toBe(false);
    expect(toClient).toHaveLength(1);
    expect(JSON.parse(toClient[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 60,
      error: {
        code: TURN_FAILED_CODE,
        message: ECONN_REASON,
        data: { source: ERROR_SOURCE, code: "ECONNREFUSED", retryable: true },
      },
    });
    expect(logs.some((l) => l.includes("real output arrived during backoff"))).toBe(true);
  });

  test("JSON-RPC loopback ECONNREFUSED + late agent_thought_chunk during backoff skips resend and returns described error reason", async () => {
    const toAgent: string[] = [];
    const toClient: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      toClient: (l) => toClient.push(l),
      log: (l) => logs.push(l),
      loopbackRetryDelaysMs: [40],
    });

    r.fromClient(prompt(70, "s1"));
    const originalError = { code: -32603, message: "Internal error", data: { details: ECONN_REASON } };
    const rpcErr = JSON.stringify({ jsonrpc: "2.0", id: 70, error: originalError });
    expect(await r.fromAgent(rpcErr)).toEqual([]);
    expect(r.hasPrompt(70)).toBe(true);

    const thought = update("agent_thought_chunk", "s1");
    expect(await r.fromAgent(thought)).toEqual([thought]);

    await new Promise((res) => setTimeout(res, 65));
    expect(toAgent).toEqual([]);
    expect(r.hasPrompt(70)).toBe(false);
    expect(toClient).toHaveLength(1);
    const parsed = JSON.parse(toClient[0]!);
    expect(parsed.id).toBe(70);
    expect(parsed.error.code).toBe(-32603);
    expect(parsed.error.message).toBe(ECONN_REASON);
    expect(parsed.error.data).toEqual({ details: ECONN_REASON });
    expect(logs.some((l) => l.includes("real output arrived during backoff"))).toBe(true);
  });

  test("[Turn failed: ...] notice + generic JSON-RPC error + late output during backoff promotes notice reason", async () => {
    const toAgent: string[] = [];
    const toClient: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      toClient: (l) => toClient.push(l),
      loopbackRetryDelaysMs: [40],
    });

    r.fromClient(prompt(76, "s1"));
    expect(await r.fromAgent(textChunk(ECONN_NOTICE, "s1"))).toEqual([]);
    const rpcErr = JSON.stringify({ jsonrpc: "2.0", id: 76, error: { code: -32603, message: "Internal error" } });
    expect(await r.fromAgent(rpcErr)).toEqual([]);
    expect(r.hasPrompt(76)).toBe(true);

    const late = textChunk("Late output", "s1");
    expect(await r.fromAgent(late)).toEqual([late]);

    await new Promise((res) => setTimeout(res, 65));
    expect(toAgent).toEqual([]);
    expect(r.hasPrompt(76)).toBe(false);
    expect(toClient).toHaveLength(1);
    expect(JSON.parse(toClient[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 76,
      error: {
        code: TURN_FAILED_CODE,
        message: ECONN_REASON,
        data: { source: ERROR_SOURCE, code: "ECONNREFUSED", retryable: true },
      },
    });
  });

  test("held text arriving during backoff abort does not leak into the next healthy prompt", async () => {
    const toAgent: string[] = [];
    const toClient: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      toClient: (l) => toClient.push(l),
      loopbackRetryDelaysMs: [40],
    });

    r.fromClient(prompt(77, "s1"));
    expect(await r.fromAgent(textChunk(ECONN_NOTICE, "s1"))).toEqual([]);
    expect(await r.fromAgent(endTurn(77))).toEqual([]);
    expect(r.hasPrompt(77)).toBe(true);

    const thought = update("agent_thought_chunk", "s1");
    expect(await r.fromAgent(thought)).toEqual([thought]);
    // A second held notice arrives during the backoff window before the abort timer fires.
    expect(await r.fromAgent(textChunk("[Turn failed: stale backoff notice]", "s1"))).toEqual([]);

    await new Promise((res) => setTimeout(res, 65));
    expect(toAgent).toEqual([]);
    expect(r.hasPrompt(77)).toBe(false);
    expect(toClient).toHaveLength(1);
    expect(JSON.parse(toClient[0]!).error.message).toBe(ECONN_REASON);

    // Next healthy prompt must succeed cleanly with zero leaked held text.
    r.fromClient(prompt(78, "s1"));
    const ok = textChunk("Healthy reply", "s1");
    expect(await r.fromAgent(ok)).toEqual([ok]);
    expect(await r.fromAgent(endTurn(78))).toEqual([endTurn(78)]);
  });

  test("tool_call + [Turn failed: ...] + tool_call_update(failed) + end_turn does not lose the error", async () => {
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });
    r.fromClient(prompt(71, "s1"));
    const tool = update("tool_call", "s1");
    expect(await r.fromAgent(tool)).toEqual([tool]);
    expect(await r.fromAgent(textChunk("[Turn failed: invalid API key]", "s1"))).toEqual([]);
    const toolFailed = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" } },
    });
    expect(await r.fromAgent(toolFailed)).toEqual([toolFailed]);
    const out = await r.fromAgent(endTurn(71));
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 71,
      error: {
        code: TURN_FAILED_CODE,
        message: "invalid API key",
        data: { source: ERROR_SOURCE, code: "turn_failed", retryable: false },
      },
    });
  });

  test("tool_call + [Turn failed: ...] + tool_call_update(failed) + usage_update + end_turn does not lose the error", async () => {
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });
    r.fromClient(prompt(72, "s1"));
    const tool = update("tool_call", "s1");
    expect(await r.fromAgent(tool)).toEqual([tool]);
    expect(await r.fromAgent(textChunk("[Turn failed: invalid API key]", "s1"))).toEqual([]);
    const toolFailed = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" } },
    });
    expect(await r.fromAgent(toolFailed)).toEqual([toolFailed]);
    const usage = update("usage_update", "s1");
    expect(await r.fromAgent(usage)).toEqual([usage]);
    const out = await r.fromAgent(endTurn(72));
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 72,
      error: {
        code: TURN_FAILED_CODE,
        message: "invalid API key",
        data: { source: ERROR_SOURCE, code: "turn_failed", retryable: false },
      },
    });
  });

  test("[Turn failed: ...] + agent_thought_chunk + end_turn does not lose the error", async () => {
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });
    r.fromClient(prompt(73, "s1"));
    expect(await r.fromAgent(textChunk("[Turn failed: invalid API key]", "s1"))).toEqual([]);
    const thought = update("agent_thought_chunk", "s1");
    expect(await r.fromAgent(thought)).toEqual([thought]);
    const out = await r.fromAgent(endTurn(73));
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 73,
      error: {
        code: TURN_FAILED_CODE,
        message: "invalid API key",
        data: { source: ERROR_SOURCE, code: "turn_failed", retryable: false },
      },
    });
  });

  test("steer where old prompt is still open does not drop new prompt's own [Turn failed: ...] + usage_update", async () => {
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });
    r.fromClient(prompt(74, "s1"));
    // Steer with prompt 75 while prompt 74 is still open (prompt 74 is marked cancelled).
    r.fromClient(prompt(75, "s1"));
    // New prompt 75 emits its own notice + usage_update before prompt 74 completes.
    expect(await r.fromAgent(textChunk("[Turn failed: invalid API key]", "s1"))).toEqual([]);
    const usage = update("usage_update", "s1");
    expect(await r.fromAgent(usage)).toEqual([usage]);
    expect(await r.fromAgent(endTurn(74))).toEqual([endTurn(74)]);
    const out = await r.fromAgent(endTurn(75));
    expect(out).toHaveLength(2);
    expect(JSON.parse(out[0]!).params).toMatchObject({ promptRequestId: 75, state: "rejected", reason: "rpc_error" });
    expect(JSON.parse(out[1]!)).toEqual({
      jsonrpc: "2.0",
      id: 75,
      error: {
        code: TURN_FAILED_CODE,
        message: "invalid API key",
        data: { source: ERROR_SOURCE, code: "turn_failed", retryable: false },
      },
    });
  });

  test("steered prompt 1 answering end_turn late does not steal or delete prompt 2's held notice", async () => {
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });
    r.fromClient(prompt(80, "s1"));
    r.fromClient(prompt(81, "s1"));
    // Prompt 81's notice is held (no non-message update yet).
    expect(await r.fromAgent(textChunk("[Turn failed: prompt 2 failure]", "s1"))).toEqual([]);
    // Prompt 80 answers end_turn late: must NOT steal or delete prompt 81's held notice.
    expect(await r.fromAgent(endTurn(80))).toEqual([endTurn(80)]);
    // Prompt 81 answers end_turn: MUST still fail with its own notice reason.
    const out = await r.fromAgent(endTurn(81));
    expect(out).toHaveLength(2);
    expect(JSON.parse(out[0]!).params).toMatchObject({ promptRequestId: 81, state: "rejected", reason: "rpc_error" });
    expect(JSON.parse(out[1]!)).toEqual({
      jsonrpc: "2.0",
      id: 81,
      error: {
        code: TURN_FAILED_CODE,
        message: "prompt 2 failure",
        data: { source: ERROR_SOURCE, code: "turn_failed", retryable: false },
      },
    });
  });

  test("steered prompt 1 answering generic error late does not steal prompt 2's held notice", async () => {
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });
    r.fromClient(prompt(82, "s1"));
    r.fromClient(prompt(83, "s1"));
    // Prompt 83's notice is held.
    expect(await r.fromAgent(textChunk("[Turn failed: prompt 2 failure]", "s1"))).toEqual([]);
    // Prompt 82 answers generic error late: must NOT promote/steal prompt 83's held notice.
    const rpcErr = JSON.stringify({ jsonrpc: "2.0", id: 82, error: { code: -32603, message: "Internal error" } });
    expect(await r.fromAgent(rpcErr)).toEqual([rpcErr]);
    // Prompt 83 answers end_turn: MUST still fail with its own notice reason.
    const out = await r.fromAgent(endTurn(83));
    expect(out).toHaveLength(2);
    expect(JSON.parse(out[0]!).params).toMatchObject({ promptRequestId: 83, state: "rejected", reason: "rpc_error" });
    expect(JSON.parse(out[1]!)).toEqual({
      jsonrpc: "2.0",
      id: 83,
      error: {
        code: TURN_FAILED_CODE,
        message: "prompt 2 failure",
        data: { source: ERROR_SOURCE, code: "turn_failed", retryable: false },
      },
    });
  });

  test("prompt 1's held notice before steer is NOT attributed to prompt 2 when prompt 2 sends only a thought", async () => {
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });
    r.fromClient(prompt(84, "s1"));
    // Prompt 84's notice is held BEFORE the steer.
    expect(await r.fromAgent(textChunk("[Turn failed: stale prompt 1 failure]", "s1"))).toEqual([]);
    // Steer with prompt 85.
    r.fromClient(prompt(85, "s1"));
    // Prompt 85 emits only a thought + end_turn.
    const thought = update("agent_thought_chunk", "s1");
    expect(await r.fromAgent(thought)).toEqual([thought]);
    expect(await r.fromAgent(endTurn(84))).toEqual([endTurn(84)]);
    const out85 = await r.fromAgent(endTurn(85));
    expect(out85).toHaveLength(2);
    expect(JSON.parse(out85[0]!).method).toBe("_ais/steer_receipt");
    expect(out85[1]).toBe(endTurn(85));
  });

  test("extractTurnFailedNotice and fromAgent handle 5,000+ whitespace chars without ReDoS (<50ms)", async () => {
    const spaces = " ".repeat(5000);
    const evil = `[Turn failed: boom${spaces}x]`;
    const t0 = performance.now();
    expect(extractTurnFailedNotice(evil)).toBe(`boom${spaces}x`);
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });
    r.fromClient(prompt(86, "s1"));
    expect(await r.fromAgent(textChunk(evil, "s1"))).toEqual([]);
    const out = await r.fromAgent(endTurn(86));
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(50);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!).error.message).toContain("boom");

    // Also verify suffix stripping with long whitespace before the suffix stays linear.
    const withSuffix = `[Turn failed: boom${spaces}This reply was not completed — resolve the cause above, then resend.]`;
    const t1 = performance.now();
    expect(extractTurnFailedNotice(withSuffix)).toBe("boom");
    expect(performance.now() - t1).toBeLessThan(50);

    // Over TURN_FAILED_HOLD_MAX returns undefined immediately.
    const oversized = `[Turn failed: ${" ".repeat(TURN_FAILED_HOLD_MAX + 100)}boom]`;
    const t2 = performance.now();
    expect(extractTurnFailedNotice(oversized)).toBeUndefined();
    expect(performance.now() - t2).toBeLessThan(50);
  });

  test("[Turn failed: ...] notice over 1,000 characters is still held, suppressed, and promoted", async () => {
    const r = new AcpRelay({ loopbackRetryDelaysMs: [] });
    r.fromClient(prompt(61, "s1"));
    const longBody = JSON.stringify({ error: { message: "Provider overloaded", detail: "x".repeat(1500) } });
    const longNotice = `[Turn failed: ${longBody}]`;
    expect(longNotice.length).toBeGreaterThan(1500);
    expect(await r.fromAgent(textChunk(longNotice, "s1"))).toEqual([]);
    const out = await r.fromAgent(endTurn(61));
    expect(out).toHaveLength(1);
    const parsed = JSON.parse(out[0]!);
    expect(parsed.error.code).toBe(TURN_FAILED_CODE);
    expect(parsed.error.data.code).toBe("turn_failed");
    expect(parsed.error.message).toContain("Provider overloaded");
  });

  test("leading secret-like uppercase token is NOT put in data.code or logged unredacted", async () => {
    const logs: string[] = [];
    const r = new AcpRelay({
      log: (l) => logs.push(l),
      loopbackRetryDelaysMs: [],
    });
    const fakeKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    r.fromClient(prompt(62, "s1"));
    expect(await r.fromAgent(textChunk(`[Turn failed: ${fakeKey} rejected by upstream]`, "s1"))).toEqual([]);
    const out = await r.fromAgent(endTurn(62));
    expect(out).toHaveLength(1);
    const parsed = JSON.parse(out[0]!);
    expect(parsed.error.code).toBe(TURN_FAILED_CODE);
    expect(parsed.error.data.code).toBe("turn_failed");
    expect(parsed.error.data.code).not.toBe(fakeKey);
    expect(logs.join("\n")).not.toContain(fakeKey);
  });

  test("real assistant text already streamed before loopback ECONNREFUSED does not duplicate/retry prompt", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      loopbackRetryDelaysMs: [5, 5],
    });

    r.fromClient(prompt(9, "s1"));
    const realChunk = textChunk("Partial real answer. ", "s1");
    expect(await r.fromAgent(realChunk)).toEqual([realChunk]);
    expect(await r.fromAgent(textChunk(ECONN_NOTICE, "s1"))).toEqual([]);
    const out = await r.fromAgent(endTurn(9));
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual({
      jsonrpc: "2.0",
      id: 9,
      error: {
        code: TURN_FAILED_CODE,
        message: ECONN_REASON,
        data: { source: ERROR_SOURCE, code: "ECONNREFUSED", retryable: true },
      },
    });
    await new Promise((res) => setTimeout(res, 20));
    expect(toAgent).toEqual([]);
  });

  test("client cancel during loopback retry backoff cancels cleanly without sending retry", async () => {
    const toAgent: string[] = [];
    const toClient: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      toClient: (l) => toClient.push(l),
      log: (l) => logs.push(l),
      loopbackRetryDelaysMs: [80],
    });

    r.fromClient(prompt(12, "s1"));
    expect(await r.fromAgent(textChunk(ECONN_NOTICE, "s1"))).toEqual([]);
    expect(await r.fromAgent(endTurn(12))).toEqual([]);
    expect(r.hasPrompt(12)).toBe(true);

    r.fromClient(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }));
    expect(r.hasPrompt(12)).toBe(false);
    expect(toClient).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 12, result: { stopReason: "cancelled" } })]);

    await new Promise((res) => setTimeout(res, 110));
    expect(toAgent).toEqual([]);
    expect(logs.some((l) => l.includes("cancelled pending loopback ECONNREFUSED retry"))).toBe(true);
  });

  test("multi-chunk [Turn failed: ...] notice followed by non-message update still suppresses and retries", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      loopbackRetryDelaysMs: [5],
    });

    r.fromClient(prompt(21, "s1"));
    expect(await r.fromAgent(textChunk("[Turn failed: ", "s1"))).toEqual([]);
    expect(await r.fromAgent(textChunk(ECONN_REASON, "s1"))).toEqual([]);
    expect(await r.fromAgent(textChunk("]", "s1"))).toEqual([]);
    const usage = update("usage_update", "s1");
    expect(await r.fromAgent(usage)).toEqual([usage]);
    expect(await r.fromAgent(endTurn(21))).toEqual([]);

    await new Promise((res) => setTimeout(res, 20));
    expect(toAgent).toHaveLength(1);
    const retry1 = JSON.parse(toAgent[0]!);
    expect(retry1.method).toBe("session/prompt");
    const ok = textChunk("ok", "s1");
    expect(await r.fromAgent(ok)).toEqual([ok]);
    expect(await r.fromAgent(endTurn(retry1.id))).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 21, result: { stopReason: "end_turn" } })]);
  });

  test("direct JSON-RPC error with loopback ECONNREFUSED retries when no real output was streamed", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      loopbackRetryDelaysMs: [5],
    });

    r.fromClient(prompt(22, "s1"));
    const rpcErr = JSON.stringify({ jsonrpc: "2.0", id: 22, error: { code: -32603, message: "Internal error", data: { details: ECONN_REASON } } });
    expect(await r.fromAgent(rpcErr)).toEqual([]);

    await new Promise((res) => setTimeout(res, 20));
    expect(toAgent).toHaveLength(1);
    const retry1 = JSON.parse(toAgent[0]!);
    const ok = textChunk("done", "s1");
    expect(await r.fromAgent(ok)).toEqual([ok]);
    expect(await r.fromAgent(endTurn(retry1.id))).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 22, result: { stopReason: "end_turn" } })]);
  });

  test("agy quota failure after a steer is still held and reported as an error", async () => {
    const quotaText = "You've hit your usage limit (AIS gateway: SYNTHETIC_FIXTURE no pool member has headroom). Resets at 2026-12-01T16:03:50.000Z.";
    const r = new AcpRelay({ limitInMessage: true });

    r.fromClient(prompt(30, "s1"));
    const firstChunk = textChunk("Working on it", "s1");
    expect(await r.fromAgent(firstChunk)).toEqual([firstChunk]);
    // Steer with a second prompt while the first has streamed non-held text (inMessage is set, rawHeld is undefined).
    r.fromClient(prompt(31, "s1"));
    expect(await r.fromAgent(endTurn(30))).toEqual([endTurn(30)]);

    // Second prompt immediately hits an agy quota limit message.
    expect(await r.fromAgent(textChunk(quotaText, "s1"))).toEqual([]);
    const out = await r.fromAgent(endTurn(31));
    expect(out).toHaveLength(2);
    expect(JSON.parse(out[0]!).params).toMatchObject({ promptRequestId: 31, state: "rejected", reason: "usage_limit" });
    const parsed = JSON.parse(out[1]!);
    expect(parsed.id).toBe(31);
    expect(parsed.error).toBeDefined();
    expect(parsed.result).toBeUndefined();
  });

  test("agy quota failure after a mid-stream 400 recovery is still held and reported as an error", async () => {
    const quotaText = "You've hit your usage limit (AIS gateway: SYNTHETIC_FIXTURE no pool member has headroom). Resets at 2026-12-01T16:03:50.000Z.";
    const toAgent: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      limitInMessage: true,
      recoverMidstreamInvalidArgument: true,
    });

    r.fromClient(prompt(32, "s1"));
    const partial = textChunk("Partial output", "s1");
    expect(await r.fromAgent(partial)).toEqual([partial]);
    const generic400 = JSON.stringify({
      jsonrpc: "2.0",
      id: 32,
      error: { code: TURN_FAILED_CODE, message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument." },
    });
    expect(await r.fromAgent(generic400)).toEqual([]);
    expect(toAgent).toHaveLength(1);
    const retryReq = JSON.parse(toAgent[0]!);

    // Continued prompt hits an agy quota limit message.
    expect(await r.fromAgent(textChunk(quotaText, "s1"))).toEqual([]);
    const out = await r.fromAgent(endTurn(retryReq.id));
    expect(out).toHaveLength(1);
    const parsed = JSON.parse(out[0]!);
    expect(parsed.id).toBe(32);
    expect(parsed.error).toBeDefined();
    expect(parsed.result).toBeUndefined();
  });

  test("agy quota failure after cancelled prompt answers turn.agent_busy is still reported as usage_limit error", async () => {
    const agyQuota = "⚠ You have exhausted your quota on this model.";
    const r = new AcpRelay({ limitInMessage: true });

    r.fromClient(prompt(33, "s1"));
    const firstChunk = textChunk("Working on it", "s1");
    expect(await r.fromAgent(firstChunk)).toEqual([firstChunk]);
    // Cancel prompt 33 and steer with prompt 34 while inMessage is set and rawHeld is undefined.
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }));
    r.fromClient(prompt(34, "s1"));
    const busyErr = JSON.stringify({
      jsonrpc: "2.0",
      id: 33,
      error: { code: -32603, message: "another turn is already in progress", data: { code: "turn.agent_busy" } },
    });
    expect(await r.fromAgent(busyErr)).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 33, result: { stopReason: "cancelled" } })]);

    // Prompt 34 hits an agy quota failure line.
    expect(await r.fromAgent(textChunk(agyQuota, "s1"))).toEqual([]);
    const out = await r.fromAgent(endTurn(34));
    expect(out).toHaveLength(2);
    expect(JSON.parse(out[0]!).params).toMatchObject({ promptRequestId: 34, state: "rejected", reason: "usage_limit" });
    const parsed = JSON.parse(out[1]!);
    expect(parsed.id).toBe(34);
    expect(parsed.error?.data?.code).toBe("usage_limit");
    expect(parsed.result).toBeUndefined();
  });

  test("agy quota failure after cancelled prompt answers turn.agent_busy with toAgent wired is still reported as usage_limit error", async () => {
    const agyQuota = "⚠ You have exhausted your quota on this model.";
    const toAgent: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      limitInMessage: true,
      turnBusyRetryDelaysMs: [5],
    });

    r.fromClient(prompt(35, "s1"));
    const firstChunk = textChunk("Working on it", "s1");
    expect(await r.fromAgent(firstChunk)).toEqual([firstChunk]);
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }));
    r.fromClient(prompt(36, "s1"));
    const busyErr = JSON.stringify({
      jsonrpc: "2.0",
      id: 35,
      error: { code: -32603, message: "another turn is already in progress", data: { code: "turn.agent_busy" } },
    });
    expect(await r.fromAgent(busyErr)).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 35, result: { stopReason: "cancelled" } })]);

    expect(await r.fromAgent(textChunk(agyQuota, "s1"))).toEqual([]);
    const out = await r.fromAgent(endTurn(36));
    expect(out).toHaveLength(2);
    expect(JSON.parse(out[0]!).params).toMatchObject({ promptRequestId: 36, state: "rejected", reason: "usage_limit" });
    const parsed = JSON.parse(out[1]!);
    expect(parsed.id).toBe(36);
    expect(parsed.error?.data?.code).toBe("usage_limit");
    expect(parsed.result).toBeUndefined();
    expect(toAgent).toEqual([]);
  });
});

describe("ZCode & OpenCode orphaned ask recovery and model/effort resume read-back (mo-0va77v)", () => {
  const zcodeForm = (id: number | string, sessionId = "s_zcode") =>
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "elicitation/create",
      params: {
        sessionId,
        mode: "form",
        message: "Pick a target",
        requestedSchema: {
          type: "object",
          properties: {
            q_0: {
              type: "string",
              title: "Target",
              oneOf: [
                { const: "alpha", title: "Alpha" },
                { const: "beta", title: "Beta" },
                { const: "__skip__", title: "Skip" },
              ],
            },
            q_0_other: { type: "string", title: "Other" },
          },
        },
      },
    });

  test("ZCode (questionForms + cancelOrphanedAsks): normal button answer still translates back without regression", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({ toAgent: (l) => toAgent.push(l), questionForms: true, cancelOrphanedAsks: true, answerIdlePermissions: false });
    r.fromClient(prompt(1, "s_zcode"));
    const [rewritten] = await r.fromAgent(zcodeForm("zf-1", "s_zcode"));
    expect(JSON.parse(rewritten!).params.requestedSchema.properties.q_0.enum).toEqual(["Alpha", "Beta", "Skip"]);

    const translated = r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: "zf-1", result: { action: "accept", content: { q_0: "Beta" } } }));
    expect(JSON.parse(translated!).result).toEqual({ action: "accept", content: { q_0: "beta" } });
    // Answered ask is not treated as orphaned on the next prompt.
    r.fromClient(prompt(2, "s_zcode"));
    expect(r.consumeOrphanCancelled()).toBe(false);
    expect(toAgent).toEqual([]);
  });

  test("ZCode (questionForms + cancelOrphanedAsks): dropped question card is cancelled before next prompt and late answer is dropped", async () => {
    const toAgent: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      log: (l) => logs.push(l),
      toAgent: (l) => toAgent.push(l),
      questionForms: true,
      cancelOrphanedAsks: true,
      answerIdlePermissions: false,
    });
    r.fromClient(prompt(1, "s_zcode"));
    const [rewritten] = await r.fromAgent(zcodeForm("zf-2", "s_zcode"));
    expect(JSON.parse(rewritten!).params.requestedSchema.properties.q_0.enum).toEqual(["Alpha", "Beta", "Skip"]);

    // Client dropped the card without answering; next prompt arrives.
    expect(r.fromClient(prompt(2, "s_zcode"))).toBeUndefined();
    expect(r.consumeOrphanCancelled()).toBe(true);
    expect(toAgent.map((l) => JSON.parse(l))).toEqual([{ jsonrpc: "2.0", id: "zf-2", result: { action: "cancel" } }]);
    expect(logs).toContain("acp-relay: cancelled orphaned elicitation zf-2 of session s_zcode before new prompt");

    // Late answer from client is dropped cleanly instead of reaching the agent.
    expect(r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: "zf-2", result: { action: "accept", content: { q_0: "Alpha" } } }))).toBeNull();
  });

  test("OpenCode (answerIdlePermissions: false + cancelOrphanedAsks): dropped permission request is cancelled before next prompt", async () => {
    const toAgent: string[] = [];
    const logs: string[] = [];
    const r = new AcpRelay({
      log: (l) => logs.push(l),
      toAgent: (l) => toAgent.push(l),
      cancelOrphanedAsks: true,
      answerIdlePermissions: false,
    });
    r.fromClient(prompt(1, "s_oc"));
    const perm = JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-oc-1",
      method: "session/request_permission",
      params: { sessionId: "s_oc", options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] },
    });
    expect(await r.fromAgent(perm)).toEqual([perm]);
    expect(r.fromClient(prompt(2, "s_oc"))).toBeUndefined();
    expect(r.consumeOrphanCancelled()).toBe(true);
    expect(toAgent.map((l) => JSON.parse(l))).toEqual([{ jsonrpc: "2.0", id: "perm-oc-1", result: { outcome: { outcome: "cancelled" } } }]);
    expect(logs).toContain("acp-relay: cancelled orphaned permission request perm-oc-1 of session s_oc before new prompt");
    expect(r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: "perm-oc-1", result: { outcome: { outcome: "selected", optionId: "allow" } } }))).toBeNull();
  });

  test("ASTRA-08: tracks confirmed model/effort and logs read-back mismatch on refused switch or divergent session/load", async () => {
    const logs: string[] = [];
    const r = new AcpRelay({ log: (l) => logs.push(l), sessionResumeTimeoutMs: 0 });

    // Confirm model + thought_level choices.
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "session/set_model", params: { sessionId: "s_z", modelId: "glm-5.2" } }));
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 10, result: { models: { currentModelId: "glm-5.2" } } }));
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "session/set_config_option", params: { sessionId: "s_z", configId: "thought_level", value: "xhigh" } }));
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 11, result: { configOptions: [{ id: "thought_level", currentValue: "xhigh" }] } }));

    expect(r.rememberedSessionState("s_z")?.modelId).toBe("glm-5.2");
    expect(r.rememberedSessionState("s_z")?.configOptions.get("thought_level")).toBe("xhigh");

    // Rejected set_model leaves remembered choice unchanged and logs rejection.
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 12, method: "session/set_model", params: { sessionId: "s_z", modelId: "bad-model" } }));
    await r.fromAgent(JSON.stringify({ jsonrpc: "2.0", id: 12, error: { code: -32602, message: "unsupported model" } }));
    expect(r.rememberedSessionState("s_z")?.modelId).toBe("glm-5.2");
    expect(logs).toContain("acp-relay: session/set_model rejected for session s_z; remembered choice unchanged");

    // Matching session/load read-back logs no mismatch.
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 13, method: "session/load", params: { sessionId: "s_z", cwd: "/w", mcpServers: [] } }));
    await r.fromAgent(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 13,
        result: { models: { currentModelId: "glm-5.2" }, configOptions: [{ id: "thought_level", currentValue: "xhigh" }] },
      }),
    );
    expect(logs.some((l) => l.includes("read-back mismatch"))).toBe(false);

    // Divergent session/resume read-back logs explicit mismatch for both model and thought_level and records truthful state.
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 14, method: "session/resume", params: { sessionId: "s_z", cwd: "/w", mcpServers: [] } }));
    await r.fromAgent(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 14,
        result: { models: { currentModelId: "glm-4.5-air" }, configOptions: [{ id: "thought_level", currentValue: "medium" }] },
      }),
    );
    expect(logs).toContain("acp-relay: session/resume read-back mismatch for session s_z (model: expected glm-5.2, got glm-4.5-air)");
    expect(logs).toContain("acp-relay: session/resume read-back mismatch for session s_z (thought_level: expected xhigh, got medium)");
    expect(r.rememberedSessionState("s_z")?.modelId).toBe("glm-4.5-air");
    expect(r.rememberedSessionState("s_z")?.configOptions.get("thought_level")).toBe("medium");
  });

  test("configOptions-only model/effort tracking unifies model state, records route, refreshes full configOptions, and excludes mode/permission options", async () => {
    const logs: string[] = [];
    const r = new AcpRelay({ log: (l) => logs.push(l), sessionResumeTimeoutMs: 0 });

    // Initial session/load returns configOptions with model, thought_level, and mode (no models.currentModelId).
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s_co", cwd: "/w", mcpServers: [] } }));
    await r.fromAgent(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          configOptions: [
            { id: "model", category: "model", currentValue: "glm-4.5-air" },
            { id: "thought_level", category: "thought_level", currentValue: "medium" },
            { id: "mode", category: "mode", currentValue: "yolo" },
            { id: "permission_policy", currentValue: "allow_all" },
          ],
        },
      }),
    );

    const s1 = r.rememberedSessionState("s_co");
    expect(s1?.modelId).toBe("glm-4.5-air");
    expect(s1?.modelRoute).toEqual({ kind: "set_config_option", configId: "model" });
    expect([...(s1?.configOptions.entries() ?? [])]).toEqual([["thought_level", "medium"]]);

    // Changing model via set_config_option updates unified modelId + refreshes the full returned configOptions list (effort changed to high),
    // and still never stores mode or permission options.
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/set_config_option", params: { sessionId: "s_co", configId: "model", value: "glm-5.3" } }));
    await r.fromAgent(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: {
          configOptions: [
            { id: "model", category: "model", currentValue: "glm-5.3" },
            { id: "thought_level", category: "thought_level", currentValue: "high" },
            { id: "mode", category: "mode", currentValue: "yolo" },
          ],
        },
      }),
    );
    const s2 = r.rememberedSessionState("s_co");
    expect(s2?.modelId).toBe("glm-5.3");
    expect(s2?.modelRoute).toEqual({ kind: "set_config_option", configId: "model" });
    expect(s2?.configOptions.has("model")).toBe(false);
    expect(s2?.configOptions.has("mode")).toBe(false);
    expect(s2?.configOptions.has("permission_policy")).toBe(false);
    expect(s2?.configOptions.get("thought_level")).toBe("high");

    // Explicitly setting mode via set_config_option is never stored in rememberedSessionState.
    r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: { sessionId: "s_co", configId: "mode", value: "yolo" } }));
    await r.fromAgent(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        result: {
          configOptions: [
            { id: "model", category: "model", currentValue: "glm-5.3" },
            { id: "thought_level", category: "thought_level", currentValue: "high" },
            { id: "mode", category: "mode", currentValue: "yolo" },
          ],
        },
      }),
    );
    expect(r.rememberedSessionState("s_co")?.configOptions.has("mode")).toBe(false);
  });

  test("trackAsk clears reused request IDs from staleAsks after agent restart so valid client replies are not dropped", async () => {
    const toAgent: string[] = [];
    const r = new AcpRelay({
      toAgent: (l) => toAgent.push(l),
      cancelOrphanedAsks: true,
      answerIdlePermissions: false,
    });
    r.fromClient(prompt(1, "s_reuse"));
    const perm0 = JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "session/request_permission",
      params: { sessionId: "s_reuse", options: [{ optionId: "allow", kind: "allow_once" }] },
    });
    expect(await r.fromAgent(perm0)).toEqual([perm0]);

    // Agent restarts: id 0 is added to staleAsks.
    r.resetAfterAgentRestart();
    // New agent restarts ACP SDK request IDs at 0 and sends a new permission request with id 0.
    r.fromClient(prompt(2, "s_reuse"));
    expect(await r.fromAgent(perm0)).toEqual([perm0]);

    // Client answers the new id 0 request: must NOT be dropped as stale.
    const reply0 = JSON.stringify({ jsonrpc: "2.0", id: 0, result: { outcome: { outcome: "selected", optionId: "allow" } } });
    expect(r.fromClient(reply0)).toBeUndefined();
  });
});
