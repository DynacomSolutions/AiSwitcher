import { SQL } from "bun";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { CliUsageError } from "../errors.ts";
import { compareHost, formatHostReport, HOST_ROWS_SQL, rowOfRaw } from "../../server/sessions-db/compare-host.ts";
import { DB_SESSION_TOOLS } from "../../server/sessions-db/db-source.ts";

/** Minimum matched parity required for exit code 0. */
export const MIN_MATCHED_SHARE = 0.999;

export interface VerifyHostArgs {
  node?: string;
  dirs: string[];
  days: number;
  rows?: string;
  json: boolean;
  out?: string;
  printSql: boolean;
  strict: boolean;
}

export interface VerifyHostDeps {
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
  queryRows?: (databaseUrl: string, node: string) => Promise<Record<string, unknown>[]>;
  now?: number;
}

const VALUED_FLAGS = new Set(["--node", "--config-dir", "--days", "--rows", "--out"]);

/** Parse raw arguments for `ais sessions verify-host`, supporting both `--flag=value` and `--flag value`. */
export function parseVerifyHostArgs(argv: string[]): VerifyHostArgs {
  const args: VerifyHostArgs = { dirs: [], days: 30, json: false, printSql: false, strict: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--json") {
      args.json = true;
      continue;
    }
    if (token === "--print-sql") {
      args.printSql = true;
      continue;
    }
    if (token === "--strict") {
      args.strict = true;
      continue;
    }

    const eq = token.indexOf("=");
    const key = eq === -1 ? token : token.slice(0, eq);
    if (!VALUED_FLAGS.has(key)) {
      throw new CliUsageError(`Unknown argument "${token}". Run "ais sessions verify-host --help" for usage.`);
    }

    let value: string | undefined;
    if (eq !== -1) {
      value = token.slice(eq + 1);
      if (!value) throw new CliUsageError(`${key} requires a value`);
    } else {
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) {
        throw new CliUsageError(`${key} requires a value`);
      }
      value = next;
    }

    if (key === "--node") args.node = value;
    else if (key === "--config-dir") args.dirs.push(resolve(value));
    else if (key === "--days") args.days = Number(value);
    else if (key === "--rows") args.rows = resolve(value);
    else if (key === "--out") args.out = resolve(value);
  }

  if (!Number.isFinite(args.days) || args.days <= 0) {
    throw new CliUsageError("--days must be a positive number");
  }
  if (!args.printSql && !args.node) {
    throw new CliUsageError("--node is required");
  }
  if (!args.printSql && args.dirs.length === 0) {
    throw new CliUsageError("At least one --config-dir is required");
  }
  return args;
}

async function queryHostRows(databaseUrl: string, node: string): Promise<Record<string, unknown>[]> {
  const sql = new SQL(databaseUrl);
  try {
    return (await sql.unsafe(HOST_ROWS_SQL, [node, [...DB_SESSION_TOOLS]])) as Record<string, unknown>[];
  } finally {
    await sql.close();
  }
}

function databaseUrlFromEnv(env: Record<string, string | undefined>): string | undefined {
  return (
    env.AIS_SESSIONS_DATABASE_URL?.trim() ||
    env.AIS_GATEWAY_DATABASE_URL?.trim() ||
    env.AIS_GATEWAY_STORE_DATABASE_URL?.trim() ||
    undefined
  );
}

/** Run `ais sessions verify-host` and return the exit code (0 on pass, 1 on mismatch). */
export async function runSessionsVerifyHost(argv: string[], deps: VerifyHostDeps = {}): Promise<number> {
  const args = parseVerifyHostArgs(argv);
  const log = deps.log ?? ((line: string) => console.log(line));
  if (args.printSql) {
    log(HOST_ROWS_SQL.trim().replaceAll("$1", "'<node>'").replaceAll("$2::text[]", "ARRAY['claude','codex']"));
    return 0;
  }

  let raw: Record<string, unknown>[];
  if (args.rows) {
    const parsed: unknown = JSON.parse(await Bun.file(args.rows).text());
    if (!Array.isArray(parsed)) {
      throw new CliUsageError("--rows file must contain a JSON array");
    }
    raw = parsed as Record<string, unknown>[];
  } else {
    const url = databaseUrlFromEnv(deps.env ?? process.env);
    if (!url) {
      throw new CliUsageError(
        "AIS_SESSIONS_DATABASE_URL, AIS_GATEWAY_DATABASE_URL or AIS_GATEWAY_STORE_DATABASE_URL is not set; pass --rows=<file> instead",
      );
    }
    const query = deps.queryRows ?? queryHostRows;
    raw = await query(url, args.node!);
  }

  const rows = raw.map(rowOfRaw);
  const report = await compareHost({
    node: args.node!,
    rows,
    configDirs: args.dirs,
    days: args.days,
    strict: args.strict,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  });
  const text = args.json ? JSON.stringify(report, null, 2) : formatHostReport(report);
  if (args.out) await writeFile(args.out, `${text}\n`);
  log(text);
  return report.matchedShare >= MIN_MATCHED_SHARE && report.unexplained === 0 ? 0 : 1;
}
