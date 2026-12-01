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

function limitStep(session: string, time: string | number): Uint8Array {
  const message = new TextEncoder().encode(`RESOURCE_EXHAUSTED (code 429): AIS Gemini ACP limit v1 ${session} quota ${time}. Gemini usage limit reached.`);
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

test("the Gemini relay binds the setup reply and ignores quota text in ACP messages", async () => {
  const session = crypto.randomUUID();
  const bound: string[] = [];
  const scheduled: string[] = [];
  class Probe extends LimitSnoozer {
    override setEndpoint(id: string): void { bound.push(id); }
    override async onConfirmedGeminiLimit(id: string, at: string): Promise<void> { scheduled.push(`${id}/${at}`); }
  }
  let failure = false;
  const relay = new AcpRelay({
    gemini: true,
    limit: new Probe(),
    adapter: { turnOutcome: async () => failure ? { message: "Gemini usage limit reached.", geminiLimit: { resetAt } } : "ok" },
  });
  const rpc = (data: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", ...data });
  relay.fromClient(rpc({ id: 1, method: "session/new", params: { mcpServers: [{ name: "t3-code", type: "http", url: "https://example.test/mcp", headers: [{ name: "Authorization", value: "Bearer SYNTHETIC_FIXTURE_TOKEN" }] }] } }));
  await relay.fromAgent(rpc({ id: 1, result: { sessionId: session } }));
  expect(bound).toEqual([session]);

  relay.fromClient(rpc({ id: 2, method: "session/prompt", params: { sessionId: session } }));
  await relay.fromAgent(rpc({ method: "session/update", params: { sessionId: session, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Usage limit reached. Resets at ${resetAt}.` } } } }));
  const end = rpc({ id: 2, result: { stopReason: "end_turn" } });
  expect(await relay.fromAgent(end)).toEqual([end]);
  expect(scheduled).toEqual([]);

  failure = true;
  relay.fromClient(rpc({ id: 3, method: "session/prompt", params: { sessionId: session } }));
  const [failed] = await relay.fromAgent(rpc({ id: 3, result: { stopReason: "end_turn" } }));
  expect(JSON.parse(failed!)).toMatchObject({ error: { code: -32603, data: { resetAt } } });
  expect(scheduled).toEqual([`${session}/${resetAt}`]);
});
