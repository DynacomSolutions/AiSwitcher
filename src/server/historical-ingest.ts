import { SQL } from "bun";
import {
  historicalIngestLineLimit,
  ingestHistoricalUsageBatch,
  readHistoricalBedrockIdentities,
  type HistoricalIngestArchive,
  type HistoricalIngestResult,
  type HistoricalSessionArchive,
} from "../gateway/historical-ingest-pg.ts";
import { S3PartSource } from "../gateway/sessions/part-reader.ts";
import { sessionsReaderConfigFromEnv, type SessionsReaderConfig } from "./sessions-db/config.ts";
import { rollupProjectsDaily } from "../gateway/projects-rollup-pg.ts";
import { databaseMetrics } from "../gateway/pg-db-metrics.ts";
import { createRouteGuard, instrumentSql } from "../gateway/pg-instrument.ts";
import { applicationName, dbFeaturesFromEnv, GATEWAY_SESSION_URL_ENV, sessionUrlFromEnv, workloadFromEnv } from "../gateway/pg-routes.ts";
import { readerConfigFromEnv, type ObjectStoreConfig } from "../gateway/transcripts/config.ts";
import { S3ObjectStore } from "../gateway/transcripts/object-store.ts";
import { readClaudeConfigDirRegistry, registerClaudeRegistryLoader } from "../gateway/historical-claude-registry.ts";
import { consoleHaEnabled, consoleStoreSettings } from "./console-ha.ts";
import { gatewayModeActive, withGatewayStore, type GatewayRegistryDeps } from "./gateway-registry.ts";

/** Initial delay after console boot so startup and readiness checks stay fast. */
export const CONSOLE_HISTORICAL_INGEST_FIRST_MS = 10_000;
/** Catch-up interval while historical transcript or host-history backlog remains. */
export const CONSOLE_HISTORICAL_INGEST_CATCHUP_MS = 2_000;
/** Steady-state interval once the backlog is caught up. */
export const CONSOLE_HISTORICAL_INGEST_IDLE_MS = 300_000;
/** Default files per tick on the console catch-up loop. */
export const CONSOLE_HISTORICAL_INGEST_MAX_FILES = 200;
/** While behind, run the projects rollup only every Nth catch-up batch. */
export const CONSOLE_HISTORICAL_INGEST_ROLLUP_EVERY = 10;

export interface ConsoleHistoricalIngestConfig {
  databaseUrl: string;
  store: ObjectStoreConfig;
  /** Private age identity for decrypting transcript parts. Never logged. */
  ageIdentity: string;
  /**
   * The sessions object store and age settings of the console session reader. When present, the pass also ingests
   * `ais_session_file` sessions that the transcript archive lacks (April to November). Absent: transcripts only.
   */
  sessions?: SessionsReaderConfig;
}

/**
 * Resolves the Postgres + S3 transcript archive configuration for console-side historical usage ingestion.
 * Returns undefined when `AIS_HISTORICAL_INGEST=0` or when any transcript reader setting is missing.
 */
export function historicalIngestConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): ConsoleHistoricalIngestConfig | undefined {
  if (env.AIS_HISTORICAL_INGEST === "0") return undefined;
  const cfg = readerConfigFromEnv(env);
  if (!cfg) return undefined;
  // Prefer the writable gateway database URL, then the gateway store URL, over the transcript reader URL.
  const databaseUrl = env.AIS_GATEWAY_DATABASE_URL?.trim() || env.AIS_GATEWAY_STORE_DATABASE_URL?.trim() || cfg.databaseUrl;
  return {
    databaseUrl,
    store: cfg.store,
    ageIdentity: cfg.ageIdentity,
    sessions: sessionsReaderConfigFromEnv({ ...env, AIS_SESSIONS_DATABASE_URL: env.AIS_SESSIONS_DATABASE_URL?.trim() || databaseUrl }),
  };
}

