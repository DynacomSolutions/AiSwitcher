import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { projectFromCwd } from "../../src/cli/sessions/indexer-shared.ts";
import {
  extractHistoricalHistoryEvents,
  extractHistoricalTranscriptEvents,
} from "../../src/gateway/historical-ingest.ts";
import { HISTORICAL_HISTORY_RECONCILE_VERSION, HISTORICAL_SESSION_ATTRIBUTION_VERSION, storedProjectLabel } from "../../src/gateway/historical-ingest-pg.ts";
import { loadProjectKnowledge } from "../../src/gateway/project-knowledge-pg.ts";
import { loadEvidence } from "../../src/gateway/project-recovery-pg.ts";
import { readProjectsDiagnostics } from "../../src/gateway/projects-diagnostics-pg.ts";
import { PROJECTS_ROLLUP_INSERT_SQL, rollupSessionLabel } from "../../src/gateway/projects-rollup-pg.ts";
import { buildKnownProjectIndex, decodeProjectKey, labelFromCwd } from "../../src/gateway/transcript-project.ts";
import { extractCanonicalRepoProjects, TRANSCRIPT_METADATA_VERSION } from "../../src/gateway/transcripts/shipper.ts";
import type { UsageHistoryStored } from "../../src/gateway/types.ts";
import { attachProjectContext, buildCwdPrefixIndex, buildProjectContext, contextOfKnown } from "../../src/shared/project-context.ts";
import { isPlausibleLabel, isPlausibleOrg, validProjectLabel } from "../../src/shared/project-label.ts";

// All data here is synthetic: invented owners, repositories and folders.

function mockSql(answer: (text: string) => unknown[]): { sql: SQL; texts: string[] } {
  const texts: string[] = [];
  const run = (text: string): Promise<unknown[]> => {
    texts.push(text);
    return Promise.resolve(answer(text));
  };
  const sql = Object.assign((strings: TemplateStringsArray) => run(strings.join("?")), {
    unsafe: (text: string) => run(text),
    begin: (...a: unknown[]) => (a[a.length - 1] as (tx: unknown) => Promise<unknown>)(sql),
  });
  return { sql: sql as unknown as SQL, texts };
}

