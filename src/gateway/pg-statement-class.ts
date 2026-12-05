/**
 * Statement classes for the database route guard.
 *
 * A transaction pooler hands out a different server connection for each transaction. A statement that needs ONE
 * persistent connection breaks on it. This module names those statements. The route wrapper (`pg-instrument.ts`) counts
 * them per route, so a dashboard can prove that none runs on the transaction route.
 *
 * Session-only classes:
 *  - `listen`: LISTEN and UNLISTEN (the listener is a session object).
 *  - `advisory_lock`: session-level advisory locks, `pg_advisory_lock` and `pg_try_advisory_lock` with their unlock and
 *    shared forms. The transaction-level `pg_advisory_xact_lock` and `pg_try_advisory_xact_lock` are NOT in this class.
 *  - `set`: SET, SET SESSION, RESET and `set_config(..., false)`. `SET LOCAL` and `SET TRANSACTION` are transaction-local
 *    and fall in `other`.
 *  - `temp_table`: CREATE TEMP TABLE and SELECT INTO TEMP.
 *  - `reserve`: a call that pins one connection across statements (`sql.reserve()`).
 * Everything else is `other`.
 */
export const STATEMENT_CLASSES = ["listen", "advisory_lock", "set", "temp_table", "reserve", "other"] as const;
export type StatementClass = (typeof STATEMENT_CLASSES)[number];
export const SESSION_ONLY_CLASSES: ReadonlySet<StatementClass> = new Set<StatementClass>(["listen", "advisory_lock", "set", "temp_table", "reserve"]);

export const isSessionOnly = (c: StatementClass): boolean => SESSION_ONLY_CLASSES.has(c);

/** Removes SQL comments, so a leading comment cannot hide the verb. String literals are not parsed: the guard is a safety net, not a parser. */
const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");

// Each verb pattern is anchored to the start of the text or to a `;` so a verb inside a string or an identifier is not matched.
const LISTEN = /(?:^|;)\s*(?:listen|unlisten)\b/i;
const SET = /(?:^|;)\s*(?:set\s+(?!local\b|transaction\b)|set\s*$|reset\s+)/i;
const SET_CONFIG_SESSION = /\bset_config\s*\([^;]*,\s*(?:false|'f'|'false'|'off'|'no'|'0')\s*\)/i;
const TEMP_TABLE = /(?:^|;)\s*create\s+(?:global\s+|local\s+)?(?:temp|temporary)\b|\binto\s+(?:temp|temporary)\b/i;
const ADVISORY = /\bpg_(?:try_)?advisory_(?:lock|unlock)(?:_shared|_all)?\s*\(/i;

/** The class of one statement text. Pure, so a test can check it without a database. */
export function classifyStatement(text: string): StatementClass {
  const t = stripComments(text);
  if (LISTEN.test(t)) return "listen";
  if (SET.test(t) || SET_CONFIG_SESSION.test(t)) return "set";
  if (TEMP_TABLE.test(t)) return "temp_table";
  if (ADVISORY.test(t)) return "advisory_lock";
  return "other";
}

/** Joins the parts of a tagged template with `$n` markers, as the driver sends them. */
export const templateText = (strings: ArrayLike<string>): string => {
  let out = strings[0] ?? "";
  for (let i = 1; i < strings.length; i += 1) out += `$${i}${strings[i]}`;
  return out;
};

const byTemplate = new WeakMap<object, StatementClass>();
const byText = new Map<string, StatementClass>();
const TEXT_CACHE_MAX = 512;

/** Class of a tagged-template call. The result is cached by the (stable) strings array of the call site. */
export function classifyTemplate(strings: ArrayLike<string> & object): StatementClass {
  const hit = byTemplate.get(strings);
  if (hit) return hit;
  const c = classifyStatement(templateText(strings));
  byTemplate.set(strings, c);
  return c;
}

/** Class of a text given to `sql.unsafe`. A small cache keeps the hot paths free of regex work. */
export function classifyText(text: string): StatementClass {
  const hit = byText.get(text);
  if (hit) return hit;
  const c = classifyStatement(text);
  if (byText.size >= TEXT_CACHE_MAX) byText.clear();
  byText.set(text, c);
  return c;
}
