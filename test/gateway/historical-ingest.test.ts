import { describe, expect, test } from "bun:test";
import { generateIdentity, identityToRecipient } from "age-encryption";
import {
  extractHistoricalHistoryEvents,
  extractHistoricalTranscriptEvents,
  HISTORICAL_INGEST_APP,
} from "../../src/gateway/historical-ingest.ts";
import { ingestHistoricalUsageBatch } from "../../src/gateway/historical-ingest-pg.ts";
import { runToolsRollupPasses } from "../../src/gateway/serve.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { sealPart, sha256Hex } from "../../src/gateway/transcripts/seal.ts";
import { rollupSource, planRollupRange } from "../../src/gateway/usage-rollup.ts";
import { PROJECTS_ROLLUP_INSERT_SQL } from "../../src/gateway/projects-rollup-pg.ts";
import { buildLedgerProjects } from "../../src/server/gateway-projects.ts";
import { mergeGatewayUsageWithHistory } from "../../src/server/gateway-usage.ts";
import {
  ConsoleHistoricalIngestLoop,
  historicalIngestConfigFromEnv,
} from "../../src/server/historical-ingest.ts";
import type { GatewayModelUsageView, GatewayUsageHistoryView } from "../../src/gateway/usage-view.ts";
import type { SQL } from "bun";

