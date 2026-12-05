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
 *  - `set`: SET, SET SESSION, RESET and `set_config` with `is_local` false or a parameter. `SET LOCAL`, `SET TRANSACTION` and
 *    `set_config(..., true)` are transaction-local and fall in `other`.
 *  - `temp_table`: CREATE TEMP TABLE and SELECT INTO TEMP.
 *  - `reserve`: a call that pins one connection across statements (`sql.reserve()`).
 * Everything else is `other`.
 */
export const STATEMENT_CLASSES = ["listen", "advisory_lock", "set", "temp_table", "reserve", "other"] as const;
export type StatementClass = (typeof STATEMENT_CLASSES)[number];
export const SESSION_ONLY_CLASSES: ReadonlySet<StatementClass> = new Set<StatementClass>(["listen", "advisory_lock", "set", "temp_table", "reserve"]);

export const isSessionOnly = (c: StatementClass): boolean => SESSION_ONLY_CLASSES.has(c);

/**
 * One pass over the text that knows string literals, quoted names and dollar quotes. It returns two views:
 *  - `plain`: comments removed, literals kept (for the `set_config` check, which reads a literal `true`);
 *  - `blank`: comments removed and quoted text masked at the same offsets as `plain`. Keep the exact quoted function name.
 * Standard conforming strings are assumed (no backslash escapes in `'...'`), which is the PostgreSQL default.
 */
export function scanSql(text: string): { plain: string; blank: string } {
  let plain = "";
  let blank = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i] as string;
    const next = text[i + 1];
    if (c === "-" && next === "-") {
      while (i < n && text[i] !== "\n") i += 1;
      plain += " ";
      blank += " ";
    } else if (c === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (text[i] === "/" && text[i + 1] === "*") (depth += 1, (i += 2));
        else if (text[i] === "*" && text[i + 1] === "/") (depth -= 1, (i += 2));
        else i += 1;
      }
      plain += " ";
      blank += " ";
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n) {
        if (text[j] === c) {
          if (text[j + 1] === c) j += 2;
          else break;
        } else j += 1;
      }
      const end = Math.min(j + 1, n);
      const quoted = text.slice(i, end);
      plain += quoted;
      blank += quoted === '"set_config"' ? quoted : c + " ".repeat(Math.max(0, quoted.length - 2)) + (quoted.length > 1 ? c : "");
      i = end;
    } else if (c === "$") {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i, i + 64));
      if (tag) {
        const close = text.indexOf(tag[0], i + tag[0].length);
        const end = close < 0 ? n : close + tag[0].length;
        plain += text.slice(i, end);
        blank += "'" + " ".repeat(end - i - 2) + "'";
        i = end;
      } else {
        plain += c;
        blank += c;
        i += 1;
      }
    } else {
      plain += c;
      blank += c;
      i += 1;
    }
  }
  return { plain, blank };
}

// Each verb pattern is anchored to the start of the text or to a `;` so a verb inside an identifier is not matched.
const LISTEN = /(?:^|;)\s*(?:listen|unlisten)\b/i;
const SET = /(?:^|;)[ \t\n\r\f\v]*(set|reset)(?=[ \t\n\r\f\v"])[ \t\n\r\f\v]*/gi;
const TRANSACTION_SET = /^(?:local|transaction)(?=[ \t\n\r\f\v"])[ \t\n\r\f\v]*(?!to(?![a-z0-9_$\u0080-\uffff]))(?=[a-z_"\u0080-\uffff])/i;
const SET_CONFIG_LOCAL = /^\s*(?:true|'(?:t|true|on|yes|1)')\s*$/i;
const CREATE_FUNCTION = /^\s*create\s+(?:or\s+replace\s+)?function\b/i;

function hasSessionSet(blank: string): boolean {
  for (const verb of blank.matchAll(SET)) {
    // LOCAL and TRANSACTION can be part of a setting name or the name before TO or =.
    if (verb[1]?.toLowerCase() === "reset" || !TRANSACTION_SET.test(blank.slice(verb.index + verb[0].length))) return true;
  }
  return false;
}

/** Each call is session-wide unless its third argument is a literal true. */
function hasSessionSetConfig(plain: string, blank: string): boolean {
  for (const call of blank.matchAll(/(?<![\w$"\u0080-\uffff])(?:set_config|"set_config")\s*\(/gi)) {
    // PostgreSQL folds unquoted names to lower case. The scanner kept only the exact quoted name.
    let depth = 0;
    let commas = 0;
    let flag = 0;
    for (let i = call.index + call[0].length; i < blank.length; i += 1) {
      const c = blank[i];
      if (c === "(" || c === "[") depth += 1;
      else if (c === ")" && depth === 0) {
        if (commas !== 2 || !SET_CONFIG_LOCAL.test(plain.slice(flag, i))) return true;
        break;
      } else if (c === ")" || c === "]") depth -= 1;
      else if (c === "," && depth === 0) {
        commas += 1;
        flag = i + 1;
      }
    }
  }
  return false;
}

function hasSessionSetConfigInFunction(plain: string, blank: string): boolean {
  if (!CREATE_FUNCTION.test(blank)) return false;
  // SQL and PL/pgSQL functions can put their body in a string after AS.
  const body = /\bas\s*('\s*')/id.exec(blank);
  if (!body) return false;
  const [start, end] = body.indices![1]!;
  const quoted = plain.slice(start, end);
  const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(quoted)?.[0];
  const source = tag ? quoted.slice(tag.length, -tag.length) : quoted.slice(1, -1).replaceAll("''", "'");
  const sql = scanSql(source);
  return hasSessionSetConfig(sql.plain, sql.blank);
}
const TEMP_TABLE = /(?:^|;)\s*create\s+(?:global\s+|local\s+)?(?:temp|temporary)\b/i;
/** `SELECT ... INTO TEMP[ORARY] [TABLE] name`. `INTO temp` followed by a clause word is a plain table that is called temp. */
const SELECT_INTO_TEMP = /\bselect\b[^;]*?\binto\s+(?:(?:temp|temporary)\s+table\s+\S|(?:temp|temporary)\s+(?!(?:table|from|where|group|order|limit|union|intersect|except|having|window|offset|fetch|for|returning|as|values|select|default|overriding|with|on)\b)[a-z_"])/i;
const INSERT_OR_MERGE = /\b(?:insert|merge)\s+into\b/i;
const ADVISORY = /\bpg_(?:try_)?advisory_(?:lock|unlock)(?:_shared|_all)?\s*\(/i;

/** The class of one statement text. Pure, so a test can check it without a database. */
export function classifyStatement(text: string): StatementClass {
  const { plain, blank } = scanSql(text);
  if (LISTEN.test(blank)) return "listen";
  if (hasSessionSet(blank) || hasSessionSetConfig(plain, blank) || hasSessionSetConfigInFunction(plain, blank)) return "set";
  if (TEMP_TABLE.test(blank) || (!INSERT_OR_MERGE.test(blank) && SELECT_INTO_TEMP.test(blank))) return "temp_table";
  if (ADVISORY.test(blank)) return "advisory_lock";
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
