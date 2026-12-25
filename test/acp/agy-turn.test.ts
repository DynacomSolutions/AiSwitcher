import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_GENERIC_FAILURE, agyAdapter, agyFailureFromText, agyLogRoots, agyResetAt } from "../../src/acp/agy-turn.ts";
import { LimitSnoozer } from "../../src/acp/limit-snooze.ts";
import { AcpRelay } from "../../src/acp/relay.ts";
import { geminiReserveRefusal } from "../../src/gateway/gemini-reserve-limit.ts";

const T0 = Date.parse("2026-12-20T01:00:00.000Z");
const SESSION = "bb784f0a-a789-4912-9414-d651b92aedfb";
const iso = (ms: number) => new Date(ms).toISOString();
const line = (msg: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", ...msg });
const chunk = (text: string) => line({ method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
const QUOTA_CHUNK = "\n⚠ You have exhausted your quota on this model.\n";

/** An agy error step payload as agy 1.5.32 writes it (protobuf: ids, the chat text, then the provider error twice). */
function errorPayload(providerText: string): Uint8Array {
  const enc = new TextEncoder();
  const parts = [
    // Byte layout measured on agy 1.5.32 (20 Dec 2026): `fa 02 0a 2c` chat text, `2e 12 8f 01` and `1a 8f 01` provider text, `32 26` id.
    new Uint8Array([0x0a, 0x24]), enc.encode("6104a0fc-69c3-415b-88bd-a7cfe68ca9ed"),
    new Uint8Array([0xfa, 0x02, 0x0a, 0x2c]), enc.encode("You have exhausted your quota on this model."),
    new Uint8Array([0x12, 0x8f, 0x01]), enc.encode(providerText),
    new Uint8Array([0x1a, 0x8f, 0x01]), enc.encode(providerText),
    new Uint8Array([0x32, 0x26]), enc.encode("6104a0fc-69c3-415b-88bd-a7cfe68ca9ed-1"),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A gemini dir with agy's session log for SESSION, in agy's own schema. */
function geminiDir() {
  const dir = mkdtempSync(join(tmpdir(), "ais-agy-turn-"));
  dirs.push(dir);
  const conv = join(dir, "antigravity-cli", "conversations");
  mkdirSync(conv, { recursive: true });
  const db = new Database(join(conv, `${SESSION}.db`));
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER, metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER)");
  const add = (idx: number, type: number, payload: Uint8Array = new Uint8Array()) =>
    db.query("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, 3, ?)").run(idx, type, payload);
  return { dir, add, close: () => db.close() };
}

describe("agy session log reader (agy-turn.ts)", () => {
  test("the gateway's reserve refusal text, as agy logs it, gives the reason and the gateway's reset", async () => {
    const reset = T0 + 3 * 3600_000;
    const body = await geminiReserveRefusal("gemini-4-neon", reset, T0, true).json() as { error: { message: string } };
    const failure = agyFailureFromText(new TextDecoder().decode(errorPayload(`RESOURCE_EXHAUSTED (code 429): ${body.error.message}`)), T0);
    expect(failure).toMatchObject({ code: "RESOURCE_EXHAUSTED", status: 429, retryable: true });
    expect(failure.message).toBe(body.error.message);
    expect(failure.message).toContain(`Resets at ${iso(reset).replace(".000Z", "Z")}.`);
  });

  test("reset forms T3 Code reads, plus Google's own sentence", () => {
    expect(agyResetAt('"quotaResetTimeStamp": "2026-12-20T04:00:00Z"', T0)).toBe("2026-12-20T04:00:00.000Z");
    expect(agyResetAt("Your quota will reset after 2h30m.", T0)).toBe(iso(T0 + 2.5 * 3600_000));
    expect(agyResetAt("Resets in 90s", T0)).toBe(iso(T0 + 90_000));
    expect(agyResetAt("no reset here", T0)).toBeUndefined();
  });

  test("printable protobuf bytes after the gateway's reset sentence are not part of the message", () => {
    const text = 'RESOURCE_EXHAUSTED (code 429): You\'ve hit your rate limit (AIS gateway reserve). Resets at 2026-12-20T04:00:00Z.2&6104a0fc';
    expect(agyFailureFromText(text, T0).message).toBe("You've hit your rate limit (AIS gateway reserve). Resets at 2026-12-20T04:00:00Z.");
  });

  test("an error without a status form is a generic failure, never a limit", () => {
    expect(agyFailureFromText("something broke", T0)).toEqual({ message: AGY_GENERIC_FAILURE });
  });

  test("log roots follow --gemini-dir, else $HOME/.gemini", () => {
    expect(agyLogRoots(["acp", "--gemini-dir=/run/a"], {}, "/home/example")).toEqual(["/run/a/antigravity-cli", "/run/a/antigravity-acp"]);
    expect(agyLogRoots(["acp", "--gemini-dir", "/run/b"], {}, "/home/example")).toEqual(["/run/b/antigravity-cli", "/run/b/antigravity-acp"]);
    expect(agyLogRoots(["acp"], { HOME: "/h" }, "/home/example")).toEqual(["/h/.gemini/antigravity-cli", "/h/.gemini/antigravity-acp"]);
  });

  test("only an error step written after the prompt started, and last, counts", async () => {
    const g = geminiDir();
    g.add(0, 14);
    g.add(1, 17, errorPayload("RESOURCE_EXHAUSTED (code 429): an older turn. Resets at 2026-12-20T02:00:00Z."));
    const a = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const mark = a.promptStarting!(SESSION);
    expect(mark).toEqual({ index: 1 });
    expect(await a.turnOutcome!(SESSION, mark)).toBeUndefined();
    g.add(2, 14);
    g.add(3, 15);
    expect(await a.turnOutcome!(SESSION, mark)).toBeUndefined();
    g.add(4, 17, errorPayload("UNAVAILABLE (code 503): The model is overloaded."));
    expect(await a.turnOutcome!(SESSION, mark)).toEqual({ message: "The model is overloaded.", code: "UNAVAILABLE", status: 503, retryable: true });
    g.close();
  });

  test("a session id that is not a plain id is never turned into a path", () => {
    const a = agyAdapter(["/x"], { waitMs: 0 });
    expect(a.promptStarting!("../../etc/passwd")).toBeUndefined();
  });
});

describe("relay: agy quota turn takes the gateway's reset from agy's session log", () => {
  test("only a native refusal with the gateway reset reaches T3, without text or a second wake", async () => {
    const reset = T0 + 3 * 3600_000;
    const body = await geminiReserveRefusal("gemini-4-neon", reset, T0, true).json() as { error: { message: string } };
    const g = geminiDir();
    g.add(0, 14);
    const calls: Array<[string, Record<string, unknown>]> = [];
    const limit = new LimitSnoozer({
      now: () => T0,
      caller: { async call(_ep, tool, args) {
        calls.push([tool, args]);
        return tool === "schedule_task" ? { scheduledTaskId: "task-synthetic" } : {};
      } },
    });
    limit.setEndpoint(SESSION, { url: "http://mcp.test/", authorization: "SYNTHETIC_FIXTURE" });
    const relay = new AcpRelay({ limit, limitInMessage: true, adapter: agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 200, now: () => T0 }), now: () => T0 });
    relay.fromClient(line({ id: 2, method: "session/prompt", params: { sessionId: SESSION, prompt: [{ type: "text", text: "hi" }] } }));
    g.add(1, 14);
    g.add(2, 17, errorPayload(`RESOURCE_EXHAUSTED (code 429): ${body.error.message}`));
    expect(await relay.fromAgent(chunk(QUOTA_CHUNK))).toEqual([]);
    const out = await relay.fromAgent(line({ id: 2, result: { stopReason: "end_turn" } }));
    expect(out).toHaveLength(1);
    const answer = JSON.parse(out[0] as string);
    expect(answer).toEqual({ jsonrpc: "2.0", id: 2, result: {
      stopReason: "refusal", _meta: { "ais/usage_limit": { sessionId: SESSION, resetAt: iso(reset) } },
    } });
    expect(calls).toEqual([]);
    g.close();
  });

  test("a structured quota error is native, preserves only the reset and never affects a later prompt", async () => {
    const relay = new AcpRelay({ adapter: agyAdapter([], { waitMs: 0 }), now: () => T0 });
    const prompt = (id: number) => relay.fromClient(line({ id, method: "session/prompt", params: { sessionId: SESSION, prompt: [] } }));
    prompt(1);
    const resetAt = iso(T0 + 60000);
    const out = await relay.fromAgent(line({ id: 1, error: { code: -32603, message: "Quota", data: { code: "usage_limit", resetAt } } }));
    expect(out.map((v) => JSON.parse(v))).toEqual([{ jsonrpc: "2.0", id: 1, result: {
      stopReason: "refusal", _meta: { "ais/usage_limit": { sessionId: SESSION, resetAt } },
    } }]);
    prompt(2);
    expect(await relay.fromAgent(chunk("OK"))).toEqual([chunk("OK")]);
    const ok = line({ id: 2, result: { stopReason: "end_turn" } });
    expect(await relay.fromAgent(ok)).toEqual([ok]);
  });

  test("no error step still gives a refusal without inventing a reset", async () => {
    const g = geminiDir();
    const relay = new AcpRelay({ limitInMessage: true, adapter: agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 }), now: () => T0 });
    relay.fromClient(line({ id: 2, method: "session/prompt", params: { sessionId: SESSION, prompt: [{ type: "text", text: "hi" }] } }));
    expect(await relay.fromAgent(chunk(QUOTA_CHUNK))).toEqual([]);
    const answer = JSON.parse((await relay.fromAgent(line({ id: 2, result: { stopReason: "end_turn" } })))[0] as string);
    expect(answer.result).toEqual({ stopReason: "refusal", _meta: { "ais/usage_limit": { sessionId: SESSION } } });
    g.close();
  });
});

