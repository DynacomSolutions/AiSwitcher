import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { gzipSync } from "node:zlib";
import { kimiSteps, matchKimiStep } from "../../src/gateway/transcripts/kimi-usage.ts";
import { KimiUsageArchive } from "../../src/gateway/transcripts/kimi-usage-pg.ts";
import { sha256Hex } from "../../src/gateway/transcripts/seal.ts";
import { UsageRestore } from "../../src/gateway/usage-restore-pg.ts";
import init from "../../src/gateway/migrations/0001_init.sql" with { type: "text" };
import usageSession from "../../src/gateway/migrations/0011_usage_session.sql" with { type: "text" };
import transcripts from "../../src/gateway/migrations/0025_transcripts.sql" with { type: "text" };
import encryption from "../../src/gateway/migrations/0026_transcript_encryption.sql" with { type: "text" };
import usageRoute from "../../src/gateway/migrations/0038_usage_route_kind.sql" with { type: "text" };
import usageReasoning from "../../src/gateway/migrations/0044_usage_reasoning_tokens.sql" with { type: "text" };
import restoreSchema from "../../src/gateway/migrations/0045_usage_restore_20261206.sql" with { type: "text" };

const START = Date.parse("2026-12-02T00:00:00+07:00");
const DECEMBER_6 = Date.parse("2026-12-06T00:00:00+07:00");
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
test.skipIf(!database)("dry run never writes, restore backs up only the matched row, and resuming changes nothing", async () => {
  if (!new URL(database!).pathname.includes("test")) throw new Error("the database name must contain test");
  const schema = "usage_restore_synthetic_fixture";
  const sql = new SQL(database!, { connection: { search_path: schema } });
  const log: string[] = [];
  const objectKey = "SYNTHETIC_FIXTURE_object";
  const plain = Buffer.from(`${lines().join("\n")}\n`);
  const stored = gzipSync(plain);
  const archive = new KimiUsageArchive(sql, { get: async (key) => key === objectKey ? stored : undefined }, "");
  const now = new Date(START + 31 * 60_000);
  try {
    await sql`CREATE SCHEMA IF NOT EXISTS usage_restore_synthetic_fixture`;
    for (const migration of [init, usageSession, transcripts, encryption, usageRoute, usageReasoning, restoreSchema]) await sql.unsafe(migration).simple();
    const [file] = await sql`INSERT INTO ais_transcript_file (node, tool, identity, project_key, session_id, rel_path, shipped_bytes)
      VALUES ('SYNTHETIC_FIXTURE_node', 'kimi', 'SYNTHETIC_FIXTURE_identity', '_', ${`SYNTHETIC_FIXTURE_work~${session}`}, 'SYNTHETIC_FIXTURE_wire', ${plain.length})
      RETURNING id`;
    await sql`INSERT INTO ais_transcript_part
      (file_id, start_offset, end_offset, plain_bytes, object_bytes, lines, sha256, tail_sha256, tail_len, object_key, encrypted)
      VALUES (${file!.id}::bigint, 0, ${plain.length}, ${plain.length}, ${stored.length}, 2, ${sha256Hex(plain)}, ${sha256Hex(plain)}, ${plain.length}, ${objectKey}, false)`;
    await sql`CREATE TABLE gateway_usage_projects_state (zone text, rolled_through date, complete boolean)`;
    await sql`CREATE TABLE gateway_usage_tools_state (zone text, rolled_through date, complete boolean)`;
    await sql`INSERT INTO gateway_usage_projects_state VALUES ('Asia/Bangkok', '2026-12-07', true)`;
    await sql`INSERT INTO gateway_usage_tools_state VALUES ('Asia/Bangkok', '2026-12-07', true)`;
    for (const [app, key, provider, before, route, end] of [
      ["SYNTHETIC_FIXTURE_kimi_match", session, "kimi", 0, "model", request.end],
      ["SYNTHETIC_FIXTURE_other_session", anotherSession, "kimi", 0, "model", request.end],
      ["SYNTHETIC_FIXTURE_kimi_metadata", session, "kimi", 0, "side", request.end],
      ["SYNTHETIC_FIXTURE_subq_missing_input", session, "subq", 0, "model", request.end],
      ["SYNTHETIC_FIXTURE_subq_input_only", session, "subq", 55, "model", request.end],
      ["SYNTHETIC_FIXTURE_subq_metadata", session, "subq", 0, "side", request.end],
      ["SYNTHETIC_FIXTURE_subq_december_6", session, "subq", 0, "model", DECEMBER_6 + 10_000],
    ] as const) {
      await sql`INSERT INTO gateway_usage (ts, app, provider, identity, model, input_tokens, output_tokens, cache_read_tokens,
        cache_write_tokens, est_cost_usd, status, http_status, latency_ms, streamed, session_key, client, route_kind)
        VALUES (${new Date(end).toISOString()}::timestamptz, ${app}, ${provider}, 'SYNTHETIC_FIXTURE_identity',
        'SYNTHETIC_FIXTURE_unpriced', ${before}, 0, 0, 0, 0, 'ok', 200, ${request.latency}, true, ${key}, 'openai', ${route})`;
    }
    const report = (line: string): void => { log.push(line); };
    const dry = new UsageRestore(sql, archive, true, report);
    await dry.tick(now);
    await dry.tick(now);
    expect(await sql`SELECT * FROM gateway_usage_restore_state_20261206`).toHaveLength(0);
    expect(await sql`SELECT * FROM gateway_usage_restore_backup_20261206`).toHaveLength(0);
    expect(await sql`SELECT * FROM gateway_usage WHERE output_tokens <> 0`).toHaveLength(0);
    expect(log.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ provider: "kimi", matched: 1, unmatched: 1, after: { ...recovered, reasoningTokens: 0 } }),
      expect.objectContaining({ provider: "subq", matched: 0, unmatched: 1, after: expect.objectContaining({ inputTokens: 0 }) }),
    ]);
    const restore = new UsageRestore(sql, archive, false, report);
    await restore.tick(now);
    const [state] = await sql`SELECT totals FROM gateway_usage_restore_state_20261206`;
    expect(state?.totals.kimi).toMatchObject({ matched: 1, unmatched: 1 });
    await new UsageRestore(sql, archive, false, report).tick(now);
    const backup = await sql`SELECT app, output_tokens::int, est_cost_usd FROM gateway_usage_restore_backup_20261206`;
    expect([...backup]).toEqual([{ app: "SYNTHETIC_FIXTURE_kimi_match", output_tokens: 0, est_cost_usd: 0 }]);
    const after = await sql`SELECT app, input_tokens::int, output_tokens::int, est_cost_usd FROM gateway_usage WHERE output_tokens <> 0`;
    expect([...after]).toEqual([{ app: "SYNTHETIC_FIXTURE_kimi_match", input_tokens: 40, output_tokens: 6, est_cost_usd: null }]);
    expect((await sql`SELECT complete, rolled_through::text FROM gateway_usage_projects_state`)[0]).toEqual({ complete: false, rolled_through: "2026-12-01" });
    expect((await sql`SELECT complete, rolled_through::text FROM gateway_usage_tools_state`)[0]).toEqual({ complete: false, rolled_through: "2026-12-01" });
    await sql`UPDATE gateway_usage_restore_state_20261206 SET cursor_at = ${new Date(DECEMBER_6).toISOString()}::timestamptz`;
    await restore.tick(new Date(DECEMBER_6 + 31 * 60_000));
    const [december6] = await sql`SELECT totals FROM gateway_usage_restore_state_20261206`;
    expect(december6?.totals.subq).toEqual(state?.totals.subq);
  } finally {
    await sql`DROP SCHEMA IF EXISTS usage_restore_synthetic_fixture CASCADE`;
    await sql.close();
  }
});
