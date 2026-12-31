import { SQL, type TransactionSQL } from "bun";
import type { AgentTokenRecord, BrowserBinding, BrowserPairing } from "../browser/types.ts";
import type { DeviceBinding, DevicePairing } from "./device/types.ts";
import { bumpSideCountOn, type SqlTag } from "./side-count.ts";
import { errorTag } from "./ledger-buffer.ts";
import { AppRevokedError, type GatewayStore, type SessionUsageFilter } from "./store.ts";
import type { AgyTelemetryIngestResult, AgyTelemetryStoreEntry, GatewayApp, GatewayProvider, IdentityUsageRow, InflightRequestRow, ModelDailyUsageRow, ModelUsageRow, RouteKind, SessionIdentityUsageRow, ToolsDailyFilter, ToolsDailyView, ToolsRevision, TokenRecord, UsageHistoryFilter, UsageHistoryRow, UsageHistoryStored, UsageRow } from "./types.ts";
import { priceNullCostGroup } from "./usage.ts";
import { BACKFILL_WIDE_DAYS, backfillNullCosts, oldestLedgerTs, type CostBackfillSummary } from "./cost-backfill-pg.ts";
import { modelPriceSource } from "../identities/model-price-source.ts";
import { validProjectLabel } from "../shared/project-label.ts";
import { readProjectsDiagnostics, readRetainedSessionPreview } from "./projects-diagnostics-pg.ts";
import { readProjectSessions, readProjectsDaily, rollupProjectsDaily, type RollupProjectsArgs, type RollupProjectsResult } from "./projects-rollup-pg.ts";
import type { ProjectSessionsFilter, ProjectSessionsView, ProjectsDailyFilter, ProjectsDailyView, ProjectsDiagnostics, RetainedSessionPreview } from "./types.ts";
import { readToolsDaily, readToolsRevision, rollupToolsDaily, type RollupToolsArgs, type RollupToolsResult } from "./tools-rollup-pg.ts";
import { planRollupRange, rollupAggregateSql, rollupSource } from "./usage-rollup.ts";
import init0001 from "./migrations/0001_init.sql" with { type: "text" };
import browser0002 from "./migrations/0002_browser.sql" with { type: "text" };
import refreshJournal0003 from "./migrations/0003_refresh_journal.sql" with { type: "text" };
import sideCounts0004 from "./migrations/0004_side_counts.sql" with { type: "text" };
import homeFiles0005 from "./migrations/0005_home_files.sql" with { type: "text" };
import browserPresence0006 from "./migrations/0006_browser_presence.sql" with { type: "text" };
import refreshJournalCode0007 from "./migrations/0007_refresh_journal_code.sql" with { type: "text" };
import usageHistory0008 from "./migrations/0008_usage_history.sql" with { type: "text" };
import usageRollup0009 from "./migrations/0009_usage_rollup.sql" with { type: "text" };
import usageReadings0010 from "./migrations/0010_usage_readings.sql" with { type: "text" };
import usageSession0011 from "./migrations/0011_usage_session.sql" with { type: "text" };
import chat0012 from "./migrations/0012_chat.sql" with { type: "text" };
import favourites0013 from "./migrations/0013_favourites.sql" with { type: "text" };
import sessions0014 from "./migrations/0014_sessions.sql" with { type: "text" };
import sessionsOneCopy0015 from "./migrations/0015_sessions_one_copy.sql" with { type: "text" };
import resetCreditInvalidations0016 from "./migrations/0016_reset_credit_invalidations.sql" with { type: "text" };
import codexAutoReset0017 from "./migrations/0017_codex_auto_reset.sql" with { type: "text" };
import codexPoolReset0018 from "./migrations/0018_codex_pool_reset.sql" with { type: "text" };
import codexPoolResetAccount0019 from "./migrations/0019_codex_pool_reset_account.sql" with { type: "text" };
import codexResetFence0020 from "./migrations/0020_codex_reset_fence.sql" with { type: "text" };
import codexResetPending0021 from "./migrations/0021_codex_reset_pending.sql" with { type: "text" };
import autoResetEveryPool0022 from "./migrations/0022_auto_reset_every_pool.sql" with { type: "text" };
import usageToolsDaily0033 from "./migrations/0033_usage_tools_daily.sql" with { type: "text" };
import appConsumerSubq0034 from "./migrations/0034_app_consumer_subq.sql" with { type: "text" };
import appConsumerBedrock0035 from "./migrations/0035_app_consumer_bedrock.sql" with { type: "text" };
import usageProjectsDaily0036 from "./migrations/0036_usage_projects_daily.sql" with { type: "text" };
import usageProjectsSessionBackfill0037 from "./migrations/0037_usage_projects_session_backfill.sql" with { type: "text" };
import usageRouteKind0038 from "./migrations/0038_usage_route_kind.sql" with { type: "text" };
import geminiRequestLedgerView0039 from "./migrations/0039_gemini_request_ledger_view.sql" with { type: "text" };
import usageRequestedModel0040 from "./migrations/0040_usage_requested_model.sql" with { type: "text" };
import geminiRequestLedgerView0041 from "./migrations/0041_gemini_request_ledger_view_agent_turns.sql" with { type: "text" };
import usageProjectsArchiveBackfill0042 from "./migrations/0042_usage_projects_archive_backfill.sql" with { type: "text" };
import scopedCountViews0043 from "./migrations/0043_scoped_count_views.sql" with { type: "text" };
import usageReasoningTokens0044 from "./migrations/0044_usage_reasoning_tokens.sql" with { type: "text" };
import usageRestore0045 from "./migrations/0045_usage_restore_20261206.sql" with { type: "text" };
import refreshAttempts0047 from "./migrations/0047_refresh_attempts.sql" with { type: "text" };
import consoleJobs0049 from "./migrations/0049_console_jobs.sql" with { type: "text" };
import refreshJournalForensics0046 from "./migrations/0046_refresh_journal_forensics.sql" with { type: "text" };
import usageRestore0048 from "./migrations/0048_usage_restore_20261207.sql" with { type: "text" };
import appConsumerGrokbuild0050 from "./migrations/0050_app_consumer_grokbuild.sql" with { type: "text" };
import appConsumerLocalllm0051 from "./migrations/0051_app_consumer_localllm.sql" with { type: "text" };
import usageProjectsRebackfill14d0052 from "./migrations/0052_usage_projects_rebackfill_14d.sql" with { type: "text" };
import usageProjectsAttribution99pct0053 from "./migrations/0053_usage_projects_attribution_99pct.sql" with { type: "text" };
import usageProjectsAllHistoryBackfill0054 from "./migrations/0054_usage_projects_all_history_backfill.sql" with { type: "text" };
import usageProjectsMetadataBackfill0055 from "./migrations/0055_usage_projects_metadata_backfill.sql" with { type: "text" };
import usageHistoricalIngest0056 from "./migrations/0056_usage_historical_ingest.sql" with { type: "text" };
import usageHistoricalFullGapReconcile0057 from "./migrations/0057_usage_historical_full_gap_reconcile.sql" with { type: "text" };
import usageHistoricalReconcileVersion0058 from "./migrations/0058_usage_historical_reconcile_version.sql" with { type: "text" };
import appConsumerBasalt0059 from "./migrations/0059_app_consumer_basalt.sql" with { type: "text" };
import voiceAgentsRegistry0060 from "./migrations/0060_voice_agents_registry.sql" with { type: "text" };
import usageHistoricalDailyTokensReconcile0061 from "./migrations/0061_usage_historical_daily_tokens_reconcile.sql" with { type: "text" };
import usageHistoricalStreamReingest0062 from "./migrations/0062_usage_historical_stream_reingest.sql" with { type: "text" };
import gatewayAppsDefaultProject0063 from "./migrations/0063_gateway_apps_default_project.sql" with { type: "text" };
import usageHistoricalSmokeCutoff0064 from "./migrations/0064_usage_historical_smoke_cutoff_reset.sql" with { type: "text" };
import usageProjectsDefaultPrecedence0065 from "./migrations/0065_usage_projects_default_precedence_rewind.sql" with { type: "text" };
import usageProjectsDedicatedAppPrecedence0066 from "./migrations/0066_usage_projects_dedicated_app_precedence_rewind.sql" with { type: "text" };
import usageHistoricalSessionState0067 from "./migrations/0067_usage_historical_session_state.sql" with { type: "text" };
import usageProjectsBogusLabelRewind0068 from "./migrations/0068_usage_projects_bogus_label_rewind.sql" with { type: "text" };
import astraLoop5Attribution0069 from "./migrations/0069_astra_loop5_attribution.sql" with { type: "text" };
import astraLoop6CleanBogusProjects0070 from "./migrations/0070_loop6_clean_bogus_projects.sql" with { type: "text" };
import historicalPartialFiles0072 from "./migrations/0072_historical_partial_files.sql" with { type: "text" };
import historicalBedrockRegistryFingerprint0073 from "./migrations/0073_historical_bedrock_registry_fingerprint.sql" with { type: "text" };
import historicalLedgerRevisions0076 from "./migrations/0076_historical_ledger_revisions.sql" with { type: "text" };
import projectRecovery0074 from "./migrations/0074_project_recovery.sql" with { type: "text" };
import projectRecoveryPreviousKey0075 from "./migrations/0075_project_recovery_previous_key.sql" with { type: "text" };
import projectRecoveryOwnership0076 from "./migrations/0076_project_recovery_ownership.sql" with { type: "text" };
import projectRecoveryOwnership0077 from "./migrations/0077_project_recovery_ownership.sql" with { type: "text" };
import projectRecoveryProtocol0078 from "./migrations/0078_project_recovery_protocol.sql" with { type: "text" };
import projectRecoverySpendRewind0079 from "./migrations/0079_project_recovery_spend_rewind.sql" with { type: "text" };
import codexIndexConflict0080 from "./migrations/0080_codex_index_conflict.sql" with { type: "text" };
import projectSessionEvidence0080 from "./migrations/0080_project_session_evidence.sql" with { type: "text" };
import usageReportDetail0082 from "./migrations/0082_usage_report_detail.sql" with { type: "text" };
import usageAttemptMetadata0083 from "./migrations/0083_usage_attempt_metadata.sql" with { type: "text" };
import usageCacheWrite1h0084 from "./migrations/0084_usage_cache_write_1h.sql" with { type: "text" };
import historicalReconcileV150085 from "./migrations/0085_historical_reconcile_v15.sql" with { type: "text" };
import inflightRequests0086 from "./migrations/0086_inflight_requests.sql" with { type: "text" };
import agyTelemetryIngest0087 from "./migrations/0087_agy_telemetry_ingest.sql" with { type: "text" };
import usageThoughtLevel0088 from "./migrations/0088_usage_thought_level.sql" with { type: "text" };
import inflightProject0089 from "./migrations/0089_inflight_project.sql" with { type: "text" };
import agentConcurrencySamples0090 from "./migrations/0090_agent_concurrency_samples.sql" with { type: "text" };
import explicitProjectLabels0091 from "./migrations/0091_explicit_project_labels.sql" with { type: "text" };
import archivedProjectRetries0081 from "./migrations/0081_archived_project_retries.sql" with { type: "text" };
import { HISTORICAL_INGEST_APP } from "./historical-ingest.ts";
import {
  CONCURRENCY_SAMPLE_PRUNE_INTERVAL_MS,
  CONCURRENCY_SAMPLE_RETENTION_MS,
  SESSION_INTERVAL_IDLE_CAP_MS,
  SESSION_INTERVAL_LOOKBACK_MS,
  SESSION_INTERVAL_MAX_LATENCY_MS,
  truncateConcurrencySampleTime,
  type ConcurrencySampleInput,
  type SessionActivityInterval,
  type SessionActivityIntervalsResult,
} from "./concurrency.ts";
import usageToolMetadata0023 from "./migrations/0023_usage_tool_metadata.sql" with { type: "text" };
import resetLog0024 from "./migrations/0024_reset_log.sql" with { type: "text" };
import transcripts0025 from "./migrations/0025_transcripts.sql" with { type: "text" };
import transcriptEncryption0026 from "./migrations/0026_transcript_encryption.sql" with { type: "text" };
import browserAgentProvider0027 from "./migrations/0027_browser_agent_provider.sql" with { type: "text" };
import providerHolds0028 from "./migrations/0028_provider_holds.sql" with { type: "text" };
import appConsumer0029 from "./migrations/0029_app_consumer.sql" with { type: "text" };
import appConsumerNumbered0030 from "./migrations/0030_app_consumer_numbered.sql" with { type: "text" };
import devicePairing0031 from "./migrations/0031_device_pairing.sql" with { type: "text" };
import deviceTokens0032 from "./migrations/0032_device_tokens.sql" with { type: "text" };
import type { PgListener } from "./pg-listen.ts";
import { pgPoolOptions } from "./pg-pool.ts";

