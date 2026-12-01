import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyAdapter } from "../../src/acp/agy-turn.ts";
import { LimitSnoozer } from "../../src/acp/limit-snooze.ts";
import { AcpRelay } from "../../src/acp/relay.ts";

const now = Date.parse("2026-11-20T12:00:00Z");
const resetAt = new Date(now + 3600_000).toISOString();
const resetMs = now + 3600_000;

function varint(value: number): number[] {
  const out: number[] = [];
  while (value > 127) {
    out.push((value & 127) | 128);
    value >>>= 7;
  }
  return [...out, value];
}

function field(id: number, body: Uint8Array): Uint8Array {
  return Uint8Array.from([...varint(id * 8 + 2), ...varint(body.length), ...body]);
}

function limitStep(session: string, time: string | number, kind = "quota"): Uint8Array {
  const message = new TextEncoder().encode(`RESOURCE_EXHAUSTED (code 429): AIS Gemini ACP limit v1 ${session} ${kind} ${time}. Gemini usage limit reached.`);
  return field(24, field(3, field(2, message)));
}

test("agy accepts only the terminal typed error step added after the prompt in this session", async () => {
  const home = mkdtempSync(join(tmpdir(), "ais-agy-turn-"));
  const session = crypto.randomUUID();
  const dir = join(home, "antigravity-cli", "conversations");
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, `${session}.db`));
  try {
    db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)");
    db.run("INSERT INTO steps VALUES (0, 17, ?)", [limitStep(session, resetMs)]);
    const adapter = agyAdapter(home, () => now);
    const start = adapter.promptStarting!(session);
    expect(await adapter.turnOutcome!(session, start)).toBeUndefined();
    db.run("INSERT INTO steps VALUES (1, 17, ?)", [limitStep(crypto.randomUUID(), resetMs)]);
    expect(await adapter.turnOutcome!(session, start)).toBeUndefined();
    db.run("INSERT INTO steps VALUES (2, 17, ?)", [limitStep(session, "unknown")]);
    expect(await adapter.turnOutcome!(session, start)).toMatchObject({ status: 429, geminiLimit: {}, message: expect.stringContaining("time unknown") });
    db.run("INSERT INTO steps VALUES (3, 17, ?)", [limitStep(session, resetMs)]);
    expect(await adapter.turnOutcome!(session, start)).toMatchObject({ status: 429, geminiLimit: { resetAt } });
    db.run("INSERT INTO steps VALUES (4, 15, NULL)");
    expect(await adapter.turnOutcome!(session, start)).toBe("ok");
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("Gemini reports only the current terminal limit and never mutates T3 recovery state", async () => {
  const home = mkdtempSync(join(tmpdir(), "ais-agy-turn-"));
  const session = crypto.randomUUID();
  const dir = join(home, "antigravity-cli", "conversations");
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, `${session}.db`));
  const calls: string[] = [];
  function replacementRelay() {
    const limit = new LimitSnoozer({ now: () => now, caller: {
      async call(_endpoint, tool) {
        calls.push(tool);
        return {};
      },
    } });
    return new AcpRelay({ gemini: true, limit, adapter: agyAdapter(home, () => now), answerIdlePermissions: false });
  }
  const rpc = (data: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", ...data });
  const endpoint = { name: "t3-code", type: "http", url: "https://example.test/mcp", headers: [{ name: "Authorization", value: "Bearer SYNTHETIC_FIXTURE_TOKEN" }] };
  const prompt = (relay: AcpRelay, id: number) => relay.fromClient(rpc({ id, method: "session/prompt", params: { sessionId: session } }));
  const end = (id: number) => rpc({ id, result: { stopReason: "end_turn" } });
  const expectFailure = async (relay: AcpRelay, id: number, reason: string, reset?: string) => {
    const lines = await relay.fromAgent(end(id));
    expect(lines).toHaveLength(1);
    const { error } = JSON.parse(lines[0]!);
    expect(error.code).toBe(-32603);
    expect(error.message).toContain(reason);
    expect(error.data.status).toBe(429);
    expect(error.data.resetAt).toBe(reset);
    if (reset) expect(error.message).toContain(reset);
  };

  try {
    db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)");
    const first = replacementRelay();
    first.fromClient(rpc({ id: 1, method: "session/new", params: { mcpServers: [endpoint] } }));
    await first.fromAgent(rpc({ id: 1, result: { sessionId: session } }));
    prompt(first, 2);
    const question = rpc({ id: 10, method: "elicitation/create", params: { sessionId: session, message: "Continue?" } });
    expect(await first.fromAgent(question)).toEqual([question]);
    db.run("INSERT INTO steps VALUES (0, 17, ?)", [limitStep(session, resetMs)]);
    await expectFailure(first, 2, "Gemini usage limit reached.", resetAt);

    const replacement = replacementRelay();
    replacement.fromClient(rpc({ id: 3, method: "session/load", params: { sessionId: session, mcpServers: [endpoint] } }));
    await replacement.fromAgent(rpc({ id: 3, result: {} }));
    prompt(replacement, 4);
    const revisedResetMs = resetMs + 3600_000;
    db.run("INSERT INTO steps VALUES (1, 17, ?)", [limitStep(session, revisedResetMs)]);
    await expectFailure(replacement, 4, "Gemini usage limit reached.", new Date(revisedResetMs).toISOString());

    prompt(replacement, 5);
    const text = rpc({ method: "session/update", params: { sessionId: session, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Usage limit reached. Resets at ${resetAt}.` } } } });
    expect(await replacement.fromAgent(text)).toEqual([text]);
    db.run("INSERT INTO steps VALUES (2, 15, NULL)");
    expect(await replacement.fromAgent(end(5))).toEqual([end(5)]);

    prompt(replacement, 6);
    db.run("INSERT INTO steps VALUES (3, 17, ?)", [limitStep(session, revisedResetMs, "rate")]);
    await expectFailure(replacement, 6, "Gemini rate limit reached.");
    expect(calls).toEqual([]);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