/** The session archive reader of the config, or undefined when the sessions settings are missing. */
export function sessionsArchiveFromConfig(cfg: Pick<ConsoleHistoricalIngestConfig, "sessions">): HistoricalSessionArchive | undefined {
  if (!cfg.sessions) return undefined;
  return { parts: new S3PartSource(cfg.sessions), ageIdentity: cfg.sessions.ageIdentity };
}

export interface ConsoleProjectsRollupResult {
  zone: string;
  chunks: number;
  behind: boolean;
  skipped: boolean;
}

/**
 * Advances one incomplete zone in `gateway_usage_projects_state` under the shared Postgres
 * project-rollup advisory lock. Returns undefined when every tracked zone is already complete,
 * so the console never creates a new zone row that disagrees with `AIS_USAGE_DAY_ZONE`.
 */
export async function rollupIncompleteProjectZone(
  sql: SQL,
): Promise<ConsoleProjectsRollupResult | undefined> {
  const rows = (await sql`
    SELECT zone
    FROM gateway_usage_projects_state
    WHERE NOT complete
    ORDER BY updated_at DESC
    LIMIT 1`) as Array<{ zone?: string | null }>;
  const zone = rows[0]?.zone?.trim();
  if (!zone) return undefined;
  const res = await rollupProjectsDaily(sql, { zone });
  return { zone, chunks: res.chunks, behind: res.behind, skipped: res.skipped };
}

export interface ConsoleHistoricalIngestOptions {
  runBatch: () => Promise<HistoricalIngestResult>;
  runProjectsRollup?: () => Promise<ConsoleProjectsRollupResult | undefined>;
  close?: () => Promise<void> | void;
  firstDelayMs?: number;
  catchUpMs?: number;
  idleMs?: number;
  info?: (line: string) => void;
  warn?: (line: string) => void;
}

function redactError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/:\/\/[^@\s/]+@/gu, "://***@");
}

/**
 * Bounded background catch-up loop that ingests archived pre-gateway transcripts and
 * `gateway_usage_history` into `gateway_usage` under the shared Postgres advisory lock.
 */
export class ConsoleHistoricalIngestLoop {
  private readonly runBatch: () => Promise<HistoricalIngestResult>;
  private readonly runProjectsRollup?: () => Promise<ConsoleProjectsRollupResult | undefined>;
  private readonly closeFn?: () => Promise<void> | void;
  private readonly firstDelayMs: number;
  private readonly catchUpMs: number;
  private readonly idleMs: number;
  private readonly info: (line: string) => void;
  private readonly warn: (line: string) => void;

  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<HistoricalIngestResult | undefined> | undefined;
  private closingPromise: Promise<void> | undefined;
  private stopped = false;
  private batches = 0;
  private rollupPending = false;
  private projectsBehind = false;

  constructor(opts: ConsoleHistoricalIngestOptions) {
    this.runBatch = opts.runBatch;
    this.runProjectsRollup = opts.runProjectsRollup;
    this.closeFn = opts.close;
    this.firstDelayMs = Math.max(0, opts.firstDelayMs ?? CONSOLE_HISTORICAL_INGEST_FIRST_MS);
    this.catchUpMs = Math.max(50, opts.catchUpMs ?? CONSOLE_HISTORICAL_INGEST_CATCHUP_MS);
    this.idleMs = Math.max(this.catchUpMs, opts.idleMs ?? CONSOLE_HISTORICAL_INGEST_IDLE_MS);
    this.info = opts.info ?? ((line) => console.info(line));
    this.warn = opts.warn ?? ((line) => console.warn(line));
  }

