import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { gzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { kimiSteps, matchKimiStep } from "../../src/gateway/transcripts/kimi-usage.ts";
import { KimiUsageArchive } from "../../src/gateway/transcripts/kimi-usage-pg.ts";
import { sha256Hex } from "../../src/gateway/transcripts/seal.ts";
import { runUsageRestoreTick, UsageRestore, usageRestoreMode } from "../../src/gateway/usage-restore-pg.ts";
import { ObjectStoreError } from "../../src/gateway/transcripts/object-store.ts";
import init from "../../src/gateway/migrations/0001_init.sql" with { type: "text" };
import usageSession from "../../src/gateway/migrations/0011_usage_session.sql" with { type: "text" };
import transcripts from "../../src/gateway/migrations/0025_transcripts.sql" with { type: "text" };
import encryption from "../../src/gateway/migrations/0026_transcript_encryption.sql" with { type: "text" };
import usageRoute from "../../src/gateway/migrations/0038_usage_route_kind.sql" with { type: "text" };
import usageReasoning from "../../src/gateway/migrations/0044_usage_reasoning_tokens.sql" with { type: "text" };
import restoreSchema from "../../src/gateway/migrations/0045_usage_restore_20261206.sql" with { type: "text" };

const START = Date.parse("2026-12-02T00:00:00+07:00");
const SLICE = 15 * 60_000;
const session = "SYNTHETIC_FIXTURE_session_a";
const anotherSession = "SYNTHETIC_FIXTURE_session_b";
const request = { end: START + 10_000, latency: 2_000 };
const oldCounts = { inputOther: 40, output: 6, inputCacheRead: 15, inputCacheCreation: 4 };
const recovered = { inputTokens: 40, outputTokens: 6, cacheReadTokens: 15, cacheWriteTokens: 4 };

function lines(usage: unknown = oldCounts): string[] {
  const uuid = "SYNTHETIC_FIXTURE_step";
  return [
    { time: request.end - request.latency - 100, event: { type: "step.begin", uuid } },
    { time: request.end + 50, event: { type: "step.end", uuid, finishReason: "end_turn", usage } },
  ].map((record) => JSON.stringify({ type: "context.append_loop_event", ...record }));
}

describe("Kimi usage restore matching", () => {
  test("starts only for an explicit mode", () => {
    expect(usageRestoreMode("apply")).toBe("apply");
    expect(usageRestoreMode("dry-run")).toBe("dry-run");
    for (const value of [undefined, "", "0", "1", "APPLY"]) expect(usageRestoreMode(value)).toBeUndefined();
  });

  test("an unexpected tick error logs a safe class and keeps the scheduler running", async () => {
    let runs = 0;
    const log: string[] = [];
    async function tick(): Promise<boolean> {
      if (++runs === 1) throw new TypeError("SYNTHETIC_FIXTURE_private_error");
      return false;
    }
    const report = (line: string): void => { log.push(line); };
    expect(await runUsageRestoreTick(tick, report)).toBe(true);
    expect(await runUsageRestoreTick(tick, report)).toBe(false);
    expect(log.map((line) => JSON.parse(line))).toEqual([{
      event: "usage_restore_20261206_failed", errorClass: "TypeError", message: "The restore tick failed.",
    }]);
  });

  test("reads the archive's per-step counters, with uncached input kept separate", () => {
    const steps = kimiSteps(lines())!;
    expect(matchKimiStep(request, steps, [request])).toEqual(recovered);
  });

  test("rejects incomplete steps, duplicate attempts, and another request in the same window", () => {
    const wire = lines();
    const steps = kimiSteps(wire)!;
    expect(matchKimiStep(request, kimiSteps(wire.slice(0, 1))!, [request])).toBeUndefined();
    expect(matchKimiStep(request, [...steps, ...steps], [request])).toBeUndefined();
    expect(matchKimiStep(request, steps, [request, { ...request, end: request.end + 10 }])).toBeUndefined();
    expect(matchKimiStep(request, steps, [request, { ...request, end: request.end + 10_000 }])).toEqual(recovered);
  });

  test("does not treat a raw SubQ response as a Kimi archive step", () => {
    const subq = { input_tokens: 40, output_tokens: 0 };
    expect(matchKimiStep(request, kimiSteps(lines(subq))!, [request])).toBeUndefined();
  });
});

const database = process.env.AIS_GATEWAY_TEST_DATABASE_URL;
const now = new Date(START + 46 * 60_000);
const timestamp = (ms: number): string => new Date(ms).toISOString();

async function withDatabase(name: string, run: (sql: SQL) => Promise<void>): Promise<void> {
  if (!new URL(database!).pathname.includes("test")) throw new Error("the database name must contain test");
  const schema = `usage_restore_synthetic_fixture_${name}`;
  const sql = new SQL(database!, { max: 1, connection: { search_path: schema } });
  try {
    await sql`CREATE SCHEMA ${sql(schema)}`;
    try {
      for (const migration of [init, usageSession, transcripts, encryption, usageRoute, usageReasoning, restoreSchema]) {
        await sql.unsafe(migration).simple();
      }
      await sql`CREATE TABLE gateway_usage_projects_state (zone text, rolled_through date, complete boolean)`;
      await sql`CREATE TABLE gateway_usage_tools_state (zone text, rolled_through date, complete boolean)`;
      await sql`INSERT INTO gateway_usage_projects_state VALUES ('Asia/Bangkok', '2026-12-07', true)`;
      await sql`INSERT INTO gateway_usage_tools_state VALUES ('Asia/Bangkok', '2026-12-07', true)`;
      await run(sql);
    } finally {
      await sql`DROP SCHEMA ${sql(schema)} CASCADE`;
    }
  } finally {
    await sql.close();
  }
}

async function insertUsage(
  sql: SQL,
  { app, key = session, provider = "kimi", input = 0, route = "model", end = request.end }: {
    app: string; key?: string; provider?: string; input?: number; route?: string; end?: number;
  },
): Promise<void> {
  await sql`INSERT INTO gateway_usage (ts, app, provider, identity, model, input_tokens, output_tokens, cache_read_tokens,
    cache_write_tokens, est_cost_usd, status, http_status, latency_ms, streamed, session_key, client, route_kind)
    VALUES (${timestamp(end)}::timestamptz, ${app}, ${provider}, 'SYNTHETIC_FIXTURE_identity',
    'SYNTHETIC_FIXTURE_unpriced', ${input}, 0, 0, 0, 0, 'ok', 200, ${request.latency}, true, ${key}, 'openai', ${route})`;
}

interface LedgerRow {
  app: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number | null;
  est_cost_usd: number | null;
}

const readLedger = (sql: SQL) => sql<LedgerRow[]>`SELECT app, input_tokens::int, output_tokens::int, cache_read_tokens::int, cache_write_tokens::int,
  reasoning_tokens::int, est_cost_usd FROM gateway_usage ORDER BY app`;
const fixtureArchive = { steps: async () => kimiSteps(lines()) };

async function runDocumentedSql(sql: SQL, anchor: string, from: number, until: number): Promise<void> {
  const docs = readFileSync(new URL("../../docs/agents/gateway.md", import.meta.url), "utf8");
  const statement = docs.split(anchor)[1]?.match(/```sql\n([\s\S]*?)\n```/)?.[1];
  expect(statement).toBeDefined();
  await sql.unsafe(statement!.replaceAll(":'from'", `'${timestamp(from)}'`).replaceAll(":'until'", `'${timestamp(until)}'`)).simple();
}

test.skipIf(!database)("dry run reports without writes, resume does not double-apply, and the documented revert restores the ledger", () => withDatabase("revert", async (sql) => {
  const log: string[] = [];
  const objectKey = "SYNTHETIC_FIXTURE_object";
  const plain = Buffer.from(`${lines().join("\n")}\n`);
  const stored = gzipSync(plain);
  const archive = new KimiUsageArchive(sql, { get: async (key) => key === objectKey ? stored : undefined }, "");
  const [file] = await sql`INSERT INTO ais_transcript_file (node, tool, identity, project_key, session_id, rel_path, shipped_bytes)
    VALUES ('SYNTHETIC_FIXTURE_node', 'kimi', 'SYNTHETIC_FIXTURE_identity', '_', ${`SYNTHETIC_FIXTURE_work~${session}`}, 'SYNTHETIC_FIXTURE_wire', ${plain.length})
    RETURNING id`;
  await sql`INSERT INTO ais_transcript_part
    (file_id, start_offset, end_offset, plain_bytes, object_bytes, lines, sha256, tail_sha256, tail_len, object_key, encrypted)
    VALUES (${file!.id}::bigint, 0, ${plain.length}, ${plain.length}, ${stored.length}, 2, ${sha256Hex(plain)}, ${sha256Hex(plain)}, ${plain.length}, ${objectKey}, false)`;
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_kimi_match" });
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_other_session", key: anotherSession });
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_kimi_metadata", route: "side" });
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_kimi_nonzero", input: 55, end: request.end + 10_000 });
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_subq_missing_input", provider: "subq" });
  const original = await readLedger(sql);
  const report = (line: string): void => { log.push(line); };
  const dry = new UsageRestore(sql, archive, true, report);
  await dry.tick(now);
  await dry.tick(now);
  await dry.tick(now);
  expect(await sql`SELECT * FROM gateway_usage_restore_state_20261206`).toHaveLength(0);
  expect(await sql`SELECT * FROM gateway_usage_restore_backup_20261206`).toHaveLength(0);
  expect([...await readLedger(sql)]).toEqual([...original]);
  expect(log.map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({ provider: "kimi", matched: 1, unmatched: 1,
      before: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      after: { ...recovered, reasoningTokens: 0 } }),
  ]);
  const restore = new UsageRestore(sql, archive, false, report);
  await restore.tick(now);
  const [state] = await sql`SELECT totals FROM gateway_usage_restore_state_20261206`;
  expect(state?.totals.kimi).toMatchObject({ matched: 1, unmatched: 1 });
  await new UsageRestore(sql, archive, false, report).tick(now);
  const backup = await sql`SELECT app, output_tokens::int, est_cost_usd FROM gateway_usage_restore_backup_20261206`;
  expect([...backup]).toEqual([{ app: "SYNTHETIC_FIXTURE_kimi_match", output_tokens: 0, est_cost_usd: 0 }]);
  const after = await readLedger(sql);
  expect([...after]).toEqual(original.map((row) => row.app === "SYNTHETIC_FIXTURE_kimi_match"
    ? { ...row, input_tokens: 40, output_tokens: 6, cache_read_tokens: 15, cache_write_tokens: 4, est_cost_usd: null }
    : row));
  expect((await sql`SELECT complete, rolled_through::text FROM gateway_usage_projects_state`)[0]).toEqual({ complete: false, rolled_through: "2026-12-01" });
  expect((await sql`SELECT complete, rolled_through::text FROM gateway_usage_tools_state`)[0]).toEqual({ complete: false, rolled_through: "2026-12-01" });
  await runDocumentedSql(sql, "For a revert, disable the job", START, START + SLICE);
  expect([...await readLedger(sql)]).toEqual([...original]);
  expect(await sql`SELECT * FROM gateway_usage_restore_backup_20261206`).toHaveLength(1);
}));

