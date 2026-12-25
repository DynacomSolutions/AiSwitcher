import { boolFlag, type ParsedArgs } from "../args.ts";
import { CliUsageError } from "../errors.ts";
import { getGatewayDbRoutes, releaseGatewayDbRoutes, workloadFromEnv } from "../../gateway/pg-routes.ts";
import { migrate } from "../../gateway/pg-store.ts";
import { sessionsObjectConfigFromEnv } from "../../gateway/sessions/enrich-config.ts";
import { S3PartSource } from "../../gateway/sessions/part-reader.ts";
import { DEFAULT_TRANSCRIPT_BUCKET, transcriptEncryptEnabled } from "../../gateway/transcripts/config.ts";
import { importBackupSessions, PgSessionImportSource } from "../../gateway/transcripts/import-sessions.ts";
import { PgTranscriptIndex } from "../../gateway/transcripts/index-store.ts";
import { S3ObjectStore } from "../../gateway/transcripts/object-store.ts";
import { isAgeRecipient, recipientOf } from "../../gateway/transcripts/seal.ts";

const USAGE = `Usage: ais gateway import-backup-sessions [--dry-run] [--json]

Idempotent, non-destructive importer that reads existing backup-client sessions
(ais_session_file / ais_session_part and their agent-sessions HoardDB objects)
and imports any missing or newer parts into ais_transcript_*.

Required environment variables:
  AIS_GATEWAY_DATABASE_URL
  AIS_SESSIONS_S3_ENDPOINT, AIS_SESSIONS_S3_BUCKET, AIS_SESSIONS_S3_ACCESS_KEY_ID,
  AIS_SESSIONS_S3_SECRET_ACCESS_KEY, AIS_SESSIONS_AGE_IDENTITY
  AIS_TRANSCRIPT_STORE_URL, AIS_TRANSCRIPT_ACCESS_KEY_ID, AIS_TRANSCRIPT_SECRET_ACCESS_KEY
Optional:
  AIS_TRANSCRIPT_BUCKET (default: ${DEFAULT_TRANSCRIPT_BUCKET})
  AIS_TRANSCRIPT_REGION (default: auto)
  AIS_TRANSCRIPT_ENCRYPT (default: off; set to 1 or true to encrypt imported parts with age)
  AIS_TRANSCRIPT_AGE_RECIPIENT (only used when AIS_TRANSCRIPT_ENCRYPT=1/true; defaults to public recipient of AIS_SESSIONS_AGE_IDENTITY)`;

function needEnv(env: Record<string, string | undefined>, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new CliUsageError(`${name} is not set`);
  return v;
}

/**
 * `ais gateway import-backup-sessions [--dry-run] [--json]`
 * Imports missing or newer session parts from `ais_session_*` into `ais_transcript_*`.
 */
export async function runImportBackupSessionsCommand(
  flags: ParsedArgs["flags"],
  out: (line: string) => void = (line) => console.log(line),
): Promise<void> {
  if (boolFlag(flags, "help") || boolFlag(flags, "h")) {
    out(USAGE);
    return;
  }
  const dryRun = boolFlag(flags, "dry-run");
  const json = boolFlag(flags, "json");

  const databaseUrl = needEnv(process.env, "AIS_GATEWAY_DATABASE_URL");
  let sessionsCfg;
  try {
    sessionsCfg = sessionsObjectConfigFromEnv(process.env);
  } catch (err) {
    throw new CliUsageError((err as Error).message);
  }

  let recipient: string | undefined;
  if (transcriptEncryptEnabled(process.env)) {
    const rawRecipient = process.env.AIS_TRANSCRIPT_AGE_RECIPIENT?.trim() ?? "";
    if (rawRecipient) {
      if (!isAgeRecipient(rawRecipient)) {
        throw new CliUsageError("AIS_TRANSCRIPT_AGE_RECIPIENT is not an age recipient (age1...)");
      }
      recipient = rawRecipient;
    } else {
      recipient = await recipientOf(sessionsCfg.ageIdentity);
    }
  }

  const transcriptStoreCfg = dryRun
    ? {
        endpoint: process.env.AIS_TRANSCRIPT_STORE_URL?.trim() || sessionsCfg.endpoint,
        bucket: process.env.AIS_TRANSCRIPT_BUCKET?.trim() || DEFAULT_TRANSCRIPT_BUCKET,
        region: process.env.AIS_TRANSCRIPT_REGION?.trim() || "auto",
        accessKeyId: process.env.AIS_TRANSCRIPT_ACCESS_KEY_ID?.trim() || sessionsCfg.accessKeyId,
        secretAccessKey: process.env.AIS_TRANSCRIPT_SECRET_ACCESS_KEY?.trim() || sessionsCfg.secretAccessKey,
      }
    : {
        endpoint: needEnv(process.env, "AIS_TRANSCRIPT_STORE_URL"),
        bucket: process.env.AIS_TRANSCRIPT_BUCKET?.trim() || DEFAULT_TRANSCRIPT_BUCKET,
        region: process.env.AIS_TRANSCRIPT_REGION?.trim() || "auto",
        accessKeyId: needEnv(process.env, "AIS_TRANSCRIPT_ACCESS_KEY_ID"),
        secretAccessKey: needEnv(process.env, "AIS_TRANSCRIPT_SECRET_ACCESS_KEY"),
      };

  const dbRoute = {
    txUrl: databaseUrl,
    workload: workloadFromEnv(process.env, "import-backup-sessions"),
    metricsApp: "transcript-ship" as const,
  };

  await migrate(databaseUrl);
  const sql = getGatewayDbRoutes(dbRoute).tx;
  try {
    const result = await importBackupSessions({
      source: new PgSessionImportSource(sql),
      sessionObjects: new S3PartSource(sessionsCfg),
      sessionAgeIdentity: sessionsCfg.ageIdentity,
      transcriptIndex: new PgTranscriptIndex(sql),
      transcriptStore: new S3ObjectStore(transcriptStoreCfg),
      ...(recipient ? { transcriptRecipient: recipient } : {}),
      dryRun,
      log: (m) => console.warn(`import-backup-sessions: ${m}`),
    });

    if (json) {
      out(JSON.stringify(result, null, 2));
    } else {
      const mode = dryRun ? "[dry-run] " : "";
      out(
        `${mode}scanned=${result.scanned} imported=${result.imported} deduped=${result.deduped} skipped=${result.skipped} ` +
          `partsScanned=${result.partsScanned} partsImported=${result.partsImported} partsDeduped=${result.partsDeduped} ` +
          `bytesImported=${result.bytesImported} errors=${result.errors}`,
      );
    }
    if (result.errors > 0) process.exitCode = 1;
  } finally {
    await releaseGatewayDbRoutes(dbRoute).catch(() => undefined);
  }
}
