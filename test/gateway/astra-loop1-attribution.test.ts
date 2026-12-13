import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import {
  HISTORICAL_HISTORY_RECONCILE_VERSION,
  HISTORICAL_INGEST_MAX_LINE_BYTES,
  loadLiveCutoffs,
} from "../../src/gateway/historical-ingest-pg.ts";
import { registerClaudeRegistryLoader } from "../../src/gateway/historical-claude-registry.ts";
import { PgGatewayStore } from "../../src/gateway/pg-store.ts";
import { DIAGNOSTICS_MAX_BUCKETS, readProjectsDiagnostics } from "../../src/gateway/projects-diagnostics-pg.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { TranscriptProjectTracker } from "../../src/gateway/transcripts/shipper.ts";
import { decodeProjectKey, matchProjectFromLegacyCwd } from "../../src/gateway/transcript-project.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";
import { ConsoleHistoricalIngestLoop } from "../../src/server/historical-ingest.ts";
import { createApp } from "../../src/server/app.ts";

const ADMIN = "adm-test-value-0001-0123456789abcdef";

/** A mock SQL that records every statement text and answers by a matcher. */
function mockSql(answer: (text: string, values: unknown[]) => unknown[]): { sql: SQL; texts: string[] } {
  const texts: string[] = [];
  const run = (text: string, values: unknown[]): unknown[] => {
    texts.push(text);
    return answer(text, values);
  };
  const sql = Object.assign(
    (first: TemplateStringsArray, ...rest: unknown[]) => Promise.resolve(run(first.join("?"), rest)),
    {
      unsafe: (text: string) => Promise.resolve(run(text, [])),
      begin: async (...args: unknown[]) => {
        const cb = args[args.length - 1] as (tx: SQL) => Promise<unknown>;
        return cb(sql as unknown as SQL);
      },
      close: async () => undefined,
    },
  );
  return { sql: sql as unknown as SQL, texts };
}

describe("item 1: live cutoffs ignore smoke apps and unsuccessful requests", () => {
  const FILTERS = [
    "NOT LIKE 'e2e-%'",
    "NOT LIKE 'smoke-%'",
    "input_tokens > 0 OR",
    "est_cost_usd > 0",
  ];

  test("the unified cutoff query carries every filter on the usage rows and the pool apps", async () => {
    const { sql, texts } = mockSql(() => []);
    await loadLiveCutoffs(sql, 1000);
    const query = texts.find((t) => t.includes("FROM gateway_usage"))!;
    for (const f of FILTERS) expect(query).toContain(f);
    expect(query).toContain("a.name NOT LIKE 'e2e-%'");
    expect(query).toContain("a.name NOT LIKE 'smoke-%'");
    expect(query).toContain("u.est_cost_usd > 0");
    expect(query).not.toContain("status = 'ok'");
  });

  test("the reconcile version is 10 and the line limit is 16 MiB", () => {
    expect(HISTORICAL_HISTORY_RECONCILE_VERSION).toBeGreaterThanOrEqual(10);
    expect(HISTORICAL_INGEST_MAX_LINE_BYTES).toBe(16 * 1024 * 1024);
  });

  test("migration 0064 resets skipped and post_cutoff file states and is registered", async () => {
    const mig = await Bun.file(new URL("../../src/gateway/migrations/0064_usage_historical_smoke_cutoff_reset.sql", import.meta.url)).text();
    expect(mig).toContain("DELETE FROM gateway_usage_historical_file_state");
    expect(mig).toContain("status = 'skipped'");
    expect(mig).toContain("error = 'post_cutoff'");
    expect(mig).toContain("status = 'done'");
    expect(mig).toContain("last_event_at");
    expect(mig).toContain("UPDATE gateway_usage_projects_state");
    const pgSrc = await Bun.file(new URL("../../src/gateway/pg-store.ts", import.meta.url)).text();
    expect(pgSrc).toContain("0064_usage_historical_smoke_cutoff_reset");
  });
});

