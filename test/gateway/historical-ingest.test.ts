import { describe, expect, test } from "bun:test";
import { generateIdentity, identityToRecipient } from "age-encryption";
import {
  canonicalGatewayProvider,
  createHistoricalTranscriptExtractor,
  extractHistoricalHistoryEvents,
  extractHistoricalTranscriptEvents,
  HISTORICAL_INGEST_APP,
  HISTORICAL_TRANSCRIPT_TOOLS,
  isPoolIdentity,
  resolveHistoricalProvider,
  type HistoricalProviderResolution,
} from "../../src/gateway/historical-ingest.ts";
import {
  ARCHIVED_PROJECT_METADATA_VERSION,
  codexCopyProof,
  createLineFeeder,
  HISTORICAL_HISTORY_RECONCILE_VERSION,
  HISTORICAL_INGEST_MAX_LINE_BYTES,
  ingestHistoricalUsageBatch,
} from "../../src/gateway/historical-ingest-pg.ts";
import { runToolsRollupPasses } from "../../src/gateway/serve.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { sealPart, sha256Hex } from "../../src/gateway/transcripts/seal.ts";
import { rollupSource, planRollupRange } from "../../src/gateway/usage-rollup.ts";
import {
  PROJECTS_ROLLUP_INSERT_SQL,
  PROJECTS_ROLLUP_MAX_CHUNKS,
} from "../../src/gateway/projects-rollup-pg.ts";
import { createApp } from "../../src/server/app.ts";
import { buildLedgerProjects } from "../../src/server/gateway-projects.ts";
import { mergeGatewayUsageWithHistory } from "../../src/server/gateway-usage.ts";
import {
  ConsoleHistoricalIngestLoop,
  historicalIngestConfigFromEnv,
  rollupIncompleteProjectZone,
} from "../../src/server/historical-ingest.ts";
import type { GatewayModelUsageView, GatewayUsageHistoryView } from "../../src/gateway/usage-view.ts";
import type { UsageHistoryStored } from "../../src/gateway/types.ts";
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