test.skipIf(!database)("a populated peer in the same step window blocks an ambiguous restore", () => withDatabase("tie", async (sql) => {
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_candidate" });
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_peer", input: 55, end: request.end + 10 });
  const original = await readLedger(sql);
  await new UsageRestore(sql, fixtureArchive, false, () => {}).tick(now);
  const [state] = await sql`SELECT totals FROM gateway_usage_restore_state_20261206`;
  expect(state?.totals.kimi).toMatchObject({ matched: 0, unmatched: 1 });
  expect([...await readLedger(sql)]).toEqual([...original]);
  expect(await sql`SELECT * FROM gateway_usage_restore_backup_20261206`).toHaveLength(0);
}));

test.skipIf(!database)("five duplicate-key failures quarantine the window and allow the next window to restore", () => withDatabase("duplicate", async (sql) => {
  const duplicate = { app: "SYNTHETIC_FIXTURE_duplicate" };
  await insertUsage(sql, duplicate);
  await insertUsage(sql, duplicate);
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_next", end: request.end + SLICE });
  const archive = { steps: async () => kimiSteps(lines())!.map((step) => ({
    ...step, start: step.start + SLICE, end: step.end + SLICE,
  })) };
  let clock = 0;
  const logs: Array<Record<string, unknown>> = [];
  const restore = new UsageRestore(sql, archive, false, (line) => logs.push(JSON.parse(line)), () => clock);
  for (const [i, delay] of [2_000, 4_000, 8_000, 16_000].entries()) {
    await restore.tick(now);
    expect(logs).toHaveLength(i + 1);
    expect(logs[i]).toMatchObject({
      event: "usage_restore_20261206_retry", from: timestamp(START), until: timestamp(START + SLICE),
      failures: i + 1, retryInMs: delay, errorClass: "DuplicateLedgerKey", message: expect.any(String),
    });
    expect(JSON.stringify(logs[i])).not.toContain(duplicate.app);
    clock += delay - 1;
    await restore.tick(now);
    expect(logs).toHaveLength(i + 1);
    clock += 1;
  }
  expect(await sql`SELECT * FROM gateway_usage_restore_quarantine_20261206`).toHaveLength(0);
  await restore.tick(now);
  expect(logs[5]).toMatchObject({ event: "usage_restore_20261206_quarantined", errorClass: "DuplicateLedgerKey" });
  const saved = await sql`SELECT from_at, until_at, error_class FROM gateway_usage_restore_quarantine_20261206`;
  expect([...saved]).toEqual([{ from_at: new Date(START), until_at: new Date(START + SLICE), error_class: "DuplicateLedgerKey" }]);
  await new UsageRestore(sql, archive, false, () => {}).tick(now);
  const [checkpoint] = await sql`SELECT cursor_at FROM gateway_usage_restore_state_20261206`;
  expect(checkpoint?.cursor_at).toEqual(new Date(START + 2 * SLICE));
  const backup = await sql`SELECT app FROM gateway_usage_restore_backup_20261206`;
  expect([...backup]).toEqual([{ app: "SYNTHETIC_FIXTURE_next" }]);

  await sql`DELETE FROM gateway_usage WHERE ctid = (SELECT ctid FROM gateway_usage WHERE app = ${duplicate.app} LIMIT 1)`;
  await runDocumentedSql(sql, "To rerun a quarantined window", START, START + SLICE);
  expect(await sql`SELECT * FROM gateway_usage_restore_quarantine_20261206`).toHaveLength(0);
  const [rewound] = await sql`SELECT cursor_at, totals FROM gateway_usage_restore_state_20261206`;
  expect(rewound?.cursor_at).toEqual(new Date(START));
  expect(rewound?.totals.kimi).toMatchObject({ matched: 0, unmatched: 0 });
  const replay = new UsageRestore(sql, fixtureArchive, false, () => {});
  await replay.tick(now);
  await replay.tick(now);
  expect([...await sql`SELECT app FROM gateway_usage_restore_backup_20261206 ORDER BY app`]).toEqual([
    { app: duplicate.app }, { app: "SYNTHETIC_FIXTURE_next" },
  ]);
}));

