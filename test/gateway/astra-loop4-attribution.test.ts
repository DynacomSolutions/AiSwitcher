import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import {
  deriveSessionIdentity,
  deriveSessionProjectKey,
  extractHistoricalHistoryEvents,
  extractHistoricalTranscriptEvents,
} from "../../src/gateway/historical-ingest.ts";
import { decodeProjectKey } from "../../src/gateway/transcript-project.ts";
import { classifyTranscript } from "../../src/gateway/transcripts/classify.ts";
import {
  bedrockRegistryFingerprint,
  HISTORICAL_HISTORY_RECONCILE_VERSION,
  ingestHistoricalUsageBatch,
  loadLiveCutoffs,
} from "../../src/gateway/historical-ingest-pg.ts";
import { readProjectsDiagnostics } from "../../src/gateway/projects-diagnostics-pg.ts";
import type { UsageHistoryStored } from "../../src/gateway/types.ts";
import { historicalIngestConfigFromEnv, sessionsArchiveFromConfig } from "../../src/server/historical-ingest.ts";
import { FakeObjects, makeKeys, storeParts } from "./sessions-enrich-kit.ts";

/** A mock SQL that records every statement and answers by matcher. All data here is synthetic. */
function mockSql(answer: (text: string, values: unknown[]) => unknown[]): { sql: SQL; texts: string[] } {
  const texts: string[] = [];
  const run = (text: string, values: unknown[]): Promise<unknown[]> => {
    texts.push(text);
    try {
      return Promise.resolve(answer(text, values));
    } catch (err) {
      return Promise.reject(err);
    }
  };
  const sql = Object.assign((first: TemplateStringsArray | unknown[], ...rest: unknown[]) => {
    // `tx(values)` is the bulk-insert helper: it returns its rows unchanged.
    if (Array.isArray(first) && !("raw" in first)) return first;
    return run((first as TemplateStringsArray).join("?"), rest);
  }, {
    unsafe: (text: string) => run(text, []),
    begin: (...a: unknown[]) => (a[a.length - 1] as (tx: unknown) => Promise<unknown>)(sql),
    close: async () => undefined,
  });
  return { sql: sql as unknown as SQL, texts };
}

const LIVE = new Map([["claude\u0000acct-a", "2026-11-03"]]);

const histRow = (over: Partial<UsageHistoryStored>): UsageHistoryStored => ({
  source: "host-snapshot-models",
  generation: "2026-11-10T00:00:00.000Z",
  provider: "anthropic",
  identity: "acct-a",
  day: null,
  model: "claude-sonnet-4-5-20250929",
  inputTokens: 1_000_000,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  messages: 1,
  estCostUsd: 5,
  firstDay: "2026-10-09",
  lastDay: "2026-10-09",
  zone: "UTC",
  importedAt: "2026-11-10T00:00:00.000Z",
  ...over,
});

/** $5 of transcript cost on the history day and no transcript tokens: the cost is covered, the tokens remain. */
const COVERAGE = { provider: "claude", identity: "acct-a", day: "2026-10-09", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 5 } as const;

describe("loop 4 fix 2: model-history rows keep a covered cost at exactly zero", () => {
  test("single-day model history: $5 covered by $5 of transcripts never reprices 1M input tokens", () => {
    const events = extractHistoricalHistoryEvents([histRow({})], LIVE, { transcriptTotals: [COVERAGE] });
    const models = events.filter((e) => e.historicalKey?.startsWith("hh:models:"));
    expect(models.length).toBeGreaterThan(0);
    for (const e of models) expect(e.estCostUsd).toBe(0);
    expect(models.reduce((s, e) => s + e.inputTokens, 0)).toBe(1_000_000);
  });

  test("day-distributed model history: the same coverage emits $0 on every distributed day", () => {
    const tokenDay = (day: string): UsageHistoryStored =>
      histRow({ source: "host-snapshot-daily-tokens", day, model: null, firstDay: day, lastDay: day, inputTokens: 500_000, estCostUsd: 0 });
    const events = extractHistoricalHistoryEvents(
      [histRow({ firstDay: "2026-10-09", lastDay: "2026-10-10" }), tokenDay("2026-10-09"), tokenDay("2026-10-10")],
      LIVE,
      { transcriptTotals: [COVERAGE, { ...COVERAGE, day: "2026-10-10" }] },
    );
    const models = events.filter((e) => e.historicalKey?.startsWith("hh:models:"));
    expect(models.length).toBeGreaterThan(0);
    for (const e of models) expect(e.estCostUsd).toBe(0);
    expect(models.reduce((s, e) => s + e.inputTokens, 0)).toBe(1_000_000);
  });

  test("an uncovered model row still prices normally", () => {
    const events = extractHistoricalHistoryEvents([histRow({})], LIVE, {});
    const models = events.filter((e) => e.historicalKey?.startsWith("hh:models:"));
    expect(models.reduce((s, e) => s + (e.estCostUsd ?? 0), 0)).toBeCloseTo(5, 6);
  });

  test("the reconcile version is 10", () => {
    expect(HISTORICAL_HISTORY_RECONCILE_VERSION).toBeGreaterThanOrEqual(10);
  });
});

