import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { agyAdapter, agyLogRoots } from "../../src/acp/agy-turn.ts";
import { kimiAdapter } from "../../src/acp/kimi-turn.ts";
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

function encodeVarint(n: number): Uint8Array {
  const bytes: number[] = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return new Uint8Array(bytes);
}

function encodePbBytes(fieldNum: number, payload: Uint8Array): Uint8Array {
  const tag = encodeVarint((fieldNum << 3) | 2);
  const len = encodeVarint(payload.length);
  const out = new Uint8Array(tag.length + len.length + payload.length);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(payload, tag.length + len.length);
  return out;
}

function encodePbVarint(fieldNum: number, value: number): Uint8Array {
  const tag = encodeVarint(fieldNum << 3);
  const val = encodeVarint(value);
  const out = new Uint8Array(tag.length + val.length);
  out.set(tag, 0);
  out.set(val, tag.length);
  return out;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Encodes a `step_type = 14` protobuf payload matching real agy SQLite layout (`top.field(19)` UserInput). */
function encodeAgyUserStepPayload(text: string, opts: { runtimeInfo?: string; omitField2?: boolean } = {}): Uint8Array {
  const items: Uint8Array[] = [];
  if (text !== "") items.push(encodePbBytes(3, encodePbBytes(1, enc.encode(text))));
  if (opts.runtimeInfo !== undefined) {
    items.push(encodePbBytes(3, encodePbBytes(1, enc.encode(opts.runtimeInfo))));
  }
  const fullText = opts.runtimeInfo !== undefined ? `${text}${opts.runtimeInfo}` : text;
  const userInput = concatBytes([
    ...(!opts.omitField2 && fullText !== "" ? [encodePbBytes(2, enc.encode(fullText))] : []),
    ...items,
  ]);
  return concatBytes([encodePbVarint(1, 14), encodePbVarint(4, 3), encodePbBytes(19, userInput)]);
}

function createAgySessionDb(sessionId = SESSION, opts: { quotaOnlySchema?: boolean; plainTextSteps?: boolean } = {}) {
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
  const addStep = (
    idx: number,
    stepType: number,
    status: number,
    text = "",
    stepOpts?: { runtimeInfo?: string; omitField2?: boolean; rawPayload?: Uint8Array },
  ) => {
    const payload =
      stepOpts?.rawPayload ??
      (stepType === 14 && !opts.plainTextSteps ? encodeAgyUserStepPayload(text, stepOpts) : enc.encode(text));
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
      db.query("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 14, 3, ?)").run(stepIdx++, Buffer.from(text));
      db.query("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 3, ?)").run(stepIdx++, Buffer.from("answer"));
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

  test("kimi-code: adapter turnOutcome='ok' from superseded cancelled turn never marks empty dropped steer consumed", async () => {
    const home = mkdtempSync(join(tmpdir(), "ais-kimi-steer-"));
    dirs.push(home);
    const agentDir = join(home, "sessions", "w", SESSION, "agents", "main");
    mkdirSync(agentDir, { recursive: true });
    const wirePath = join(agentDir, "wire.jsonl");
    writeFileSync(wirePath, "", "utf8");

    const relay = new AcpRelay({
      now: () => T0,
      adapter: kimiAdapter(home, { waitMs: 0 }),
    });
    relay.fromClient(promptReq(1, "initial task"));
    relay.fromClient(promptReq(2, "dropped steer", { meta: { "ais/steer_correlation_id": "corr-kimi-dropped" } }));

    // Only p1's cancelled turn.ended was written to wire.jsonl; kimiAdapter.turnOutcome returns "ok" for it.
    writeFileSync(wirePath, `${JSON.stringify({ type: "turn.ended", reason: "cancelled" })}\n`, "utf8");

    expect(await relay.fromAgent(endTurn(1, "cancelled"))).toEqual([endTurn(1, "cancelled")]);
    const out2 = await relay.fromAgent(endTurn(2));
    const receipts = parseReceipts(out2);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.params).toEqual({
      version: STEER_RECEIPT_SCHEMA_VERSION,
      source: ERROR_SOURCE,
      sessionId: SESSION,
      correlationId: "corr-kimi-dropped",
      promptRequestId: 2,
      supersededPromptRequestId: 1,
      state: "unconsumed_on_turn_end",
      evidenceSource: "acp_stream",
      reason: "no_output_on_turn_end",
      stopReason: "end_turn",
      emittedAtMs: T0,
    });
    expect(out2[out2.length - 1]).toBe(endTurn(2));

    // When a subsequent Kimi steer actually produces post-steer output + end_turn, it IS marked consumed.
    relay.fromClient(promptReq(3, "next base"));
    relay.fromClient(promptReq(4, "real steer", { meta: { "ais/steer_correlation_id": "corr-kimi-real" } }));
    expect(await relay.fromAgent(endTurn(3, "cancelled"))).toEqual([endTurn(3, "cancelled")]);
    const reply = chunk("Applied your steer");
    expect(await relay.fromAgent(reply)).toEqual([reply]);
    writeFileSync(wirePath, `${JSON.stringify({ type: "turn.ended", reason: "completed" })}\n`, "utf8");
    const out4 = await relay.fromAgent(endTurn(4));
    const receipts4 = parseReceipts(out4);
    expect(receipts4).toHaveLength(1);
    expect(receipts4[0]!.params).toMatchObject({
      correlationId: "corr-kimi-real",
      promptRequestId: 4,
      state: "consumed",
      evidenceSource: "acp_stream",
      reason: "acp_output_and_end_turn",
      stopReason: "end_turn",
    });
  });

  test("agy: exact normalized full-text match rejects substring false positives (protobuf + plain text + runtime_info)", async () => {
    for (const plainTextSteps of [false, true]) {
      const g = createAgySessionDb(SESSION, { plainTextSteps });
      g.addStep(0, 14, 3, "initial");
      const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
      const relay = new AcpRelay({ adapter, now: () => T0 });

      relay.fromClient(promptReq(1, "initial"));
      relay.fromClient(promptReq(2, "deploy", { meta: { "ais/steer_correlation_id": "corr-sub-dropped" } }));
      relay.fromClient(promptReq(3, "do   not\ndeploy yet", { meta: { "ais/steer_correlation_id": "corr-sub-consumed" } }));

      g.addStep(1, 15, 3, "initial answer");
      // Only "do not deploy yet" (with optional harness <runtime_info> item in protobuf mode) was persisted.
      g.addStep(2, 14, 3, "do not deploy yet", {
        ...(plainTextSteps ? {} : { runtimeInfo: "<runtime_info>Synthetic harness footer.</runtime_info>", omitField2: true }),
      });
      g.addStep(3, 15, 3, "held deploy");

      const all = [...(await relay.fromAgent(endTurn(1))), ...(await relay.fromAgent(endTurn(2))), ...(await relay.fromAgent(endTurn(3)))];
      const receipts = parseReceipts(all);
      expect(receipts).toHaveLength(2);
      expect(receipts[0]!.params).toMatchObject({
        correlationId: "corr-sub-dropped",
        promptRequestId: 2,
        state: "unconsumed_on_turn_end",
        evidenceSource: "session_log",
        reason: "session_log_unmatched",
        dbAvailable: true,
        userStepFound: false,
      });
      expect(receipts[1]!.params).toMatchObject({
        correlationId: "corr-sub-consumed",
        promptRequestId: 3,
        state: "consumed",
        evidenceSource: "session_log",
        reason: "session_log_verified",
        userStepIdx: 2,
        plannerStepIdx: 3,
        dbAvailable: true,
      });
      g.close();
    }
  });

  test("agy: image-only steer (no text blocks) never claims arbitrary later user steps", async () => {
    const g = createAgySessionDb();
    g.addStep(0, 14, 3, "initial");
    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const relay = new AcpRelay({ adapter, now: () => T0 });

    relay.fromClient(promptReq(1, "initial"));
    // Image-only steer with no text block at all.
    relay.fromClient(
      line({
        id: 2,
        method: "session/prompt",
        params: {
          sessionId: SESSION,
          prompt: [{ type: "image", data: "SYNTHETIC_FIXTURE", mimeType: "image/png" }],
          _meta: { "ais/steer_correlation_id": "corr-image-only" },
        },
      }),
    );
    relay.fromClient(promptReq(3, "other text", { meta: { "ais/steer_correlation_id": "corr-after-image" } }));

    g.addStep(1, 15, 3, "initial done");
    g.addStep(2, 14, 3, "other text");
    g.addStep(3, 15, 3, "other text done");

    const all = [...(await relay.fromAgent(endTurn(1))), ...(await relay.fromAgent(endTurn(2))), ...(await relay.fromAgent(endTurn(3)))];
    const receipts = parseReceipts(all);
    expect(receipts).toHaveLength(2);
    expect(receipts[0]!.params).toMatchObject({
      correlationId: "corr-image-only",
      promptRequestId: 2,
      state: "unconsumed_on_turn_end",
      evidenceSource: "session_log",
      reason: "steer_text_unavailable",
      dbAvailable: true,
    });
    expect(receipts[1]!.params).toMatchObject({
      correlationId: "corr-after-image",
      promptRequestId: 3,
      state: "consumed",
      evidenceSource: "session_log",
      userStepIdx: 2,
      plannerStepIdx: 3,
    });
    g.close();
  });

  test("agy: superseded prompt ending cancelled or with RPC error still reserves its user step so identical dropped steer cannot steal it", async () => {
    // Case A: p1 ends cancelled after writing user+planner steps; identical p2 is dropped.
    const g1 = createAgySessionDb();
    const relay1 = new AcpRelay({
      adapter: agyAdapter(agyLogRoots([`--gemini-dir=${g1.dir}`]), { waitMs: 0, now: () => T0 }),
      now: () => T0,
    });
    relay1.fromClient(promptReq(1, "run the tests"));
    relay1.fromClient(promptReq(2, "run the tests", { meta: { "ais/steer_correlation_id": "corr-cancelled-p1" } }));
    g1.addStep(0, 14, 3, "run the tests");
    g1.addStep(1, 15, 3, "p1 planner");

    expect(await relay1.fromAgent(endTurn(1, "cancelled"))).toEqual([endTurn(1, "cancelled")]);
    const out2 = await relay1.fromAgent(endTurn(2));
    const receipts1 = parseReceipts(out2);
    expect(receipts1).toHaveLength(1);
    expect(receipts1[0]!.params).toMatchObject({
      correlationId: "corr-cancelled-p1",
      promptRequestId: 2,
      state: "unconsumed_on_turn_end",
      evidenceSource: "session_log",
      reason: "session_log_unmatched",
      userStepFound: false,
    });
    g1.close();

    // Case B: p1 ends cancelled after writing ONLY user step 0 (no planner step yet); p2 dropped; p3 runs and writes
    // user step 2 + planner step 3. Step 0 was reserved by p1 even without a planner step, so p2 cannot pair step 0 with step 3.
    const g2 = createAgySessionDb();
    const relay2 = new AcpRelay({
      adapter: agyAdapter(agyLogRoots([`--gemini-dir=${g2.dir}`]), { waitMs: 0, now: () => T0 }),
      now: () => T0,
    });
    relay2.fromClient(promptReq(1, "run the tests"));
    relay2.fromClient(promptReq(2, "run the tests", { meta: { "ais/steer_correlation_id": "corr-no-planner-p1" } }));
    relay2.fromClient(promptReq(3, "different follow-up", { meta: { "ais/steer_correlation_id": "corr-p3-ok" } }));
    g2.addStep(0, 14, 3, "run the tests");

    expect(await relay2.fromAgent(endTurn(1, "cancelled"))).toEqual([endTurn(1, "cancelled")]);
    g2.addStep(2, 14, 3, "different follow-up");
    g2.addStep(3, 15, 3, "answered p3");

    const all2 = [...(await relay2.fromAgent(endTurn(2))), ...(await relay2.fromAgent(endTurn(3)))];
    const receipts2 = parseReceipts(all2);
    expect(receipts2).toHaveLength(2);
    expect(receipts2[0]!.params).toMatchObject({
      correlationId: "corr-no-planner-p1",
      promptRequestId: 2,
      state: "unconsumed_on_turn_end",
      reason: "session_log_unmatched",
      userStepFound: false,
    });
    expect(receipts2[1]!.params).toMatchObject({
      correlationId: "corr-p3-ok",
      promptRequestId: 3,
      state: "consumed",
      userStepIdx: 2,
      plannerStepIdx: 3,
    });
    g2.close();
  });

  test("agy: multiple unmatched steers share ONE common waitMs deadline instead of serial waits per steer", async () => {
    const g = createAgySessionDb();
    g.addStep(0, 14, 3, "initial");
    let clock = T0;
    let totalSleepMs = 0;
    let sleepCalls = 0;
    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), {
      waitMs: 600,
      now: () => clock,
      sleep: async (ms) => {
        sleepCalls += 1;
        totalSleepMs += ms;
        clock += ms;
      },
    });
    const relay = new AcpRelay({ adapter, now: () => clock });

    relay.fromClient(promptReq(1, "initial"));
    relay.fromClient(promptReq(2, "unmatched steer one", { meta: { "ais/steer_correlation_id": "corr-wait-1" } }));
    relay.fromClient(promptReq(3, "unmatched steer two", { meta: { "ais/steer_correlation_id": "corr-wait-2" } }));
    relay.fromClient(promptReq(4, "unmatched steer three", { meta: { "ais/steer_correlation_id": "corr-wait-3" } }));
    relay.fromClient(promptReq(5, "unmatched steer four", { meta: { "ais/steer_correlation_id": "corr-wait-4" } }));
    // Write p1's planner step so `turnOutcome` sees a non-error step and returns immediately without polling.
    g.addStep(1, 15, 3, "initial done");

    expect(await relay.fromAgent(endTurn(1))).toEqual([endTurn(1)]);
    expect(parseReceipts(await relay.fromAgent(endTurn(2)))).toEqual([]);
    expect(parseReceipts(await relay.fromAgent(endTurn(3)))).toEqual([]);
    expect(parseReceipts(await relay.fromAgent(endTurn(4)))).toEqual([]);
    expect(totalSleepMs).toBe(0);

    // Last prompt settles: all 4 unmatched steers flush under ONE 600 ms budget, not 4 * 600 ms = 2400 ms.
    const out5 = await relay.fromAgent(endTurn(5));
    const receipts = parseReceipts(out5);
    expect(receipts).toHaveLength(4);
    expect(receipts.map((r) => r.params.correlationId)).toEqual(["corr-wait-1", "corr-wait-2", "corr-wait-3", "corr-wait-4"]);
    expect(receipts.every((r) => r.params.state === "unconsumed_on_turn_end")).toBe(true);
    expect(totalSleepMs).toBe(600);
    expect(sleepCalls).toBe(15); // 600 / 40ms step
    expect(clock - T0).toBe(600);
    g.close();
  });

  test("backoff cancel, stale busy retry drop, and loopback error exit all flush deferred steers strictly before final response", async () => {
    const busyErr = (id: number) =>
      line({
        id,
        error: {
          code: -32603,
          message: "turn.agent_busy: another turn is already in progress",
          data: { code: "turn.agent_busy" },
        },
      });

    // 1. Last prompt cancels during turn.agent_busy backoff while an earlier steer (p2) was deferred.
    {
      const g = createAgySessionDb();
      g.addStep(0, 14, 3, "initial");
      const out: string[] = [];
      const relay = new AcpRelay({
        adapter: agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 }),
        toAgent: () => {},
        toClient: (l) => out.push(l),
        turnBusyRetryDelaysMs: [60_000],
        now: () => T0,
      });
      relay.fromClient(promptReq(1, "initial"));
      relay.fromClient(promptReq(2, "steer two", { meta: { "ais/steer_correlation_id": "corr-backoff-p2" } }));
      out.push(...(await relay.fromAgent(endTurn(1))));
      relay.fromClient(promptReq(3, "steer three", { meta: { "ais/steer_correlation_id": "corr-backoff-p3" } }));
      out.push(...(await relay.fromAgent(endTurn(2))));
      out.push(...(await relay.fromAgent(busyErr(3))));

      // Client cancels while p3 is sleeping in busy backoff -> settles last open prompt synchronously.
      relay.fromClient(line({ method: "session/cancel", params: { sessionId: SESSION } }));
      expect(relay.hasOpenPrompts()).toBe(false);

      const parsed = out.map((l) => JSON.parse(l) as Record<string, unknown>);
      const idxP2Receipt = parsed.findIndex(
        (m) => m.method === STEER_RECEIPT_METHOD && (m.params as SteerReceiptParams)?.correlationId === "corr-backoff-p2",
      );
      const idxP3Receipt = parsed.findIndex(
        (m) => m.method === STEER_RECEIPT_METHOD && (m.params as SteerReceiptParams)?.correlationId === "corr-backoff-p3",
      );
      const idxP3Resp = parsed.findIndex((m) => m.id === 3);
      expect(idxP2Receipt).toBeGreaterThan(-1);
      expect(idxP3Receipt).toBeGreaterThan(-1);
      expect(idxP3Resp).toBeGreaterThan(-1);
      expect(idxP2Receipt).toBeLessThan(idxP3Resp);
      expect(idxP3Receipt).toBeLessThan(idxP3Resp);
      expect((parsed[idxP2Receipt]!.params as SteerReceiptParams).state).toBe("unconsumed_on_turn_end");
      expect((parsed[idxP3Receipt]!.params as SteerReceiptParams).state).toBe("rejected");
      expect(relay.takeEndSteerReceipts()).toEqual([]); // nothing left orphaned in pendingSteers
      g.close();
    }

    // 2. Last prompt's held busy retry is dropped via isStaleBusyRetryLine while p2 was deferred.
    {
      const g = createAgySessionDb();
      g.addStep(0, 14, 3, "initial");
      const sentToAgent: string[] = [];
      const out: string[] = [];
      const relay = new AcpRelay({
        adapter: agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 }),
        toAgent: (l) => sentToAgent.push(l),
        toClient: (l) => out.push(l),
        turnBusyRetryDelaysMs: [5],
        now: () => T0,
      });
      relay.fromClient(promptReq(1, "initial"));
      relay.fromClient(promptReq(2, "steer two", { meta: { "ais/steer_correlation_id": "corr-stale-p2" } }));
      out.push(...(await relay.fromAgent(endTurn(1))));
      relay.fromClient(promptReq(3, "steer three", { meta: { "ais/steer_correlation_id": "corr-stale-p3" } }));
      out.push(...(await relay.fromAgent(endTurn(2))));
      out.push(...(await relay.fromAgent(busyErr(3))));
      // Wait for retry line to be emitted to `sentToAgent` (simulating relay-process `held` queue).
      await Bun.sleep(25);
      expect(sentToAgent).toHaveLength(1);
      // Cancel arrives while retry line is still in `held` (timer already fired, so prompt stays open until drop).
      relay.fromClient(line({ method: "session/cancel", params: { sessionId: SESSION } }));
      expect(relay.isStaleBusyRetryLine(sentToAgent[0]!)).toBe(true);
      expect(relay.hasOpenPrompts()).toBe(false);

      const parsed = out.map((l) => JSON.parse(l) as Record<string, unknown>);
      const idxP2Receipt = parsed.findIndex(
        (m) => m.method === STEER_RECEIPT_METHOD && (m.params as SteerReceiptParams)?.correlationId === "corr-stale-p2",
      );
      const idxP3Receipt = parsed.findIndex(
        (m) => m.method === STEER_RECEIPT_METHOD && (m.params as SteerReceiptParams)?.correlationId === "corr-stale-p3",
      );
      const idxP3Resp = parsed.findIndex((m) => m.id === 3);
      expect(idxP2Receipt).toBeGreaterThan(-1);
      expect(idxP3Receipt).toBeGreaterThan(-1);
      expect(idxP2Receipt).toBeLessThan(idxP3Resp);
      expect(idxP3Receipt).toBeLessThan(idxP3Resp);
      expect((parsed[idxP2Receipt]!.params as SteerReceiptParams).state).toBe("unconsumed_on_turn_end");
      expect((parsed[idxP3Receipt]!.params as SteerReceiptParams).state).toBe("rejected");
      expect(relay.takeEndSteerReceipts()).toEqual([]);
      g.close();
    }

    // 3. Last prompt aborts loopback ECONNREFUSED retry when real output arrives during backoff while p2 was deferred.
    {
      const g = createAgySessionDb();
      g.addStep(0, 14, 3, "initial");
      const out: string[] = [];
      const relay = new AcpRelay({
        adapter: agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 }),
        toAgent: () => {},
        toClient: (l) => out.push(l),
        loopbackRetryDelaysMs: [15],
        now: () => T0,
      });
      relay.fromClient(promptReq(1, "initial"));
      relay.fromClient(promptReq(2, "steer two", { meta: { "ais/steer_correlation_id": "corr-loop-p2" } }));
      out.push(...(await relay.fromAgent(endTurn(1))));
      relay.fromClient(promptReq(3, "steer three", { meta: { "ais/steer_correlation_id": "corr-loop-p3" } }));
      out.push(...(await relay.fromAgent(endTurn(2))));
      out.push(
        ...(await relay.fromAgent(
          line({ id: 3, error: { code: -32603, message: "connect ECONNREFUSED 127.0.0.1:43210" } }),
        )),
      );
      // Real assistant output arrives during loopback backoff -> timer fires and settles p3 with original error.
      out.push(...(await relay.fromAgent(chunk("partial output"))));
      await Bun.sleep(40);
      expect(relay.hasOpenPrompts()).toBe(false);

      const parsed = out.map((l) => JSON.parse(l) as Record<string, unknown>);
      const idxP2Receipt = parsed.findIndex(
        (m) => m.method === STEER_RECEIPT_METHOD && (m.params as SteerReceiptParams)?.correlationId === "corr-loop-p2",
      );
      const idxP3Receipt = parsed.findIndex(
        (m) => m.method === STEER_RECEIPT_METHOD && (m.params as SteerReceiptParams)?.correlationId === "corr-loop-p3",
      );
      const idxP3Resp = parsed.findIndex((m) => m.id === 3);
      expect(idxP2Receipt).toBeGreaterThan(-1);
      expect(idxP3Receipt).toBeGreaterThan(-1);
      expect(idxP2Receipt).toBeLessThan(idxP3Resp);
      expect(idxP3Receipt).toBeLessThan(idxP3Resp);
      expect((parsed[idxP2Receipt]!.params as SteerReceiptParams).state).toBe("unconsumed_on_turn_end");
      expect((parsed[idxP3Receipt]!.params as SteerReceiptParams).state).toBe("rejected");
      expect(relay.takeEndSteerReceipts()).toEqual([]);
      g.close();
    }
  });

  test("runAcpRelay: in-place child restart emits ALL steer receipts strictly BEFORE cancelled prompt responses", async () => {
    const g = createAgySessionDb(SESSION);
    g.addStep(0, 14, 3, "initial");
    const flag = join(g.dir, "restarted.flag");
    const script = join(g.dir, "restart-agent.ts");
    writeFileSync(
      script,
      `
import { existsSync, writeFileSync } from "node:fs";
const flag = ${JSON.stringify(flag)};
const first = !existsSync(flag);
writeFileSync(flag, "1");
let buf = "";
const send = (m: Record<string, unknown>) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (c) => {
  buf += c.toString("utf8");
  for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
    const m = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (m.method === "initialize" || m.method === "session/load") {
      send({ id: m.id, result: {} });
    } else if (m.method === "session/prompt" && first && m.id === 2) {
      // Acknowledge deferred steer p2 early without writing to SQLite; p1 and p3 stay open.
      send({ id: m.id, result: { stopReason: "end_turn" } });
    } else if (m.method === "session/cancel" && first) {
      process.exit(0);
    } else if (m.method === "session/prompt" && !first) {
      send({ id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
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
      adapter: agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0 }),
      stdin,
      stdout,
      stderr: new PassThrough(),
      log: () => {},
      limit: false,
      keepaliveIntervalMs: 0,
      restartBackoffMs: 5,
    });

    const send = (raw: string) => stdin.write(`${raw}\n`);
    send(line({ id: 0, method: "initialize", params: { protocolVersion: 1 } }));
    await waitFor(() => received.some((m) => m.id === 0));

    // p1 open, p2 deferred steer (answered early by child), p3 open steer -> client sends session/cancel -> child exits 0.
    send(promptReq(1, "initial"));
    send(promptReq(2, "deferred steer", { meta: { "ais/steer_correlation_id": "corr-restart-p2" } }));
    await waitFor(() => received.some((m) => m.id === 2));
    send(promptReq(3, "cancelled steer", { meta: { "ais/steer_correlation_id": "corr-restart-p3" } }));
    send(line({ method: "session/cancel", params: { sessionId: SESSION } }));

    // Wait for both cancelled prompt responses (1 and 3) to arrive after in-place restart handling.
    await waitFor(() => received.some((m) => m.id === 1) && received.some((m) => m.id === 3));

    const idxP2Receipt = received.findIndex(
      (m) => m.method === STEER_RECEIPT_METHOD && (m.params as SteerReceiptParams)?.correlationId === "corr-restart-p2",
    );
    const idxP3Receipt = received.findIndex(
      (m) => m.method === STEER_RECEIPT_METHOD && (m.params as SteerReceiptParams)?.correlationId === "corr-restart-p3",
    );
    const idxResp1 = received.findIndex((m) => m.id === 1);
    const idxResp3 = received.findIndex((m) => m.id === 3);

    expect(idxP2Receipt).toBeGreaterThan(-1);
    expect(idxP3Receipt).toBeGreaterThan(-1);
    expect(idxResp1).toBeGreaterThan(-1);
    expect(idxResp3).toBeGreaterThan(-1);
    // BOTH receipts (deferred p2 and cancelled p3) MUST strictly precede BOTH cancelled responses (1 and 3).
    const firstCancelledRespIdx = Math.min(idxResp1, idxResp3);
    expect(idxP2Receipt).toBeLessThan(firstCancelledRespIdx);
    expect(idxP3Receipt).toBeLessThan(firstCancelledRespIdx);
    expect((received[idxP2Receipt]!.params as SteerReceiptParams).state).toBe("unconsumed_on_turn_end");
    expect((received[idxP3Receipt]!.params as SteerReceiptParams).state).toBe("rejected");
    expect((received[idxP3Receipt]!.params as SteerReceiptParams).reason).toBe("cancelled");

    stdin.end();
    expect(await done).toBe(0);
    g.close();
  }, 15_000);

  test("agy: long steers (>4096 chars: 4,097 and 6,000 chars) match full SHA-256 digest when present and fail when absent", async () => {
    for (const targetLen of [4097, 6000]) {
      const longTailPresent = `LONG-TAIL-PRESENT-${targetLen}`;
      const longTailAbsent = `LONG-TAIL-ABSENT-${targetLen}`;
      const longPresent = `${"a".repeat(targetLen - longTailPresent.length)}${longTailPresent}`;
      const longAbsent = `${"a".repeat(targetLen - longTailAbsent.length)}${longTailAbsent}`;
      expect(longPresent.length).toBe(targetLen);
      expect(longAbsent.length).toBe(targetLen);

      const g = createAgySessionDb();
      g.addStep(0, 14, 3, "initial");
      const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
      const relay = new AcpRelay({ adapter, now: () => T0 });

      relay.fromClient(promptReq(1, "initial"));
      relay.fromClient(
        promptReq(2, longPresent, { meta: { "ais/steer_correlation_id": `corr-long-present-${targetLen}` } }),
      );
      relay.fromClient(
        promptReq(3, longAbsent, { meta: { "ais/steer_correlation_id": `corr-long-absent-${targetLen}` } }),
      );

      // Only `longPresent` (differing from `longAbsent` ONLY past char 4096) is persisted in SQLite.
      g.addStep(1, 15, 3, "initial done");
      g.addStep(2, 14, 3, longPresent);
      g.addStep(3, 15, 3, "answered long steer");

      const all = [
        ...(await relay.fromAgent(endTurn(1))),
        ...(await relay.fromAgent(endTurn(2))),
        ...(await relay.fromAgent(endTurn(3))),
      ];
      const receipts = parseReceipts(all);
      expect(receipts).toHaveLength(2);
      expect(receipts[0]!.params).toMatchObject({
        correlationId: `corr-long-present-${targetLen}`,
        promptRequestId: 2,
        state: "consumed",
        evidenceSource: "session_log",
        reason: "session_log_verified",
        userStepIdx: 2,
        plannerStepIdx: 3,
        dbAvailable: true,
      });
      expect(receipts[1]!.params).toMatchObject({
        correlationId: `corr-long-absent-${targetLen}`,
        promptRequestId: 3,
        state: "unconsumed_on_turn_end",
        evidenceSource: "session_log",
        reason: "session_log_unmatched",
        dbAvailable: true,
        userStepFound: false,
      });
      g.close();
    }
  });

  test("agy: multi-block steer with 9 text blocks (>8) matches full digest when present and fails when absent", async () => {
    const blocksPresent = Array.from({ length: 9 }, (_, i) => `block-${i + 1}-content`);
    const blocksAbsent = [...blocksPresent.slice(0, 8), "block-9-different-tail"];

    // Encode a protobuf step_type=14 with 9 repeated field-3 text items (matching agy multi-block persistence).
    const encodeMultiBlockUserStep = (blocks: readonly string[]): Uint8Array => {
      const items = blocks.map((b) => encodePbBytes(3, encodePbBytes(1, enc.encode(b))));
      const userInput = concatBytes([encodePbBytes(2, enc.encode(blocks.join("\n"))), ...items]);
      return concatBytes([encodePbVarint(1, 14), encodePbVarint(4, 3), encodePbBytes(19, userInput)]);
    };

    const g = createAgySessionDb();
    g.addStep(0, 14, 3, "initial");
    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const relay = new AcpRelay({ adapter, now: () => T0 });

    relay.fromClient(promptReq(1, "initial"));
    relay.fromClient(
      line({
        id: 2,
        method: "session/prompt",
        params: {
          sessionId: SESSION,
          prompt: blocksPresent.map((text) => ({ type: "text", text })),
          _meta: { "ais/steer_correlation_id": "corr-9blocks-present" },
        },
      }),
    );
    relay.fromClient(
      line({
        id: 3,
        method: "session/prompt",
        params: {
          sessionId: SESSION,
          prompt: blocksAbsent.map((text) => ({ type: "text", text })),
          _meta: { "ais/steer_correlation_id": "corr-9blocks-absent" },
        },
      }),
    );

    g.addStep(1, 15, 3, "initial done");
    g.addStep(2, 14, 3, "", { rawPayload: encodeMultiBlockUserStep(blocksPresent) });
    g.addStep(3, 15, 3, "answered 9-block steer");

    const all = [
      ...(await relay.fromAgent(endTurn(1))),
      ...(await relay.fromAgent(endTurn(2))),
      ...(await relay.fromAgent(endTurn(3))),
    ];
    const receipts = parseReceipts(all);
    expect(receipts).toHaveLength(2);
    expect(receipts[0]!.params).toMatchObject({
      correlationId: "corr-9blocks-present",
      promptRequestId: 2,
      state: "consumed",
      evidenceSource: "session_log",
      reason: "session_log_verified",
      userStepIdx: 2,
      plannerStepIdx: 3,
      dbAvailable: true,
    });
    expect(receipts[1]!.params).toMatchObject({
      correlationId: "corr-9blocks-absent",
      promptRequestId: 3,
      state: "unconsumed_on_turn_end",
      evidenceSource: "session_log",
      reason: "session_log_unmatched",
      dbAvailable: true,
      userStepFound: false,
    });
    g.close();
  });

  test("generic ACP agent: late tool_call_update for already-finished toolCallId does not mark empty steer consumed", async () => {
    const relay = new AcpRelay({ now: () => T0 });

    // Turn 1 starts a tool call (tc-1) and marks it completed (or leaves it active when steered so it retires to finishedTools).
    relay.fromClient(promptReq(1, "initial task"));
    const tcStart = line({
      method: "session/update",
      params: {
        sessionId: SESSION,
        update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Run build", status: "in_progress" },
      },
    });
    expect(await relay.fromAgent(tcStart)).toEqual([tcStart]);

    // Steer arrives -> retires tc-1 into `finishedTools`.
    relay.fromClient(promptReq(2, "late steer", { meta: { "ais/steer_correlation_id": "corr-late-tool-update" } }));
    expect(await relay.fromAgent(endTurn(1))).toEqual([endTurn(1)]);

    // Now only steer prompt 2 is open, and a late `tool_call_update` for retired `tc-1` arrives from turn 1.
    const lateUpdate = line({
      method: "session/update",
      params: {
        sessionId: SESSION,
        update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" },
      },
    });
    expect(await relay.fromAgent(lateUpdate)).toEqual([lateUpdate]);

    // Prompt 2 ends without any new output of its own -> MUST NOT be marked consumed from the stale tool_call_update.
    const out2 = await relay.fromAgent(endTurn(2));
    const receipts = parseReceipts(out2);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.params).toMatchObject({
      correlationId: "corr-late-tool-update",
      promptRequestId: 2,
      state: "unconsumed_on_turn_end",
      evidenceSource: "acp_stream",
      reason: "no_output_on_turn_end",
      stopReason: "end_turn",
    });
  });
});