test.skipIf(!database)("transient archive errors reach the cap without quarantine and resume after recovery", () => withDatabase("transient", async (sql) => {
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_transient" });
  let clock = 0;
  let available = false;
  const log: Array<Record<string, unknown>> = [];
  const archive = {
    async steps() {
      if (!available) throw new ObjectStoreError("get", "SYNTHETIC_FIXTURE_unavailable");
      return fixtureArchive.steps();
    },
  };
  const restore = new UsageRestore(sql, archive, false, (line) => log.push(JSON.parse(line)), () => clock);
  const delays = [2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000];
  for (const [index, delay] of delays.entries()) {
    await restore.tick(now);
    expect(log[index]).toMatchObject({ event: "usage_restore_20261206_retry", errorClass: "ObjectStoreError", retryInMs: delay });
    clock += delay - 1;
    await restore.tick(now);
    expect(log).toHaveLength(index + 1);
    clock += 1;
    if (index === 4) expect(await sql`SELECT * FROM gateway_usage_restore_quarantine_20261206`).toHaveLength(0);
  }
  expect(await sql`SELECT * FROM gateway_usage_restore_quarantine_20261206`).toHaveLength(0);
  expect(await sql`SELECT * FROM gateway_usage_restore_state_20261206`).toHaveLength(0);
  available = true;
  await restore.tick(now);
  expect((await readLedger(sql))[0]?.output_tokens).toBe(6);
}));

