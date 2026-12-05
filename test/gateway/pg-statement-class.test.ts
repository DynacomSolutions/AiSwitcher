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

  test("SET LOCAL and SET TRANSACTION accept runs of whitespace", () => {
    expect(classifyStatement("SET  LOCAL statement_timeout = 5000")).toBe("other");
    expect(classifyStatement("SET\t\nTRANSACTION ISOLATION LEVEL SERIALIZABLE")).toBe("other");
    expect(classifyStatement("SET /* note */ LOCAL lock_timeout = '1s'")).toBe("other");
    expect(classifyStatement("SET  SESSION statement_timeout = 5000")).toBe("set");
  });

  test("SET recognises PostgreSQL token boundaries and scope modifiers", () => {
    for (const q of [
      'SET LOCAL"statement_timeout" = 1',
      'SET LOCAL "transaction" = 1',
      "SET/**/LOCAL/**/statement_timeout = 1",
      "SET LOCAL toast.example TO 1",
      "SET TRANSACTION SNAPSHOT 'example'",
    ]) expect(classifyStatement(q)).toBe("other");

    for (const q of [
      'SET"statement_timeout" = 1',
      'RESET"statement_timeout"',
      'SET "local" TO 1',
      "SET local TO 1",
      "SET transaction = 1",
      "SET local . example TO 1",
      "SET local$example.value = 1",
      "SET localé.value = 1",
      "SET transaction . example = 1",
      "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY",
      'SET LOCAL"statement_timeout" = 1; SET statement_timeout = 2',
    ]) expect(classifyStatement(q)).toBe("set");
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

  test("set_config with a parameter or a false flag is session-only; only a literal true is transaction-local", () => {
    for (const q of ["SELECT set_config('x', $1, $2)", "SELECT set_config($1, $2, $3)", "SELECT set_config('x', '1', false)", "SELECT set_config('x', '1', 'f')", "SELECT set_config('x', $1, false)"]) expect(classifyStatement(q)).toBe("set");
    for (const q of ["SELECT set_config('x', $1, true)", "SELECT set_config('x', '1', TRUE)", "SELECT set_config('x', $1, 'on')", "SELECT set_config('x', $1, 't')"]) expect(classifyStatement(q)).toBe("other");
  });

  test("set_config calls in statements, views and function bodies retain their class", () => {
    expect(classifyStatement(`SELECT pg_catalog."set_config"('x', '1', false)`)).toBe("set");
    expect(classifyStatement("CREATE VIEW v AS SELECT set_config('x', '1', false) AS value")).toBe("set");
    expect(classifyStatement("CREATE FUNCTION f() RETURNS text LANGUAGE sql RETURN set_config('x', '1', false)")).toBe("set");
    expect(classifyStatement("CREATE FUNCTION f() RETURNS text LANGUAGE sql AS $$ SELECT set_config('x', '1', false) $$")).toBe("set");
    expect(classifyStatement("CREATE FUNCTION f() RETURNS text AS 'SELECT set_config(''x'', ''1'', true)' LANGUAGE sql")).toBe("other");
    expect(classifyStatement("SELECT set_config('x', concat(')', ';'), false), set_config('y', '1', true)")).toBe("set");
    expect(classifyStatement("SELECT set_config('x', concat(')', ';'), true)")).toBe("other");
    expect(classifyStatement("SELECT 'set_config(''x'', ''1'', false)', $$set_config('x', '1', false)$$")).toBe("other");
  });

  test("a view reference does not expose the set_config in its stored definition", () => {
    expect(classifyStatement("SELECT value FROM settings_view")).toBe("other");
  });

  test("a table that is called temp is not a temp table, a real SELECT INTO TEMP still is", () => {
    for (const q of ["INSERT INTO temp (a) VALUES ($1)", "INSERT INTO temp AS t (a) VALUES ($1)", "INSERT INTO temp SELECT 1", "INSERT INTO temporary DEFAULT VALUES", "WITH x AS (SELECT 1) INSERT INTO temp SELECT * FROM x", "SELECT 1 INTO temp FROM t", "SELECT * INTO temp", "MERGE INTO temp USING s ON true WHEN MATCHED THEN DO NOTHING"]) expect(classifyStatement(q)).toBe("other");
    for (const q of ["SELECT 1 INTO TEMP t", "SELECT 1 INTO TEMPORARY t FROM x", "SELECT a INTO TEMP TABLE t FROM x", "select a into temporary table t from x"]) expect(classifyStatement(q)).toBe("temp_table");
  });

  test("a comment marker inside a string does not hide the next statement, and a verb inside a string does not match", () => {
    expect(classifyStatement("SELECT '--'; SET x = 1")).toBe("set");
    expect(classifyStatement("SELECT 'a--b' AS v; LISTEN chan")).toBe("listen");
    expect(classifyStatement('SELECT "a--b" FROM t; SELECT pg_advisory_lock(1)')).toBe("advisory_lock");
    expect(classifyStatement("SELECT $$--$$; SET x = 1")).toBe("set");
    expect(classifyStatement("SELECT 'x; set y = 1' AS v")).toBe("other");
    expect(classifyStatement("SELECT 'it''s; listen z'")).toBe("other");
    expect(classifyStatement("SELECT $tag$ ; set a = 1 $tag$")).toBe("other");
    // Real comments are still removed.
    expect(classifyStatement("-- LISTEN x\nSELECT 1")).toBe("other");
    expect(classifyStatement("/* a /* nested */ b */ SET x = 1")).toBe("set");
  });
});