describe("full host history reconciliation across all providers", () => {
  test("reconciles all providers (claude, codex, kimi, bedrock, grok, zai) strictly before live cutoff with preCoverageShare scaling", () => {
    const gen = "2026-11-10T00:00:00.000Z";
    const rows = [
      // Pre-July Claude daily row (2026-04-20) -> MUST be reconciled, never dropped!
      { source: "host-snapshot-daily", generation: gen, provider: "anthropic", identity: "a1", day: "2026-04-20", model: null, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 10, estCostUsd: 1995.43, firstDay: "2026-04-20", lastDay: "2026-11-01", zone: "UTC", importedAt: gen },
      // Grok daily: pre-cutoff kept, post-cutoff skipped
      { source: "host-snapshot-daily", generation: gen, provider: "xai", identity: "g1", day: "2026-10-15", model: null, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 5, estCostUsd: 42.5, firstDay: "2026-10-15", lastDay: "2026-11-05", zone: "UTC", importedAt: gen },
      { source: "host-snapshot-daily", generation: gen, provider: "xai", identity: "g1", day: "2026-11-02", model: null, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 2, estCostUsd: 20, firstDay: "2026-10-15", lastDay: "2026-11-05", zone: "UTC", importedAt: gen },
      // Grok models row for same identity -> MUST NOT be added when daily rows exist
      { source: "host-snapshot-models", generation: gen, provider: "xai", identity: "g1", day: null, model: "grok-4", inputTokens: 1500, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 7, estCostUsd: 62.5, firstDay: "2026-10-15", lastDay: "2026-11-05", zone: "UTC", importedAt: gen },
      // AWS Bedrock has models only (no daily rows, no live cutoff) -> full cost reconciled
      { source: "host-snapshot-models", generation: gen, provider: "aws-bedrock", identity: "aws-main", day: null, model: "claude-sonnet-4-5", inputTokens: 50_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 20, estCostUsd: 6186.68, firstDay: "2026-05-01", lastDay: "2026-10-20", zone: "UTC", importedAt: gen },
      // Codex models-only account with NO live gateway rows (like codex/personal) -> full cost reconciled
      { source: "host-snapshot-models", generation: gen, provider: "openai", identity: "personal", day: null, model: "gpt-5.2-codex", inputTokens: 200_000, outputTokens: 40_000, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 50, estCostUsd: 26394.96, firstDay: "2026-07-21", lastDay: "2026-10-18", zone: "UTC", importedAt: gen },
      // Z.ai models-only spanning into live coverage (2026-10-01..2026-10-10, live cutoff 2026-10-06 -> 5/10 days = 50% share)
      { source: "host-snapshot-models", generation: gen, provider: "zai", identity: "z1", day: null, model: "glm-5", inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 10, estCostUsd: 100, firstDay: "2026-10-01", lastDay: "2026-10-10", zone: "UTC", importedAt: gen },
    ];

    const cutoffs = new Map<string, string>([
      ["grok\u0000g1", "2026-11-02"],
      ["zai\u0000z1", "2026-10-06"],
    ]);
    const events = extractHistoricalHistoryEvents(rows, cutoffs);

    expect(events).toHaveLength(5);
    expect(events.find((e) => e.provider === "claude")).toMatchObject({
      ts: "2026-04-20T12:00:00.000Z",
      provider: "claude",
      identity: "a1",
      estCostUsd: 1995.43,
      project: null,
      historicalKey: "hh:daily:claude:a1:2026-04-20:",
    });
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
    expect(events.find((e) => e.provider === "codex")).toMatchObject({
      provider: "codex",
      identity: "personal",
      estCostUsd: 26394.96,
      project: null,
      historicalKey: "hh:models:codex:personal:2026-10-18:gpt-5.2-codex",
    });
    const zaiEv = events.find((e) => e.provider === "zai")!;
    expect(zaiEv.estCostUsd).toBeCloseTo(50, 1);
    expect(zaiEv.historicalKey).toBe("hh:models:zai:z1:2026-10-05:glm-5");
  });

  test("subtracts per-identity and pool-identity S3 transcript totals so project attribution stays intact with zero double-counting", () => {
    const gen = "2026-11-10T00:00:00.000Z";
    const rows = [
      // Oct 10: two Claude member accounts totaling $3,000 in host-snapshot-daily
      { source: "host-snapshot-daily", generation: gen, provider: "anthropic", identity: "acct-a", day: "2026-10-10", model: null, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 10, estCostUsd: 2000, firstDay: "2026-10-10", lastDay: "2026-11-01", zone: "UTC", importedAt: gen },
      { source: "host-snapshot-daily", generation: gen, provider: "anthropic", identity: "acct-b", day: "2026-10-10", model: null, inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 5, estCostUsd: 1000, firstDay: "2026-10-10", lastDay: "2026-11-01", zone: "UTC", importedAt: gen },
      // Codex models-only account with $5,000 pre-gateway
      { source: "host-snapshot-models", generation: gen, provider: "openai", identity: "dynacom", day: null, model: "gpt-5.2-codex", inputTokens: 50_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 20, estCostUsd: 5000, firstDay: "2026-04-24", lastDay: "2026-10-31", zone: "UTC", importedAt: gen },
    ];
    // Already-ingested S3 transcripts:
    // - claude/acct-a has $500 on 2026-10-10 (with project label)
    // - claude/swap (pool identity!) has $1,000 on 2026-10-10 (with project label)
    // - codex/dynacom has $1,200 pre-cutoff (with project label)
    const transcriptTotals = [
      { provider: "claude" as const, identity: "acct-a", day: "2026-10-10", inputTokens: 250, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 500 },
      { provider: "claude" as const, identity: "swap", day: "2026-10-10", inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 1000 },
      { provider: "codex" as const, identity: "dynacom", day: "2026-09-15", inputTokens: 12_000, outputTokens: 2_400, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 1200 },
    ];
    const events = extractHistoricalHistoryEvents(rows, new Map([["codex\u0000dynacom", "2026-11-01"]]), { transcriptTotals });

    // Claude residual on 2026-10-10: $3,000 - $500 (acct-a) - $1,000 (swap) = $1,500 exact!
    const claudeResidual = events.filter((e) => e.provider === "claude").reduce((s, e) => s + (e.estCostUsd ?? 0), 0);
    expect(claudeResidual).toBeCloseTo(1500, 6);
    // Total Claude on 2026-10-10 = $500 (acct-a tr) + $1,000 (swap tr) + $1,500 (hh residual) = $3,000!
    expect(claudeResidual + 500 + 1000).toBeCloseTo(3000, 6);

    // Codex residual: $5,000 - $1,200 (tr) = $3,800 exact!
    const codexResidual = events.filter((e) => e.provider === "codex").reduce((s, e) => s + (e.estCostUsd ?? 0), 0);
    expect(codexResidual).toBeCloseTo(3800, 6);
    expect(codexResidual + 1200).toBeCloseTo(5000, 6);

    // Pool identity detection
    expect(isPoolIdentity("swap")).toBe(true);
    expect(isPoolIdentity("pool")).toBe(true);
    expect(isPoolIdentity("codex-pool")).toBe(true);
    expect(isPoolIdentity("agent-pool")).toBe(true);
    expect(isPoolIdentity("personal")).toBe(false);
    expect(isPoolIdentity("dynacom")).toBe(false);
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
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY u.provider, u.identity")) {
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
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY u.provider, u.identity")) {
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
            { provider: "claude", identity: "acct-a", session_key: "sess-pi", first_ts: "2026-10-15T00:00:00.000Z" },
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
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY u.provider, u.identity")) {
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
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY u.provider, u.identity")) {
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

describe("pool-identity live cutoffs, non-ok billable usage, and migration 0057", () => {
  test("ingestHistoricalUsageBatch enforces provider-wide live cutoff on pool identities (claude/swap) and reconciles history residuals after commit", async () => {
    const ageIdentity = await generateIdentity();
    const recipient = await identityToRecipient(ageIdentity);
    const swapText = [
      // Pre-gateway turn on 2026-10-10 -> KEPT with real project attribution
      JSON.stringify({
        timestamp: "2026-10-10T10:00:00.000Z",
        cwd: "/srv/repositories/acme/ergon",
        requestId: "req-swap-pre",
        message: {
          id: "msg-swap-pre",
          model: "claude-sonnet-4-5-20250929",
          usage: { input_tokens: 100_000, output_tokens: 10_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }),
      // Post-gateway turn on 2026-11-05 -> MUST BE SKIPPED because claude went live on 2026-11-03!
      JSON.stringify({
        timestamp: "2026-11-05T10:00:00.000Z",
        cwd: "/srv/repositories/acme/ergon",
        requestId: "req-swap-post",
        message: {
          id: "msg-swap-post",
          model: "claude-sonnet-4-5-20250929",
          usage: { input_tokens: 500_000, output_tokens: 50_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }),
    ].join("\n") + "\n";
    const plain = new TextEncoder().encode(swapText);
    const sealed = await sealPart(plain, recipient);
    const objectKey = "claude/swap/proj/sess-swap/0-end.jsonl.gz.age";
    const objects = {
      get: async (key: string) => (key === objectKey ? sealed.stored : undefined),
    };

    const insertedRows: Array<{ ts: string; provider: string; identity: string; est_cost_usd: number | null; project: string | null; historical_key: string }> = [];
    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY u.provider, u.identity") && !text.includes("historical_key")) {
          // Live gateway has member account acct-a starting 2026-11-03, NEVER identity 'swap'
          return [{ provider: "claude", identity: "acct-a", first_ts: "2026-11-03T00:00:00.000Z" }];
        }
        if (text.includes("historical_key LIKE 'tr:%'")) {
          // Return the already-inserted tr: rows aggregated by (provider, identity, day)
          return insertedRows
            .filter((r) => r.historical_key.startsWith("tr:"))
            .map((r) => ({
              provider: r.provider,
              identity: r.identity,
              day: r.ts.slice(0, 10),
              input_tokens: 100_000,
              output_tokens: 10_000,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              est_cost_usd: r.est_cost_usd ?? 0,
            }));
        }
        if (text.includes("SELECT h.source, max(h.generation)")) {
          return [{ source: "host-snapshot-daily", generation: "2026-11-10T00:00:00.000Z" }];
        }
        if (text.includes("FROM gateway_usage_historical_history_state")) return [];
        if (text.includes("FROM gateway_usage_history h")) {
          return [
            {
              source: "host-snapshot-daily",
              generation: "2026-11-10T00:00:00.000Z",
              provider: "anthropic",
              identity: "acct-a",
              day: "2026-04-20",
              model: null,
              input_tokens: 50_000,
              output_tokens: 5_000,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              messages: 5,
              est_cost_usd: 1000,
              first_day: "2026-04-20",
              last_day: "2026-11-02",
              zone: "UTC",
              imported_at: "2026-11-10T00:00:00.000Z",
            },
            {
              source: "host-snapshot-daily",
              generation: "2026-11-10T00:00:00.000Z",
              provider: "anthropic",
              identity: "acct-a",
              day: "2026-10-10",
              model: null,
              input_tokens: 200_000,
              output_tokens: 20_000,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              messages: 10,
              est_cost_usd: 500,
              first_day: "2026-04-20",
              last_day: "2026-11-02",
              zone: "UTC",
              imported_at: "2026-11-10T00:00:00.000Z",
            },
          ];
        }
        if (text.includes("FROM ais_transcript_file f")) {
          return [{
            id: "303",
            tool: "claude",
            identity: "swap",
            project_key: "-srv-repositories-acme-ergon",
            session_id: "sess-swap",
            generation: 0,
            shipped_bytes: plain.byteLength,
            detected_project: "acme/ergon",
            first_event_at: "2026-10-10T10:00:00.000Z",
          }];
        }
        if (text.includes("FROM gateway_usage_projects_daily")) return [];
        if (text.includes("session_key = ANY")) return [];
        if (text.includes("FROM ais_transcript_part")) {
          return [{
            file_id: "303",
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
        if (text.includes("INSERT INTO gateway_usage_history_repairs")) return [{ id: "1" }];
        if (text.includes("INSERT INTO gateway_usage ")) {
          const rows = values[0] as typeof insertedRows;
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
    expect(res.eventsInserted).toBe(1); // Only the 2026-10-10 turn; 2026-11-05 post-cutoff swap turn skipped!
    expect(res.historyEventsInserted).toBe(2); // 2026-04-20 full + 2026-10-10 residual after subtracting swap
    expect(res.minInsertedTs).toBe("2026-04-20T12:00:00.000Z");

    const totalCost = insertedRows.reduce((s, r) => s + (r.est_cost_usd ?? 0), 0);
    // Exact sum of host history: $1,000 (Apr 20) + $500 (Oct 10) = $1,500 with zero double-counting!
    expect(totalCost).toBeCloseTo(1500, 4);
    expect(insertedRows.some((r) => r.ts.startsWith("2026-11-05"))).toBe(false);
    expect(insertedRows.some((r) => r.project === "acme/ergon")).toBe(true);
  });

  test("projects rollup includes non-ok requests with billable tokens/cost while excluding zero-token rejections", async () => {
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("status = 'ok' OR input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR COALESCE(est_cost_usd, 0) > 0");
    const store = new MemoryGatewayStore();
    await store.appendUsage([
      {
        ts: "2026-12-06T10:00:00.000Z",
        app: "agents-codex",
        provider: "codex",
        identity: "dynacom",
        model: "gpt-5.2-codex",
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estCostUsd: 50,
        status: "ok",
        httpStatus: 200,
        latencyMs: 500,
        streamed: true,
        project: "acme/ergon",
      },
      // Codex stream_error that already consumed tokens and cost -> MUST be included!
      {
        ts: "2026-12-06T11:00:00.000Z",
        app: "agents-codex",
        provider: "codex",
        identity: "dynacom",
        model: "gpt-5.2-codex",
        inputTokens: 2000,
        outputTokens: 400,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estCostUsd: 100,
        status: "stream_error",
        httpStatus: 200,
        latencyMs: 1200,
        streamed: true,
        project: "acme/ergon",
      },
      // 429 rejection with zero tokens and no cost -> excluded
      {
        ts: "2026-12-06T12:00:00.000Z",
        app: "agents-codex",
        provider: "codex",
        identity: "dynacom",
        model: "gpt-5.2-codex",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        status: "rejected",
        httpStatus: 429,
        latencyMs: 5,
        streamed: false,
      },
    ]);
    const proj = await store.usageProjectsDaily({ from: "2026-12-01" }, "UTC");
    expect(proj?.rows).toHaveLength(1);
    expect(proj?.rows[0]).toMatchObject({
      provider: "codex",
      identity: "dynacom",
      project: "acme/ergon",
      requests: 2,
      estCostUsd: 150,
    });
  });

  test("migration 0057 cleans post-cutoff pool transcript rows, resets history state, and rewinds projects state", async () => {
    const sql = await Bun.file(new URL("../../src/gateway/migrations/0057_usage_historical_full_gap_reconcile.sql", import.meta.url)).text();
    expect(sql).toContain("UPDATE gateway_usage g SET historical_active = false");
    expect(sql).toContain("lower(g.identity) IN ('swap', 'pool') OR lower(g.identity) LIKE '%-pool'");
    expect(sql).toContain("DELETE FROM gateway_usage_historical_file_state");
    expect(sql).toContain("DELETE FROM gateway_usage_historical_history_state");
    expect(sql).toContain("UPDATE gateway_usage_projects_state");
    expect(sql).toContain("complete = false");
  });

  test("multi-batch ingest invalidates history state in commit tx, defers reconcile while behind, and retries after lock contention", async () => {
    const ageIdentity = await generateIdentity();
    const recipient = await identityToRecipient(ageIdentity);
    const file1Text = JSON.stringify({
      timestamp: "2026-10-10T10:00:00.000Z",
      cwd: "/srv/repositories/acme/ergon",
      requestId: "req-batch-1",
      message: {
        id: "msg-batch-1",
        model: "claude-sonnet-4-5-20250929",
        usage: { input_tokens: 100_000, output_tokens: 10_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }) + "\n";
    const plain1 = new TextEncoder().encode(file1Text);
    const sealed1 = await sealPart(plain1, recipient);
    const objectKey1 = "claude/acct-a/proj/sess-b1/0-end.jsonl.gz.age";
    const objects = {
      get: async (key: string) => (key === objectKey1 ? sealed1.stored : undefined),
    };

    const doneFiles = new Set<string>();
    const historyState = new Map<string, { generation: string; reconcileVersion: number }>([
      ["host-snapshot-daily", { generation: "2026-11-10T00:00:00.000Z", reconcileVersion: HISTORICAL_HISTORY_RECONCILE_VERSION }],
    ]);
    const historyRows: Array<{ ts: string; provider: string; identity: string; est_cost_usd: number | null; historical_key: string }> = [];
    const trRows: Array<{ ts: string; provider: string; identity: string; est_cost_usd: number | null; historical_key: string }> = [];
    let historyStateInvalidatedInTx = false;
    let inTx = false;
    let failHistoryLockOnce = true;
    let lockCalls = 0;

    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY u.provider, u.identity") && !text.includes("historical_key")) {
          return [{ provider: "claude", identity: "acct-a", first_ts: "2026-11-03T00:00:00.000Z" }];
        }
        if (text.includes("historical_key LIKE 'tr:%'")) {
          return trRows.map((r) => ({
            provider: r.provider,
            identity: r.identity,
            day: r.ts.slice(0, 10),
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            est_cost_usd: r.est_cost_usd ?? 0,
          }));
        }
        if (text.includes("SELECT h.source, max(h.generation)")) {
          return [{ source: "host-snapshot-daily", generation: "2026-11-10T00:00:00.000Z" }];
        }
        if (text.includes("SELECT source, generation, reconcile_version, bedrock_registry_fingerprint, input_watermark")) {
          return [...historyState.entries()].map(([source, entry]) => ({
            source,
            generation: entry.generation,
            reconcile_version: entry.reconcileVersion,
            input_watermark: undefined,
          }));
        }
        if (text.includes("UPDATE gateway_usage_historical_history_state SET reconcile_version = 0")) {
          if (inTx) historyStateInvalidatedInTx = true;
          for (const entry of historyState.values()) entry.reconcileVersion = 0;
          return [];
        }
        if (text.includes("INSERT INTO gateway_usage_historical_history_state")) {
          historyState.set(String(values[0]), {
            generation: String(values[1]),
            reconcileVersion: Number(values[2]),
          });
          return [];
        }
        if (text.includes("FROM gateway_usage_history h")) {
          return [
            {
              source: "host-snapshot-daily",
              generation: "2026-11-10T00:00:00.000Z",
              provider: "anthropic",
              identity: "acct-a",
              day: "2026-10-10",
              model: null,
              input_tokens: 200_000,
              output_tokens: 20_000,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              messages: 10,
              est_cost_usd: 500,
              first_day: "2026-10-10",
              last_day: "2026-10-10",
              zone: "UTC",
              imported_at: "2026-11-10T00:00:00.000Z",
            },
          ];
        }
        if (text.includes("FROM ais_transcript_file f")) {
          const all = [
            {
              id: "501",
              tool: "claude",
              identity: "acct-a",
              project_key: "-srv-repositories-acme-ergon",
              session_id: "sess-b1",
              generation: 0,
              shipped_bytes: plain1.byteLength,
              detected_project: "acme/ergon",
              first_event_at: "2026-10-10T10:00:00.000Z",
            },
            {
              id: "502",
              tool: "claude",
              identity: "acct-a",
              project_key: "-srv-repositories-acme-ergon",
              session_id: "sess-b2-post",
              generation: 0,
              shipped_bytes: 256,
              detected_project: "acme/ergon",
              first_event_at: "2026-11-10T10:00:00.000Z",
            },
          ];
          return all.filter((f) => !doneFiles.has(f.id));
        }
        if (text.includes("FROM gateway_usage_projects_daily")) return [];
        if (text.includes("session_key = ANY")) return [];
        if (text.includes("FROM ais_transcript_part")) {
          return [{
            file_id: "501",
            start_offset: 0,
            end_offset: plain1.byteLength,
            plain_bytes: plain1.byteLength,
            object_bytes: sealed1.stored.byteLength,
            sha256: sha256Hex(plain1),
            stored_sha256: sealed1.storedSha256,
            encrypted: true,
            object_key: objectKey1,
          }];
        }
        if (text.includes("pg_try_advisory_xact_lock")) {
          lockCalls += 1;
          // Lock 1: Batch 1 commit; Lock 2: Batch 2 commit; Lock 3: Batch 2 reconcileHistoryPass -> contend once!
          if (lockCalls === 3 && failHistoryLockOnce) {
            failHistoryLockOnce = false;
            return [{ got: false }];
          }
          return [{ got: true }];
        }
        if (text.includes("INSERT INTO gateway_usage_historical_file_state")) {
          doneFiles.add(String(values[0]));
          return [];
        }
        if (text.includes("INSERT INTO gateway_usage_history_repairs")) return [{ id: "1" }];
        if (text.includes("INSERT INTO gateway_usage ")) {
          const rows = values[0] as Array<{ ts: string; provider: string; identity: string; est_cost_usd: number | null; historical_key: string }>;
          for (const r of rows) {
            if (r.historical_key.startsWith("tr:")) trRows.push(r);
            else historyRows.push(r);
          }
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
          begin: async <T,>(cb: (tx: SQL) => Promise<T>): Promise<T> => {
            inTx = true;
            try {
              return await cb(fn as unknown as SQL);
            } finally {
              inTx = false;
            }
          },
        },
      );
      return fn as unknown as SQL;
    };

    const sql = makeSql();

    // Batch 1 inserts tr: for file 501 and invalidates history state without discarding it.
    const batch1 = await ingestHistoricalUsageBatch(sql, { maxFiles: 1, archive: { objects, ageIdentity } });
    expect(batch1.filesProcessed).toBe(1);
    expect(batch1.eventsInserted).toBe(1);
    expect(batch1.historyEventsInserted).toBe(0);
    expect(batch1.behind).toBe(true);
    expect(historyStateInvalidatedInTx).toBe(true);
    expect(historyState.get("host-snapshot-daily")?.reconcileVersion).toBe(0);
    expect(historyRows).toHaveLength(0);

    // Batch 2 (final file 502 is post-cutoff so eventsInserted=0): runs reconcileHistoryPass, hits lock contention, leaves state dirty.
    const batch2 = await ingestHistoricalUsageBatch(sql, { maxFiles: 1, archive: { objects, ageIdentity } });
    expect(batch2.filesProcessed).toBe(1);
    expect(batch2.eventsInserted).toBe(0);
    expect(batch2.historyEventsInserted).toBe(0);
    expect(batch2.behind).toBe(true);
    expect(historyState.get("host-snapshot-daily")?.reconcileVersion).toBe(0);

    // Batch 3 (retry with no remaining files): reconciles hh: against complete tr: set and restores history state.
    const batch3 = await ingestHistoricalUsageBatch(sql, { maxFiles: 1, archive: { objects, ageIdentity } });
    expect(batch3.filesProcessed).toBe(0);
    expect(batch3.eventsInserted).toBe(0);
    expect(batch3.historyEventsInserted).toBe(1);
    expect(batch3.behind).toBe(false);
    expect(historyState.get("host-snapshot-daily")).toEqual({
      generation: "2026-11-10T00:00:00.000Z",
      reconcileVersion: HISTORICAL_HISTORY_RECONCILE_VERSION,
    });

    const totalCost = [...trRows, ...historyRows].reduce((s, r) => s + (r.est_cost_usd ?? 0), 0);
    expect(totalCost).toBeCloseTo(500, 4);
  });

  test("extractHistoricalHistoryEvents deducts pre-cutoff pool tr: totals proportionally across host-snapshot-models when no daily rows exist", () => {
    const historyRows: UsageHistoryStored[] = [
      {
        source: "host-snapshot-models",
        generation: "2026-11-10T00:00:00.000Z",
        provider: "anthropic",
        identity: "acct-a",
        day: null,
        model: "claude-sonnet-4-5-20250929",
        inputTokens: 300_000,
        outputTokens: 30_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messages: 30,
        estCostUsd: 300,
        firstDay: "2026-09-01",
        lastDay: "2026-10-31",
        zone: "UTC",
        importedAt: "2026-11-10T00:00:00.000Z",
      },
      {
        source: "host-snapshot-models",
        generation: "2026-11-10T00:00:00.000Z",
        provider: "anthropic",
        identity: "acct-b",
        day: null,
        model: "claude-sonnet-4-5-20250929",
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messages: 10,
        estCostUsd: 100,
        firstDay: "2026-09-01",
        lastDay: "2026-10-31",
        zone: "UTC",
        importedAt: "2026-11-10T00:00:00.000Z",
      },
    ];

    const liveFirstDayByKey = new Map<string, string>([
      ["claude\u0000acct-a", "2026-11-03"],
      ["claude\u0000acct-b", "2026-11-03"],
    ]);

    const events = extractHistoricalHistoryEvents(historyRows, liveFirstDayByKey, {
      transcriptTotals: [
        // Pre-cutoff pool transcript on a day with no daily rows -> deducted proportionally across hh:models:
        {
          provider: "claude",
          identity: "swap",
          day: "2026-10-10",
          inputTokens: 100_000,
          outputTokens: 10_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          estCostUsd: 100,
        },
        // Post-cutoff pool transcript -> must NOT be deducted from pre-cutoff hh:models:
        {
          provider: "claude",
          identity: "swap",
          day: "2026-11-05",
          inputTokens: 500_000,
          outputTokens: 50_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          estCostUsd: 500,
        },
      ],
    });

    expect(events).toHaveLength(2);
    const byId = new Map(events.map((e) => [e.identity, e]));
    expect(byId.get("acct-a")!.estCostUsd).toBeCloseTo(225, 4);
    expect(byId.get("acct-a")!.inputTokens).toBe(225_000);
    expect(byId.get("acct-b")!.estCostUsd).toBeCloseTo(75, 4);
    expect(byId.get("acct-b")!.inputTokens).toBe(75_000);
    // Pool tr: ($100) + hh:models: residuals ($225 + $75) === $400 exact total.
    expect(events.reduce((s, e) => s + (e.estCostUsd ?? 0), 0) + 100).toBeCloseTo(400, 4);
  });

  test("extractHistoricalHistoryEvents deducts pool tr: once per day (daily rows when present, models residuals only on days without daily rows)", () => {
    const historyRows: UsageHistoryStored[] = [
      {
        source: "host-snapshot-daily",
        generation: "2026-11-10T00:00:00.000Z",
        provider: "anthropic",
        identity: "acct-daily",
        day: "2026-10-09",
        model: null,
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messages: 5,
        estCostUsd: 200,
        firstDay: "2026-10-09",
        lastDay: "2026-10-09",
        zone: "UTC",
        importedAt: "2026-11-10T00:00:00.000Z",
      },
      {
        source: "host-snapshot-models",
        generation: "2026-11-10T00:00:00.000Z",
        provider: "anthropic",
        identity: "acct-models",
        day: null,
        model: "claude-sonnet-4-5-20250929",
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messages: 5,
        estCostUsd: 300,
        firstDay: "2026-10-01",
        lastDay: "2026-10-31",
        zone: "UTC",
        importedAt: "2026-11-10T00:00:00.000Z",
      },
    ];

    const liveFirstDayByKey = new Map<string, string>([
      ["claude\u0000acct-daily", "2026-11-03"],
      ["claude\u0000acct-models", "2026-11-03"],
    ]);

    const events = extractHistoricalHistoryEvents(historyRows, liveFirstDayByKey, {
      transcriptTotals: [
        // Day 2026-10-09 has daily rows -> deducted from daily ONLY
        { provider: "claude", identity: "swap", day: "2026-10-09", inputTokens: 25_000, outputTokens: 2_500, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 50 },
        // Day 2026-10-10 has NO daily rows -> deducted from models residual
        { provider: "claude", identity: "swap", day: "2026-10-10", inputTokens: 40_000, outputTokens: 4_000, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 120 },
      ],
    });

    const dailyEv = events.find((e) => e.historicalKey.startsWith("hh:daily:"))!;
    const modelsEv = events.find((e) => e.historicalKey.startsWith("hh:models:"))!;
    expect(dailyEv.estCostUsd).toBeCloseTo(150, 4); // 200 - 50
    expect(modelsEv.estCostUsd).toBeCloseTo(180, 4); // 300 - 120 (NOT 300 - 170)
  });

  test("post-cutoff pool files advance file_state with post_cutoff marker, bulk-sweep backlog, never re-select on shipped_bytes growth, and let behind reach false so reconcileHistoryPass runs back to 2026-04-20", async () => {
    const ageIdentity = await generateIdentity();
    const recipient = await identityToRecipient(ageIdentity);
    const preSwapText = JSON.stringify({
      timestamp: "2026-10-10T10:00:00.000Z",
      cwd: "/srv/repositories/acme/ergon",
      requestId: "req-swap-pre-loop",
      message: {
        id: "msg-swap-pre-loop",
        model: "claude-sonnet-4-5-20250929",
        usage: { input_tokens: 100_000, output_tokens: 10_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }) + "\n";
    const plainPre = new TextEncoder().encode(preSwapText);
    const sealedPre = await sealPart(plainPre, recipient);
    const preObjectKey = "claude/swap/proj/sess-pre/0-end.jsonl.gz.age";
    let s3Gets = 0;
    const objects = {
      get: async (key: string) => {
        s3Gets += 1;
        return key === preObjectKey ? sealedPre.stored : undefined;
      },
    };

    const transcriptFiles = [
      {
        id: "601",
        tool: "claude",
        identity: "swap",
        project_key: "-srv-repositories-acme-ergon",
        session_id: "sess-pre",
        generation: 0,
        shipped_bytes: plainPre.byteLength,
        detected_project: "acme/ergon",
        first_event_at: "2026-10-10T10:00:00.000Z",
      },
      {
        id: "602",
        tool: "claude",
        identity: "swap",
        project_key: "-srv-repositories-acme-ergon",
        session_id: "sess-post-1",
        generation: 0,
        shipped_bytes: 1024,
        detected_project: "acme/ergon",
        first_event_at: "2026-11-10T10:00:00.000Z",
      },
      {
        id: "603",
        tool: "claude",
        identity: "pool",
        project_key: "-srv-repositories-acme-ergon",
        session_id: "sess-post-2",
        generation: 0,
        shipped_bytes: 2048,
        detected_project: "acme/ergon",
        first_event_at: "2026-11-11T10:00:00.000Z",
      },
      {
        id: "604",
        tool: "claude",
        identity: "work-pool",
        project_key: "-srv-repositories-acme-ergon",
        session_id: "sess-post-3",
        generation: 0,
        shipped_bytes: 4096,
        detected_project: "acme/ergon",
        first_event_at: "2026-11-12T10:00:00.000Z",
      },
    ];

    const fileState = new Map<string, { generation: number; shipped_bytes: number; status: string; error: string | null }>();
    const historyState = new Map<string, { generation: string; reconcileVersion: number }>();
    const trRows: Array<{ ts: string; provider: string; identity: string; est_cost_usd: number | null; historical_key: string }> = [];
    const historyRows: Array<{ ts: string; provider: string; identity: string; est_cost_usd: number | null; historical_key: string }> = [];
    let bulkUpsertCalls = 0;
    let candidateQueryVerified = false;
    const selectedIdsPerBatch: string[][] = [];

    const isPending = (f: (typeof transcriptFiles)[number]): boolean => {
      const s = fileState.get(f.id);
      if (!s) return true;
      if (s.generation !== f.generation) return true;
      if (s.shipped_bytes !== f.shipped_bytes && (s.error ?? "") !== "post_cutoff") return true;
      return false;
    };

    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY u.provider, u.identity") && !text.includes("historical_key")) {
          return [{ provider: "claude", identity: "acct-a", first_ts: "2026-11-03T00:00:00.000Z" }];
        }
        if (text.includes("WITH direct_cutoffs AS") && text.includes("INSERT INTO gateway_usage_historical_file_state")) {
          bulkUpsertCalls += 1;
          expect(text).toContain("COALESCE(s.error, '') <> 'post_cutoff'");
          const poolTools = (values[3] as string[] | null) ?? [];
          const poolCutoffs = (values[4] as string[] | null) ?? [];
          const cutoffByTool = new Map(poolTools.map((t, i) => [t, Date.parse(poolCutoffs[i]!)]));
          let count = 0;
          for (const f of transcriptFiles) {
            if (!isPending(f)) continue;
            const lowerId = f.identity.trim().toLowerCase();
            const isPool = lowerId === "swap" || lowerId === "pool" || lowerId.endsWith("-pool");
            const cutoff = isPool ? cutoffByTool.get(f.tool) : undefined;
            if (cutoff !== undefined && Date.parse(f.first_event_at) >= cutoff) {
              fileState.set(f.id, { generation: f.generation, shipped_bytes: f.shipped_bytes, status: "done", error: "post_cutoff" });
              count += 1;
            }
          }
          return [{ count }];
        }
        if (text.includes("FROM ais_transcript_file f")) {
          if (text.includes("FOR SHARE OF f")) {
            const ids = values[0] as string[];
            return transcriptFiles.filter((file) => ids.includes(file.id));
          }
          if (text.includes("COALESCE(s.error, '') <> 'post_cutoff'")) candidateQueryVerified = true;
          const limit = Number(values[values.length - 1] ?? 41);
          const selected = transcriptFiles.filter(isPending).slice(0, limit);
          selectedIdsPerBatch.push(selected.map((f) => f.id));
          return selected;
        }
        if (text.includes("FROM gateway_usage_projects_daily")) return [];
        if (text.includes("session_key = ANY")) return [];
        if (text.includes("FROM ais_transcript_part")) {
          return [{
            file_id: "601",
            start_offset: 0,
            end_offset: plainPre.byteLength,
            plain_bytes: plainPre.byteLength,
            object_bytes: sealedPre.stored.byteLength,
            sha256: sha256Hex(plainPre),
            stored_sha256: sealedPre.storedSha256,
            encrypted: true,
            object_key: preObjectKey,
          }];
        }
        if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
        if (text.includes("INSERT INTO gateway_usage_historical_file_state")) {
          fileState.set(String(values[0]), {
            generation: Number(values[1]),
            shipped_bytes: Number(values[2]),
            status: String(values[5]),
            error: values[6] === null ? null : String(values[6]),
          });
          return [];
        }
        if (text.includes("UPDATE gateway_usage_historical_history_state SET reconcile_version = 0")) {
          for (const entry of historyState.values()) entry.reconcileVersion = 0;
          return [];
        }
        if (text.includes("SELECT source, generation, reconcile_version, bedrock_registry_fingerprint, input_watermark")) {
          return [...historyState.entries()].map(([source, entry]) => ({
            source,
            generation: entry.generation,
            reconcile_version: entry.reconcileVersion,
            input_watermark: undefined,
          }));
        }
        if (text.includes("INSERT INTO gateway_usage_historical_history_state")) {
          historyState.set(String(values[0]), {
            generation: String(values[1]),
            reconcileVersion: Number(values[2]),
          });
          return [];
        }
        if (text.includes("SELECT h.source, max(h.generation)")) {
          return [{ source: "host-snapshot-daily", generation: "2026-11-10T00:00:00.000Z" }];
        }
        if (text.includes("FROM gateway_usage_history h")) {
          return [
            {
              source: "host-snapshot-daily",
              generation: "2026-11-10T00:00:00.000Z",
              provider: "anthropic",
              identity: "acct-a",
              day: "2026-04-20",
              model: null,
              input_tokens: 50_000,
              output_tokens: 5_000,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              messages: 5,
              est_cost_usd: 1000,
              first_day: "2026-04-20",
              last_day: "2026-11-02",
              zone: "UTC",
              imported_at: "2026-11-10T00:00:00.000Z",
            },
            {
              source: "host-snapshot-daily",
              generation: "2026-11-10T00:00:00.000Z",
              provider: "anthropic",
              identity: "acct-a",
              day: "2026-10-10",
              model: null,
              input_tokens: 200_000,
              output_tokens: 20_000,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              messages: 10,
              est_cost_usd: 500,
              first_day: "2026-04-20",
              last_day: "2026-11-02",
              zone: "UTC",
              imported_at: "2026-11-10T00:00:00.000Z",
            },
          ];
        }
        if (text.includes("historical_key LIKE 'tr:%'")) {
          return trRows.map((r) => ({
            provider: r.provider,
            identity: r.identity,
            day: r.ts.slice(0, 10),
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            est_cost_usd: r.est_cost_usd ?? 0,
          }));
        }
        if (text.includes("INSERT INTO gateway_usage_history_repairs")) return [{ id: "1" }];
        if (text.includes("INSERT INTO gateway_usage ")) {
          const rows = values[0] as Array<{ ts: string; provider: string; identity: string; est_cost_usd: number | null; historical_key: string }>;
          for (const r of rows) {
            if (r.historical_key.startsWith("tr:")) trRows.push(r);
            else historyRows.push(r);
          }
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

    const sql = makeSql();

    // Batch 1 (maxFiles: 2): processes pre-cutoff 601 + post-cutoff 602, then bulk-sweeps post-cutoff 603 & 604.
    const batch1 = await ingestHistoricalUsageBatch(sql, { maxFiles: 2, archive: { objects, ageIdentity } });
    expect(candidateQueryVerified).toBe(true);
    expect(batch1.eventsInserted).toBe(1);
    expect(batch1.filesProcessed).toBe(4); // 2 in batch + 2 bulk-swept post-cutoff pool files
    expect(batch1.historyEventsInserted).toBe(0);
    expect(batch1.behind).toBe(true);
    expect(bulkUpsertCalls).toBe(1);
    expect(s3Gets).toBe(1); // Only pre-cutoff file 601 read from S3
    expect(fileState.get("601")?.error).toBeNull();
    expect(fileState.get("602")?.error).toBe("post_cutoff");
    expect(fileState.get("603")?.error).toBe("post_cutoff");
    expect(fileState.get("604")?.error).toBe("post_cutoff");

    // Simulate live post-cutoff pool sessions appending new shipped_bytes before Batch 2.
    transcriptFiles[1]!.shipped_bytes += 8192;
    transcriptFiles[2]!.shipped_bytes += 16384;

    // Batch 2: none of the post-cutoff pool files are re-selected, behind becomes false, and reconcileHistoryPass runs back to 2026-04-20.
    const batch2 = await ingestHistoricalUsageBatch(sql, { maxFiles: 2, archive: { objects, ageIdentity } });
    expect(selectedIdsPerBatch[1]).toEqual([]);
    expect(batch2.filesProcessed).toBe(0);
    expect(batch2.eventsInserted).toBe(0);
    expect(batch2.behind).toBe(false);
    expect(batch2.historyEventsInserted).toBe(2);
    expect(batch2.minInsertedTs).toBe("2026-04-20T12:00:00.000Z");
    expect(historyRows.some((r) => r.ts.startsWith("2026-04-20"))).toBe(true);
    const totalCost = [...trRows, ...historyRows].reduce((s, r) => s + (r.est_cost_usd ?? 0), 0);
    expect(totalCost).toBeCloseTo(1500, 4);
  });

  test("reconcileHistoryPass re-runs pre-July full-provider ingestion when history state has latest generation at reconcile_version=1", async () => {
    // Reproduces the rolling-update race where an older pod (reconcile_version=1) wrote the latest
    // generation into gateway_usage_historical_history_state right after migration 0057 ran, leaving
    // only HISTORY_ONLY_PROVIDERS ingested and skipping pre-July claude, codex, and kimi history.
    const latestGen = "2026-11-10T00:00:00.000Z";
    const historyState = new Map<string, { generation: string; reconcileVersion: number }>([
      ["host-snapshot-daily", { generation: latestGen, reconcileVersion: 1 }],
      ["host-snapshot-models", { generation: latestGen, reconcileVersion: 1 }],
    ]);
    const historyRows: Array<{
      ts: string;
      provider: string;
      identity: string;
      est_cost_usd: number | null;
      historical_key: string;
    }> = [
      {
        ts: "2026-07-13T12:00:00.000Z",
        provider: "grok",
        identity: "acct-a",
        est_cost_usd: 100,
        historical_key: "hh:daily:grok:acct-a:2026-07-13:",
      },
    ];
    let rewoundMinTs: string | null = null;
    let reconcileExecutions = 0;

    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        if (text.includes("FROM ais_transcript_file f")) return [];
        if (text.includes("SELECT h.source, max(h.generation)")) {
          return [
            { source: "host-snapshot-daily", generation: latestGen },
            { source: "host-snapshot-models", generation: latestGen },
          ];
        }
        if (text.includes("SELECT source, generation, reconcile_version, bedrock_registry_fingerprint, input_watermark")) {
          return [...historyState.entries()].map(([source, entry]) => ({
            source,
            generation: entry.generation,
            reconcile_version: entry.reconcileVersion,
            input_watermark: undefined,
          }));
        }
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY u.provider, u.identity") && !text.includes("historical_key")) {
          return [
            { provider: "claude", identity: "acct-a", first_ts: "2026-11-02T00:00:00.000Z" },
            { provider: "codex", identity: "acct-a", first_ts: "2026-11-03T00:00:00.000Z" },
            { provider: "kimi", identity: "acct-a", first_ts: "2026-11-02T00:00:00.000Z" },
            { provider: "grok", identity: "acct-a", first_ts: "2026-11-11T00:00:00.000Z" },
          ];
        }
        if (text.includes("FROM gateway_usage_history h")) {
          reconcileExecutions += 1;
          return [
            {
              source: "host-snapshot-daily",
              generation: latestGen,
              provider: "anthropic",
              identity: "acct-a",
              day: "2026-04-20",
              model: null,
              input_tokens: 100_000,
              output_tokens: 10_000,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              messages: 12,
              est_cost_usd: 1250,
              first_day: "2026-04-20",
              last_day: "2026-11-01",
              zone: "Asia/Bangkok",
              imported_at: latestGen,
            },
            {
              source: "host-snapshot-models",
              generation: latestGen,
              provider: "openai",
              identity: "acct-a",
              day: null,
              model: "gpt-5.6-sol",
              input_tokens: 500_000,
              output_tokens: 50_000,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              messages: 40,
              est_cost_usd: 4200,
              first_day: "2026-04-24",
              last_day: "2026-04-24",
              zone: "Asia/Bangkok",
              imported_at: latestGen,
            },
            {
              source: "host-snapshot-daily",
              generation: latestGen,
              provider: "kimi",
              identity: "acct-a",
              day: "2026-04-24",
              model: null,
              input_tokens: 80_000,
              output_tokens: 8_000,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              messages: 6,
              est_cost_usd: 320,
              first_day: "2026-04-24",
              last_day: "2026-11-01",
              zone: "Asia/Bangkok",
              imported_at: latestGen,
            },
            {
              source: "host-snapshot-daily",
              generation: latestGen,
              provider: "xai",
              identity: "acct-a",
              day: "2026-07-13",
              model: null,
              input_tokens: 20_000,
              output_tokens: 2_000,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              messages: 2,
              est_cost_usd: 100,
              first_day: "2026-07-13",
              last_day: "2026-11-10",
              zone: "Asia/Bangkok",
              imported_at: latestGen,
            },
          ];
        }
        if (text.includes("historical_key LIKE 'tr:%'")) return [];
        if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
        if (text.includes("g.ts::text AS stamp")) {
          const grok = historyRows.find((r) => r.provider === "grok")!;
          return [{ ...grok, ts: new Date(grok.ts), model: null, client: "host-history", session_key: null, project: null,
            input_tokens: "20000", output_tokens: "2000", cache_read_tokens: "0", cache_write_tokens: "0", historical_active: true }];
        }
        if (text.includes("INSERT INTO gateway_usage_history_repairs")) return [{ id: "1" }];
        if (text.includes("INSERT INTO gateway_usage ")) {
          const rows = values[0] as typeof historyRows;
          historyRows.push(...rows);
          return rows.map(() => ({ ok: 1 }));
        }
        if (text.includes("UPDATE gateway_usage_projects_state")) {
          rewoundMinTs = String(values[0]);
          return [];
        }
        if (text.includes("INSERT INTO gateway_usage_historical_history_state")) {
          historyState.set(String(values[0]), {
            generation: String(values[1]),
            reconcileVersion: Number(values[2]),
          });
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

    const sql = makeSql();
    const first = await ingestHistoricalUsageBatch(sql);
    expect(first.behind).toBe(false);
    expect(first.skipped).toBe(false);
    expect(first.historyEventsInserted).toBe(3);
    expect(first.minInsertedTs).toBe("2026-04-20T12:00:00.000Z");
    expect(rewoundMinTs as string | null).toBe("2026-04-20T12:00:00.000Z");
    expect(reconcileExecutions).toBe(1);
    expect(historyRows.map((r) => `${r.provider}:${r.ts.slice(0, 10)}`).sort()).toEqual([
      "claude:2026-04-20",
      "codex:2026-04-24",
      "grok:2026-07-13",
      "kimi:2026-04-24",
    ]);
    expect(historyState.get("host-snapshot-daily")?.reconcileVersion).toBe(HISTORICAL_HISTORY_RECONCILE_VERSION);
    expect(historyState.get("host-snapshot-models")?.reconcileVersion).toBe(HISTORICAL_HISTORY_RECONCILE_VERSION);

    // Next tick is a clean no-op once reconcile_version matches HISTORICAL_HISTORY_RECONCILE_VERSION.
    const second = await ingestHistoricalUsageBatch(sql);
    expect(second.historyEventsInserted).toBe(0);
    expect(second.behind).toBe(false);
    expect(reconcileExecutions).toBe(1);
  });

  test("extractHistoricalHistoryEvents falls back to host-snapshot-models when host-snapshot-daily carries zero cost", () => {
    const rows: UsageHistoryStored[] = [
      {
        source: "host-snapshot-daily",
        generation: "2026-11-10T00:00:00.000Z",
        provider: "openai",
        identity: "acct-a",
        day: "2026-05-01",
        model: null,
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messages: 1,
        estCostUsd: 0,
        firstDay: "2026-05-01",
        lastDay: "2026-05-01",
        zone: "UTC",
        importedAt: "2026-11-10T00:00:00.000Z",
      },
      {
        source: "host-snapshot-models",
        generation: "2026-11-10T00:00:00.000Z",
        provider: "openai",
        identity: "acct-a",
        day: null,
        model: "gpt-5.6-sol",
        inputTokens: 500_000,
        outputTokens: 50_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messages: 20,
        estCostUsd: 2500,
        firstDay: "2026-04-24",
        lastDay: "2026-06-30",
        zone: "UTC",
        importedAt: "2026-11-10T00:00:00.000Z",
      },
    ];
    const events = extractHistoricalHistoryEvents(rows, new Map([["codex\u0000acct-a", "2026-11-03"]]));
    expect(events).toHaveLength(1);
    expect(events[0]!.historicalKey).toStartWith("hh:models:codex:acct-a:2026-06-30:");
    expect(events[0]!.estCostUsd).toBeCloseTo(2500, 4);
  });

  test("migration 0058 adds reconcile_version default 1 without deleting existing state rows", async () => {
    const sql = await Bun.file(
      new URL("../../src/gateway/migrations/0058_usage_historical_reconcile_version.sql", import.meta.url),
    ).text();
    expect(sql).toContain("ALTER TABLE gateway_usage_historical_history_state");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS reconcile_version integer NOT NULL DEFAULT 1");
    expect(sql).not.toContain("DELETE FROM gateway_usage_historical_history_state");
  });

  test("loadTranscriptCoverage uses positional GROUP BY without duplicate bound timezone parameters", async () => {
    const latestGen = "2026-11-10T00:00:00.000Z";
    const capturedCoverageQueries: Array<{ sql: string; values: unknown[] }> = [];

    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        if (text.includes("SELECT h.source, max(h.generation)")) {
          return [{ source: "host-snapshot-daily", generation: latestGen }];
        }
        if (text.includes("SELECT source, generation, reconcile_version, bedrock_registry_fingerprint, input_watermark")) {
          return [];
        }
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY u.provider, u.identity") && !text.includes("historical_key")) {
          return [{ provider: "claude", identity: "acct-a", first_ts: "2026-11-02T00:00:00.000Z" }];
        }
        if (text.includes("FROM gateway_usage_history h")) {
          return [
            {
              source: "host-snapshot-daily",
              generation: latestGen,
              provider: "anthropic",
              identity: "acct-a",
              day: "2026-04-20",
              model: null,
              input_tokens: 100_000,
              output_tokens: 10_000,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              messages: 12,
              est_cost_usd: 1250,
              first_day: "2026-04-20",
              last_day: "2026-11-01",
              zone: "Asia/Bangkok",
              imported_at: latestGen,
            },
          ];
        }
        if (text.includes("historical_key LIKE 'tr:%'") && !text.includes("provider = 'codex'")) {
          capturedCoverageQueries.push({ sql: text, values });
          return [];
        }
        if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
        if (text.includes("INSERT INTO gateway_usage_history_repairs")) return [{ id: "1" }];
        if (text.includes("INSERT INTO gateway_usage ")) {
          const rows = values[0] as unknown[];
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

    await ingestHistoricalUsageBatch(makeSql());

    expect(capturedCoverageQueries).toHaveLength(1);
    const query = capturedCoverageQueries[0]!;
    expect(query.sql).toContain("GROUP BY 1, 2, 3");
    expect(query.sql).not.toMatch(/GROUP BY[\s\S]*AT TIME ZONE/i);
    expect(query.values.slice(0, 2)).toEqual(["Asia/Bangkok", HISTORICAL_INGEST_APP]);
    expect(query.values.filter((value) => value === "Asia/Bangkok")).toHaveLength(1);

    // Guard against any future GROUP BY clause in historical-ingest-pg.ts interpolating parameters.
    const source = await Bun.file(new URL("../../src/gateway/historical-ingest-pg.ts", import.meta.url)).text();
    const groupByClauses = source.match(/GROUP BY[^\n`)]+/gi) ?? [];
    expect(groupByClauses.length).toBeGreaterThan(0);
    for (const clause of groupByClauses) {
      expect(clause).not.toContain("${");
    }
  });

  test("reconcileHistoryPass pre-July rows (2026-04-20) roll up via rollupIncompleteProjectZone and appear in /api/usage/projects with minDate 2026-04-20", async () => {
    const latestGen = "2026-12-08T10:00:00.000Z";
    const inserted: Array<{
      ts: string;
      app: string;
      provider: string;
      identity: string;
      model: string | null;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      est_cost_usd: number | null;
      status: string;
      http_status: number;
      latency_ms: number;
      streamed: boolean;
      session_key: string | null;
      client: string;
      project: string | null;
    }> = [];
    let stateRow = { zone: "Asia/Bangkok", rolled_through: "2026-12-09", complete: true };
    const rolledZones: string[] = [];
    const rolledRanges: Array<[string, string]> = [];

    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        if (text.includes("SELECT h.source, max(h.generation)")) {
          return [{ source: "host-snapshot-daily", generation: latestGen }];
        }
        if (text.includes("FROM gateway_usage_historical_history_state")) return [];
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY u.provider, u.identity") && !text.includes("historical_key")) {
          return [{ provider: "claude", identity: "acct-a", first_ts: "2026-07-13T00:00:00.000Z" }];
        }
        if (text.includes("FROM gateway_usage_history h")) {
          return [
            {
              source: "host-snapshot-daily",
              generation: latestGen,
              provider: "anthropic",
              identity: "acct-a",
              day: "2026-04-20",
              model: null,
              input_tokens: 200_000,
              output_tokens: 40_000,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              messages: 10,
              est_cost_usd: 23_823.01,
              first_day: "2026-04-20",
              last_day: "2026-07-12",
              zone: "Asia/Bangkok",
              imported_at: latestGen,
            },
          ];
        }
        if (text.includes("historical_key LIKE 'tr:%'")) return [];
        if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
        if (text.includes("INSERT INTO gateway_usage_history_repairs")) return [{ id: "1" }];
        if (text.includes("INSERT INTO gateway_usage ")) {
          const rows = values[0] as typeof inserted;
          inserted.push(...rows);
          return rows.map(() => ({ ok: 1 }));
        }
        if (text.includes("UPDATE gateway_usage_projects_state s")) {
          const minTs = String(values[0]);
          const day = minTs.slice(0, 10);
          if (stateRow.rolled_through > day) {
            stateRow = { ...stateRow, rolled_through: day, complete: false };
          }
          return [];
        }
        if (text.includes("FROM gateway_usage_projects_state") && text.includes("WHERE NOT complete")) {
          return stateRow.complete ? [] : [{ zone: stateRow.zone }];
        }
        if (text.includes("SELECT to_char(rolled_through")) {
          return [{ rolled_through: stateRow.rolled_through, updated_at: null, revision: "1" }];
        }
        if (text.includes("SET rolled_through = greatest")) {
          stateRow = { ...stateRow, rolled_through: String(values[0]) };
          return [{ revision: "1" }];
        }
        if (text.includes("SET complete = true")) {
          stateRow = { ...stateRow, complete: true };
          return [{ zone: stateRow.zone }];
        }
        return [];
      };
      const fn = Object.assign(
        (first: TemplateStringsArray | unknown[], ...rest: unknown[]) => {
          if (Array.isArray(first) && !("raw" in first)) return first;
          return handler(first as TemplateStringsArray, ...rest);
        },
        {
          unsafe: async (stmt: string, vals: unknown[] = []) => {
            if (stmt.includes("INSERT INTO gateway_usage_projects_daily")) {
              rolledZones.push(String(vals[0]));
              rolledRanges.push([String(vals[1]), String(vals[2])]);
            }
            return [];
          },
          begin: async <T,>(cb: (tx: SQL) => Promise<T>): Promise<T> => cb(fn as unknown as SQL),
        },
      );
      return fn as unknown as SQL;
    };

    const sql = makeSql();
    const res = await ingestHistoricalUsageBatch(sql);
    expect(res.historyEventsInserted).toBe(1);
    expect(res.minInsertedTs).toBe("2026-04-20T12:00:00.000Z");
    expect(stateRow).toEqual({ zone: "Asia/Bangkok", rolled_through: "2026-04-20", complete: false });

    // Console rollup immediately picks up the rewound zone (Asia/Bangkok, never UTC) and advances up to PROJECTS_ROLLUP_MAX_CHUNKS.
    expect(PROJECTS_ROLLUP_MAX_CHUNKS).toBeGreaterThanOrEqual(8);
    const rollup = await rollupIncompleteProjectZone(sql);
    expect(rollup).toBeDefined();
    expect(rollup!.zone).toBe("Asia/Bangkok");
    expect(rollup!.chunks).toBeGreaterThanOrEqual(1);
    expect(rolledZones.every((z) => z === "Asia/Bangkok")).toBe(true);
    expect(rolledRanges[0]).toEqual(["2026-04-20", "2026-04-27"]);

    // Verify end-to-end /api/usage/projects?window=all serves the 2026-04-20 row with minDate = "2026-04-20".
    const store = new MemoryGatewayStore();
    await store.appendUsage([
      ...inserted.map((r) => ({
        ts: r.ts,
        app: r.app,
        provider: r.provider as "claude",
        identity: r.identity,
        model: r.model ?? undefined,
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        cacheReadTokens: r.cache_read_tokens,
        cacheWriteTokens: r.cache_write_tokens,
        estCostUsd: r.est_cost_usd ?? undefined,
        status: "ok" as const,
        httpStatus: 200,
        latencyMs: 0,
        streamed: false,
        client: r.client,
        project: r.project ?? undefined,
      })),
      {
        ts: "2026-07-13T10:00:00.000Z",
        app: "agents-claude",
        provider: "claude",
        identity: "acct-a",
        model: "claude-sonnet-4-5-20250929",
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estCostUsd: 1_000,
        status: "ok",
        httpStatus: 200,
        latencyMs: 500,
        streamed: true,
        client: "claude",
        project: "acme/widget",
      },
    ]);
    const projView = await store.usageProjectsDaily({ from: "2025-12-08" }, "Asia/Bangkok");
    expect(projView).toBeDefined();
    const stop = new AbortController();
    const app = createApp({
      token: "SYNTHETIC_FIXTURE_projects_token",
      port: 47129,
      startedAt: 0,
      requireBearerToken: true,
      consoleEventSignal: stop.signal,
      gatewayProjectsDaily: async () => ({ configured: true, view: projView }),
    });
    try {
      const apiRes = await app.request("/api/usage/projects?window=all", {
        headers: { Host: "localhost", Authorization: "Bearer SYNTHETIC_FIXTURE_projects_token" },
      });
      expect(apiRes.status).toBe(200);
      const body = (await apiRes.json()) as { rows: Array<{ date: string; cost: number }> };
      const dates = body.rows.map((r) => r.date).sort();
      expect(dates[0]).toBe("2026-04-20");
      expect(dates.at(-1)).toBe("2026-07-13");
      const totalCost = body.rows.reduce((sum, r) => sum + r.cost, 0);
      expect(totalCost).toBeCloseTo(24_823.01, 2);
    } finally {
      stop.abort();
    }
  });

  test("ConsoleHistoricalIngestLoop runs projects rollup immediately after history reconcile and stays on catch-up until complete", async () => {
    let rollupCalls = 0;
    const infos: string[] = [];
    const loop = new ConsoleHistoricalIngestLoop({
      runBatch: async () => ({
        filesProcessed: 0,
        eventsInserted: 0,
        historyEventsInserted: rollupCalls === 0 ? 507 : 0,
        minInsertedTs: rollupCalls === 0 ? "2026-04-20T12:00:00.000Z" : null,
        behind: false,
        skipped: false,
      }),
      runProjectsRollup: async () => {
        rollupCalls += 1;
        return rollupCalls === 1
          ? { zone: "Asia/Bangkok", chunks: 8, behind: true, skipped: false }
          : { zone: "Asia/Bangkok", chunks: 4, behind: false, skipped: false };
      },
      firstDelayMs: 60_000,
      catchUpMs: 50,
      idleMs: 60_000,
      info: (line) => infos.push(line),
      warn: () => {},
    });
    try {
      await loop.tick();
      expect(rollupCalls).toBe(1);
      // Because rollup.behind was true, the loop schedules another catch-up tick (50ms) and finishes the rollup.
      await Bun.sleep(120);
      expect(rollupCalls).toBe(2);
      expect(infos.some((line) => line.includes("projects rollup zone=Asia/Bangkok chunks=8 behind=true"))).toBe(true);
      expect(infos.some((line) => line.includes("projects rollup zone=Asia/Bangkok chunks=4 behind=false"))).toBe(true);
    } finally {
      await loop.stop();
    }
  });

  test("distributes host-snapshot-models across host-snapshot-daily-tokens days with exact sum preservation and zero single-day collapse", () => {
    const gen = "2026-11-20T00:00:00.000Z";
    const augustDays = Array.from({ length: 29 }, (_, i) => `2026-08-${String(i + 1).padStart(2, "0")}`);
    const rows: UsageHistoryStored[] = [
      {
        source: "host-snapshot-models",
        generation: gen,
        provider: "codex",
        identity: "personal",
        day: null,
        model: "gpt-5.2-codex",
        inputTokens: 1_000_003,
        outputTokens: 250_007,
        cacheReadTokens: 5_000_011,
        cacheWriteTokens: 0,
        messages: 290,
        estCostUsd: 1234.56,
        firstDay: "2026-08-01",
        lastDay: "2026-08-29",
        zone: "Asia/Bangkok",
        importedAt: gen,
      },
      ...augustDays.map((day, idx) => ({
        source: "host-snapshot-daily-tokens",
        generation: gen,
        provider: "codex",
        identity: "personal",
        day,
        model: null,
        inputTokens: (idx + 1) * 10_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messages: 0,
        estCostUsd: 0,
        firstDay: "2026-08-01",
        lastDay: "2026-08-29",
        zone: "Asia/Bangkok",
        importedAt: gen,
      })),
    ];

    const events = extractHistoricalHistoryEvents(rows, new Map([["codex\u0000personal", "2026-11-18"]]));
    expect(events).toHaveLength(29);
    const days = events.map((e) => e.ts.slice(0, 10)).sort();
    expect(days).toEqual(augustDays);
    expect(events.reduce((s, e) => s + e.inputTokens, 0)).toBe(1_000_003);
    expect(events.reduce((s, e) => s + e.outputTokens, 0)).toBe(250_007);
    expect(events.reduce((s, e) => s + e.cacheReadTokens, 0)).toBe(5_000_011);
    expect(events.reduce((s, e) => s + (e.estCostUsd ?? 0), 0)).toBeCloseTo(1234.56, 6);
    // Larger-weight day receives a proportionally larger share than day 1.
    expect(events.find((e) => e.ts.startsWith("2026-08-29"))!.estCostUsd!).toBeGreaterThan(
      events.find((e) => e.ts.startsWith("2026-08-01"))!.estCostUsd! * 20,
    );
  });

  test("zai historical ingestion avoids 2x double-counting across provider aliases and shared transcripts", () => {
    const gen = "2026-11-20T00:00:00.000Z";
    const rows: UsageHistoryStored[] = [
      {
        source: "host-snapshot-models",
        generation: gen,
        provider: "zai",
        identity: "dynacom",
        day: null,
        model: "glm-4.7",
        inputTokens: 500_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messages: 40,
        estCostUsd: 56.27,
        firstDay: "2026-10-15",
        lastDay: "2026-10-18",
        zone: "Asia/Bangkok",
        importedAt: gen,
      },
      // Duplicate alias row with identical totals must be deduplicated instead of summed to $112.54.
      {
        source: "host-snapshot-models",
        generation: gen,
        provider: "z-ai",
        identity: "dynacom",
        day: null,
        model: "glm-4.7",
        inputTokens: 500_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messages: 40,
        estCostUsd: 56.27,
        firstDay: "2026-10-15",
        lastDay: "2026-10-18",
        zone: "Asia/Bangkok",
        importedAt: gen,
      },
      {
        source: "host-snapshot-daily-tokens",
        generation: gen,
        provider: "zai",
        identity: "dynacom",
        day: "2026-10-15",
        model: null,
        inputTokens: 200_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messages: 0,
        estCostUsd: 0,
        firstDay: "2026-10-15",
        lastDay: "2026-10-18",
        zone: "Asia/Bangkok",
        importedAt: gen,
      },
      {
        source: "host-snapshot-daily-tokens",
        generation: gen,
        provider: "zai",
        identity: "dynacom",
        day: "2026-10-18",
        model: null,
        inputTokens: 400_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messages: 0,
        estCostUsd: 0,
        firstDay: "2026-10-15",
        lastDay: "2026-10-18",
        zone: "Asia/Bangkok",
        importedAt: gen,
      },
    ];

    const events = extractHistoricalHistoryEvents(rows, new Map([["zai\u0000dynacom", "2026-11-01"]]));
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.ts.slice(0, 10)).sort()).toEqual(["2026-10-15", "2026-10-18"]);
    const totalCost = events.reduce((s, e) => s + (e.estCostUsd ?? 0), 0);
    expect(totalCost).toBeCloseTo(56.27, 6);
  });

  test("PROJECTS_ROLLUP_INSERT_SQL excludes hh:* synthesized rows from hour-window project matching and migration 0061 triggers v3 re-reconcile", async () => {
    expect(HISTORICAL_HISTORY_RECONCILE_VERSION).toBeGreaterThanOrEqual(4);
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("r.historical_key NOT LIKE 'hh:%'");
    const mig = await Bun.file(
      new URL("../../src/gateway/migrations/0061_usage_historical_daily_tokens_reconcile.sql", import.meta.url),
    ).text();
    expect(mig).toContain("gateway_usage_historical_history_state");
    expect(mig).toContain("gateway_usage_projects_state");
  });
});

describe("streaming part ingestion, org-root attribution, pool-member cutoffs, and migration 0062", () => {
  test("ingestHistoricalUsageBatch streams >256 parts carrying split UTF-8 and JSON lines across part boundaries with zero cap skips", async () => {
    const ageIdentity = await generateIdentity();
    const recipient = await identityToRecipient(ageIdentity);

    const validLine1 = JSON.stringify({
      timestamp: "2026-10-05T10:00:00.000Z",
      cwd: "/srv/repositories/acme/ergon",
      requestId: "req-split-1",
      message: {
        id: "msg-split-1",
        model: "claude-sonnet-4-5-20250929",
        content: [{ type: "text", text: "Euro price €100 and 日本語 text split across parts" }],
        usage: { input_tokens: 1_200, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    });
    const validLine2 = JSON.stringify({
      timestamp: "2026-10-05T10:05:00.000Z",
      cwd: "/srv/repositories/acme/ergon",
      requestId: "req-split-2",
      message: {
        id: "msg-split-2",
        model: "claude-sonnet-4-5-20250929",
        usage: { input_tokens: 800, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    });
    const fullBytes = new TextEncoder().encode(`${validLine1}\n${validLine2}\n`);

    // Split into 270 tiny parts (>256!) so both JSON and multi-byte UTF-8 sequences cross part boundaries.
    const partCount = 270;
    const partSize = Math.max(1, Math.floor(fullBytes.byteLength / partCount));
    const objectMap = new Map<string, Uint8Array>();
    const partRows: Array<{
      file_id: string;
      start_offset: number;
      end_offset: number;
      plain_bytes: number;
      object_bytes: number;
      sha256: string;
      stored_sha256: string;
      encrypted: boolean;
      object_key: string;
    }> = [];
    for (let i = 0; i < partCount; i++) {
      const start = i * partSize;
      const end = i === partCount - 1 ? fullBytes.byteLength : Math.min(fullBytes.byteLength, (i + 1) * partSize);
      const slice = fullBytes.subarray(start, end);
      const sealed = await sealPart(slice, recipient);
      const key = `claude/acct-a/proj/sess-many/${start}-${end}.jsonl.gz.age`;
      objectMap.set(key, sealed.stored);
      partRows.push({
        file_id: "901",
        start_offset: start,
        end_offset: end,
        plain_bytes: slice.byteLength,
        object_bytes: sealed.stored.byteLength,
        sha256: sha256Hex(slice),
        stored_sha256: sealed.storedSha256,
        encrypted: true,
        object_key: key,
      });
    }
    expect(partRows.length).toBeGreaterThan(256);

    const insertedRows: Array<{ historical_key: string; project: string | null; input_tokens: number }> = [];
    const fileStates: Array<{ status: string; error: string | null }> = [];
    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        if (text.includes("FROM ais_transcript_file f")) {
          return [{
            id: "901",
            tool: "claude",
            identity: "acct-a",
            project_key: "-srv-repositories-acme-ergon",
            session_id: "sess-many",
            generation: 0,
            shipped_bytes: fullBytes.byteLength,
            detected_project: "acme/ergon",
            first_event_at: "2026-10-05T10:00:00.000Z",
          }];
        }
        if (text.includes("FROM ais_transcript_part")) return partRows;
        if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
        if (text.includes("INSERT INTO gateway_usage ")) {
          const rows = values[0] as typeof insertedRows;
          insertedRows.push(...rows);
          return rows.map(() => ({ ok: 1 }));
        }
        if (text.includes("INSERT INTO gateway_usage_historical_file_state")) {
          fileStates.push({ status: String(values[5]), error: values[6] === null ? null : String(values[6]) });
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

    const res = await ingestHistoricalUsageBatch(makeSql(), {
      archive: { objects: { get: async (k) => objectMap.get(k) }, ageIdentity },
      maxLineBytes: 2048,
    });
    expect(res.filesProcessed).toBe(1);
    expect(res.eventsInserted).toBe(2);
    expect(fileStates).toEqual([{ status: "done", error: null }]);
    expect(insertedRows.map((r) => r.historical_key)).toEqual([
      "tr:claude:acct-a:sess-many:msg-split-1:req-split-1",
      "tr:claude:acct-a:sess-many:msg-split-2:req-split-2",
    ]);
  });

  test("attributes org-root Claude and Codex sessions across full transcript beyond 256 KiB using tool_use tracking and plurality", () => {
    const padding = "p".repeat(300 * 1024);
    const claudeLines = [
      // Turn 1: org-root cwd, >300 KiB payload, no repo path yet -> falls back to full-transcript plurality (acme-org/alpha: 3 vs beta: 2, gamma: 2)
      JSON.stringify({
        timestamp: "2026-10-12T08:00:00.000Z",
        cwd: "/srv/repositories/acme-org",
        requestId: "req-1",
        message: {
          id: "msg-1",
          model: "claude-sonnet-4-5-20250929",
          content: [{ type: "text", text: padding }],
          usage: { input_tokens: 1000, output_tokens: 100 },
        },
      }),
      // Turn 2: beyond 256 KiB, calls tool_use on acme-org/beta
      JSON.stringify({
        timestamp: "2026-10-12T08:01:00.000Z",
        cwd: "/srv/repositories/acme-org",
        requestId: "req-2",
        message: {
          id: "msg-2",
          model: "claude-sonnet-4-5-20250929",
          content: [
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/srv/repositories/acme-org/beta/src/a.ts" } },
            { type: "tool_use", id: "t2", name: "Read", input: { file_path: "/srv/repositories/acme-org/beta/src/b.ts" } },
          ],
          usage: { input_tokens: 1000, output_tokens: 100 },
        },
      }),
      // Turn 3: no tool_use -> inherits rolling last-seen acme-org/beta
      JSON.stringify({
        timestamp: "2026-10-12T08:02:00.000Z",
        cwd: "/srv/repositories/acme-org",
        requestId: "req-3",
        message: {
          id: "msg-3",
          model: "claude-sonnet-4-5-20250929",
          content: [{ type: "text", text: "Done checking beta." }],
          usage: { input_tokens: 1000, output_tokens: 100 },
        },
      }),
      // Turn 4: switches to acme-org/gamma (2 tool_use hits)
      JSON.stringify({
        timestamp: "2026-10-12T08:03:00.000Z",
        cwd: "/srv/repositories/acme-org",
        requestId: "req-4",
        message: {
          id: "msg-4",
          model: "claude-sonnet-4-5-20250929",
          content: [
            { type: "tool_use", id: "t3", name: "Bash", input: { command: "cd /srv/repositories/acme-org/gamma && git status" } },
            { type: "tool_use", id: "t4", name: "Read", input: { file_path: "/srv/repositories/acme-org/gamma/README.md" } },
          ],
          usage: { input_tokens: 1000, output_tokens: 100 },
        },
      }),
      // Turn 5: switches to acme-org/alpha (3 tool_use hits -> plurality leader at 3/7 < 50%)
      JSON.stringify({
        timestamp: "2026-10-12T08:04:00.000Z",
        cwd: "/srv/repositories/acme-org",
        requestId: "req-5",
        message: {
          id: "msg-5",
          model: "claude-sonnet-4-5-20250929",
          content: [
            { type: "tool_use", id: "t5", name: "Read", input: { file_path: "/srv/repositories/acme-org/alpha/src/1.ts" } },
            { type: "tool_use", id: "t6", name: "Read", input: { file_path: "/srv/repositories/acme-org/alpha/src/2.ts" } },
            { type: "tool_use", id: "t7", name: "Read", input: { file_path: "/srv/repositories/acme-org/alpha/src/3.ts" } },
          ],
          usage: { input_tokens: 1000, output_tokens: 100 },
        },
      }),
    ].join("\n") + "\n";

    const claudeEvents = extractHistoricalTranscriptEvents({
      tool: "claude",
      identity: "org-root-acct",
      sessionId: "sess-org-root",
      projectKey: "-srv-repositories-acme-org",
      text: claudeLines,
    });
    expect(claudeEvents).toHaveLength(5);
    expect(claudeEvents.map((e) => e.project)).toEqual([
      "acme-org/alpha",
      "acme-org/beta",
      "acme-org/beta",
      "acme-org/gamma",
      "acme-org/alpha",
    ]);

    // Codex org-root rollout with function_call path beyond 256 KiB
    const codexLines = [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/srv/repositories/acme-org" } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.2-codex", cwd: "/srv/repositories/acme-org" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", content: padding } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-10-12T09:00:00.000Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 5000, cached_input_tokens: 0, output_tokens: 200 },
            total_token_usage: { input_tokens: 5000, cached_input_tokens: 0, output_tokens: 200 },
          },
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          arguments: JSON.stringify({ workdir: "/srv/repositories/acme-org/delta" }),
        },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-10-12T09:01:00.000Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 4000, cached_input_tokens: 0, output_tokens: 150 },
            total_token_usage: { input_tokens: 9000, cached_input_tokens: 0, output_tokens: 350 },
          },
        },
      }),
    ].join("\n") + "\n";

    const codexEvents = extractHistoricalTranscriptEvents({
      tool: "codex",
      identity: "org-root-codex",
      sessionId: "codex-org-root",
      projectKey: "_",
      text: codexLines,
    });
    expect(codexEvents).toHaveLength(2);
    expect(codexEvents.map((e) => e.project)).toEqual(["acme-org/delta", "acme-org/delta"]);
  });

  test("Codex session with repo cwd keeps cwdProject when reading files from another repo", () => {
    const codexLines = [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/srv/repositories/acme/repo-a" } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.2-codex", cwd: "/srv/repositories/acme/repo-a" } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-10-12T10:00:00.000Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 3000, cached_input_tokens: 0, output_tokens: 100 },
            total_token_usage: { input_tokens: 3000, cached_input_tokens: 0, output_tokens: 100 },
          },
        },
      }),
      // Read a file in another repository during the repo-a session
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "read_file",
          arguments: JSON.stringify({ path: "/srv/repositories/acme/repo-b/src/index.ts" }),
        },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-10-12T10:01:00.000Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 150 },
            total_token_usage: { input_tokens: 5000, cached_input_tokens: 0, output_tokens: 250 },
          },
        },
      }),
    ].join("\n") + "\n";

    const codexEvents = extractHistoricalTranscriptEvents({
      tool: "codex",
      identity: "acct-codex",
      sessionId: "codex-cwd-wins",
      projectKey: "_",
      text: codexLines,
    });
    expect(codexEvents).toHaveLength(2);
    expect(codexEvents.map((e) => e.project)).toEqual(["acme/repo-a", "acme/repo-a"]);
  });

  test("claude/swap pool cutoff uses pool members (2026-11-03) and is not pulled early by a pinned non-member identity (2026-11-02)", async () => {
    const ageIdentity = await generateIdentity();
    const recipient = await identityToRecipient(ageIdentity);
    const swapText = [
      // Turn on 2026-11-02 (after pinned-org entered gateway, BEFORE swap pool members entered on 2026-11-03) -> MUST BE KEPT
      JSON.stringify({
        timestamp: "2026-11-02T14:00:00.000Z",
        cwd: "/srv/repositories/acme/ergon",
        requestId: "req-nov2",
        message: {
          id: "msg-nov2",
          model: "claude-sonnet-4-5-20250929",
          usage: { input_tokens: 200_000, output_tokens: 20_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }),
      // Turn on 2026-11-03 (on/after swap pool members entered gateway) -> MUST BE SKIPPED
      JSON.stringify({
        timestamp: "2026-11-03T06:00:00.000Z",
        cwd: "/srv/repositories/acme/ergon",
        requestId: "req-nov3",
        message: {
          id: "msg-nov3",
          model: "claude-sonnet-4-5-20250929",
          usage: { input_tokens: 200_000, output_tokens: 20_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }),
    ].join("\n") + "\n";
    const plain = new TextEncoder().encode(swapText);
    const sealed = await sealPart(plain, recipient);
    const objectKey = "claude/swap/proj/sess-nov2/0-end.jsonl.gz.age";

    const insertedRows: Array<{ ts: string; historical_key: string }> = [];
    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        if (text.includes("FROM gateway_apps a") && text.includes("->>'kind' = 'pool'")) {
          // Only pool-app members served pool traffic, starting 2026-11-03 (never pinned-org on 2026-11-02).
          return [{ provider: "claude", identity: "pool-member-1", first_ts: "2026-11-03T00:00:00.000Z" }];
        }
        if (text.includes("FROM gateway_usage") && text.includes("GROUP BY u.provider, u.identity") && !text.includes("historical_key")) {
          return [
            { provider: "claude", identity: "pinned-org", first_ts: "2026-11-02T00:00:00.000Z" },
            { provider: "claude", identity: "pool-member-1", first_ts: "2026-11-03T00:00:00.000Z" },
          ];
        }
        if (text.includes("FROM ais_transcript_file f")) {
          return [{
            id: "902",
            tool: "claude",
            identity: "swap",
            project_key: "-srv-repositories-acme-ergon",
            session_id: "sess-nov2",
            generation: 0,
            shipped_bytes: plain.byteLength,
            detected_project: "acme/ergon",
            first_event_at: "2026-11-02T14:00:00.000Z",
          }];
        }
        if (text.includes("FROM ais_transcript_part")) {
          return [{
            file_id: "902",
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
          const rows = values[0] as typeof insertedRows;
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

    const res = await ingestHistoricalUsageBatch(makeSql(), {
      archive: { objects: { get: async (k) => (k === objectKey ? sealed.stored : undefined) }, ageIdentity },
    });
    expect(res.filesProcessed).toBe(1);
    expect(res.eventsInserted).toBe(1);
    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0]!.ts).toBe("2026-11-02T14:00:00.000Z");
  });

  test("migration 0062 is registered in pg-store.ts and resets skipped/org-root/pool files, normalizes trailing punctuation, and triggers v4 reconcile", async () => {
    expect(HISTORICAL_HISTORY_RECONCILE_VERSION).toBeGreaterThanOrEqual(10);
    const mig = await Bun.file(
      new URL("../../src/gateway/migrations/0062_usage_historical_stream_reingest.sql", import.meta.url),
    ).text();
    expect(mig).toContain("file_too_large");
    expect(mig).toContain("too_many_parts");
    expect(mig).not.toMatch(/DELETE FROM gateway_usage\b/u);
    expect(mig).toContain("DELETE FROM gateway_usage_historical_file_state s");
    expect(mig).toContain("rtrim(project");
    expect(mig).toContain("!~* '/\\.git$'");
    expect(mig).toContain("reconcile_version = LEAST(reconcile_version, 3)");
    expect(mig).toContain("gateway_usage_projects_state");

    const pgStoreSrc = await Bun.file(new URL("../../src/gateway/pg-store.ts", import.meta.url)).text();
    expect(pgStoreSrc).toContain("0062_usage_historical_stream_reingest");
  });

  test("console-side detected_project backfill attributes live post-cutoff org-root Claude and Codex (_) transcripts once and rewinds rollup", async () => {
    const ageIdentity = await generateIdentity();
    const recipient = await identityToRecipient(ageIdentity);

    const claudePlain = new TextEncoder().encode(
      [
        JSON.stringify({ timestamp: "2026-12-06T09:00:00.000Z", cwd: "/srv/repositories/acme", type: "user", message: { role: "user", content: "check repos" } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/srv/repositories/acme/app-one/src/a.ts" } }] } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/srv/repositories/acme/app-one/src/b.ts" } }] } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/srv/repositories/acme/app-two/src/c.ts" } }] } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/srv/repositories/acme/app-three/src/d.ts" } }] } }),
      ].join("\n") + "\n",
    );
    const codexPlain = new TextEncoder().encode(
      [
        JSON.stringify({ timestamp: "2026-12-05T11:30:00.000Z", type: "session_meta", payload: { cwd: "/srv/repositories/acme" } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call", arguments: JSON.stringify({ file_path: "/srv/repositories/acme/service-bff/src/index.ts" }) } }),
      ].join("\n") + "\n",
    );

    const claudeSealed = await sealPart(claudePlain, recipient);
    const codexSealed = await sealPart(codexPlain, recipient);
    const objectMap = new Map<string, Uint8Array>([
      ["live/claude-org-root.age", claudeSealed.stored],
      ["live/codex-underscore.age", codexSealed.stored],
    ]);
    let s3Reads = 0;

    const files = [
      { id: "501", tool: "claude", project_key: "-srv-repositories-acme", shipped_bytes: claudePlain.byteLength, event_ts: "2026-12-06T09:00:00.000Z", detected_project: null as string | null, metadata_version: 1 },
      { id: "502", tool: "codex", project_key: "_", shipped_bytes: codexPlain.byteLength, event_ts: "2026-12-05T11:30:00.000Z", detected_project: null as string | null, metadata_version: 0 },
      { id: "503", tool: "claude", project_key: "-srv-repositories-acme-app-one", shipped_bytes: 128, event_ts: "2026-12-06T10:00:00.000Z", detected_project: null as string | null, metadata_version: 1 },
    ];
    const rewound: { target: string | null } = { target: null };

    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
        const text = strings.join("?");
        if (text.includes("FROM ais_transcript_file f")) return [];
        if (text.includes("FROM gateway_usage_history")) return [];
        if (text.includes("FROM ais_transcript_file tf")) {
          return files
            .filter((f) => !f.detected_project && f.metadata_version < ARCHIVED_PROJECT_METADATA_VERSION)
            .map((f) => ({ ...f, generation: 0, session_id: `fixture-${f.id}` }));
        }
        if (text.includes("FROM gateway_usage") && text.includes("COALESCE(app, '') <> 'historical-ingest'")) {
          return [{ project: "acme/app-one" }, { project: "acme/service-bff" }];
        }
        if (text.includes("FROM ais_transcript_part")) {
          return [
            {
              file_id: "501",
              start_offset: 0,
              end_offset: claudePlain.byteLength,
              plain_bytes: claudePlain.byteLength,
              object_bytes: claudeSealed.stored.byteLength,
              sha256: sha256Hex(claudePlain),
              stored_sha256: claudeSealed.storedSha256,
              encrypted: true,
              object_key: "live/claude-org-root.age",
            },
            {
              file_id: "502",
              start_offset: 0,
              end_offset: codexPlain.byteLength,
              plain_bytes: codexPlain.byteLength,
              object_bytes: codexSealed.stored.byteLength,
              sha256: sha256Hex(codexPlain),
              stored_sha256: codexSealed.storedSha256,
              encrypted: true,
              object_key: "live/codex-underscore.age",
            },
          ];
        }
        if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
        if (text.includes("UPDATE ais_transcript_file")) {
          const [project, , version, , , , , , id] = values as [string | null, unknown, number, ...unknown[]];
          const row = files.find((f) => f.id === id);
          if (!row) return [];
          row.detected_project = project;
          row.metadata_version = version;
          return [{ first_event_at: row.event_ts, event_ts: row.event_ts }];
        }
        if (text.includes("UPDATE gateway_usage_projects_state")) {
          rewound.target = String(values[0]);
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

    const archive = {
      objects: {
        get: async (k: string) => {
          s3Reads += 1;
          return objectMap.get(k);
        },
      },
      ageIdentity,
    };

    const first = await ingestHistoricalUsageBatch(makeSql(), { archive });
    expect(first.detectedProjectsBackfilled).toBe(3);
    expect(s3Reads).toBe(2); // File 503 decoded directly and skipped S3 reads.
    expect(files.find((f) => f.id === "501")!.detected_project).toBe("acme/app-one");
    expect(files.find((f) => f.id === "502")!.detected_project).toBe("acme/service-bff");
    expect(files.every((f) => f.metadata_version === ARCHIVED_PROJECT_METADATA_VERSION)).toBe(true);
    expect(rewound.target).toBe("2026-12-05T11:30:00.000Z");

    // Second pass runs once per file: zero additional S3 reads.
    const second = await ingestHistoricalUsageBatch(makeSql(), { archive });
    expect(second.detectedProjectsBackfilled).toBeUndefined();
    expect(s3Reads).toBe(2);
  });

  test("console-side detected_project backfill schedules gap and missing-object retries", async () => {
    const ageIdentity = await generateIdentity();
    const files = [
      { id: "601", tool: "codex", project_key: "_", shipped_bytes: 128, event_ts: "2026-12-05T11:30:00.000Z", detected_project: null as string | null, metadata_version: 0 },
      { id: "602", tool: "codex", project_key: "_", shipped_bytes: 128, event_ts: "2026-12-05T11:35:00.000Z", detected_project: null as string | null, metadata_version: 0 },
    ];
    const makeSql = (): SQL => {
      const handler = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
        const text = strings.join("?");
        if (text.includes("FROM ais_transcript_file f")) return [];
        if (text.includes("FROM gateway_usage_history")) return [];
        if (text.includes("FROM ais_transcript_file tf")) {
          return files
            .filter((f) => !f.detected_project && f.metadata_version < ARCHIVED_PROJECT_METADATA_VERSION)
            .map((f) => ({ ...f, generation: 0, session_id: `fixture-${f.id}` }));
        }
        if (text.includes("FROM gateway_usage_projects_daily")) return [];
        if (text.includes("FROM ais_transcript_part")) {
          return [
            // File 601: non-zero start_offset -> "gap"
            { file_id: "601", start_offset: 64, end_offset: 128, plain_bytes: 64, object_bytes: 64, sha256: "a", stored_sha256: "a", encrypted: false, object_key: "missing/gap.jsonl" },
            // File 602: object not found in S3 -> "missing_object"
            { file_id: "602", start_offset: 0, end_offset: 128, plain_bytes: 128, object_bytes: 128, sha256: "b", stored_sha256: "b", encrypted: false, object_key: "missing/gone.jsonl" },
          ];
        }
        if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
        if (text.includes("UPDATE ais_transcript_file")) {
          const [, retry, , , , , , , id] = values;
          const row = files.find((f) => f.id === String(id));
          if (!row) return [];
          expect(retry).toBe("archive");
          return [{ first_event_at: row.event_ts, event_ts: row.event_ts }];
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

    const archive = { objects: { get: async () => undefined }, ageIdentity };
    const res = await ingestHistoricalUsageBatch(makeSql(), { archive });
    expect(res.behind).toBe(false);
    expect(files.map((file) => file.metadata_version)).toEqual([0, 0]);
  });

  test("migration 0063 adds gateway_apps.default_project, rewinds projects state, and is registered in pg-store.ts", async () => {
    const mig = await Bun.file(
      new URL("../../src/gateway/migrations/0063_gateway_apps_default_project.sql", import.meta.url),
    ).text();
    expect(mig).toContain("ALTER TABLE gateway_apps");
    expect(mig).toContain("ADD COLUMN IF NOT EXISTS default_project text");
    expect(mig).toContain("UPDATE gateway_usage_projects_state");

    const pgStoreSrc = await Bun.file(new URL("../../src/gateway/pg-store.ts", import.meta.url)).text();
    expect(pgStoreSrc).toContain("0063_gateway_apps_default_project");
  });
});

describe("bedrockRegistryFingerprint", () => {
  test("is stable across order and duplicates and differs by alias set", async () => {
    const { bedrockRegistryFingerprint } = await import("../../src/gateway/historical-ingest-pg.ts");
    const a = bedrockRegistryFingerprint([{ name: "one", aliases: ["b", "a"] }, { name: "two" }]);
    expect(bedrockRegistryFingerprint([{ name: "two", aliases: [] }, { name: "one", aliases: ["a", "b", "a"] }])).toBe(a);
    expect(bedrockRegistryFingerprint([{ name: "one", aliases: ["a"] }, { name: "two" }])).not.toBe(a);
    expect(bedrockRegistryFingerprint([])).toMatch(/^v1:[0-9a-f]{64}$/);
  });
});

test("Codex archive proof compares exact plaintext across part boundaries", () => {
  const bytes = Buffer.from("fixture one\nfixture two\n");
  const range = (start: number, end: number): [number, number, string] =>
    [start, end, sha256Hex(bytes.subarray(start, end))];
  const whole = [range(0, bytes.length)];
  const split = [range(0, 12), range(12, bytes.length)];
  const gap = [range(0, 12), range(13, bytes.length)];
  const proof = codexCopyProof([whole, split, gap]);
  proof.feed(bytes.subarray(0, 7));
  expect(proof.matches(whole)).toBe(false);
  proof.feed(bytes.subarray(7));
  expect(proof.matches(split)).toBe(true);
  expect(proof.matches(whole)).toBe(true);
  expect(proof.matches(gap)).toBe(false);
  expect(proof.matches([range(0, 7), range(7, bytes.length)])).toBeUndefined();
  const changed = codexCopyProof([split]);
  changed.feed(Buffer.from("fixture one\nfixture xxx\n"));
  expect(changed.matches(split)).toBe(false);
  proof.feed(Buffer.from("extra"));
  expect(proof.matches(whole)).toBe(false);
});

test("createLineFeeder streams oversized (>16 MiB) JSONL records without dropping usage", () => {
  const enc = new TextEncoder();
  const extractor = createHistoricalTranscriptExtractor({
    tool: "claude",
    identity: "acct-big",
    sessionId: "sess-big",
    projectKey: "_",
  });
  const feeder = createLineFeeder(HISTORICAL_INGEST_MAX_LINE_BYTES, (line) => {
    extractor.pushLine(line);
  });
  const head = '{"type":"assistant","timestamp":"2026-10-12T09:00:00.000Z","requestId":"req-big-1","message":{"id":"msg-big-1","role":"assistant","model":"claude-sonnet-4-5-20250929","content":[{"type":"text","text":"';
  const tail = '"}],"usage":{"input_tokens":1234,"output_tokens":567,"cache_read_input_tokens":89,"cache_creation_input_tokens":12}}}\n';
  const padChunk = enc.encode("A".repeat(1024 * 1024));
  feeder.feed(enc.encode(head));
  // Feed 17 MiB inside a single JSON string value (> HISTORICAL_INGEST_MAX_LINE_BYTES = 16 MiB).
  for (let i = 0; i < 17; i++) feeder.feed(padChunk);
  feeder.feed(enc.encode(tail));
  feeder.end();

  expect(feeder.skippedRecords).toBe(0);
  const events = extractor.finish();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    historicalKey: "tr:claude:acct-big:sess-big:msg-big-1:req-big-1",
    model: "claude-sonnet-4-5-20250929",
    inputTokens: 1234,
    outputTokens: 567,
    cacheReadTokens: 89,
    cacheWriteTokens: 12,
  });
});

describe("audit H2/H8/M3 historical capture fixes", () => {
  test("H2: includes grok in HISTORICAL_TRANSCRIPT_TOOLS and extracts grok chat_history.jsonl usage with project attribution", () => {
    expect(HISTORICAL_TRANSCRIPT_TOOLS).toContain("grok");

    const lines = [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-09-10T10:00:00.000Z",
        model: "grok-4.6",
        usage: { prompt_tokens: 2000, completion_tokens: 400, prompt_tokens_details: { cached_tokens: 500 } },
      }),
      // Post-cutoff turn must be skipped.
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-10T10:00:00.000Z",
        model: "grok-4.6",
        usage: { prompt_tokens: 900, completion_tokens: 100 },
      }),
    ].join("\n") + "\n";

    const events = extractHistoricalTranscriptEvents({
      tool: "grok",
      identity: "acct-grok",
      sessionId: "grok-sess-1",
      projectKey: "%2Fsrv%2Frepositories%2Facme%2Fgrok-app",
      text: lines,
      cutoffMs: Date.parse("2026-11-01T00:00:00.000Z"),
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      provider: "grok",
      identity: "acct-grok",
      client: "grok",
      model: "grok-4.6",
      inputTokens: 1500,
      outputTokens: 400,
      cacheReadTokens: 500,
      cacheWriteTokens: 0,
      project: "acme/grok-app",
      historicalKey: "tr:grok:acct-grok:grok-sess-1:0",
    });
    expect(events[0]!.estCostUsd).toBeGreaterThan(0);
  });

  test("H8: resolves missing literal provider aliases and preserves unknown providers without silently dropping events", () => {
    expect(canonicalGatewayProvider("kimi-code")).toBe("kimi");
    expect(canonicalGatewayProvider("zhipu")).toBe("zai");
    expect(canonicalGatewayProvider("zcode")).toBe("zai");
    expect(canonicalGatewayProvider("antigravity")).toBe("gemini");

    expect(resolveHistoricalProvider("ali")).toEqual({ provider: "ali", known: true, raw: "ali" });
    expect(resolveHistoricalProvider("OpenRouter")).toEqual({ provider: "openrouter", known: false, raw: "OpenRouter" });
    expect(resolveHistoricalProvider("  ")).toEqual({ provider: "unknown", known: false, raw: "  " });

    // Pi transcript with new aliases, retired `ali`, and an unrecognised provider string.
    const piLines = [
      JSON.stringify({
        type: "message",
        id: "m-kimi",
        timestamp: "2026-09-01T10:00:00.000Z",
        message: { role: "assistant", provider: "kimi-code", model: "kimi-for-coding", usage: { input: 100, output: 50 } },
      }),
      JSON.stringify({
        type: "message",
        id: "m-zhipu",
        timestamp: "2026-09-01T10:01:00.000Z",
        message: { role: "assistant", provider: "zhipu", model: "glm-4.7", usage: { input: 120, output: 40 } },
      }),
      JSON.stringify({
        type: "message",
        id: "m-zcode",
        timestamp: "2026-09-01T10:02:00.000Z",
        message: { role: "assistant", provider: "zcode", model: "glm-4.7", usage: { input: 130, output: 30 } },
      }),
      JSON.stringify({
        type: "message",
        id: "m-agy",
        timestamp: "2026-09-01T10:03:00.000Z",
        message: { role: "assistant", provider: "antigravity", model: "gemini-2.5-pro", usage: { input: 140, output: 60 } },
      }),
      JSON.stringify({
        type: "message",
        id: "m-ali",
        timestamp: "2026-09-01T10:04:00.000Z",
        message: { role: "assistant", provider: "ali", model: "qwen3-coder-plus", usage: { input: 150, output: 70, cost: { total: 0.02 } } },
      }),
      JSON.stringify({
        type: "message",
        id: "m-custom",
        timestamp: "2026-09-01T10:05:00.000Z",
        message: { role: "assistant", provider: "custom-vendor", model: "vendor-x", usage: { input: 200, output: 80, cost: { total: 0.03 } } },
      }),
    ].join("\n") + "\n";

    const piUnknowns: HistoricalProviderResolution[] = [];
    const piEvents = extractHistoricalTranscriptEvents({
      tool: "pi",
      identity: "acct-pi",
      sessionId: "sess-aliases",
      projectKey: "_",
      text: piLines,
      onUnknownProvider: (info) => piUnknowns.push(info),
    });

    expect(piEvents.map((e) => e.provider)).toEqual(["kimi", "zai", "zai", "gemini", "ali", "custom-vendor"]);
    expect(piUnknowns).toEqual([{ provider: "custom-vendor", known: false, raw: "custom-vendor" }]);

    // Host history rows with retired `ali`, new aliases, and an unknown provider string.
    const gen = "2026-10-01T00:00:00.000Z";
    const historyRows: UsageHistoryStored[] = [
      { source: "host-snapshot-daily", generation: gen, provider: "ali", identity: "a1", day: "2026-08-10", model: "qwen3-coder", inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 5, estCostUsd: 1.5, firstDay: "2026-08-10", lastDay: "2026-08-10", zone: "UTC", importedAt: gen },
      { source: "host-snapshot-daily", generation: gen, provider: "antigravity", identity: "g1", day: "2026-08-10", model: "gemini-2.5-pro", inputTokens: 800, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 3, estCostUsd: 0.8, firstDay: "2026-08-10", lastDay: "2026-08-10", zone: "UTC", importedAt: gen },
      { source: "host-snapshot-daily", generation: gen, provider: "unlisted-provider", identity: "u1", day: "2026-08-10", model: "mystery-1", inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 2, estCostUsd: 0.4, firstDay: "2026-08-10", lastDay: "2026-08-10", zone: "UTC", importedAt: gen },
    ];
    const histUnknowns: HistoricalProviderResolution[] = [];
    const histEvents = extractHistoricalHistoryEvents(historyRows, new Map(), {
      onUnknownProvider: (info) => histUnknowns.push(info),
    });

    expect(histEvents.map((e) => e.provider)).toEqual(["ali", "gemini", "unlisted-provider"]);
    expect(histUnknowns).toEqual([{ provider: "unlisted-provider", known: false, raw: "unlisted-provider" }]);
  });

  test("M3: generic OpenAI-style historical parser reads nested cached_tokens and subtracts cached input without double-counting", () => {
    const lines = [
      // Chat Completions shape: prompt_tokens_details.cached_tokens
      JSON.stringify({
        timestamp: "2026-09-05T10:00:00.000Z",
        model: "gpt-4o",
        usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 } },
      }),
      // Responses API shape: input_tokens_details.cached_tokens
      JSON.stringify({
        timestamp: "2026-09-05T10:01:00.000Z",
        model: "gpt-4o",
        usage: { input_tokens: 1000, output_tokens: 150, input_tokens_details: { cached_tokens: 300 } },
      }),
      // Top-level cached_tokens shape
      JSON.stringify({
        timestamp: "2026-09-05T10:02:00.000Z",
        model: "gpt-4o",
        usage: { prompt_tokens: 1000, completion_tokens: 100, cached_tokens: 250 },
      }),
      // Defensive clamp when cached_tokens exceeds prompt_tokens
      JSON.stringify({
        timestamp: "2026-09-05T10:03:00.000Z",
        model: "gpt-4o",
        usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 250 } },
      }),
      // Anthropic-style additive cache_read_input_tokens stays unsubtracted
      JSON.stringify({
        timestamp: "2026-09-05T10:04:00.000Z",
        model: "claude-sonnet-4-5-20250929",
        usage: { input_tokens: 600, output_tokens: 200, cache_read_input_tokens: 400, cache_creation_input_tokens: 100 },
      }),
    ].join("\n") + "\n";

    const events = extractHistoricalTranscriptEvents({
      tool: "subq",
      identity: "acct-subq",
      sessionId: "sess-m3",
      projectKey: "_",
      text: lines,
    });

    expect(events).toHaveLength(5);
    expect(events[0]).toMatchObject({ inputTokens: 600, outputTokens: 200, cacheReadTokens: 400, cacheWriteTokens: 0 });
    expect(events[1]).toMatchObject({ inputTokens: 700, outputTokens: 150, cacheReadTokens: 300, cacheWriteTokens: 0 });
    expect(events[2]).toMatchObject({ inputTokens: 750, outputTokens: 100, cacheReadTokens: 250, cacheWriteTokens: 0 });
    expect(events[3]).toMatchObject({ inputTokens: 0, outputTokens: 50, cacheReadTokens: 100, cacheWriteTokens: 0 });
    expect(events[4]).toMatchObject({ inputTokens: 600, outputTokens: 200, cacheReadTokens: 400, cacheWriteTokens: 100 });
  });
});