const USAGE_ROLLUP_VERSION = "0009_usage_rollup";

const MIGRATIONS: { version: string; sql: string }[] = [
  { version: "0001_init", sql: init0001 },
  { version: "0002_browser", sql: browser0002 },
  { version: "0003_refresh_journal", sql: refreshJournal0003 },
  { version: "0004_side_counts", sql: sideCounts0004 },
  { version: "0005_home_files", sql: homeFiles0005 },
  { version: "0006_browser_presence", sql: browserPresence0006 },
  { version: "0007_refresh_journal_code", sql: refreshJournalCode0007 },
  { version: "0008_usage_history", sql: usageHistory0008 },
  { version: USAGE_ROLLUP_VERSION, sql: usageRollup0009 },
  { version: "0010_usage_readings", sql: usageReadings0010 },
  { version: "0011_usage_session", sql: usageSession0011 },
  { version: "0012_chat", sql: chat0012 },
  { version: "0013_favourites", sql: favourites0013 },
  { version: "0014_sessions", sql: sessions0014 },
  { version: "0015_sessions_one_copy", sql: sessionsOneCopy0015 },
  { version: "0016_reset_credit_invalidations", sql: resetCreditInvalidations0016 },
  { version: "0017_codex_auto_reset", sql: codexAutoReset0017 },
  { version: "0018_codex_pool_reset", sql: codexPoolReset0018 },
  { version: "0019_codex_pool_reset_account", sql: codexPoolResetAccount0019 },
  { version: "0020_codex_reset_fence", sql: codexResetFence0020 },
  { version: "0021_codex_reset_pending", sql: codexResetPending0021 },
  { version: "0022_auto_reset_every_pool", sql: autoResetEveryPool0022 },
  { version: "0023_usage_tool_metadata", sql: usageToolMetadata0023 },
  { version: "0024_reset_log", sql: resetLog0024 },
  { version: "0025_transcripts", sql: transcripts0025 },
  { version: "0026_transcript_encryption", sql: transcriptEncryption0026 },
  { version: "0027_browser_agent_provider", sql: browserAgentProvider0027 },
  { version: "0028_provider_holds", sql: providerHolds0028 },
  { version: "0029_app_consumer", sql: appConsumer0029 },
  { version: "0030_app_consumer_numbered", sql: appConsumerNumbered0030 },
  { version: "0031_device_pairing", sql: devicePairing0031 },
  { version: "0032_device_tokens", sql: deviceTokens0032 },
  { version: "0033_usage_tools_daily", sql: usageToolsDaily0033 },
  { version: "0034_app_consumer_subq", sql: appConsumerSubq0034 },
  { version: "0035_app_consumer_bedrock", sql: appConsumerBedrock0035 },
  { version: "0036_usage_projects_daily", sql: usageProjectsDaily0036 },
  { version: "0037_usage_projects_session_backfill", sql: usageProjectsSessionBackfill0037 },
  { version: "0038_usage_route_kind", sql: usageRouteKind0038 },
  { version: "0039_gemini_request_ledger_view", sql: geminiRequestLedgerView0039 },
  { version: "0040_usage_requested_model", sql: usageRequestedModel0040 },
  { version: "0041_gemini_request_ledger_view_agent_turns", sql: geminiRequestLedgerView0041 },
  { version: "0042_usage_projects_archive_backfill", sql: usageProjectsArchiveBackfill0042 },
  { version: "0043_scoped_count_views", sql: scopedCountViews0043 },
  { version: "0044_usage_reasoning_tokens", sql: usageReasoningTokens0044 },
  { version: "0045_usage_restore_20261206", sql: usageRestore0045 },
  { version: "0046_refresh_journal_forensics", sql: refreshJournalForensics0046 },
  { version: "0047_refresh_attempts", sql: refreshAttempts0047 },
  { version: "0048_usage_restore_20261207", sql: usageRestore0048 },
  { version: "0049_console_jobs", sql: consoleJobs0049 },
  { version: "0050_app_consumer_grokbuild", sql: appConsumerGrokbuild0050 },
  { version: "0051_app_consumer_localllm", sql: appConsumerLocalllm0051 },
  { version: "0052_usage_projects_rebackfill_14d", sql: usageProjectsRebackfill14d0052 },
  { version: "0053_usage_projects_attribution_99pct", sql: usageProjectsAttribution99pct0053 },
  { version: "0054_usage_projects_all_history_backfill", sql: usageProjectsAllHistoryBackfill0054 },
  { version: "0055_usage_projects_metadata_backfill", sql: usageProjectsMetadataBackfill0055 },
  { version: "0056_usage_historical_ingest", sql: usageHistoricalIngest0056 },
  { version: "0057_usage_historical_full_gap_reconcile", sql: usageHistoricalFullGapReconcile0057 },
  { version: "0058_usage_historical_reconcile_version", sql: usageHistoricalReconcileVersion0058 },
  { version: "0059_app_consumer_basalt", sql: appConsumerBasalt0059 },
  { version: "0060_voice_agents_registry", sql: voiceAgentsRegistry0060 },
  { version: "0061_usage_historical_daily_tokens_reconcile", sql: usageHistoricalDailyTokensReconcile0061 },
  { version: "0062_usage_historical_stream_reingest", sql: usageHistoricalStreamReingest0062 },
  { version: "0063_gateway_apps_default_project", sql: gatewayAppsDefaultProject0063 },
  { version: "0064_usage_historical_smoke_cutoff_reset", sql: usageHistoricalSmokeCutoff0064 },
  { version: "0065_usage_projects_default_precedence_rewind", sql: usageProjectsDefaultPrecedence0065 },
  { version: "0066_usage_projects_dedicated_app_precedence_rewind", sql: usageProjectsDedicatedAppPrecedence0066 },
  { version: "0067_usage_historical_session_state", sql: usageHistoricalSessionState0067 },
  { version: "0068_usage_projects_bogus_label_rewind", sql: usageProjectsBogusLabelRewind0068 },
  { version: "0069_astra_loop5_attribution", sql: astraLoop5Attribution0069 },
  { version: "0070_loop6_clean_bogus_projects", sql: astraLoop6CleanBogusProjects0070 },
  { version: "0072_historical_partial_files", sql: historicalPartialFiles0072 },
  { version: "0073_historical_bedrock_registry_fingerprint", sql: historicalBedrockRegistryFingerprint0073 },
  { version: "0074_project_recovery", sql: projectRecovery0074 },
  { version: "0076_historical_ledger_revisions", sql: historicalLedgerRevisions0076 },
  { version: "0075_project_recovery_previous_key", sql: projectRecoveryPreviousKey0075 },
  { version: "0076_project_recovery_ownership", sql: projectRecoveryOwnership0076 },
  // Both published versions install the same schema. Execute the idempotent SQL for either missing version.
  { version: "0077_project_recovery_ownership", sql: projectRecoveryOwnership0077 },
  { version: "0078_project_recovery_protocol", sql: projectRecoveryProtocol0078 },
  { version: "0079_project_recovery_spend_rewind", sql: projectRecoverySpendRewind0079 },
  { version: "0080_codex_index_conflict", sql: codexIndexConflict0080 },
  { version: "0080_project_session_evidence", sql: projectSessionEvidence0080 },
  { version: "0081_archived_project_retries", sql: archivedProjectRetries0081 },
  { version: "0082_usage_report_detail", sql: usageReportDetail0082 },
  { version: "0083_usage_attempt_metadata", sql: usageAttemptMetadata0083 },
  { version: "0084_usage_cache_write_1h", sql: usageCacheWrite1h0084 },
  { version: "0085_historical_reconcile_v15", sql: historicalReconcileV150085 },
  { version: "0086_inflight_requests", sql: inflightRequests0086 },
  { version: "0087_agy_telemetry_ingest", sql: agyTelemetryIngest0087 },
  { version: "0088_usage_thought_level", sql: usageThoughtLevel0088 },
  { version: "0089_inflight_project", sql: inflightProject0089 },
  { version: "0090_agent_concurrency_samples", sql: agentConcurrencySamples0090 },
  { version: "0091_explicit_project_labels", sql: explicitProjectLabels0091 },
];

/** Arbitrary constant key serialising concurrent migrators (including the first-run table create). */
const MIGRATION_LOCK_KEY = 7_410_102;

export interface MigrateOptions {
  /** A migration statement that waits longer than this for a table lock fails (default 5 s), so it never queues behind long work. */
  lockTimeoutMs?: number;
  /** Attempts after a lock timeout (default 3), with a short pause between them. */
  attempts?: number;
}

/** Applies pending migrations. Idempotent and safe to run from several processes at once. */
export async function migrate(url: string, opts: MigrateOptions = {}): Promise<void> {
  const attempts = opts.attempts ?? 3;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await migrateOnce(url, opts.lockTimeoutMs ?? 5_000);
      return;
    } catch (err) {
      // 55P03: lock_not_available. A queued ALTER blocks every query behind it, so it gives up and tries again later.
      const lockTimeout = (err as { errno?: unknown; code?: unknown } | null)?.errno === "55P03";
      if (!lockTimeout || attempt >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

async function migrateOnce(url: string, lockTimeoutMs: number): Promise<void> {
  const sql = new SQL(url);
  try {
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`;
      await tx`CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`;
      await tx`LOCK TABLE schema_migrations IN EXCLUSIVE MODE`;
      const done = new Set((await tx`SELECT version FROM schema_migrations`).map((r: { version: string }) => r.version));
      for (const m of MIGRATIONS) {
        if (done.has(m.version)) continue;
        await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockTimeoutMs)}`);
        if (m.version === USAGE_ROLLUP_VERSION) {
          if (!(await tryUsageRollup(tx, m.sql))) continue;
        } else {
          await tx.unsafe(m.sql);
        }
        if (m.version === "0001_init") await tryHypertable(tx);
        await tx`INSERT INTO schema_migrations (version) VALUES (${m.version})`;
      }
    });
  } finally {
    await sql.close();
  }
}

/** Turns gateway_usage into a hypertable when TimescaleDB is available, else warns once and keeps the plain table. */
async function tryHypertable(tx: TransactionSQL): Promise<void> {
  try {
    await tx.savepoint(async (sp) => {
      await sp`CREATE EXTENSION IF NOT EXISTS timescaledb`;
      await sp`SELECT create_hypertable('gateway_usage', 'ts', if_not_exists => true, migrate_data => true)`;
    });
  } catch (err) {
    console.warn(
      `gateway: TimescaleDB unavailable, gateway_usage stays a plain table (${errorTag(err)})`,
    );
  }
}

/**
 * Creates the usage rollup when gateway_usage is a hypertable. Without TimescaleDB it warns once and returns true,
 * so the version is recorded and the store reads the raw ledger. Returns false after a failed create:
 * the version stays pending and the next start tries again. A lock timeout is rethrown for the caller's retry.
 */
async function tryUsageRollup(tx: TransactionSQL, ddl: string): Promise<boolean> {
  try {
    // The checks run inside the savepoint too: a failure there must skip 0009 only, never abort the whole migration run.
    const created = await tx.savepoint(async (sp) => {
      const view = await sp`SELECT to_regclass('timescaledb_information.hypertables') IS NOT NULL AS present`;
      let hypertable = false;
      if (view[0]?.present === true) {
        const rows = await sp`SELECT 1 AS x FROM timescaledb_information.hypertables WHERE hypertable_schema = current_schema() AND hypertable_name = 'gateway_usage'`;
        hypertable = rows.length > 0;
      }
      if (!hypertable) return false;
      await sp.unsafe(ddl);
      return true;
    });
    if (!created) {
      console.warn("gateway: gateway_usage is not a hypertable, so the usage rollup is skipped and usage reads scan the raw ledger");
    }
    return true;
  } catch (err) {
    if ((err as { errno?: unknown } | null)?.errno === "55P03") throw err;
    console.warn(`gateway: usage rollup not created, usage reads scan the raw ledger and the next start retries (${errorTag(err)})`);
    return false;
  }
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(v as string).toISOString());
const isoOpt = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : iso(v));
const json = (v: unknown): unknown => (typeof v === "string" ? JSON.parse(v) : v);

// biome-ignore lint/suspicious/noExplicitAny: driver rows are untyped
type Row = Record<string, any>;

