import { afterAll, beforeAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { readFileSync } from "node:fs";
import { migrate } from "../../src/gateway/pg-store.ts";

const migration = readFileSync(new URL("../../src/gateway/migrations/0043_scoped_count_views.sql", import.meta.url), "utf8");
const code = migration.replace(/^--.*$/gm, "");
const forbidden = /\b(?:query|query_id|usename|client_addr|pid|wait_event|wait_event_type|id|session_key|identity|app|project|model|tool_names)\b/i;
const views = {
  pg_connection_counts_v: [
    ["application_name", "text"], ["state", "text"], ["details_visible", "boolean"], ["connections", "bigint"],
  ],
  gateway_usage_counts_v: [
    ["day_ict", "date"], ["provider", "text"], ["status", "text"], ["route_kind", "text"],
    ["zero_tokens", "boolean"], ["has_session", "boolean"], ["requests", "bigint"],
    ["input_tokens", "bigint"], ["output_tokens", "bigint"], ["cache_read_tokens", "bigint"],
    ["cache_write_tokens", "bigint"], ["est_cost_usd", "double precision"],
  ],
};

test("count views expose only aggregates and approved dimensions", () => {
  for (const view of Object.keys(views)) {
    expect(code).toContain(`CREATE OR REPLACE VIEW public.${view} WITH (security_barrier = true)`);
  }
  expect(code).toContain("session_key IS NOT NULL AS has_session");
  expect(code.replace("session_key IS NOT NULL AS has_session", "")).not.toMatch(forbidden);
  expect(code).not.toMatch(/\bGRANT\b|\bCREATE\s+(ROLE|USER)\b/i);
  expect(code).toContain("datname = current_database()");
  expect(code).toContain("(backend_type = 'client backend' OR backend_type IS NULL)");
  expect(code).toContain("coalesce(state, '(hidden)') AS state");
  expect(code).toContain("state IS NOT NULL AS details_visible");
  expect(code).toContain("ts >= now() - interval '35 days'");
});

const url = process.env.AIS_GATEWAY_TEST_DATABASE_URL;
if (!url) {
  test.skip("count view database tests need AIS_GATEWAY_TEST_DATABASE_URL", () => {});
} else {
  const sql = new SQL(url);
  beforeAll(async () => { await migrate(url); });
  afterAll(async () => { await sql.close(); });

  test("both views have the exact column names and types and can be created again", async () => {
    await sql.begin(async (tx) => {
      await tx.unsafe(migration);
      await tx.unsafe(migration);
      for (const [view, columns] of Object.entries(views)) {
        const rows = await tx`SELECT column_name, data_type, is_updatable FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = ${view} ORDER BY ordinal_position`;
        expect(rows.map((row: { column_name: string; data_type: string }) => [row.column_name, row.data_type])).toEqual(columns);
        for (const row of rows) {
          expect(row.column_name).not.toMatch(forbidden);
          expect(row.is_updatable).toBe("NO");
        }
      }
    });
  });

  test("ledger groups requests, sums tokens and costs, and enforces the rolling boundary", async () => {
    const provider = "SYNTHETIC_FIXTURE_count_views";
    const rollback = new Error("Discard ledger fixtures");
    await sql.begin(async (tx) => {
      const [dates] = await tx`SELECT
        ((now() AT TIME ZONE 'Asia/Bangkok')::date - 1)::text AS yesterday,
        ((now() - interval '35 days') AT TIME ZONE 'Asia/Bangkok')::date::text AS boundary_day`;
      await tx`WITH sample AS (
        SELECT ((now() AT TIME ZONE 'Asia/Bangkok')::date - 1 + time '00:30') AT TIME ZONE 'Asia/Bangkok' AS ts
      )
      INSERT INTO public.gateway_usage
        (ts, app, provider, identity, status, route_kind, session_key, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, est_cost_usd, http_status, latency_ms, streamed)
      SELECT fixture.ts, 'sample-app', ${provider}, 'sample-account', fixture.status, fixture.route_kind, fixture.session_key,
        fixture.input, fixture.output, fixture.cache_read, fixture.cache_write, fixture.cost, fixture.http_status, 1, false
      FROM sample, LATERAL (VALUES
        (sample.ts, 'ok', NULL, NULL, 0, 0, 0, 0, NULL, 200),
        (sample.ts, 'ok', NULL, NULL, 0, 0, 0, 0, 0.25, 200),
        (sample.ts, 'error', 'model', 'SYNTHETIC_FIXTURE_session_a', 2, 3, 5, 7, 0.5, 500),
        (sample.ts, 'error', 'model', 'SYNTHETIC_FIXTURE_session_b', 11, 13, 17, 19, NULL, 500),
        (now() - interval '35 days', 'ok', NULL, NULL, 0, 0, 0, 0, NULL, 200),
        (now() - interval '35 days 1 microsecond', 'ok', NULL, NULL, 101, 0, 0, 0, 1, 200)
      ) AS fixture(ts, status, route_kind, session_key, input, output, cache_read, cache_write, cost, http_status)`;

      const rows = await tx`SELECT day_ict::text, provider, status, route_kind, zero_tokens, has_session,
        requests::text, input_tokens::text, output_tokens::text, cache_read_tokens::text,
        cache_write_tokens::text, est_cost_usd
        FROM public.gateway_usage_counts_v WHERE provider = ${provider} ORDER BY day_ict, status`;
      expect(rows).toEqual([
        { day_ict: dates.boundary_day, provider, status: "ok", route_kind: null, zero_tokens: true, has_session: false,
          requests: "1", input_tokens: "0", output_tokens: "0", cache_read_tokens: "0", cache_write_tokens: "0", est_cost_usd: 0 },
        { day_ict: dates.yesterday, provider, status: "error", route_kind: "model", zero_tokens: false, has_session: true,
          requests: "2", input_tokens: "13", output_tokens: "16", cache_read_tokens: "22", cache_write_tokens: "26", est_cost_usd: 0.5 },
        { day_ict: dates.yesterday, provider, status: "ok", route_kind: null, zero_tokens: true, has_session: false,
          requests: "2", input_tokens: "0", output_tokens: "0", cache_read_tokens: "0", cache_write_tokens: "0", est_cost_usd: 0.25 },
      ]);
      throw rollback;
    }).catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
  });

  test("the connections view shows the test connection's own session details", async () => {
    await sql.begin(async (tx) => {
      await tx`SET LOCAL application_name = 'SYNTHETIC_FIXTURE_count_views_self'`;
      const rows = await tx`SELECT state, details_visible, connections::text FROM public.pg_connection_counts_v
        WHERE application_name = 'SYNTHETIC_FIXTURE_count_views_self'`;
      expect(rows).toEqual([{ state: "active", details_visible: true, connections: "1" }]);
    });
  });

  test("the connections view counts another role's hidden session", async () => {
    const [role] = await sql`SELECT rolsuper OR rolcreaterole AS can_create FROM pg_roles WHERE rolname = current_user`;
    if (!role.can_create) {
      console.warn("SKIP hidden session check: the test database role cannot create roles");
      return;
    }

    const rollback = new Error("Discard the reader role and its privileges");
    await sql.begin(async (owner) => {
      await owner`SET LOCAL application_name = 'SYNTHETIC_FIXTURE_count_views_owner'`;
      await sql.begin(async (reader) => {
        await reader`CREATE ROLE count_views_fixture_reader`;
        await reader`GRANT count_views_fixture_reader TO CURRENT_USER`;
        await reader`GRANT USAGE ON SCHEMA public TO count_views_fixture_reader`;
        await reader`GRANT SELECT ON public.pg_connection_counts_v TO count_views_fixture_reader`;
        await reader`SET LOCAL ROLE count_views_fixture_reader`;
        const rows = await reader`SELECT state, details_visible, connections::text FROM public.pg_connection_counts_v
          WHERE application_name = 'SYNTHETIC_FIXTURE_count_views_owner'`;
        expect(rows).toEqual([{ state: "(hidden)", details_visible: false, connections: "1" }]);
        throw rollback;
      }).catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
    });
  });
}