describe("loop 6 fix D: a worktree folder names a repository only in the repository layout", () => {
  test(".worktrees counts as the task layout only directly under repositories", () => {
    expect(projectFromCwd("/Users/user/repositories/.worktrees/acme-org/task-1/acme-app/src")).toBe("acme-org/acme-app");
    expect(projectFromCwd("/srv/repositories/acme-org/acme-app/.worktrees/feature/src")).toBe("acme-org/acme-app");
    // The same shape anywhere else is a repo-local worktree: `<org>/<task>/<repo>` is NOT read out of it.
    expect(projectFromCwd("/Users/user/work/.worktrees/acme-org/task-1/acme-app")).toBeNull();
    expect(projectFromCwd("/Users/user/work/acme-app/.worktrees/feature/packages/web")).toBeNull();
  });

  test("a repo-local worktree resolves only through the ONE known owner of its repository", () => {
    const cwd = "/Users/user/work/acme-app/.worktrees/feature/packages/web";
    expect(projectFromCwd(cwd, { repoOwners: new Map([["acme-app", "acme-org"]]) })).toBe("acme-org/acme-app");
    const context = buildProjectContext({ explicitLabels: ["acme-org/acme-app", "other-org/acme-app", "acme-org/acme-api"] });
    // Two owners have `acme-app`: no label. One owner has `acme-api`: a label.
    expect(context.repoOwners.has("acme-app")).toBe(false);
    expect(projectFromCwd("/Users/user/work/acme-app/.worktrees/x", context)).toBeNull();
    expect(projectFromCwd("/Users/user/work/acme-api/.worktrees/x", context)).toBe("acme-org/acme-api");
  });

  test("the text extractor reads task worktrees under repositories only, and repo-local ones through the owner map", () => {
    expect(extractCanonicalRepoProjects("cwd=/srv/repositories/.worktrees/acme-org/task/acme-app/src")).toEqual(["acme-org/acme-app"]);
    expect(extractCanonicalRepoProjects("cwd=/srv/.worktrees/mdx-accordion/task/apps")).toEqual([]);
    expect(extractCanonicalRepoProjects("cd /Users/user/work/acme-app/.worktrees/feature")).toEqual([]);
    const known = attachProjectContext([] as string[], buildProjectContext({ explicitLabels: ["acme-org/acme-app"] }));
    expect(extractCanonicalRepoProjects("cd /Users/user/work/acme-app/.worktrees/feature", known)).toEqual(["acme-org/acme-app"]);
    // A folder inside a canonical match is counted once.
    expect(extractCanonicalRepoProjects("/srv/repositories/acme-org/acme-app/.worktrees/feature", known)).toEqual(["acme-org/acme-app"]);
  });

  test("junk owners and folders are rejected unless an explicit source names them", () => {
    const knowledge = { knownOrgs: new Set(["acme-org"]), explicitLabels: new Set(["acme-org/.cluster"]) };
    expect(isPlausibleOrg("12345", knowledge.knownOrgs)).toBe(false);
    expect(isPlausibleOrg("library", knowledge.knownOrgs)).toBe(false);
    expect(isPlausibleOrg("acme-org", knowledge.knownOrgs)).toBe(true);
    for (const junk of ["12345/acme-app", "acme-org/.next", "acme-org/.codex", "acme-org/bun.lock", "acme-org/ci.yaml", "acme-org/.npmrc", "mdx-demo/apps", "mdx-demo/packages", "library/nginx"]) {
      expect(validProjectLabel(junk, knowledge)).toBeUndefined();
    }
    // A generic folder is a repository under a KNOWN owner, a dot-prefixed repository when explicit.
    expect(validProjectLabel("acme-org/apps", knowledge)).toBe("acme-org/apps");
    expect(validProjectLabel("acme-org/.cluster", knowledge)).toBe("acme-org/.cluster");
    expect(validProjectLabel("acme-org/acme-app", knowledge)).toBe("acme-org/acme-app");
    // Without knowledge a header label is never judged by shape.
    expect(validProjectLabel("mdx-demo/apps")).toBe("mdx-demo/apps");
    expect(isPlausibleLabel("12345/x")).toBe(true);
  });

  test("knowledge reaches the path reader: a junk label from a folder never passes", () => {
    const known = attachProjectContext(["acme-org/acme-app"], buildProjectContext({ explicitLabels: ["acme-org/acme-app"] }));
    expect(labelFromCwd("/srv/repositories/mdx-demo/apps/src", known)).toBeUndefined();
    expect(labelFromCwd("/srv/repositories/acme-org/acme-app/src", known)).toBe("acme-org/acme-app");
    expect(contextOfKnown(buildKnownProjectIndex(known))).toBeDefined();
  });

  test("the rollup recognises repository worktrees and rejects junk session labels", () => {
    const known = attachProjectContext(["acme-org/acme-app"], buildProjectContext({ explicitLabels: ["acme-org/acme-app"] }));
    expect(rollupSessionLabel(null, "/srv/repositories/.worktrees/acme-org/task/acme-app/src", known)).toBe("acme-org/acme-app");
    expect(rollupSessionLabel(null, "/srv/work/.worktrees/acme-org/task/acme-app/src", known)).toBeUndefined();
    for (const junk of ["12345/acme-app", "acme-org/bun.lock", "mdx-demo/apps"]) {
      expect(rollupSessionLabel(junk, null, known)).toBeUndefined();
      expect(rollupSessionLabel(null, "/srv/repositories/" + junk, known)).toBeUndefined();
    }
    expect(PROJECTS_ROLLUP_INSERT_SQL).not.toContain("gateway_usage_projects_daily\n  WHERE");
  });

  test("the known labels never come from the rolled-up table and an inferred label needs an explicit owner", async () => {
    const { sql, texts } = mockSql((text) => {
      if (text.includes("COALESCE(app, '') <> 'historical-ingest'")) return [{ project: "acme-org/acme-app" }];
      if (text.includes("regexp_replace(cwd")) return [];
      if (text.includes("detected_project")) return [{ project: "acme-org/acme-web" }, { project: "dockurr-demo/macos" }, { project: "mdx-demo/apps" }];
      return [];
    });
    const { known } = await loadProjectKnowledge(sql);
    expect(known).toContain("acme-org/acme-app");
    expect(known).toContain("acme-org/acme-web");
    expect(known).not.toContain("dockurr-demo/macos");
    expect(known).not.toContain("mdx-demo/apps");
    expect(texts.every((text) => !text.includes("gateway_usage_projects_daily"))).toBe(true);
  });

  test("the live header scan reads only active rows without a historical key, and the evidence query does the same", async () => {
    const { sql, texts } = mockSql(() => []);
    await loadProjectKnowledge(sql, { cacheKey: {} });
    const scan = texts.find((text) => text.includes("COALESCE(app, '') <> 'historical-ingest'"))!;
    expect(scan).toContain("historical_active AND historical_key IS NULL");
    const evidence = mockSql(() => []);
    await loadEvidence(evidence.sql, "claude", "acct-alpha", ["s-1"], "2026-06-03");
    const labels = evidence.texts.find((text) => text.includes("app <> 'historical-ingest'"))!;
    expect(labels).toContain("app <> 'historical-ingest' AND historical_active AND historical_key IS NULL");
    expect(labels).toContain("provider = ? AND identity = ?");
  });

  test("the versions force a clean re-resolve, and migration 0070 clears only the project column", async () => {
    expect(TRANSCRIPT_METADATA_VERSION).toBe(5);
    expect(HISTORICAL_SESSION_ATTRIBUTION_VERSION).toBe(6);
    expect(HISTORICAL_HISTORY_RECONCILE_VERSION).toBeGreaterThanOrEqual(10);
    const migration = await readFile(join(import.meta.dir, "../../src/gateway/migrations/0070_loop6_clean_bogus_projects.sql"), "utf8");
    const store = await readFile(join(import.meta.dir, "../../src/gateway/pg-store.ts"), "utf8");
    expect(store).toContain("0070_loop6_clean_bogus_projects");
    expect(migration).toContain("SET LOCAL statement_timeout");
    expect(migration).toContain("app = 'historical-ingest'");
    expect(migration).toContain("historical_key LIKE 'tr:%'");
    for (const table of ["gateway_usage", "ais_transcript_file", "ais_session_file", "gateway_usage_historical_session_state"]) expect(migration).toContain(`UPDATE ${table}`.replace("UPDATE gateway_usage g", "UPDATE gateway_usage"));
    expect(migration).toContain("UPDATE gateway_usage_projects_state");
    expect(migration).toContain("complete = false");
    // Tokens, costs and requests are never touched: the only column the cleanup sets on the ledger is `project`.
    expect(migration).not.toMatch(/SET\s+(input_tokens|output_tokens|est_cost_usd|cache_read_tokens|cache_write_tokens)/u);
    expect(migration).not.toMatch(/DELETE FROM gateway_usage\b(?!_)/u);
  });
});

