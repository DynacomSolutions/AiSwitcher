import { boolFlag, stringFlag, type ParsedArgs } from "../args.ts";
import { CliUsageError } from "../errors.ts";
import { getGatewayDbRoutes, releaseGatewayDbRoutes, workloadFromEnv } from "../../gateway/pg-routes.ts";
import { DEFAULT_TRANSCRIPT_BUCKET } from "../../gateway/transcripts/config.ts";
import {
  DEFAULT_MIGRATE_CONCURRENCY,
  MAX_MIGRATE_CONCURRENCY,
  migrateTranscriptsPlain,
  MIN_MIGRATE_CONCURRENCY,
  PgMigratePlainIndex,
  S3MigratePlainStore,
} from "../../gateway/transcripts/migrate-plain.ts";

const USAGE = `Usage: ais gateway migrate-transcripts-plain [--dry-run] [--delete-old] [--limit=<n>] [--concurrency=<n>] [--json]

Idempotent migrator that decrypts legacy .age transcript parts in HoardDB to plain
.jsonl.gz / .sqlite.gz objects and updates ais_transcript_part atomically.

Flags:
  --dry-run          Verify and report without uploading, updating Postgres, or deleting old objects
  --delete-old       Delete the old .age object from HoardDB only after Postgres commits the plain row
  --limit=<n>        Process at most <n> encrypted parts (ordered by id ASC)
  --concurrency=<n>  Parallel workers (default: ${DEFAULT_MIGRATE_CONCURRENCY}, range: ${MIN_MIGRATE_CONCURRENCY}..${MAX_MIGRATE_CONCURRENCY})
  --json             Output summary as JSON

Required environment variables:
  AIS_GATEWAY_DATABASE_URL
  AIS_TRANSCRIPT_STORE_URL, AIS_TRANSCRIPT_ACCESS_KEY_ID, AIS_TRANSCRIPT_SECRET_ACCESS_KEY
  AIS_TRANSCRIPT_AGE_IDENTITY (falls back to AIS_SESSIONS_AGE_IDENTITY)
Optional:
  AIS_TRANSCRIPT_BUCKET (default: ${DEFAULT_TRANSCRIPT_BUCKET})
  AIS_TRANSCRIPT_REGION (default: auto)`;

function needEnv(env: Record<string, string | undefined>, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new CliUsageError(`${name} is not set`);
  return v;
}

function parseOptionalPosInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw new CliUsageError(`--${name} must be a positive integer`);
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1) throw new CliUsageError(`--${name} must be a positive integer`);
  return n;
}

/**
 * `ais gateway migrate-transcripts-plain [--dry-run] [--delete-old] [--limit=<n>] [--concurrency=<n>] [--json]`
 * Decrypts legacy `.age` objects in HoardDB to plain `.jsonl.gz` / `.sqlite.gz` and updates Postgres rows.
 */
export async function runMigrateTranscriptsPlainCommand(
  flags: ParsedArgs["flags"],
  out: (line: string) => void = (line) => console.log(line),
): Promise<void> {
  if (boolFlag(flags, "help") || boolFlag(flags, "h")) {
    out(USAGE);
    return;
  }

  const dryRun = boolFlag(flags, "dry-run");
  const deleteOld = boolFlag(flags, "delete-old");
  const json = boolFlag(flags, "json");
  const limit = parseOptionalPosInt(stringFlag(flags, "limit"), "limit");
  const concurrencyRaw = parseOptionalPosInt(stringFlag(flags, "concurrency"), "concurrency");
  const concurrency =
    concurrencyRaw !== undefined
      ? Math.min(Math.max(concurrencyRaw, MIN_MIGRATE_CONCURRENCY), MAX_MIGRATE_CONCURRENCY)
      : DEFAULT_MIGRATE_CONCURRENCY;

  const databaseUrl = needEnv(process.env, "AIS_GATEWAY_DATABASE_URL");
  const ageIdentity =
    process.env.AIS_TRANSCRIPT_AGE_IDENTITY?.trim() || process.env.AIS_SESSIONS_AGE_IDENTITY?.trim() || "";
  if (!ageIdentity) {
    throw new CliUsageError("AIS_TRANSCRIPT_AGE_IDENTITY is not set (and AIS_SESSIONS_AGE_IDENTITY is not set)");
  }
  if (!ageIdentity.startsWith("AGE-SECRET-KEY-1")) {
    throw new CliUsageError("AIS_TRANSCRIPT_AGE_IDENTITY is not an age identity (AGE-SECRET-KEY-1...)");
  }

  const storeCfg = {
    endpoint: needEnv(process.env, "AIS_TRANSCRIPT_STORE_URL"),
    bucket: process.env.AIS_TRANSCRIPT_BUCKET?.trim() || DEFAULT_TRANSCRIPT_BUCKET,
    region: process.env.AIS_TRANSCRIPT_REGION?.trim() || "auto",
    accessKeyId: needEnv(process.env, "AIS_TRANSCRIPT_ACCESS_KEY_ID"),
    secretAccessKey: needEnv(process.env, "AIS_TRANSCRIPT_SECRET_ACCESS_KEY"),
  };

  const dbRoute = {
    txUrl: databaseUrl,
    workload: workloadFromEnv(process.env, "migrate-transcripts-plain"),
    metricsApp: "transcript-ship" as const,
  };

  const sql = getGatewayDbRoutes(dbRoute).tx;
  try {
    const result = await migrateTranscriptsPlain({
      index: new PgMigratePlainIndex(sql),
      store: new S3MigratePlainStore(storeCfg),
      ageIdentity,
      dryRun,
      deleteOld,
      ...(limit !== undefined ? { limit } : {}),
      concurrency,
      log: (m) => console.warn(`migrate-transcripts-plain: ${m}`),
    });

    if (json) {
      out(JSON.stringify(result, null, 2));
    } else {
      const mode = dryRun ? "[dry-run] " : "";
      out(
        `${mode}total=${result.total} migrated=${result.migrated} skipped=${result.skipped} failed=${result.failed} ` +
          `deletedOld=${result.deletedOld} bytesBefore=${result.bytesBefore} bytesAfter=${result.bytesAfter}`,
      );
    }
    if (result.failed > 0) process.exitCode = 1;
  } finally {
    await releaseGatewayDbRoutes(dbRoute).catch(() => undefined);
  }
}
