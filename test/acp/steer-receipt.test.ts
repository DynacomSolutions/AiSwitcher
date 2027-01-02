import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { agyAdapter, agyLogRoots } from "../../src/acp/agy-turn.ts";
import {
  AcpRelay,
  ERROR_SOURCE,
  STEER_RECEIPT_METHOD,
  STEER_RECEIPT_SCHEMA_VERSION,
  type SteerReceiptParams,
} from "../../src/acp/relay.ts";
import { runAcpRelay } from "../../src/acp/relay-process.ts";

const T0 = Date.parse("2027-01-02T07:00:00.000Z");
const SESSION = "a1b2c3d4-1111-4222-8333-444455556666";
const enc = new TextEncoder();

const line = (msg: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", ...msg });
const chunk = (text: string, sessionId = SESSION) =>
  line({
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
  });
const endTurn = (id: number | string, stopReason = "end_turn") => line({ id, result: { stopReason } });

function promptReq(
  id: number | string,
  text: string,
  opts: { sessionId?: string; meta?: Record<string, unknown>; extraParams?: Record<string, unknown> } = {},
) {
  return line({
    id,
    method: "session/prompt",
    params: {
      sessionId: opts.sessionId ?? SESSION,
      prompt: [{ type: "text", text }],
      ...(opts.meta ? { _meta: opts.meta } : {}),
      ...(opts.extraParams ?? {}),
    },
  });
}

function parseReceipts(lines: readonly string[]): Array<{ method: string; id?: unknown; params: SteerReceiptParams }> {
  return lines
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((m) => m.method === STEER_RECEIPT_METHOD) as Array<{ method: string; id?: unknown; params: SteerReceiptParams }>;
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function createAgySessionDb(sessionId = SESSION, opts: { quotaOnlySchema?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ais-steer-receipt-"));
  dirs.push(dir);
  const conv = join(dir, "antigravity-cli", "conversations");
  mkdirSync(conv, { recursive: true });
  const dbPath = join(conv, `${sessionId}.db`);
  const db = new Database(dbPath);
  if (opts.quotaOnlySchema) {
    // Matches t3-antigravity-launch's 3-column quota mirror (ASTRA-15).
    db.exec("CREATE TABLE ais_quota_log (version INTEGER)");
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)");
  } else {
    db.exec(
      "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER, metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER)",
    );
  }
  const addStep = (idx: number, stepType: number, status: number, text = "") => {
    const payload = enc.encode(`\x0a\x10SYNTHETIC_FIXTURE ${text}`);
    if (opts.quotaOnlySchema) {
      db.query("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(idx, stepType, payload);
    } else {
      db.query("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(idx, stepType, status, payload);
    }
  };
  return { dir, dbPath, addStep, close: () => db.close() };
}

describe("ACP relay steer-consumption receipts (_ais/steer_receipt, mo-hz16wl / ASTRA-14,15)", () => {
  test("agy: emits consumed receipt with SQLite step evidence when steer is read and answered", async () => {
    const g = createAgySessionDb();
    g.addStep(0, 14, 3, "initial prompt");
    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const relay = new AcpRelay({ adapter, now: () => T0 });

    relay.fromClient(promptReq(1, "initial prompt"));
    // Steer arrives while prompt 1 is still open; carries client correlation ID.
    relay.fromClient(
      promptReq(2, "switch to branch B", {
        meta: { "ais/steer_correlation_id": "msg-steer-001" },
      }),
    );

    // Prompt 1 settles while prompt 2 is still running.
    expect(await relay.fromAgent(endTurn(1))).toEqual([endTurn(1)]);

    // agy writes step_type=14 (user steer) and step_type=15 status=3 (completed planner response).
    g.addStep(1, 15, 3, "initial answer");
    g.addStep(2, 14, 3, "switch to branch B");
    g.addStep(3, 15, 3, "switched to branch B");

    const replyChunk = chunk("Switched to branch B");
    expect(await relay.fromAgent(replyChunk)).toEqual([replyChunk]);

    const out = await relay.fromAgent(endTurn(2));
    expect(out).toHaveLength(2);
    // Receipt MUST precede the turn-ending prompt response so T3 observes it before turn-end requeue.
    const receipt = JSON.parse(out[0]!);
    expect(receipt).toEqual({
      jsonrpc: "2.0",
      method: STEER_RECEIPT_METHOD,
      params: {
        version: STEER_RECEIPT_SCHEMA_VERSION,
        source: ERROR_SOURCE,
        sessionId: SESSION,
        correlationId: "msg-steer-001",
        promptRequestId: 2,
        supersededPromptRequestId: 1,
        state: "consumed",
        evidenceSource: "session_log",
        reason: "session_log_verified",
        stopReason: "end_turn",
        userStepIdx: 2,
        plannerStepIdx: 3,
        dbAvailable: true,
        emittedAtMs: T0,
      },
    });
    expect(receipt.id).toBeUndefined();
    expect(out[1]).toBe(endTurn(2));
    g.close();
  });

  test("agy: late steer unconsumed on turn end emits unconsumed_on_turn_end (no false consumed from attempted dispatch)", async () => {
    const g = createAgySessionDb();
    g.addStep(0, 14, 3, "initial prompt");
    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const relay = new AcpRelay({ adapter, now: () => T0 });

    relay.fromClient(promptReq(1, "initial prompt"));
    g.addStep(1, 15, 3, "final answer already emitted");

    // Late steer arrives right before prompt 1's end_turn; agy never writes step 14/15 for it.
    relay.fromClient(
      promptReq(2, "also fix the footer", {
        meta: { "ais/steer_correlation_id": "msg-late-steer" },
      }),
    );

    // Child answers prompt 2 with end_turn (or prompt 1 then prompt 2) without ever persisting the steer step.
    expect(await relay.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    const out = await relay.fromAgent(endTurn(2));
    const receipts = parseReceipts(out);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.params).toEqual({
      version: STEER_RECEIPT_SCHEMA_VERSION,
      source: ERROR_SOURCE,
      sessionId: SESSION,
      correlationId: "msg-late-steer",
      promptRequestId: 2,
      supersededPromptRequestId: 1,
      state: "unconsumed_on_turn_end",
      evidenceSource: "session_log",
      reason: "session_log_unmatched",
      stopReason: "end_turn",
      dbAvailable: true,
      userStepFound: false,
      emittedAtMs: T0,
    });
    expect(out[out.length - 1]).toBe(endTurn(2));
    g.close();
  });

  test("agy: user step logged without completed planner step (status != 3) emits unconsumed_on_turn_end", async () => {
    const g = createAgySessionDb();
    g.addStep(0, 14, 3, "initial prompt");
    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const relay = new AcpRelay({ adapter, now: () => T0 });

    relay.fromClient(promptReq(1, "initial prompt"));
    relay.fromClient(
      promptReq(2, "check the logs", {
        meta: { "ais/steer_correlation_id": "msg-incomplete-planner" },
      }),
    );
    expect(await relay.fromAgent(endTurn(1))).toEqual([endTurn(1)]);

    // User step 14 was persisted, but planner step 15 never reached status=3 (DONE).
    g.addStep(1, 14, 3, "check the logs");
    g.addStep(2, 15, 2, "running");

    const out = await relay.fromAgent(endTurn(2));
    const receipts = parseReceipts(out);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.params).toMatchObject({
      correlationId: "msg-incomplete-planner",
      state: "unconsumed_on_turn_end",
      evidenceSource: "session_log",
      reason: "planner_step_incomplete",
      dbAvailable: true,
      userStepFound: true,
    });
    g.close();
  });

  test("agy: repeated identical steer instructions never share one proof and keep distinct correlation IDs", async () => {
    const g = createAgySessionDb();
    g.addStep(0, 14, 3, "initial task");
    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const relay = new AcpRelay({ adapter, now: () => T0 });

    relay.fromClient(promptReq(1, "initial task"));
    // First identical steer arrives during turn 1.
    relay.fromClient(
      promptReq(2, "keep it brief", {
        meta: { "ais/steer_correlation_id": "corr-repeat-1" },
      }),
    );
    // Second identical steer arrives while steer 1 is still open.
    relay.fromClient(
      promptReq(3, "keep it brief", {
        meta: { "ais/steer_correlation_id": "corr-repeat-2" },
      }),
    );

    // Only ONE matching user+planner pair is written to SQLite.
    g.addStep(1, 14, 3, "keep it brief");
    g.addStep(2, 15, 3, "brief reply once");

    expect(await relay.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    const out2 = await relay.fromAgent(endTurn(2));
    const out3 = await relay.fromAgent(endTurn(3));
    const receipts = [...parseReceipts(out2), ...parseReceipts(out3)];

    expect(receipts).toHaveLength(2);
    expect(receipts[0]!.params).toMatchObject({
      correlationId: "corr-repeat-1",
      promptRequestId: 2,
      state: "consumed",
      userStepIdx: 1,
      plannerStepIdx: 2,
    });
    expect(receipts[1]!.params).toMatchObject({
      correlationId: "corr-repeat-2",
      promptRequestId: 3,
      state: "unconsumed_on_turn_end",
      reason: "session_log_unmatched",
      dbAvailable: true,
      userStepFound: false,
    });
    g.close();
  });

  test("agy: steer with identical text to the superseded initial prompt cannot falsely claim prompt 1's SQLite step", async () => {
    const g = createAgySessionDb();
    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const relay = new AcpRelay({ adapter, now: () => T0 });

    // Prompt 1 starts before SQLite has any rows; prompt 2 steers with the exact same text before prompt 1 writes its steps.
    relay.fromClient(promptReq(1, "run the tests"));
    relay.fromClient(
      promptReq(2, "run the tests", {
        meta: { "ais/steer_correlation_id": "corr-same-as-p1" },
      }),
    );

    // Only prompt 1's user + planner step is ever persisted.
    g.addStep(0, 14, 3, "run the tests");
    g.addStep(1, 15, 3, "ran tests for prompt 1");

    // Prompt 1 settles first, reserving step idx 0; then prompt 2 settles without a second step.
    expect(await relay.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    const out2 = await relay.fromAgent(endTurn(2));
    const receipts = parseReceipts(out2);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.params).toMatchObject({
      correlationId: "corr-same-as-p1",
      promptRequestId: 2,
      state: "unconsumed_on_turn_end",
      reason: "session_log_unmatched",
      dbAvailable: true,
      userStepFound: false,
    });
    g.close();
  });

  test("agy: steer settles out-of-order before superseded prompt finishes, then is proven consumed at turn end", async () => {
    const g = createAgySessionDb();
    g.addStep(0, 14, 3, "original prompt");
    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const relay = new AcpRelay({ adapter, now: () => T0 });

    relay.fromClient(promptReq(1, "original prompt"));
    relay.fromClient(
      promptReq(2, "focus on section 2", {
        meta: { "ais/steer_correlation_id": "corr-out-of-order" },
      }),
    );

    // Child acknowledges prompt 2 early before prompt 1's turn completes and before SQLite has the steer steps.
    const out2 = await relay.fromAgent(endTurn(2));
    expect(parseReceipts(out2)).toEqual([]); // deferred until turn end because prompt 1 is still open
    expect(out2[out2.length - 1]).toBe(endTurn(2));

    // Before prompt 1 ends, agy folds the steer into the session log and answers it.
    g.addStep(1, 14, 3, "focus on section 2");
    g.addStep(2, 15, 3, "focused on section 2");

    const out1 = await relay.fromAgent(endTurn(1));
    const receipts = parseReceipts(out1);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.params).toMatchObject({
      correlationId: "corr-out-of-order",
      promptRequestId: 2,
      supersededPromptRequestId: 1,
      state: "consumed",
      evidenceSource: "session_log",
      userStepIdx: 1,
      plannerStepIdx: 2,
    });
    expect(out1[out1.length - 1]).toBe(endTurn(1));
    g.close();
  });

  test("agy: 3-column quota-only schema or missing DB fails closed with session_log_unavailable (ASTRA-15)", async () => {
    const quotaOnly = createAgySessionDb(SESSION, { quotaOnlySchema: true });
    quotaOnly.addStep(1, 14, 0, "steer text");
    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${quotaOnly.dir}`]), { waitMs: 0, now: () => T0 });
    const relay = new AcpRelay({ adapter, now: () => T0 });

    relay.fromClient(promptReq(1, "initial"));
    relay.fromClient(
      promptReq(2, "steer text", {
        meta: { "ais/steer_correlation_id": "corr-quota-schema" },
      }),
    );
    expect(await relay.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    const out = await relay.fromAgent(endTurn(2));
    const receipts = parseReceipts(out);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.params).toMatchObject({
      correlationId: "corr-quota-schema",
      state: "unconsumed_on_turn_end",
      evidenceSource: "session_log",
      reason: "session_log_unavailable",
      dbAvailable: false,
    });
    quotaOnly.close();
  });

  test("explicitly tagged steer without an open prompt (e.g. background-work window) still emits a deterministic receipt", async () => {
    const g = createAgySessionDb();
    g.addStep(0, 14, 3, "earlier prompt");
    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const relay = new AcpRelay({ adapter, now: () => T0 });

    // No open prompt on wire, but client tagged the request as a steer with a correlation ID.
    relay.fromClient(
      promptReq(10, "background steer", {
        meta: { "ais/steer_correlation_id": "corr-bg-steer" },
      }),
    );
    g.addStep(1, 14, 3, "background steer");
    g.addStep(2, 15, 3, "answered background steer");

    const out = await relay.fromAgent(endTurn(10));
    const receipts = parseReceipts(out);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.params).toEqual({
      version: STEER_RECEIPT_SCHEMA_VERSION,
      source: ERROR_SOURCE,
      sessionId: SESSION,
      correlationId: "corr-bg-steer",
      promptRequestId: 10,
      state: "consumed",
      evidenceSource: "session_log",
      reason: "session_log_verified",
      stopReason: "end_turn",
      userStepIdx: 1,
      plannerStepIdx: 2,
      dbAvailable: true,
      emittedAtMs: T0,
    });
    g.close();
  });

  test("generic ACP agent (no session-log verifier): distinguishes consumed vs unconsumed_on_turn_end vs rejected", async () => {
    const relay = new AcpRelay({ now: () => T0 });

    // 1. Consumed: steer produces real output and ends with end_turn.
    relay.fromClient(promptReq(1, "p1"));
    relay.fromClient(promptReq(2, "steer ok", { meta: { "ais/steer_correlation_id": "gen-consumed" } }));
    expect(await relay.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    const reply = chunk("handled steer");
    expect(await relay.fromAgent(reply)).toEqual([reply]);
    const outConsumed = await relay.fromAgent(endTurn(2));
    expect(parseReceipts(outConsumed)[0]!.params).toMatchObject({
      correlationId: "gen-consumed",
      state: "consumed",
      evidenceSource: "acp_stream",
      reason: "acp_output_and_end_turn",
      stopReason: "end_turn",
    });

    // 2. Unconsumed on turn end: steer arrives late, output came before p3 settled, p4 ends empty.
    relay.fromClient(promptReq(3, "p3"));
    relay.fromClient(promptReq(4, "late steer", { meta: { "ais/steer_correlation_id": "gen-unconsumed" } }));
    // Output while both p3 and p4 are open is ambiguous (may belong to p3) and must not prove p4 consumed.
    const oldReply = chunk("p3 final tail");
    expect(await relay.fromAgent(oldReply)).toEqual([oldReply]);
    expect(await relay.fromAgent(endTurn(3))).toEqual([endTurn(3)]);
    const outUnconsumed = await relay.fromAgent(endTurn(4));
    expect(parseReceipts(outUnconsumed)[0]!.params).toMatchObject({
      correlationId: "gen-unconsumed",
      state: "unconsumed_on_turn_end",
      evidenceSource: "acp_stream",
      reason: "no_output_on_turn_end",
      stopReason: "end_turn",
    });

    // 3. Rejected: JSON-RPC error or refusal / cancel.
    relay.fromClient(promptReq(5, "p5"));
    relay.fromClient(promptReq(6, "rejected steer", { meta: { "ais/steer_correlation_id": "gen-rejected" } }));
    expect(await relay.fromAgent(endTurn(5))).toEqual([endTurn(5)]);
    const errLine = line({ id: 6, error: { code: -32603, message: "Agent rejected steer" } });
    const outRejected = await relay.fromAgent(errLine);
    expect(parseReceipts(outRejected)[0]!.params).toMatchObject({
      correlationId: "gen-rejected",
      state: "rejected",
      evidenceSource: "rpc_response",
      reason: "rpc_error",
      errorCode: -32603,
    });
  });

  test("fallback correlation IDs are deterministic and unique across repeated identical steers without client _meta", async () => {
    const relay = new AcpRelay({ now: () => T0 });
    relay.fromClient(promptReq(1, "base"));
    relay.fromClient(promptReq(2, "same text"));
    relay.fromClient(promptReq(3, "same text"));

    expect(await relay.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    const out2 = await relay.fromAgent(endTurn(2));
    const out3 = await relay.fromAgent(endTurn(3));
    const receipts = [...parseReceipts(out2), ...parseReceipts(out3)];
    expect(receipts).toHaveLength(2);
    expect(receipts[0]!.params.correlationId).toBe(`ais-steer:${SESSION}:2:1`);
    expect(receipts[1]!.params.correlationId).toBe(`ais-steer:${SESSION}:3:2`);
    expect(receipts[0]!.params.correlationId).not.toBe(receipts[1]!.params.correlationId);
  });

  test("runAcpRelay end-to-end: emits consumed and unconsumed_on_turn_end receipts over stdio with real child process", async () => {
    const g = createAgySessionDb(SESSION);
    g.addStep(0, 14, 3, "turn 1");

    const script = join(g.dir, "fake-agy.cjs");
    writeFileSync(
      script,
      `
const readline = require("node:readline");
const { Database } = require("bun:sqlite");
const db = new Database(${JSON.stringify(g.dbPath)});
const rl = readline.createInterface({ input: process.stdin });
let openId = null;
let stepIdx = 1;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

rl.on("line", (raw) => {
  const m = JSON.parse(raw);
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: ${JSON.stringify(SESSION)} } });
  if (m.method === "session/prompt") {
    const text = m.params?.prompt?.[0]?.text || "";
    if (text === "start-turn") {
      openId = m.id;
      return;
    }
    if (text === "consumed-steer") {
      // Finish prior turn, record user+planner steps for the steer, emit reply, and end turn.
      if (openId !== null) { send({ jsonrpc: "2.0", id: openId, result: { stopReason: "end_turn" } }); openId = null; }
      db.query("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 14, 3, ?)").run(stepIdx++, Buffer.from("SYNTHETIC_FIXTURE " + text));
      db.query("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 3, ?)").run(stepIdx++, Buffer.from("SYNTHETIC_FIXTURE answer"));
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: ${JSON.stringify(SESSION)}, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "steer applied" } } } });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text === "late-unconsumed-steer") {
      // Prior turn ends without writing any SQLite step for the late steer.
      if (openId !== null) { send({ jsonrpc: "2.0", id: openId, result: { stopReason: "end_turn" } }); openId = null; }
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      return;
    }
  }
});
rl.on("close", () => { db.close(); process.exit(0); });
`,
      "utf8",
    );

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const received: Record<string, unknown>[] = [];
    let buf = "";
    const waiters: Array<() => void> = [];
    stdout.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
        const raw = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (raw) received.push(JSON.parse(raw) as Record<string, unknown>);
      }
      for (const w of waiters.splice(0)) w();
    });
    const waitFor = async (pred: () => boolean, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting; got=${JSON.stringify(received)}`);
        await new Promise<void>((r) => {
          waiters.push(r);
          setTimeout(r, 25);
        });
      }
    };

    const done = runAcpRelay({
      command: process.execPath,
      args: [script],
      adapter: agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 50 }),
      stdin,
      stdout,
      stderr: new PassThrough(),
      log: () => {},
      limit: false,
      keepaliveIntervalMs: 0,
      recoverOnUnexpectedExit0: false,
    });

    const send = (raw: string) => stdin.write(`${raw}\n`);
    send(line({ id: 0, method: "initialize", params: { protocolVersion: 1 } }));
    await waitFor(() => received.some((m) => m.id === 0));
    send(line({ id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [] } }));
    await waitFor(() => received.some((m) => m.id === 1));

    // Scenario A: steer is consumed in SQLite.
    send(promptReq(2, "start-turn"));
    send(promptReq(3, "consumed-steer", { meta: { "ais/steer_correlation_id": "e2e-consumed" } }));
    await waitFor(() => received.some((m) => m.id === 3));

    const idxConsumedReceipt = received.findIndex(
      (m) => m.method === STEER_RECEIPT_METHOD && (m.params as SteerReceiptParams)?.correlationId === "e2e-consumed",
    );
    const idxPrompt3Res = received.findIndex((m) => m.id === 3);
    expect(idxConsumedReceipt).toBeGreaterThan(-1);
    expect(idxConsumedReceipt).toBeLessThan(idxPrompt3Res);
    expect((received[idxConsumedReceipt]!.params as SteerReceiptParams).state).toBe("consumed");
    expect((received[idxConsumedReceipt]!.params as SteerReceiptParams).evidenceSource).toBe("session_log");

    // Scenario B: late steer is NOT consumed before turn ends.
    send(promptReq(4, "start-turn"));
    send(promptReq(5, "late-unconsumed-steer", { meta: { "ais/steer_correlation_id": "e2e-unconsumed" } }));
    await waitFor(() => received.some((m) => m.id === 5));

    const idxUnconsumedReceipt = received.findIndex(
      (m) => m.method === STEER_RECEIPT_METHOD && (m.params as SteerReceiptParams)?.correlationId === "e2e-unconsumed",
    );
    const idxPrompt5Res = received.findIndex((m) => m.id === 5);
    expect(idxUnconsumedReceipt).toBeGreaterThan(-1);
    expect(idxUnconsumedReceipt).toBeLessThan(idxPrompt5Res);
    expect((received[idxUnconsumedReceipt]!.params as SteerReceiptParams).state).toBe("unconsumed_on_turn_end");
    expect((received[idxUnconsumedReceipt]!.params as SteerReceiptParams).evidenceSource).toBe("session_log");
    expect((received[idxUnconsumedReceipt]!.params as SteerReceiptParams).reason).toBe("session_log_unmatched");

    stdin.end();
    expect(await done).toBe(0);
    g.close();
  }, 30_000);

  test("agy: polls SQLite up to waitMs for async step flush and claims distinct indices for two consumed identical steers", async () => {
    const g = createAgySessionDb();
    g.addStep(0, 14, 3, "initial");
    let clock = T0;
    let readyToFlush = false;
    let flushPolls = 0;
    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), {
      waitMs: 120,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        if (!readyToFlush) return;
        flushPolls += 1;
        if (flushPolls === 2) {
          g.addStep(1, 14, 3, "keep going");
          g.addStep(2, 15, 3, "first ok");
          g.addStep(3, 14, 3, "keep going");
          g.addStep(4, 15, 3, "second ok");
        }
      },
    });
    const relay = new AcpRelay({ adapter, now: () => clock });

    relay.fromClient(promptReq(1, "initial"));
    relay.fromClient(promptReq(2, "keep going", { meta: { "ais/steer_correlation_id": "dup-1" } }));
    relay.fromClient(promptReq(3, "keep going", { meta: { "ais/steer_correlation_id": "dup-2" } }));

    expect(await relay.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    const out2 = await relay.fromAgent(endTurn(2));
    expect(parseReceipts(out2)).toEqual([]); // deferred because prompt 3 is still open and DB not flushed yet
    readyToFlush = true;
    const out3 = await relay.fromAgent(endTurn(3));
    const receipts = parseReceipts(out3);

    expect(flushPolls).toBeGreaterThanOrEqual(2);
    expect(receipts).toHaveLength(2);
    expect(receipts[0]!.params).toMatchObject({
      correlationId: "dup-1",
      promptRequestId: 2,
      state: "consumed",
      userStepIdx: 1,
      plannerStepIdx: 2,
    });
    expect(receipts[1]!.params).toMatchObject({
      correlationId: "dup-2",
      promptRequestId: 3,
      state: "consumed",
      userStepIdx: 3,
      plannerStepIdx: 4,
    });
    g.close();
  });

  test("client session/cancel on a steer emits rejected receipt with reason=cancelled", async () => {
    const relay = new AcpRelay({ now: () => T0 });
    relay.fromClient(promptReq(1, "base"));
    relay.fromClient(promptReq(2, "abort this steer", { meta: { "ais/steer_correlation_id": "corr-cancelled" } }));
    relay.fromClient(line({ method: "session/cancel", params: { sessionId: SESSION } }));

    expect(await relay.fromAgent(endTurn(1, "cancelled"))).toEqual([endTurn(1, "cancelled")]);
    const out2 = await relay.fromAgent(endTurn(2, "cancelled"));
    const receipts = parseReceipts(out2);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.params).toMatchObject({
      correlationId: "corr-cancelled",
      promptRequestId: 2,
      state: "rejected",
      evidenceSource: "rpc_response",
      reason: "cancelled",
      stopReason: "cancelled",
    });
  });

  test("adapter turnOutcome='ok' (e.g. kimi-code) marks steer consumed even without streamed chunks", async () => {
    const relay = new AcpRelay({
      now: () => T0,
      adapter: {
        promptStarting: () => "mark",
        turnOutcome: async () => "ok",
      },
    });
    relay.fromClient(promptReq(1, "base"));
    relay.fromClient(promptReq(2, "silent command steer", { meta: { "ais/steer_correlation_id": "corr-kimi-ok" } }));
    expect(await relay.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    const out2 = await relay.fromAgent(endTurn(2));
    const receipts = parseReceipts(out2);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.params).toMatchObject({
      correlationId: "corr-kimi-ok",
      promptRequestId: 2,
      state: "consumed",
      evidenceSource: "acp_stream",
      reason: "adapter_turn_ok",
      stopReason: "end_turn",
    });
  });
});
