import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { readdir } from "node:fs/promises";
import { isDataError } from "../../src/gateway/ledger-buffer.ts";
import { checkCodexRedemptionFence, PgPoolResetJournal, poolWindowKey } from "../../src/gateway/pool-reset.ts";
import { PgResetCreditInvalidations } from "../../src/gateway/reset-credit-cache.ts";
import { PgUsageReadings } from "../../src/gateway/usage-readings.ts";
import { migrate, PgGatewayStore } from "../../src/gateway/pg-store.ts";
import { TOOLS_ROLLUP_LOCK_KEY } from "../../src/gateway/tools-rollup-pg.ts";
import { PROJECTS_ROLLUP_LOCK_KEY, PROJECTS_ROLLUP_WIDE_TRAIL_DAYS, rollupProjectsDaily } from "../../src/gateway/projects-rollup-pg.ts";
import { authoriseHistoricalWriter } from "../../src/gateway/historical-ledger-pg.ts";
import type { HistoricalUsageEvent } from "../../src/gateway/historical-ingest.ts";
import { insertEventsInTx, rewindProjectsState } from "../../src/gateway/historical-ingest-pg.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { consumerOf, type UsageRow } from "../../src/gateway/types.ts";
import { generateToken, verifyToken } from "../../src/gateway/tokens.ts";
import { browserStoreContract } from "./browser-store-contract.ts";
import { deviceStoreContract } from "./device-store-contract.ts";
import { storeContract } from "./store-contract.ts";

const url = process.env.AIS_GATEWAY_TEST_DATABASE_URL;

/** The 0029 rule: the name up to the first "-<own provider>" part that ends the name or is followed by "-". */
const old0029 = (name: string, provider: string): string => {
  let from = 0;
  for (;;) {
    const at = name.indexOf(`-${provider}`, from);
    if (at < 0) return name;
    const end = at + provider.length + 1;
    if (at > 0 && (end === name.length || name[end] === "-")) return name.slice(0, at);
    from = at + 1;
  }
};

describe("MemoryGatewayStore contract", () => {
  storeContract(async () => new MemoryGatewayStore());
});

describe("PgGatewayStore.putApp default_project rewind (mock SQL)", () => {
  test("rewinds gateway_usage_projects_state only when default_project changes", async () => {
    let storedDefaultProject: string | null = null;
    const rewindApps: string[] = [];

    const handler = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
      const text = strings.join("?");
      if (text.includes("SELECT default_project FROM gateway_apps")) {
        return [{ default_project: storedDefaultProject }];
      }
      if (text.includes("INSERT INTO gateway_apps")) {
        storedDefaultProject = (values[11] as string | null) ?? null;
        return [{ name: values[0] }];
      }
      if (text.includes("UPDATE gateway_usage_projects_state")) {
        rewindApps.push(String(values[0]));
        return [];
      }
      return [];
    };

    const mockSql = Object.assign(
      (first: TemplateStringsArray, ...rest: unknown[]) => handler(first, ...rest),
      {
        begin: async <T,>(cb: (tx: SQL) => Promise<T>): Promise<T> => cb(mockSql as unknown as SQL),
        close: async () => undefined,
      },
    ) as unknown as SQL;

    const pgStore = new PgGatewayStore("postgres://localhost/test", { sql: mockSql });
    const baseApp = {
      name: "svc-claude",
      owner: "o",
      namespace: "ns",
      provider: "claude" as const,
      style: "anthropic" as const,
      target: { kind: "pool" as const },
      state: "active" as const,
      createdAt: "2026-12-01T00:00:00.000Z",
    };

    // NULL -> NULL: unchanged, no rewind.
    await pgStore.putApp(baseApp);
    expect(rewindApps).toEqual([]);

    // NULL -> acme/alpha: changed, rewinds.
    await pgStore.putApp({ ...baseApp, defaultProject: "acme/alpha" });
    expect(rewindApps).toEqual(["svc-claude"]);

    // acme/alpha -> acme/alpha: unchanged, no rewind.
    await pgStore.putApp({ ...baseApp, defaultProject: "acme/alpha" });
    expect(rewindApps).toEqual(["svc-claude"]);

    // acme/alpha -> acme/beta: changed, rewinds.
    await pgStore.putApp({ ...baseApp, defaultProject: "acme/beta" });
    expect(rewindApps).toEqual(["svc-claude", "svc-claude"]);

    // acme/beta -> NULL: cleared, rewinds.
    await pgStore.putApp(baseApp);
    expect(rewindApps).toEqual(["svc-claude", "svc-claude", "svc-claude"]);
  });
});

const optOut = process.env.AIS_GATEWAY_TEST_NO_DATABASE === "1";