test.skipIf(!database)("unknown errors require both five failures and ten elapsed minutes", () => withDatabase("unknown", async (sql) => {
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_unknown" });
  let clock = 0;
  const log: Array<Record<string, unknown>> = [];
  const archive = { steps: async () => { throw new Error("SYNTHETIC_FIXTURE_unknown_error"); } };
  const restore = new UsageRestore(sql, archive, false, (line) => log.push(JSON.parse(line)), () => clock);
  for (const time of [0, 100_000, 200_000, 300_000, 599_999]) {
    clock = time;
    await restore.tick(now);
  }
  expect(log).toHaveLength(5);
  expect(await sql`SELECT * FROM gateway_usage_restore_quarantine_20261206`).toHaveLength(0);
  clock += 32_000;
  await restore.tick(now);
  expect(log.at(-1)).toMatchObject({ event: "usage_restore_20261206_quarantined", errorClass: "RestoreError" });
  expect(await sql`SELECT * FROM gateway_usage_restore_quarantine_20261206`).toHaveLength(1);
}));

test.skipIf(!database)("dry-run quarantine only advances the in-memory cursor from the start date", () => withDatabase("dry_quarantine", async (sql) => {
  const duplicate = { app: "SYNTHETIC_FIXTURE_duplicate" };
  await insertUsage(sql, duplicate);
  await insertUsage(sql, duplicate);
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_later", end: request.end + SLICE });
  await sql`INSERT INTO gateway_usage_restore_state_20261206 (cursor_at, totals)
    VALUES (${timestamp(START + 3 * SLICE)}::timestamptz, '{}'::jsonb)`;
  const original = await readLedger(sql);
  const originalState = await sql`SELECT * FROM gateway_usage_restore_state_20261206`;
  let clock = 0;
  const log: Array<Record<string, unknown>> = [];
  const dry = new UsageRestore(sql, fixtureArchive, true, (line) => log.push(JSON.parse(line)), () => clock);
  for (const time of [0, 2_000, 6_000, 14_000, 30_000]) {
    clock = time;
    await dry.tick(now);
  }
  expect(log.at(-1)).toMatchObject({ event: "usage_restore_20261206_quarantined", from: timestamp(START), dryRun: true });
  await dry.tick(now);
  await dry.tick(now);
  expect(log.at(-1)).toMatchObject({ event: "usage_restore_20261206", dryRun: true, unmatched: 1 });
  expect(await sql`SELECT * FROM gateway_usage_restore_quarantine_20261206`).toHaveLength(0);
  expect(await sql`SELECT * FROM gateway_usage_restore_backup_20261206`).toHaveLength(0);
  expect([...await sql`SELECT * FROM gateway_usage_restore_state_20261206`]).toEqual([...originalState]);
  expect([...await readLedger(sql)]).toEqual([...original]);
}));