describe("item 2: backfill rollup trigger", () => {
  test("a metadata-only backfill logs and triggers the projects rollup", async () => {
    const lines: string[] = [];
    let rollups = 0;
    const loop = new ConsoleHistoricalIngestLoop({
      runBatch: async () => ({ filesProcessed: 0, eventsInserted: 0, historyEventsInserted: 0, detectedProjectsBackfilled: 3, minInsertedTs: null, behind: false, skipped: false }),
      runProjectsRollup: async () => {
        rollups += 1;
        return undefined;
      },
      info: (l) => lines.push(l),
      warn: () => undefined,
      firstDelayMs: 1_000_000,
    });
    // Tick twice: the first tick rolls up because it is the first batch, the second only because of the backfill.
    await loop.tick();
    await loop.tick();
    await loop.stop?.();
    expect(rollups).toBe(2);
    expect(lines.some((l) => l.includes("backfilled=3"))).toBe(true);
  });

  test("an idle batch with no backfill does not roll up after the first tick", async () => {
    let rollups = 0;
    const loop = new ConsoleHistoricalIngestLoop({
      runBatch: async () => ({ filesProcessed: 0, eventsInserted: 0, historyEventsInserted: 0, minInsertedTs: null, behind: false, skipped: false }),
      runProjectsRollup: async () => {
        rollups += 1;
        return undefined;
      },
      info: () => undefined,
      warn: () => undefined,
      firstDelayMs: 1_000_000,
    });
    await loop.tick();
    await loop.tick();
    await loop.stop?.();
    expect(rollups).toBe(1);
  });
});

describe("item 2: legacy cwd matching against known labels", () => {
  const known = ["acme/widget", "acme/gadget", "other/gadget", "solo/uniquerepo"];

  test("an exact consecutive org/repo pair wins", () => {
    expect(matchProjectFromLegacyCwd("/srv/old/Acme/Widget/src", known)).toBe("acme/widget");
    expect(matchProjectFromLegacyCwd("/srv/old/other/gadget", known)).toBe("other/gadget");
  });

  test("a lone repo segment never matches", () => {
    const k = ["acme/app", "acme/docs", "acme/web", "solo/uniquerepo"];
    expect(matchProjectFromLegacyCwd("/srv/old/uniquerepo/lib", known)).toBeUndefined();
    expect(matchProjectFromLegacyCwd("/srv/old/gadget/lib", known)).toBeUndefined();
    expect(matchProjectFromLegacyCwd("/Users/example-user/app", k)).toBeUndefined();
    expect(matchProjectFromLegacyCwd("/tmp/scratch/app/x", k)).toBeUndefined();
    expect(matchProjectFromLegacyCwd("/home/user/notes/docs", k)).toBeUndefined();
    expect(matchProjectFromLegacyCwd("/home/user/projects/other/web/src", k)).toBeUndefined();
  });

  test("no match, no known labels, and two different exact matches give undefined", () => {
    expect(matchProjectFromLegacyCwd("/srv/old/nothing/here", known)).toBeUndefined();
    expect(matchProjectFromLegacyCwd("/srv/old/acme/widget", [])).toBeUndefined();
    expect(matchProjectFromLegacyCwd("/a/acme/widget/other/gadget", known)).toBeUndefined();
  });

  test("decodeProjectKey uses it for raw and percent-encoded paths that projectFromCwd rejects", () => {
    expect(decodeProjectKey("/srv/old/acme/widget", [])).toBeUndefined();
    expect(decodeProjectKey("/srv/old/acme/widget", known)).toBe("acme/widget");
    expect(decodeProjectKey("%2Fsrv%2Fold%2Fsolo%2Funiquerepo%2Fsrc", known)).toBe("solo/uniquerepo");
  });

  test("the tracker resolves a legacy cwd only when it knows the labels", () => {
    const line = JSON.stringify({ type: "user", cwd: "/srv/old/acme/widget/src" });
    const without = new TranscriptProjectTracker();
    without.observeLine(line);
    expect(without.resolve()).toBeUndefined();
    const withKnown = new TranscriptProjectTracker(known);
    withKnown.observeLine(line);
    expect(withKnown.resolve()).toBe("acme/widget");
  });
});