describe("loop 6 fix C: a learned folder lookup from explicit sessions", () => {
  const entries = [
    { cwd: "/Users/user/work/acme-app", label: "acme-org/acme-app" },
    { cwd: "/Users/user/work/acme-app/packages/web", label: "acme-org/acme-app" },
    { cwd: "/Users/user/work/other-app", label: "acme-org/other-app" },
    { cwd: "/Users/user/mixed/one", label: "acme-org/one" },
    { cwd: "/Users/user/mixed", label: "acme-org/two" },
  ];

  test("answers for a folder at or below an explicit one when every explicit session there agrees", () => {
    const index = buildCwdPrefixIndex(entries);
    expect(index.lookup("/Users/user/work/acme-app")).toBe("acme-org/acme-app");
    expect(index.lookup("/Users/user/work/acme-app/src/deep/er")).toBe("acme-org/acme-app");
    expect(index.lookup("/Users/user/work/other-app/src")).toBe("acme-org/other-app");
  });

  test("never guesses on an ambiguous folder, a sibling, a home folder or a root", () => {
    const index = buildCwdPrefixIndex([...entries, { cwd: "/Users/user", label: "acme-org/home" }, { cwd: "/srv/x", label: "acme-org/short" }]);
    expect(index.lookup("/Users/user/mixed/one/src")).toBe("acme-org/one");
    // `/Users/user/mixed` holds two labels: it answers nothing for itself or a sibling below it.
    expect(index.lookup("/Users/user/mixed")).toBeUndefined();
    expect(index.lookup("/Users/user/mixed/three")).toBeUndefined();
    expect(index.lookup("/Users/user/work/new-app")).toBeUndefined();
    expect(index.lookup("/Users/user")).toBeUndefined();
    expect(index.lookup("/Users/user/Documents")).toBeUndefined();
    expect(index.lookup("/srv/x/deeper")).toBeUndefined();
    expect(index.lookup("/")).toBeUndefined();
    expect(index.lookup("relative/path")).toBeUndefined();
  });

  test("an unreadable or junk entry teaches nothing", () => {
    const index = buildCwdPrefixIndex([{ cwd: "relative", label: "acme-org/a" }, { cwd: "/a/b/c", label: "not a label" }, { cwd: "/a/../b/c", label: "acme-org/a" }]);
    expect(index.size).toBe(0);
  });

  test("the context drops learned folders whose label is junk or whose owner no explicit source names", () => {
    const context = buildProjectContext({
      explicitLabels: ["acme-org/acme-app"],
      cwdEntries: [
        { cwd: "/Users/user/work/acme-app", label: "acme-org/acme-app" },
        { cwd: "/Users/user/work/junk", label: "mdx-demo/apps" },
      ],
    });
    expect(context.cwdIndex?.lookup("/Users/user/work/acme-app/src")).toBe("acme-org/acme-app");
    expect(context.cwdIndex?.lookup("/Users/user/work/junk/src")).toBeUndefined();
  });

  test("the layout still wins over the learned folder, and the learned folder labels the rest", () => {
    const known = attachProjectContext(
      ["acme-org/acme-app"],
      buildProjectContext({ explicitLabels: ["acme-org/acme-app"], cwdEntries: [{ cwd: "/Users/user/work/acme-app", label: "acme-org/acme-app" }] }),
    );
    expect(labelFromCwd("/Users/user/work/acme-app/src", known)).toBe("acme-org/acme-app");
    expect(labelFromCwd("/srv/repositories/acme-org/other-app", known)).toBe("acme-org/other-app");
    expect(decodeProjectKey("/Users/user/work/acme-app/src", known)).toBe("acme-org/acme-app");
  });

  test("a Claude transcript with a short checkout path takes the learned label", () => {
    const known = attachProjectContext(
      ["acme-org/acme-app"],
      buildProjectContext({ explicitLabels: ["acme-org/acme-app"], cwdEntries: [{ cwd: "/Users/user/work/acme-app", label: "acme-org/acme-app" }] }),
    );
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-10-01T10:00:00.000Z",
      cwd: "/Users/user/work/acme-app/src",
      requestId: "req-1",
      message: { id: "msg-1", model: "claude-sonnet-4-5-20250929", usage: { input_tokens: 10, output_tokens: 5 } },
    });
    const events = extractHistoricalTranscriptEvents({ tool: "claude", identity: "acct-a", sessionId: "sess-1", projectKey: "_", knownProjects: known, text: line });
    expect(events.map((e) => e.project)).toEqual(["acme-org/acme-app"]);
    const unknown = extractHistoricalTranscriptEvents({ tool: "claude", identity: "acct-a", sessionId: "sess-1", projectKey: "_", text: line });
    expect(unknown.map((e) => e.project)).toEqual([null]);
  });
});

