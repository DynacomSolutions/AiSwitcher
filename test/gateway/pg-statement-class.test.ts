import { describe, expect, test } from "bun:test";
import { classifyStatement, classifyTemplate, classifyText, isSessionOnly, templateText } from "../../src/gateway/pg-statement-class.ts";

describe("classifyStatement", () => {
  test("LISTEN and UNLISTEN are session-only", () => {
    for (const q of ["LISTEN chan", "  listen \"a\"", "UNLISTEN *", "-- note\nLISTEN x", "/* c */ UNLISTEN x"]) expect(classifyStatement(q)).toBe("listen");
  });

  test("session advisory locks are session-only, transaction locks are not", () => {
    for (const q of [
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS got",
      "SELECT pg_advisory_lock(1)",
      "SELECT pg_advisory_unlock(hashtextextended($1, 0))",
      "SELECT pg_advisory_unlock_all()",
      "SELECT pg_try_advisory_lock_shared(7)",
    ]) {
      expect(classifyStatement(q)).toBe("advisory_lock");
    }
    for (const q of ["SELECT pg_advisory_xact_lock(1)", "SELECT pg_try_advisory_xact_lock($1) AS got", "SELECT pg_advisory_xact_lock_shared(1)"]) expect(classifyStatement(q)).toBe("other");
  });

  test("SET, SET SESSION, RESET and set_config(false) are session-only; SET LOCAL and SET TRANSACTION are not", () => {
    for (const q of ["SET statement_timeout = 5000", "set session statement_timeout = 1", "RESET statement_timeout", "SELECT set_config('x', '1', false)", "SET search_path TO a"]) expect(classifyStatement(q)).toBe("set");
    for (const q of ["SET LOCAL statement_timeout = 5000", "set local lock_timeout = '1s'", "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", "SELECT set_config('x', '1', true)"]) expect(classifyStatement(q)).toBe("other");
  });

  test("an UPDATE ... SET is not a SET statement", () => {
    expect(classifyStatement("UPDATE t SET a = 1 WHERE id = $1")).toBe("other");
    expect(classifyStatement("INSERT INTO t (a) VALUES ($1) ON CONFLICT (id) DO UPDATE SET a = excluded.a")).toBe("other");
  });

  test("temp tables are session-only", () => {
    for (const q of ["CREATE TEMP TABLE t (a int)", "create temporary table t as select 1", "CREATE GLOBAL TEMPORARY TABLE t (a int)", "SELECT 1 INTO TEMP t"]) expect(classifyStatement(q)).toBe("temp_table");
    expect(classifyStatement("CREATE TABLE IF NOT EXISTS t (a int)")).toBe("other");
  });

  test("a verb after a semicolon is found", () => {
    expect(classifyStatement("SELECT 1; SET x = 1")).toBe("set");
  });

  test("ordinary statements are other, and pg_notify is not session-only", () => {
    for (const q of ["SELECT 1", "SELECT pg_notify($1, $2)", "INSERT INTO t VALUES ($1)", "BEGIN", "COMMIT", "SELECT 'listen' AS word"]) {
      expect(classifyStatement(q)).toBe("other");
      expect(isSessionOnly(classifyStatement(q))).toBe(false);
    }
  });

  test("session-only classes say so", () => {
    for (const c of ["listen", "advisory_lock", "set", "temp_table", "reserve"] as const) expect(isSessionOnly(c)).toBe(true);
    expect(isSessionOnly("other")).toBe(false);
  });

  test("template calls join with numbered markers and cache by strings array", () => {
    const tag = (strings: TemplateStringsArray, ..._v: unknown[]): TemplateStringsArray => strings;
    const s = tag`SELECT pg_try_advisory_lock(hashtextextended(${"a"}, 0)) AS got`;
    expect(templateText(s)).toBe("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS got");
    expect(classifyTemplate(s)).toBe("advisory_lock");
    expect(classifyTemplate(s)).toBe("advisory_lock");
    expect(classifyText("LISTEN x")).toBe("listen");
    expect(classifyText("LISTEN x")).toBe("listen");
  });
});