describe("item 3: setAppDefaultProject", () => {
  const app: GatewayApp = {
    name: "svc-claude",
    owner: "o",
    namespace: "ns",
    provider: "claude",
    style: "anthropic",
    target: { kind: "pool" },
    state: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
  };

  test("memory store: false for a missing app; revoked app keeps its state", async () => {
    const s = new MemoryGatewayStore();
    expect(await s.setAppDefaultProject("nope", "acme/widget")).toBe(false);
    await s.createApp(app);
    await s.revokeApp(app.name);
    expect(await s.setAppDefaultProject(app.name, "acme/widget")).toBe(true);
    expect(await s.getApp(app.name)).toMatchObject({ state: "revoked", defaultProject: "acme/widget" });
    expect(await s.setAppDefaultProject(app.name, null)).toBe(true);
    expect((await s.getApp(app.name))?.defaultProject).toBeUndefined();
  });

  test("pg store: updates only default_project, rewinds on change only, notifies, false when missing", async () => {
    let stored: string | null = null;
    let exists = true;
    const rewinds: string[] = [];
    const notified: string[] = [];
    const updates: string[] = [];
    const { sql } = mockSql((text, values) => {
      if (text.includes("SELECT default_project FROM gateway_apps")) return exists ? [{ default_project: stored }] : [];
      if (text.includes("UPDATE gateway_apps SET default_project")) {
        updates.push(text);
        stored = values[0] as string | null;
        return [];
      }
      if (text.includes("UPDATE gateway_usage_projects_state")) {
        rewinds.push(String(values[0]));
        return [];
      }
      if (text.includes("pg_notify")) notified.push(String(values[1] ?? values[0]));
      return [];
    });
    const pg = new PgGatewayStore("postgres://localhost/test", { sql });
    expect(await pg.setAppDefaultProject("svc-claude", "acme/widget")).toBe(true);
    expect(rewinds).toEqual(["svc-claude"]);
    expect(await pg.setAppDefaultProject("svc-claude", "acme/widget")).toBe(true);
    expect(rewinds).toEqual(["svc-claude"]);
    expect(await pg.setAppDefaultProject("svc-claude", null)).toBe(true);
    expect(rewinds).toEqual(["svc-claude", "svc-claude"]);
    // The statement never writes `state`.
    for (const u of updates) expect(u).not.toContain("state");
    expect(notified.length).toBe(3);
    exists = false;
    expect(await pg.setAppDefaultProject("gone", "acme/widget")).toBe(false);
    expect(notified.length).toBe(3);
  });

  describe("admin PATCH /apps/:name/default-project", () => {
    const setup = async () => {
      const store = new CachedGatewayStore(new MemoryGatewayStore());
      await store.warm();
      const admin = createAdminApp({ store, adminToken: ADMIN, now: () => new Date("2026-12-10T00:00:00.000Z") });
      const call = (path: string, init: RequestInit = {}) =>
        admin.request(`http://admin.test${path}`, { ...init, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" } });
      return { store, call };
    };
    const create = (call: Awaited<ReturnType<typeof setup>>["call"], name: string) =>
      call(`/apps/${name}`, { method: "PUT", body: JSON.stringify({ owner: "o", namespace: "ns", provider: "claude", style: "anthropic", target: { kind: "pin", identity: "id1" } }) });

    test("sets, normalises and clears the label; 404 for a missing app; 400 for a bad label", async () => {
      const { store, call } = await setup();
      expect((await create(call, "web")).status).toBe(201);
      const set = await call("/apps/web/default-project", { method: "PATCH", body: JSON.stringify({ defaultProject: "Acme/Widget" }) });
      expect(set.status).toBe(200);
      expect(((await set.json()) as { defaultProject?: string }).defaultProject).toBe("acme/widget");
      expect((await call("/apps/web/default-project", { method: "PATCH", body: JSON.stringify({ defaultProject: "not a label" }) })).status).toBe(400);
      expect((await call("/apps/web/default-project", { method: "PATCH", body: JSON.stringify({}) })).status).toBe(400);
      expect((await call("/apps/missing/default-project", { method: "PATCH", body: JSON.stringify({ defaultProject: "acme/widget" }) })).status).toBe(404);
      const cleared = await call("/apps/web/default-project", { method: "PATCH", body: JSON.stringify({ defaultProject: null }) });
      expect(((await cleared.json()) as { defaultProject?: string }).defaultProject).toBeUndefined();
      store.stop();
    });

    test("a revoked app takes the update and stays revoked", async () => {
      const { store, call } = await setup();
      await create(call, "old");
      expect((await call("/apps/old/revoke", { method: "POST" })).status).toBe(200);
      const res = await call("/apps/old/default-project", { method: "PATCH", body: JSON.stringify({ defaultProject: "acme/widget" }) });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ state: "revoked", defaultProject: "acme/widget" });
      // A full PUT still refuses a revoked app.
      expect((await create(call, "old")).status).toBe(409);
      store.stop();
    });

    test("needs the admin token", async () => {
      const { store } = await setup();
      const admin = createAdminApp({ store, adminToken: ADMIN, now: () => new Date() });
      const res = await admin.request("http://admin.test/apps/web/default-project", { method: "PATCH", body: "{}" });
      expect(res.status).toBe(401);
      store.stop();
    });
  });

  describe("console PATCH /api/gateway/apps/:name/default-project", () => {
    const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
    const headers = { Host: "127.0.0.1:47129" };
    const mutating = { ...headers, "X-AIS-Console": "1", "content-type": "application/json" };

    test("reaches the seam, needs the console header and validates the body", async () => {
      const seen: string[] = [];
      const consoleApp = createApp({
        ...base,
        gatewayApps: { setDefaultProject: async (name, v) => (seen.push(`${name} ${JSON.stringify(v)}`), { name } as never) },
      });
      const url = "/api/gateway/apps/billing/default-project";
      expect((await consoleApp.request(url, { method: "PATCH", headers: mutating, body: JSON.stringify({ defaultProject: "acme/widget" }) })).status).toBe(200);
      expect((await consoleApp.request(url, { method: "PATCH", headers: mutating, body: JSON.stringify({ defaultProject: null }) })).status).toBe(200);
      expect((await consoleApp.request(url, { method: "PATCH", headers, body: JSON.stringify({ defaultProject: null }) })).status).toBe(403);
      expect((await consoleApp.request(url, { method: "PATCH", headers: mutating, body: JSON.stringify({ defaultProject: 5 }) })).status).toBe(400);
      expect((await consoleApp.request(url, { method: "PATCH", headers: mutating, body: "{}" })).status).toBe(400);
      expect(seen).toEqual(['billing "acme/widget"', "billing null"]);
    });
  });
});