describe("loop 6 fix B: cost-only residuals and unpriced Codex rows", () => {
  const tokenCount = (ts: string, input: number, output: number, total: number): string =>
    JSON.stringify({
      type: "event_msg",
      timestamp: ts,
      payload: { type: "token_count", info: { last_token_usage: { input_tokens: input, output_tokens: output }, total_token_usage: { input_tokens: total, output_tokens: output } } },
    });

  test("a token_count before any model line takes the first model of the file; later turns carry the last one", () => {
    const text = [
      tokenCount("2026-10-01T10:00:00.000Z", 100, 50, 100),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.2-codex", cwd: "/srv/repositories/acme-org/acme-app" } }),
      tokenCount("2026-10-01T10:01:00.000Z", 200, 60, 300),
      // A later turn_context without a model keeps the last name.
      JSON.stringify({ type: "turn_context", payload: { cwd: "/srv/repositories/acme-org/acme-app" } }),
      tokenCount("2026-10-01T10:02:00.000Z", 300, 70, 600),
    ].join("\n");
    const events = extractHistoricalTranscriptEvents({ tool: "codex", identity: "acct-codex", sessionId: "codex-1", projectKey: "_", text });
    expect(events.map((e) => e.model)).toEqual(["gpt-5.2-codex", "gpt-5.2-codex", "gpt-5.2-codex"]);
    expect(events.every((e) => e.estCostUsd !== null && e.estCostUsd > 0)).toBe(true);
    // Nothing is added or dropped: the tokens are the file's tokens.
    expect(events.reduce((n, e) => n + e.inputTokens + e.outputTokens, 0)).toBe(100 + 50 + 200 + 60 + 300 + 70);
  });

  test("the model of a collaboration setting counts when the turn names none", () => {
    const text = [
      JSON.stringify({ type: "turn_context", payload: { collaboration_mode: { mode: "default", settings: { model: "gpt-5.2-codex" } } } }),
      tokenCount("2026-10-01T10:00:00.000Z", 100, 50, 100),
    ].join("\n");
    const events = extractHistoricalTranscriptEvents({ tool: "codex", identity: "acct-codex", sessionId: "codex-2", projectKey: "_", text });
    expect(events.map((e) => e.model)).toEqual(["gpt-5.2-codex"]);
  });

  const histRow = (over: Partial<UsageHistoryStored>): UsageHistoryStored => ({
    source: "host-snapshot-daily",
    generation: "2026-11-10T00:00:00.000Z",
    provider: "anthropic",
    identity: "acct-a",
    day: "2026-10-09",
    model: "claude-sonnet-4-5-20250929",
    inputTokens: 10_000,
    outputTokens: 1_000,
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
  const live = new Map([["claude\u0000acct-a", "2026-11-03"]]);

  test("a cost-only residual is dropped when PRICED transcript rows hold all its tokens", () => {
    const events = extractHistoricalHistoryEvents([histRow({})], live, {
      transcriptTotals: [
        { provider: "claude", identity: "acct-a", day: "2026-10-09", inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 4, pricedInputTokens: 10_000, pricedOutputTokens: 1_000 },
      ],
    });
    // 4 of the 5 dollars sit in the transcript rows; the 1 dollar left is a repeat of the same tokens.
    expect(events).toEqual([]);
  });

  test("a cost is NEVER dropped when the transcript rows are unpriced", () => {
    const events = extractHistoricalHistoryEvents([histRow({})], live, {
      transcriptTotals: [{ provider: "claude", identity: "acct-a", day: "2026-10-09", inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0 }],
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.estCostUsd).toBeCloseTo(5, 6);
    expect(events[0]!.inputTokens + events[0]!.outputTokens).toBe(0);
  });

  test("a cost is kept when the priced rows hold only part of the tokens", () => {
    const events = extractHistoricalHistoryEvents([histRow({})], live, {
      transcriptTotals: [
        { provider: "claude", identity: "acct-a", day: "2026-10-09", inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 4, pricedInputTokens: 5_000, pricedOutputTokens: 1_000 },
      ],
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.estCostUsd).toBeGreaterThan(0);
  });

  test("the diagnostics list the unpriced (provider, model) pairs", async () => {
    const { sql, texts } = mockSql((text) => {
      if (text.includes("est_cost_usd IS NULL AND (input_tokens + output_tokens) > 0")) {
        return [{ provider: "codex", model: "gpt-9-synthetic", requests: "3", tokens: "4200" }];
      }
      return [];
    });
    const d = await readProjectsDiagnostics(sql, new Date("2026-12-10T00:00:00Z"));
    expect(d.unpricedByProviderModel).toEqual([{ provider: "codex", model: "gpt-9-synthetic", requests: 3, tokens: 4200 }]);
    expect(texts.some((t) => t.includes("est_cost_usd IS NULL") && t.includes("LIMIT"))).toBe(true);
  });

  test("storedProjectLabel keeps valid labels when no evidence exists yet, and still rejects junk", () => {
    const empty = attachProjectContext([] as string[], buildProjectContext({ explicitLabels: [] }));
    expect(contextOfKnown(empty)?.knownOrgs.size).toBe(0);
    expect(storedProjectLabel("acme-org/acme-app", empty)).toBe("acme-org/acme-app");
    expect(storedProjectLabel("12345/library", empty)).toBeUndefined();
    expect(storedProjectLabel("not a label", empty)).toBeUndefined();
    expect(storedProjectLabel(null, empty)).toBeUndefined();
    const known = attachProjectContext([] as string[], buildProjectContext({ explicitLabels: ["acme-org/acme-app"] }));
    expect(storedProjectLabel("other-org/thing", known)).toBeUndefined();
  });
});