test.skipIf(!database)("loss of write permission before commit leaves the ledger and checkpoint untouched", () => withDatabase("leadership", async (sql) => {
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_candidate" });
  const original = await readLedger(sql);
  let canWrite = false;
  let attempted = false;
  const archive = {
    async steps() {
      attempted = true;
      canWrite = false;
      return fixtureArchive.steps();
    },
  };
  const restore = new UsageRestore(sql, archive, false, () => {});
  await restore.tick(now, () => canWrite);
  expect(attempted).toBe(false);
  canWrite = true;
  await restore.tick(now, () => canWrite);
  expect(attempted).toBe(true);
  expect([...await readLedger(sql)]).toEqual([...original]);
  expect(await sql`SELECT * FROM gateway_usage_restore_backup_20261206`).toHaveLength(0);
  expect(await sql`SELECT * FROM gateway_usage_restore_state_20261206`).toHaveLength(0);
  expect(await sql`SELECT * FROM gateway_usage_restore_quarantine_20261206`).toHaveLength(0);
}));

test.skipIf(!database)("a later bisect preserves the failure count and quarantines only the narrowed window", () => withDatabase("bisect_retry", async (sql) => {
  const duplicate = { app: "SYNTHETIC_FIXTURE_duplicate" };
  await insertUsage(sql, duplicate);
  await insertUsage(sql, duplicate);
  let clock = 0;
  const log: Array<Record<string, unknown>> = [];
  const restore = new UsageRestore(sql, fixtureArchive, false, (line) => log.push(JSON.parse(line)), () => clock);
  await restore.tick(now);
  await sql`INSERT INTO gateway_usage (ts, app, provider, identity, model, input_tokens, output_tokens, cache_read_tokens,
    cache_write_tokens, status, http_status, latency_ms, streamed, route_kind)
    SELECT ${timestamp(request.end + SLICE / 2)}::timestamptz, 'SYNTHETIC_FIXTURE_batch_' || n, 'kimi', 'SYNTHETIC_FIXTURE_identity',
      'SYNTHETIC_FIXTURE_model', 0, 0, 0, 0, 'ok', 200, 10, true, 'model'
    FROM generate_series(1, 4095) AS n`;
  for (const time of [2_000, 6_000, 14_000, 30_000]) {
    clock = time;
    await restore.tick(now);
  }
  expect(log[1]).toMatchObject({ failures: 2, until: timestamp(START + SLICE / 2) });
  expect(log.at(-1)).toMatchObject({ event: "usage_restore_20261206_quarantined", until: timestamp(START + SLICE / 2) });
  const [state] = await sql`SELECT cursor_at FROM gateway_usage_restore_state_20261206`;
  expect(state?.cursor_at).toEqual(new Date(START + SLICE / 2));
}));

