import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { readFileSync } from "node:fs";
import { migrate } from "../../src/gateway/pg-store.ts";

const FILE = new URL("../../src/gateway/migrations/0039_gemini_request_ledger_view.sql", import.meta.url);
const COLUMNS = [
  "ts", "app", "account", "model", "session_hash", "client", "status", "http_status", "input_tokens",
  "cache_read_tokens", "cache_write_tokens", "output_tokens", "latency_ms", "streamed", "tool_calls",
  "tool_names", "stop_reason",
];

describe("migration 0039 gemini_request_ledger_v (SQL text)", () => {
  const text = readFileSync(FILE, "utf8");
  const code = text.split("\n").filter((l) => !l.startsWith("--")).join("\n");
  const select = code.slice(code.indexOf("SELECT") + 6, code.indexOf("FROM public.gateway_usage"));

  test("is an idempotent security_barrier view over gateway_usage", () => {
    expect(code).toContain("CREATE OR REPLACE VIEW public.gemini_request_ledger_v WITH (security_barrier = true)");
    expect(code).toContain("FROM public.gateway_usage");
  });

  test("selects exactly the agreed columns in order", () => {
    const cols = select.split(",").map((c) => c.trim().replace(/^.* AS /, ""));
    expect(cols.map((c) => c.replace(/^md5\(session_key\)$/, "session_hash"))).toEqual(COLUMNS);
    expect(select).toContain("identity AS account");
    expect(select).toContain("md5(session_key) AS session_hash");
  });

  test("never exposes session_key, project, cost or route kind", () => {
    expect(select.replace("md5(session_key)", "")).not.toMatch(/session_key|project|est_cost_usd|route_kind/);
  });

  test("filters provider, pool apps and the 30-day window", () => {
    expect(code).toContain("provider = 'gemini'");
    expect(code).toContain("app = 'agents-gemini' OR app LIKE 't3-gemini-%'");
    expect(code).toContain("ts >= now() - interval '30 days'");
  });

  test("grants nothing and creates no role", () => {
    expect(code).not.toMatch(/\bGRANT\b|\bCREATE\s+(ROLE|USER)\b/i);
  });
});

describe("migration 0040 gemini_request_ledger_v shows agent turns only (SQL text)", () => {
  const text = readFileSync(new URL("../../src/gateway/migrations/0040_gemini_request_ledger_view_agent_turns.sql", import.meta.url), "utf8");
  const code = text.split("\n").filter((l) => !l.startsWith("--")).join("\n");
  const select = code.slice(code.indexOf("SELECT") + 6, code.indexOf("FROM public.gateway_usage"));

  test("keeps the 0039 columns and leaves meta rows out", () => {
    const cols = select.split(",").map((c) => c.trim().replace(/^.* AS /, ""));
    expect(cols.map((c) => c.replace(/^md5\(session_key\)$/, "session_hash"))).toEqual(COLUMNS);
    expect(select).not.toMatch(/route_kind/);
    expect(code).toContain("route_kind IS NULL OR route_kind = 'model'");
    expect(code).toContain("provider = 'gemini'");
    expect(code).not.toMatch(/\bGRANT\b|\bCREATE\s+(ROLE|USER)\b/i);
  });
});

const url = process.env.AIS_GATEWAY_TEST_DATABASE_URL;
if (!url) {
  test.skip("gemini ledger view database tests need AIS_GATEWAY_TEST_DATABASE_URL", () => {});
} else {
  const sql = new SQL(url);
  afterAll(async () => {
    await sql`DELETE FROM gateway_usage WHERE identity = 'glv-test'`;
    await sql.close();
  });

  const insert = async (provider: string, app: string, ago: string, sessionKey: string | null) => {
    await sql.unsafe(
      `INSERT INTO gateway_usage (ts, app, provider, identity, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
         est_cost_usd, status, http_status, latency_ms, streamed, session_key, project)
       VALUES (now() - interval '${ago}', $1, $2, 'glv-test', 'm', 1, 2, 3, 4, 0.5, 'ok', 200, 5, false, $3, 'org/repo')`,
      [app, provider, sessionKey],
    );
  };

  describe("gemini_request_ledger_v (database)", () => {
    test("exists, is security_barrier, has the exact columns and hides everything else", async () => {
      await migrate(url);
      await sql`DELETE FROM gateway_usage WHERE identity = 'glv-test'`;
      await insert("gemini", "agents-gemini", "1 hour", "sess-1");
      await insert("gemini", "t3-gemini-pool", "1 hour", null);
      await insert("gemini", "other-app", "1 hour", "sess-2");
      await insert("claude", "agents-gemini", "1 hour", "sess-3");
      await insert("gemini", "agents-gemini", "31 days", "sess-4");

      const opts = await sql`SELECT c.reloptions FROM pg_class c WHERE c.oid = 'public.gemini_request_ledger_v'::regclass`;
      expect(String(opts[0].reloptions)).toContain("security_barrier=true");

      const cols = await sql`SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'gemini_request_ledger_v' ORDER BY ordinal_position`;
      expect(cols.map((c: { column_name: string }) => c.column_name)).toEqual(COLUMNS);

      const rows = await sql`SELECT app, account, session_hash FROM gemini_request_ledger_v WHERE account = 'glv-test' ORDER BY app`;
      expect(rows.map((r: { app: string }) => r.app)).toEqual(["agents-gemini", "t3-gemini-pool"]);
      expect(rows[0].session_hash).toMatch(/^[0-9a-f]{32}$/);
      expect(rows[0].session_hash).not.toBe("sess-1");
      expect(rows[1].session_hash).toBeNull();
    });
  });
}