describe("item 4: attribution diagnostics", () => {
  test("both Claude previews share one registry read and report an outage as unknown", async () => {
    const { sql } = mockSql(() => []);
    let reads = 0;
    registerClaudeRegistryLoader(sql, async () => {
      reads++;
      throw new Error("fixture registry unavailable");
    });
    const result = await readProjectsDiagnostics(sql);
    expect(reads).toBe(1);
    expect(result.projectRecovery).toMatchObject({ claudeFolders: null, nestedClaudePreview: null });
    expect(result.unattributedTotals).toEqual([]);
  });

  test("reports stale inputs and the paused batch once without disclosing source evidence", async () => {
    const generation = "2026-09-10T00:00:00Z";
    const { sql } = mockSql(text => {
      if (text.includes("SELECT paused")) return [{ paused: true }];
      if (text.includes("WITH latest AS")) return ["a", "b", "c"].map(source => ({ source, generation, watermark: "current" }));
      if (text.includes("FROM gateway_usage_historical_history_state")) return ["a", "b", "removed"].map(source => ({
        source, generation, reconcile_version: source === "a" ? 0 : HISTORICAL_HISTORY_RECONCILE_VERSION,
        input_watermark: "current", blocked_accounts: source === "a" ? 0 : 2, bedrock_registry_fingerprint: "private-fixture",
      }));
      return [];
    });
    expect((await readProjectsDiagnostics(sql)).historyPublication).toEqual({
      paused: true, requiredVersion: HISTORICAL_HISTORY_RECONCILE_VERSION,
      snapshotSources: 3, staleSources: 3, missingSources: 1, blockedAccounts: 2,
      coverage: { activeRows: 0, uncoveredRows: 0, uncoveredAccounts: 0, snapshotZones: 0, gaps: [], bedrockEvidence: null },
    });
  });

  test("paused coverage checks the latest account, local day and model without changing the ledger", async () => {
    const generation = "2026-09-10T00:00:00Z";
    const { sql, texts } = mockSql(text => {
      if (text.includes("SELECT paused")) return [{ paused: true }];
      if (text.includes("SELECT h.source, h.generation")) return [{
        source: "host-snapshot-daily", provider: "aws-bedrock", identity: "fixture-a", generation, imported_at: generation,
        input_tokens: 100, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, est_cost_usd: 5,
        day: "2026-09-09", zone: "UTC", model: "model-a",
      }];
      if (text.includes("SELECT identity, to_char(ts AT TIME ZONE")) return [
        { identity: "fixture-a", day: "2026-09-09", project: "fixture-org/widget", tokens: 100 },
      ];
      if (text.includes("SELECT historical_key, provider")) return [
        ["fixture-a", "2026-09-09", "model-a"], ["fixture-b", "2026-09-09", "model-a"],
        ["fixture-a", "2026-09-10", "model-a"], ["fixture-a", "2026-09-09", "model-b"],
      ].map(([identity, day, model]) => ({ identity, model, provider: "bedrock", project: null, historical_key: `hh:bedrock:${identity}:${day}` }));
      return [];
    });
    const publication = (await readProjectsDiagnostics(sql)).historyPublication;
    expect(publication?.coverage).toEqual({ activeRows: 4, uncoveredRows: 3, uncoveredAccounts: 2, snapshotZones: 1,
      gaps: ["account", "day", "model"].map(reason => ({ provider: "bedrock", reason, rows: 1 })),
      bedrockEvidence: { pricedAccountDays: 1, matchedAccountDays: 1, unverifiedModelDays: 0, partiallyMatchedAccountDays: 0,
        previewCostUsd: { total: 5, attributed: 5, partialBlank: 0,
          unmatched: { unverifiedModel: 0, noHostTokens: 0, noCodexTokens: 0, noProject: 0, tokenMismatch: 0, noPricedShare: 0 } },
        unmatchedAccountDays: { unverifiedModel: 0, noHostTokens: 0, noCodexTokens: 0, noProject: 0, tokenMismatch: 0, noPricedShare: 0 } } });
    expect(JSON.stringify(publication)).not.toContain("fixture-");
    expect(texts.some(t => /\b(INSERT|UPDATE|DELETE)\b/i.test(t))).toBe(false);
  });

  test("paused Bedrock diagnostics explain each unmatched account day without lending another day's tokens", async () => {
    const generation = "2026-09-15T00:00:00Z";
    const day = "2026-09-09";
    const project = "fixture-org/widget";
    const { sql, texts } = mockSql(text => {
      if (text.includes("SELECT paused")) return [{ paused: true }];
      if (text.includes("SELECT h.source, h.generation")) return ["missing", "blank", "mismatch", "partial", "boundary", "cost-only"].map(identity => ({
        source: "host-snapshot-daily", provider: "bedrock", identity, generation, imported_at: generation,
        input_tokens: identity === "cost-only" ? 0 : 100, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, est_cost_usd: 5,
        day, zone: "Asia/Bangkok", model: "model-a",
      }));
      if (text.includes("SELECT identity, to_char(ts AT TIME ZONE")) return [
        { identity: "missing", day: "2026-09-10", project, tokens: 100 },
        { identity: "foreign", day, project, tokens: 100 },
        { identity: "blank", day, project: "", tokens: 100 },
        { identity: "mismatch", day, project, tokens: 94 },
        { identity: "partial", day, project, tokens: 70 },
        { identity: "partial", day, project: "", tokens: 30 },
        { identity: "boundary", day, project, tokens: 95 },
      ];
      return [];
    });
    const result = (await readProjectsDiagnostics(sql)).historyPublication?.coverage?.bedrockEvidence;
    expect(result).toEqual({
      pricedAccountDays: 6, matchedAccountDays: 2, unverifiedModelDays: 0, partiallyMatchedAccountDays: 1,
      previewCostUsd: { total: 30, attributed: 8.5, partialBlank: 1.5,
        unmatched: { unverifiedModel: 0, noHostTokens: 5, noCodexTokens: 5, noProject: 5, tokenMismatch: 5, noPricedShare: 0 } },
      unmatchedAccountDays: { unverifiedModel: 0, noHostTokens: 1, noCodexTokens: 1, noProject: 1, tokenMismatch: 1, noPricedShare: 0 },
    });
    expect(texts.some(t => /\b(INSERT|UPDATE|DELETE)\b/i.test(t))).toBe(false);
  });

  test("model cost needs stored token days and direct project evidence on the same account and day", async () => {
    const generation = "2026-09-15T00:00:00Z";
    const row = { provider: "bedrock", generation, imported_at: generation, identity: "fixture-a", zone: "UTC",
      input_tokens: 100, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, est_cost_usd: 0 };
    const { sql } = mockSql(text => {
      if (text.includes("SELECT paused")) return [{ paused: true }];
      if (text.includes("SELECT h.source, h.generation")) return [
        { ...row, source: "host-snapshot-models", model: "model-a", input_tokens: 200, first_day: "2026-09-09", last_day: "2026-09-10", est_cost_usd: 12 },
        { ...row, source: "host-snapshot-models", identity: "fixture-b", model: "model-a", last_day: "2026-09-10", est_cost_usd: 5 },
        ...["2026-09-09", "2026-09-10"].map(day => ({ ...row, source: "host-snapshot-daily-tokens", day })),
      ];
      if (text.includes("SELECT identity, to_char(ts AT TIME ZONE")) return [
        { identity: "fixture-a", day: "2026-09-09", project: "fixture-org/widget", tokens: 100 },
        { identity: "fixture-b", day: "2026-09-10", project: "fixture-org/widget", tokens: 100 },
      ];
      return [];
    });
    expect((await readProjectsDiagnostics(sql)).historyPublication?.coverage?.bedrockEvidence)
      .toEqual({ pricedAccountDays: 2, matchedAccountDays: 1, unverifiedModelDays: 1, partiallyMatchedAccountDays: 0,
        previewCostUsd: { total: 17, attributed: 6, partialBlank: 0,
          unmatched: { unverifiedModel: 5, noHostTokens: 0, noCodexTokens: 6, noProject: 0, tokenMismatch: 0, noPricedShare: 0 } },
        unmatchedAccountDays: { unverifiedModel: 0, noHostTokens: 0, noCodexTokens: 1, noProject: 0, tokenMismatch: 0, noPricedShare: 0 } });
  });

  test("a complete interval cannot verify an incomplete interval merged into the same Bedrock model day", async () => {
    const generation = "2026-09-15T00:00:00Z";
    const day = "2026-09-10";
    const row = { provider: "bedrock", generation, imported_at: generation, zone: "Asia/Bangkok",
      input_tokens: 100, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, est_cost_usd: 5 };
    const identities = ["fixture-a", "fixture-b"];
    const { sql, texts } = mockSql(text => {
      if (text.includes("SELECT paused")) return [{ paused: true }];
      if (text.includes("SELECT h.source, h.generation")) return identities.flatMap(identity => [
        { ...row, identity, source: "host-snapshot-models", model: "model-a", first_day: day, last_day: day },
        { ...row, identity, source: "host-snapshot-models", model: "model-a", first_day: identity === "fixture-a" ? null : day, last_day: day },
        { ...row, identity, source: "host-snapshot-daily-tokens", day, input_tokens: 200, est_cost_usd: 0 },
      ]);
      if (text.includes("SELECT identity, to_char(ts AT TIME ZONE")) return identities.map(identity =>
        ({ identity, day, project: "fixture-org/widget", tokens: 200 }));
      return [];
    });
    const result = (await readProjectsDiagnostics(sql)).historyPublication?.coverage?.bedrockEvidence;
    expect(result).toMatchObject({
      pricedAccountDays: 2, matchedAccountDays: 1, unverifiedModelDays: 1,
      previewCostUsd: { total: 20, attributed: 10, partialBlank: 0,
        unmatched: { unverifiedModel: 10, noHostTokens: 0, noCodexTokens: 0, noProject: 0, tokenMismatch: 0, noPricedShare: 0 } },
      unmatchedAccountDays: { unverifiedModel: 1, noPricedShare: 0 },
    });
    expect(texts.some(t => /\b(INSERT|UPDATE|DELETE)\b/i.test(t))).toBe(false);
  });

  test("a token day outside one model span cannot corroborate the combined Bedrock account day", async () => {
    const generation = "2026-09-15T00:00:00Z";
    const row = { provider: "aws-bedrock", generation, imported_at: generation, identity: "fixture-a", zone: "Asia/Bangkok",
      input_tokens: 100, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, est_cost_usd: 5 };
    const day = "2026-09-10";
    const { sql, texts } = mockSql(text => {
      if (text.includes("SELECT paused")) return [{ paused: true }];
      if (text.includes("SELECT h.source, h.generation")) return [
        { ...row, source: "host-snapshot-models", model: "model-a", first_day: day, last_day: day },
        { ...row, source: "host-snapshot-models", model: "model-b", first_day: "2026-09-11", last_day: "2026-09-12" },
        { ...row, source: "host-snapshot-daily-tokens", day, input_tokens: 200, est_cost_usd: 0 },
      ];
      if (text.includes("SELECT identity, to_char(ts AT TIME ZONE")) return [
        { identity: row.identity, day, project: "fixture-org/widget", tokens: 200 },
      ];
      return [];
    });
    expect((await readProjectsDiagnostics(sql)).historyPublication?.coverage?.bedrockEvidence)
      .toEqual({ pricedAccountDays: 1, matchedAccountDays: 0, unverifiedModelDays: 1, partiallyMatchedAccountDays: 0,
        previewCostUsd: { total: 10, attributed: 0, partialBlank: 0,
          unmatched: { unverifiedModel: 5, noHostTokens: 0, noCodexTokens: 0, noProject: 0, tokenMismatch: 5, noPricedShare: 0 } },
        unmatchedAccountDays: { unverifiedModel: 0, noHostTokens: 0, noCodexTokens: 0, noProject: 0, tokenMismatch: 1, noPricedShare: 0 } });
    expect(texts.some(t => /\b(INSERT|UPDATE|DELETE)\b/i.test(t))).toBe(false);
  });

  test("a failed publication check leaves the rest of the report available", async () => {
    const { sql } = mockSql(text => {
      if (text.includes("SELECT paused")) throw new Error("timeout");
      return [];
    });
    expect(await readProjectsDiagnostics(sql)).toMatchObject({ historyPublication: null, unattributedTotals: [] });
  });

  test("reads bounded, read-only counts and cutoffs", async () => {
    const buckets = Array.from({ length: DIAGNOSTICS_MAX_BUCKETS + 1 }, (_, i) => ({
      kind: "b", month: "2026-11", source: i === 0 ? "tr" : "live", provider: "claude", identity: `id${i}`, app: "svc", requests: "2", cost: "1.5", tokens: "10",
    }));
    const { sql, texts } = mockSql((text) => {
      if (text.includes("GROUP BY 1, 2, 3, 4, 5")) return [...buckets, { kind: "t", month: "2026-11", source: "hh", requests: "4", cost: "2" }];
      if (text.includes("FROM ais_transcript_file")) return [{ tool: "claude", has_project: false, stale: true, files: "7" }];
      if (text.includes("gateway_usage_historical_file_state")) return [{ status: "skipped", error: "post_cutoff", files: "3" }];
      if (text.includes("JOIN gateway_apps")) return [];
      if (text.includes("GROUP BY u.provider, u.identity")) return [{ provider: "claude", identity: "id1", first_ts: new Date("2026-11-05T00:00:00.000Z") }];
      return [];
    });
    const out = await readProjectsDiagnostics(sql, new Date("2026-12-10T00:00:00.000Z"));
    expect(out.unattributedByMonthSource.length).toBe(DIAGNOSTICS_MAX_BUCKETS);
    expect(out.unattributedTruncated).toBe(true);
    expect(out.unattributedByMonthSource[0]).toMatchObject({ month: "2026-11", source: "tr", requests: 2, estCostUsd: 1.5, tokens: 10 });
    expect(out.unattributedTotals).toEqual([{ month: "2026-11", source: "hh", requests: 4, estCostUsd: 2 }]);
    expect(out.transcriptFileStats).toEqual([{ tool: "claude", hasProject: false, staleMetadata: true, files: 7 }]);
    expect(out.historicalFileStateStats).toEqual([{ status: "skipped", error: "post_cutoff", files: 3 }]);
    expect(out.liveCutoffs.identities).toEqual([{ provider: "claude", identity: "id1", cutoff: "2026-11-05T00:00:00.000Z" }]);
    const all = texts.join("\n");
    expect(all).toContain("historical_key LIKE 'tr:%'");
    expect(all).toContain("historical_key LIKE 'hh:%'");
    expect(all).toContain("ORDER BY cost DESC");
    expect(all).toContain("a.default_project");
    expect(all.match(/WITH un AS/gu)?.length).toBe(1);
    expect(all).not.toMatch(/\b(INSERT|DELETE|UPDATE)\b/u);
  });

  test("the retained session preview runs independently of project diagnostics", async () => {
    const inner = new MemoryGatewayStore();
    const store = new CachedGatewayStore(inner);
    await store.warm();
    try {
      const admin = createAdminApp({ store, adminToken: ADMIN, now: () => new Date() });
      const read = () => admin.request("/usage/projects/retained-sessions", { headers: { authorization: `Bearer ${ADMIN}` } });
      expect((await read()).status).toBe(503);
      inner.usageProjectsDiagnostics = async () => { throw new Error("unexpected full recount"); };
      const preview = { zone: "UTC", rows: [{ provider: "claude", reason: "no_session", requests: 2, tokens: 10, estCostUsd: 1 }] };
      inner.usageRetainedSessions = async () => preview;
      const response = await read();
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual(preview);
    } finally {
      store.stop();
    }
  });

  test("admin route answers 503 without a database and the console maps results", async () => {
    const store = new CachedGatewayStore(new MemoryGatewayStore());
    await store.warm();
    const admin = createAdminApp({ store, adminToken: ADMIN, now: () => new Date() });
    const res = await admin.request("http://admin.test/usage/projects/diagnostics", { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe("not_configured");
    store.stop();

    const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
    const headers = { Host: "127.0.0.1:47129" };
    const diagnostics = { generatedAt: "2026-12-10T00:00:00.000Z", unattributedByMonthSource: [], unattributedTruncated: false, unattributedTotals: [], transcriptFileStats: [], historicalFileStateStats: [], historicalSessionStateStats: [], projectRecovery: { version: 2, stateVersion: null, doneThrough: null, byMonthProviderCategory: [], compression: null, reconciliation: null }, postRollupUnattributed: [], postRollupUnattributedTotals: [], unpricedByProviderModel: [], archiveCoverageByMonth: { transcriptFiles: [], sessionFiles: [] }, liveCutoffs: { identities: [], pools: [] } };
    const ok = createApp({ ...base, gatewayProjectsDiagnostics: async () => ({ configured: true, diagnostics }) });
    const okRes = await ok.request("/api/usage/projects/diagnostics", { headers });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual(diagnostics);
    const none = createApp({ ...base, gatewayProjectsDiagnostics: async () => ({ configured: false }) });
    expect((await none.request("/api/usage/projects/diagnostics", { headers })).status).toBe(503);
    expect((await createApp({ ...base, peerAddress: "203.0.113.9" }).request("/api/usage/projects/diagnostics", { headers })).status).toBe(401);
  });
});

describe("cache store: revoked app keeps state but follows defaultProject", () => {
  test("refreshApp patches defaultProject on a cached revoked app", async () => {
    const inner = new MemoryGatewayStore();
    const app: GatewayApp = {
      name: "rev-claude", owner: "o", namespace: "ns", provider: "claude", style: "anthropic",
      target: { kind: "pool" }, state: "active", createdAt: "2026-12-01T00:00:00.000Z",
    };
    await inner.putApp(app);
    await inner.revokeApp(app.name);
    const store = new CachedGatewayStore(inner);
    await store.warm();
    expect((await store.getApp(app.name))?.defaultProject).toBeUndefined();
    // Another replica changes the label in the shared store.
    await inner.setAppDefaultProject(app.name, "acme/widget");
    await store.refreshApp(app.name);
    const got = await store.getApp(app.name);
    expect(got?.state).toBe("revoked");
    expect(got?.defaultProject).toBe("acme/widget");
    await inner.setAppDefaultProject(app.name, null);
    await store.refreshApp(app.name);
    expect((await store.getApp(app.name))?.defaultProject).toBeUndefined();
  });
});
