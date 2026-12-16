import { describe, expect, test } from "bun:test";
import { generateIdentity, identityToRecipient } from "age-encryption";
import type { SQL } from "bun";
import {
  extractHistoricalTranscriptEvents,
  HISTORICAL_INGEST_APP,
  isSharedTranscriptIdentity,
  type HistoricalUsageEvent,
} from "../../src/gateway/historical-ingest.ts";
import {
  dedupeTranscriptEventsInBatch,
  extractClaudeMsgReqSuffix,
  HISTORICAL_HISTORY_RECONCILE_VERSION,
  ingestHistoricalUsageBatch,
  insertEventsInTx,
} from "../../src/gateway/historical-ingest-pg.ts";
import { sealPart, sha256Hex } from "../../src/gateway/transcripts/seal.ts";

describe("historical ingest deduplication and pricing regressions", () => {
  test("extracts Claude ephemeral_1h_input_tokens and prices 1h cache writes at 2x input", () => {
    const lines = [
      // Streaming chunk 1 carries cache_creation with 1h tokens.
      JSON.stringify({
        timestamp: "2026-08-15T10:00:00.000Z",
        cwd: "/srv/repositories/acme/ergon",
        requestId: "req_1h_1",
        message: {
          id: "msg_1h_1",
          model: "claude-sonnet-4-5-20250929",
          usage: {
            input_tokens: 1_000_000,
            output_tokens: 20_000,
            cache_read_input_tokens: 500_000,
            cache_creation_input_tokens: 1_000_000,
            cache_creation: {
              ephemeral_5m_input_tokens: 600_000,
              ephemeral_1h_input_tokens: 400_000,
            },
          },
        },
      }),
      // Terminal streaming chunk raises output_tokens without repeating cache_creation.
      JSON.stringify({
        timestamp: "2026-08-15T10:00:02.000Z",
        cwd: "/srv/repositories/acme/ergon",
        requestId: "req_1h_1",
        message: {
          id: "msg_1h_1",
          model: "claude-sonnet-4-5-20250929",
          usage: {
            input_tokens: 1_000_000,
            output_tokens: 100_000,
            cache_read_input_tokens: 500_000,
            cache_creation_input_tokens: 1_000_000,
          },
        },
      }),
      // Clamps 1h tokens to cache_creation_input_tokens if malformed input exceeds total cache writes.
      JSON.stringify({
        timestamp: "2026-08-15T10:05:00.000Z",
        cwd: "/srv/repositories/acme/ergon",
        requestId: "req_1h_2",
        message: {
          id: "msg_1h_2",
          model: "claude-opus-4-6",
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 100_000,
            cache_creation: {
              ephemeral_1h_input_tokens: 250_000,
            },
          },
        },
      }),
    ].join("\n") + "\n";

    const events = extractHistoricalTranscriptEvents({
      tool: "claude",
      identity: "acct-a",
      sessionId: "sess-1h",
      projectKey: "-srv-repositories-acme-ergon",
      text: lines,
    });

    expect(events).toHaveLength(2);
    // Sonnet 4.5: in $3, out $15, cache read $0.30, 5m write $3.75, 1h write $6.00 (2x input).
    // 1M*$3 + 0.1M*$15 + 0.5M*$0.30 + 0.6M*$3.75 + 0.4M*$6.00 = 3 + 1.5 + 0.15 + 2.25 + 2.4 = $9.30.
    expect(events[0]!.cacheWrite1hTokens).toBe(400_000);
    expect(events[0]!.outputTokens).toBe(100_000);
    expect(events[0]!.estCostUsd).toBeCloseTo(9.3, 6);

    // Opus 4.6: in $5, 1h write $10 (2x input). 100k clamped 1h tokens = $1.00.
    expect(events[1]!.cacheWrite1hTokens).toBe(100_000);
    expect(events[1]!.estCostUsd).toBeCloseTo(1.0, 6);
  });

  test("skips inherited parent token_count turns and repeated cumulative snapshots in forked Codex rollouts", () => {
    const lines = [
      JSON.stringify({
        timestamp: "2026-08-15T12:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "codex-child-1",
          forked_from_id: "codex-parent-1",
          timestamp: "2026-08-15T12:00:00.000Z",
          cwd: "/srv/repositories/acme/ergon",
        },
      }),
      // Inherited parent turn_context still supplies model for the child's own turns.
      JSON.stringify({
        timestamp: "2026-08-15T11:50:00.000Z",
        type: "turn_context",
        payload: { model: "gpt-5.2-codex", cwd: "/srv/repositories/acme/ergon" },
      }),
      // Inherited parent turn 1 (before child session_meta.timestamp) -> skipped.
      JSON.stringify({
        timestamp: "2026-08-15T11:50:10.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 10_000, cached_input_tokens: 6_000, output_tokens: 500 },
            total_token_usage: { input_tokens: 10_000, cached_input_tokens: 6_000, output_tokens: 500 },
          },
        },
      }),
      // Inherited parent turn 2 (before child session_meta.timestamp) -> skipped.
      JSON.stringify({
        timestamp: "2026-08-15T11:55:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 8_000, cached_input_tokens: 5_000, output_tokens: 400 },
            total_token_usage: { input_tokens: 18_000, cached_input_tokens: 11_000, output_tokens: 900 },
          },
        },
      }),
      // Post-fork heartbeat repeating parent's final cumulative total -> skipped.
      JSON.stringify({
        timestamp: "2026-08-15T12:00:05.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 8_000, cached_input_tokens: 5_000, output_tokens: 400 },
            total_token_usage: { input_tokens: 18_000, cached_input_tokens: 11_000, output_tokens: 900 },
          },
        },
      }),
      // Child's own turn 1 -> kept.
      JSON.stringify({
        timestamp: "2026-08-15T12:01:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 5_000, cached_input_tokens: 3_000, output_tokens: 250 },
            total_token_usage: { input_tokens: 23_000, cached_input_tokens: 14_000, output_tokens: 1_150 },
          },
        },
      }),
      // Non-adjacent replay of an earlier cumulative total -> skipped.
      JSON.stringify({
        timestamp: "2026-08-15T12:02:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 10_000, cached_input_tokens: 6_000, output_tokens: 500 },
            total_token_usage: { input_tokens: 10_000, cached_input_tokens: 6_000, output_tokens: 500 },
          },
        },
      }),
    ].join("\n") + "\n";

    const events = extractHistoricalTranscriptEvents({
      tool: "codex",
      identity: "acct-codex",
      sessionId: "codex-child-1",
      projectKey: "_",
      text: lines,
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      ts: "2026-08-15T12:01:00.000Z",
      provider: "codex",
      model: "gpt-5.2-codex",
      inputTokens: 2_000,
      cacheReadTokens: 3_000,
      outputTokens: 250,
      sessionKey: "codex-child-1",
      project: "acme/ergon",
    });
  });

  test("treats identity '_' as shared and suppresses duplicates against named identities and across sessions", async () => {
    expect(isSharedTranscriptIdentity("_")).toBe(true);
    expect(extractClaudeMsgReqSuffix("tr:claude:acct-a:sess-1:msg_1:req_1", "acct-a", "sess-1")).toBe("msg_1:req_1");
    expect(extractClaudeMsgReqSuffix("tr:claude:_:sess-2:msg_1:req_1", "_", "sess-2")).toBe("msg_1:req_1");
    expect(extractClaudeMsgReqSuffix("tr:claude:acct-a:sess-1:i:0", "acct-a", "sess-1")).toBeNull();

    const makeClaudeEv = (identity: string, sessionKey: string, outputTokens: number): HistoricalUsageEvent => ({
      ts: "2026-08-15T10:00:00.000Z",
      provider: "claude",
      identity,
      model: "claude-sonnet-4-5-20250929",
      inputTokens: 1000,
      outputTokens,
      cacheReadTokens: 500,
      cacheWriteTokens: 100,
      estCostUsd: 0.01,
      sessionKey,
      client: "claude",
      project: "acme/ergon",
      historicalKey: `tr:claude:${identity}:${sessionKey}:msg_dup:req_dup`,
    });

    const makeCodexEv = (identity: string, idx: number): HistoricalUsageEvent => ({
      ts: "2026-08-15T11:00:00.000Z",
      provider: "codex",
      identity,
      model: "gpt-5.2-codex",
      inputTokens: 2000,
      outputTokens: 300,
      cacheReadTokens: 4000,
      cacheWriteTokens: 0,
      estCostUsd: 0.02,
      sessionKey: "codex-sess-dup",
      client: "codex",
      project: "acme/ergon",
      historicalKey: `tr:codex:${identity}:codex-sess-dup:${idx}`,
    });

    // Within-batch: named identity wins over '_' regardless of order.
    const batchClaude = dedupeTranscriptEventsInBatch([makeClaudeEv("_", "sess-1", 250), makeClaudeEv("acct-a", "sess-1", 250)]);
    expect(batchClaude).toHaveLength(1);
    expect(batchClaude[0]!.identity).toBe("acct-a");

    // Within-batch: repeated Claude (msgId, requestId) across two sessions keeps higher outputTokens once.
    const batchCrossSession = dedupeTranscriptEventsInBatch([
      makeClaudeEv("acct-a", "sess-1", 50),
      makeClaudeEv("acct-a", "sess-2", 250),
    ]);
    expect(batchCrossSession).toHaveLength(1);
    expect(batchCrossSession[0]!.outputTokens).toBe(250);

    // Within-batch: Codex named identity wins over '_'.
    const batchCodex = dedupeTranscriptEventsInBatch([makeCodexEv("_", 0), makeCodexEv("acct-codex", 0)]);
    expect(batchCodex).toHaveLength(1);
    expect(batchCodex[0]!.identity).toBe("acct-codex");

    // Database dedup via insertEventsInTx: simulate existing active rows in gateway_usage.
    const ledger: Array<{
      ts: string;
      app: string;
      provider: string;
      identity: string;
      session_key: string | null;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      historical_key: string;
      historical_active: boolean;
    }> = [
      {
        ts: "2026-08-15T10:00:00.000Z",
        app: HISTORICAL_INGEST_APP,
        provider: "claude",
        identity: "acct-a",
        session_key: "sess-1",
        input_tokens: 1000,
        output_tokens: 50, // Even with lower output_tokens on the existing row, do NOT double-sum.
        cache_read_tokens: 500,
        historical_key: "tr:claude:acct-a:sess-1:msg_dup:req_dup",
        historical_active: true,
      },
      {
        ts: "2026-08-15T11:00:00.000Z",
        app: HISTORICAL_INGEST_APP,
        provider: "codex",
        identity: "acct-codex",
        session_key: "codex-sess-dup",
        input_tokens: 2000,
        output_tokens: 300,
        cache_read_tokens: 4000,
        historical_key: "tr:codex:acct-codex:codex-sess-dup:0",
        historical_active: true,
      },
    ];

    const insertedRows: Array<Record<string, unknown>> = [];
    const mockTx = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
        const text = strings.join("?");
        if (text.includes("claude_cross_session_dedup")) {
          const candidates = JSON.parse(String(values[0])) as Array<{ idx: number; ts: string; key: string; suffix: string }>;
          return candidates
            .filter((c) =>
              ledger.some(
                (g) =>
                  g.historical_active &&
                  g.app === HISTORICAL_INGEST_APP &&
                  g.provider === "claude" &&
                  g.historical_key.startsWith("tr:claude:") &&
                  g.historical_key.endsWith(`:${c.suffix}`) &&
                  !(g.ts === c.ts && g.historical_key === c.key),
              ),
            )
            .map((c) => ({ idx: c.idx }));
        }
        if (text.includes("codex_cross_identity_dedup")) {
          const candidates = JSON.parse(String(values[0])) as Array<{
            idx: number;
            ts: string;
            key: string;
            session_key: string;
            input_tokens: number;
            output_tokens: number;
            cache_read_tokens: number;
          }>;
          return candidates
            .filter((c) =>
              ledger.some(
                (g) =>
                  g.historical_active &&
                  g.provider === "codex" &&
                  g.ts === c.ts &&
                  g.session_key === c.session_key &&
                  g.input_tokens === c.input_tokens &&
                  g.output_tokens === c.output_tokens &&
                  g.cache_read_tokens === c.cache_read_tokens &&
                  !(g.app === HISTORICAL_INGEST_APP && g.historical_key === c.key),
              ),
            )
            .map((c) => ({ idx: c.idx }));
        }
        if (text.includes("INSERT INTO gateway_usage ")) {
          const rows = values[0] as Array<Record<string, unknown>>;
          insertedRows.push(...rows);
          return rows.map((r) => ({ ts: r.ts, inserted: true }));
        }
        return [];
      },
      {
        // Bun SQL helper `tx(values)` passes values straight through to the template tag.
      },
    );
    // Support `tx(values)` helper call used by insertEventsInTx.
    const txProxy = new Proxy(mockTx, {
      apply(target, thisArg, argArray) {
        if (Array.isArray(argArray[0]) && !("raw" in (argArray[0] as object))) {
          return argArray[0];
        }
        return Reflect.apply(target, thisArg, argArray);
      },
    }) as unknown as SQL;

    // 1. identity = '_' duplicate of existing named Claude row -> skipped.
    const r1 = await insertEventsInTx(txProxy, [makeClaudeEv("_", "sess-1", 250)]);
    expect(r1.inserted).toBe(0);

    // 2. Repeated Claude (msgId, requestId) in another session -> skipped (no double-sum even when outputTokens is higher).
    const r2 = await insertEventsInTx(txProxy, [makeClaudeEv("acct-a", "sess-2", 250)]);
    expect(r2.inserted).toBe(0);

    // 3. identity = '_' duplicate of existing named Codex row -> skipped.
    const r3 = await insertEventsInTx(txProxy, [makeCodexEv("_", 9)]);
    expect(r3.inserted).toBe(0);

    // 4. Genuine new Claude turn -> inserted.
    const uniqueClaude: HistoricalUsageEvent = {
      ...makeClaudeEv("_", "sess-3", 120),
      historicalKey: "tr:claude:_:sess-3:msg_new:req_new",
    };
    const r4 = await insertEventsInTx(txProxy, [uniqueClaude]);
    expect(r4.inserted).toBe(1);
    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0]!.historical_key).toBe("tr:claude:_:sess-3:msg_new:req_new");
  });

  test("excludes gateway-vs-archive post-cutoff overlap for identity = '_' (both provider-wide and session-level)", async () => {
    const ageIdentity = await generateIdentity();
    const recipient = await identityToRecipient(ageIdentity);

    // Straddling Claude transcript under identity = '_' with one pre-cutoff turn and one post-cutoff turn.
    const straddlePlain = new TextEncoder().encode(
      [
        JSON.stringify({
          timestamp: "2026-10-31T23:00:00.000Z",
          cwd: "/srv/repositories/acme/ergon",
          requestId: "req_pre",
          message: {
            id: "msg_pre",
            model: "claude-sonnet-4-5-20250929",
            usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        }),
        JSON.stringify({
          timestamp: "2026-11-01T01:00:00.000Z",
          cwd: "/srv/repositories/acme/ergon",
          requestId: "req_post",
          message: {
            id: "msg_post",
            model: "claude-sonnet-4-5-20250929",
            usage: { input_tokens: 5000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        }),
      ].join("\n") + "\n",
    );
    const sealed = await sealPart(straddlePlain, recipient);
    const objects = new Map<string, Uint8Array>([["live/underscore-straddle.age", sealed.stored]]);
    let s3Reads = 0;

    const insertedRows: Array<Record<string, unknown>> = [];
    const fileStates = new Map<string, { status: string; error: string | null }>();

    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
        const text = strings.join("?");
        if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
        if (text.includes("FROM ais_transcript_file f") && text.includes("f.xmin::text")) {
          if (text.includes("FOR SHARE OF f")) {
            return [
              { id: "101", file_version: "1", checkpoint_version: null },
              { id: "102", file_version: "1", checkpoint_version: null },
            ];
          }
          return [
            // File 101: purely post-cutoff under identity = '_' -> must be marked post_cutoff with ZERO S3 reads.
            {
              id: "101",
              tool: "claude",
              identity: "_",
              project_key: "-srv-repositories-acme-ergon",
              session_id: "sess-post",
              rel_path: "claude/_/projects/-srv-repositories-acme-ergon/sess-post.jsonl",
              generation: 1,
              shipped_bytes: 128,
              detected_project: "acme/ergon",
              first_event_at: "2026-11-02T00:00:00.000Z",
              file_version: "1",
              checkpoint_version: null,
            },
            // File 102: straddling file under identity = '_' -> only pre-cutoff turn should be inserted.
            {
              id: "102",
              tool: "claude",
              identity: "_",
              project_key: "-srv-repositories-acme-ergon",
              session_id: "sess-straddle",
              rel_path: "claude/_/projects/-srv-repositories-acme-ergon/sess-straddle.jsonl",
              generation: 1,
              shipped_bytes: straddlePlain.byteLength,
              detected_project: "acme/ergon",
              first_event_at: "2026-10-31T23:00:00.000Z",
              file_version: "1",
              checkpoint_version: null,
            },
          ];
        }
        if (text.includes("FROM gateway_usage u") && text.includes("GROUP BY u.provider, u.identity")) {
          // Live gateway traffic exists under named identity 'acct-a' starting 2026-11-01T00:00:00.000Z.
          return [
            { provider: "claude", identity: "acct-a", first_ts: "2026-11-01T00:00:00.000Z", is_pool_member: true },
          ];
        }
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY provider, identity, session_key")) {
          // Also verify session-level live cutoff under named identity 'acct-a' applies to identity = '_'.
          return [
            { provider: "claude", identity: "acct-a", session_key: "sess-straddle", first_ts: "2026-11-01T00:00:00.000Z" },
          ];
        }
        if (text.includes("FROM ais_transcript_part")) {
          return [
            {
              file_id: "102",
              start_offset: 0,
              end_offset: straddlePlain.byteLength,
              plain_bytes: straddlePlain.byteLength,
              object_bytes: sealed.stored.byteLength,
              sha256: sha256Hex(straddlePlain),
              stored_sha256: sealed.storedSha256,
              encrypted: true,
              object_key: "live/underscore-straddle.age",
            },
          ];
        }
        if (text.includes("INSERT INTO gateway_usage ")) {
          const rows = values[0] as Array<Record<string, unknown>>;
          insertedRows.push(...rows);
          return rows.map((r) => ({ ts: r.ts, inserted: true }));
        }
        if (text.includes("INSERT INTO gateway_usage_historical_file_state")) {
          fileStates.set(String(values[0]), { status: String(values[5]), error: (values[6] as string | null) ?? null });
          return [];
        }
        return [];
      };
      const fn = new Proxy(handler, {
        apply(target, thisArg, argArray) {
          if (Array.isArray(argArray[0]) && !("raw" in (argArray[0] as object))) {
            return argArray[0];
          }
          return Reflect.apply(target, thisArg, argArray);
        },
      }) as unknown as Record<string, unknown>;
      fn.begin = async (cb: (tx: SQL) => Promise<unknown>) => cb(fn as unknown as SQL);
      fn.unsafe = async () => [];
      return fn as unknown as SQL;
    };

    const res = await ingestHistoricalUsageBatch(makeSql(), {
      archive: {
        ageIdentity,
        objects: {
          get: async (key) => {
            s3Reads += 1;
            return objects.get(key);
          },
        },
      },
    });

    expect(res.skipped).toBe(false);
    expect(s3Reads).toBe(1); // Only file 102 was read; file 101 was skipped as post_cutoff.
    expect(fileStates.get("101")).toEqual({ status: "done", error: "post_cutoff" });
    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0]!.historical_key).toBe("tr:claude:_:sess-straddle:msg_pre:req_pre");
  });

  test("bumps HISTORICAL_HISTORY_RECONCILE_VERSION to 15 and migration 0085 accepts v14 and v15 writers", async () => {
    expect(HISTORICAL_HISTORY_RECONCILE_VERSION).toBe(15);
    const mig = await Bun.file(
      new URL("../../src/gateway/migrations/0085_historical_reconcile_v15.sql", import.meta.url),
    ).text();
    expect(mig).toContain("CREATE OR REPLACE FUNCTION gateway_usage_guard_history_writer()");
    expect(mig).toContain("current_setting('ais.history_writer', true) IN ('14', '15')");
  });
});