function toApp(r: Row): GatewayApp {
  const app: GatewayApp = {
    name: r.name,
    owner: r.owner,
    namespace: r.namespace,
    provider: r.provider,
    style: r.style,
    target: json(r.target) as GatewayApp["target"],
    state: r.state,
    createdAt: iso(r.created_at),
  };
  if (r.consumer !== null && r.consumer !== undefined) app.consumer = r.consumer;
  if (r.default_project !== null && r.default_project !== undefined) app.defaultProject = r.default_project;
  if (r.models !== null) app.models = json(r.models) as string[];
  if (r.daily_tokens !== null) app.dailyTokens = Number(r.daily_tokens);
  if (r.reserve_percent !== null) app.reservePercent = Number(r.reserve_percent);
  const last = isoOpt(r.last_used_at);
  if (last !== undefined) app.lastUsedAt = last;
  return app;
}

function toBinding(r: Row): BrowserBinding {
  const b: BrowserBinding = {
    name: r.name,
    target: json(r.target) as BrowserBinding["target"],
    profileLabel: r.profile_label,
    state: r.state,
    createdAt: iso(r.created_at),
  };
  const seen = isoOpt(r.last_seen_at);
  if (seen !== undefined) b.lastSeenAt = seen;
  return b;
}

function toDeviceBinding(r: Row): DeviceBinding {
  const b: DeviceBinding = {
    name: r.name,
    label: r.label,
    tokenPrefix: r.token_prefix,
    tokenHash: r.token_hash,
    apps: json(r.apps) as string[],
    state: r.state,
    createdAt: iso(r.created_at),
  };
  const seen = isoOpt(r.last_seen_at);
  if (seen !== undefined) b.lastSeenAt = seen;
  return b;
}

function toDevicePairing(r: Row): DevicePairing {
  const p: DevicePairing = {
    id: r.id,
    label: r.label,
    devicePub: r.device_pub,
    nonce: r.nonce,
    createdAt: iso(r.created_at),
    expiresAt: iso(r.expires_at),
    pollSecretHash: r.poll_secret_hash,
  };
  if (r.approved_binding !== null) p.approvedBinding = r.approved_binding;
  if (r.sealed !== null) p.sealed = r.sealed;
  return p;
}

/** NOTIFY channel carrying the name of an app that changed, so other replicas re-read it at once. */
const APPS_CHANNEL = "gateway_apps_changed";

export interface PgGatewayStoreOptions {
  /** "auto" (default) reads wide usage ranges from the gateway_usage_15m rollup when it exists. "off" always reads the raw ledger. */
  usageRollup?: "auto" | "off";
  /** The process-wide pool. The store then never closes it. Without it, the store opens and owns its own pool. */
  sql?: SQL;
  /** The process-wide LISTEN connection. Without it, app-change notices use the store's own pool. */
  listener?: PgListener;
}

/** How long a missing or failing rollup is left alone before the next check. */
const ROLLUP_RECHECK_MS = 60_000;

function usageRowToDb(r: UsageRow) {
  return {
    ts: r.ts,
    app: r.app,
    provider: r.provider,
    identity: r.identity,
    model: r.model ?? null,
    thought_level: r.thoughtLevel ?? null,
    input_tokens: r.inputTokens,
    output_tokens: r.outputTokens,
    reasoning_tokens: r.reasoningTokens ?? null,
    cache_read_tokens: r.cacheReadTokens,
    cache_write_tokens: r.cacheWriteTokens,
    cache_write_1h_tokens: r.cacheWrite1hTokens ?? 0,
    est_cost_usd: r.estCostUsd ?? null,
    status: r.status,
    http_status: r.httpStatus,
    latency_ms: r.latencyMs,
    streamed: r.streamed,
    session_key: r.sessionKey ?? null,
    client: r.client ?? null,
    project: r.project ?? null,
    ttfb_ms: r.ttfbMs ?? null,
    stop_reason: r.stopReason ?? null,
    tool_calls: r.toolCalls ?? null,
    tool_names: r.toolNames && r.toolNames.length > 0 ? JSON.stringify(r.toolNames) : null,
    tool_errors: r.toolErrors ?? null,
    route_kind: r.routeKind ?? null,
    requested_model: r.requestedModel ?? null,
    attempt_number: r.attempt ?? null,
    attempt_key: r.attemptKey ?? null,
  };
}

/** Collects distinct valid live explicit project labels from a usage batch, keeping the latest `ts` per label. */
export function collectExplicitProjectLabels(rows: readonly UsageRow[]): Array<{ project: string; last_seen_at: string }> {
  const byProject = new Map<string, { lastSeenMs: number; iso: string }>();
  for (const row of rows) {
    if (row.app === HISTORICAL_INGEST_APP) continue;
    if ("historicalKey" in row && row.historicalKey) continue;
    const trimmed = row.project?.trim();
    if (!trimmed) continue;
    const project = validProjectLabel(trimmed);
    if (project === undefined) continue;
    const ms = Date.parse(row.ts);
    const prev = byProject.get(project);
    if (prev === undefined || (Number.isFinite(ms) ? ms > prev.lastSeenMs : row.ts > prev.iso)) {
      byProject.set(project, { lastSeenMs: Number.isFinite(ms) ? ms : -Infinity, iso: row.ts });
    }
  }
  return [...byProject.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([project, v]) => ({ project, last_seen_at: v.iso }));
}

async function upsertExplicitProjectLabels(handle: SQL | TransactionSQL, rows: readonly UsageRow[]): Promise<void> {
  const labelRows = collectExplicitProjectLabels(rows);
  if (labelRows.length === 0) return;
  for (let i = 0; i < labelRows.length; i += 2000) {
    const slice = labelRows.slice(i, i + 2000);
    await handle`
      INSERT INTO gateway_explicit_project_labels ${handle(slice)}
      ON CONFLICT (project) DO UPDATE
        SET last_seen_at = GREATEST(gateway_explicit_project_labels.last_seen_at, EXCLUDED.last_seen_at)`;
  }
}

export class PgGatewayStore implements GatewayStore {
  private readonly sql: SQL;
  private readonly ownsSql: boolean;
  private readonly listener: PgListener | undefined;
  private readonly rollupMode: "auto" | "off";
  private rollupReady = false;
  private rollupRetryAt = 0;
  private lastConcurrencyPruneMs = 0;

  constructor(url: string, opts: PgGatewayStoreOptions = {}) {
    this.ownsSql = !opts.sql;
    this.sql = opts.sql ?? new SQL(url, pgPoolOptions());
    this.listener = opts.listener;
    this.rollupMode = opts.usageRollup ?? "auto";
  }

  /** True when usage reads use the rollup: the mode is "auto" and gateway_usage_15m exists. A success is cached. */
  async usesUsageRollup(): Promise<boolean> {
    if (this.rollupMode === "off") return false;
    if (this.rollupReady) return true;
    if (Date.now() < this.rollupRetryAt) return false;
    try {
      const rows = await this.sql`SELECT to_regclass('gateway_usage_15m') IS NOT NULL AS present`;
      this.rollupReady = rows[0]?.present === true;
    } catch {
      this.rollupReady = false;
    }
    if (!this.rollupReady) this.rollupRetryAt = Date.now() + ROLLUP_RECHECK_MS;
    return this.rollupReady;
  }

  /** Runs a rollup read. Returns undefined when the rollup cannot serve the range, so the caller reads the raw ledger. */
  private async viaRollup<T>(since: Date, until: Date | undefined, read: (plan: NonNullable<ReturnType<typeof planRollupRange>>) => Promise<T>): Promise<T | undefined> {
    const plan = planRollupRange(since, until);
    if (!plan || !(await this.usesUsageRollup())) return undefined;
    try {
      return await read(plan);
    } catch (err) {
      console.warn(`gateway: usage rollup read failed, reading the raw ledger (${errorTag(err)})`);
      this.rollupReady = false;
      this.rollupRetryAt = Date.now() + ROLLUP_RECHECK_MS;
      return undefined;
    }
  }

  /** Closes the store's own pool. A shared pool stays open. */
  async close(): Promise<void> {
    if (this.ownsSql) await this.sql.close();
  }

  async getApp(name: string): Promise<GatewayApp | undefined> {
    const rows = await this.sql`SELECT * FROM gateway_apps WHERE name = ${name}`;
    return rows[0] ? toApp(rows[0]) : undefined;
  }

  async listApps(): Promise<GatewayApp[]> {
    const rows = await this.sql`SELECT * FROM gateway_apps ORDER BY name`;
    return rows.map(toApp);
  }

  /** Tells the other replicas an app changed. Best effort: the periodic refresh is the fallback. */
  private async notifyApp(name: string): Promise<void> {
    await this.sql`SELECT pg_notify(${APPS_CHANNEL}, ${name})`.catch(() => undefined);
  }

  /** Calls `onApp` for every app-change NOTIFY. Resolves once listening; returns an unlisten function. */
  async listenAppChanges(onApp: (name: string) => void): Promise<() => Promise<void>> {
    if (this.listener) return this.listener.listen(APPS_CHANNEL, onApp);
    // biome-ignore lint/suspicious/noExplicitAny: Bun's SQL listen is not in the published types yet
    const handle: any = await (this.sql as any).listen(APPS_CHANNEL, (payload: string) => onApp(payload));
    return async () => {
      await Promise.resolve(handle?.unlisten?.()).catch(() => undefined);
    };
  }

  /** A control notice on the app-change channel; unlike a write notice it throws, so a failed probe shows. */
  async pingAppChanges(payload: string): Promise<void> {
    await this.sql`SELECT pg_notify(${APPS_CHANNEL}, ${payload})`;
  }

  async putApp(a: GatewayApp): Promise<void> {
    const models = a.models === undefined ? null : JSON.stringify(a.models);
    const nextDefaultProject = a.defaultProject ?? null;
    // The WHERE keeps a revoked row untouched: a revoked app is final, whatever a stale replica sends.
    await this.sql.begin(async (tx) => {
      const prev = await tx`SELECT default_project FROM gateway_apps WHERE name = ${a.name} FOR UPDATE`;
      const prevDefaultProject: string | null = prev[0]?.default_project ?? null;
      const rows = await tx`
        INSERT INTO gateway_apps
          (name, owner, namespace, provider, style, target, models, daily_tokens, reserve_percent, state, consumer, default_project, created_at, last_used_at)
        VALUES
          (${a.name}, ${a.owner}, ${a.namespace}, ${a.provider}, ${a.style}, ${JSON.stringify(a.target)}::jsonb,
           ${models}::jsonb, ${a.dailyTokens ?? null}, ${a.reservePercent ?? null}, ${a.state}, ${a.consumer ?? null}, ${nextDefaultProject},
           ${a.createdAt}::timestamptz, ${a.lastUsedAt ?? null}::timestamptz)
        ON CONFLICT (name) DO UPDATE SET
          owner = EXCLUDED.owner, namespace = EXCLUDED.namespace, provider = EXCLUDED.provider,
          style = EXCLUDED.style, target = EXCLUDED.target, models = EXCLUDED.models,
          daily_tokens = EXCLUDED.daily_tokens, reserve_percent = EXCLUDED.reserve_percent,
          state = EXCLUDED.state, consumer = COALESCE(EXCLUDED.consumer, gateway_apps.consumer),
          default_project = EXCLUDED.default_project, created_at = EXCLUDED.created_at, last_used_at = EXCLUDED.last_used_at
        WHERE gateway_apps.state <> 'revoked'
        RETURNING name`;
      if (rows.length === 0) throw new AppRevokedError(a.name);
      if (prevDefaultProject !== nextDefaultProject) {
        await tx`
          UPDATE gateway_usage_projects_state s
          SET rolled_through = LEAST(
                s.rolled_through,
                COALESCE(
                  (SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage WHERE app = ${a.name}),
                  s.rolled_through
                )
              ),
              complete = false
          WHERE EXISTS (SELECT 1 FROM gateway_usage WHERE app = ${a.name})`;
      }
    });
    await this.notifyApp(a.name);
  }

  async setAppDefaultProject(name: string, defaultProject: string | null): Promise<boolean> {
    const found = await this.sql.begin(async (tx) => {
      const prev = await tx`SELECT default_project FROM gateway_apps WHERE name = ${name} FOR UPDATE`;
      if (prev.length === 0) return false;
      const prevDefaultProject: string | null = prev[0]?.default_project ?? null;
      // Only default_project: `state` is never touched, so a revoked app stays revoked.
      await tx`UPDATE gateway_apps SET default_project = ${defaultProject} WHERE name = ${name}`;
      if (prevDefaultProject !== defaultProject) {
        await tx`
          UPDATE gateway_usage_projects_state s
          SET rolled_through = LEAST(
                s.rolled_through,
                COALESCE(
                  (SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage WHERE app = ${name}),
                  s.rolled_through
                )
              ),
              complete = false
          WHERE EXISTS (SELECT 1 FROM gateway_usage WHERE app = ${name})`;
      }
      return true;
    });
    if (found) await this.notifyApp(name);
    return found;
  }