describe("agy live task log tailing (pollToolOutput, mo-6c8iie)", () => {
  test("streams only new task log bytes after promptStarting without duplicates and handles truncation", async () => {
    const g = geminiDir();
    const tasksDir = join(g.dir, "antigravity-cli", "brain", SESSION, ".system_generated", "tasks");
    mkdirSync(tasksDir, { recursive: true });
    const log1 = join(tasksDir, "task-1.log");
    writeFileSync(log1, "old output from previous turn\n", "utf8");

    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const mark = adapter.promptStarting!(SESSION);
    expect(await adapter.pollToolOutput!(SESSION, mark)).toBeUndefined();

    appendFileSync(log1, "new line 1\n", "utf8");
    expect(await adapter.pollToolOutput!(SESSION, mark)).toBe("new line 1\n");
    expect(await adapter.pollToolOutput!(SESSION, mark)).toBeUndefined();

    const log2 = join(tasksDir, "task-2.log");
    writeFileSync(log2, "second task output\n", "utf8");
    appendFileSync(log1, "new line 2\n", "utf8");
    const combined = await adapter.pollToolOutput!(SESSION, mark);
    expect(combined).toContain("[task-1.log]\nnew line 2\n");
    expect(combined).toContain("[task-2.log]\nsecond task output\n");

    // Truncated/replaced file resets offset to 0.
    writeFileSync(log1, "restarted\n", "utf8");
    expect(await adapter.pollToolOutput!(SESSION, mark)).toBe("restarted\n");
    expect(await adapter.pollToolOutput!(SESSION, mark)).toBeUndefined();
    g.close();
  });

  test("rejects unsafe session ids and returns undefined when no task log dir exists", async () => {
    const g = geminiDir();
    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const mark = adapter.promptStarting!(SESSION);
    expect(await adapter.pollToolOutput!("../escape", mark)).toBeUndefined();
    expect(await adapter.pollToolOutput!(SESSION, mark)).toBeUndefined();
    g.close();
  });

  test("waits for newline before emitting partial lines and drops oversized lines > 16 KiB without splitting secrets", async () => {
    const g = geminiDir();
    const tasksDir = join(g.dir, "antigravity-cli", "brain", SESSION, ".system_generated", "tasks");
    mkdirSync(tasksDir, { recursive: true });
    const log = join(tasksDir, "split.log");
    writeFileSync(log, "", "utf8");

    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const mark = adapter.promptStarting!(SESSION);

    // Partial line containing first half of a secret must NOT be emitted until newline arrives.
    appendFileSync(log, "Authorization: Bearer SYNTHETIC_FIXTURE_part1_", "utf8");
    expect(await adapter.pollToolOutput!(SESSION, mark)).toBeUndefined();

    // Completing the line emits the whole line intact so relay redaction sees the entire secret.
    appendFileSync(log, "part2_secret\n", "utf8");
    expect(await adapter.pollToolOutput!(SESSION, mark)).toBe("Authorization: Bearer SYNTHETIC_FIXTURE_part1_part2_secret\n");

    // A single line longer than 16 KiB without a newline is discarded until the next newline, then normal lines resume.
    appendFileSync(log, `${"x".repeat(16380)}SYNTHETIC_FIXTURE_overcap_secret_tail\nafter oversized\n`, "utf8");
    // First read hits 16 KiB with no newline and enters skip-until-newline mode.
    expect(await adapter.pollToolOutput!(SESSION, mark)).toBeUndefined();
    // Next read skips through the first newline and returns only the following normal line.
    expect(await adapter.pollToolOutput!(SESSION, mark)).toBe("after oversized\n");

    // Prompt starting while a pre-existing task log ends mid-line (no trailing newline) discards the remainder of that line
    // so the tail of a pre-existing secret cannot leak unredacted.
    const midLineLog = join(tasksDir, "task-midline.log");
    writeFileSync(midLineLog, "Authorization: Bearer SYNTHETIC_FIXTURE_first", "utf8");
    const mark2 = adapter.promptStarting!(SESSION);
    appendFileSync(midLineLog, "_tailhalf99\nnext safe line\n", "utf8");
    expect(await adapter.pollToolOutput!(SESSION, mark2)).toBe("next safe line\n");
    g.close();
  });

  test("unreadable session DB at promptStarting omits index so turnOutcome never blames an old error, while pollToolOutput still works", async () => {
    const g = geminiDir();
    const convDir = join(g.dir, "antigravity-cli", "conversations");
    mkdirSync(convDir, { recursive: true });
    // Corrupt/unreadable DB file so `withDb` throws inside `promptStarting`.
    const dbPath = join(convDir, `${SESSION}.db`);
    writeFileSync(dbPath, "not a sqlite database", "utf8");
    const tasksDir = join(g.dir, "antigravity-cli", "brain", SESSION, ".system_generated", "tasks");
    mkdirSync(tasksDir, { recursive: true });
    const log = join(tasksDir, "task-db-err.log");
    writeFileSync(log, "old\n", "utf8");

    const adapter = agyAdapter(agyLogRoots([`--gemini-dir=${g.dir}`]), { waitMs: 0, now: () => T0 });
    const mark = adapter.promptStarting!(SESSION) as { index?: number; taskLogOffsets?: Record<string, number> };
    expect(mark.index).toBeUndefined();
    expect(mark.taskLogOffsets?.[log]).toBe(4);

    // Replace the corrupt file with a real DB containing an old 429 error step: turnOutcome must still return undefined.
    rmSync(dbPath, { force: true });
    const db = new Database(dbPath, { create: true });
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)");
    db.query("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(
      1,
      17,
      new TextEncoder().encode("RESOURCE_EXHAUSTED (code 429): old turn failure"),
    );
    db.close();
    expect(await adapter.turnOutcome!(SESSION, mark)).toBeUndefined();

    // Task log tailing still works with the snapshotted offsets.
    appendFileSync(log, "fresh line\n", "utf8");
    expect(await adapter.pollToolOutput!(SESSION, mark)).toBe("fresh line\n");
    g.close();
  });
});