describe("loop 4 fix 3: one aggregate query for identity and pool cutoffs", () => {
  const T = (iso: string): Date => new Date(iso);

  test("one statement over gateway_usage; no lateral join and no unnest lookup", async () => {
    const { sql, texts } = mockSql(() => []);
    await loadLiveCutoffs(sql, 1000);
    const queries = texts.filter((t) => t.includes("FROM gateway_usage"));
    expect(queries).toHaveLength(1);
    const q = queries[0]!;
    expect(q).toContain("LEFT JOIN pool_apps pa ON pa.name = u.app");
    expect(q).toContain("bool_or(pa.name IS NOT NULL AND u.identity <> '-')");
    expect(q).toContain("jsonb_typeof(a.target) = 'string'");
    expect(q).toContain("GROUP BY u.provider, u.identity");
    expect(texts.join("\n")).not.toContain("CROSS JOIN LATERAL");
    expect(texts.join("\n")).not.toContain("unnest");
    expect(texts.filter((t) => t.includes("SET LOCAL statement_timeout"))).toHaveLength(1);
  });

  test("the pool cutoff is the earliest direct traffic of any pool member, not the first pool row", async () => {
    const { sql } = mockSql(() => [
      { provider: "claude", identity: "member-a", first_ts: T("2026-11-03T00:00:00Z"), is_pool_member: true },
      { provider: "claude", identity: "member-b", first_ts: T("2026-10-01T00:00:00Z"), is_pool_member: true },
      { provider: "claude", identity: "pinned-only", first_ts: T("2026-08-01T00:00:00Z"), is_pool_member: false },
      { provider: "openai", identity: "member-c", first_ts: T("2026-09-15T00:00:00Z"), is_pool_member: true },
    ]);
    const out = await loadLiveCutoffs(sql, 1000);
    expect(out.identities.get("claude\u0000pinned-only")).toBe(Date.parse("2026-08-01T00:00:00Z"));
    expect(out.pools.get("claude")).toBe(Date.parse("2026-10-01T00:00:00Z"));
    expect(out.pools.get("codex")).toBe(Date.parse("2026-09-15T00:00:00Z"));
  });

  test("explicit pool members replace the detected members of a provider", async () => {
    const { sql } = mockSql(() => [
      { provider: "claude", identity: "member-a", first_ts: T("2026-11-03T00:00:00Z"), is_pool_member: true },
      { provider: "claude", identity: "member-b", first_ts: T("2026-10-01T00:00:00Z"), is_pool_member: true },
    ]);
    const out = await loadLiveCutoffs(sql, 1000, new Map([["claude", new Set(["member-a"])]]));
    expect(out.pools.get("claude")).toBe(Date.parse("2026-11-03T00:00:00Z"));
  });

  test("the placeholder identity never marks a pool member", async () => {
    const { sql } = mockSql(() => [{ provider: "claude", identity: "-", first_ts: T("2026-10-01T00:00:00Z"), is_pool_member: false }]);
    const out = await loadLiveCutoffs(sql, 1000);
    expect(out.pools.size).toBe(0);
  });

  test("diagnostics use the unified query with a 12 s timeout and stay fail-open", async () => {
    const { sql, texts } = mockSql((t) => {
      if (t.includes("pool_apps")) throw new Error("canceling statement due to statement timeout");
      return [];
    });
    const diag = await readProjectsDiagnostics(sql, new Date("2026-12-01T00:00:00Z"));
    expect(diag.liveCutoffs.error).toContain("statement timeout");
    expect(texts).toContain("SET LOCAL statement_timeout = 12000");
  });
});