  async createApp(a: GatewayApp): Promise<boolean> {
    const models = a.models === undefined ? null : JSON.stringify(a.models);
    // DO NOTHING: of two replicas that insert the same name at once, exactly one row is written and one caller sees true.
    const rows = await this.sql`
      INSERT INTO gateway_apps
        (name, owner, namespace, provider, style, target, models, daily_tokens, reserve_percent, state, consumer, default_project, created_at, last_used_at)
      VALUES
        (${a.name}, ${a.owner}, ${a.namespace}, ${a.provider}, ${a.style}, ${JSON.stringify(a.target)}::jsonb,
         ${models}::jsonb, ${a.dailyTokens ?? null}, ${a.reservePercent ?? null}, ${a.state}, ${a.consumer ?? null}, ${a.defaultProject ?? null},
         ${a.createdAt}::timestamptz, ${a.lastUsedAt ?? null}::timestamptz)
      ON CONFLICT (name) DO NOTHING
      RETURNING name`;
    if (rows.length === 0) return false;
    await this.notifyApp(a.name);
    return true;
  }

  async addToken(t: TokenRecord): Promise<void> {
    // FOR SHARE blocks a concurrent revoke until this insert commits, so the revoke then expires the new token too.
    const rows = await this.sql`
      INSERT INTO gateway_tokens (app, prefix, hash, created_at, expires_at, device)
      SELECT name, ${t.prefix}::text, ${t.hash}::text, ${t.createdAt}::timestamptz, ${t.expiresAt ?? null}::timestamptz, ${t.device ?? null}::text
      FROM gateway_apps WHERE name = ${t.app} AND state = 'active' FOR SHARE OF gateway_apps
      RETURNING id`;
    if (rows.length === 0) throw new AppRevokedError(t.app);
    await this.notifyApp(t.app);
  }

  async tokensFor(app: string): Promise<TokenRecord[]> {
    const rows = await this.sql`SELECT * FROM gateway_tokens WHERE app = ${app} ORDER BY id`;
    return rows.map((r: Row) => {
      const rec: TokenRecord = { app: r.app, prefix: r.prefix, hash: r.hash, createdAt: iso(r.created_at) };
      const exp = isoOpt(r.expires_at);
      if (exp !== undefined) rec.expiresAt = exp;
      if (r.device !== null && r.device !== undefined) rec.device = r.device;
      return rec;
    });
  }

  async expireTokens(app: string, at: string): Promise<void> {
    await this.sql`
      UPDATE gateway_tokens SET expires_at = ${at}::timestamptz
      WHERE app = ${app} AND expires_at IS NULL`;
    await this.notifyApp(app);
  }

  async capMarkedTokens(app: string, mark: string, at: string): Promise<void> {
    await this.sql`
      UPDATE gateway_tokens SET expires_at = ${at}::timestamptz
      WHERE app = ${app} AND starts_with(prefix, ${mark}::text) AND (expires_at IS NULL OR expires_at > ${at}::timestamptz)`;
    await this.notifyApp(app);
  }

  async pruneMarkedTokens(app: string, mark: string, before: string): Promise<void> {
    await this.sql`
      DELETE FROM gateway_tokens
      WHERE app = ${app} AND starts_with(prefix, ${mark}::text) AND expires_at IS NOT NULL AND expires_at < ${before}::timestamptz`;
    await this.notifyApp(app);
  }

  async capDeviceTokens(filter: { app?: string; device?: string }, at: string): Promise<void> {
    const rows = await this.sql`
      UPDATE gateway_tokens SET expires_at = ${at}::timestamptz
      WHERE device IS NOT NULL AND (${filter.app ?? null}::text IS NULL OR app = ${filter.app ?? null}::text)
        AND (${filter.device ?? null}::text IS NULL OR device = ${filter.device ?? null}::text)
        AND (expires_at IS NULL OR expires_at > ${at}::timestamptz)
      RETURNING app`;
    for (const app of new Set<string>(rows.map((r: Row) => r.app))) await this.notifyApp(app);
  }

  async pruneDeviceTokens(app: string, before: string): Promise<void> {
    await this.sql`
      DELETE FROM gateway_tokens
      WHERE app = ${app} AND device IS NOT NULL AND expires_at IS NOT NULL AND expires_at < ${before}::timestamptz`;
    await this.notifyApp(app);
  }

  async revokeApp(name: string): Promise<void> {
    await this.sql.begin(async (tx) => {
      await tx`UPDATE gateway_apps SET state = 'revoked' WHERE name = ${name}`;
      await tx`
        UPDATE gateway_tokens SET expires_at = now()
        WHERE app = ${name} AND (expires_at IS NULL OR expires_at > now())`;
    });
    await this.notifyApp(name);
  }

  async appendUsage(rows: UsageRow[]): Promise<void> {
    if (rows.length === 0) return;
    const values = rows.map(usageRowToDb);
    // Keep the ledger insert and explicit project label upsert atomic so a transient label upsert
    // error rolls back the batch instead of causing LedgerBuffer retries to duplicate usage rows.
    await this.sql.begin(async (tx) => {
      // The wire protocol allows 65535 parameters per query: a row has about 24 columns, so insert in slices of 2000 rows.
      for (let i = 0; i < values.length; i += 2000) {
        await tx`INSERT INTO gateway_usage ${tx(values.slice(i, i + 2000))}`;
      }
      await upsertExplicitProjectLabels(tx, rows);
    });
  }

  async ingestAgyTelemetry(entries: readonly AgyTelemetryStoreEntry[]): Promise<AgyTelemetryIngestResult> {
    if (entries.length === 0) return { accepted: 0, duplicates: 0, acceptedKeys: [] };
    // Deduplicate within the incoming batch first; duplicates inside the same batch count as duplicates.
    const unique: AgyTelemetryStoreEntry[] = [];
    const seen = new Set<string>();
    let duplicates = 0;
    for (const entry of entries) {
      if (seen.has(entry.eventKey)) {
        duplicates += 1;
        continue;
      }
      seen.add(entry.eventKey);
      unique.push(entry);
    }

    const acceptedKeys = await this.sql.begin(async (tx) => {
      const dedupRows = unique.map((e) => ({
        event_key: e.eventKey,
        identity: e.identity,
        session_id: e.sessionId,
        invocation_id: e.invocationId,
      }));
      const inserted = await tx`
        INSERT INTO gateway_agy_telemetry_events ${tx(dedupRows)}
        ON CONFLICT (event_key) DO NOTHING
        RETURNING event_key`;
      const claimed = new Set<string>(inserted.map((r: Row) => String(r.event_key)));
      if (claimed.size === 0) return [] as string[];
      const claimedEntries = unique.filter((e) => claimed.has(e.eventKey));
      const usageValues = claimedEntries.map((e) => usageRowToDb(e.row));
      for (let i = 0; i < usageValues.length; i += 2000) {
        await tx`INSERT INTO gateway_usage ${tx(usageValues.slice(i, i + 2000))}`;
      }
      await upsertExplicitProjectLabels(tx, claimedEntries.map((e) => e.row));
      return claimedEntries.map((e) => e.eventKey);
    });

    duplicates += unique.length - acceptedKeys.length;
    return { accepted: acceptedKeys.length, duplicates, acceptedKeys };
  }