  start(): void {
    if (this.stopped || this.timer) return;
    this.schedule(this.firstDelayMs);
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, delayMs);
    this.timer.unref?.();
  }

  async tick(): Promise<HistoricalIngestResult | undefined> {
    if (this.stopped) return undefined;
    if (this.inFlight) return this.inFlight;
    const run = this.executeTick().finally(() => {
      this.inFlight = undefined;
    });
    this.inFlight = run;
    return run;
  }

  private async executeTick(): Promise<HistoricalIngestResult | undefined> {
    let nextDelay = this.idleMs;
    try {
      const res = await this.runBatch();
      this.batches += 1;
      if (res.partialFiles) {
        this.warn(`historical-ingest: partial files=${res.partialFiles} skipped oversized records=${res.skippedRecords}`);
      }
      const backfilled = res.detectedProjectsBackfilled ?? 0;
      const sessionFiles = res.sessionFilesProcessed ?? 0;
      if (res.filesProcessed > 0 || res.eventsInserted > 0 || res.historyEventsInserted > 0 || backfilled > 0) {
        this.info(
          `historical-ingest: batch=${this.batches} files=${res.filesProcessed}${sessionFiles > 0 ? ` sessions=${sessionFiles}` : ""} rows=${res.eventsInserted} history=${res.historyEventsInserted}${backfilled > 0 ? ` backfilled=${backfilled}` : ""} minTs=${res.minInsertedTs ?? "none"} behind=${res.behind}`,
        );
      }
      // Recovery and retraction can rewind a day without inserting a usage row.
      if (res.minInsertedTs != null || res.eventsInserted > 0 || res.historyEventsInserted > 0 || backfilled > 0) this.rollupPending = true;
      const rollupDue =
        !res.behind || this.batches === 1 || this.batches % CONSOLE_HISTORICAL_INGEST_ROLLUP_EVERY === 0;
      if (
        this.runProjectsRollup &&
        rollupDue &&
        (this.rollupPending || this.projectsBehind || this.batches === 1)
      ) {
        this.rollupPending = false;
        try {
          const rollup = await this.runProjectsRollup();
          this.projectsBehind = Boolean(rollup && (rollup.behind || rollup.skipped));
          if (rollup && rollup.chunks > 0) {
            this.info(
              `historical-ingest: projects rollup zone=${rollup.zone} chunks=${rollup.chunks} behind=${rollup.behind}`,
            );
          }
        } catch (err) {
          this.projectsBehind = true;
          this.warn(`historical-ingest: projects rollup failed, next tick retries (${redactError(err)})`);
        }
      }
      nextDelay = res.behind || res.skipped || this.projectsBehind ? this.catchUpMs : this.idleMs;
      return res;
    } catch (err) {
      this.warn(`historical-ingest: batch failed, next tick retries (${redactError(err)})`);
      nextDelay = this.catchUpMs;
      return undefined;
    } finally {
      if (!this.stopped) this.schedule(nextDelay);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.inFlight) {
      await this.inFlight.catch(() => undefined);
    }
    if (!this.closingPromise) {
      this.closingPromise = Promise.resolve()
        .then(() => this.closeFn?.())
        .catch(() => undefined);
    }
    await this.closingPromise;
  }
}

export interface StartConsoleHistoricalIngestDeps {
  maxFiles?: number;
  firstDelayMs?: number;
  catchUpMs?: number;
  idleMs?: number;
  info?: (line: string) => void;
  warn?: (line: string) => void;
}

/**
 * gateway: HA or gateway settings exist, the registry is read from the store.
 * standalone: the console has no gateway settings at all (a plain `ais web`): path-only evidence, as before.
 * unknown: the settings could not be read (a transient error). Never standalone: native Claude files wait.
 */
export type ConsoleArchiveMode = "gateway" | "standalone" | "unknown";

/** Bind the console pool separately from the gateway pool. A failed read must never restore path-only mode. */
export async function resolveConsoleArchiveMode(sql: SQL, deps: GatewayRegistryDeps): Promise<ConsoleArchiveMode> {
  let active: boolean;
  try {
    active = Boolean(deps.storeSettings) || (await gatewayModeActive(deps, true));
  } catch {
    // Fail closed until a read succeeds: the loader reports no registry, so native Claude files stay unmarked and no path rule applies.
    registerClaudeRegistryLoader(sql, async () => { throw new Error("the gateway settings could not be read"); });
    return "unknown";
  }
  if (!active) {
    registerClaudeRegistryLoader(sql, undefined);
    return "standalone";
  }
  registerClaudeRegistryLoader(sql, () => withGatewayStore({ ...deps, strictReads: true }, readClaudeConfigDirRegistry));
  return "gateway";
}