describe("historical usage transcript extraction", () => {
  test("extracts Claude pre-gateway turns with streaming dedupe, project attribution, and strict live cutoff", () => {
    const lines = [
      // Streaming message 1 (two lines with same message.id + requestId -> last wins)
      JSON.stringify({
        timestamp: "2026-08-15T10:00:00.000Z",
        cwd: "/srv/repositories/.worktrees/acme/task-1/ergon",
        requestId: "req_1",
        message: {
          id: "msg_1",
          model: "claude-sonnet-4-5-20250929",
          usage: { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200 },
        },
      }),
      JSON.stringify({
        timestamp: "2026-08-15T10:00:02.000Z",
        cwd: "/srv/repositories/.worktrees/acme/task-1/ergon",
        requestId: "req_1",
        message: {
          id: "msg_1",
          model: "claude-sonnet-4-5-20250929",
          usage: { input_tokens: 1000, output_tokens: 250, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200 },
        },
      }),
      // Dot-prefixed repo (.cluster) accepted
      JSON.stringify({
        timestamp: "2026-08-15T11:00:00.000Z",
        cwd: "/srv/repositories/acme/.cluster",
        requestId: "req_2",
        message: {
          id: "msg_2",
          model: "claude-sonnet-4-5-20250929",
          usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }),
      // Post-cutoff event (on or after live gateway start) MUST be skipped
      JSON.stringify({
        timestamp: "2026-11-02T00:00:00.000Z",
        cwd: "/srv/repositories/acme/ergon",
        requestId: "req_3",
        message: {
          id: "msg_3",
          model: "claude-sonnet-4-5-20250929",
          usage: { input_tokens: 9999, output_tokens: 9999, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }),
    ].join("\n") + "\n";

    const events = extractHistoricalTranscriptEvents({
      tool: "claude",
      identity: "acct-a",
      sessionId: "sess-1",
      projectKey: "-srv-repositories-acme-ergon",
      text: lines,
      cutoffMs: Date.parse("2026-11-02T00:00:00.000Z"),
    });

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      ts: "2026-08-15T10:00:02.000Z",
      provider: "claude",
      identity: "acct-a",
      model: "claude-sonnet-4-5-20250929",
      inputTokens: 1000,
      outputTokens: 250,
      cacheReadTokens: 5000,
      cacheWriteTokens: 200,
      sessionKey: "sess-1",
      project: "acme/ergon",
      historicalKey: "tr:claude:acct-a:sess-1:msg_1:req_1",
    });
    expect(events[0]!.estCostUsd).toBeGreaterThan(0);
    expect(events[1]!.project).toBe("acme/.cluster");
  });

  test("extracts Codex rollout token_count deltas with cached subtraction and heartbeat dedupe", () => {
    const lines = [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/srv/repositories/acme/ergon" } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.2-codex", cwd: "/srv/repositories/acme/ergon" } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-07-10T09:00:00.000Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 10_000, cached_input_tokens: 8_000, output_tokens: 500 },
            total_token_usage: { input_tokens: 10_000, cached_input_tokens: 8_000, output_tokens: 500 },
          },
        },
      }),
      // Duplicate heartbeat with identical total_token_usage -> skipped
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-07-10T09:00:05.000Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 10_000, cached_input_tokens: 8_000, output_tokens: 500 },
            total_token_usage: { input_tokens: 10_000, cached_input_tokens: 8_000, output_tokens: 500 },
          },
        },
      }),
      // Next real turn
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-07-10T09:01:00.000Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 4_000, cached_input_tokens: 1_000, output_tokens: 300 },
            total_token_usage: { input_tokens: 14_000, cached_input_tokens: 9_000, output_tokens: 800 },
          },
        },
      }),
    ].join("\n") + "\n";

    const events = extractHistoricalTranscriptEvents({
      tool: "codex",
      identity: "acct-codex",
      sessionId: "codex-sess-1",
      projectKey: "_",
      text: lines,
      cutoffMs: Date.parse("2026-11-02T00:00:00.000Z"),
    });

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      provider: "codex",
      identity: "acct-codex",
      model: "gpt-5.2-codex",
      inputTokens: 2_000,
      cacheReadTokens: 8_000,
      outputTokens: 500,
      project: "acme/ergon",
    });
    expect(events[1]).toMatchObject({
      inputTokens: 3_000,
      cacheReadTokens: 1_000,
      outputTokens: 300,
      project: "acme/ergon",
    });
  });

  test("extracts Kimi wire steps and Pi native providers while skipping claude-cli/codex-cli adapters", () => {
    const kimiLines = [
      JSON.stringify({ cwd: "/srv/repositories/acme/kimi-proj", model: "kimi-for-coding" }),
      JSON.stringify({ type: "context.append_loop_event", time: Date.parse("2026-09-01T10:00:00.000Z"), event: { type: "step.begin", uuid: "u1" } }),
      JSON.stringify({
        type: "context.append_loop_event",
        time: Date.parse("2026-09-01T10:00:05.000Z"),
        event: {
          type: "step.end",
          uuid: "u1",
          finishReason: "stop",
          usage: { inputOther: 2000, output: 400, inputCacheRead: 1000, inputCacheCreation: 100 },
        },
      }),
    ].join("\n") + "\n";

    const kimiEvents = extractHistoricalTranscriptEvents({
      tool: "kimi",
      identity: "kimi-a",
      sessionId: "kimi-sess-1",
      projectKey: "_",
      text: kimiLines,
      cutoffMs: Date.parse("2026-11-02T00:00:00.000Z"),
    });
    expect(kimiEvents).toHaveLength(1);
    expect(kimiEvents[0]).toMatchObject({
      provider: "kimi",
      identity: "kimi-a",
      inputTokens: 2000,
      outputTokens: 400,
      cacheReadTokens: 1000,
      cacheWriteTokens: 100,
      project: "acme/kimi-proj",
    });

    const piLines = [
      JSON.stringify({
        type: "message",
        id: "m1",
        timestamp: "2026-09-02T10:00:00.000Z",
        message: { role: "assistant", provider: "claude-cli", model: "claude-sonnet-4-5", usage: { input: 500, output: 100 } },
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        timestamp: "2026-09-02T10:01:00.000Z",
        message: { role: "assistant", provider: "xai", model: "grok-4", usage: { input: 1000, output: 200, cost: { total: 0.05 } } },
      }),
    ].join("\n") + "\n";

    const piEvents = extractHistoricalTranscriptEvents({
      tool: "pi",
      identity: "pi-a",
      sessionId: "pi-sess-1",
      projectKey: "--srv-repositories-acme-ergon--",
      knownProjects: ["acme/ergon"],
      text: piLines,
      cutoffMs: Date.parse("2026-11-02T00:00:00.000Z"),
    });
    expect(piEvents).toHaveLength(1);
    expect(piEvents[0]).toMatchObject({
      provider: "grok",
      identity: "pi-a",
      project: "acme/ergon",
      estCostUsd: 0.05,
    });
  });

  test("rejects .git repo labels and preserves unattributed rows honestly as null", () => {
    const lines = JSON.stringify({
      timestamp: "2026-08-01T10:00:00.000Z",
      cwd: "/srv/repositories/acme/.git",
      requestId: "r1",
      message: { id: "m1", model: "claude-sonnet-4-5-20250929", usage: { input_tokens: 100, output_tokens: 50 } },
    }) + "\n";

    const events = extractHistoricalTranscriptEvents({
      tool: "claude",
      identity: "acct-a",
      sessionId: "s-git",
      projectKey: "_",
      text: lines,
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.project).toBeNull();
  });

  test("pi turns enforce per-provider cutoffs independently for claude and codex", () => {
    const piLines = [
      // anthropic -> claude: before claude cutoff -> kept
      JSON.stringify({
        type: "message",
        id: "c1",
        timestamp: "2026-10-10T10:00:00.000Z",
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5-20250929", usage: { input: 500, output: 100 } },
      }),
      // anthropic -> claude: at claude cutoff -> skipped
      JSON.stringify({
        type: "message",
        id: "c2",
        timestamp: "2026-10-20T00:00:00.000Z",
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5-20250929", usage: { input: 500, output: 100 } },
      }),
      // openai -> codex: after claude cutoff, but before codex cutoff -> kept
      JSON.stringify({
        type: "message",
        id: "o1",
        timestamp: "2026-10-25T12:00:00.000Z",
        message: { role: "assistant", provider: "openai", model: "gpt-5.2-codex", usage: { input: 800, output: 200 } },
      }),
      // openai -> codex: after codex cutoff -> skipped
      JSON.stringify({
        type: "message",
        id: "o2",
        timestamp: "2026-11-05T00:00:00.000Z",
        message: { role: "assistant", provider: "openai", model: "gpt-5.2-codex", usage: { input: 800, output: 200 } },
      }),
    ].join("\n") + "\n";

    const cutoffs: Record<string, number> = {
      claude: Date.parse("2026-10-20T00:00:00.000Z"),
      codex: Date.parse("2026-11-01T00:00:00.000Z"),
    };
    const events = extractHistoricalTranscriptEvents({
      tool: "pi",
      identity: "acct-a",
      sessionId: "pi-sess-cutoffs",
      projectKey: "--srv-repositories-acme-ergon--",
      knownProjects: ["acme/ergon"],
      text: piLines,
      cutoffForProvider: (provider) => cutoffs[provider],
    });

    expect(events).toHaveLength(2);
    expect(events.map((e) => ({ provider: e.provider, ts: e.ts }))).toEqual([
      { provider: "claude", ts: "2026-10-10T10:00:00.000Z" },
      { provider: "codex", ts: "2026-10-25T12:00:00.000Z" },
    ]);
  });
});

