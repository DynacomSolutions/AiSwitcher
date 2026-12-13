import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { projectFromCwd } from "../../src/cli/sessions/indexer-shared.ts";
import {
  deriveSessionProjectKey,
  extractHistoricalHistoryEvents,
  extractHistoricalTranscriptEvents,
  splitBedrockHistoryByProject,
  type HistoricalUsageEvent,
  type UnpricedProjectDayTotal,
} from "../../src/gateway/historical-ingest.ts";
import {
  HISTORICAL_HISTORY_RECONCILE_VERSION,
  HISTORICAL_SESSION_ATTRIBUTION_VERSION,
  dedupeChunkByConflictKey,
  ingestHistoricalUsageBatch,
  insertEventsInTx,
} from "../../src/gateway/historical-ingest-pg.ts";
import { readProjectsDiagnostics } from "../../src/gateway/projects-diagnostics-pg.ts";
import { PROJECTS_ROLLUP_INSERT_SQL, rollupSessionLabel } from "../../src/gateway/projects-rollup-pg.ts";
import { extractCanonicalRepoProjects } from "../../src/gateway/transcripts/shipper.ts";
import type { UsageHistoryStored } from "../../src/gateway/types.ts";
import { validProjectLabel } from "../../src/shared/project-label.ts";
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
    if (Array.isArray(first) && !("raw" in first)) return first;
    return run((first as TemplateStringsArray).join("?"), rest);
  }, {
    unsafe: (text: string) => run(text, []),
    begin: (...a: unknown[]) => (a[a.length - 1] as (tx: unknown) => Promise<unknown>)(sql),
    close: async () => undefined,
  });
  return { sql: sql as unknown as SQL, texts };
}

const tokenCount = (ts: string, input: number, output: number): string =>
  JSON.stringify({
    type: "event_msg",
    timestamp: ts,
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output },
        total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output },
      },
    },
  });

