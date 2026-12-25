import { boolFlag, stringFlag, type ParsedArgs } from "../args.ts";
import { CliUsageError } from "../errors.ts";
import { getGatewayDbRoutes, releaseGatewayDbRoutes, workloadFromEnv } from "../../gateway/pg-routes.ts";
import { DEFAULT_TRANSCRIPT_BUCKET } from "../../gateway/transcripts/config.ts";
import {
  cleanupOldAgeObjects,
  DEFAULT_MIGRATE_CONCURRENCY,
  MAX_MIGRATE_CONCURRENCY,
  migrateTranscriptsPlain,
  MIN_MIGRATE_CONCURRENCY,
  PgMigratePlainIndex,
  S3MigratePlainStore,
  type PartCursor,
} from "../../gateway/transcripts/migrate-plain.ts";

const USAGE = `Usage: ais gateway migrate-transcripts-plain [--dry-run] [--delete-old] [--limit=<n>] [--after=<file_id>:<start_offset>] [--concurrency=<n>] [--json]

Idempotent two-pass migrator for legacy .age transcript parts in HoardDB:
  Pass 1 (default):      Decrypts encrypted=true parts to plain .jsonl.gz / .sqlite.gz, verifies
                         read-back byte length and SHA-256, and updates ais_transcript_part atomically.
                         Never deletes .age objects.
  Pass 2 (--delete-old): Scans encrypted=false parts after a grace period, verifies the plain object
                         and confirms no DB row references <object_key>.age, then deletes old .age objects.

Flags:
  --dry-run                         Verify and report without uploading, updating Postgres, or deleting
  --delete-old                      Run the separate cleanup pass to delete verified legacy .age objects
  --limit=<n>                       Process at most <n> rows (ordered by file_id ASC, start_offset ASC)
  --after=<file_id>:<start_offset>  Resume strictly after the given composite primary key cursor
  --concurrency=<n>                 Parallel workers (default: ${DEFAULT_MIGRATE_CONCURRENCY}, range: ${MIN_MIGRATE_CONCURRENCY}..${MAX_MIGRATE_CONCURRENCY})
  --json                            Output summary as JSON

Required environment variables:
  AIS_GATEWAY_DATABASE_URL
  AIS_TRANSCRIPT_STORE_URL, AIS_TRANSCRIPT_ACCESS_KEY_ID, AIS_TRANSCRIPT_SECRET_ACCESS_KEY
  AIS_TRANSCRIPT_AGE_IDENTITY (pass 1 only; falls back to AIS_SESSIONS_AGE_IDENTITY)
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

export function parsePartCursor(raw: string | undefined): PartCursor | undefined {
  if (raw === undefined) return undefined;
  const match = /^(\d+):(\d+)$/.exec(raw.trim());
  if (!match) throw new CliUsageError("--after must be formatted as <file_id>:<start_offset>");
  const fileId = Number(match[1]);
  const startOffset = Number(match[2]);
  if (!Number.isSafeInteger(fileId) || !Number.isSafeInteger(startOffset)) {
    throw new CliUsageError("--after values must be safe non-negative integers");
  }
  return { fileId, startOffset };
}

/**
 * `ais gateway migrate-transcripts-plain [--dry-run] [--delete-old] [--limit=<n>] [--after=<file_id>:<start_offset>] [--concurrency=<n>] [--json]`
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
  const after = parsePartCursor(stringFlag(flags, "after"));
  const concurrencyRaw = parseOptionalPosInt(stringFlag(flags, "concurrency"), "concurrency");
  const concurrency =
    concurrencyRaw !== undefined
      ? Math.min(Math.max(concurrencyRaw, MIN_MIGRATE_CONCURRENCY), MAX_MIGRATE_CONCURRENCY)
      : DEFAULT_MIGRATE_CONCURRENCY;

  const databaseUrl = needEnv(process.env, "AIS_GATEWAY_DATABASE_URL");
  let ageIdentity = "";
  if (!deleteOld) {
    ageIdentity =
      process.env.AIS_TRANSCRIPT_AGE_IDENTITY?.trim() || process.env.AIS_SESSIONS_AGE_IDENTITY?.trim() || "";
    if (!ageIdentity) {
      throw new CliUsageError("AIS_TRANSCRIPT_AGE_IDENTITY is not set (and AIS_SESSIONS_AGE_IDENTITY is not set)");
    }
    if (!ageIdentity.startsWith("AGE-SECRET-KEY-")) {
      throw new CliUsageError("AIS_TRANSCRIPT_AGE_IDENTITY is not an age identity (AGE-SECRET-KEY-1...)");
    }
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
    const sharedOpts = {
      index: new PgMigratePlainIndex(sql),
      store: new S3MigratePlainStore(storeCfg),
      dryRun,
      ...(limit !== undefined ? { limit } : {}),
      ...(after !== undefined ? { after } : {}),
      concurrency,
      log: (m: string) => console.warn(`migrate-transcripts-plain: ${m}`),
    };
    const result = deleteOld
      ? await cleanupOldAgeObjects(sharedOpts)
      : await migrateTranscriptsPlain({ ...sharedOpts, ageIdentity });

    if (json) {
      out(JSON.stringify(result, null, 2));
    } else {
      const mode = dryRun ? "[dry-run] " : "";
      const cursor = result.lastCursor ? ` lastCursor=${result.lastCursor}` : "";
      if (deleteOld) {
        out(
          `${mode}mode=delete-old total=${result.total} skipped=${result.skipped} deletedOld=${result.deletedOld} ` +
            `wouldDeleteOld=${result.wouldDeleteOld} deleteFailed=${result.deleteFailed}${cursor}`,
        );
      } else {
        out(
          `${mode}mode=migrate total=${result.total} migrated=${result.migrated} skipped=${result.skipped} ` +
            `failed=${result.failed} bytesBefore=${result.bytesBefore} bytesAfter=${result.bytesAfter}${cursor}`,
        );
      }
    }
    if (result.failed > 0 || result.deleteFailed > 0) process.exitCode = 1;
  } finally {
    await releaseGatewayDbRoutes(dbRoute).catch(() => undefined);
  }
}