test.skipIf(!database)("a database connection loss at the checkpoint rolls back the backup and update before resume", () => withDatabase("rollback", async (sql) => {
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_candidate" });
  const original = await readLedger(sql);
  await sql`CREATE FUNCTION reject_restore_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NOT EXISTS (SELECT FROM gateway_usage_restore_backup_20261206)
        OR NOT EXISTS (SELECT FROM gateway_usage WHERE output_tokens = 6) THEN
        RAISE EXCEPTION 'SYNTHETIC_FIXTURE_backup_or_update_missing';
      END IF;
      PERFORM pg_terminate_backend(pg_backend_pid());
      RETURN NEW;
    END; $$`;
  await sql`CREATE TRIGGER reject_restore_checkpoint BEFORE INSERT ON gateway_usage_restore_state_20261206
    FOR EACH ROW EXECUTE FUNCTION reject_restore_checkpoint()`;
  const log: string[] = [];
  await new UsageRestore(sql, fixtureArchive, false, (line) => log.push(line)).tick(now);
  expect(log.at(-1)).not.toContain("SYNTHETIC_FIXTURE");
  expect(JSON.parse(log.at(-1)!)).toMatchObject({ event: "usage_restore_20261206_retry", errorClass: "DatabaseConnectionClosed" });
  expect(await sql`SELECT * FROM gateway_usage_restore_state_20261206`).toHaveLength(0);
  expect(await sql`SELECT * FROM gateway_usage_restore_backup_20261206`).toHaveLength(0);
  expect([...await readLedger(sql)]).toEqual([...original]);
  await sql`DROP TRIGGER reject_restore_checkpoint ON gateway_usage_restore_state_20261206`;
  await new UsageRestore(sql, fixtureArchive, false, () => {}).tick(now);
  const restored = await readLedger(sql);
  expect(restored[0]).toMatchObject({ input_tokens: 40, output_tokens: 6 });
  await new UsageRestore(sql, fixtureArchive, false, () => {}).tick(now);
  expect([...await readLedger(sql)]).toEqual([...restored]);
  expect(await sql`SELECT * FROM gateway_usage_restore_backup_20261206`).toHaveLength(1);
}));

test.skipIf(!database)("4,097 rows trigger a bisect and a window with exactly 4,096 rows completes", () => withDatabase("bisect", async (sql) => {
  await sql`INSERT INTO gateway_usage (ts, app, provider, identity, model, input_tokens, output_tokens, cache_read_tokens,
    cache_write_tokens, status, http_status, latency_ms, streamed, route_kind)
    SELECT ${timestamp(request.end)}::timestamptz, 'SYNTHETIC_FIXTURE_batch_' || n, 'kimi', 'SYNTHETIC_FIXTURE_identity',
      'SYNTHETIC_FIXTURE_model', 0, 0, 0, 0, 'ok', 200, 10, true, 'model'
    FROM generate_series(1, 4096) AS n`;
  const last = request.end + SLICE / 2;
  await insertUsage(sql, { app: "SYNTHETIC_FIXTURE_overflow", end: last });
  const archive = { steps: async () => kimiSteps(lines())!.map((step) => ({
    ...step, start: step.start + SLICE / 2, end: step.end + SLICE / 2,
  })) };
  const restore = new UsageRestore(sql, archive, false, () => {});
  await restore.tick(now);
  const [first] = await sql`SELECT cursor_at, totals FROM gateway_usage_restore_state_20261206`;
  expect(first?.cursor_at).toEqual(new Date(START + SLICE / 2));
  expect(first?.totals.kimi).toMatchObject({ matched: 0, unmatched: 4096 });
  expect(await sql`SELECT * FROM gateway_usage_restore_backup_20261206`).toHaveLength(0);
  await restore.tick(now);
  const backup = await sql`SELECT app FROM gateway_usage_restore_backup_20261206`;
  expect([...backup]).toEqual([{ app: "SYNTHETIC_FIXTURE_overflow" }]);
}));