describe("loop 5 part 1: Codex git remote and Claude project key", () => {
  const codexText = (payload: Record<string, unknown>): string =>
    [
      JSON.stringify({ type: "session_meta", payload }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.2-codex" } }),
      tokenCount("2026-10-12T10:00:00.000Z", 3000, 100),
    ].join("\n") + "\n";
  const extract = (text: string) => extractHistoricalTranscriptEvents({ tool: "codex", identity: "acct-codex", sessionId: "codex-git-1", projectKey: "_", text });

  test("a short checkout path falls back to git.repository_url", () => {
    const events = extract(codexText({ id: "codex-git-1", cwd: "/Users/user/code/app", git: { repository_url: "https://example.com/acme-org/acme-app.git" } }));
    expect(events).toHaveLength(1);
    expect(events[0]!.project).toBe("acme-org/acme-app");
  });

  test("git.url and payload.repository_url are read as well", () => {
    expect(extract(codexText({ id: "codex-git-1", cwd: "/Users/user/code/app", git: { url: "https://example.com/acme-org/acme-two.git" } }))[0]!.project).toBe("acme-org/acme-two");
    expect(extract(codexText({ id: "codex-git-1", cwd: "/Users/user/code/app", repository_url: "https://example.com/acme-org/acme-three" }))[0]!.project).toBe("acme-org/acme-three");
  });

  test("a folder and remote that name different repositories leave the project blank", () => {
    const events = extract(codexText({ id: "codex-git-1", cwd: "/srv/repositories/acme-org/acme-app", git: { repository_url: "https://example.com/acme-org/other-app.git" } }));
    expect(events[0]!.project).toBeNull();
  });

  test("a remote that is a filesystem path gives no project", () => {
    const events = extract(codexText({ cwd: "/Users/user/code/app", git: { repository_url: "file:///Users/user/code/app" } }));
    expect(events[0]!.project).toBeNull();
  });

  test("remote evidence fills only a blank project for the same native session", () => {
    const repository_url = "https://example.com/Fixture-Org/Fixture-Repo.git";
    const text = codexText({ id: "codex-native-1", cwd: "/srv/short-checkout", git: { repository_url } });
    const input = {
      tool: "codex", identity: "fixture-account", sessionId: "codex-native-1", projectKey: "_",
      requireMatchingSessionMeta: true, text,
    };
    const supported = extractHistoricalTranscriptEvents(input);
    const mismatch = extractHistoricalTranscriptEvents({ ...input, text: text.replace("codex-native-1", "codex-other") });
    const independent = extractHistoricalTranscriptEvents({ ...input, detectedProject: "fixture-org/independent" });
    expect(supported).toHaveLength(1);
    expect(supported[0]).toMatchObject({ project: "fixture-org/fixture-repo", identity: input.identity, sessionKey: input.sessionId });
    expect(mismatch).toEqual(supported.map((event) => ({ ...event, project: null })));
    expect(independent).toEqual(supported.map((event) => ({ ...event, project: "fixture-org/independent" })));
    expect(JSON.stringify(supported)).not.toContain(repository_url);
    const conflicting = codexText({
      id: input.sessionId, cwd: "/srv/short-checkout", git: { repository_url, url: "https://example.com/fixture-org/other" },
    });
    expect(extractHistoricalTranscriptEvents({ ...input, text: conflicting })).toEqual(mismatch);
    const payloadProject = (project: string, id = input.sessionId) => codexText({
      id, cwd: "/srv/short-checkout", project, git: { repository_url },
    });
    expect(extractHistoricalTranscriptEvents({ ...input, text: payloadProject("Fixture-Org/Fixture-Repo") })).toEqual(supported);
    for (const text of [payloadProject("fixture-org/other"), payloadProject("fixture-org/fixture-repo", "other-native")]) {
      expect(extractHistoricalTranscriptEvents({ ...input, text })).toEqual(mismatch);
      expect(extractHistoricalTranscriptEvents({ ...input, text, detectedProject: "fixture-org/independent" })).toEqual(independent);
    }
  });

  test("deriveSessionProjectKey reads an encoded project folder at the start of the path", () => {
    expect(deriveSessionProjectKey("claude", "-Users-developer-code-app/session-1.jsonl")).toBe("-Users-developer-code-app");
    expect(deriveSessionProjectKey("claude", "projects/-Users-developer-code-app/session-1.jsonl")).toBe("-Users-developer-code-app");
    expect(deriveSessionProjectKey("claude", "session-1.jsonl")).toBe("_");
    expect(deriveSessionProjectKey("codex", "-Users-developer-code-app/session-1.jsonl")).toBe("_");
  });
});

describe("loop 5 part 1: session archive recovery and the versioned repair pass", () => {
  const SESSION = "sess-synthetic-5";
  const LINES = [
    JSON.stringify({ type: "summary", timestamp: "2026-05-02T08:00:00.000Z" }),
    JSON.stringify({
      timestamp: "2026-05-02T08:01:00.000Z",
      requestId: "req-1",
      message: { id: "msg-1", model: "claude-sonnet-4-5-20250929", usage: { input_tokens: 10_000, output_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }),
  ];

  interface Options {
    splitRoot?: boolean;
    checkpoint?: string;
    relPath?: string;
    parentRef?: string | null;
    paths?: Array<{ pool?: string; root: string | null; rel_path: string | null }>;
    parents?: Array<{ identity?: string; project: string | null; cwd: string | null; generation: number }>;
  }

  async function harness(over: Options) {
    const keys = await makeKeys();
    const objects = new FakeObjects();
    const rows = await storeParts(objects, keys.recipient, "f5", LINES, 2);
    const committed = rows[rows.length - 1]!.endOffset;
    const existing = new Map<string, { project: string | null; tokens: number }>();
    const written: { stateAttribution: number | null; rewound: string | null; historyReset: number } = { stateAttribution: null, rewound: null, historyReset: 0 };
    const historyState = { version: HISTORICAL_HISTORY_RECONCILE_VERSION, fingerprint: "synthetic-registry-fingerprint" };
    const { sql, texts } = mockSql((text, values) => {
      if (text.includes("post_cutoff_candidates")) return [];
      if (text.includes("FROM ais_session_file f")) {
        return [{
          id: "9", kind: "claude", identity: over.splitRoot ? null : "acct-a", checkpoint_identity: over.checkpoint, root: over.splitRoot ? "/srv/archive/claude" : null, rel_path: over.relPath ?? null, pool: null, session_ref: SESSION,
          parent_ref: over.parentRef ?? null, generation: 0, committed_bytes: committed, cwd: null, project: null, started_at: new Date("2026-05-02T08:00:00Z"),
        }];
      }
      if (text.includes("FROM ais_session_path")) return over.paths ?? [];
      if (text.includes("session_ref = ?") && text.includes("FROM ais_session_file")) return over.parents ?? [];
      if (text.includes("pool_apps")) return [{ provider: "claude", identity: "acct-a", first_ts: new Date("2026-11-02T00:00:00Z"), is_pool_member: false }];
      if (text.includes("FROM ais_session_part")) {
        return rows.map((r) => ({ file_id: "9", start_offset: r.startOffset, end_offset: r.endOffset, plain_bytes: r.plainBytes, object_bytes: r.objectBytes, plain_sha256: r.plainSha256, object_key: r.objectKey }));
      }
      if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
      if (text.includes("INSERT INTO gateway_usage_historical_session_state")) {
        written.stateAttribution = Number(values[10]);
        return [];
      }
      if (text.includes("INSERT INTO gateway_usage ")) {
        expect(text).toContain("DO UPDATE SET");
        // A replay may reactivate a row and fill a blank project.
        expect(text).toContain("THEN EXCLUDED.project ELSE gateway_usage.project END");
        expect(text).not.toMatch(/input_tokens\s*=\s*EXCLUDED/);
        expect(text).not.toMatch(/est_cost_usd\s*=\s*EXCLUDED/);
        expect(text).toContain("COALESCE(trim(gateway_usage.project), '') = ''");
        expect(text).toContain("NULLIF(trim(EXCLUDED.project), '') IS NOT NULL");
        const out: Array<{ ts: Date; inserted: boolean }> = [];
        for (const r of values[0] as Array<{ historical_key: string; project: string | null; ts: string; input_tokens: number }>) {
          const prev = existing.get(r.historical_key);
          if (!prev) {
            existing.set(r.historical_key, { project: r.project, tokens: r.input_tokens });
            out.push({ ts: new Date(r.ts), inserted: true });
          } else if ((prev.project ?? "") === "" && r.project) {
            prev.project = r.project;
            out.push({ ts: new Date(r.ts), inserted: false });
          }
        }
        return out;
      }
      if (text.includes("UPDATE gateway_usage_projects_state")) {
        written.rewound = String(values[0]);
        return [];
      }
      if (text.includes("UPDATE gateway_usage_historical_history_state SET reconcile_version = 0")) {
        expect(text).toContain("WHERE reconcile_version <> 0");
        if (historyState.version !== 0) written.historyReset += 1;
        historyState.version = 0;
        return [];
      }
      return [];
    });
    return { sql, texts, existing, written, historyState, archive: { parts: objects, ageIdentity: keys.identity } };
  }

  test("the candidate query re-reads finished, project-less sessions below the attribution version", async () => {
    const h = await harness({});
    await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    const q = h.texts.find((t) => t.includes("FROM ais_session_file f"))!;
    expect(q).toContain("f.parent_ref");
    expect(q).toContain("s.status = 'done'");
    expect(q).toContain("COALESCE(s.error, '') <> 'post_cutoff'");
    expect(q).toContain("s.project IS NULL");
    expect(q).toContain("s.attribution_version <");
    expect(HISTORICAL_SESSION_ATTRIBUTION_VERSION).toBe(6);
    expect(h.written.stateAttribution).toBe(HISTORICAL_SESSION_ATTRIBUTION_VERSION);
  });

  test("the importer repairs blank historical usage from a project-relative lossless Claude path", async () => {
    const key = encodeURIComponent("/srv/repositories/.worktrees/Fixture-Org/task/Fixture-Repo");
    const relPath = `${key}/${SESSION}.jsonl`;
    const h = await harness({ relPath });
    await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect([...h.existing.values()]).toEqual([{ project: "fixture-org/fixture-repo", tokens: 10_000 }]);
    await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect([...h.existing.values()]).toEqual([{ project: "fixture-org/fixture-repo", tokens: 10_000 }]);
  });

  const copy = (repo = "acme-app", account = "acct-a", session = SESSION) => ({
    root: "/srv/archive",
    rel_path: `claude/${account}.projects/${encodeURIComponent("/srv/repositories/acme-org/" + repo)}/${session}.jsonl`,
  });

  test("a project-rooted archive requires the exact account, encoded folder and session", async () => {
    const key = encodeURIComponent("/srv/repositories/acme-org/acme-app");
    for (const [root, file, accepted] of [
      [`claude/acct-a.projects/${key}`, SESSION, true],
      [`claude/acct-a/projects/${key}`, SESSION, true],
      [`claude/acct-b/projects/${key}`, SESSION, false],
      [`claude/acct-a/projects/${key}`, "other-session", false],
      [`backup/acct-a/projects/${key}`, SESSION, false],
      [`claude/acct-a/projects/${key}`, "../" + SESSION, false],
    ] as const) {
      const h = await harness({ paths: [{ root: "/srv/archive/" + root, rel_path: file + ".jsonl" }] });
      for (let pass = 0; pass < 2; pass++) {
        await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
        expect([...h.existing.values()]).toEqual([{ project: accepted ? "acme-org/acme-app" : null, tokens: 10_000 }]);
      }
    }
  });

  test("a new split root uses its account and a replay preserves its original key", async () => {
    const relPath = copy().rel_path.slice("claude/".length);
    for (const checkpoint of [undefined, "default"]) {
      const h = await harness({ relPath, splitRoot: true, checkpoint });
      await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
      expect([...h.existing.keys()][0]).toContain("tr:claude:" + (checkpoint ?? "acct-a") + ":");
      expect([...h.existing.values()]).toEqual([{ project: checkpoint ? null : "acme-org/acme-app", tokens: 10_000 }]);
    }
  });

  test("a split Claude root verifies the account and session before replay", async () => {
    for (const [prefix, expected] of [["acct-a.projects", true], ["acct-a/projects", true], ["acct-b.projects", false]] as const) {
      const key = encodeURIComponent("/srv/repositories/acme-org/acme-app");
      const h = await harness({ paths: [{ root: "/srv/archive/claude", rel_path: `${prefix}/${key}/${SESSION}.jsonl` }] });
      for (let pass = 0; pass < 2; pass++) {
        await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
        expect([...h.existing.values()]).toEqual([{ project: expected ? "acme-org/acme-app" : null, tokens: 10_000 }]);
      }
    }
  });

  test("a verified alternate folder supplies its own project, even with different path separators", async () => {
    const h = await harness({ paths: [{ ...copy(), rel_path: copy().rel_path.replaceAll("/", "\\") }] });
    await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect([...h.existing.values()]).toEqual([{ project: "acme-org/acme-app", tokens: 10_000 }]);
  });

  test("rejects conflicting folders, storage roots, foreign accounts, unrelated sessions and parent-only evidence", async () => {
    const parent = { identity: "acct-a", project: "acme-org/acme-lib", cwd: null, generation: 2 };
    for (const options of [
      { paths: [copy(), copy("acme-lib")] },
      { relPath: copy().rel_path, paths: [copy("acme-lib")] },
      { paths: [{ root: "/srv/repositories/acme-org/acme-app", rel_path: SESSION + ".jsonl" }] },
      { paths: [copy("acme-app", "acct-b")] },
      { paths: [{ ...copy(), pool: "acct-b" }] },
      { paths: [copy("acme-app", "acct-a", "other-session")] },
      { relPath: copy("acme-app", "acct-b").rel_path },
      { parentRef: "parent-1", parents: [parent] },
      { paths: [copy()], parentRef: "parent-1", parents: [parent] },
    ]) {
      const h = await harness(options);
      await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
      expect([...h.existing.values()]).toEqual([{ project: null, tokens: 10_000 }]);
    }
    const h = await harness({ paths: [copy()], parentRef: "parent-1", parents: [{ ...parent, identity: "acct-b" }] });
    await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect([...h.existing.values()]).toEqual([{ project: "acme-org/acme-app", tokens: 10_000 }]);
  });

  test("repair only fills a blank project: tokens and an existing project never change, and the roll-up is rewound", async () => {
    const h = await harness({ paths: [copy()] });
    const first = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    const keys = [...h.existing.keys()];
    expect(first.eventsInserted).toBe(1);
    // The row is already in the ledger with a blank project (an earlier pass found no evidence).
    h.existing.set(keys[0]!, { project: null, tokens: 10_000 });
    h.written.rewound = null;
    h.written.historyReset = 0;
    h.historyState.version = HISTORICAL_HISTORY_RECONCILE_VERSION;
    const second = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(second.eventsInserted).toBe(0);
    expect(h.existing.get(keys[0]!)).toEqual({ project: "acme-org/acme-app", tokens: 10_000 });
    expect(h.written.rewound as string | null).toBe("2026-05-02T08:01:00.000Z");
    expect(h.written.historyReset).toBe(1);
    expect(h.historyState).toEqual({ version: 0, fingerprint: "synthetic-registry-fingerprint" });
    // A third pass changes nothing: the row is labelled now.
    h.written.rewound = null;
    await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(h.written.rewound as string | null).toBeNull();
    // A different existing label is never replaced.
    h.existing.set(keys[0]!, { project: "other-org/other-app", tokens: 10_000 });
    await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive });
    expect(h.existing.get(keys[0]!)!.project).toBe("other-org/other-app");
    expect(h.texts.filter((text) => text.includes("UPDATE gateway_usage_historical_history_state SET reconcile_version = 0"))).toHaveLength(2);
    expect(h.texts.join("\n")).not.toContain("DELETE FROM gateway_usage_historical_history_state");
  });

  test("migration 0069 adds the attribution version, rewinds the roll-up and is registered", async () => {
    const store = await Bun.file(new URL("../../src/gateway/pg-store.ts", import.meta.url)).text();
    expect(store).toContain("0069_astra_loop5_attribution.sql");
    expect(store).toContain('version: "0069_astra_loop5_attribution"');
    const sqlText = await Bun.file(new URL("../../src/gateway/migrations/0069_astra_loop5_attribution.sql", import.meta.url)).text();
    expect(sqlText).toContain("ADD COLUMN IF NOT EXISTS attribution_version integer NOT NULL DEFAULT 1");
    expect(sqlText).toContain("UPDATE gateway_usage_projects_state");
    expect(sqlText).toContain("complete = false");
  });

  test("the reconcile version is 10", () => {
    expect(HISTORICAL_HISTORY_RECONCILE_VERSION).toBeGreaterThanOrEqual(10);
  });
});

describe("loop 5 part 2: Bedrock host history split over unpriced project-labelled Codex days", () => {
  const DAY = "2026-10-09";
  const bedrockRow = (over: Partial<UsageHistoryStored> = {}): UsageHistoryStored => ({
    source: "host-snapshot-daily",
    generation: "2026-11-10T00:00:00.000Z",
    provider: "bedrock",
    identity: "acme-bedrock",
    day: DAY,
    model: "model-a",
    inputTokens: 1_000_001,
    outputTokens: 500_003,
    cacheReadTokens: 7,
    cacheWriteTokens: 5,
    messages: 3,
    estCostUsd: 12.345678,
    firstDay: DAY,
    lastDay: DAY,
    zone: "UTC",
    importedAt: "2026-11-10T00:00:00.000Z",
    ...over,
  });
  const evidence = (identity: string, project: string, tokens: number, day = DAY): UnpricedProjectDayTotal => ({ identity, day, project, tokens });
  const sum = (events: HistoricalUsageEvent[], pick: (e: HistoricalUsageEvent) => number): number => events.reduce((s, e) => s + pick(e), 0);
  const costMicros = (events: HistoricalUsageEvent[]): number => Math.round(sum(events, (e) => e.estCostUsd ?? 0) * 1e6);

  test("splits cost and every token column by project share and keeps the sums exact", () => {
    const base = extractHistoricalHistoryEvents([bedrockRow()], new Map());
    expect(base).toHaveLength(1);
    expect(base[0]!.project).toBeNull();
    const split = extractHistoricalHistoryEvents([bedrockRow()], new Map(), {
      unpricedProjectDays: [evidence("acme-bedrock", "acme-org/acme-app", 1_000_000), evidence("acme-bedrock", "acme-org/acme-lib", 500_000)],
    });
    expect(split.length).toBe(2);
    expect(split.map((e) => e.project).sort()).toEqual(["acme-org/acme-app", "acme-org/acme-lib"]);
    expect(new Set(split.map((e) => e.historicalKey)).size).toBe(2);
    for (const e of split) expect(e.historicalKey).toBe(`${base[0]!.historicalKey}:p:${e.project}`);
    expect(sum(split, (e) => e.inputTokens)).toBe(base[0]!.inputTokens);
    expect(sum(split, (e) => e.outputTokens)).toBe(base[0]!.outputTokens);
    expect(sum(split, (e) => e.cacheReadTokens)).toBe(base[0]!.cacheReadTokens);
    expect(sum(split, (e) => e.cacheWriteTokens)).toBe(base[0]!.cacheWriteTokens);
    expect(costMicros(split)).toBe(Math.round(base[0]!.estCostUsd! * 1e6));
    const app = split.find((e) => e.project === "acme-org/acme-app")!;
    expect(app.inputTokens).toBeGreaterThan(split.find((e) => e.project === "acme-org/acme-lib")!.inputTokens);
  });

  test("September six-day balance stays visible across alias recovery and withdrawal", () => {
    const days = Array.from({ length: 6 }, (_, index) => "2026-09-" + String(9 + index).padStart(2, "0"));
    const rows = days.map((day, index) => bedrockRow({
      day, firstDay: day, lastDay: day, inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0,
      estCostUsd: index === 5 ? 856.8928 : 860,
    }));
    const aliases = [{ name: "acme-bedrock", aliases: ["fixture-alias"] }];
    const project = "acme-org/acme-app";
    const read = (items: UnpricedProjectDayTotal[]) => extractHistoricalHistoryEvents(rows, new Map(), {
      unpricedProjectDays: items, bedrockIdentities: aliases,
    });
    const good = days.map(day => evidence("fixture-alias", project, 100, day));
    const wrong = days.map(day => evidence("other", project, 100, day));
    const before = read(wrong);
    const recovered = read(good);
    const rollback = read([]);
    for (const events of [before, recovered, rollback]) {
      expect(costMicros(events)).toBe(5_156_892_800);
      expect(sum(events, e => e.inputTokens)).toBe(480);
      expect(sum(events, e => e.outputTokens)).toBe(120);
      expect(events.every(e => e.identity === "acme-bedrock")).toBe(true);
    }
    expect(recovered.every(e => e.project === project)).toBe(true);
    expect([...before, ...rollback].every(e => e.project === null)).toBe(true);
    expect(costMicros(read(good.slice(0, 5)).filter(e => e.project === null))).toBe(856_892_800);
  });

  test("registered aliases require an unambiguous owner and the 5 percent tolerance", () => {
    const row = bedrockRow({ identity: "acme-bedrock-dev", inputTokens: 900_000, outputTokens: 100_000 });
    const registry = [{ name: row.identity, aliases: ["archive-dev"] }];
    const attribute = (items: UnpricedProjectDayTotal[], bedrockIdentities = registry) => extractHistoricalHistoryEvents([row], new Map(), {
      unpricedProjectDays: items, bedrockIdentities,
    }).map((e) => e.project);
    const alias = evidence("archive-dev", "acme-org/acme-app", 970_000);
    expect(attribute([alias])).toEqual(["acme-org/acme-app"]);
    expect(attribute([alias], [...registry, { name: "other-bedrock-dev", aliases: ["archive-dev"] }])).toEqual([null]);
    expect(attribute([evidence("other-bedrock-dev", alias.project, alias.tokens)])).toEqual([null]);
    expect(attribute([evidence(row.identity, alias.project, 1_250_000)])).toEqual([null]);
  });

  test("exact evidence is consumed once when registered spellings collide on the same day", () => {
    const rows = [
      bedrockRow({ inputTokens: 100, outputTokens: 0, estCostUsd: 5 }),
      bedrockRow({ identity: "zeta-bedrock", inputTokens: 100, outputTokens: 0, estCostUsd: 5 }),
    ];
    const base = extractHistoricalHistoryEvents(rows, new Map());
    for (const ordered of [rows, [...rows].reverse()]) {
      const out = extractHistoricalHistoryEvents(ordered, new Map(), {
        unpricedProjectDays: [evidence("acme-bedrock", "acme-org/acme-app", 100)],
        bedrockIdentities: [{ name: "acme-bedrock", aliases: ["zeta-bedrock"] }],
      });
      const projects = new Map(out.map((event) => [event.identity, event.project]));
      expect(projects.get("acme-bedrock")).toBe("acme-org/acme-app");
      expect(projects.get("zeta-bedrock")).toBeNull();
      expect(sum(out, (e) => e.inputTokens)).toBe(sum(base, (e) => e.inputTokens));
      expect(costMicros(out)).toBe(costMicros(base));
    }
  });

  test("two aliases for the same day leave the history unattributed", () => {
    const row = bedrockRow({ inputTokens: 900_000, outputTokens: 100_000 });
    const out = extractHistoricalHistoryEvents([row], new Map(), {
      unpricedProjectDays: [evidence("first", "acme-org/acme-app", 1_000_000), evidence("second", "acme-org/acme-lib", 1_000_000)],
      bedrockIdentities: [{ name: row.identity, aliases: ["first", "second"] }],
    });
    expect(out).toHaveLength(1);
    expect(out[0]!.project).toBeNull();
  });

  test("evidence from another day, an invalid label or a zero cost never splits", () => {
    const events = extractHistoricalHistoryEvents([bedrockRow()], new Map());
    const none = (items: UnpricedProjectDayTotal[]) => splitBedrockHistoryByProject(events, items);
    expect(none([evidence("acme-bedrock", "acme-org/acme-app", 1_500_004, "2026-10-10")])).toEqual(events);
    expect(none([evidence("acme-bedrock", "not a label", 1_500_004)])).toEqual(events);
    const free = extractHistoricalHistoryEvents([bedrockRow({ estCostUsd: 0 })], new Map());
    expect(splitBedrockHistoryByProject(free, [evidence("acme-bedrock", "acme-org/acme-app", 1_500_004)])).toEqual(free);
  });

  test("a project that already has a label, or another provider, is untouched", () => {
    const labelled: HistoricalUsageEvent = { ...extractHistoricalHistoryEvents([bedrockRow()], new Map())[0]!, project: "acme-org/acme-app" };
    expect(splitBedrockHistoryByProject([labelled], [evidence("acme-bedrock", "acme-org/acme-lib", 1_500_004)])).toEqual([labelled]);
    const other: HistoricalUsageEvent = { ...labelled, project: null, provider: "codex" };
    expect(splitBedrockHistoryByProject([other], [evidence("acme-bedrock", "acme-org/acme-lib", 1_500_004)])).toEqual([other]);
  });

  test("the reconcile pass reads unpriced Codex days for the selected Bedrock names", async () => {
    const { sql, texts } = mockSql((text) => {
      if (text.includes("max(h.generation) AS generation")) return [{ source: "host-snapshot-daily", generation: new Date("2026-11-10T00:00:00Z") }];
      if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
      if (text.includes("SELECT h.source, h.generation, h.provider")) return [{
        source: "host-snapshot-daily", generation: "2026-11-10T00:00:00Z", provider: "bedrock", identity: "acme-bedrock",
        day: "2026-10-09", model: null, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0,
        messages: 0, est_cost_usd: 0, first_day: "2026-10-09", last_day: "2026-10-09", zone: "UTC", imported_at: "2026-11-10T00:00:00Z",
      }];
      return [];
    });
    await ingestHistoricalUsageBatch(sql, {});
    const all = texts.join("\n");
    expect(all).toContain("provider = 'codex'");
    expect(all).toContain("COALESCE(est_cost_usd, 0) = 0");
    expect(all).toContain("identity = ANY(");
    expect(all).toContain("THEN COALESCE(lower(trim(project)), '') ELSE '' END AS project");
    expect(all).toContain("starts_with(g.historical_key, 'tr:' || g.provider || ':' || g.identity || ':')");
    expect(all).toContain("btrim(g.session_key) = split_part(k.rest, ':', 1)");
    expect(all).toContain("historical_active");
    const lock = texts.findIndex((text) => text.includes("pg_try_advisory_xact_lock"));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(texts.findIndex((text) => text.includes("AS priced_input_tokens"))).toBeGreaterThan(lock);
    expect(texts.findIndex((text) => text.includes("identity = ANY("))).toBeGreaterThan(lock);
  });
});

describe("loop 5 part 3: bogus labels and .git aliases", () => {
  test("documentation URLs are never read as repository paths", () => {
    const url = "see https://docs.example.com/en/repositories/creating-and-managing-repositories/renaming-a-repository for details";
    expect(extractCanonicalRepoProjects(url)).toEqual([]);
    expect(extractCanonicalRepoProjects("docs.example.com/repositories/acme-org/acme-app")).toEqual([]);
    expect(extractCanonicalRepoProjects("(https://example.com/x/repositories/acme-org/acme-app)")).toEqual([]);
  });

  test("a file:// URL is a filesystem path, an https:// URL is not", () => {
    expect(extractCanonicalRepoProjects("file:///srv/repositories/acme-org/acme-app")).toEqual(["acme-org/acme-app"]);
    expect(extractCanonicalRepoProjects("FILE:///Users/user/repositories/acme-org/acme-app")).toEqual(["acme-org/acme-app"]);
    expect(extractCanonicalRepoProjects("https://example.com/srv/repositories/acme-org/acme-app")).toEqual([]);
    expect(extractCanonicalRepoProjects("git://example.com/repositories/acme-org/acme-app")).toEqual([]);
  });

  test("real filesystem paths still count", () => {
    expect(extractCanonicalRepoProjects("cd /srv/repositories/acme-org/acme-app && ls")).toEqual(["acme-org/acme-app"]);
    expect(extractCanonicalRepoProjects('{"cwd":"/Users/user/repositories/acme-org/acme-app"}')).toEqual(["acme-org/acme-app"]);
    expect(extractCanonicalRepoProjects("cwd=/srv/repositories/.worktrees/acme-org/task/acme-app/src")).toEqual(["acme-org/acme-app"]);
  });

  test("tooling and documentation segments are rejected by both label checks", () => {
    for (const bad of ["acme-org/.gitignore", "acme-org/node_modules.new", "acme-org/node_modules.old", "creating-and-managing-repositories/renaming-a-repository", "acme-org/creating-and-managing-repositories"]) {
      expect(validProjectLabel(bad)).toBeUndefined();
    }
    expect(projectFromCwd("/srv/repositories/acme-org/.gitignore")).toBeNull();
    expect(projectFromCwd("/srv/repositories/acme-org/node_modules.new")).toBeNull();
    expect(projectFromCwd("/srv/repositories/creating-and-managing-repositories/renaming-a-repository")).toBeNull();
  });

  test("a trailing .git is canonicalised and a real .github repository is kept", () => {
    expect(validProjectLabel("acme-org/acme-app.git")).toBe("acme-org/acme-app");
    expect(validProjectLabel("Acme-Org/Acme-App.git")).toBe("acme-org/acme-app");
    expect(validProjectLabel("Acme-Org/Acme-App.GIT")).toBe("acme-org/acme-app");
    expect(validProjectLabel("acme-org/acme-app.Git")).toBe("acme-org/acme-app");
    expect(validProjectLabel("acme-org/.GIT")).toBeUndefined();
    expect(validProjectLabel("acme-org/.git")).toBeUndefined();
    expect(projectFromCwd("/srv/repositories/acme-org/acme-app.git")).toBe("acme-org/acme-app");
    expect(validProjectLabel("acme-org/.github")).toBe("acme-org/.github");
    expect(projectFromCwd("/srv/repositories/acme-org/.github")).toBe("acme-org/.github");
    expect(projectFromCwd("/srv/repositories/acme-org/acme-app/.worktrees/feature/.github")).toBe("acme-org/acme-app");
  });

  test("the ledger and session rollups canonicalise .git and reject bogus labels", () => {
    const raw = PROJECTS_ROLLUP_INSERT_SQL.slice(PROJECTS_ROLLUP_INSERT_SQL.indexOf("WITH raw_base"), PROJECTS_ROLLUP_INSERT_SQL.indexOf("), missing_keys"));
    expect(raw).toContain("regexp_replace(project, '([^/])\\.git$', '\\1', 'i')");
    expect(raw).toContain("\\.gitignore");
    expect(raw).toContain("node_modules(\\..*)?");
    expect(raw).toContain("creating-and-managing-repositories");
    expect(rollupSessionLabel("acme-org/acme-app.git", null, [])).toBe("acme-org/acme-app");
    for (const name of [".gitignore", "node_modules", "node_modules.cache", "creating-and-managing-repositories"]) {
      expect(rollupSessionLabel("acme-org/" + name, null, [])).toBeUndefined();
    }
  });
});

describe("loop 5 part 5: repair statement chunk deduplication", () => {
  const event = (ts: string, key: string, project: string | null): HistoricalUsageEvent => ({
    ts, provider: "claude", identity: "acct-a", model: "claude-sonnet-4-5-20250929", inputTokens: 1, outputTokens: 1,
    cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.01, sessionKey: "sess-synthetic-5", client: "claude", project, historicalKey: key,
  });

  test("dedupeChunkByConflictKey keeps the first event of each (ts, historical_key) pair", () => {
    const first = event("2026-05-02T08:01:00.000Z", "tr:a", null);
    const dup = event("2026-05-02T08:01:00.000Z", "tr:a", "acme-org/acme-app");
    const sameInstant = event("2026-05-02T15:01:00.000+07:00", "tr:a", "acme-org/acme-app");
    const otherKey = event("2026-05-02T08:01:00.000Z", "tr:b", null);
    const otherTs = event("2026-05-02T08:02:00.000Z", "tr:a", null);
    expect(dedupeChunkByConflictKey([first, dup, sameInstant, otherKey, otherTs])).toEqual([first, otherKey, otherTs]);
    expect(dedupeChunkByConflictKey([])).toEqual([]);
  });

  test("the repair statement never sees a duplicate pair, so Postgres error 21000 cannot arise", async () => {
    const sent: Array<{ text: string; rows: number; keys: string[] }> = [];
    const tx = Object.assign(
      (first: TemplateStringsArray | unknown[], ...rest: unknown[]) => {
        if (Array.isArray(first) && !("raw" in first)) return first;
        const text = (first as TemplateStringsArray).join("?");
        const rows = rest.find((v) => Array.isArray(v)) as Array<{ historical_key: string }> | undefined;
        sent.push({ text, rows: rows?.length ?? 0, keys: (rows ?? []).map((r) => r.historical_key) });
        return Promise.resolve([]);
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;
    const events = [
      event("2026-05-02T08:01:00.000Z", "tr:a", null),
      event("2026-05-02T08:01:00.000Z", "tr:a", "acme-org/acme-app"),
      event("2026-05-02T08:02:00.000Z", "tr:b", "acme-org/acme-app"),
    ];
    await insertEventsInTx(tx, events, { repairBlankProject: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("DO UPDATE");
    expect(sent[0]!.keys).toEqual(["tr:a", "tr:b"]);
  });
});

describe("loop 5 part 4: session state diagnostics", () => {
  test("reads the session archive state inside the read-only transaction", async () => {
    const { sql, texts } = mockSql((text) => {
      if (text.includes("gateway_usage_historical_session_state")) {
        return [{ status: "done", error: null, has_project: false, attribution_version: 1, files: "4" }, { status: "done", error: "post_cutoff", has_project: true, attribution_version: 2, files: "9" }];
      }
      return [];
    });
    const out = await readProjectsDiagnostics(sql, new Date("2026-12-10T00:00:00.000Z"));
    expect(out.historicalSessionStateStats).toEqual([
      { status: "done", error: null, hasProject: false, attributionVersion: 1, files: 4 },
      { status: "done", error: "post_cutoff", hasProject: true, attributionVersion: 2, files: 9 },
    ]);
    const q = texts.find((t) => t.includes("gateway_usage_historical_session_state"))!;
    expect(q).toContain("attribution_version");
    expect(texts.some((t) => t.includes("statement_timeout"))).toBe(true);
  });
});