export async function bindConsoleArchiveRegistry(sql: SQL, deps: GatewayRegistryDeps): Promise<boolean> {
  return (await resolveConsoleArchiveMode(sql, deps)) === "gateway";
}

/**
 * Starts the console historical usage ingest loop when the environment supplies both
 * Postgres and the S3 transcript archive read credentials. Returns undefined otherwise.
 */
export function startConsoleHistoricalIngestFromEnv(
  env: Record<string, string | undefined> = process.env,
  deps: StartConsoleHistoricalIngestDeps = {},
): ConsoleHistoricalIngestLoop | undefined {
  const cfg = historicalIngestConfigFromEnv(env);
  if (!cfg) return undefined;

  const workload = workloadFromEnv(env, "console-historical-ingest");
  const features = dbFeaturesFromEnv(env, sessionUrlFromEnv(env, GATEWAY_SESSION_URL_ENV) !== undefined);
  const options = {
    max: 2,
    idleTimeout: 30,
    connectionTimeout: 10,
    ...(features.named ? { connection: { application_name: applicationName(workload, "tx") } } : {}),
  };
  const raw = new SQL(cfg.databaseUrl, options);
  const { startOperation } = databaseMetrics.registerPool("console", options.max, true);
  const sql = instrumentSql(raw, {
    workload,
    route: "tx",
    metrics: databaseMetrics,
    statements: features.instrument,
    guard: features.instrument ? createRouteGuard(databaseMetrics) : undefined,
    startOperation,
  });

  const archive: HistoricalIngestArchive = {
    objects: new S3ObjectStore(cfg.store),
    ageIdentity: cfg.ageIdentity,
  };
  const sessionsArchive = sessionsArchiveFromConfig(cfg);
  const maxFiles = deps.maxFiles ?? CONSOLE_HISTORICAL_INGEST_MAX_FILES;
  const info = deps.info ?? ((line) => console.info(line));
  info(
    `historical-ingest: enabled (console transcript archive${sessionsArchive ? " and session archive" : ""} -> gateway_usage)`,
  );

  const registry: GatewayRegistryDeps = { strictReads: true };
  if (consoleHaEnabled(env)) registry.storeSettings = () => consoleStoreSettings(env);
  // Read again every batch until the mode is "gateway": a failed first read must not stay standalone.
  let mode: ConsoleArchiveMode | undefined;
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const loop = new ConsoleHistoricalIngestLoop({
    runBatch: async () => {
      if (mode !== "gateway") {
        const next = await resolveConsoleArchiveMode(sql, registry);
        if (next === "unknown" && mode !== "unknown") {
          warn("historical-ingest: cannot read gateway settings. Native Claude imports will wait until the settings are available.");
        }
        mode = next;
      }
      const current = mode;
      return ingestHistoricalUsageBatch(sql, {
        archive, sessionsArchive, maxFiles,
        recoverProjects: true,
        maxLineBytes: historicalIngestLineLimit(env),
        loadBedrockIdentities: async () => {
          if (current === "unknown") throw new Error("the gateway settings could not be read");
          return current === "gateway" ? withGatewayStore(registry, readHistoricalBedrockIdentities) : undefined;
        },
      });
    },
    runProjectsRollup: () => rollupIncompleteProjectZone(sql),
    close: () => raw.close(),
    firstDelayMs: deps.firstDelayMs,
    catchUpMs: deps.catchUpMs,
    idleMs: deps.idleMs,
    info,
    warn,
  });
  loop.start();
  return loop;
}