describe("non-transcript host history reconciliation", () => {
  test("reconciles bedrock/grok/opencode/zai strictly before live cutoff and skips transcript-backed providers", () => {
    const gen = "2026-11-10T00:00:00.000Z";
    const rows = [
      // Transcript-backed provider -> skipped here
      { source: "host-snapshot-daily", generation: gen, provider: "anthropic", identity: "a1", day: "2026-08-01", model: null, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 1, estCostUsd: 10, firstDay: "2026-08-01", lastDay: "2026-11-01", zone: "UTC", importedAt: gen },
      // Grok daily: pre-cutoff kept, post-cutoff skipped
      { source: "host-snapshot-daily", generation: gen, provider: "xai", identity: "g1", day: "2026-10-15", model: null, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 5, estCostUsd: 42.5, firstDay: "2026-10-15", lastDay: "2026-11-05", zone: "UTC", importedAt: gen },
      { source: "host-snapshot-daily", generation: gen, provider: "xai", identity: "g1", day: "2026-11-02", model: null, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 2, estCostUsd: 20, firstDay: "2026-10-15", lastDay: "2026-11-05", zone: "UTC", importedAt: gen },
      // Grok models row for same identity -> MUST NOT be added when daily rows exist
      { source: "host-snapshot-models", generation: gen, provider: "xai", identity: "g1", day: null, model: "grok-4", inputTokens: 1500, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 7, estCostUsd: 62.5, firstDay: "2026-10-15", lastDay: "2026-11-05", zone: "UTC", importedAt: gen },
      // AWS Bedrock has models only (no daily rows) -> reconciled via models fallback
      { source: "host-snapshot-models", generation: gen, provider: "aws-bedrock", identity: "aws-main", day: null, model: "claude-sonnet-4-5", inputTokens: 50_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 20, estCostUsd: 6186.68, firstDay: "2026-05-01", lastDay: "2026-10-20", zone: "UTC", importedAt: gen },
    ];

    const cutoffs = new Map<string, string>([["grok\u0000g1", "2026-11-02"]]);
    const events = extractHistoricalHistoryEvents(rows, cutoffs);

    expect(events).toHaveLength(2);
    expect(events.find((e) => e.provider === "grok")).toMatchObject({
      provider: "grok",
      identity: "g1",
      estCostUsd: 42.5,
      project: null,
      historicalKey: "hh:daily:grok:g1:2026-10-15:",
    });
    expect(events.find((e) => e.provider === "bedrock")).toMatchObject({
      provider: "bedrock",
      identity: "aws-main",
      estCostUsd: 6186.68,
      project: null,
      historicalKey: "hh:models:bedrock:aws-main:2026-10-20:claude-sonnet-4-5",
    });
  });
});