if (!url && process.env.CI && !optOut) {
  test("pg store tests need AIS_GATEWAY_TEST_DATABASE_URL in CI", () => {
    throw new Error(
      "AIS_GATEWAY_TEST_DATABASE_URL is unset in CI; provide a Postgres service or set AIS_GATEWAY_TEST_NO_DATABASE=1",
    );
  });
} else if (!url) {
  console.warn("SKIP pg-store tests: AIS_GATEWAY_TEST_DATABASE_URL is not set");
  test.skip("pg store tests need AIS_GATEWAY_TEST_DATABASE_URL", () => {});
} else {
  const stores: PgGatewayStore[] = [];
  afterAll(async () => {
    for (const s of stores) await s.close();
  });

  // Close every earlier store before making the next, so pools never pile up past max_connections.
  async function fresh(): Promise<PgGatewayStore> {
    const old = stores.splice(0);
    for (const s of old) await s.close();
    await reset();
    await migrate(url as string);
    const s = new PgGatewayStore(url as string);
    stores.push(s);
    return s;
  }

  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!dbName.includes("test")) {
    throw new Error(`refusing to reset database "${dbName}": its name must contain "test"`);
  }

  async function reset(): Promise<void> {
    const sql = new SQL(url as string);
    try {
      // One statement per table: TimescaleDB refuses to drop a hypertable together with other objects.
      for (const t of ["device_pairings", "device_bindings", "browser_tokens", "browser_pairings", "browser_agent_tokens", "browser_bindings"]) {
        await sql.unsafe(`DROP TABLE IF EXISTS ${t} CASCADE`);
      }
      await sql`DROP TABLE IF EXISTS gateway_chat_events CASCADE`;
      await sql`DROP TABLE IF EXISTS gateway_chats CASCADE`;
      await sql`DROP TABLE IF EXISTS gateway_side_counts CASCADE`;
      await sql`DROP TABLE IF EXISTS gateway_refresh_journal CASCADE`;
      await sql`DROP TABLE IF EXISTS gateway_usage_history CASCADE`;
      await sql`DROP TABLE IF EXISTS usage_readings CASCADE`;
      await sql`DROP TABLE IF EXISTS gateway_usage_tools_daily CASCADE`;
      await sql`DROP TABLE IF EXISTS gateway_usage_tools_state CASCADE`;
      await sql`DROP TABLE IF EXISTS gateway_usage_projects_daily CASCADE`;
      await sql`DROP TABLE IF EXISTS gateway_usage_projects_state CASCADE`;
      await sql`DROP VIEW IF EXISTS ais_session_tree CASCADE`;
      await sql`DROP TABLE IF EXISTS ais_session_path CASCADE`;
      await sql`DROP TABLE IF EXISTS ais_session_part CASCADE`;
      await sql`DROP TABLE IF EXISTS ais_session_file CASCADE`;
      // The continuous aggregate depends on the hypertable, so it goes first.
      await sql`DROP MATERIALIZED VIEW IF EXISTS gateway_usage_15m CASCADE`;
      await sql`DROP TABLE IF EXISTS gateway_usage CASCADE`;
      await sql`DROP TABLE IF EXISTS gateway_tokens CASCADE`;
      await sql`DROP TABLE IF EXISTS gateway_apps CASCADE`;
      await sql`DROP TABLE IF EXISTS schema_migrations CASCADE`;
    } finally {
      await sql.close();
    }
  }

  test("migration 0027 keeps a browser agent token from before providers without a provider", async () => {
    await fresh();
    const sql = new SQL(url);
    try {
      // The table as it was before 0027: no provider column, and the migration not yet recorded.
      await sql`ALTER TABLE browser_agent_tokens DROP COLUMN provider`;
      await sql`DELETE FROM schema_migrations WHERE version = '0027_browser_agent_provider'`;
      await sql`INSERT INTO browser_agent_tokens (identity, prefix, hash, created_at) VALUES ('old-id', 'oldp0027', 'h', now())`;
    } finally {
      await sql.close();
    }
    await migrate(url);
    await migrate(url);
    const s = new PgGatewayStore(url);
    stores.push(s);
    const old = await s.agentTokenByPrefix("oldp0027");
    expect(old).toMatchObject({ identity: "old-id" });
    expect(old).not.toHaveProperty("provider");
    // A new token keeps its own provider, and revoking it leaves the old token alone.
    await s.addAgentToken({ provider: "codex", identity: "old-id", prefix: "newp0027", hash: "h", createdAt: new Date().toISOString() });
    expect((await s.agentTokenByPrefix("newp0027"))?.provider).toBe("codex");
    await s.revokeAgentTokens("old-id", "codex");
    expect(await s.agentTokenByPrefix("newp0027")).toBeUndefined();
    expect(await s.agentTokenByPrefix("oldp0027")).toBeDefined();
  });

  test("migration 0029 backfills the consumer like consumerOf, keeps a stored one and is safe to run twice", async () => {
    await fresh();
    const cases: [string, string][] = [["agents-claude", "claude"], ["agents-codex", "codex"], ["t3-claude-synthetic-id", "claude"], ["t3-codex-claude", "codex"], ["solo", "claude"], ["claude-pool", "claude"], ["x-claudette", "claude"], ["a-claude-claude", "claude"], ["x-claudette-claude", "claude"], ["a--claude", "claude"], ["-claude-claude", "claude"]];
    const sql = new SQL(url);
    try {
      await sql`ALTER TABLE gateway_apps DROP COLUMN consumer`;
      await sql`DELETE FROM schema_migrations WHERE version = '0029_app_consumer'`;
      for (const [name, provider] of cases) {
        await sql`INSERT INTO gateway_apps (name, owner, namespace, provider, style, target, state, created_at) VALUES (${name}, 'o', 'ns', ${provider}, 'anthropic', '{"kind":"pool"}'::jsonb, 'active', now())`;
      }
    } finally {
      await sql.close();
    }
    await migrate(url);
    // A preset value, then the migration again with the column in place: the IF NOT EXISTS and WHERE consumer IS NULL guards run.
    const sql2 = new SQL(url);
    try {
      await sql2`INSERT INTO gateway_apps (name, owner, namespace, provider, style, target, state, consumer, created_at) VALUES ('preset-claude', 'o', 'ns', 'claude', 'anthropic', '{"kind":"pool"}'::jsonb, 'active', 'custom', now())`;
      await sql2`DELETE FROM schema_migrations WHERE version = '0029_app_consumer'`;
    } finally {
      await sql2.close();
    }
    await migrate(url);
    const s = new PgGatewayStore(url);
    stores.push(s);
    for (const [name, provider] of cases) {
      expect((await s.getApp(name))?.consumer).toBe(old0029(name, provider));
    }
    expect((await s.getApp("preset-claude"))?.consumer).toBe("custom");
  });

  test("migration 0030 regroups numbered and cross-provider keys like consumerOf, keeps a hand-set consumer and is safe to run twice", async () => {
    await fresh();
    const cases: [string, string][] = [["agents-claude", "claude"], ["e2e-claude2", "claude"], ["headlamp-agent-codex2", "codex"], ["headlamp-agent-grok2", "grok"], ["headlamp-agent-kimi2", "kimi"], ["headlamp-agent-opencode2", "opencode"], ["headlamp-agent-ali2", "zai"], ["t3-claude-kimi-synthetic-id", "kimi"], ["t3-codex-claude", "codex"], ["solo", "claude"], ["claude-pool", "claude"], ["x-claudette", "claude"], ["x-claudette-claude", "claude"], ["a--claude", "claude"], ["-claude-claude", "claude"], ["-claude", "claude"], ["x-claude2b", "claude"], ["a-claude10-b-codex", "codex"]];
    const sql = new SQL(url);
    try {
      await sql`DELETE FROM schema_migrations WHERE version = '0030_app_consumer_numbered'`;
      for (const [name, provider] of cases) {
        await sql`INSERT INTO gateway_apps (name, owner, namespace, provider, style, target, state, consumer, created_at) VALUES (${name}, 'o', 'ns', ${provider}, 'anthropic', '{"kind":"pool"}'::jsonb, 'active', ${old0029(name, provider)}, now())`;
      }
      // Hand-set consumers must survive, also one named like a numbered key.
      await sql`INSERT INTO gateway_apps (name, owner, namespace, provider, style, target, state, consumer, created_at) VALUES ('team-claude2', 'o', 'ns', 'claude', 'anthropic', '{"kind":"pool"}'::jsonb, 'active', 'custom', now())`;
      await sql`INSERT INTO gateway_apps (name, owner, namespace, provider, style, target, state, consumer, created_at) VALUES ('hand-claude3', 'o', 'ns', 'claude', 'anthropic', '{"kind":"pool"}'::jsonb, 'active', 'hand-set', now())`;
    } finally {
      await sql.close();
    }
    await migrate(url);
    const check = async (): Promise<void> => {
      const s = new PgGatewayStore(url);
      stores.push(s);
      for (const [name] of cases) expect((await s.getApp(name))?.consumer).toBe(consumerOf(name));
      expect((await s.getApp("team-claude2"))?.consumer).toBe("custom");
      // A hand-set value that differs from the old rule's result stays. (A value equal to that result cannot be told from an untouched row, so it moves.)
      expect((await s.getApp("hand-claude3"))?.consumer).toBe("hand-set");
    };
    await check();
    const sql2 = new SQL(url);
    try {
      await sql2`DELETE FROM schema_migrations WHERE version = '0030_app_consumer_numbered'`;
    } finally {
      await sql2.close();
    }
    await migrate(url);
    await check();
  });

  test("pool reset journal blocks duplicate attempts and verifies a later usage reading once", async () => {
    await migrate(url);
    const sql = new SQL(url);
    const identity = `sample-journal-${crypto.randomUUID()}`;
    const credit = `credit-SYNTHETIC_FIXTURE-${crypto.randomUUID()}`;
    const request = crypto.randomUUID();
    const reservation = crypto.randomUUID();
    const reported = credit;
    const accountId = `account-SYNTHETIC_FIXTURE-${crypto.randomUUID()}`;
    const journal = new PgPoolResetJournal(sql);
    const invalidations = new PgResetCreditInvalidations(sql);
    const consumedAt = Date.now() - 1_000;
    const capturedAt = new Date(consumedAt - 1).toISOString();
    const baseline = { status: "live" as const, capturedAt, windows: [{ label: "week", utilization: 98, resetsAt: new Date(consumedAt + 1_000).toISOString() }] };
    try {
      expect(await journal.recordAttempt(credit, request, identity, reservation, accountId)).toBe(true);
      expect(await journal.recordAttempt(credit, crypto.randomUUID(), identity, crypto.randomUUID())).toBe(false);
      expect(await journal.recordAttempt(`${credit}-different`, request, identity, crypto.randomUUID())).toBe(false);
      expect(await journal.inventoryFenceScope(identity)).toEqual({ any: true, relevant: true });
      expect(await journal.inventoryFenceScope(`${identity}-alias`, accountId)).toEqual({ any: true, relevant: true });
      expect(await journal.inventoryFenceScope(`${identity}-alias`)).toEqual({ any: true, relevant: true });
      expect(await journal.inventoryFenceScope(`${identity}-unrelated`, `${accountId}-unrelated`)).toEqual({ any: true, relevant: false });
      await journal.releaseAttempt(credit, crypto.randomUUID());
      expect(await journal.usedCredits([credit])).toEqual(new Set([credit]));
      expect(await journal.manualAttempted(credit)).toBe(true);
      await journal.releaseAttempt(credit, reservation);
      expect(await journal.manualAttempted(credit)).toBe(false);
      expect(await journal.recordAttempt(credit, request, identity, reservation, accountId)).toBe(true);
      await invalidations.invalidate(identity);
      const version = await invalidations.version(identity);
      await journal.recordOutcome(credit, reservation, reported, "reset", { version, baseline, consumedAt });
      await journal.releaseAttempt(credit, reservation);
      expect(await journal.manualAttempted(credit)).toBe(true);
      expect(await journal.usedCredits([credit])).toEqual(new Set([credit]));
      expect(await journal.accountOutcomePending(identity, accountId)).toBe(false);
      const alias = `${identity}-alias`;
      const incomplete = {
        credential: { identity: alias, accessToken: "access-SYNTHETIC_FIXTURE-alias" },
        inventory: async () => ({ available_count: 2, credits: [{ id: `${credit}-other`, status: "available" }] }),
      };
      await expect(checkCodexRedemptionFence(journal, alias, incomplete)).rejects.toThrow("already attempted");
      const relieved = { ...baseline, windows: [{ label: "week", utilization: 20 }] };
      await journal.reconcileReading(identity, relieved);
      expect(await journal.verifiedAt([identity])).toBeUndefined();
      await journal.reconcileReading(identity, { ...relieved, capturedAt: baseline.windows[0].resetsAt });
      expect(await journal.verifiedAt([identity])).toBeUndefined();

      const earlier = { ...relieved, capturedAt: new Date(consumedAt + 1).toISOString() };
      const legacyProof = JSON.stringify({ [poolWindowKey(baseline.windows[0])]: 98 });
      await sql`UPDATE codex_pool_reset_attempts SET baseline = ${legacyProof}::text::jsonb WHERE credit_id = ${credit}`;
      await journal.reconcileReading(identity, earlier);
      expect(await journal.verifiedAt([identity])).toBeUndefined();

      const proof = JSON.stringify({ [poolWindowKey(baseline.windows[0])]: { utilisation: 98, resetsAt: baseline.windows[0].resetsAt } });
      await sql`UPDATE codex_pool_reset_attempts SET baseline = ${proof}::text::jsonb WHERE credit_id = ${credit}`;
      await journal.reconcileReading(identity, earlier);
      const verifiedAt = await journal.verifiedAt([identity]);
      expect(verifiedAt).toBeGreaterThan(consumedAt);
      await journal.markVerified(identity, version);
      expect(await journal.verifiedAt([identity])).toBe(verifiedAt);
    } finally {
      await sql`DELETE FROM codex_pool_reset_attempts WHERE credit_id = ${credit}`;
      await sql`DELETE FROM reset_credit_invalidations WHERE provider = 'codex' AND identity = ${identity}`;
      await sql.close();
    }
  });

  describe("migrate", () => {
    test("a migration that cannot get its table lock gives up quickly instead of queueing, and succeeds on retry", async () => {
      await reset();
      await migrate(url);
      const admin = new SQL(url);
      const holder = new SQL(url);
      await admin`ALTER TABLE gateway_refresh_journal DROP COLUMN IF EXISTS code`;
      await admin`DELETE FROM schema_migrations WHERE version = '0007_refresh_journal_code'`;
      // Make 0007 pending again, then hold a share lock: its ALTER needs ACCESS EXCLUSIVE and would queue behind the holder.
      let releaseLock!: () => void;
      const held = new Promise<void>((r) => (releaseLock = r));
      let locked!: () => void;
      const lockTaken = new Promise<void>((r) => (locked = r));
      const tx = holder.begin(async (t) => {
        await t`LOCK TABLE gateway_refresh_journal IN ACCESS SHARE MODE`;
        locked();
        await held;
      });
      await lockTaken;
      const started = Date.now();
      const failure = await migrate(url, { lockTimeoutMs: 200, attempts: 1 }).then(() => undefined, (e) => e);
      expect((failure as { errno?: string } | undefined)?.errno).toBe("55P03");
      expect(Date.now() - started).toBeLessThan(5_000);
      // The retry path: the lock is released while the migration waits between attempts.
      setTimeout(() => releaseLock(), 300);
      await migrate(url, { lockTimeoutMs: 200, attempts: 5 });
      await tx;
      const col = await admin`SELECT 1 AS x FROM information_schema.columns WHERE table_name = 'gateway_refresh_journal' AND column_name = 'code'`;
      expect(col.length).toBe(1);
      await holder.close();
      await admin.close();
    });

    test("migrate is idempotent", async () => {
      await reset();
      await migrate(url);
      const sql = new SQL(url);
      try {
        const firstRun = (await sql`SELECT version FROM schema_migrations ORDER BY version`).map((r: { version: string }) => r.version);
        await migrate(url);
        await Promise.all([migrate(url), migrate(url)]);
        const rows = await sql`SELECT version FROM schema_migrations ORDER BY version`;
        const repeatRun = rows.map((r: { version: string }) => r.version);
        const files = await readdir(new URL("../../src/gateway/migrations/", import.meta.url));
        const diskVersions = files
          .filter((file) => /^\d{4}_.+\.sql$/.test(file))
          .map((file) => file.slice(0, -4))
          .sort();
        expect(firstRun).toEqual(diskVersions);
        expect(repeatRun).toEqual(diskVersions);
        expect(diskVersions).toContain("0016_reset_credit_invalidations");
        const t = await sql`SELECT to_regclass('gateway_usage') AS r`;
        expect(t[0].r).toBe("gateway_usage");
        const resetTable = await sql`SELECT to_regclass('reset_credit_invalidations') AS r`;
        expect(resetTable[0].r).toBe("reset_credit_invalidations");
        const ext = await sql`SELECT 1 AS x FROM pg_extension WHERE extname = 'timescaledb'`;
        const requireTimescale = Boolean(process.env.CI) && !optOut;
        if (requireTimescale) expect(ext.length).toBe(1);
        if (ext.length > 0) {
          const h = await sql`SELECT hypertable_name FROM timescaledb_information.hypertables`;
          expect(h.map((r: { hypertable_name: string }) => r.hypertable_name)).toContain("gateway_usage");
          const agg = await sql`SELECT view_name FROM timescaledb_information.continuous_aggregates WHERE view_name = 'gateway_usage_15m'`;
          expect(agg.length).toBe(1);
          // A cagg policy job names the materialization hypertable, not the view.
          const jobs = await sql`SELECT 1 AS x FROM timescaledb_information.jobs j
            JOIN timescaledb_information.continuous_aggregates c ON j.hypertable_name = c.materialization_hypertable_name
            WHERE c.view_name = 'gateway_usage_15m' AND j.proc_name = 'policy_refresh_continuous_aggregate'`;
          expect(jobs.length).toBe(1);
        } else {
          // Without TimescaleDB the plain table stays, the rollup is skipped and the version is still recorded.
          expect(rows.map((r: { version: string }) => r.version)).toContain("0009_usage_rollup");
          const view = await sql`SELECT to_regclass('gateway_usage_15m') AS r`;
          expect(view[0].r).toBeNull();
        }
      } finally {
        await sql.close();
      }
    });
  });

  describe("ledger metadata columns", () => {
    test("TTFB, stop reason, tool counts, names and reasoning tokens round-trip", async () => {
      const store = await fresh();
      const base = { app: "meta-app", provider: "claude" as const, identity: "meta-id", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 900, streamed: true };
      await store.appendUsage([
        { ...base, ts: "2026-11-02T10:00:00.000Z", ttfbMs: 310, stopReason: "tool_use", toolCalls: 2, toolNames: ["Read", "Bash"], toolErrors: 1, reasoningTokens: 1 },
        { ...base, ts: "2026-11-02T10:00:01.000Z" },
      ]);
      const sql = new SQL(url as string);
      try {
        const got = await sql`SELECT ttfb_ms, stop_reason, tool_calls, tool_names, tool_errors, reasoning_tokens FROM gateway_usage WHERE app = 'meta-app' ORDER BY ts`;
        expect(got[0]).toMatchObject({ ttfb_ms: 310, stop_reason: "tool_use", tool_calls: 2, tool_errors: 1 });
        expect(JSON.parse(got[0].tool_names)).toEqual(["Read", "Bash"]);
        expect(Number(got[0].reasoning_tokens)).toBe(1);
        expect(got[1]).toEqual({ ttfb_ms: null, stop_reason: null, tool_calls: null, tool_names: null, tool_errors: null, reasoning_tokens: null });
      } finally {
        await sql.close();
      }
    });
  });

  describe("usage rollup", () => {
    const DAY = 86_400_000;
    const start = Date.UTC(2026, 9, 20); // 20 Oct 2026
    const zones = ["UTC", "Asia/Bangkok", "Europe/London", "Asia/Kathmandu", "Australia/Lord_Howe", "America/St_Johns"];
    const providers = ["claude", "codex"] as const;
    const apps = ["web", "batch", "bot"];
    const models = ["claude-sonnet-4-5", "claude-opus-4-1", "gpt-5", null, "unknown-model-x"];

    // Small deterministic generator (LCG), so a failure repeats.
    function rng(seed: number): () => number {
      let x = seed >>> 0;
      return () => {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
        return x / 2 ** 32;
      };
    }

    function makeRows(from: number, to: number, count: number, seed: number) {
      const rnd = rng(seed);
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
      // Instants that are local midnights in the tested zones on the tested days, and bucket edges.
      const special: number[] = [];
      for (let d = Math.floor(from / DAY) * DAY; d < to; d += DAY) {
        for (const mins of [0, 17 * 60, 18 * 60 + 15, 13 * 60, 2 * 60 + 30, 3 * 60 + 30, 23 * 60, 15, 30, 45]) special.push(d + mins * 60_000);
      }
      const rows = [];
      for (let i = 0; i < count; i += 1) {
        const r = rnd();
        let ts: number;
        if (r < 0.2) ts = special[Math.floor(rnd() * special.length)] as number;
        else if (r < 0.4) ts = from + Math.floor(rnd() * ((to - from) / 900_000)) * 900_000;
        else ts = from + Math.floor(rnd() * (to - from));
        ts = Math.min(Math.max(ts, from), to - 1);
        const hasCost = rnd() < 0.6;
        const tokens = () => (rnd() < 0.1 ? 0 : Math.floor(rnd() * 5000));
        rows.push({
          ts: new Date(ts).toISOString(),
          app: pick(apps),
          provider: pick(providers),
          identity: `id${Math.floor(rnd() * 4)}`,
          model: pick(models) ?? undefined,
          inputTokens: tokens(),
          outputTokens: tokens(),
          cacheReadTokens: tokens(),
          cacheWriteTokens: tokens(),
          estCostUsd: hasCost ? Math.round(rnd() * 1e6) / 1e5 : undefined,
          status: "ok",
          httpStatus: 200,
          latencyMs: 5,
          streamed: false,
        });
      }
      return rows;
    }

    async function refresh(): Promise<void> {
      const sql = new SQL(url as string);
      try {
        await sql.unsafe("CALL refresh_continuous_aggregate('gateway_usage_15m', NULL, NULL)");
      } finally {
        await sql.close();
      }
    }

    const iso = (ms: number): Date => new Date(ms);
    // Unaligned, aligned, short and open ranges, plus a range across the London DST end (25 Oct 2026).
    const ranges: { name: string; since: Date; until?: Date }[] = [
      { name: "all time", since: new Date("1970-01-01T00:00:00.000Z") },
      { name: "all time with until", since: new Date("1970-01-01T00:00:00.000Z"), until: iso(start + 9 * DAY) },
      { name: "unaligned both ends", since: iso(start + 2 * DAY + 7 * 60_000 + 13), until: iso(start + 6 * DAY + 41 * 60_000 + 977) },
      { name: "aligned both ends", since: iso(start + 3 * DAY + 900_000), until: iso(start + 7 * DAY + 3 * 900_000) },
      { name: "until on a boundary", since: iso(start + DAY + 123_456), until: iso(start + 5 * DAY) },
      { name: "since on a boundary, until open", since: iso(start + 4 * DAY + 2 * 900_000) },
      { name: "since unaligned, until open", since: iso(start + 4 * DAY + 5 * 60_000) },
      { name: "shorter than a bucket", since: iso(start + 3 * DAY + 60_000), until: iso(start + 3 * DAY + 9 * 60_000) },
      { name: "one bucket exactly", since: iso(start + 3 * DAY), until: iso(start + 3 * DAY + 900_000) },
      { name: "just over one bucket", since: iso(start + 3 * DAY - 1), until: iso(start + 3 * DAY + 900_001) },
      { name: "empty", since: iso(start + 3 * DAY), until: iso(start + 3 * DAY) },
      { name: "DST end in London", since: new Date("2026-10-24T20:00:00.000Z"), until: new Date("2026-10-26T05:30:00.000Z") },
      { name: "before the data", since: new Date("2020-01-01T00:00:00.000Z"), until: new Date("2020-02-01T00:00:00.000Z") },
    ];

    function expectSameRows(got: unknown[], want: unknown[], label: string): void {
      expect(got.length, `${label}: row count`).toBe(want.length);
      for (let i = 0; i < want.length; i += 1) {
        const g = got[i] as Record<string, unknown>;
        const w = want[i] as Record<string, unknown>;
        const { estCostUsd: gc, ...gRest } = g;
        const { estCostUsd: wc, ...wRest } = w;
        expect(gRest, `${label}: row ${i}`).toEqual(wRest);
        expect(Math.abs((gc as number) - (wc as number)), `${label}: cost of row ${i}`).toBeLessThan(1e-6);
      }
    }

    async function compareAll(rollup: PgGatewayStore, raw: PgGatewayStore, stage: string): Promise<void> {
      for (const r of ranges) {
        const label = `${stage} / ${r.name}`;
        expectSameRows(await rollup.usageByIdentity(r.since, r.until), await raw.usageByIdentity(r.since, r.until), `${label} / identity`);
        expectSameRows(await rollup.usageByModel(r.since, r.until), await raw.usageByModel(r.since, r.until), `${label} / model`);
        for (const tz of zones) {
          expectSameRows(await rollup.usageByModelDaily(r.since, r.until, tz), await raw.usageByModelDaily(r.since, r.until, tz), `${label} / daily ${tz}`);
          expectSameRows(await rollup.usageByModelDaily(r.since, r.until, tz, true), await raw.usageByModelDaily(r.since, r.until, tz, true), `${label} / daily by app ${tz}`);
        }
      }
    }

    test("rollup reads equal raw reads before and after each refresh, with late rows", async () => {
      const rollup = await fresh();
      const raw = new PgGatewayStore(url as string, { usageRollup: "off" });
      stores.push(raw);
      const hasTimescale = await rollup.usesUsageRollup();
      if (Boolean(process.env.CI) && !optOut) expect(hasTimescale).toBe(true);
      expect(await raw.usesUsageRollup()).toBe(false);
      if (!hasTimescale) {
        console.warn("SKIP usage rollup equivalence: TimescaleDB is not available");
        return;
      }
      // Stage 0: nothing materialised, so every row comes from the real-time tail.
      await rollup.appendUsage(makeRows(start, start + 9 * DAY, 3000, 1));
      await compareAll(rollup, raw, "unrefreshed");
      // Stage 1: materialised.
      await refresh();
      await compareAll(rollup, raw, "refreshed");
      // Stage 2: rows after the watermark come through the real-time path.
      await rollup.appendUsage(makeRows(start + 9 * DAY, start + 10 * DAY + 6 * 3_600_000, 800, 2));
      await compareAll(rollup, raw, "real-time tail");
      // Stage 3: late rows inside the materialised range show after the next refresh.
      await rollup.appendUsage(makeRows(start + DAY, start + 8 * DAY, 500, 3));
      await refresh();
      await compareAll(rollup, raw, "second refresh");
    }, 120_000);

    test("an invalid zone fails on both paths and a zone off the 15-minute grid reads the raw ledger", async () => {
      const rollup = await fresh();
      const raw = new PgGatewayStore(url as string, { usageRollup: "off" });
      stores.push(raw);
      await rollup.appendUsage(makeRows(start, start + 3 * DAY, 200, 4));
      const since = new Date("1970-01-01T00:00:00.000Z");
      const bad = await rollup.usageByModelDaily(since, undefined, "Not/AZone").then(() => undefined, (e) => e);
      const badRaw = await raw.usageByModelDaily(since, undefined, "Not/AZone").then(() => undefined, (e) => e);
      expect(bad).toBeDefined();
      expect(badRaw).toBeDefined();
      // A fixed offset of +00:07 is not a multiple of 15 minutes.
      const odd = "<+00:07>-00:07";
      expectSameRows(await rollup.usageByModelDaily(since, undefined, odd), await raw.usageByModelDaily(since, undefined, odd), "odd offset");
    });

    test("the zone guard answers at once on an empty table and for a range past the data", async () => {
      const s = await fresh();
      const guard = (since: Date, until: Date | undefined) =>
        (s as unknown as { zoneFitsBuckets(tz: string, a: Date, b: Date | undefined): Promise<boolean> }).zoneFitsBuckets("Asia/Kathmandu", since, until);
      const epoch = new Date("1970-01-01T00:00:00.000Z");
      let t0 = Date.now();
      expect(await guard(epoch, undefined)).toBe(true);
      expect(await s.usageByModelDaily(epoch, undefined, "Asia/Kathmandu")).toEqual([]);
      expect(Date.now() - t0).toBeLessThan(2_000);
      await s.appendUsage(makeRows(start, start + DAY, 20, 5));
      t0 = Date.now();
      expect(await guard(new Date(start + 5 * DAY), undefined)).toBe(true);
      expect(await guard(new Date(start + 5 * DAY), new Date(start + 6 * DAY))).toBe(true);
      expect(await guard(epoch, new Date(start - DAY))).toBe(true);
      expect(await guard(epoch, undefined)).toBe(true);
      expect(Date.now() - t0).toBeLessThan(2_000);
    });

    test("migrate succeeds again after the rollup is dropped and rebuilds it", async () => {
      const s = await fresh();
      if (!(await s.usesUsageRollup())) return;
      const sql = new SQL(url as string);
      try {
        await sql`DROP MATERIALIZED VIEW gateway_usage_15m CASCADE`;
        await sql`DELETE FROM schema_migrations WHERE version = '0009_usage_rollup'`;
        await migrate(url as string);
        const r = await sql`SELECT to_regclass('gateway_usage_15m') AS r`;
        expect(r[0].r).toBe("gateway_usage_15m");
      } finally {
        await sql.close();
      }
    });
  });


  describe("shared usage readings", () => {
    test("Gemini refusal writes keep the windows and respect the observation order", async () => {
      await fresh();
      const sql = new SQL(url as string);
      try {
        const store = new PgUsageReadings(sql);
        const latestAt = Math.floor(await store.observationTime());
        const firstAt = latestAt - 32_000;
        const failedAt = latestAt - 16_000;
        const first = {
          status: "live" as const, capturedAt: new Date(firstAt).toISOString(),
          windows: [{ label: "five-hour", utilization: 90.987 }, { label: "seven-day", utilization: 0.237 }],
          note: "Synthetic note from the last successful reading",
        };
        const error = "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)";
        const failure = { status: "unavailable" as const, capturedAt: new Date(failedAt).toISOString(), windows: [], error };
        const recovery = { ...first, capturedAt: new Date(latestAt).toISOString(), windows: [{ label: "five-hour", utilization: 80.987 }] };
        await store.save("gemini", "current", first, 0, firstAt);
        // Reproduce the historical writer using the pinned Bun SQL driver.
        await sql`INSERT INTO usage_readings (provider, identity, reading, read_at)
          VALUES ('gemini', 'historical', ${JSON.stringify(first)}::jsonb, to_timestamp(${firstAt / 1000}::float8))`;
        const stored = (identity: string) => sql`SELECT jsonb_typeof(reading) AS kind, reading->'windows' AS windows
          FROM usage_readings WHERE provider = 'gemini' AND identity = ${identity}`;
        expect(await stored("current")).toEqual([{ kind: "object", windows: first.windows }]);
        expect(await stored("historical")).toEqual([{ kind: "string", windows: null }]);
        for (const identity of ["current", "historical"]) {
          expect(await store.load("gemini", identity)).toMatchObject({ reading: first, observedAtMs: firstAt });
          await store.save("gemini", identity, failure, 0, failedAt);
          expect(await store.load("gemini", identity)).toMatchObject({
            reading: { ...first, stale: true, error }, observedAtMs: failedAt,
          });
          expect(await stored(identity)).toEqual([{ kind: "object", windows: first.windows }]);
          await store.save("gemini", identity, recovery, 0, latestAt);
          await store.save("gemini", identity, failure, 0, failedAt);
          expect(await store.load("gemini", identity)).toMatchObject({ reading: recovery, observedAtMs: latestAt });
        }
      } finally {
        await sql.close();
      }
    });

    test("Gemini history uses the database order across skew, ties and future rows", async () => {
      await fresh();
      const sql = new SQL(url as string);
      try {
        const store = new PgUsageReadings(sql);
        const now = Math.floor(await store.observationTime());
        const firstAt = now - 32_000;
        const failedAt = now - 16_000;
        const first = {
          status: "live" as const, capturedAt: new Date(firstAt).toISOString(),
          windows: [{ label: "five-hour", utilization: 20.123 }],
        };
        const error = "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)";
        const failure = { status: "unavailable" as const, windows: [], error, capturedAt: new Date(failedAt).toISOString() };
        const olderWindows = {
          status: "live" as const, stale: true, error, capturedAt: new Date(now + 120_000).toISOString(),
          windows: [{ label: "five-hour", utilization: 90.987 }],
        };
        await store.save("gemini", "skew", first, 0, firstAt);
        await store.save("gemini", "skew", olderWindows, 0, failedAt);
        expect(await store.load("gemini", "skew")).toMatchObject({ reading: { ...first, stale: true, error }, observedAtMs: failedAt });
        const recovery = { ...first, capturedAt: new Date(failedAt).toISOString() };
        await store.save("gemini", "skew", recovery, 0, failedAt);
        await store.save("gemini", "skew", failure, 0, failedAt);
        expect(await store.load("gemini", "skew")).toMatchObject({ reading: recovery, observedAtMs: failedAt });

        await store.save("gemini", "future", first, 0, now + 60_000);
        expect((await store.load("gemini", "future"))!.ageMs).toBeLessThan(0);
        await store.save("gemini", "future", failure, 0, failedAt);
        expect(await store.load("gemini", "future")).toMatchObject({ reading: failure, observedAtMs: failedAt });

        // At the write, the previously future row has become young.
        const knownFuture = now - 1000;
        await store.save("gemini", "caught-up", first, 0, knownFuture);
        await store.save("gemini", "caught-up", failure, 0, failedAt, knownFuture);
        expect(await store.load("gemini", "caught-up")).toMatchObject({ reading: failure, observedAtMs: failedAt });
        // A repair of that precise row cannot replace a different later recovery.
        await store.save("gemini", "caught-up", recovery, 0, now);
        await store.save("gemini", "caught-up", failure, 0, failedAt, knownFuture);
        expect(await store.load("gemini", "caught-up")).toMatchObject({ reading: recovery, observedAtMs: now });
      } finally {
        await sql.close();
      }
    });

    test("save keeps the newer reading by the database clock, claims are exclusive", async () => {
      await fresh();
      const sql = new SQL(url as string);
      try {
        const r = new PgUsageReadings(sql);
        const u = (n: number) => ({ status: "live" as const, maxUtilization: n, capturedAt: "2026-11-20T00:00:00.000Z" });
        await r.save("claude", "id1", u(10), 5_000);
        await r.save("claude", "id1", u(99), 20_000); // older: ignored
        const got = await r.load("claude", "id1");
        expect(got?.reading.maxUtilization).toBe(10);
        expect(got?.ageMs).toBeGreaterThanOrEqual(5_000);
        expect(got?.ageMs).toBeLessThan(10_000);
        await r.save("claude", "id1", u(20), 0);
        expect((await r.load("claude", "id1"))?.reading.maxUtilization).toBe(20);
        // A row dated in the future is replaced by any later save.
        // save() never dates a row ahead, so set one directly, as a replica with a fast clock once could.
        await r.save("claude", "id2", u(1), 0);
        await sql`UPDATE usage_readings SET read_at = now() + interval '1 minute' WHERE provider = 'claude' AND identity = 'id2'`;
        expect((await r.load("claude", "id2"))?.ageMs).toBeLessThan(0);
        await r.save("claude", "id2", u(2), 0);
        expect((await r.load("claude", "id2"))?.reading.maxUtilization).toBe(2);
        expect(await r.load("claude", "none")).toBeUndefined();
        expect(await r.claim("claude", "new", 10_000)).toBe(true);
        expect(await r.claim("claude", "new", 10_000)).toBe(false);
        expect(await r.claim("claude", "id1", 10_000)).toBe(true);
        expect((await r.loadAll()).length).toBe(3);
      } finally {
        await sql.close();
      }
    });
  });

  describe("isDataError against real Postgres", () => {
    const usageRow = (inputTokens: number) => ({
      ts: "2026-11-02T01:00:00.000Z",
      app: "a",
      provider: "codex" as const,
      identity: "id1",
      inputTokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      status: "ok",
      httpStatus: 200,
      latencyMs: 1,
      streamed: false,
    });

    test("a rejected value is a data error", async () => {
      await reset();
      await migrate(url);
      const s = new PgGatewayStore(url);
      stores.push(s);
      let caught: unknown;
      try {
        await s.appendUsage([usageRow(1e30)]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      expect(isDataError(caught)).toBe(true);
    });

    test("a refused connection is not a data error", async () => {
      const s = new PgGatewayStore("postgres://ais@127.0.0.1:1/x?connect_timeout=2");
      let caught: unknown;
      try {
        await s.appendUsage([usageRow(1)]);
      } catch (err) {
        caught = err;
      }
      await s.close().catch(() => {});
      expect(caught).toBeDefined();
      expect(isDataError(caught)).toBe(false);
    });
  });

  describe("PgGatewayStore contract", () => {
    storeContract(async () => {
      return fresh();
    });
  });

  describe("PgGatewayStore app change notices", () => {
    const app = { name: "web", owner: "o", namespace: "ns", provider: "claude" as const, style: "anthropic" as const, target: { kind: "pin" as const, identity: "id1" }, state: "active" as const, createdAt: "2026-11-01T00:00:00.000Z" };

    test("a write on one connection reaches a listener on another", async () => {
      const writer = await fresh();
      const listener = new PgGatewayStore(url);
      stores.push(listener);
      const seen: string[] = [];
      const unlisten = await listener.listenAppChanges?.((n) => seen.push(n));
      await writer.putApp(app);
      await writer.addToken({ app: "web", prefix: "p1", hash: "h1", createdAt: app.createdAt });
      await writer.expireTokens("web", "2099-01-01T00:00:00.000Z");
      await writer.revokeApp("web");
      const end = Date.now() + 3000;
      while (seen.length < 4 && Date.now() < end) await Bun.sleep(10);
      await unlisten?.();
      expect(seen).toEqual(["web", "web", "web", "web"]);
    });

    test("a ping notice reaches a listener and never names an app", async () => {
      const writer = await fresh();
      const listener = new PgGatewayStore(url);
      stores.push(listener);
      const seen: string[] = [];
      const unlisten = await listener.listenAppChanges?.((n) => seen.push(n));
      await writer.pingAppChanges("!ping:abc");
      const end = Date.now() + 3000;
      while (seen.length < 1 && Date.now() < end) await Bun.sleep(10);
      await unlisten?.();
      expect(seen).toEqual(["!ping:abc"]);
    });

    test("a revoke through one store makes a cache over another store reject the old token", async () => {
      const writer = await fresh();
      const other = new PgGatewayStore(url);
      stores.push(other);
      const cache = new CachedGatewayStore(other);
      await writer.putApp(app);
      const t = generateToken();
      await writer.addToken({ app: "web", prefix: t.prefix, hash: t.hash, createdAt: app.createdAt });
      await cache.warm();
      await cache.startListening();
      try {
        expect(await verifyToken(cache, "web", t.token, new Date("2026-11-02T00:00:00.000Z"))).toBe(true);
        await writer.revokeApp("web");
        const end = Date.now() + 3000;
        while ((await cache.getApp("web"))?.state !== "revoked" && Date.now() < end) await Bun.sleep(10);
        expect(await verifyToken(cache, "web", t.token, new Date("2026-11-02T00:00:00.000Z"))).toBe(false);
      } finally {
        cache.stop();
      }
    });
  });

  describe("daily tool rollup", () => {
    const ZONE = "Asia/Bangkok";
    const NOW = new Date("2026-11-20T05:00:00.000Z");
    const base = { cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false, provider: "claude" as const };
    const at = (daysAgo: number, hour = 3) => new Date(Date.UTC(2026, 10, 20 - daysAgo, hour)).toISOString();
    const seed = (): UsageRow[] => {
      const rows: UsageRow[] = [];
      for (let d = 0; d < 20; d += 1) {
        // Before the tool columns: a plain row, no tool fields.
        if (d >= 15) rows.push({ ...base, ts: at(d), app: "web", identity: "m1", model: "ma", inputTokens: 10 + d, outputTokens: 5, cacheReadTokens: 2, estCostUsd: 0.1 });
        else {
          rows.push({ ...base, ts: at(d), app: "web", identity: "m1", model: "ma", inputTokens: 10 + d, outputTokens: 10, cacheReadTokens: 3, cacheWriteTokens: 1, estCostUsd: 0.2, toolCalls: 3, toolNames: ["Edit", "Bash", "mcp__srv__lookup"], toolErrors: d % 2 });
          rows.push({ ...base, ts: at(d, 8), app: "other", identity: "m2", model: null as unknown as undefined, inputTokens: 4, outputTokens: 6, toolCalls: 0 });
          rows.push({ ...base, ts: at(d, 9), app: "web", identity: "m1", model: "ma", inputTokens: 1, outputTokens: 9, toolCalls: 4, toolNames: ["Bash"] });
        }
      }
      return rows;
    };
    const norm = (rows: unknown[]) => JSON.stringify((rows as Array<Record<string, unknown>>).map((r) => JSON.stringify({ ...r, estCostUsd: Math.round(Number(r.estCostUsd) * 1e6) / 1e6 })).sort());

    test("the rollup equals the raw sums, matches the memory store and is idempotent", async () => {
      const s = await fresh();
      const rows = seed();
      await s.appendUsage(rows);
      expect((await s.rollupToolsDaily(ZONE, { now: NOW, maxChunks: 20 })).skipped).toBe(false);
      const first = (await s.usageToolsDaily({ byApp: true }, ZONE))!;
      await s.rollupToolsDaily(ZONE, { now: NOW, maxChunks: 20 });
      const second = (await s.usageToolsDaily({ byApp: true }, ZONE))!;
      expect(norm(second.rows)).toBe(norm(first.rows));
      const sum = (k: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "toolCalls" | "toolErrors") => first.rows.reduce((n, r) => n + r[k], 0);
      const raw = (f: (r: UsageRow) => number) => rows.reduce((n, r) => n + f(r), 0);
      expect(sum("inputTokens")).toBe(raw((r) => r.inputTokens));
      expect(sum("outputTokens")).toBe(raw((r) => r.outputTokens));
      expect(sum("cacheReadTokens")).toBe(raw((r) => r.cacheReadTokens));
      expect(sum("cacheWriteTokens")).toBe(raw((r) => r.cacheWriteTokens));
      expect(sum("toolCalls")).toBe(raw((r) => r.toolCalls ?? 0));
      expect(sum("toolErrors")).toBe(raw((r) => r.toolErrors ?? 0));
      // Request count and cost equal the raw ledger (the rows without a cost are priced from tokens: here their model is null, so 0).
      expect(first.rows.filter((r) => r.kind === "conversation").reduce((n, r) => n + r.requests, 0)).toBe(rows.length);
      expect(Math.abs(first.rows.reduce((n, r) => n + r.estCostUsd, 0) - rows.reduce((n, r) => n + (r.estCostUsd ?? 0), 0))).toBeLessThan(1e-6);
      // Rows from before the tool columns (the oldest 5 days) are conversation only.
      expect(first.rows.filter((r) => r.day <= "2026-11-05").every((r) => r.kind === "conversation")).toBe(true);
      expect(first.toolDataFrom).toBe("2026-11-06");
      // A request with 3 names: day 2026-11-20 holds Bash 4 + 2 (shared with the one-name request), Edit 3, lookup 3 of 10 output tokens.
      const today = first.rows.filter((r) => r.day === "2026-11-20" && r.app === "web");
      const out = (name: string) => today.find((r) => r.name === name)?.outputTokens;
      expect([out("Edit"), out("mcp__srv__lookup"), out("Bash")]).toEqual([3, 3, 4 + 9]);
      const memory = new MemoryGatewayStore();
      await memory.appendUsage(rows);
      expect(norm((await memory.usageToolsDaily({ byApp: true }, ZONE))!.rows)).toBe(norm(first.rows));
    });

    test("catch-up after downtime continues from the stored position and ends in the same rows; backfilled turns true at the end", async () => {
      const s = await fresh();
      await s.appendUsage(seed());
      const partial = await s.rollupToolsDaily(ZONE, { now: NOW, chunkDays: 7, maxChunks: 1 });
      expect(partial).toMatchObject({ chunks: 1, behind: true });
      const half = (await s.usageToolsDaily({ byApp: true }, ZONE))!;
      expect(half.rolledThrough < "2026-11-21").toBe(true);
      expect(half.backfilled).toBe(false);
      let guard = 0;
      while ((await s.rollupToolsDaily(ZONE, { now: NOW, chunkDays: 7, maxChunks: 1 })).behind && guard++ < 10) { /* keep going */ }
      const full = (await s.usageToolsDaily({ byApp: true }, ZONE))!;
      expect(full.rolledThrough).toBe("2026-11-21");
      expect(full.backfilled).toBe(true);
      const once = await fresh();
      await once.appendUsage(seed());
      await once.rollupToolsDaily(ZONE, { now: NOW, maxChunks: 20 });
      expect(norm(full.rows)).toBe(norm((await once.usageToolsDaily({ byApp: true }, ZONE))!.rows));
      // The default call does at most 2 chunks.
      const two = await fresh();
      await two.appendUsage(seed());
      expect(await two.rollupToolsDaily(ZONE, { now: NOW })).toMatchObject({ chunks: 2, behind: true });
    }, 30_000);

    test("a late row in the trailing days shows after the next run, and the repair option reaches older days", async () => {
      const s = await fresh();
      await s.appendUsage(seed());
      await s.rollupToolsDaily(ZONE, { now: NOW, maxChunks: 20 });
      const total = async () => (await s.usageToolsDaily({ byApp: true }, ZONE))!.rows.reduce((n, r) => n + r.inputTokens, 0);
      const before = await total();
      await s.appendUsage([{ ...base, ts: at(1), app: "web", identity: "m1", model: "ma", inputTokens: 1000, outputTokens: 0, toolCalls: 0 }]);
      await s.rollupToolsDaily(ZONE, { now: NOW });
      expect(await total()).toBe(before + 1000);
      await s.appendUsage([{ ...base, ts: at(12), app: "web", identity: "m1", model: "ma", inputTokens: 500, outputTokens: 0, toolCalls: 0 }]);
      await s.rollupToolsDaily(ZONE, { now: NOW, trailDays: 3 });
      expect(await total()).toBe(before + 1000);
      await s.rollupToolsDaily(ZONE, { now: NOW, from: "2026-11-01", maxChunks: 20 });
      expect(await total()).toBe(before + 1500);
    });

    test("a call that finds the rollup lock held by another replica is skipped and writes nothing", async () => {
      const s = await fresh();
      await s.appendUsage(seed());
      const holder = new SQL(url as string);
      let release!: () => void;
      let locked!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      const gotLock = new Promise<void>((r) => { locked = r; });
      const hold = holder.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(${TOOLS_ROLLUP_LOCK_KEY})`;
        locked();
        await held;
      });
      try {
        await gotLock;
        const skipped = await s.rollupToolsDaily(ZONE, { now: NOW });
        expect(skipped).toMatchObject({ skipped: true, chunks: 0 });
        expect(await s.usageToolsDaily({ byApp: true }, ZONE)).toBeUndefined();
      } finally {
        release();
        await hold;
        await holder.close();
      }
      expect((await s.rollupToolsDaily(ZONE, { now: NOW, maxChunks: 20 })).skipped).toBe(false);
      expect((await s.usageToolsDaily({ byApp: true }, ZONE))!.rows.length).toBeGreaterThan(0);
    });

    test("two replicas at once never double a row", async () => {
      const a = await fresh();
      const b = new PgGatewayStore(url as string);
      stores.push(b);
      await a.appendUsage(seed());
      await Promise.all([a.rollupToolsDaily(ZONE, { now: NOW, maxChunks: 20 }), b.rollupToolsDaily(ZONE, { now: NOW, maxChunks: 20 })]);
      await a.rollupToolsDaily(ZONE, { now: NOW, maxChunks: 20 });
      const rows = (await a.usageToolsDaily({ byApp: true }, ZONE))!.rows;
      expect(rows.reduce((n, r) => n + r.inputTokens, 0)).toBe(seed().reduce((n, r) => n + r.inputTokens, 0));
    });

    test("a new day zone is built next to the old one: history stays served until the new zone is complete, then the old zone goes", async () => {
      const s = await fresh();
      await s.appendUsage(seed());
      await s.rollupToolsDaily(ZONE, { now: NOW, maxChunks: 20 });
      const oldRows = (await s.usageToolsDaily({ byApp: true }, ZONE))!.rows;
      expect(oldRows.length).toBeGreaterThan(0);
      // The console and gateway now ask for UTC: one chunk is built, and a read still answers the complete Bangkok history.
      expect(await s.rollupToolsDaily("UTC", { now: NOW, chunkDays: 7, maxChunks: 1 })).toMatchObject({ behind: true });
      const mid = (await s.usageToolsDaily({ byApp: true }, "UTC"))!;
      expect(mid.zone).toBe(ZONE);
      expect(norm(mid.rows)).toBe(norm(oldRows));
      expect((await s.usageToolsRevision("UTC"))!.zone).toBe(ZONE);
      let guard = 0;
      while ((await s.rollupToolsDaily("UTC", { now: NOW, chunkDays: 7, maxChunks: 1 })).behind && guard++ < 10) { /* keep going */ }
      const done = (await s.usageToolsDaily({ byApp: true }, "UTC"))!;
      expect(done.zone).toBe("UTC");
      expect(done.backfilled).toBe(true);
      expect(done.rows.reduce((n, r) => n + r.inputTokens, 0)).toBe(seed().reduce((n, r) => n + r.inputTokens, 0));
      // The Bangkok zone was written a moment ago, so it is kept until nobody has written it for an hour.
      const sql = new SQL(url as string);
      try {
        expect((await sql`SELECT count(*)::int AS n FROM gateway_usage_tools_daily WHERE zone = ${ZONE}`)[0]!.n).toBeGreaterThan(0);
        await sql`UPDATE gateway_usage_tools_state SET updated_at = now() - interval '2 hours' WHERE zone = ${ZONE}`;
      } finally {
        await sql.close();
      }
      await s.rollupToolsDaily("UTC", { now: NOW });
      const check = new SQL(url as string);
      try {
        expect((await check`SELECT count(*)::int AS n FROM gateway_usage_tools_daily WHERE zone = ${ZONE}`)[0]!.n).toBe(0);
        expect((await check`SELECT count(*)::int AS n FROM gateway_usage_tools_state`)[0]!.n).toBe(1);
      } finally {
        await check.close();
      }
    });

    test("two runners with different zones never write each other's rows or state", async () => {
      const a = await fresh();
      const b = new PgGatewayStore(url as string);
      stores.push(b);
      await a.appendUsage(seed());
      // The lock lets one runner write at a time, so a concurrent runner may be skipped. Each runner repeats until it has finished its zone.
      const finish = async (store: PgGatewayStore, zone: string): Promise<void> => {
        for (let i = 0; i < 50; i += 1) {
          const r = await store.rollupToolsDaily(zone, { now: NOW, maxChunks: 20 });
          if (!r.skipped && !r.behind) return;
          await Bun.sleep(20);
        }
        throw new Error(`rollup for ${zone} did not finish`);
      };
      await Promise.all([finish(a, ZONE), finish(b, "UTC")]);
      const sql = new SQL(url as string);
      try {
        const want = seed().reduce((n, r) => n + r.inputTokens, 0);
        for (const zone of [ZONE, "UTC"]) {
          const sums = await sql`SELECT COALESCE(sum(input_tokens), 0)::bigint AS n FROM gateway_usage_tools_daily WHERE zone = ${zone}`;
          // A zone that finished first may be removed only after an hour of silence, so each zone that still exists holds the full ledger.
          expect([0, want]).toContain(Number(sums[0]!.n));
        }
        const states = await sql`SELECT zone FROM gateway_usage_tools_state ORDER BY zone`;
        expect(states.map((r: { zone: string }) => r.zone)).toEqual(["Asia/Bangkok", "UTC"]);
      } finally {
        await sql.close();
      }
      expect((await a.usageToolsDaily({ byApp: true }, ZONE))!.zone).toBe(ZONE);
      expect((await a.usageToolsDaily({ byApp: true }, "UTC"))!.zone).toBe("UTC");
    });

    test("a read over the row cap keeps the newest days and names the oldest kept day", async () => {
      const s = await fresh();
      await s.appendUsage(seed());
      await s.rollupToolsDaily(ZONE, { now: NOW, maxChunks: 20 });
      const all = (await s.usageToolsDaily({ byApp: true }, ZONE))!;
      expect(all.truncated).toBe(false);
      const cut = (await s.usageToolsDaily({ byApp: true }, ZONE, 12))!;
      expect(cut.truncated).toBe(true);
      expect(cut.truncatedBefore).not.toBeNull();
      expect(cut.rows.length).toBeLessThanOrEqual(12);
      expect(cut.rows[0]!.day).toBe(cut.truncatedBefore!);
      expect(cut.rows[cut.rows.length - 1]!.day).toBe(all.rows[all.rows.length - 1]!.day);
      // Every day after the cut is whole.
      for (const day of new Set(cut.rows.map((r) => r.day))) expect(cut.rows.filter((r) => r.day === day).length).toBe(all.rows.filter((r) => r.day === day).length);
    });

    test("failed requests count no request or call but keep tokens and cost, and the rollup equals the memory store", async () => {
      const s = await fresh();
      const rows: UsageRow[] = [
        { ...base, ts: at(1), app: "web", identity: "m1", model: "ma", inputTokens: 10, outputTokens: 10, estCostUsd: 0.4, toolCalls: 2, toolNames: ["Bash", "Read"], toolErrors: 1 },
        { ...base, ts: at(1, 4), app: "web", identity: "m1", model: "ma", inputTokens: 3, outputTokens: 4, estCostUsd: 0.1, status: "error", httpStatus: 500, toolCalls: 7, toolNames: ["Bash"], toolErrors: 5 },
      ];
      await s.appendUsage(rows);
      await s.rollupToolsDaily(ZONE, { now: NOW, maxChunks: 20 });
      const view = (await s.usageToolsDaily({ byApp: true }, ZONE))!;
      const sum = (k: "requests" | "toolCalls" | "toolErrors" | "inputTokens" | "estCostUsd") => view.rows.reduce((n, r) => n + r[k], 0);
      expect(view.rows.filter((r) => r.kind === "conversation").reduce((n, r) => n + r.requests, 0)).toBe(1);
      expect([sum("toolCalls"), sum("toolErrors"), sum("inputTokens")]).toEqual([2, 1, 13]);
      expect(Math.abs(sum("estCostUsd") - 0.5)).toBeLessThan(1e-9);
      const memory = new MemoryGatewayStore();
      await memory.appendUsage(rows);
      expect(norm((await memory.usageToolsDaily({ byApp: true }, ZONE))!.rows)).toBe(norm(view.rows));
    });

    test("a day around the autumn clock change in a non-UTC zone has 25 hours and matches the memory store, chunk edge included", async () => {
      const s = await fresh();
      const NY = "America/New_York";
      const rows: UsageRow[] = [
        // 2026-11-01 is the long day in New York: 04:00Z (00:00 EDT) to 05:00Z the next UTC day (00:00 EST) is 25 hours.
        { ...base, ts: "2026-11-01T03:59:59.000Z", app: "web", identity: "m1", model: "ma", inputTokens: 1, outputTokens: 0, toolCalls: 0 },
        { ...base, ts: "2026-11-01T04:30:00.000Z", app: "web", identity: "m1", model: "ma", inputTokens: 10, outputTokens: 0, toolCalls: 0 },
        { ...base, ts: "2026-11-02T04:30:00.000Z", app: "web", identity: "m1", model: "ma", inputTokens: 100, outputTokens: 0, toolCalls: 0 },
        { ...base, ts: "2026-11-02T05:00:00.000Z", app: "web", identity: "m1", model: "ma", inputTokens: 1000, outputTokens: 0, toolCalls: 0 },
      ];
      await s.appendUsage(rows);
      // One-day chunks put a chunk edge on the long day.
      await s.rollupToolsDaily(NY, { now: new Date("2026-11-02T18:00:00.000Z"), chunkDays: 1, maxChunks: 20 });
      const view = (await s.usageToolsDaily({ byApp: true }, NY))!;
      const byDay = (d: string) => view.rows.filter((r) => r.day === d).reduce((n, r) => n + r.inputTokens, 0);
      expect([byDay("2026-10-31"), byDay("2026-11-01"), byDay("2026-11-02")]).toEqual([1, 110, 1000]);
      const memory = new MemoryGatewayStore();
      await memory.appendUsage(rows);
      expect(norm((await memory.usageToolsDaily({ byApp: true }, NY))!.rows)).toBe(norm(view.rows));
    });

    test("an empty ledger rolls up nothing and the read answers undefined", async () => {
      const s = await fresh();
      expect(await s.rollupToolsDaily(ZONE, { now: NOW })).toMatchObject({ chunks: 0, rolledThrough: null });
      expect(await s.usageToolsDaily({ byApp: true }, ZONE)).toBeUndefined();
    });
  });

  describe("PgGatewayStore cost backfill (owner rule, 5 Dec 2026)", () => {
    const ZONE = "Asia/Bangkok";
    const NOW = new Date("2026-11-20T05:00:00.000Z");
    const day = (daysAgo: number) => new Date(Date.UTC(2026, 10, 20 - daysAgo, 3)).toISOString();
    const row = (provider: UsageRow["provider"], model: string, daysAgo: number, estCostUsd?: number, inputTokens = 1_000_000): UsageRow => ({
      ts: day(daysAgo), provider, identity: "m1", app: "web", client: "x", model, inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      status: "ok", httpStatus: 200, latencyMs: 1, streamed: false, ...(estCostUsd === undefined ? {} : { estCostUsd }),
    });
    const costs = async (): Promise<Record<string, number | null>> => {
      const sql = new SQL(url as string);
      try {
        const r = (await sql`SELECT provider, model, est_cost_usd FROM gateway_usage ORDER BY provider, model, ts`) as Array<{ provider: string; model: string; est_cost_usd: number | null }>;
        return Object.fromEntries(r.map((x, i) => [`${x.provider}/${x.model}/${i}`, x.est_cost_usd === null ? null : Number(x.est_cost_usd)]));
      } finally {
        await sql.close();
      }
    };
    const state = async (table: "gateway_usage_tools_state" | "gateway_usage_projects_state") => {
      const sql = new SQL(url as string);
      try {
        return (await sql.unsafe(`SELECT to_char(rolled_through, 'YYYY-MM-DD') AS day, complete FROM ${table}`))[0] as { day: string; complete: boolean };
      } finally {
        await sql.close();
      }
    };

    test("prices NULL rows, leaves costs (zero too) alone, reprices the two groups, rewinds both rollups, and is idempotent", async () => {
      const s = await fresh();
      await s.appendUsage([
        row("grok", "grok-4.3", 10),                    // NULL cost: priced 1.25
        row("grok", "grok-4.3", 9, 0),                  // zero cost: untouched
        row("grok", "grok-4.3", 8, 5),                  // own cost: untouched
        row("grok", "no-such-model-9", 7),              // no price: stays NULL, reported
        row("kimi", "claude-sonnet-5-5", 6, 99),        // stored at Anthropic price: repriced to kimi-for-coding (2)
        row("zai", "glm-5.3-flash", 5, 0.075),          // stored at the old rate: repriced to 0.15
        row("claude", "claude-opus-5", 4, 7),           // Anthropic: never touched
        row("claude", "claude-sonnet-5", 3, 8),         // Anthropic with the same name as a Kimi row: never touched
        row("bedrock", "claude-sonnet-5", 3, 9),        // Bedrock: never touched
        row("kimi", "anthropic/claude-sonnet-5", 2, 98),// prefixed Claude name on Kimi: repriced to 2
        row("kimi", "claude-haiku-5-5", 2, 0),          // zero cost: stays zero
      ]);
      await s.rollupToolsDaily(ZONE, { now: NOW, maxChunks: 20 });
      await s.rollupProjectsDaily(ZONE, { now: NOW, maxChunks: 20 });
      const before = await state("gateway_usage_projects_state");
      expect(before.day >= "2026-11-20").toBe(true);

      const first = await s.backfillCosts({ now: NOW, ready: () => true });
      expect(first).toMatchObject({ updated: 1, repriced: 3, failed: false, skipped: false, behind: false });
      expect(first.stillUnpriced).toEqual([{ provider: "grok", model: "no-such-model-9", requests: 1 }]);
      const after = Object.values(await costs());
      expect(after.filter((c) => c === 1.25).length).toBe(1);
      expect(after.filter((c) => c === 0).length).toBe(2);
      expect(after.filter((c) => c === 5).length).toBe(1);
      expect(after.filter((c) => c === 99).length).toBe(0);
      expect(after.filter((c) => c === 2).length).toBe(2);
      expect(after.filter((c) => c === 98).length).toBe(0);
      expect(after.filter((c) => c === 8).length).toBe(1);
      expect(after.filter((c) => c === 9).length).toBe(1);
      expect(after.filter((c) => c !== null && Math.abs(c - 0.15) < 1e-9).length).toBe(1);
      expect(after.filter((c) => c === 7).length).toBe(1);
      expect(after.filter((c) => c === null).length).toBe(1);

      // Both rollups were rewound to before the oldest changed row (day 10 ago, 2026-11-10 in the zone) and marked incomplete.
      for (const t of ["gateway_usage_projects_state", "gateway_usage_tools_state"] as const) {
        const st = await state(t);
        expect(st.complete).toBe(false);
        expect(st.day <= "2026-11-10").toBe(true);
      }

      // The full pass is done: a second, wide call changes nothing.
      const again = await s.backfillCosts({ wide: true, now: NOW, ready: () => true });
      expect(again).toMatchObject({ updated: 0, repriced: 0, failed: false });
      expect(Object.values(await costs())).toEqual(after);
    });

    test("a second full pass of a fresh store on the same data reprices nothing and does not rewind the rollups again", async () => {
      const s = await fresh();
      await s.appendUsage([row("grok", "grok-4.3", 10), row("kimi", "claude-sonnet-5-5", 6, 99), row("zai", "glm-5.3-flash", 5, 0.075)]);
      expect(await s.backfillCosts({ now: NOW, ready: () => true })).toMatchObject({ updated: 1, repriced: 2 });
      // The rollups run again and are complete.
      await s.rollupToolsDaily(ZONE, { now: NOW, maxChunks: 20 });
      await s.rollupProjectsDaily(ZONE, { now: NOW, maxChunks: 20 });
      const tools = await state("gateway_usage_tools_state");
      const projects = await state("gateway_usage_projects_state");
      expect(tools.complete).toBe(true);
      expect(projects.complete).toBe(true);
      // A new process (leader change or restart) starts a new full pass on the same data.
      const second = new PgGatewayStore(url as string);
      stores.push(second);
      expect(await second.backfillCosts({ now: NOW, ready: () => true })).toMatchObject({ updated: 0, repriced: 0, failed: false, skipped: false });
      expect(await state("gateway_usage_tools_state")).toEqual(tools);
      expect(await state("gateway_usage_projects_state")).toEqual(projects);
    });

    test("the wide pass prices rows written later by an old pod, within the last days only", async () => {
      const s = await fresh();
      await s.appendUsage([row("grok", "grok-4.3", 30)]);
      // Finish the full pass first (a few windows a call).
      let first = 0;
      for (let i = 0; i < 20; i += 1) {
        const r = await s.backfillCosts({ now: NOW, ready: () => true });
        first += r.updated;
        if (!r.behind) break;
      }
      expect(first).toBe(1);
      await s.appendUsage([row("grok", "grok-4.3", 1), row("grok", "grok-4.3", 20)]);
      const wide = await s.backfillCosts({ wide: true, now: NOW, ready: () => true });
      expect(wide.updated).toBe(1);
      expect(Object.values(await costs()).filter((c) => c === null).length).toBe(1);
    });

    test("it waits for the price table, then goes ahead without it after three skipped calls", async () => {
      const s = await fresh();
      await s.appendUsage([row("grok", "grok-4.3", 2)]);
      for (let i = 0; i < 3; i += 1) expect(await s.backfillCosts({ now: NOW, ready: () => false })).toMatchObject({ skipped: true, behind: true, updated: 0 });
      expect((await s.backfillCosts({ now: NOW, ready: () => false })).updated).toBe(1);
    });

    test("a pass that is cut by the window cap goes on at its cursor", async () => {
      const s = await fresh();
      await s.appendUsage([row("grok", "grok-4.3", 40), row("grok", "grok-4.3", 1)]);
      let total = 0;
      let calls = 0;
      for (;;) {
        const r = await s.backfillCosts({ now: NOW, ready: () => true });
        total += r.updated;
        calls += 1;
        if (!r.behind) break;
        expect(calls).toBeLessThan(20);
      }
      expect(total).toBe(2);
      expect(calls).toBeGreaterThan(1);
    });
  });

  describe("PgGatewayStore daily project rollup (migration 0036)", () => {
    const ZONE = "Asia/Bangkok";
    const NOW = new Date("2026-11-20T05:00:00.000Z");
    const base = { cacheReadTokens: 1, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false, provider: "claude" as const, app: "web", client: "claude-cli" };
    const at = (daysAgo: number, hour = 3) => new Date(Date.UTC(2026, 10, 20 - daysAgo, hour)).toISOString();
    const seed = (): UsageRow[] => {
      const rows: UsageRow[] = [];
      for (let d = 0; d < 20; d += 1) {
        // Before the project column: no project. From day 9 on the wrapper reports one.
        const project = d < 10 ? "acme/widget" : undefined;
        rows.push({ ...base, ts: at(d), identity: "m1", model: "ma", inputTokens: 10 + d, outputTokens: 5, estCostUsd: 0.25, ...(project ? { project } : {}) });
        rows.push({ ...base, ts: at(d, 8), identity: "m2", client: "codex_exec", model: "mb", inputTokens: 4, outputTokens: 6, ...(d < 5 ? { project: "acme/other" } : {}) });
        rows.push({ ...base, ts: at(d, 9), identity: "m1", status: "rejected", httpStatus: 429, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
      }
      return rows;
    };
    const norm = (rows: unknown[]) => JSON.stringify((rows as Array<Record<string, unknown>>).map((r) => JSON.stringify({ ...r, estCostUsd: Math.round(Number(r.estCostUsd) * 1e6) / 1e6 })).sort());

    test("the rollup equals the raw sums of served requests, matches the memory store and is idempotent", async () => {
      const s = await fresh();
      const rows = seed();
      await s.appendUsage(rows);
      expect((await s.rollupProjectsDaily(ZONE, { now: NOW, maxChunks: 20 })).skipped).toBe(false);
      const first = (await s.usageProjectsDaily({}, ZONE))!;
      await s.rollupProjectsDaily(ZONE, { now: NOW, maxChunks: 20 });
      const second = (await s.usageProjectsDaily({}, ZONE))!;
      expect(norm(second.rows)).toBe(norm(first.rows));
      const served = rows.filter((r) => r.status === "ok");
      expect(first.rows.reduce((n, r) => n + r.inputTokens, 0)).toBe(served.reduce((n, r) => n + r.inputTokens, 0));
      expect(first.rows.reduce((n, r) => n + r.requests, 0)).toBe(served.length);
      expect(first.backfilled).toBe(true);
      expect(first.projectDataFrom).toBe(at(9).slice(0, 10));
      expect(first.rows.some((r) => r.project === "")).toBe(true);
      const memory = new MemoryGatewayStore();
      await memory.appendUsage(rows);
      expect(norm((await memory.usageProjectsDaily({}, ZONE))!.rows)).toBe(norm(first.rows));
      const clients = (await s.usageProjectsDaily({ byClient: true }, ZONE))!;
      expect(clients.rows.some((r) => r.client === "codex_exec")).toBe(true);
    });

    test("an unpriced request with tokens is counted, never priced at zero", async () => {
      const s = await fresh();
      await s.appendUsage([
        { ...base, ts: at(1), identity: "m1", model: "ma", inputTokens: 10, outputTokens: 5, estCostUsd: 2, project: "acme/widget" },
        { ...base, ts: at(1, 4), identity: "m1", model: "ma", inputTokens: 10, outputTokens: 5, project: "acme/widget" },
      ]);
      await s.rollupProjectsDaily(ZONE, { now: NOW, maxChunks: 20 });
      expect((await s.usageProjectsDaily({}, ZONE))!.rows).toEqual([expect.objectContaining({ requests: 2, estCostUsd: 2, unpricedRequests: 1, project: "acme/widget" })]);
    });

    test("project session slices preserve archive accounts, isolation, unknown sessions and active totals", async () => {
      const store = await fresh();
      const db = new SQL(url as string);
      const project = "fixture-org/widget";
      const identity = "fixture-first";
      const switched = "fixture-second";
      const unrelated = "fixture-third";
      const ts = "2026-11-18T18:00:00.000Z"; // 19 November in the served zone.
      const day = "2026-11-19";
      const live = (account: string): UsageRow => ({
        ...base, ts: at(1), identity: account, sessionKey: "swapped", project, inputTokens: 1, outputTokens: 2, estCostUsd: 1,
      });
      const archive = (account: string, sessionKey: string | null, extra: Partial<HistoricalUsageEvent> = {}): HistoricalUsageEvent => ({
        ts, provider: "claude", client: "claude", identity: account, model: "fixture-model", sessionKey, project,
        historicalKey: `tr:claude:${account}:${sessionKey}:event`,
        inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, estCostUsd: 1,
        ...extra,
      });
      const canonical = archive(identity, "swapped");
      const events = [
        canonical, { ...canonical, historicalKey: canonical.historicalKey + "-second-turn" },
        archive(switched, "swapped", { estCostUsd: null }),
        archive(unrelated, "swapped"),
        archive(identity, "independent"),
        archive(identity, "swapped", { provider: "codex", client: "codex", historicalKey: "tr:codex:fixture-first:swapped:event" }),
        archive(identity, "retired"),
        archive(identity, "outside-window", { ts: "2026-11-18T16:59:59.999Z" }),
        archive(identity, "other-repo", { project: "fixture-org/other" }),
        archive(identity, "inferred", { project: null }),
        archive(identity, null, { client: "host-history", historicalKey: "hh:daily:claude:fixture-first:fixture-day", estCostUsd: 2 }),
        archive(identity, null, { project: null, historicalKey: "hh:models:claude:fixture-first:fixture-day" }),
      ];
      const pagedProject = "fixture-org/paged";
      const pagedEvents = Array.from({ length: 50 }, (_, index) =>
        archive(identity, `page-session-${String(index).padStart(2, "0")}`, { project: pagedProject }));
      const pageSplit = "page-session-49";
      pagedEvents.push(archive(switched, pageSplit, { project: pagedProject }));
      try {
        await store.appendUsage([
          live(identity), live(switched),
          { ...live(identity), sessionKey: undefined },
          { ...live(switched), app: "fixture-unrelated", project: undefined, ts: at(3) },
          { ...live(identity), sessionKey: "inferred", ts: at(2) },
          { ...live(identity), sessionKey: pageSplit, project: pagedProject },
          { ...live(switched), sessionKey: pageSplit, project: pagedProject },
        ]);
        await db.begin(async (tx) => {
          await authoriseHistoricalWriter(tx);
          await insertEventsInTx(tx, [...events, ...pagedEvents]);
          // A replay of the same ledger event from the other archive adds no request.
          expect((await insertEventsInTx(tx, [canonical])).inserted).toBe(0);
          await tx`UPDATE gateway_usage SET historical_active = false WHERE historical_key = 'tr:claude:fixture-first:retired:event'`;
        });
        await store.rollupProjectsDaily(ZONE, { now: NOW });
        const filter = { project, from: day, to: day, zone: ZONE, offset: 0 };
        const before = await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g ORDER BY row`;
        const found = (await store.usageProjectSessions(filter, "UTC"))!;
        expect(found.zone).toBe(ZONE);
        expect(found.slices.map(({ provider, client, sessionKey, identity, app, requests, projectVerified }) => [provider, client, sessionKey, identity, app, requests, projectVerified])).toEqual([
          ["claude", "claude", "independent", identity, null, 1, true],
          ["claude", "claude", "inferred", identity, null, 1, false],
          ["claude", "claude", "swapped", identity, "web", 2, true],
          ["claude", "claude", "swapped", switched, null, 1, true],
          ["claude", "claude", "swapped", unrelated, null, 1, true],
          ["claude", "claude-cli", "swapped", identity, "web", 1, true],
          ["claude", "claude-cli", "swapped", switched, "web", 1, true],
          ["codex", "codex", "swapped", identity, null, 1, true],
        ]);
        const claude = (await store.usageProjectSessions({ ...filter, provider: "claude" }, ZONE))!;
        expect(claude.slices).toEqual(found.slices.filter(slice => slice.provider === "claude"));
        const codex = (await store.usageProjectSessions({ ...filter, provider: "codex" }, ZONE))!;
        for (const key of ["sessions", "withoutSession", "unverifiedProject", "other"] as const) {
          expect(claude.totals[key].requests + codex.totals[key].requests).toBe(found.totals[key].requests);
          expect(claude.totals[key].estCostUsd + codex.totals[key].estCostUsd).toBeCloseTo(found.totals[key].estCostUsd, 8);
        }
        const wider = (await store.usageProjectSessions({ ...filter, from: "2026-11-15" }, ZONE))!;
        expect(wider.slices.filter((slice) => slice.sessionKey === "swapped" && slice.client !== "claude-cli"))
          .toEqual(found.slices.filter((slice) => slice.sessionKey === "swapped" && slice.client !== "claude-cli"));
        expect(wider.slices.filter((slice) => slice.sessionKey === "swapped" && slice.app === "fixture-unrelated"))
          .toMatchObject([{ client: "claude-cli", identity: switched, projectVerified: false, requests: 1 }]);
        expect(found.slices.filter((slice) => slice.app === "web").map(({ client, accountCount, sessionTotal }) => [client, accountCount, sessionTotal.requests, sessionTotal.unpricedRequests]))
          .toEqual([
            ["claude", 1, 2, 0],
            ["claude-cli", 2, 2, 0],
            ["claude-cli", 2, 2, 0],
          ]);
        expect(found.totals).toMatchObject({
          sessions: { requests: 8, inputTokens: 62, outputTokens: 16, cacheReadTokens: 20, cacheWriteTokens: 24, unpricedRequests: 1, estCostUsd: 7 },
          withoutSession: { requests: 1, estCostUsd: 2 },
          unverifiedProject: { requests: 1, estCostUsd: 1 },
          other: { requests: 1, estCostUsd: 1 },
        });
        const report = (await store.usageProjectsDaily({ from: day, to: day }, ZONE))!.rows.filter((row) => row.project === project);
        for (const metric of ["requests", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "unpricedRequests", "estCostUsd"] as const) {
          expect(Object.values(found.totals).reduce((sum, total) => sum + total[metric], 0)).toBe(report.reduce((sum, row) => sum + row[metric], 0));
        }
        const scoped = (await store.usageProjectSessions({ ...filter, provider: "claude", identity }, ZONE))!;
        expect(scoped.slices.map((slice) => [slice.client, slice.sessionKey])).toEqual([
          ["claude", "independent"],
          ["claude", "inferred"],
          ["claude", "swapped"],
          ["claude-cli", "swapped"],
        ]);
        expect(scoped.totals.sessions.requests).toBe(4);
        const unattributed = (await store.usageProjectSessions({ ...filter, project: "" }, ZONE))!;
        expect(unattributed.slices).toEqual([]);
        expect(unattributed.totals.withoutSession.requests).toBe(1);
        expect(await store.usageProjectSessions({ ...filter, zone: "UTC" }, ZONE)).toBeUndefined();
        expect(await store.usageProjectSessions(filter, ZONE)).toEqual(found);
        const firstPage = (await store.usageProjectSessions({ ...filter, project: pagedProject }, ZONE))!;
        expect(firstPage.slices).toHaveLength(50);
        expect(firstPage.nextOffset).toBe(50);
        const nextPage = (await store.usageProjectSessions({ ...filter, project: pagedProject, offset: firstPage.nextOffset! }, ZONE))!;
        expect(firstPage.slices.at(-1)).toMatchObject({ sessionKey: pageSplit, identity, accountCount: 2, sessionTotal: { requests: 2 } });
        expect(nextPage.slices).toHaveLength(3);
        expect(nextPage.slices[0]).toMatchObject({ client: "claude", sessionKey: pageSplit, identity: switched, accountCount: 2, sessionTotal: { requests: 2 } });
        expect(nextPage.slices[1]).toMatchObject({ client: "claude-cli", sessionKey: pageSplit, identity, app: "web", accountCount: 2, sessionTotal: { requests: 2 } });
        expect(nextPage.slices[2]).toMatchObject({ client: "claude-cli", sessionKey: pageSplit, identity: switched, app: "web", accountCount: 2, sessionTotal: { requests: 2 } });
        expect(nextPage.nextOffset).toBeNull();
        expect(nextPage.totals).toEqual(firstPage.totals);
        expect(nextPage.totals.sessions.requests).toBe(53);
        expect<unknown>(await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g ORDER BY row`).toEqual(before);
      } finally {
        await db.close();
      }
    }, 30_000);

    test("live Gemini v1internal rows with session_key appear in project session slices and persist thought_level", async () => {
      const store = await fresh();
      const db = new SQL(url as string);
      const project = "fixture-org/gemini-live";
      const day = "2026-11-19";
      const sid = "SYNTHETIC_FIXTURE-agy-session-01";
      try {
        await store.appendUsage([
          {
            ...base,
            ts: at(1),
            provider: "gemini",
            app: "agy-default",
            client: "agy",
            identity: "gemini-member-a",
            model: "gemini-4-neon",
            thoughtLevel: "high",
            sessionKey: sid,
            project,
            inputTokens: 1200,
            outputTokens: 300,
            cacheReadTokens: 400,
            estCostUsd: 0.05,
          },
          {
            ...base,
            ts: at(1, 4),
            provider: "gemini",
            app: "agy-default",
            client: "agy",
            identity: "gemini-member-a",
            model: "gemini-4-neon",
            thoughtLevel: "none",
            sessionKey: undefined,
            project,
            inputTokens: 100,
            outputTokens: 20,
            cacheReadTokens: 0,
            estCostUsd: 0.01,
          },
        ]);
        const storedLevels = await db`SELECT session_key, thought_level FROM gateway_usage WHERE project = ${project} ORDER BY ts`;
        expect(storedLevels).toEqual([
          { session_key: sid, thought_level: "high" },
          { session_key: null, thought_level: "none" },
        ]);
        await store.rollupProjectsDaily(ZONE, { now: NOW });
        const view = (await store.usageProjectSessions({ project, from: day, to: day, zone: ZONE, offset: 0 }, ZONE))!;
        expect(view.slices).toHaveLength(1);
        expect(view.slices[0]).toMatchObject({
          provider: "gemini",
          client: "agy",
          sessionKey: sid,
          identity: "gemini-member-a",
          app: "agy-default",
          projectVerified: true,
          requests: 1,
          inputTokens: 1200,
          outputTokens: 300,
        });
        expect(view.totals.sessions.requests).toBe(1);
        expect(view.totals.other.requests).toBe(1);
      } finally {
        await db.close();
      }
    }, 30_000);

    test("project evidence is stable across report bounds, rollup chunks and time zones", async () => {
      const store = await fresh();
      const db = new SQL(url as string);
      const project = "fixture-org/widget";
      const other = "fixture-org/other";
      const day = "2026-01-01";
      const ts = `${day}T18:45:00.000Z`;
      const now = new Date("2026-01-26T01:00:00.000Z");
      const events: HistoricalUsageEvent[] = [
        ["too-far", 1], ["nearby", 2], ["wrong-account", 4], ["wrong-transcript", 8], ["wrong-session-record", 16],
      ].map(([session, input]) => ({
        ts, provider: "claude", client: "claude", identity: "alpha", model: "fixture-model",
        sessionKey: String(session), project: null, historicalKey: `tr:claude:alpha:${session}:event`,
        inputTokens: Number(input), outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 1,
      }));
      const live = (sessionKey: string, time: string, identity = "alpha"): UsageRow => ({
        ...base, ts: time, identity, sessionKey, project, inputTokens: 32, outputTokens: 1, estCostUsd: 2,
      });
      try {
        await db.begin(async (tx) => {
          await authoriseHistoricalWriter(tx);
          await insertEventsInTx(tx, events);
          await tx`INSERT INTO ais_transcript_file (node, tool, identity, project_key, session_id, generation, rel_path)
            VALUES ('fixture-node', 'claude', 'beta', ${other}, 'wrong-transcript', 0, 'transcript.jsonl')`;
          await tx`INSERT INTO ais_session_file (node, root, rel_path, generation, kind, origin, session_ref, project, head_sha256)
            VALUES ('fixture-node', 'fixture-root', 'claude/beta/session.jsonl', 0, 'claude', 'pod', 'wrong-session-record', ${other}, ${"a".repeat(64)})`;
        });
        await store.appendUsage([
          live("too-far", "2026-01-25T18:45:00.000Z"),
          live("nearby", "2026-01-02T18:45:00.000Z"),
          live("wrong-account", ts, "beta"),
        ]);
        const before = await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g ORDER BY row`;
        const rollups = [
          { zone: "UTC", eventDay: day },
          { zone: ZONE, eventDay: "2026-01-02" },
          { zone: "Asia/Kolkata", eventDay: "2026-01-02" },
        ];
        for (const { zone, eventDay } of rollups) {
          expect(await store.rollupProjectsDaily(zone, { now, chunkDays: 1, maxChunks: 1 })).toMatchObject({ chunks: 1, behind: true, skipped: false });
          const continued = await store.rollupProjectsDaily(zone, { now, chunkDays: 7, maxChunks: 10 });
          expect(continued.chunks).toBeGreaterThan(1);
          expect(continued).toMatchObject({ behind: false, skipped: false });
          const scope = { provider: "claude", identity: "alpha" };
          const report = (await store.usageProjectsDaily({ ...scope, from: eventDay, to: eventDay }, zone))!;
          expect(report.rows.map((row) => [row.project, row.inputTokens]).sort()).toEqual([["", 29], [project, 2]]);
          const filter = { ...scope, zone, offset: 0, from: eventDay, to: eventDay, project };
          const one = (await store.usageProjectSessions(filter, zone))!;
          const month = (await store.usageProjectSessions({ ...filter, from: day, to: "2026-01-31" }, zone))!;
          expect(one.slices.map((slice) => [slice.sessionKey, slice.inputTokens])).toEqual([["nearby", 2]]);
          expect(month.slices.filter((slice) => slice.client === "claude")).toEqual(one.slices);
          expect(month.slices.filter((slice) => slice.client === "claude-cli").map((slice) => [slice.sessionKey, slice.inputTokens, slice.app])).toEqual([
            ["nearby", 32, "web"],
            ["too-far", 32, "web"],
          ]);
          const unlabelled = (await store.usageProjectSessions({ ...filter, project: "", from: day, to: "2026-01-31" }, zone))!;
          expect(unlabelled.slices.map((slice) => slice.sessionKey)).toEqual(["too-far", "wrong-account", "wrong-session-record", "wrong-transcript"]);
          const rebuilt = await store.rollupProjectsDaily(zone, { now, from: eventDay, chunkDays: 14 });
          expect(rebuilt).toMatchObject({ chunks: 2, behind: false, skipped: false });
          expect((await store.usageProjectsDaily({ ...scope, from: eventDay, to: eventDay }, zone))!.rows).toEqual(report.rows);
        }
        const recentAt = new Date("2026-01-01T18:45:00.000Z");
        const fallback = (await store.usageProjectsDaily({ recentAt }, "America/New_York"))!;
        expect(fallback.zone).toBe("Asia/Kolkata");
        expect(fallback.rows.map((row) => row.day)).toEqual(["2026-01-02", "2026-01-02", "2026-01-02"]);
        expect<unknown>(await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g ORDER BY row`).toEqual(before);
      } finally {
        await db`DELETE FROM ais_transcript_file WHERE node = 'fixture-node'`;
        await db.close();
      }
    }, 30_000);

    test("a pass that loses the lock reports skipped and runs again; a late row inside the trailing window is picked up", async () => {
      const s = await fresh();
      await s.appendUsage(seed());
      const holder = new SQL(url as string);
      let release: () => void = () => {};
      let locked: () => void = () => {};
      const held = new Promise<void>((r) => { release = r; });
      const gotLock = new Promise<void>((r) => { locked = r; });
      const hold = holder.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(${PROJECTS_ROLLUP_LOCK_KEY})`;
        locked();
        await held;
      });
      try {
        await gotLock;
        expect(await s.rollupProjectsDaily(ZONE, { now: NOW })).toMatchObject({ skipped: true, chunks: 0 });
        expect(await s.usageProjectsDaily({}, ZONE)).toBeUndefined();
      } finally {
        release();
        await hold;
        await holder.close();
      }
      expect((await s.rollupProjectsDaily(ZONE, { now: NOW, maxChunks: 20 })).skipped).toBe(false);
      const before = (await s.usageProjectsDaily({}, ZONE))!.rows.reduce((n, r) => n + r.requests, 0);
      await s.appendUsage([{ ...base, ts: at(0, 4), identity: "m1", model: "ma", inputTokens: 1, outputTokens: 1, estCostUsd: 0.1, project: "acme/widget" }]);
      await s.rollupProjectsDaily(ZONE, { now: NOW });
      expect((await s.usageProjectsDaily({}, ZONE))!.rows.reduce((n, r) => n + r.requests, 0)).toBe(before + 1);
    });

    test.each(["between chunks", "during a chunk on the cursor day", "before completion"] as const)(
      "preserves a historical correction %s",
      async (phase) => {
        await fresh();
        const rollup = new SQL({ url, max: 1 });
        const ingest = new SQL({ url, max: 1 });
        const ts = at(34);
        const day = ts.slice(0, 10);
        const project = "fixture-org/corrected-repo";
        const event = {
          ts, provider: "claude" as const, identity: "rollup-race-fixture", model: "fixture-model", inputTokens: 10, outputTokens: 5,
          cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.25, sessionKey: "fixture-session", client: "claude",
          project: null, historicalKey: "tr:fixture-rollup-race",
        };
        const opts = { zone: ZONE, now: NOW, trailDays: PROJECTS_ROLLUP_WIDE_TRAIL_DAYS, maxChunks: 20 };
        const state = async () => (await ingest`
          SELECT rolled_through::text AS day, complete FROM gateway_usage_projects_state WHERE zone = ${ZONE}`)[0];
        const oldest = async () => await ingest`
          SELECT project, requests::int, input_tokens::int FROM gateway_usage_projects_daily WHERE zone = ${ZONE} AND day = ${day}::date`;
        try {
          await ingest.begin((tx) => insertEventsInTx(tx, [event]));
          expect(await rollupProjectsDaily(rollup, opts)).toMatchObject({ behind: false, skipped: false });
          expect(await oldest()).toEqual([{ project: "", requests: 1, input_tokens: 10 }]);
          const duringChunk = phase === "during a chunk on the cursor day";
          if (duringChunk) {
            await ingest.begin((tx) => rewindProjectsState(tx, ts));
            expect(await state()).toEqual({ day, complete: false });
          }

          let repairs = 0;
          const repair = async () => {
            repairs += 1;
            await ingest.begin(async (tx) => {
              await tx`SET LOCAL lock_timeout = '500ms'`;
              const inserted = await insertEventsInTx(tx, [{ ...event, project }], { repairBlankProject: true });
              expect(inserted).toMatchObject({ updated: 1, minTs: ts });
              const start = performance.now();
              await rewindProjectsState(tx, ts);
              console.info(`projects rewind ${phase}: ${(performance.now() - start).toFixed(2)} ms with 500 ms lock timeout`);
            });
          };
          let transactions = 0;
          const interleaved = new Proxy(rollup, {
            get(target, key) {
              if (key !== "begin") return Reflect.get(target, key);
              return async (run: (tx: SQL) => Promise<unknown>) => {
                transactions += 1;
                if (!duringChunk && transactions === 2) await repair();
                return await target.begin(async (tx) => run(new Proxy(tx, {
                  get(inner, method) {
                    if (method !== "unsafe" || !duringChunk) return Reflect.get(inner, method);
                    return async (query: string, values?: unknown[]) => {
                      const result = await inner.unsafe(query, values);
                      if (query.startsWith("INSERT INTO gateway_usage_projects_daily")) await repair();
                      return result;
                    };
                  },
                })));
              };
            },
          });
          const pass = await rollupProjectsDaily(interleaved, { ...opts, chunkDays: phase === "before completion" ? 30 : 7 });
          expect(repairs).toBe(1);
          expect(pass).toMatchObject({ chunks: duringChunk ? 0 : 1, behind: true, skipped: true });
          expect(await state()).toEqual({ day, complete: false });
          expect(await oldest()).toEqual([{ project: "", requests: 1, input_tokens: 10 }]);

          expect(await rollupProjectsDaily(rollup, opts)).toMatchObject({ behind: false, skipped: false });
          expect(await state()).toEqual({ day: "2026-11-21", complete: true });
          expect(await oldest()).toEqual([{ project, requests: 1, input_tokens: 10 }]);
        } finally {
          await Promise.all([rollup.close(), ingest.close()]);
        }
      },
    );

    test("a new day zone is built next to the old one and is served only once it is complete", async () => {
      const s = await fresh();
      await s.appendUsage(seed());
      await s.rollupProjectsDaily("UTC", { now: NOW, maxChunks: 20 });
      expect((await s.usageProjectsDaily({}, "UTC"))!.zone).toBe("UTC");
      expect(await s.rollupProjectsDaily(ZONE, { now: NOW, chunkDays: 7, maxChunks: 1 })).toMatchObject({ behind: true });
      // The new zone is not complete yet: history stays served from the old zone.
      expect((await s.usageProjectsDaily({}, ZONE))!.zone).toBe("UTC");
      let guard = 0;
      while ((await s.rollupProjectsDaily(ZONE, { now: NOW, chunkDays: 7, maxChunks: 1 })).behind && guard++ < 10) { /* keep going */ }
      expect((await s.usageProjectsDaily({}, ZONE))!.zone).toBe(ZONE);
    });

    test("all 205 projects keep their labels and their exact totals", async () => {
      const s = await fresh();
      const rows: UsageRow[] = [];
      for (let i = 0; i < 205; i += 1) rows.push({ ...base, ts: at(1, 3), identity: "m1", model: "ma", inputTokens: 1, outputTokens: 1, estCostUsd: 1, project: `acme/r${i}` });
      await s.appendUsage(rows);
      await s.rollupProjectsDaily(ZONE, { now: NOW, maxChunks: 20 });
      const view = (await s.usageProjectsDaily({}, ZONE))!;
      expect(view.rows.map(r => r.project).sort()).toEqual(rows.map(r => r.project!).sort());
      expect(view.rows.reduce((n, r) => n + r.estCostUsd, 0)).toBe(205);
      expect(view.rows.reduce((n, r) => n + r.requests, 0)).toBe(rows.length);
      expect(view.projectDataFrom).toBe(at(1).slice(0, 10));
    });

    test("a daily rewrite retains the previous report and ignores identical retries", async () => {
      const s = await fresh();
      const db = new SQL(url as string);
      const project = "fixture/retained";
      const history = async () => (await db`
        SELECT count(*)::int AS n FROM gateway_usage_projects_history WHERE prior_row->>'project' = ${project}
          AND prior_row->>'model' = 'ma' AND prior_row->>'requests' = '1'`)[0].n;
      try {
        const before = await history();
        const event = { ...base, ts: at(1, 3), identity: "m1", project, model: "ma", inputTokens: 10, outputTokens: 1, estCostUsd: 1 };
        await s.appendUsage([event]);
        const refresh = async () => {
          await db`UPDATE gateway_usage_projects_state SET rolled_through = ${at(1).slice(0, 10)}::date WHERE zone = ${ZONE}`;
          await s.rollupProjectsDaily(ZONE, { now: NOW, maxChunks: 20 });
        };
        await refresh();
        await refresh();
        expect(await history()).toBe(before);
        await s.appendUsage([{ ...event, ts: at(1, 4) }]);
        await refresh();
        await refresh();
        expect(await history()).toBe(before + 1);
        expect((await s.usageProjectsDaily({ detail: true }, ZONE))!.rows).toMatchObject([
          { project, requests: 2, inputTokens: 20, estCostUsd: 2, model: "ma" },
        ]);
      } finally { await db.close(); }
    });

    test("an empty ledger rolls up nothing and the read answers undefined", async () => {
      const s = await fresh();
      expect(await s.rollupProjectsDaily(ZONE, { now: NOW })).toMatchObject({ chunks: 0, rolledThrough: null });
      expect(await s.usageProjectsDaily({}, ZONE)).toBeUndefined();
    });

    test("attributes empty-project requests from ais_session_file without double-counting or overriding X-AIS-Project", async () => {
      const s = await fresh();
      const head = "a".repeat(64);
      const db = new SQL(url as string);
      try {
        await db.unsafe(
          `INSERT INTO ais_session_file (node, root, rel_path, generation, kind, origin, session_ref, project, cwd, head_sha256, updated_at, identity)
           VALUES
             ('n1', 'r1', 'p1.jsonl', 0, 'claude', 'pod', 'sess-explicit-01', 'Acme/Other', NULL, $1, now(), 'm1'),
             ('n1', 'r1', 'p2.jsonl', 0, 'claude', 'pod', 'sess-pooled-0001', 'Acme/Widget', NULL, $1, now(), 'm1'),
             ('n1', 'r1', 'p2.jsonl', 1, 'claude', 'pod', 'sess-pooled-0001', NULL, NULL, $1, now(), 'm1'),
             ('n1', 'r1', 'p3.jsonl', 0, 'codex', 'pod', 'sess-cwd-only-01', NULL, '/srv/repositories/.worktrees/Org-A/task-9/Repo-X/src', $1, now(), 'm1'),
             ('n1', 'r1', 'p4.jsonl', 0, 'claude', 'pod', 'sess-invalid-001', '.hidden/bad', '/var/work/scratch', $1, now(), 'm1')`,
          [head],
        );
      } finally {
        await db.close();
      }
      const rows: UsageRow[] = [
        { ...base, ts: at(1, 3), identity: "m1", model: "ma", sessionKey: "sess-explicit-01", project: "acme/explicit", inputTokens: 100, outputTokens: 5, estCostUsd: 2 },
        { ...base, ts: at(1, 4), identity: "m1", model: "ma", sessionKey: "sess-pooled-0001", inputTokens: 40, outputTokens: 5, estCostUsd: 0.4 },
        { ...base, ts: at(1, 5), identity: "m2", model: "ma", sessionKey: "sess-pooled-0001", inputTokens: 60, outputTokens: 5, estCostUsd: 0.6 },
        { ...base, provider: "codex", ts: at(1, 6), identity: "m1", model: "mb", sessionKey: "sess-cwd-only-01", inputTokens: 25, outputTokens: 5, estCostUsd: 0.25 },
        { ...base, ts: at(1, 7), identity: "m1", model: "ma", sessionKey: "sess-invalid-001", inputTokens: 15, outputTokens: 5, estCostUsd: 0.15 },
      ];
      await s.appendUsage(rows);
      await s.rollupProjectsDaily(ZONE, { now: NOW, maxChunks: 20 });
      const view = (await s.usageProjectsDaily({}, ZONE))!;
      const find = (provider: string, identity: string, project: string) =>
        view.rows.find((r) => r.provider === provider && r.identity === identity && r.project === project);
      expect(find("claude", "m1", "acme/explicit")).toMatchObject({ requests: 1, inputTokens: 100, estCostUsd: 2 });
      expect(find("claude", "m1", "acme/widget")).toMatchObject({ requests: 1, inputTokens: 40, estCostUsd: 0.4 });
      expect(find("claude", "m2", "")).toMatchObject({ requests: 1, inputTokens: 60, estCostUsd: 0.6 });
      expect(find("codex", "m1", "org-a/repo-x")).toMatchObject({ requests: 1, inputTokens: 25, estCostUsd: 0.25 });
      expect(find("claude", "m1", "")).toMatchObject({ requests: 1, inputTokens: 15, estCostUsd: 0.15 });
      expect(view.rows.reduce((n, r) => n + r.requests, 0)).toBe(rows.length);
      expect(view.rows.reduce((n, r) => n + r.inputTokens, 0)).toBe(240);
      expect(view.projectDataFrom).toBe(at(1).slice(0, 10));
    });

    test("Claude folder copies agree by account and session or leave the spend visible without a label", async () => {
      const store = await fresh();
      const db = new SQL(url as string);
      const identity = "fixture-path-owner";
      try {
        for (const [session, repo, generation] of [
          ["folder-only", "widget", 0], ["folder-only", "widget", 1],
          ["conflicting", "widget", 0], ["conflicting", "other", 1],
        ] as const) {
          const path = `claude/${identity}/projects/%2Fsrv%2Frepositories%2Facme%2F${repo}/${session}.jsonl`;
          await db`INSERT INTO ais_session_file (node, root, rel_path, generation, kind, origin, identity, session_ref, head_sha256)
            VALUES ('fixture-path-node', 'fixture-root', ${path}, ${generation}, 'claude', 'pod', ${identity}, ${session}, ${"a".repeat(64)})`;
        }
        const row = { ...base, ts: at(1), identity, model: "fixture-model", inputTokens: 25, outputTokens: 5, estCostUsd: 1.25 };
        await store.appendUsage([
          { ...row, sessionKey: "folder-only" },
          { ...row, sessionKey: "conflicting", ts: at(1, 4) },
          { ...row, sessionKey: "conflicting", ts: at(1, 5), project: "acme/other" },
        ]);
        const before = await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g ORDER BY row`;
        await store.rollupProjectsDaily(ZONE, { now: NOW, maxChunks: 20 });
        const view = (await store.usageProjectsDaily({}, ZONE))!;
        expect(view.rows.map(r => r.project).sort()).toEqual(["", "acme/other", "acme/widget"]);
        for (const r of view.rows) expect(r).toMatchObject({ requests: 1, inputTokens: 25, outputTokens: 5, cacheReadTokens: 1, estCostUsd: 1.25 });
        expect(await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g ORDER BY row`).toEqual(before);
      } finally {
        await db.close();
      }
    });

    test("restores the project from ais_transcript_file by session id and by account and hour, with the totals unchanged", async () => {
      const s = await fresh();
      const db = new SQL(url as string);
      const wt = "-srv-repositories--worktrees-Acme-task-9-Widget";
      try {
        await db.unsafe("DELETE FROM ais_transcript_file WHERE node = 'test-node'");
        await db.unsafe(
          `INSERT INTO ais_transcript_file (node, tool, identity, project_key, session_id, generation, rel_path, first_event_at, last_event_at)
           VALUES
             ('test-node', 'claude', 'm1', $1, 'sess-archive-0001', 0, 'a.jsonl', $2::timestamptz, $3::timestamptz),
             ('test-node', 'claude', 'm1', $1, 'old-session-0001', 0, 'b.jsonl', $4::timestamptz, $5::timestamptz),
             ('test-node', 'claude', 'm1', '-srv-repositories-Acme-Other', 'old-session-0002', 0, 'c.jsonl', $6::timestamptz, $7::timestamptz),
             ('test-node', 'codex', 'm1', '_', 'sess-codex-000001', 0, 'd.jsonl', $2::timestamptz, $3::timestamptz),
             ('test-node', 'claude', 'm1', '-srv-repositories--worktrees-Acme-task-9-my-repo', 'sess-unknown-repo1', 0, 'e.jsonl', $2::timestamptz, $3::timestamptz),
             ('test-node', 'claude', 'm1', '-srv-repositories-acme-app-server', 'sess-prefix-000001', 0, 'f.jsonl', $2::timestamptz, $3::timestamptz)`,
          [wt, at(1, 2), at(1, 4), at(1, 5), at(1, 6), at(1, 8), at(1, 9)],
        );
      } finally {
        await db.close();
      }
      const rows: UsageRow[] = [
        { ...base, ts: at(1, 3), identity: "m1", model: "ma", sessionKey: "sess-archive-0001", inputTokens: 10, outputTokens: 1, estCostUsd: 1 },
        { ...base, ts: at(1, 3), identity: "m1", model: "ma", sessionKey: "sess-archive-0001", project: "acme/explicit", inputTokens: 20, outputTokens: 1, estCostUsd: 2 },
        // No session id: hour 5 of m1 sees one archive project; hour 5 of m2 has no archive file.
        { ...base, ts: at(1, 5), identity: "m1", model: "ma", inputTokens: 40, outputTokens: 1, estCostUsd: 4 },
        { ...base, ts: at(1, 5), identity: "m2", model: "ma", inputTokens: 60, outputTokens: 1, estCostUsd: 6 },
        { ...base, provider: "codex", ts: at(1, 3), identity: "m1", model: "mb", sessionKey: "sess-codex-000001", inputTokens: 70, outputTokens: 1, estCostUsd: 7 },
        // The labels the archive keys are read against (header labels of the same chunk).
        { ...base, ts: at(1, 12), identity: "m3", model: "ma", project: "acme/widget", inputTokens: 1, outputTokens: 1, estCostUsd: 1 },
        { ...base, ts: at(1, 12), identity: "m3", model: "ma", project: "acme/app", inputTokens: 3, outputTokens: 1, estCostUsd: 1 },
        // Repro 1: acme/my-repo is not known. Repro 2: acme/app is known, acme/app-server is not. Neither may get a label.
        { ...base, ts: at(1, 3), identity: "m1", model: "ma", sessionKey: "sess-unknown-repo1", inputTokens: 80, outputTokens: 1, estCostUsd: 8 },
        { ...base, ts: at(1, 3), identity: "m1", model: "ma", sessionKey: "sess-prefix-000001", inputTokens: 90, outputTokens: 1, estCostUsd: 9 },
      ];
      await s.appendUsage(rows);
      await s.rollupProjectsDaily(ZONE, { now: NOW, maxChunks: 20 });
      const view = (await s.usageProjectsDaily({}, ZONE))!;
      const sum = (project: string): number => view.rows.filter((r) => r.project === project).reduce((n, r) => n + r.inputTokens, 0);
      expect(sum("acme/widget")).toBe(1 + 10 + 40);
      expect(sum("acme/app")).toBe(3);
      expect(sum("acme/explicit")).toBe(20);
      expect(sum("")).toBe(60 + 70 + 80 + 90);
      expect(view.rows.reduce((n, r) => n + r.requests, 0)).toBe(rows.length);
      expect(view.rows.reduce((n, r) => n + r.inputTokens, 0)).toBe(10 + 20 + 40 + 60 + 70 + 1 + 3 + 80 + 90);
      const cleanup = new SQL(url as string);
      try { await cleanup.unsafe("DELETE FROM ais_transcript_file WHERE node = 'test-node'"); } finally { await cleanup.close(); }
    });
  });

  describe("PgGatewayStore browser contract", () => {
    browserStoreContract(async () => {
      return fresh();
    });
  });

  describe("PgGatewayStore device contract", () => {
    deviceStoreContract(async () => {
      return fresh();
    });
  });
}