  async usageBySession(since: Date, until?: Date, filter: SessionUsageFilter = {}): Promise<SessionIdentityUsageRow[]> {
    const to = until ? until.toISOString() : null;
    const keys = filter.sessionKeys && filter.sessionKeys.length > 0 ? filter.sessionKeys : null;
    const prefix = filter.sessionPrefix ? filter.sessionPrefix : null;
    const from = since.toISOString();
    // ONE scan of the ledger window, grouped to the model level, so no pool connection is held over several reads and no row can land
    // between two reads (served, priced-at-read and failed figures all come from the same rows). starts_with is a plain prefix test,
    // so a prefix never acts as a pattern. The model level is folded away in JS below.
    const rows = await this.sql`
      SELECT session_key, provider, app, identity, model,
        max(client) FILTER (WHERE status = 'ok') AS client,
        COUNT(*) FILTER (WHERE status = 'ok') AS turns,
        COUNT(*) FILTER (WHERE status <> 'ok') AS failed,
        COALESCE(SUM(input_tokens) FILTER (WHERE status = 'ok'), 0) AS input_tokens,
        COALESCE(SUM(output_tokens) FILTER (WHERE status = 'ok'), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens) FILTER (WHERE status = 'ok'), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens) FILTER (WHERE status = 'ok'), 0) AS cache_write_tokens,
        COALESCE(SUM(est_cost_usd) FILTER (WHERE status = 'ok'), 0) AS est_cost_usd,
        COALESCE(SUM(tool_calls) FILTER (WHERE status = 'ok'), 0) AS tool_calls,
        COALESCE(SUM(tool_errors) FILTER (WHERE status = 'ok'), 0) AS tool_errors,
        COALESCE(SUM(input_tokens) FILTER (WHERE status = 'ok' AND est_cost_usd IS NULL), 0) AS null_input_tokens,
        COALESCE(SUM(output_tokens) FILTER (WHERE status = 'ok' AND est_cost_usd IS NULL), 0) AS null_output_tokens,
        COALESCE(SUM(cache_read_tokens) FILTER (WHERE status = 'ok' AND est_cost_usd IS NULL), 0) AS null_cache_read_tokens,
        COALESCE(SUM(cache_write_tokens) FILTER (WHERE status = 'ok' AND est_cost_usd IS NULL), 0) AS null_cache_write_tokens,
        COUNT(*) FILTER (WHERE status = 'ok' AND est_cost_usd IS NULL AND input_tokens + output_tokens + cache_read_tokens + cache_write_tokens > 0) AS null_requests,
        MIN(ts) FILTER (WHERE status = 'ok') AS first_ts,
        MAX(ts) FILTER (WHERE status = 'ok') AS last_ts,
        MIN(ts) AS first_any_ts,
        MAX(ts) AS last_any_ts,
        (ARRAY_AGG(project ORDER BY ts DESC) FILTER (WHERE status = 'ok' AND COALESCE(trim(project), '') <> ''))[1] AS project,
        (ARRAY_AGG(project ORDER BY ts DESC) FILTER (WHERE COALESCE(trim(project), '') <> ''))[1] AS any_project
      FROM gateway_usage
      WHERE ts >= ${from}::timestamptz AND (${to}::timestamptz IS NULL OR ts < ${to}::timestamptz)
        AND app <> ${HISTORICAL_INGEST_APP}
        AND session_key IS NOT NULL AND identity <> '-'
        AND (route_kind IS NULL OR route_kind = 'model')
        AND (${filter.provider ?? null}::text IS NULL OR provider = ${filter.provider ?? null}::text)
        AND (${filter.app ?? null}::text IS NULL OR app = ${filter.app ?? null}::text)
        AND (${keys}::text[] IS NULL OR session_key = ANY(${keys}::text[]))
        AND (${prefix}::text IS NULL OR starts_with(session_key, ${prefix}::text))
      GROUP BY session_key, provider, app, identity, model`;
    const by = new Map<string, SessionIdentityUsageRow>();
    const models = new Map<string, Set<string>>();
    // Times of the requests of any status, per group: they date a group with failed requests only.
    const anyTs = new Map<string, { first: string; last: string }>();
    const projectAt = new Map<string, number>();
    const anyProject = new Map<string, { project: string; at: number }>();
    for (const r of rows as Row[]) {
      const key = `${String(r.session_key)}\u0000${String(r.provider)}\u0000${String(r.app)}\u0000${String(r.identity)}`;
      let a = by.get(key);
      if (!a) {
        a = { sessionKey: String(r.session_key), provider: String(r.provider), app: String(r.app), client: null, identity: String(r.identity), turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, failedRequests: 0, toolCalls: 0, toolErrors: 0, models: [], firstTs: "", lastTs: "" };
        by.set(key, a);
        models.set(key, new Set());
      }
      a.failedRequests += Number(r.failed);
      const anyFirst = iso(r.first_any_ts);
      const anyLast = iso(r.last_any_ts);
      const anyLastMs = Date.parse(anyLast);
      const any = anyTs.get(key);
      if (!any) anyTs.set(key, { first: anyFirst, last: anyLast });
      else {
        if (Date.parse(anyFirst) < Date.parse(any.first)) any.first = anyFirst;
        if (anyLastMs > Date.parse(any.last)) any.last = anyLast;
      }
      if (r.any_project !== null && r.any_project !== undefined && String(r.any_project).trim() !== "") {
        const curAny = anyProject.get(key);
        if (!curAny || anyLastMs >= curAny.at) anyProject.set(key, { project: String(r.any_project).trim(), at: anyLastMs });
      }
      const turns = Number(r.turns);
      if (turns === 0) continue;
      const last = iso(r.last_ts);
      const lastMs = Date.parse(last);
      if (r.project !== null && r.project !== undefined && String(r.project).trim() !== "" && lastMs >= (projectAt.get(key) ?? -Infinity)) {
        a.project = String(r.project).trim();
        projectAt.set(key, lastMs);
      }
      a.turns += turns;
      a.inputTokens += Number(r.input_tokens);
      a.outputTokens += Number(r.output_tokens);
      a.cacheReadTokens += Number(r.cache_read_tokens);
      a.cacheWriteTokens += Number(r.cache_write_tokens);
      a.estCostUsd += Number(r.est_cost_usd);
      a.toolCalls += Number(r.tool_calls);
      a.toolErrors += Number(r.tool_errors);
      if (r.model !== null && r.model !== undefined && String(r.model) !== "") models.get(key)!.add(String(r.model));
      if (r.client != null && (a.client === null || String(r.client) > a.client)) a.client = String(r.client);
      const first = iso(r.first_ts);
      if (a.firstTs === "" || Date.parse(first) < Date.parse(a.firstTs)) a.firstTs = first;
      if (a.lastTs === "" || lastMs > Date.parse(a.lastTs)) a.lastTs = last;
      // Served rows stored without a cost are priced from tokens and model at read time, like usageByModel does.
      const priced = priceNullCostGroup({
        provider: String(r.provider) as GatewayProvider,
        identity: String(r.identity),
        app: String(r.app),
        model: r.model === null || r.model === undefined ? null : String(r.model),
        inputTokens: Number(r.null_input_tokens),
        outputTokens: Number(r.null_output_tokens),
        cacheReadTokens: Number(r.null_cache_read_tokens),
        cacheWriteTokens: Number(r.null_cache_write_tokens),
        requests: Number(r.null_requests),
      });
      a.estCostUsd += priced.cost;
      a.unpricedRequests += priced.unpriced;
    }
    // A group with no served request is not listed: it has no cost or tokens to show. Failures count only inside a listed group,
    // unless the caller asks for the groups with failures only (then they come with `turns` 0 and the times of their failed requests).
    const cmp = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);
    const out: SessionIdentityUsageRow[] = [];
    for (const [key, a] of by) {
      if (a.turns === 0) {
        if (!filter.includeFailedOnly || a.failedRequests === 0) continue;
        const any = anyTs.get(key)!;
        a.firstTs = any.first;
        a.lastTs = any.last;
        const proj = anyProject.get(key);
        if (proj) a.project = proj.project;
      }
      a.models = [...models.get(key)!].sort();
      out.push(a);
    }
    return out.sort((x, y) => cmp(x.sessionKey, y.sessionKey) || cmp(x.provider, y.provider) || cmp(x.app, y.app) || cmp(x.identity, y.identity));
  }

  async lastPromptTokens(app: string, sessionKey: string, model: string, since: Date): Promise<number | undefined> {
    // One bounded read on the transaction pool. No index on session_key: the ts bound (chunk exclusion) and the app filter narrow it.
    const rows = await this.sql`
      SELECT input_tokens + cache_read_tokens AS prompt_tokens
      FROM gateway_usage
      WHERE ts >= ${since.toISOString()}::timestamptz AND app = ${app} AND session_key = ${sessionKey}
        AND status = 'ok' AND (route_kind IS NULL OR route_kind = 'model')
        AND (model = ${model} OR requested_model = ${model})
      ORDER BY ts DESC LIMIT 1`;
    return rows[0] ? Number(rows[0].prompt_tokens) : undefined;
  }

  async usageSince(app: string, since: Date): Promise<number> {
    const rows = await this.sql`
      SELECT COALESCE(SUM(input_tokens + output_tokens + cache_write_tokens), 0) AS total
      FROM gateway_usage WHERE app = ${app} AND ts >= ${since.toISOString()}::timestamptz`;
    return Number(rows[0]?.total ?? 0);
  }

  async usageTotalsSince(since: Date): Promise<Map<string, number>> {
    const rows = await this.sql`
      SELECT app, COALESCE(SUM(input_tokens + output_tokens + cache_write_tokens), 0) AS total
      FROM gateway_usage WHERE ts >= ${since.toISOString()}::timestamptz AND app <> ${HISTORICAL_INGEST_APP} GROUP BY app`;
    return new Map(rows.map((r: { app: unknown; total: unknown }) => [String(r.app), Number(r.total ?? 0)]));
  }

  async lastUsedSince(since: Date): Promise<Map<string, string>> {
    const rows = await this.sql`
      SELECT app, max(ts) AS last FROM gateway_usage WHERE ts >= ${since.toISOString()}::timestamptz AND app <> ${HISTORICAL_INGEST_APP} GROUP BY app`;
    return new Map(rows.map((r: { app: unknown; last: unknown }) => [String(r.app), new Date(r.last as string | Date).toISOString()]));
  }

  bumpSideCount(app: string, day: string, signal?: AbortSignal): Promise<number> {
    return bumpSideCountOn(this.sql as unknown as SqlTag, app, day, signal);
  }

  async usageByIdentity(since: Date, until?: Date): Promise<IdentityUsageRow[]> {
    const viaRollup = await this.viaRollup(since, until, async (plan) => {
      const q = rollupAggregateSql(rollupSource(plan), "provider, identity, app, model", "provider, identity, app, model");
      // One row per model, in (provider, identity, app) order, so each (provider, identity, app) group is contiguous.
      const rows = (await this.sql.unsafe(q.text, q.params)) as Record<string, unknown>[];
      const out = new Map<string, IdentityUsageRow>();
      for (const r of rows) {
        const k = `${String(r.provider)}\u0000${String(r.identity)}\u0000${String(r.app)}`;
        let row = out.get(k);
        if (!row) {
          row = {
            provider: String(r.provider),
            identity: String(r.identity),
            app: String(r.app),
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            estCostUsd: 0,
            unpricedRequests: 0,
            requests: 0,
          };
          out.set(k, row);
        }
        row.inputTokens += Number(r.input_tokens);
        row.outputTokens += Number(r.output_tokens);
        row.cacheReadTokens += Number(r.cache_read_tokens);
        row.cacheWriteTokens += Number(r.cache_write_tokens);
        row.requests += Number(r.requests);
        row.estCostUsd += Number(r.est_cost_usd);
        if (Number(r.n_requests) > 0) {
          const priced = priceNullCostGroup({
            provider: String(r.provider) as GatewayProvider,
            identity: String(r.identity),
            app: String(r.app),
            model: r.model === null || r.model === undefined ? null : String(r.model),
            inputTokens: Number(r.n_input),
            outputTokens: Number(r.n_output),
            cacheReadTokens: Number(r.n_cache_read),
            cacheWriteTokens: Number(r.n_cache_write),
            requests: Number(r.n_requests),
          });
          row.estCostUsd += priced.cost;
          row.unpricedRequests += priced.unpriced;
        }
      }
      return [...out.values()];
    });
    return viaRollup ?? this.usageByIdentityRaw(since, until);
  }

  private async usageByIdentityRaw(since: Date, until?: Date): Promise<IdentityUsageRow[]> {
    const to = until ? until.toISOString() : null;
    const rows = await this.sql`
      SELECT provider, identity, app,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(est_cost_usd), 0) AS est_cost_usd,
        0 AS unpriced,
        COUNT(*) AS requests
      FROM gateway_usage WHERE ts >= ${since.toISOString()}::timestamptz AND (${to}::timestamptz IS NULL OR ts < ${to}::timestamptz) AND app <> ${HISTORICAL_INGEST_APP}
      GROUP BY provider, identity, app ORDER BY provider, identity, app`;
    // Rows stored without a cost are priced from tokens and model at read time.
    const nulls = await this.sql`
      SELECT provider, identity, app, model,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COUNT(*) AS requests
      FROM gateway_usage WHERE est_cost_usd IS NULL AND ts >= ${since.toISOString()}::timestamptz AND (${to}::timestamptz IS NULL OR ts < ${to}::timestamptz) AND app <> ${HISTORICAL_INGEST_APP}
      GROUP BY provider, identity, app, model`;
    const extra = new Map<string, { cost: number; unpriced: number }>();
    for (const n of nulls as Record<string, unknown>[]) {
      const priced = priceNullCostGroup({
        provider: String(n.provider) as GatewayProvider,
        identity: String(n.identity),
        app: String(n.app),
        model: n.model === null || n.model === undefined ? null : String(n.model),
        inputTokens: Number(n.input_tokens),
        outputTokens: Number(n.output_tokens),
        cacheReadTokens: Number(n.cache_read_tokens),
        cacheWriteTokens: Number(n.cache_write_tokens),
        requests: Number(n.requests),
      });
      const k = `${String(n.provider)}\u0000${String(n.identity)}\u0000${String(n.app)}`;
      const e = extra.get(k) ?? { cost: 0, unpriced: 0 };
      e.cost += priced.cost;
      e.unpriced += priced.unpriced;
      extra.set(k, e);
    }
    return rows.map((r: Record<string, unknown>) => ({
      provider: String(r.provider),
      identity: String(r.identity),
      app: String(r.app),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheWriteTokens: Number(r.cache_write_tokens),
      estCostUsd: Number(r.est_cost_usd) + (extra.get(`${String(r.provider)}\u0000${String(r.identity)}\u0000${String(r.app)}`)?.cost ?? 0),
      unpricedRequests: extra.get(`${String(r.provider)}\u0000${String(r.identity)}\u0000${String(r.app)}`)?.unpriced ?? 0,
      requests: Number(r.requests),
    }));
  }

  async usageByModel(since: Date, until?: Date, opts?: { byRouteKind?: boolean }): Promise<ModelUsageRow[]> {
    if (opts?.byRouteKind) return this.usageByModelRaw(since, until, true);
    const viaRollup = await this.viaRollup(since, until, async (plan) => {
      const q = rollupAggregateSql(rollupSource(plan), "provider, identity, app, model", "provider, identity, app, model");
      const rows = (await this.sql.unsafe(q.text, q.params)) as Record<string, unknown>[];
      return rows.map((r): ModelUsageRow => {
        const priced = Number(r.n_requests) > 0
          ? priceNullCostGroup({
              provider: String(r.provider) as GatewayProvider,
              identity: String(r.identity),
              app: String(r.app),
              model: r.model === null || r.model === undefined ? null : String(r.model),
              inputTokens: Number(r.n_input),
              outputTokens: Number(r.n_output),
              cacheReadTokens: Number(r.n_cache_read),
              cacheWriteTokens: Number(r.n_cache_write),
              requests: Number(r.n_requests),
            })
          : { cost: 0, unpriced: 0 };
        return {
          provider: String(r.provider),
          identity: String(r.identity),
          app: String(r.app),
          model: r.model === null || r.model === undefined ? null : String(r.model),
          inputTokens: Number(r.input_tokens),
          outputTokens: Number(r.output_tokens),
          cacheReadTokens: Number(r.cache_read_tokens),
          cacheWriteTokens: Number(r.cache_write_tokens),
          estCostUsd: Number(r.est_cost_usd) + priced.cost,
          unpricedRequests: priced.unpriced,
          requests: Number(r.requests),
          firstTs: iso(r.first_ts),
          lastTs: iso(r.last_ts),
        };
      });
    });
    return viaRollup ?? this.usageByModelRaw(since, until, false);
  }

  private async usageByModelRaw(since: Date, until: Date | undefined, byRouteKind: boolean): Promise<ModelUsageRow[]> {
    const to = until ? until.toISOString() : null;
    const rows = byRouteKind
      ? await this.sql`
          SELECT provider, identity, app, model, route_kind,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
            COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
            COALESCE(SUM(est_cost_usd), 0) AS est_cost_usd,
            0 AS unpriced,
            COUNT(*) AS requests,
            MIN(ts) AS first_ts,
            MAX(ts) AS last_ts
          FROM gateway_usage WHERE ts >= ${since.toISOString()}::timestamptz AND (${to}::timestamptz IS NULL OR ts < ${to}::timestamptz) AND app <> ${HISTORICAL_INGEST_APP}
          GROUP BY provider, identity, app, model, route_kind ORDER BY provider, identity, app, model, route_kind`
      : await this.sql`
          SELECT provider, identity, app, model,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
            COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
            COALESCE(SUM(est_cost_usd), 0) AS est_cost_usd,
            0 AS unpriced,
            COUNT(*) AS requests,
            MIN(ts) AS first_ts,
            MAX(ts) AS last_ts
          FROM gateway_usage WHERE ts >= ${since.toISOString()}::timestamptz AND (${to}::timestamptz IS NULL OR ts < ${to}::timestamptz) AND app <> ${HISTORICAL_INGEST_APP}
          GROUP BY provider, identity, app, model ORDER BY provider, identity, app, model`;
    // Rows stored without a cost are priced from tokens and model at read time.
    const nulls = byRouteKind
      ? await this.sql`
          SELECT provider, identity, app, model, route_kind,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
            COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
            COUNT(*) AS requests
          FROM gateway_usage WHERE est_cost_usd IS NULL AND ts >= ${since.toISOString()}::timestamptz AND (${to}::timestamptz IS NULL OR ts < ${to}::timestamptz) AND app <> ${HISTORICAL_INGEST_APP}
          GROUP BY provider, identity, app, model, route_kind`
      : await this.sql`
          SELECT provider, identity, app, model,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
            COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
            COUNT(*) AS requests
          FROM gateway_usage WHERE est_cost_usd IS NULL AND ts >= ${since.toISOString()}::timestamptz AND (${to}::timestamptz IS NULL OR ts < ${to}::timestamptz) AND app <> ${HISTORICAL_INGEST_APP}
          GROUP BY provider, identity, app, model`;
    const mkey = (m: unknown): string => (m === null || m === undefined ? "" : String(m));
    const gkey = (r: Record<string, unknown>): string =>
      byRouteKind
        ? `${String(r.provider)}\u0000${String(r.identity)}\u0000${String(r.app)}\u0000${mkey(r.model)}\u0000${mkey(r.route_kind)}`
        : `${String(r.provider)}\u0000${String(r.identity)}\u0000${String(r.app)}\u0000${mkey(r.model)}`;
    const extra = new Map<string, { cost: number; unpriced: number }>();
    for (const n of nulls as Record<string, unknown>[]) {
      const priced = priceNullCostGroup({
        provider: String(n.provider) as GatewayProvider,
        identity: String(n.identity),
        app: String(n.app),
        model: n.model === null || n.model === undefined ? null : String(n.model),
        inputTokens: Number(n.input_tokens),
        outputTokens: Number(n.output_tokens),
        cacheReadTokens: Number(n.cache_read_tokens),
        cacheWriteTokens: Number(n.cache_write_tokens),
        requests: Number(n.requests),
      });
      const e = extra.get(gkey(n)) ?? { cost: 0, unpriced: 0 };
      e.cost += priced.cost;
      e.unpriced += priced.unpriced;
      extra.set(gkey(n), e);
    }
    const toRouteKind = (v: unknown): RouteKind | null =>
      v === "model" || v === "account" || v === "side" ? v : null;
    return rows.map((r: Record<string, unknown>) => ({
      provider: String(r.provider),
      identity: String(r.identity),
      app: String(r.app),
      model: r.model === null || r.model === undefined ? null : String(r.model),
      ...(byRouteKind ? { routeKind: toRouteKind(r.route_kind) } : {}),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheWriteTokens: Number(r.cache_write_tokens),
      estCostUsd: Number(r.est_cost_usd) + (extra.get(gkey(r))?.cost ?? 0),
      unpricedRequests: extra.get(gkey(r))?.unpriced ?? 0,
      requests: Number(r.requests),
      firstTs: iso(r.first_ts),
      lastTs: iso(r.last_ts),
    }));
  }

  async upsertUsageHistory(rows: UsageHistoryRow[]): Promise<void> {
    // One statement per row inside one transaction: a batch lands whole or not at all.
    await this.sql.begin(async (tx) => {
      for (const r of rows) {
        await tx`
          INSERT INTO gateway_usage_history (source, generation, provider, identity, day, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, messages, est_cost_usd, first_day, last_day, zone)
          VALUES (${r.source}, ${r.generation}::timestamptz, ${r.provider}, ${r.identity}, ${r.day}::date, ${r.model}, ${r.inputTokens}, ${r.outputTokens}, ${r.cacheReadTokens}, ${r.cacheWriteTokens}, ${r.messages}, ${r.estCostUsd}, ${r.firstDay}::date, ${r.lastDay}::date, ${r.zone})
          ON CONFLICT (source, generation, provider, identity, (COALESCE(day, 'infinity'::date)), (COALESCE(model, ''))) DO UPDATE SET
            input_tokens = EXCLUDED.input_tokens,
            output_tokens = EXCLUDED.output_tokens,
            cache_read_tokens = EXCLUDED.cache_read_tokens,
            cache_write_tokens = EXCLUDED.cache_write_tokens,
            messages = EXCLUDED.messages,
            est_cost_usd = EXCLUDED.est_cost_usd,
            first_day = EXCLUDED.first_day,
            last_day = EXCLUDED.last_day,
            zone = EXCLUDED.zone,
            imported_at = clock_timestamp()
          WHERE (gateway_usage_history.input_tokens, gateway_usage_history.output_tokens, gateway_usage_history.cache_read_tokens,
            gateway_usage_history.cache_write_tokens, gateway_usage_history.messages, gateway_usage_history.est_cost_usd,
            gateway_usage_history.first_day, gateway_usage_history.last_day, gateway_usage_history.zone)
          IS DISTINCT FROM (EXCLUDED.input_tokens, EXCLUDED.output_tokens, EXCLUDED.cache_read_tokens, EXCLUDED.cache_write_tokens,
            EXCLUDED.messages, EXCLUDED.est_cost_usd, EXCLUDED.first_day, EXCLUDED.last_day, EXCLUDED.zone)`;
      }
    });
  }

  async usageHistory(filter: UsageHistoryFilter = {}): Promise<UsageHistoryStored[]> {
    const generation = filter.generation === undefined || filter.generation === "latest" ? null : new Date(filter.generation).toISOString();
    const rows = await this.sql`
      SELECT source, generation, provider, identity, to_char(day, 'YYYY-MM-DD') AS day, model,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, messages, est_cost_usd,
        to_char(first_day, 'YYYY-MM-DD') AS first_day, to_char(last_day, 'YYYY-MM-DD') AS last_day, zone, imported_at
      FROM gateway_usage_history h
      WHERE (${generation}::timestamptz IS NULL AND h.generation = (SELECT max(m.generation) FROM gateway_usage_history m WHERE m.source = h.source)
             OR h.generation = ${generation}::timestamptz)
        AND (${filter.source ?? null}::text IS NULL OR source = ${filter.source ?? null})
        AND (${filter.provider ?? null}::text IS NULL OR provider = ${filter.provider ?? null})
        AND (${filter.identity ?? null}::text IS NULL OR identity = ${filter.identity ?? null})
      ORDER BY provider, identity, day NULLS FIRST, model NULLS FIRST, source`;
    const opt = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
    return rows.map((r: Record<string, unknown>) => ({
      source: String(r.source),
      generation: iso(r.generation),
      provider: String(r.provider),
      identity: String(r.identity),
      day: opt(r.day),
      model: opt(r.model),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheWriteTokens: Number(r.cache_write_tokens),
      messages: Number(r.messages),
      estCostUsd: Number(r.est_cost_usd),
      firstDay: opt(r.first_day),
      lastDay: opt(r.last_day),
      zone: String(r.zone),
      importedAt: iso(r.imported_at),
    }));
  }

  async usageByModelDaily(since: Date, until: Date | undefined, tz: string, byApp = false): Promise<ModelDailyUsageRow[]> {
    const viaRollup = await this.viaRollup(since, until, async (plan) => {
      // A 15-minute bucket sits in one local day only when the zone's offset is a whole number of 15 minutes.
      if (!(await this.zoneFitsBuckets(tz, since, until))) return undefined;
      const cols = byApp ? "day, provider, identity, app, model" : "day, provider, identity, model";
      const q = rollupAggregateSql(rollupSource(plan, tz), cols, cols);
      return this.dailyRows((await this.sql.unsafe(q.text, q.params)) as Record<string, unknown>[], byApp);
    });
    return viaRollup ?? this.usageByModelDailyRaw(since, until, tz, byApp);
  }

  /**
   * True when every UTC offset of `tz` across the stored data inside [since, until) is a multiple of 900 s.
   * Samples one instant a day between the first and the last stored row, so the series stays short.
   * An unknown zone answers false: the raw query then raises its usual error.
   */
  private async zoneFitsBuckets(tz: string, since: Date, until: Date | undefined): Promise<boolean> {
    try {
      // No data in range (empty table, or since after the last row) gives an empty series, so the answer is true at once.
      const rows = await this.sql`
        WITH bounds AS (
          SELECT greatest(${since.toISOString()}::timestamptz, mn) AS lo,
                 CASE WHEN mx IS NULL THEN NULL ELSE least(coalesce(${until ? until.toISOString() : null}::timestamptz, mx), mx) END AS hi
          FROM (SELECT min(ts) AS mn, max(ts) AS mx FROM gateway_usage) m
        )
        SELECT coalesce(bool_and(mod(EXTRACT(epoch FROM (g AT TIME ZONE ${tz}::text) - (g AT TIME ZONE 'UTC'))::int, 900) = 0), true) AS ok
        FROM bounds,
          generate_series(bounds.lo, CASE WHEN bounds.lo > bounds.hi THEN bounds.lo - interval '1 day' ELSE bounds.hi + interval '1 day' END, interval '1 day') g`;
      return rows[0]?.ok === true;
    } catch {
      return false;
    }
  }

  rollupToolsDaily(zone: string, opts: RollupToolsArgs = {}): Promise<RollupToolsResult> {
    return rollupToolsDaily(this.sql, { zone, ...opts });
  }

  usageToolsDaily(filter: ToolsDailyFilter, zone: string, maxRows?: number): Promise<ToolsDailyView | undefined> {
    return readToolsDaily(this.sql, filter, zone, maxRows);
  }

  usageToolsRevision(zone: string): Promise<ToolsRevision | undefined> {
    return readToolsRevision(this.sql, zone);
  }

  rollupProjectsDaily(zone: string, opts: RollupProjectsArgs = {}): Promise<RollupProjectsResult> {
    return rollupProjectsDaily(this.sql, { zone, ...opts });
  }

  /** Where the full cost pass stands: undefined until it starts, then the next window start. Null once the full pass is done. */
  private costCursor: Date | null | undefined;
  private costSkips = 0;

  /**
   * Prices stored rows that have tokens and no cost (cost-backfill-pg.ts). One full pass walks the whole ledger from its oldest row, a few
   * windows per call, and also reprices the two wrongly stored groups. When it is done, a `wide` call (the hourly tick) looks back a few days
   * for rows that old pods wrote during a rolling update. It waits for the LiteLLM price table (`ready`) and goes ahead without it after
   * three skipped calls, so the hand tables and the vendor rows still price. Never throws: a failure returns `failed` and the next tick retries.
   */
  async backfillCosts(opts: { wide?: boolean; now?: Date; ready?: () => boolean } = {}): Promise<CostBackfillSummary> {
    const none = { updated: 0, repriced: 0, stillUnpriced: [], behind: false, skipped: false, failed: false };
    const ready = opts.ready ?? (() => !modelPriceSource || modelPriceSource.snapshot().fetchedAt > 0);
    if (!ready() && this.costSkips < 3) {
      this.costSkips += 1;
      return { ...none, skipped: true, behind: true };
    }
    const now = opts.now ?? new Date();
    try {
      let from: Date;
      let reprice = false;
      if (this.costCursor === undefined || this.costCursor !== null) {
        let start = this.costCursor;
        if (!start) {
          const oldest = await oldestLedgerTs(this.sql);
          if (oldest.skipped) return { ...none, skipped: true, behind: true };
          if (!oldest.ts) return { ...none };
          start = oldest.ts;
        }
        from = start;
        reprice = true;
      } else if (opts.wide === true) {
        from = new Date(now.getTime() - BACKFILL_WIDE_DAYS * 86_400_000);
      } else {
        return { ...none };
      }
      const r = await backfillNullCosts(this.sql, { from, to: now, reprice });
      if (reprice) this.costCursor = r.behind ? r.cursor : null;
      return { updated: r.updated, repriced: r.repriced, stillUnpriced: r.stillUnpriced, behind: r.behind, skipped: false, failed: false };
    } catch (err) {
      console.warn(`gateway: cost backfill failed, the next tick retries (${err instanceof Error ? err.message : String(err)})`);
      return { ...none, failed: true };
    }
  }

  usageProjectSessions(filter: ProjectSessionsFilter, zone: string): Promise<ProjectSessionsView | undefined> {
    return readProjectSessions(this.sql, filter, zone);
  }

  usageProjectsDaily(filter: ProjectsDailyFilter, zone: string, maxRows?: number): Promise<ProjectsDailyView | undefined> {
    return readProjectsDaily(this.sql, filter, zone, maxRows);
  }

  usageRetainedSessions(): Promise<RetainedSessionPreview | undefined> {
    return readRetainedSessionPreview(this.sql);
  }

  usageProjectsDiagnostics(): Promise<ProjectsDiagnostics | undefined> {
    return readProjectsDiagnostics(this.sql);
  }

  private dailyRows(rows: Record<string, unknown>[], byApp = false): ModelDailyUsageRow[] {
    return rows.map((r) => {
      const nullRequests = Number(r.n_requests);
      const priced = nullRequests > 0
        ? priceNullCostGroup({
            provider: String(r.provider) as GatewayProvider,
            identity: String(r.identity),
            app: "",
            model: r.model === null || r.model === undefined ? null : String(r.model),
            inputTokens: Number(r.n_input),
            outputTokens: Number(r.n_output),
            cacheReadTokens: Number(r.n_cache_read),
            cacheWriteTokens: Number(r.n_cache_write),
            requests: nullRequests,
          })
        : { cost: 0, unpriced: 0 };
      return {
        day: String(r.day),
        provider: String(r.provider),
        identity: String(r.identity),
        ...(byApp ? { app: String(r.app) } : {}),
        model: r.model === null || r.model === undefined ? null : String(r.model),
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
        cacheReadTokens: Number(r.cache_read_tokens),
        cacheWriteTokens: Number(r.cache_write_tokens),
        estCostUsd: Number(r.est_cost_usd) + priced.cost,
        unpricedRequests: priced.unpriced,
        requests: Number(r.requests),
      };
    });
  }

  private async usageByModelDailyRaw(since: Date, until: Date | undefined, tz: string, byApp = false): Promise<ModelDailyUsageRow[]> {
    const to = until ? until.toISOString() : null;
    if (byApp) {
      // The by-app read has its own static text with bound parameters, so the default read below keeps its exact query.
      const text = `
        SELECT to_char(ts AT TIME ZONE $1::text, 'YYYY-MM-DD') AS day, provider, identity, app, model,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(est_cost_usd), 0) AS est_cost_usd,
          COUNT(*) AS requests,
          COALESCE(SUM(input_tokens) FILTER (WHERE est_cost_usd IS NULL), 0) AS n_input,
          COALESCE(SUM(output_tokens) FILTER (WHERE est_cost_usd IS NULL), 0) AS n_output,
          COALESCE(SUM(cache_read_tokens) FILTER (WHERE est_cost_usd IS NULL), 0) AS n_cache_read,
          COALESCE(SUM(cache_write_tokens) FILTER (WHERE est_cost_usd IS NULL), 0) AS n_cache_write,
          COUNT(*) FILTER (WHERE est_cost_usd IS NULL) AS n_requests
        FROM gateway_usage WHERE ts >= $2::timestamptz AND ($3::timestamptz IS NULL OR ts < $3::timestamptz) AND app <> '${HISTORICAL_INGEST_APP}'
        GROUP BY 1, provider, identity, app, model ORDER BY 1, provider, identity, app, model`;
      return this.dailyRows((await this.sql.unsafe(text, [tz, since.toISOString(), to])) as Record<string, unknown>[], true);
    }
    // One pass over the ts range: rows with a cost sum it, rows without one are priced from their tokens below.
    const rows = await this.sql`
      SELECT to_char(ts AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day, provider, identity, model,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(est_cost_usd), 0) AS est_cost_usd,
        COUNT(*) AS requests,
        COALESCE(SUM(input_tokens) FILTER (WHERE est_cost_usd IS NULL), 0) AS n_input,
        COALESCE(SUM(output_tokens) FILTER (WHERE est_cost_usd IS NULL), 0) AS n_output,
        COALESCE(SUM(cache_read_tokens) FILTER (WHERE est_cost_usd IS NULL), 0) AS n_cache_read,
        COALESCE(SUM(cache_write_tokens) FILTER (WHERE est_cost_usd IS NULL), 0) AS n_cache_write,
        COUNT(*) FILTER (WHERE est_cost_usd IS NULL) AS n_requests
      FROM gateway_usage WHERE ts >= ${since.toISOString()}::timestamptz AND (${to}::timestamptz IS NULL OR ts < ${to}::timestamptz) AND app <> ${HISTORICAL_INGEST_APP}
      GROUP BY 1, provider, identity, model ORDER BY 1, provider, identity, model`;
    return this.dailyRows(rows, byApp);
  }

  async putBrowserBinding(b: BrowserBinding): Promise<void> {
    await this.sql`
      INSERT INTO browser_bindings (name, target, profile_label, state, created_at, last_seen_at)
      VALUES (${b.name}, ${JSON.stringify(b.target)}::jsonb, ${b.profileLabel}, ${b.state},
              ${b.createdAt}::timestamptz, ${b.lastSeenAt ?? null}::timestamptz)
      ON CONFLICT (name) DO UPDATE SET
        target = EXCLUDED.target, profile_label = EXCLUDED.profile_label, state = EXCLUDED.state,
        created_at = EXCLUDED.created_at, last_seen_at = EXCLUDED.last_seen_at`;
  }

  async getBrowserBinding(name: string): Promise<BrowserBinding | undefined> {
    const rows = await this.sql`SELECT * FROM browser_bindings WHERE name = ${name}`;
    return rows[0] ? toBinding(rows[0]) : undefined;
  }

  async listBrowserBindings(): Promise<BrowserBinding[]> {
    const rows = await this.sql`SELECT * FROM browser_bindings ORDER BY name`;
    return rows.map(toBinding);
  }

  async revokeBrowserBinding(name: string): Promise<void> {
    await this.sql`UPDATE browser_bindings SET state = 'revoked' WHERE name = ${name}`;
  }

  async touchBrowserBinding(name: string, at: string): Promise<void> {
    await this.sql`UPDATE browser_bindings SET last_seen_at = ${at}::timestamptz WHERE name = ${name}`;
  }

  async addBrowserToken(binding: string, prefix: string, hash: string): Promise<void> {
    await this.sql`INSERT INTO browser_tokens (binding, prefix, hash) VALUES (${binding}, ${prefix}, ${hash})`;
  }

  async deleteBrowserTokens(binding: string): Promise<void> {
    await this.sql`DELETE FROM browser_tokens WHERE binding = ${binding}`;
  }

  async browserTokenByPrefix(prefix: string): Promise<TokenRecord | undefined> {
    const rows = await this.sql`SELECT * FROM browser_tokens WHERE prefix = ${prefix} ORDER BY id LIMIT 1`;
    const r = rows[0];
    return r ? { app: r.binding, prefix: r.prefix, hash: r.hash, createdAt: iso(r.created_at) } : undefined;
  }

  async putPairing(p: BrowserPairing): Promise<void> {
    await this.sql`
      INSERT INTO browser_pairings (code, profile_label, created_at, expires_at, poll_secret_hash, approved_binding)
      VALUES (${p.code}, ${p.profileLabel}, ${p.createdAt}::timestamptz, ${p.expiresAt}::timestamptz,
              ${p.pollSecretHash}, ${p.approvedBinding ?? null})
      ON CONFLICT (code) DO UPDATE SET
        profile_label = EXCLUDED.profile_label, created_at = EXCLUDED.created_at,
        expires_at = EXCLUDED.expires_at, poll_secret_hash = EXCLUDED.poll_secret_hash, approved_binding = EXCLUDED.approved_binding`;
  }

  async getPairing(code: string): Promise<BrowserPairing | undefined> {
    const rows = await this.sql`SELECT * FROM browser_pairings WHERE code = ${code}`;
    const r = rows[0];
    if (!r) return undefined;
    const p: BrowserPairing = {
      code: r.code,
      profileLabel: r.profile_label,
      createdAt: iso(r.created_at),
      expiresAt: iso(r.expires_at),
      pollSecretHash: r.poll_secret_hash,
    };
    if (r.approved_binding !== null) p.approvedBinding = r.approved_binding;
    return p;
  }

  async claimPairing(code: string): Promise<BrowserPairing | undefined> {
    const rows = await this.sql`DELETE FROM browser_pairings WHERE code = ${code} RETURNING *`;
    const r = rows[0];
    if (!r) return undefined;
    const p: BrowserPairing = {
      code: r.code,
      profileLabel: r.profile_label,
      createdAt: iso(r.created_at),
      expiresAt: iso(r.expires_at),
      pollSecretHash: r.poll_secret_hash,
    };
    if (r.approved_binding !== null) p.approvedBinding = r.approved_binding;
    return p;
  }

  async deletePairing(code: string): Promise<void> {
    await this.sql`DELETE FROM browser_pairings WHERE code = ${code}`;
  }

  async deleteExpiredPairings(now: Date): Promise<void> {
    await this.sql`DELETE FROM browser_pairings WHERE expires_at <= ${now.toISOString()}::timestamptz`;
  }

  async addAgentToken(r: AgentTokenRecord): Promise<void> {
    await this.sql`
      INSERT INTO browser_agent_tokens (provider, identity, prefix, hash, created_at, revoked_at)
      VALUES (${r.provider ?? null}, ${r.identity}, ${r.prefix}, ${r.hash}, ${r.createdAt}::timestamptz, ${r.revokedAt ?? null}::timestamptz)`;
  }

  async agentTokenByPrefix(prefix: string): Promise<AgentTokenRecord | undefined> {
    const rows = await this.sql`
      SELECT * FROM browser_agent_tokens WHERE prefix = ${prefix} AND revoked_at IS NULL ORDER BY id LIMIT 1`;
    const r = rows[0];
    if (!r) return undefined;
    return { ...(r.provider !== null && r.provider !== undefined ? { provider: r.provider as string } : {}), identity: r.identity, prefix: r.prefix, hash: r.hash, createdAt: iso(r.created_at) };
  }

  async revokeUnscopedAgentTokens(identity: string): Promise<void> {
    await this.sql`
      UPDATE browser_agent_tokens SET revoked_at = now() WHERE identity = ${identity} AND provider IS NULL AND revoked_at IS NULL`;
  }

  async revokeAgentTokens(identity: string, provider?: string): Promise<void> {
    if (provider === undefined) {
      await this.sql`
        UPDATE browser_agent_tokens SET revoked_at = now() WHERE identity = ${identity} AND revoked_at IS NULL`;
      return;
    }
    await this.sql`
      UPDATE browser_agent_tokens SET revoked_at = now() WHERE identity = ${identity} AND provider = ${provider} AND revoked_at IS NULL`;
  }

  /** A plain insert: a name that exists fails (unique violation) and never overwrites another device's token hash. */
  async putDeviceBinding(b: DeviceBinding): Promise<void> {
    await this.sql`
      INSERT INTO device_bindings (name, label, token_prefix, token_hash, apps, state, created_at, last_seen_at)
      VALUES (${b.name}, ${b.label}, ${b.tokenPrefix}, ${b.tokenHash}, ${JSON.stringify(b.apps)}::jsonb, ${b.state},
              ${b.createdAt}::timestamptz, ${b.lastSeenAt ?? null}::timestamptz)`;
  }

  async getDeviceBinding(name: string): Promise<DeviceBinding | undefined> {
    const rows = await this.sql`SELECT * FROM device_bindings WHERE name = ${name}`;
    return rows[0] ? toDeviceBinding(rows[0]) : undefined;
  }

  async deviceBindingByPrefix(prefix: string): Promise<DeviceBinding | undefined> {
    const rows = await this.sql`SELECT * FROM device_bindings WHERE token_prefix = ${prefix} ORDER BY created_at LIMIT 1`;
    return rows[0] ? toDeviceBinding(rows[0]) : undefined;
  }

  async listDeviceBindings(): Promise<DeviceBinding[]> {
    const rows = await this.sql`SELECT * FROM device_bindings ORDER BY name`;
    return rows.map(toDeviceBinding);
  }

  async revokeDeviceBinding(name: string): Promise<void> {
    await this.sql`UPDATE device_bindings SET state = 'revoked' WHERE name = ${name}`;
  }

  async touchDeviceBinding(name: string, at: string): Promise<void> {
    await this.sql`UPDATE device_bindings SET last_seen_at = ${at}::timestamptz WHERE name = ${name}`;
  }

  async putDevicePairing(p: DevicePairing): Promise<void> {
    await this.sql`
      INSERT INTO device_pairings (id, label, device_pub, nonce, created_at, expires_at, poll_secret_hash, approved_binding, sealed)
      VALUES (${p.id}, ${p.label}, ${p.devicePub}, ${p.nonce}, ${p.createdAt}::timestamptz, ${p.expiresAt}::timestamptz,
              ${p.pollSecretHash}, ${p.approvedBinding ?? null}, ${p.sealed ?? null})
      ON CONFLICT (id) DO UPDATE SET
        label = EXCLUDED.label, device_pub = EXCLUDED.device_pub, nonce = EXCLUDED.nonce, created_at = EXCLUDED.created_at,
        expires_at = EXCLUDED.expires_at, poll_secret_hash = EXCLUDED.poll_secret_hash,
        approved_binding = EXCLUDED.approved_binding, sealed = EXCLUDED.sealed`;
  }

  async getDevicePairing(id: string): Promise<DevicePairing | undefined> {
    const rows = await this.sql`SELECT * FROM device_pairings WHERE id = ${id}`;
    return rows[0] ? toDevicePairing(rows[0]) : undefined;
  }

  async approveDevicePairing(id: string, binding: string, sealed: string, now: Date): Promise<boolean> {
    const rows = await this.sql`
      UPDATE device_pairings SET approved_binding = ${binding}, sealed = ${sealed}
      WHERE id = ${id} AND sealed IS NULL AND expires_at > ${now.toISOString()}::timestamptz RETURNING id`;
    return rows.length > 0;
  }

  async claimDevicePairing(id: string, now: Date): Promise<DevicePairing | undefined> {
    const rows = await this.sql`
      DELETE FROM device_pairings WHERE id = ${id} AND sealed IS NOT NULL AND expires_at > ${now.toISOString()}::timestamptz RETURNING *`;
    return rows[0] ? toDevicePairing(rows[0]) : undefined;
  }

  async deleteDevicePairing(id: string): Promise<void> {
    await this.sql`DELETE FROM device_pairings WHERE id = ${id}`;
  }

  async deleteExpiredDevicePairings(now: Date): Promise<string[]> {
    const rows = await this.sql`DELETE FROM device_pairings WHERE expires_at <= ${now.toISOString()}::timestamptz RETURNING approved_binding`;
    return rows.map((r: Row) => r.approved_binding).filter((b: unknown): b is string => typeof b === "string");
  }

  async countDevicePairings(): Promise<number> {
    const rows = await this.sql`SELECT count(*)::int AS n FROM device_pairings`;
    return Number(rows[0]?.n ?? 0);
  }

  async recordInflightStart(row: InflightRequestRow): Promise<void> {
    await this.sql`
      INSERT INTO gateway_inflight_requests (request_id, replica_id, app, provider, identity, session_key, model, project, started_at, heartbeat_at)
      VALUES (${row.requestId}, ${row.replicaId}, ${row.app}, ${row.provider}, ${row.identity},
              ${row.sessionKey ?? null}, ${row.model ?? null}, ${row.project ?? null}, ${row.startedAt}::timestamptz, ${row.heartbeatAt}::timestamptz)
      ON CONFLICT (request_id) DO UPDATE SET
        replica_id = EXCLUDED.replica_id,
        app = EXCLUDED.app,
        provider = EXCLUDED.provider,
        identity = EXCLUDED.identity,
        session_key = EXCLUDED.session_key,
        model = EXCLUDED.model,
        project = EXCLUDED.project,
        heartbeat_at = EXCLUDED.heartbeat_at`;
  }

  async touchInflight(requestIds: readonly string[], now: Date): Promise<void> {
    if (requestIds.length === 0) return;
    const ids = [...requestIds];
    await this.sql`
      UPDATE gateway_inflight_requests
      SET heartbeat_at = ${now.toISOString()}::timestamptz
      WHERE request_id = ANY(${ids}::text[])`;
  }

  async recordInflightEnd(requestId: string): Promise<void> {
    await this.sql`DELETE FROM gateway_inflight_requests WHERE request_id = ${requestId}`;
  }

  async listInflight(staleBefore: Date): Promise<InflightRequestRow[]> {
    const cutoff = staleBefore.toISOString();
    await this.sql`DELETE FROM gateway_inflight_requests WHERE heartbeat_at < ${cutoff}::timestamptz`;
    const rows = await this.sql`
      SELECT request_id, replica_id, app, provider, identity, session_key, model, project, started_at, heartbeat_at
      FROM gateway_inflight_requests
      WHERE heartbeat_at >= ${cutoff}::timestamptz
      ORDER BY started_at DESC, request_id ASC`;
    return rows.map((r: Row) => ({
      requestId: String(r.request_id),
      replicaId: String(r.replica_id),
      app: String(r.app),
      provider: String(r.provider),
      identity: String(r.identity),
      sessionKey: r.session_key === null || r.session_key === undefined ? null : String(r.session_key),
      model: r.model === null || r.model === undefined ? null : String(r.model),
      project: r.project === null || r.project === undefined || String(r.project).trim() === "" ? null : String(r.project).trim(),
      startedAt: iso(r.started_at),
      heartbeatAt: iso(r.heartbeat_at),
    }));
  }

  async sessionActivityIntervals(
    since: Date,
    until: Date,
    opts: { provider?: string; maxRows?: number; clipEnd?: Date } = {},
  ): Promise<SessionActivityIntervalsResult> {
    const sinceMs = since.getTime();
    const untilMs = until.getTime();
    const clipEndMs = opts.clipEnd ? Math.min(untilMs, opts.clipEnd.getTime()) : untilMs;
    const lookbackFrom = new Date(sinceMs - SESSION_INTERVAL_LOOKBACK_MS).toISOString();
    const to = until.toISOString();
    const from = since.toISOString();
    const clipEnd = new Date(clipEndMs).toISOString();
    const provider = opts.provider ?? null;
    const maxRows = Math.max(1, Math.min(Math.trunc(opts.maxRows ?? 50_000), 100_000));
    const limitPlusOne = maxRows + 1;
    const idleCapMs = SESSION_INTERVAL_IDLE_CAP_MS;
    const maxLatencyMs = SESSION_INTERVAL_MAX_LATENCY_MS;
    // Transaction-pooler safe: SET LOCAL statement_timeout is scoped to this single read-only tx.
    // Reconstructs each request's active interval [ts - clamped_latency, min(clipEnd, ts + active_window)]
    // and merges overlapping intervals per session via SQL gap-and-island (LAG + running SUM).
    // Orders newest first so row-cap truncation always preserves the most recent buckets.
    const rows = await this.sql.begin(async (tx: TransactionSQL) => {
      await tx.unsafe("SET LOCAL statement_timeout = 10000");
      return await tx`
        WITH reqs AS (
          SELECT
            provider,
            COALESCE(NULLIF(session_key, ''), 'no-session:' || chr(31) || app || chr(31) || identity) AS session_key,
            ts - (LEAST(GREATEST(COALESCE(latency_ms, 0), 0), ${maxLatencyMs}) * INTERVAL '1 millisecond') AS start_ts,
            LEAST(${clipEnd}::timestamptz, ts + (${idleCapMs} * INTERVAL '1 millisecond')) AS end_ts
          FROM gateway_usage
          WHERE ts >= ${lookbackFrom}::timestamptz
            AND ts < ${to}::timestamptz
            AND ts <= ${clipEnd}::timestamptz
            AND app <> ${HISTORICAL_INGEST_APP}
            AND identity <> '-'
            AND (
              route_kind = 'model'
              OR (
                route_kind IS NULL
                AND (
                  COALESCE(model, '') <> ''
                  OR COALESCE(input_tokens, 0) > 0
                  OR COALESCE(output_tokens, 0) > 0
                  OR COALESCE(cache_read_tokens, 0) > 0
                  OR COALESCE(cache_write_tokens, 0) > 0
                )
              )
            )
            AND (${provider}::text IS NULL OR provider = ${provider}::text)
        ),
        ordered AS (
          SELECT
            provider,
            session_key,
            start_ts,
            end_ts,
            MAX(end_ts) OVER (
              PARTITION BY provider, session_key
              ORDER BY start_ts, end_ts
              ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ) AS prev_max_end
          FROM reqs
        ),
        grouped AS (
          SELECT
            provider,
            session_key,
            start_ts,
            end_ts,
            SUM(CASE WHEN prev_max_end IS NULL OR start_ts > prev_max_end THEN 1 ELSE 0 END) OVER (
              PARTITION BY provider, session_key
              ORDER BY start_ts, end_ts
              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS island_id
          FROM ordered
        ),
        merged AS (
          SELECT
            provider,
            session_key,
            MIN(start_ts) AS first_ts,
            MAX(end_ts) AS last_ts
          FROM grouped
          GROUP BY provider, session_key, island_id
          HAVING MAX(end_ts) > ${from}::timestamptz AND MIN(start_ts) < ${to}::timestamptz AND MIN(start_ts) <= MAX(end_ts)
        )
        SELECT provider, session_key, first_ts, last_ts
        FROM merged
        ORDER BY last_ts DESC, first_ts DESC
        LIMIT ${limitPlusOne}`;
    });
    const list = rows as Row[];
    const truncated = list.length > maxRows;
    const bounded = truncated ? list.slice(0, maxRows) : list;
    const intervals: SessionActivityInterval[] = [];
    for (const r of bounded) {
      const startMs = new Date(r.first_ts as string | Date).getTime();
      const endMs = new Date(r.last_ts as string | Date).getTime();
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) continue;
      intervals.push({
        sessionKey: `${String(r.provider)}\u0000${String(r.session_key)}`,
        startMs,
        endMs,
      });
    }
    let coveredFrom: string | null = null;
    if (truncated && intervals.length > 0) {
      const oldestKeptEnd = intervals[intervals.length - 1]!.endMs;
      coveredFrom = new Date(Math.max(sinceMs, oldestKeptEnd)).toISOString();
    }
    return { intervals, truncated, coveredFrom };
  }

  async recordConcurrencySample(sample: ConcurrencySampleInput): Promise<void> {
    const sampledAtIso = truncateConcurrencySampleTime(sample.sampledAt).toISOString();
    const entries: Array<{ provider: string; count: number }> = [];
    if (Number.isFinite(sample.total) && sample.total >= 0) {
      entries.push({ provider: "", count: Math.trunc(sample.total) });
    }
    if (sample.byProvider) {
      for (const [provider, count] of Object.entries(sample.byProvider)) {
        if (!provider || !Number.isFinite(count) || count < 0) continue;
        entries.push({ provider, count: Math.trunc(count) });
      }
    }
    if (entries.length === 0) return;
    const nowMs = Date.now();
    const shouldPrune = nowMs - this.lastConcurrencyPruneMs >= CONCURRENCY_SAMPLE_PRUNE_INTERVAL_MS;
    if (shouldPrune) this.lastConcurrencyPruneMs = nowMs;
    const cutoffIso = new Date(nowMs - CONCURRENCY_SAMPLE_RETENTION_MS).toISOString();
    await this.sql.begin(async (tx: TransactionSQL) => {
      await tx.unsafe("SET LOCAL statement_timeout = 10000");
      for (const e of entries) {
        await tx`
          INSERT INTO gateway_agent_concurrency_samples (sampled_at, provider, running_count)
          VALUES (${sampledAtIso}::timestamptz, ${e.provider}, ${e.count})
          ON CONFLICT (sampled_at, provider) DO UPDATE
            SET running_count = GREATEST(gateway_agent_concurrency_samples.running_count, EXCLUDED.running_count)`;
      }
      if (shouldPrune) {
        await tx`DELETE FROM gateway_agent_concurrency_samples WHERE sampled_at < ${cutoffIso}::timestamptz`;
      }
    });
  }

  async concurrencySamplePeaks(
    since: Date,
    until: Date,
    bucketMs: number,
    opts: { provider?: string } = {},
  ): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    if (!Number.isFinite(bucketMs) || bucketMs <= 0) return out;
    const sinceMs = since.getTime();
    const sinceIso = since.toISOString();
    const untilIso = until.toISOString();
    const targetProvider = opts.provider ?? "";
    const bucketSec = bucketMs / 1000;
    const rows = await this.sql.begin(async (tx: TransactionSQL) => {
      await tx.unsafe("SET LOCAL statement_timeout = 10000");
      return await tx`
        SELECT
          FLOOR(EXTRACT(EPOCH FROM (sampled_at - ${sinceIso}::timestamptz)) / ${bucketSec})::bigint AS bucket_idx,
          MAX(running_count)::integer AS peak
        FROM gateway_agent_concurrency_samples
        WHERE provider = ${targetProvider}
          AND sampled_at >= ${sinceIso}::timestamptz
          AND sampled_at < ${untilIso}::timestamptz
        GROUP BY bucket_idx`;
    });
    for (const r of rows as Row[]) {
      const idx = Number(r.bucket_idx);
      const peak = Number(r.peak);
      if (!Number.isFinite(idx) || idx < 0 || !Number.isFinite(peak) || peak < 0) continue;
      out.set(sinceMs + idx * bucketMs, peak);
    }
    return out;
  }
}