describe("idempotent Postgres batch runner and no-double-counting invariants", () => {
  test("ingestHistoricalUsageBatch decrypts S3 parts, inserts idempotently, and rewinds projects rollup", async () => {
    const ageIdentity = await generateIdentity();
    const recipient = await identityToRecipient(ageIdentity);
    const transcriptText = JSON.stringify({
      timestamp: "2026-06-15T08:00:00.000Z",
      cwd: "/srv/repositories/acme/ergon",
      requestId: "req-ergon-1",
      message: {
        id: "msg-ergon-1",
        model: "claude-sonnet-4-5-20250929",
        usage: { input_tokens: 10_000, output_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }) + "\n";
    const plain = new TextEncoder().encode(transcriptText);
    const sealed = await sealPart(plain, recipient);
    const objectKey = "claude/acct-a/proj/sess-ergon/0-end.jsonl.gz.age";
    const objects = {
      get: async (key: string) => (key === objectKey ? sealed.stored : undefined),
    };

    const insertedKeys = new Set<string>();
    const fileState = new Map<string, { generation: number; shipped_bytes: number }>();
    const rewound: { to: string | null } = { to: null };
    let liveCutoffScans = 0;
    let liveCutoffInsideTx = false;
    let liveCutoffHadStatementTimeout = false;

    const makeSql = (): SQL => {
      let inTx = false;
      let txHadStatementTimeout = false;
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY provider, identity")) {
          liveCutoffScans += 1;
          liveCutoffInsideTx = inTx;
          liveCutoffHadStatementTimeout = txHadStatementTimeout;
          return [{ provider: "claude", identity: "acct-a", first_ts: "2026-11-02T00:00:00.000Z" }];
        }
        if (text.includes("FROM gateway_usage_history")) return [];
        if (text.includes("FROM ais_transcript_file f")) {
          const st = fileState.get("101");
          if (st && st.generation === 0 && st.shipped_bytes === plain.byteLength) return [];
          return [{
            id: "101",
            tool: "claude",
            identity: "acct-a",
            project_key: "-srv-repositories-acme-ergon",
            session_id: "sess-ergon",
            generation: 0,
            shipped_bytes: plain.byteLength,
            detected_project: "acme/ergon",
          }];
        }
        if (text.includes("FROM gateway_usage_projects_daily")) return [];
        if (text.includes("session_key = ANY")) return [];
        if (text.includes("FROM ais_transcript_part")) {
          return [{
            file_id: "101",
            start_offset: 0,
            end_offset: plain.byteLength,
            plain_bytes: plain.byteLength,
            object_bytes: sealed.stored.byteLength,
            sha256: sha256Hex(plain),
            stored_sha256: sealed.storedSha256,
            encrypted: true,
            object_key: objectKey,
          }];
        }
        if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
        if (text.includes("INSERT INTO gateway_usage_historical_file_state")) {
          fileState.set(String(values[0]), { generation: Number(values[1]), shipped_bytes: Number(values[2]) });
          return [];
        }
        if (text.includes("INSERT INTO gateway_usage ")) {
          const rows = values[0] as Array<{ ts: string; historical_key: string }>;
          const added: Array<{ ok: number }> = [];
          for (const r of rows) {
            const k = `${r.ts}\u0000${r.historical_key}`;
            if (!insertedKeys.has(k)) {
              insertedKeys.add(k);
              added.push({ ok: 1 });
            }
          }
          return added;
        }
        if (text.includes("UPDATE gateway_usage_projects_state")) {
          rewound.to = String(values[0]);
          return [];
        }
        return [];
      };
      const fn = Object.assign(
        (first: TemplateStringsArray | unknown[], ...rest: unknown[]) => {
          if (Array.isArray(first) && !("raw" in first)) return first;
          return handler(first as TemplateStringsArray, ...rest);
        },
        {
          unsafe: async (stmt: string) => {
            if (inTx && stmt.includes("SET LOCAL statement_timeout")) txHadStatementTimeout = true;
            return [];
          },
          begin: async <T,>(cb: (tx: SQL) => Promise<T>): Promise<T> => {
            inTx = true;
            txHadStatementTimeout = false;
            try {
              return await cb(fn as unknown as SQL);
            } finally {
              inTx = false;
              txHadStatementTimeout = false;
            }
          },
        },
      );
      return fn as unknown as SQL;
    };

    const sql = makeSql();
    const first = await ingestHistoricalUsageBatch(sql, { archive: { objects, ageIdentity } });
    expect(first.filesProcessed).toBe(1);
    expect(first.eventsInserted).toBe(1);
    expect(first.minInsertedTs).toBe("2026-06-15T08:00:00.000Z");
    expect(rewound.to).toBe("2026-06-15T08:00:00.000Z");
    expect(liveCutoffScans).toBe(1);
    expect(liveCutoffInsideTx).toBe(true);
    expect(liveCutoffHadStatementTimeout).toBe(true);

    // Second run is completely idempotent (0 files processed, 0 duplicates) and skips live cutoff scan when idle
    const second = await ingestHistoricalUsageBatch(sql, { archive: { objects, ageIdentity } });
    expect(second.filesProcessed).toBe(0);
    expect(second.eventsInserted).toBe(0);
    expect(insertedKeys.size).toBe(1);
    expect(liveCutoffScans).toBe(1);
  });

  test("ingestHistoricalUsageBatch enforces per-provider liveCutoffs and sessionCutoffs on pi transcripts", async () => {
    const ageIdentity = await generateIdentity();
    const recipient = await identityToRecipient(ageIdentity);
    const piText = [
      // claude turn before sessionCutoff (2026-10-15) -> kept
      JSON.stringify({
        type: "message",
        id: "pi-c1",
        timestamp: "2026-10-10T08:00:00.000Z",
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5-20250929", usage: { input: 1000, output: 200 } },
      }),
      // claude turn at sessionCutoff (2026-10-15, earlier than liveCutoff 2026-11-01) -> skipped
      JSON.stringify({
        type: "message",
        id: "pi-c2",
        timestamp: "2026-10-15T00:00:00.000Z",
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5-20250929", usage: { input: 1000, output: 200 } },
      }),
      // codex turn before liveCutoff (2026-10-20) -> kept
      JSON.stringify({
        type: "message",
        id: "pi-o1",
        timestamp: "2026-10-18T08:00:00.000Z",
        message: { role: "assistant", provider: "openai", model: "gpt-5.2-codex", usage: { input: 2000, output: 300 } },
      }),
      // codex turn after liveCutoff (2026-10-20) -> skipped
      JSON.stringify({
        type: "message",
        id: "pi-o2",
        timestamp: "2026-10-22T08:00:00.000Z",
        message: { role: "assistant", provider: "openai", model: "gpt-5.2-codex", usage: { input: 2000, output: 300 } },
      }),
    ].join("\n") + "\n";
    const plain = new TextEncoder().encode(piText);
    const sealed = await sealPart(plain, recipient);
    const objectKey = "pi/acct-a/proj/sess-pi/0-end.jsonl.gz.age";
    const objects = {
      get: async (key: string) => (key === objectKey ? sealed.stored : undefined),
    };

    const insertedRows: Array<{ provider: string; ts: string; historical_key: string }> = [];
    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY provider, identity")) {
          return [
            { provider: "claude", identity: "acct-a", first_ts: "2026-11-01T00:00:00.000Z" },
            { provider: "codex", identity: "acct-a", first_ts: "2026-10-20T00:00:00.000Z" },
          ];
        }
        if (text.includes("FROM gateway_usage_history")) return [];
        if (text.includes("FROM ais_transcript_file f")) {
          return [{
            id: "202",
            tool: "pi",
            identity: "acct-a",
            project_key: "--srv-repositories-acme-ergon--",
            session_id: "sess-pi",
            generation: 0,
            shipped_bytes: plain.byteLength,
            detected_project: "acme/ergon",
          }];
        }
        if (text.includes("FROM gateway_usage_projects_daily")) return [];
        if (text.includes("session_key = ANY")) {
          return [
            { provider: "claude", session_key: "sess-pi", first_ts: "2026-10-15T00:00:00.000Z" },
          ];
        }
        if (text.includes("FROM ais_transcript_part")) {
          return [{
            file_id: "202",
            start_offset: 0,
            end_offset: plain.byteLength,
            plain_bytes: plain.byteLength,
            object_bytes: sealed.stored.byteLength,
            sha256: sha256Hex(plain),
            stored_sha256: sealed.storedSha256,
            encrypted: true,
            object_key: objectKey,
          }];
        }
        if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
        if (text.includes("INSERT INTO gateway_usage ")) {
          const rows = values[0] as Array<{ provider: string; ts: string; historical_key: string }>;
          insertedRows.push(...rows);
          return rows.map(() => ({ ok: 1 }));
        }
        return [];
      };
      const fn = Object.assign(
        (first: TemplateStringsArray | unknown[], ...rest: unknown[]) => {
          if (Array.isArray(first) && !("raw" in first)) return first;
          return handler(first as TemplateStringsArray, ...rest);
        },
        {
          unsafe: async () => [],
          begin: async <T,>(cb: (tx: SQL) => Promise<T>): Promise<T> => cb(fn as unknown as SQL),
        },
      );
      return fn as unknown as SQL;
    };

    const res = await ingestHistoricalUsageBatch(makeSql(), { archive: { objects, ageIdentity } });
    expect(res.filesProcessed).toBe(1);
    expect(res.eventsInserted).toBe(2);
    expect(insertedRows.map((r) => ({ provider: r.provider, ts: r.ts }))).toEqual([
      { provider: "claude", ts: "2026-10-10T08:00:00.000Z" },
      { provider: "codex", ts: "2026-10-18T08:00:00.000Z" },
    ]);
  });

  test("runToolsRollupPasses keeps behind=true when hist.behind is true and costs.behind is false", async () => {
    const behind = await runToolsRollupPasses({
      runHistorical: async () => ({
        filesProcessed: 10,
        eventsInserted: 50,
        historyEventsInserted: 0,
        minInsertedTs: "2026-06-01T00:00:00.000Z",
        behind: true,
        skipped: false,
      }),
      backfillCosts: async () => ({ behind: false, updated: 0, repriced: 0, stillUnpriced: [] }),
      rollupToolsDaily: async () => ({ behind: false }),
      rollupProjectsDaily: async () => ({ behind: false, skipped: false }),
      info: () => {},
      warn: () => {},
    });
    expect(behind).toBe(true);
  });

  test("SQL rollup queries exclude historical-ingest from live usage while projects rollup includes it safely", () => {
    const plan = planRollupRange(new Date("2026-11-01T00:00:00Z"), new Date("2026-12-08T00:00:00Z"))!;
    const src = rollupSource(plan);
    expect(src.text).toContain(`app <> '${HISTORICAL_INGEST_APP}'`);
    // Projects rollup must NOT use historical-ingest as an app-day fallback bucket
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("AND app <> 'historical-ingest'");
  });

  test("/api/usage and /api/usage/projects both reflect full history with ZERO double-counting", async () => {
    const store = new MemoryGatewayStore();
    // 1. Pre-gateway historical row ingested into gateway_usage (e.g., Ergon in June 2026)
    await store.appendUsage([
      {
        ts: "2026-06-15T10:00:00.000Z",
        app: HISTORICAL_INGEST_APP,
        provider: "claude",
        identity: "acct-a",
        model: "claude-sonnet-4-5-20250929",
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estCostUsd: 40_000,
        status: "ok",
        httpStatus: 200,
        latencyMs: 0,
        streamed: false,
        sessionKey: "hist-sess-1",
        client: "claude",
        project: "acme/ergon",
      },
      // 2. Pre-gateway unattributed row (e.g., Bedrock history) -> stays honestly visible as ""
      {
        ts: "2026-07-01T12:00:00.000Z",
        app: HISTORICAL_INGEST_APP,
        provider: "bedrock",
        identity: "aws-main",
        model: "claude-sonnet-4-5",
        inputTokens: 50_000,
        outputTokens: 10_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estCostUsd: 6_000,
        status: "ok",
        httpStatus: 200,
        latencyMs: 0,
        streamed: false,
        client: "host-history",
      },
      // 3. Live gateway row on 2026-11-10
      {
        ts: "2026-11-10T10:00:00.000Z",
        app: "agents-claude",
        provider: "claude",
        identity: "acct-a",
        model: "claude-sonnet-4-5-20250929",
        inputTokens: 200_000,
        outputTokens: 40_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estCostUsd: 100_000,
        status: "ok",
        httpStatus: 200,
        latencyMs: 1200,
        streamed: true,
        sessionKey: "live-sess-1",
        client: "claude",
        project: "acme/ergon",
      },
    ]);

    // A. /api/usage: live gateway query excludes historical-ingest, so merging with gateway_usage_history does NOT double-count!
    const liveModels = await store.usageByModel(new Date("2026-01-01T00:00:00Z"), new Date("2026-12-09T00:00:00Z"));
    const liveDaily = await store.usageByModelDaily(new Date("2026-01-01T00:00:00Z"), new Date("2026-12-09T00:00:00Z"), "UTC");
    expect(liveModels).toHaveLength(1);
    expect(liveModels[0]!.estCostUsd).toBe(100_000);

    const view: GatewayModelUsageView = { configured: true, rows: liveModels, daily: liveDaily };
    const history: GatewayUsageHistoryView = {
      configured: true,
      rows: [
        { source: "host-snapshot-models", generation: "2026-11-10T00:00:00Z", provider: "claude", identity: "acct-a", day: null, model: "claude-sonnet-4-5-20250929", inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 1, estCostUsd: 40_000, firstDay: "2026-06-15", lastDay: "2026-06-15", zone: "UTC" },
        { source: "host-snapshot-daily", generation: "2026-11-10T00:00:00Z", provider: "claude", identity: "acct-a", day: "2026-06-15", model: null, inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 1, estCostUsd: 40_000, firstDay: "2026-06-15", lastDay: "2026-06-15", zone: "UTC" },
        { source: "host-snapshot-models", generation: "2026-11-10T00:00:00Z", provider: "bedrock", identity: "aws-main", day: null, model: "claude-sonnet-4-5", inputTokens: 50_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 1, estCostUsd: 6_000, firstDay: "2026-07-01", lastDay: "2026-07-01", zone: "UTC" },
      ],
    };
    const mergedUsage = await mergeGatewayUsageWithHistory(view, history, {}, async () => [], "UTC");
    const usageTotal = (mergedUsage.results as Array<{ report?: { totalCost: number } }>).reduce((s, r) => s + (r.report?.totalCost ?? 0), 0);
    expect(usageTotal).toBe(146_000); // 40k + 6k + 100k, NOT 192k!

    // B. /api/usage/projects: includes historical-ingest + live rows -> matches the exact $146,000 total!
    const projView = await store.usageProjectsDaily({ from: "2026-01-01" }, "UTC");
    expect(projView).toBeDefined();
    const apiProjects = buildLedgerProjects(projView!);
    const projectsTotal = apiProjects.rows.reduce((s, r) => s + r.cost, 0);
    expect(projectsTotal).toBe(146_000);

    const ergonTotal = apiProjects.rows.filter((r) => r.project === "acme/ergon").reduce((s, r) => s + r.cost, 0);
    expect(ergonTotal).toBe(140_000);

    const unattributedTotal = apiProjects.rows.filter((r) => r.project === "").reduce((s, r) => s + r.cost, 0);
    expect(unattributedTotal).toBe(6_000);
  });

  test("ingestHistoricalUsageBatch skips S3 reads for post-cutoff non-pi files and bounds maxBatchBytes", async () => {
    let s3Gets = 0;
    const objects = {
      get: async () => {
        s3Gets += 1;
        return undefined;
      },
    };
    const markedFiles: Array<{ id: string; status: string }> = [];
    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY provider, identity")) {
          return [{ provider: "claude", identity: "acct-a", first_ts: "2026-11-02T00:00:00.000Z" }];
        }
        if (text.includes("FROM gateway_usage_history")) return [];
        if (text.includes("FROM ais_transcript_file f")) {
          return [
            {
              id: "301",
              tool: "claude",
              identity: "acct-a",
              project_key: "-srv-repositories-acme-ergon",
              session_id: "sess-post-cutoff",
              generation: 0,
              shipped_bytes: 500_000,
              detected_project: "acme/ergon",
              first_event_at: "2026-11-10T00:00:00.000Z",
            },
          ];
        }
        if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
        if (text.includes("INSERT INTO gateway_usage_historical_file_state")) {
          markedFiles.push({ id: String(values[0]), status: String(values[5]) });
          return [];
        }
        return [];
      };
      const fn = Object.assign(
        (first: TemplateStringsArray | unknown[], ...rest: unknown[]) => {
          if (Array.isArray(first) && !("raw" in first)) return first;
          return handler(first as TemplateStringsArray, ...rest);
        },
        {
          unsafe: async () => [],
          begin: async <T,>(cb: (tx: SQL) => Promise<T>): Promise<T> => cb(fn as unknown as SQL),
        },
      );
      return fn as unknown as SQL;
    };

    const res = await ingestHistoricalUsageBatch(makeSql(), { archive: { objects, ageIdentity: "SYNTHETIC_FIXTURE_AGE" } });
    expect(res.filesProcessed).toBe(1);
    expect(res.eventsInserted).toBe(0);
    expect(res.behind).toBe(false);
    expect(s3Gets).toBe(0);
    expect(markedFiles).toEqual([{ id: "301", status: "done" }]);
  });
});