describe("loop 4 fix 1: session archive historical ingest", () => {
  const IDENTITY = "acct-a";
  const SESSION = "sess-synthetic-1";
  const CWD = "/srv/repositories/acme-org/ergon-repo";

  const usageLine = (ts: string, id: string, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      timestamp: ts,
      requestId: `req-${id}`,
      message: {
        id: `msg-${id}`,
        model: "claude-sonnet-4-5-20250929",
        usage: { input_tokens: 10_000, output_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
      ...extra,
    });

  /** Lines whose records carry the cwd and no `project` column anywhere (the April to August shape). */
  const LINES = [
    JSON.stringify({ type: "summary", cwd: CWD, timestamp: "2026-05-02T08:00:00.000Z" }),
    usageLine("2026-05-02T08:01:00.000Z", "one", { cwd: CWD }),
    usageLine("2026-05-02T08:02:00.000Z", "two", { cwd: CWD }),
  ];

  interface Ledger {
    keys: Map<string, { project: string | null }>;
    state: Map<string, { status: string; error: string | null; events: number }>;
    rewound: string | null;
    historyState: { version: number; fingerprint: string };
    historyStateDeleted: number;
    cutoffScans: number;
    objectReads: number;
  }

  interface HarnessOptions {
    lines?: string[];
    project: string | null;
    startedAt: string;
    preseedKeys?: string[];
    cwd?: string | null;
    identity?: string | null;
    liveFirstTs?: string;
    root?: string | null;
    relPath?: string | null;
    pool?: string | null;
    /** Added to the stored `object_bytes` of the second part (a truncated or padded object). */
    objectBytesDelta?: number;
    /** Flips one byte inside the second stored object (same length: only age can notice). */
    flipSecondObject?: boolean;
    wrongKey?: boolean;
    bulkIdentities?: string[];
    checkpointIdentity?: string;
    savedAccounts?: unknown[];
  }

  async function harness(over: HarnessOptions) {
    const keys = await makeKeys();
    const objects = new FakeObjects();
    const rows = await storeParts(objects, keys.recipient, "f1", over.lines ?? LINES, 2);
    const committed = rows[rows.length - 1]!.endOffset;
    const historyState = {
      version: HISTORICAL_HISTORY_RECONCILE_VERSION,
      fingerprint: bedrockRegistryFingerprint([], ["Bedrock", "Codex"]),
    };
    const ledger: Ledger = {
      keys: new Map(), state: new Map(), rewound: null, historyState, historyStateDeleted: 0, cutoffScans: 0, objectReads: 0,
    };
    for (const k of over.preseedKeys ?? []) ledger.keys.set(k, { project: null });
    const { sql } = mockSql((text, values) => {
      if (text.includes("post_cutoff_candidates") && !over.bulkIdentities) return [];
      if (text.includes("SELECT f.session_ref AS session")) return [];
      if (text.includes("FROM ais_session_file f")) {
        const bulk = text.includes("post_cutoff_candidates");
        if (ledger.state.has(bulk ? "8" : "7")) return [];
        return [{
          id: bulk ? "8" : "7",
          kind: "claude",
          checkpoint_identity: over.checkpointIdentity,
          identity: over.identity === undefined ? IDENTITY : over.identity,
          root: over.root === undefined ? null : over.root,
          rel_path: bulk ? over.relPath?.replace(SESSION, "second-session") : over.relPath ?? null,
          pool: over.pool === undefined ? null : over.pool,
          session_ref: bulk ? "second-session" : SESSION,
          generation: 0,
          committed_bytes: committed,
          cwd: over.cwd === undefined ? null : over.cwd,
          project: over.project,
          started_at: new Date(over.startedAt),
        }];
      }
      if (text.includes("pool_apps")) {
        ledger.cutoffScans += 1;
        return [{ provider: "claude", identity: IDENTITY, first_ts: new Date(over.liveFirstTs ?? "2026-11-02T00:00:00Z"), is_pool_member: false }];
      }
      if (text.includes("FROM ais_session_part")) {
        return rows.map((r, i) => ({
          file_id: "7",
          start_offset: r.startOffset,
          end_offset: r.endOffset,
          plain_bytes: r.plainBytes,
          object_bytes: r.objectBytes + (i === 1 ? (over.objectBytesDelta ?? 0) : 0),
          plain_sha256: r.plainSha256,
          object_key: r.objectKey,
        }));
      }
      if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
      if (text.includes("INSERT INTO gateway_usage_historical_session_state")) {
        if (over.bulkIdentities && text.includes("FROM unnest")) {
          over.bulkIdentities.push(...values[2] as string[]);
          ledger.state.set("8", { status: "done", error: "post_cutoff", events: 0 });
          return [{ ok: 1 }];
        }
        over.savedAccounts?.push(values[2]);
        ledger.state.set(String(values[0]), { status: String(values[8]), error: (values[9] as string | null) ?? null, events: Number(values[6]) });
        return [];
      }
      if (text.includes("INSERT INTO gateway_usage ")) {
        const inserted: Array<{ ok: number }> = [];
        for (const r of values[0] as Array<{ historical_key: string; project: string | null }>) {
          if (ledger.keys.has(r.historical_key)) continue;
          ledger.keys.set(r.historical_key, { project: r.project });
          inserted.push({ ok: 1 });
        }
        return inserted;
      }
      if (text.includes("UPDATE gateway_usage_projects_state")) {
        ledger.rewound = String(values[0]);
        return [];
      }
      if (text.includes("UPDATE gateway_usage_historical_history_state SET reconcile_version = 0")) {
        ledger.historyState.version = 0;
        return [];
      }
      if (text.includes("DELETE FROM gateway_usage_historical_history_state")) {
        ledger.historyStateDeleted += 1;
        return [];
      }
      return [];
    });
    const counted = {
      read: async (key: string) => {
        ledger.objectReads += 1;
        const bytes = await objects.read(key);
        if (over.flipSecondObject && key === rows[1]!.objectKey) {
          const copy = new Uint8Array(bytes);
          copy[Math.floor(copy.length / 2)]! ^= 0xff;
          return copy;
        }
        return bytes;
      },
    };
    const other = over.wrongKey ? (await makeKeys()).identity : keys.identity;
    return { sql, ledger, archive: { parts: counted, ageIdentity: other } };
  }

  test("streams and decrypts parts, finds the project from cwd lines when the project column is NULL, and rewinds", async () => {
    const h = await harness({ project: null, startedAt: "2026-05-02T08:00:00Z" });
    const res = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(res.eventsInserted).toBe(2);
    expect(res.sessionFilesProcessed).toBe(1);
    expect(res.minInsertedTs).toBe("2026-05-02T08:01:00.000Z");
    expect(h.ledger.objectReads).toBe(2);
    expect(h.ledger.keys.size).toBe(2);
    for (const v of h.ledger.keys.values()) expect(v.project).toBe("acme-org/ergon-repo");
    expect(h.ledger.rewound).toBe("2026-05-02T08:01:00.000Z");
    expect(h.ledger.historyState).toEqual({ version: 0, fingerprint: bedrockRegistryFingerprint([], ["Bedrock", "Codex"]) });
    expect(h.ledger.historyStateDeleted).toBe(0);
    expect(h.ledger.state.get("7")).toEqual({ status: "done", error: null, events: 2 });
  });

  test("uses the row cwd as the project fallback when the lines carry no folder", async () => {
    const h = await harness({
      lines: [usageLine("2026-05-02T08:01:00.000Z", "one")],
      project: null,
      cwd: CWD,
      startedAt: "2026-05-02T08:00:00Z",
    });
    const res = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(res.eventsInserted).toBe(1);
    expect([...h.ledger.keys.values()].map((v) => v.project)).toEqual(["acme-org/ergon-repo"]);
  });

  test("a session already in ais_transcript_file inserts nothing: the tr: keys are identical", async () => {
    const transcriptEvents = extractHistoricalTranscriptEvents({
      tool: "claude",
      identity: IDENTITY,
      sessionId: SESSION,
      projectKey: "_",
      text: LINES.join("\n") + "\n",
    });
    const trKeys = transcriptEvents.map((e) => e.historicalKey!);
    expect(trKeys.length).toBe(2);
    expect(trKeys.every((k) => k.startsWith("tr:claude:acct-a:sess-synthetic-1:"))).toBe(true);
    const h = await harness({ project: null, startedAt: "2026-05-02T08:00:00Z", preseedKeys: trKeys });
    const res = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(res.eventsInserted).toBe(0);
    expect(h.ledger.keys.size).toBe(2);
    expect(h.ledger.rewound).toBeNull();
    expect(h.ledger.state.get("7")?.events).toBe(0);
    // A second tick finds the file processed at its current size: nothing more is read.
    const reads = h.ledger.objectReads;
    const again = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(again.eventsInserted).toBe(0);
    expect(h.ledger.objectReads).toBe(reads);
  });

  test("a session that started after the identity's live cutoff is marked post_cutoff without reading an object", async () => {
    const h = await harness({ project: null, startedAt: "2026-11-20T00:00:00Z", liveFirstTs: "2026-11-02T00:00:00Z" });
    const res = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(res.eventsInserted).toBe(0);
    expect(h.ledger.objectReads).toBe(0);
    expect(h.ledger.state.get("7")).toEqual({ status: "done", error: "post_cutoff", events: 0 });
  });

  test("a stored account or checkpoint cannot validate another Claude session in either import path", async () => {
    const dir = "/srv/fixture/.claude/identities/custom-dir";
    const loadClaudeRegistry = async () => ({ registry: new Map([[dir, IDENTITY]]), fingerprint: "fixture", excluded: 0 });
    const key = "-srv-repositories-acme-org-ergon-repo";
    for (const prefix of ["", "/projects", "/projects/" + key]) {
      const relPath = ("/projects/" + key + "/wrong-session.jsonl").slice(prefix.length + 1);
      for (const checkpointIdentity of [undefined, IDENTITY]) {
        const bulkIdentities: string[] = [];
        const savedAccounts: unknown[] = [];
        const file = { project: null, root: dir + prefix, relPath, identity: checkpointIdentity ? null : IDENTITY, checkpointIdentity, savedAccounts };
        const early = await harness({ ...file, startedAt: "2026-05-02T08:00:00Z" });
        await ingestHistoricalUsageBatch(early.sql, { sessionsArchive: early.archive, loadClaudeRegistry });
        expect(early.ledger.objectReads).toBe(0);
        expect(early.ledger.keys.size).toBe(0);
        expect(early.ledger.state.get("7")).toEqual({ status: "skipped", error: "native_unproven", events: 0 });
        expect(savedAccounts).toEqual([checkpointIdentity ?? null]);
        const late = await harness({ ...file, startedAt: "2026-11-20T00:00:00Z", bulkIdentities });
        await ingestHistoricalUsageBatch(late.sql, { sessionsArchive: late.archive, loadClaudeRegistry });
        expect(bulkIdentities).toEqual([]);
        expect(late.ledger.state.get("7")?.error).toBe("native_unproven");
      }
    }
  });

  test("normal and bulk imports keep identical Claude keys across all three native project roots", async () => {
    const dir = "/srv/fixture/.claude/identities/custom-dir";
    const loadClaudeRegistry = async () => ({ registry: new Map([[dir, IDENTITY]]), fingerprint: "fixture", excluded: 0 });
    const key = "-srv-repositories-acme-org-ergon-repo";
    const name = SESSION + ".jsonl";
    let original: string[] | undefined;
    for (const [root, relPath] of [
      [dir + "/projects/" + key, name],
      [dir + "/projects", key + "/" + name],
      [dir, "projects/" + key + "/" + name],
    ] as const) {
      const file = { project: null, identity: null, root, relPath };
      const early = await harness({ ...file, startedAt: "2026-05-02T08:00:00Z" });
      await ingestHistoricalUsageBatch(early.sql, { sessionsArchive: early.archive, loadClaudeRegistry });
      const keys = [...early.ledger.keys.keys()];
      expect(keys).toHaveLength(2);
      for (const id of keys) expect(id.startsWith(`tr:claude:${IDENTITY}:${SESSION}:`)).toBe(true);
      original ??= keys;
      expect(keys).toEqual(original);
      const bulkIdentities: string[] = [];
      const late = await harness({ ...file, startedAt: "2026-11-20T00:00:00Z", bulkIdentities });
      await ingestHistoricalUsageBatch(late.sql, { sessionsArchive: late.archive, loadClaudeRegistry });
      expect(bulkIdentities).toEqual([IDENTITY]);
      expect(late.ledger.objectReads).toBe(0);
      expect(late.ledger.keys.size).toBe(0);
    }
  });

  test("events at or after the live cutoff are never inserted even from an old session", async () => {
    const h = await harness({ project: null, startedAt: "2026-05-02T08:00:00Z", liveFirstTs: "2026-05-02T08:01:30.000Z" });
    const res = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(res.eventsInserted).toBe(1);
    expect(res.minInsertedTs).toBe("2026-05-02T08:01:00.000Z");
  });

  test("a file without an identity is recorded as skipped, never dropped silently", async () => {
    const h = await harness({ project: null, startedAt: "2026-05-02T08:00:00Z", identity: null });
    const res = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(res.eventsInserted).toBe(0);
    expect(h.ledger.objectReads).toBe(0);
    expect(h.ledger.state.get("7")).toEqual({ status: "skipped", error: "no_identity", events: 0 });
  });

  const REL = "projects/-srv-repositories-acme-org-ergon-repo/sess-synthetic-1.jsonl";

  test("identity NULL in the row: derived from the root and deduplicated against the transcript archive", async () => {
    const transcriptEvents = extractHistoricalTranscriptEvents({
      tool: "claude",
      identity: IDENTITY,
      sessionId: SESSION,
      projectKey: "_",
      text: LINES.join("\n") + "\n",
    });
    const trKeys = transcriptEvents.map((e) => e.historicalKey!);
    const h = await harness({
      project: null,
      startedAt: "2026-05-02T08:00:00Z",
      identity: null,
      root: "/srv/synthetic-home/.ais/identities/claude/acct-a",
      relPath: REL,
      preseedKeys: trKeys,
    });
    const res = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(res.eventsInserted).toBe(0);
    expect(h.ledger.keys.size).toBe(2);
    expect(h.ledger.state.get("7")).toEqual({ status: "done", error: null, events: 0 });
  });

  test("identity NULL and nothing preseeded: events insert under the derived identity key", async () => {
    const h = await harness({ project: null, startedAt: "2026-05-02T08:00:00Z", identity: null, root: "/srv/synthetic-home/.claude-acct-a", relPath: REL });
    const res = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(res.eventsInserted).toBe(2);
    expect([...h.ledger.keys.keys()].every((k) => k.startsWith("tr:claude:acct-a:sess-synthetic-1:"))).toBe(true);
  });

  test("identity derivation matches classifyTranscript and handles pool and bare roots", () => {
    const rel = "projects/-srv-repositories-acme-org-ergon-repo/sess-synthetic-1.jsonl";
    const viaClassify = classifyTranscript(`claude/acct-a/${rel}`)!;
    expect(deriveSessionIdentity({ kind: "claude", root: "/srv/h/.ais/identities/claude/acct-a", relPath: rel })).toBe(viaClassify.identity);
    expect(deriveSessionIdentity({ kind: "claude", root: "/srv/h", relPath: `claude/acct-a/${rel}` })).toBe(viaClassify.identity);
    expect(deriveSessionIdentity({ kind: "claude", root: "/srv/h/claude/acct-a.projects", relPath: "x/y.jsonl" })).toBe("acct-a");
    expect(deriveSessionIdentity({ kind: "claude", root: "/srv/h/.claude-acct-a/projects", relPath: rel })).toBe("acct-a");
    expect(deriveSessionIdentity({ kind: "codex", root: "/srv/h/.codex-acct-b", relPath: "sessions/2026/05/02/rollout-x.jsonl" })).toBe("acct-b");
    expect(deriveSessionIdentity({ kind: "claude", root: "/data/pool", relPath: rel, pool: "swap" })).toBe("swap");
    expect(deriveSessionIdentity({ kind: "claude", root: "/srv/h/.claude", relPath: rel })).toBe("default");
    expect(deriveSessionIdentity({ kind: "claude", root: "/srv/h/.claude", relPath: rel, identity: " stored " })).toBe("stored");
    expect(deriveSessionIdentity({ kind: "claude", root: "", relPath: rel })).toBeNull();
    expect(deriveSessionProjectKey("claude", rel)).toBe(viaClassify.projectKey);
    expect(deriveSessionProjectKey("claude", "claude/acct-a.projects/key/s.jsonl")).toBe("key");
    expect(deriveSessionProjectKey("codex", "sessions/2026/05/02/rollout-x.jsonl")).toBe("_");
  });

  test("Claude archive layouts keep their original keys and reject unrecognised session paths", () => {
    const key = encodeURIComponent("C:\\work\\repositories\\Fixture-Org\\Fixture-Repo");
    const tail = `${key}/session/subagents/nested/agent-helper.jsonl`;
    for (const prefix of ["projects/", "claude/acct-a/projects/", "claude/acct-a.projects/", ""]) {
      expect(deriveSessionProjectKey("claude", `${prefix}${tail}`)).toBe(key);
    }
    expect(classifyTranscript(`claude/acct-a/projects/${tail}`)).toMatchObject({ projectKey: key, sessionId: "session/helper" });
    expect(decodeProjectKey(key)).toBe("fixture-org/fixture-repo");
    expect(decodeProjectKey(encodeURIComponent("/srv/repositories/Fixture-Org/Fixture-Repo/.."))).toBeUndefined();
    expect(decodeProjectKey(encodeURIComponent(key))).toBeUndefined();
    expect(deriveSessionProjectKey("claude", `backup/projects/${tail}`)).toBe("_");
    expect(deriveSessionProjectKey("claude", `projects/${key}/../session.jsonl`)).toBe("_");
    expect(deriveSessionProjectKey("claude", `projects/${key}/notes/session.jsonl`)).toBe("_");
  });

  test("an underivable identity stays no_identity and is retried later, never dropped", async () => {
    const h = await harness({ project: null, startedAt: "2026-05-02T08:00:00Z", identity: null, root: "", relPath: REL });
    await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(h.ledger.state.get("7")).toEqual({ status: "skipped", error: "no_identity", events: 0 });
    const { sql, texts } = mockSql(() => []);
    await ingestHistoricalUsageBatch(sql, { sessionsArchive: { parts: new FakeObjects(), ageIdentity: "unused" } });
    expect(texts.find((t) => t.includes("FROM ais_session_file f"))).toContain("s.error = 'no_identity'");
  });

  test("a truncated part is corrupt_part before decryption and does not abort the batch", async () => {
    const h = await harness({ project: null, startedAt: "2026-05-02T08:00:00Z", objectBytesDelta: -5 });
    const res = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(res.eventsInserted).toBe(0);
    expect(h.ledger.state.get("7")).toEqual({ status: "skipped", error: "corrupt_part", events: 0 });
  });

  test("one undecryptable part is corrupt_part while other parts decrypt; a wrong key fails the pass", async () => {
    const h = await harness({ project: null, startedAt: "2026-05-02T08:00:00Z", flipSecondObject: true });
    await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(h.ledger.state.get("7")).toEqual({ status: "skipped", error: "corrupt_part", events: 0 });
    const wrong = await harness({ project: null, startedAt: "2026-05-02T08:00:00Z", wrongKey: true });
    await expect(ingestHistoricalUsageBatch(wrong.sql, { sessionsArchive: wrong.archive })).rejects.toThrow();
    expect(wrong.ledger.state.size).toBe(0);
  });

  test("an idle tick (no candidate) never scans the ledger for cutoffs", async () => {
    const h = await harness({ project: null, startedAt: "2026-05-02T08:00:00Z" });
    await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    const scans = h.ledger.cutoffScans;
    await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(h.ledger.cutoffScans).toBe(scans);
  });

  test("the candidate query is bounded, newest-copy only, and limited to the supported tools", async () => {
    const { sql, texts } = mockSql(() => []);
    await ingestHistoricalUsageBatch(sql, { sessionsArchive: { parts: new FakeObjects(), ageIdentity: "unused" }, maxFiles: 7 });
    const q = texts.find((t) => t.includes("FROM ais_session_file f"))!;
    expect(q).toContain("f.kind = ANY(");
    expect(q).toContain("gateway_usage_historical_session_state s ON s.file_id = f.id");
    expect(q).toContain("NOT EXISTS");
    expect(q).toContain("LIMIT ?");
  });

  test("without a session archive no session statement runs (local mode degrades cleanly)", async () => {
    const { sql, texts } = mockSql(() => []);
    await ingestHistoricalUsageBatch(sql, {});
    expect(texts.join("\n")).not.toContain("ais_session_file f");
    expect(texts.join("\n")).not.toContain("gateway_usage_historical_session_state");
  });

  test("migration 0067 is registered in pg-store and creates the state table", async () => {
    const store = await Bun.file(new URL("../../src/gateway/pg-store.ts", import.meta.url)).text();
    expect(store).toContain("0067_usage_historical_session_state.sql");
    expect(store).toContain('version: "0067_usage_historical_session_state"');
    const sqlText = await Bun.file(new URL("../../src/gateway/migrations/0067_usage_historical_session_state.sql", import.meta.url)).text();
    expect(sqlText).toContain("CREATE TABLE IF NOT EXISTS gateway_usage_historical_session_state");
    for (const col of ["file_id", "session_key", "tool", "identity", "generation", "events_ingested", "project", "status", "error", "updated_at"]) {
      expect(sqlText).toContain(col);
    }
  });

  test("the console wires the sessions reader config into the ingest as an optional archive", () => {
    const base: Record<string, string | undefined> = {
      AIS_TRANSCRIPT_DATABASE_URL: "postgres://reader.example.com/ais",
      AIS_TRANSCRIPT_STORE_URL: "http://store.example.com",
      AIS_TRANSCRIPT_READ_ACCESS_KEY_ID: "SYNTHETIC_FIXTURE_READ_KEY",
      AIS_TRANSCRIPT_READ_SECRET_ACCESS_KEY: "SYNTHETIC_FIXTURE_READ_SECRET",
      AIS_TRANSCRIPT_AGE_IDENTITY: "AGE-SECRET-KEY-SYNTHETIC_FIXTURE",
    };
    expect(sessionsArchiveFromConfig({ sessions: undefined })).toBeUndefined();
    expect(historicalIngestConfigFromEnv(base)?.sessions).toBeUndefined();
    const withSessions = historicalIngestConfigFromEnv({
      ...base,
      AIS_GATEWAY_DATABASE_URL: "postgres://writer.example.com/ais",
      AIS_SESSIONS_S3_ENDPOINT: "http://store.example.com",
      AIS_SESSIONS_S3_BUCKET: "bucket-a",
      AIS_SESSIONS_S3_ACCESS_KEY_ID: "SYNTHETIC_FIXTURE_SESSIONS_KEY",
      AIS_SESSIONS_S3_SECRET_ACCESS_KEY: "SYNTHETIC_FIXTURE_SESSIONS_SECRET",
      AIS_SESSIONS_AGE_IDENTITY: "AGE-SECRET-KEY-SYNTHETIC_FIXTURE",
    })!;
    expect(withSessions.sessions?.bucket).toBe("bucket-a");
    expect(sessionsArchiveFromConfig(withSessions)?.ageIdentity).toBe("AGE-SECRET-KEY-SYNTHETIC_FIXTURE");
  });

  test("enables sessions without AIS_SESSIONS_DATABASE_URL or AIS_GATEWAY_DATABASE_URL", () => {
    const cfg = historicalIngestConfigFromEnv({
      AIS_TRANSCRIPT_DATABASE_URL: "postgres://reader.example.com/ais",
      AIS_TRANSCRIPT_STORE_URL: "http://store.example.com",
      AIS_TRANSCRIPT_READ_ACCESS_KEY_ID: "SYNTHETIC_FIXTURE_READ_KEY",
      AIS_TRANSCRIPT_READ_SECRET_ACCESS_KEY: "SYNTHETIC_FIXTURE_READ_SECRET",
      AIS_TRANSCRIPT_AGE_IDENTITY: "AGE-SECRET-KEY-SYNTHETIC_FIXTURE",
      AIS_GATEWAY_STORE_DATABASE_URL: "postgres://store.example.com/ais",
      AIS_SESSIONS_S3_ENDPOINT: "http://store.example.com",
      AIS_SESSIONS_S3_BUCKET: "bucket-a",
      AIS_SESSIONS_S3_ACCESS_KEY_ID: "SYNTHETIC_FIXTURE_SESSIONS_KEY",
      AIS_SESSIONS_S3_SECRET_ACCESS_KEY: "SYNTHETIC_FIXTURE_SESSIONS_SECRET",
      AIS_SESSIONS_AGE_IDENTITY: "AGE-SECRET-KEY-SYNTHETIC_FIXTURE",
    })!;
    expect(cfg.databaseUrl).toBe("postgres://store.example.com/ais");
    expect(cfg.sessions?.bucket).toBe("bucket-a");
  });
});