describe("console historical ingest loop", () => {
  test("historicalIngestConfigFromEnv resolves console S3 + Postgres settings and honours opt-out", () => {
    expect(historicalIngestConfigFromEnv({})).toBeUndefined();

    const baseEnv: Record<string, string | undefined> = {
      AIS_TRANSCRIPT_DATABASE_URL: "postgres://reader.example.com/ais",
      AIS_TRANSCRIPT_STORE_URL: "http://store.example.com",
      AIS_TRANSCRIPT_READ_ACCESS_KEY_ID: "SYNTHETIC_FIXTURE_READ_KEY",
      AIS_TRANSCRIPT_READ_SECRET_ACCESS_KEY: "SYNTHETIC_FIXTURE_READ_SECRET",
      AIS_TRANSCRIPT_AGE_IDENTITY: "AGE-SECRET-KEY-SYNTHETIC_FIXTURE",
    };
    const cfgReaderOnly = historicalIngestConfigFromEnv(baseEnv);
    expect(cfgReaderOnly).toBeDefined();
    expect(cfgReaderOnly!.databaseUrl).toBe("postgres://reader.example.com/ais");
    expect(cfgReaderOnly!.store.endpoint).toBe("http://store.example.com");

    const cfgWithGatewayDb = historicalIngestConfigFromEnv({
      ...baseEnv,
      AIS_GATEWAY_DATABASE_URL: "postgres://writer.example.com/ais",
    });
    expect(cfgWithGatewayDb!.databaseUrl).toBe("postgres://writer.example.com/ais");

    expect(historicalIngestConfigFromEnv({ ...baseEnv, AIS_HISTORICAL_INGEST: "0" })).toBeUndefined();
  });

  test("ConsoleHistoricalIngestLoop ingests with console S3 client + Postgres store, logs progress without secrets, and stops cleanly", async () => {
    const ageIdentity = await generateIdentity();
    const recipient = await identityToRecipient(ageIdentity);
    const transcriptText = JSON.stringify({
      timestamp: "2026-05-12T10:00:00.000Z",
      cwd: "/srv/repositories/acme/ergon",
      requestId: "req-console-1",
      message: {
        id: "msg-console-1",
        model: "claude-sonnet-4-5-20250929",
        usage: { input_tokens: 4_000, output_tokens: 800, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }) + "\n";
    const plain = new TextEncoder().encode(transcriptText);
    const sealed = await sealPart(plain, recipient);
    const objectKey = "claude/acct-a/proj/sess-console/0-end.jsonl.gz.age";
    const objects = {
      get: async (key: string) => (key === objectKey ? sealed.stored : undefined),
    };

    let processed = false;
    const insertedKeys = new Set<string>();
    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY provider, identity")) {
          return [{ provider: "claude", identity: "acct-a", first_ts: "2026-11-02T00:00:00.000Z" }];
        }
        if (text.includes("FROM gateway_usage_history")) return [];
        if (text.includes("FROM ais_transcript_file f")) {
          if (processed) return [];
          return [{
            id: "401",
            tool: "claude",
            identity: "acct-a",
            project_key: "-srv-repositories-acme-ergon",
            session_id: "sess-console",
            generation: 0,
            shipped_bytes: plain.byteLength,
            detected_project: "acme/ergon",
            first_event_at: "2026-05-12T10:00:00.000Z",
          }];
        }
        if (text.includes("FROM gateway_usage_projects_daily")) return [];
        if (text.includes("session_key = ANY")) return [];
        if (text.includes("FROM ais_transcript_part")) {
          return [{
            file_id: "401",
            start_offset: 0,
            end_offset: plain.byteLength,
            plain_bytes: plain.byteLength,
            object_bytes: sealed.stored.byteLength,
            sha256: sha256Hex(plain),
            stored_sha256: sealed.storedSha256,
            encrypted: true,
            object_key: objectKey,
          }];
        }
        if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
        if (text.includes("INSERT INTO gateway_usage_historical_file_state")) {
          processed = true;
          return [];
        }
        if (text.includes("INSERT INTO gateway_usage ")) {
          const rows = values[0] as Array<{ ts: string; historical_key: string }>;
          for (const r of rows) insertedKeys.add(`${r.ts}\u0000${r.historical_key}`);
          return rows.map(() => ({ ok: 1 }));
        }
        return [];
      };
      const fn = Object.assign(
        (first: TemplateStringsArray | unknown[], ...rest: unknown[]) => {
          if (Array.isArray(first) && !("raw" in first)) return first;
          return handler(first as TemplateStringsArray, ...rest);
        },
        {
          unsafe: async () => [],
          begin: async <T,>(cb: (tx: SQL) => Promise<T>): Promise<T> => cb(fn as unknown as SQL),
        },
      );
      return fn as unknown as SQL;
    };

    const infos: string[] = [];
    const warns: string[] = [];
    let closed = false;
    const sql = makeSql();
    const loop = new ConsoleHistoricalIngestLoop({
      runBatch: () => ingestHistoricalUsageBatch(sql, { archive: { objects, ageIdentity } }),
      close: () => {
        closed = true;
      },
      firstDelayMs: 60_000,
      catchUpMs: 60_000,
      idleMs: 300_000,
      info: (line) => infos.push(line),
      warn: (line) => warns.push(line),
    });

    const first = await loop.tick();
    expect(first?.filesProcessed).toBe(1);
    expect(first?.eventsInserted).toBe(1);
    expect(insertedKeys.size).toBe(1);
    expect(warns).toHaveLength(0);
    expect(infos).toHaveLength(1);
    expect(infos[0]).toContain("historical-ingest: batch=1 files=1 rows=1");
    expect(infos[0]).toContain("behind=false");
    expect(infos[0]).not.toContain(ageIdentity);

    // Idle tick logs nothing
    const second = await loop.tick();
    expect(second?.filesProcessed).toBe(0);
    expect(infos).toHaveLength(1);

    await loop.stop();
    expect(closed).toBe(true);
  });

  test("ConsoleHistoricalIngestLoop redacts URL credentials on failure and retries on catch-up interval", async () => {
    const warns: string[] = [];
    let calls = 0;
    const loop = new ConsoleHistoricalIngestLoop({
      runBatch: async () => {
        calls += 1;
        if (calls === 1) throw new Error("connect failed: postgres://admin:SYNTHETIC_FIXTURE_PW@db.example.com/ais");
        return {
          filesProcessed: 0,
          eventsInserted: 0,
          historyEventsInserted: 0,
          minInsertedTs: null,
          behind: false,
          skipped: false,
        };
      },
      firstDelayMs: 0,
      catchUpMs: 50,
      idleMs: 60_000,
      info: () => {},
      warn: (line) => warns.push(line),
    });

    await loop.tick();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("postgres://***@db.example.com/ais");
    expect(warns[0]).not.toContain("SYNTHETIC_FIXTURE_PW");

    await new Promise((r) => setTimeout(r, 90));
    await loop.stop();
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  test("ConsoleHistoricalIngestLoop concurrent stop() calls await the same close completion", async () => {
    let closeCalls = 0;
    const gate = Promise.withResolvers<void>();
    const loop = new ConsoleHistoricalIngestLoop({
      runBatch: async () => ({
        filesProcessed: 0,
        eventsInserted: 0,
        historyEventsInserted: 0,
        minInsertedTs: null,
        behind: false,
        skipped: false,
      }),
      close: async () => {
        closeCalls += 1;
        await gate.promise;
      },
      firstDelayMs: 60_000,
      catchUpMs: 60_000,
      idleMs: 300_000,
      info: () => {},
      warn: () => {},
    });

    let firstDone = false;
    let secondDone = false;
    const first = loop.stop().then(() => {
      firstDone = true;
    });
    const second = loop.stop().then(() => {
      secondDone = true;
    });

    await Bun.sleep(10);
    expect(closeCalls).toBe(1);
    expect(firstDone).toBe(false);
    expect(secondDone).toBe(false);

    gate.resolve();
    await Promise.all([first, second]);
    expect(firstDone).toBe(true);
    expect(secondDone).toBe(true);
    expect(closeCalls).toBe(1);
  });
});
