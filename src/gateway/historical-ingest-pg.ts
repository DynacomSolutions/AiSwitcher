import { claudeRefsFromPath } from "../cli/sessions/claude-indexer.ts";
import { dayInZone } from "./tools-rollup.ts";
import { codexRefFromPath } from "../cli/sessions/codex-indexer.ts";
import { parseMetaLine } from "../cli/sessions/codex.ts";
import { createHash } from "node:crypto";
import type { SQL } from "bun";
import { resolveSessionProject, storedProjectLabel } from "./project-recovery.ts";
export { storedProjectLabel } from "./project-recovery.ts";
import { validProjectLabel } from "../shared/project-label.ts";
import type { HistoricalBedrockRegistrySnapshot } from "./historical-bedrock-identities.ts";
import {
  bedrockDayRejection,
  indexBedrockProjectDays,
  canonicalGatewayProvider,
  createHistoricalTranscriptExtractor,
  extractHistoricalHistoryEvents,
  HISTORICAL_INGEST_APP,
  HISTORICAL_TRANSCRIPT_TOOLS,
  isPoolIdentity,
  isSharedTranscriptIdentity,
  type BedrockIdentityNames,
  type HistoricalTranscriptExtractor,
  type HistoricalTranscriptTotal,
  type HistoricalUsageEvent,
  type UnpricedProjectDayTotal,
  type ClaudeConfigDirRegistry,
  registryClaudeIdentity,
  nativeClaudeRoot,
  deriveSessionIdentity,
  sessionFileMatchesIdentity,
  verifiedSessionFolder,
} from "./historical-ingest.ts";
import { loadConflictedClaudeSessions, resolveClaudeRegistry, stateRegistry, type ClaudeRegistryLoader, type ClaudeRegistryState } from "./historical-claude-registry.ts";
import { MAX_PART_BYTES as MAX_SESSION_PART_PLAIN_BYTES } from "./sessions/session-store.ts";
import { decodePartBytes, PartReadError, type PartSource } from "./sessions/part-reader.ts";
import { decodeProjectKey, labelFromCwd } from "./transcript-project.ts";
import type { ObjectStore } from "./transcripts/object-store.ts";
import { MAX_PART_STORED_BYTES, openPart, SealError } from "./transcripts/seal.ts";
import { loadProjectKnowledge } from "./project-knowledge-pg.ts";
import { archivedCodexSessions, historicalSessionProof, recoverHistoricalProjects } from "./project-recovery-pg.ts";
import { TRANSCRIPT_METADATA_VERSION, TranscriptProjectTracker } from "./transcripts/shipper.ts";
import type { GatewayProvider, UsageHistoryStored } from "./types.ts";

import {
  ArchiveRepairDeferred, authoriseHistoricalWriter, fenceHistoricalPublication,
  HISTORICAL_HISTORY_RECONCILE_VERSION, HISTORICAL_INGEST_LOCK_KEY,
  inspectSnapshotCoverage, snapshotModelDayCheck, publishHistoricalRepair, rewindProjectsState, startHistoricalRepair, type ArchiveRepair,
} from "./historical-ledger-pg.ts";
export { readHistoricalBedrockIdentities } from "./historical-bedrock-identities.ts";
export { HISTORICAL_HISTORY_RECONCILE_VERSION, HISTORICAL_INGEST_LOCK_KEY, rewindProjectsState } from "./historical-ledger-pg.ts";
/**
 * Version of the project attribution a session-archive file got, stored in
 * `gateway_usage_historical_session_state.attribution_version`. A finished session that found no project at an
 * older version is read again, so new evidence (git remote or verified alternate paths) can label its rows.
 */
export const HISTORICAL_SESSION_ATTRIBUTION_VERSION = 6;

export const HISTORICAL_INGEST_MAX_FILES = 40;
export const HISTORICAL_INGEST_POST_CUTOFF_BULK_LIMIT = 5_000;
/** Maximum number of UTF-8 bytes buffered for one JSONL record, excluding the newline. */
export const HISTORICAL_INGEST_MAX_LINE_BYTES = 16 * 1024 * 1024;
/** Both import workers use the same configured cap so increasing it enables a partial-file retry. */
export function historicalIngestLineLimit(env: Record<string, string | undefined>): number | undefined {
  const limit = Number(env.AIS_HISTORICAL_INGEST_MAX_LINE_BYTES);
  return Number.isSafeInteger(limit) && limit >= 1024 ? limit : undefined;
}

export const HISTORICAL_INGEST_MAX_BATCH_BYTES = 64 * 1024 * 1024;
export const HISTORICAL_INGEST_CONCURRENCY = 4;
export const HISTORICAL_INGEST_INSERT_BATCH = 500;
export const HISTORICAL_INGEST_STATEMENT_TIMEOUT_MS = 20_000;
export const HISTORICAL_INGEST_LOCK_TIMEOUT_MS = 5_000;
export const HISTORICAL_INGEST_OBJECT_TIMEOUT_MS = 12_000;

export interface HistoricalIngestArchive {
  objects: Pick<ObjectStore, "get">;
  ageIdentity: string;
}

/** The session archive (`ais_session_file` parts): the console's sessions object store reader and age identity. */
export interface HistoricalSessionArchive {
  parts: PartSource;
  ageIdentity: string;
}

export interface HistoricalIngestOptions {
  /** Archive object store + age identity; when omitted, only the `gateway_usage_history` pass runs. */
  archive?: HistoricalIngestArchive;
  /**
   * Optional session archive. When set, `ais_session_file` sessions that `ais_transcript_file` never shipped
   * (April to November) are ingested with the same extractor and `tr:` keys as transcripts. Optional so local
   * mode and tests without a sessions object store degrade cleanly.
   */
  sessionsArchive?: HistoricalSessionArchive;
  loadBedrockIdentities?: () => Promise<HistoricalBedrockRegistrySnapshot | undefined>;
  /** Authoritative registry of native Claude config roots. Omitted: the loader bound to `sql` (serve.ts), else path-only evidence. */
  loadClaudeRegistry?: ClaudeRegistryLoader;
  /** Run the project recovery pass (`project-recovery-pg.ts`) once the archives are caught up. Off by default. */
  recoverProjects?: boolean;
  maxFiles?: number;
  maxLineBytes?: number;
  maxBatchBytes?: number;
  concurrency?: number;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  objectTimeoutMs?: number;
  /** Optional explicit pool member identities per provider for pool-identity live cutoff calculation. */
  poolMembersByProvider?: ReadonlyMap<GatewayProvider, ReadonlySet<string>>;
}

export interface HistoricalIngestResult {
  filesProcessed: number;
  eventsInserted: number;
  historyEventsInserted: number;
  detectedProjectsBackfilled?: number;
  /** Blank rows that the project recovery pass labelled in this tick. */
  projectRowsRecovered?: number;
  /** Session archive files read or marked in this tick (already included in `filesProcessed`). */
  sessionFilesProcessed?: number;
  /** Files held for retry and oversized records found in this batch. */
  partialFiles?: number;
  skippedRecords?: number;
  minInsertedTs: string | null;
  behind: boolean;
  skipped: boolean;
}

interface ArchiveCandidateVersion {
  id: string;
  generation: number;
  file_version: string;
  checkpoint_version: string | null;
}

interface CandidateFileRow extends ArchiveCandidateVersion {
  rel_path: string;
  tool: string;
  identity: string;
  project_key: string;
  session_id: string;
  shipped_bytes: number | string;
  detected_project: string | null;
  first_event_at?: Date | string | null;
}

interface PartRow {
  file_id: string;
  start_offset: number | string;
  end_offset: number | string;
  plain_bytes: number | string;
  object_bytes: number | string;
  sha256: string;
  stored_sha256: string | null;
  encrypted: boolean;
  object_key: string;
}

interface CutoffRow {
  provider: string;
  identity: string;
  first_ts: Date | string;
}

interface SessionCutoffRow {
  provider: string;
  identity: string;
  session_key: string;
  first_ts: Date | string;
}

const toMs = (v: Date | string | null | undefined): number =>
  v instanceof Date ? v.getTime() : typeof v === "string" ? Date.parse(v) : Number.NaN;

const earliest = (a: string | null, b: string | null): string | null => (a === null ? b : b === null || a < b ? a : b);
const toIso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

/** The known project labels with their explicit evidence attached (`project-knowledge-pg.ts`). Never read from the rolled-up table. */
async function loadKnownProjects(sql: SQL): Promise<string[]> {
  return (await loadProjectKnowledge(sql)).known;
}

export interface LiveCutoffs {
  /** Earliest billable live gateway row per `provider\0identity`. */
  identities: Map<string, number>;
  /** Earliest live row per provider across its pool member identities (any identity that ever served a pool app). */
  pools: Map<GatewayProvider, number>;
}

/**
 * Loads the identity cutoffs and the pool cutoffs in ONE aggregate pass over `gateway_usage`.
 *
 * Eligible pool apps are pre-filtered in a small CTE (a `gateway_apps.target` stored as a JSONB string or object,
 * never the ingest, `e2e-` or `smoke-` apps) and left-joined, so `bool_or` marks every identity that ever served
 * a pool app. The pool cutoff of a provider is the earliest direct cutoff of any of those identities, so a pool
 * member's earlier own traffic is kept. `explicitPoolMembers` overrides the detected members of a provider.
 * Pinned-only accounts that entered the gateway earlier never pull a pool identity to an early cutoff.
 */
export async function loadLiveCutoffs(
  sql: SQL,
  statementMs: number,
  explicitPoolMembers?: ReadonlyMap<GatewayProvider, ReadonlySet<string>>,
): Promise<LiveCutoffs> {
  return sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    return readLiveCutoffs(tx, explicitPoolMembers);
  });
}

async function readLiveCutoffs(
  tx: SQL,
  explicitPoolMembers?: ReadonlyMap<GatewayProvider, ReadonlySet<string>>,
): Promise<LiveCutoffs> {
  const rows = (await tx`
      WITH pool_apps AS (
        SELECT a.name
        FROM gateway_apps a
        WHERE a.name <> ${HISTORICAL_INGEST_APP}
          AND a.name NOT LIKE 'e2e-%'
          AND a.name NOT LIKE 'smoke-%'
          AND (CASE WHEN jsonb_typeof(a.target) = 'string' THEN (a.target #>> '{}')::jsonb ELSE a.target END)->>'kind' = 'pool'
      )
      SELECT u.provider, u.identity, min(u.ts) AS first_ts,
             bool_or(pa.name IS NOT NULL AND u.identity <> '-') AS is_pool_member
      FROM gateway_usage u
      LEFT JOIN pool_apps pa ON pa.name = u.app
      WHERE u.app <> ${HISTORICAL_INGEST_APP}
        AND u.app NOT LIKE 'e2e-%'
        AND u.app NOT LIKE 'smoke-%'
        AND (u.input_tokens > 0 OR u.output_tokens > 0 OR u.cache_read_tokens > 0 OR u.cache_write_tokens > 0 OR u.est_cost_usd > 0)
      GROUP BY u.provider, u.identity`) as Array<CutoffRow & { is_pool_member?: boolean | null }>;
  const identities = new Map<string, number>();
  const pools = new Map<GatewayProvider, number>();
  const lowerPool = (provider: GatewayProvider, ms: number): void => {
    const prev = pools.get(provider);
    if (prev === undefined || ms < prev) pools.set(provider, ms);
  };
  for (const r of rows) {
    const ms = toMs(r.first_ts);
    if (!Number.isFinite(ms)) continue;
    identities.set(`${r.provider}\u0000${r.identity}`, ms);
    if (r.is_pool_member !== true) continue;
    const provider = canonicalGatewayProvider(r.provider);
    if (!provider || explicitPoolMembers?.has(provider)) continue;
    lowerPool(provider, ms);
  }
  if (explicitPoolMembers) {
    for (const [provider, members] of explicitPoolMembers) {
      for (const member of members) {
        const ms = identities.get(`${provider}\u0000${member}`);
        if (ms !== undefined) lowerPool(provider, ms);
      }
    }
  }
  return { identities, pools };
}
const sessionCutoffKey = (provider: string, identity: string, session: string): string => `${provider}\u0000${identity}\u0000${session}`;

async function loadLiveSessionCutoffs(sql: SQL, sessionIds: string[]): Promise<Map<string, number>> {
  if (sessionIds.length === 0) return new Map();
  const rows = (await sql`
    SELECT provider, identity, session_key, min(ts) AS first_ts
    FROM gateway_usage
    WHERE app <> ${HISTORICAL_INGEST_APP}
      AND app NOT LIKE 'e2e-%'
      AND app NOT LIKE 'smoke-%'
      AND (input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR est_cost_usd > 0)
      AND session_key = ANY(${sessionIds}::text[])
    GROUP BY provider, identity, session_key`) as SessionCutoffRow[];
  const out = new Map<string, number>();
  for (const r of rows) {
    const ms = toMs(r.first_ts);
    if (Number.isFinite(ms)) out.set(sessionCutoffKey(r.provider, r.identity, r.session_key), ms);
  }
  return out;
}

interface InsertEventsResult {
  inserted: number;
  /** Rows that were already present and only gained a project label (`repairBlankProject`). */
  updated: number;
  /** The earliest `ts` of an inserted or updated row, else null. */
  minTs: string | null;
}

/**
 * Keeps the first event of each `(ts, historical_key)` pair in a chunk. `ON CONFLICT DO NOTHING` skips a repeated pair on its own,
 * but `DO UPDATE` (`repairBlankProject`) raises Postgres error 21000 ("cannot affect row a second time") when one statement
 * touches the same row twice. Keeping the first occurrence gives both statements the same result. The pair is compared by instant
 * (`Date.parse`), as the unique index compares `ts` as a timestamp.
 */
export function dedupeChunkByConflictKey(chunk: readonly HistoricalUsageEvent[]): HistoricalUsageEvent[] {
  const seen = new Set<string>();
  const out: HistoricalUsageEvent[] = [];
  for (const e of chunk) {
    const parsed = Date.parse(e.ts);
    const key = `${Number.isNaN(parsed) ? e.ts : parsed}\u0000${e.historicalKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

/**
 * Inserts historical events, never overwriting an existing row. With `repairBlankProject`, an existing row whose project is
 * blank gains the project of the same event. A previously disabled row can be reactivated by a verified replay.
 * Replays preserve the original tokens, cost and non-blank project.
 */
export async function insertEventsInTx(tx: SQL, events: readonly HistoricalUsageEvent[], opts: { repairBlankProject?: boolean } = {}): Promise<InsertEventsResult> {
  const result: InsertEventsResult = { inserted: 0, updated: 0, minTs: null };
  if (events.length === 0) return result;
  for (let i = 0; i < events.length; i += HISTORICAL_INGEST_INSERT_BATCH) {
    const chunk = dedupeChunkByConflictKey(events.slice(i, i + HISTORICAL_INGEST_INSERT_BATCH));
    const values = chunk.map((e) => ({
      ts: e.ts,
      app: HISTORICAL_INGEST_APP,
      provider: e.provider,
      identity: e.identity,
      model: e.model,
      input_tokens: e.inputTokens,
      output_tokens: e.outputTokens,
      cache_read_tokens: e.cacheReadTokens,
      cache_write_tokens: e.cacheWriteTokens,
      est_cost_usd: e.estCostUsd,
      status: "ok",
      http_status: 200,
      latency_ms: 0,
      streamed: false,
      session_key: e.sessionKey,
      client: e.client,
      project: e.project,
      route_kind: "model",
      historical_key: e.historicalKey,
    }));
    const rows = (opts.repairBlankProject === true
      ? await tx`
        INSERT INTO gateway_usage ${tx(values)}
        ON CONFLICT (ts, historical_key) WHERE historical_key IS NOT NULL DO UPDATE SET
          historical_active = true,
          project = CASE WHEN COALESCE(trim(gateway_usage.project), '') = '' AND NULLIF(trim(EXCLUDED.project), '') IS NOT NULL
            THEN EXCLUDED.project ELSE gateway_usage.project END
        WHERE gateway_usage.app = EXCLUDED.app AND gateway_usage.provider = EXCLUDED.provider AND gateway_usage.identity = EXCLUDED.identity
          AND (NOT gateway_usage.historical_active OR (COALESCE(trim(gateway_usage.project), '') = ''
            AND NULLIF(trim(EXCLUDED.project), '') IS NOT NULL))
        RETURNING ts, (xmax = 0) AS inserted`
      : await tx`
        INSERT INTO gateway_usage ${tx(values)}
        ON CONFLICT (ts, historical_key) WHERE historical_key IS NOT NULL DO NOTHING
        RETURNING ts, true AS inserted`) as Array<{ ts?: Date | string | null; inserted?: boolean }>;
    let chunkMinTs: string | null = null;
    for (const e of chunk) {
      if (chunkMinTs === null || e.ts < chunkMinTs) chunkMinTs = e.ts;
    }
    for (const row of rows) {
      if (row.inserted === false) result.updated += 1;
      else result.inserted += 1;
      // The statement returns each affected row's `ts`; the earliest event of the chunk bounds it when a row carries none.
      const iso = row.ts === undefined || row.ts === null ? chunkMinTs : toIso(row.ts);
      if (iso !== null && (result.minTs === null || iso < result.minTs)) result.minTs = iso;
    }
  }
  return result;
}

type LineReadResult = { skippedRecords: number } | { miss: string };

/** Frame on raw LF bytes so a split UTF-8 character counts once and decodes with the rest of its record. */
function createLineFeeder(maxLineBytes: number, onLine: (line: string) => boolean | void) {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let carry = new Uint8Array(0);
  let length = 0;
  let discarding = false;
  let stopped = false;
  let firstLine = true;
  let skippedRecords = 0;

  const emit = (bytes: Uint8Array): void => {
    if (skippedRecords > 0) return;
    const decoded = decoder.decode(bytes);
    stopped = onLine(firstLine ? decoded.replace(/^\uFEFF/u, "") : decoded) === true;
    firstLine = false;
  };

  return {
    feed(chunk: Uint8Array): void {
      for (let start = 0; start < chunk.length && !stopped;) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        const size = end - start;
        if (!discarding && length + size > maxLineBytes) {
          skippedRecords += 1;
          discarding = true;
          length = 0;
        }
        if (!discarding) {
          const piece = chunk.subarray(start, end);
          if (length === 0 && newline >= 0) {
            emit(piece);
          } else {
            if (length + size > carry.length) {
              const next = new Uint8Array(Math.min(maxLineBytes, Math.max(length + size, carry.length * 2)));
              next.set(carry.subarray(0, length));
              carry = next;
            }
            carry.set(piece, length);
            length += size;
            if (newline >= 0) emit(carry.subarray(0, length));
          }
        }
        if (newline < 0) break;
        length = 0;
        discarding = false;
        start = newline + 1;
      }
    },
    get stopped(): boolean {
      return stopped;
    },
    get skippedRecords(): number {
      return skippedRecords;
    },
    end(): void {
      if (!stopped && !discarding && length > 0) emit(carry.subarray(0, length));
    },
  };
}

async function streamTranscriptLines(
  parts: readonly PartRow[],
  shippedBytes: number,
  archive: HistoricalIngestArchive,
  objectTimeoutMs: number,
  maxLineBytes: number,
  onLine: (line: string) => boolean | void,
  proof?: CodexCopyProof,
): Promise<LineReadResult> {
  if (parts.length === 0) return { miss: "no_parts" };
  const lines = createLineFeeder(maxLineBytes, onLine);

  let end = 0;
  for (const part of parts) {
    if (Number(part.object_bytes) > MAX_PART_STORED_BYTES) return { miss: "part_too_large" };
    if (Number(part.start_offset) !== end) return { miss: "gap" };
    const stored = await archive.objects.get(part.object_key, { signal: AbortSignal.timeout(objectTimeoutMs) });
    if (!stored || stored.byteLength !== Number(part.object_bytes)) return { miss: "missing_object" };
    const plain = await openPart(
      stored,
      {
        sha256: part.sha256,
        storedSha256: part.stored_sha256,
        encrypted: part.encrypted,
        plainBytes: Number(part.plain_bytes),
      },
      archive.ageIdentity,
    ).catch((err: unknown) => {
      if (err instanceof SealError && err.kind !== "decrypt") return undefined;
      throw err;
    });
    if (!plain) return { miss: "corrupt_part" };
    proof?.feed(plain);
    lines.feed(plain);
    end = Number(part.end_offset);
    if (lines.stopped) return { skippedRecords: lines.skippedRecords };
  }
  if (end !== shippedBytes) return { miss: "incomplete" };
  lines.end();
  return { skippedRecords: lines.skippedRecords };
}

async function streamTranscriptEvents(
  parts: readonly PartRow[],
  shippedBytes: number,
  archive: HistoricalIngestArchive,
  objectTimeoutMs: number,
  maxLineBytes: number,
  extractor: HistoricalTranscriptExtractor,
  tool: string,
  proof?: CodexCopyProof,
): Promise<{ events: HistoricalUsageEvent[]; skippedRecords: number; codexHeader?: string | null } | { miss: string }> {
  let codexHeader: string | null | undefined;
  const res = await streamTranscriptLines(parts, shippedBytes, archive, objectTimeoutMs, maxLineBytes, (line) => {
    if (tool === "codex" && codexHeader === undefined) codexHeader = parseMetaLine(line)?.id ?? null;
    extractor.pushLine(line);
  }, proof);
  if ("miss" in res) return res;
  // A missing record can change subsequent event keys, model context or project evidence.
  return { events: res.skippedRecords === 0 ? extractor.finish() : [], skippedRecords: res.skippedRecords, codexHeader };
}

function providerLiveCutoffsFrom(liveCutoffs: ReadonlyMap<string, number>): Map<GatewayProvider, number> {
  const out = new Map<GatewayProvider, number>();
  for (const [key, ms] of liveCutoffs) {
    const provider = key.split("\u0000")[0] as GatewayProvider;
    const prev = out.get(provider);
    if (prev === undefined || ms < prev) out.set(provider, ms);
  }
  return out;
}

/**
 * Per-day transcript (`tr:`) totals. The `priced_*` sums count tokens of rows with a positive cost only: a row with no price
 * (`est_cost_usd IS NULL`) or a zero price holds spend that only the host history reports, so it never covers a host cost.
 */
async function loadTranscriptCoverage(
  tx: SQL,
  zone: string,
  beforeRepairId: string | null = null,
): Promise<HistoricalTranscriptTotal[]> {
  const rows = (await tx`
      SELECT provider, identity, to_char(ts AT TIME ZONE ${zone}::text, 'YYYY-MM-DD') AS day,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(est_cost_usd), 0) AS est_cost_usd,
        COALESCE(SUM(input_tokens) FILTER (WHERE est_cost_usd IS NOT NULL AND est_cost_usd > 0), 0) AS priced_input_tokens,
        COALESCE(SUM(output_tokens) FILTER (WHERE est_cost_usd IS NOT NULL AND est_cost_usd > 0), 0) AS priced_output_tokens,
        COALESCE(SUM(cache_read_tokens) FILTER (WHERE est_cost_usd IS NOT NULL AND est_cost_usd > 0), 0) AS priced_cache_read_tokens,
        COALESCE(SUM(cache_write_tokens) FILTER (WHERE est_cost_usd IS NOT NULL AND est_cost_usd > 0), 0) AS priced_cache_write_tokens
      FROM gateway_usage g
      WHERE historical_active AND app = ${HISTORICAL_INGEST_APP}
        AND historical_key LIKE 'tr:%'
        AND (${beforeRepairId}::bigint IS NULL OR NOT EXISTS (
          SELECT 1 FROM gateway_usage_historical_audit a
          WHERE a.repair_id = ${beforeRepairId}::bigint AND a.table_name = 'gateway_usage'
            AND a.ts = g.ts AND a.historical_key = g.historical_key
            AND NOT COALESCE((a.old_row->>'historical_active')::boolean, false)
            AND (a.new_row->>'historical_active')::boolean
        ))
      GROUP BY 1, 2, 3`) as Record<string, unknown>[];
  const out: HistoricalTranscriptTotal[] = [];
  for (const r of rows) {
    const provider = canonicalGatewayProvider(String(r.provider ?? ""));
    if (!provider || !r.day) continue;
    out.push({
      provider,
      identity: String(r.identity ?? ""),
      day: String(r.day),
      inputTokens: Number(r.input_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      cacheReadTokens: Number(r.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(r.cache_write_tokens ?? 0),
      estCostUsd: Number(r.est_cost_usd ?? 0),
      pricedInputTokens: Number(r.priced_input_tokens ?? 0),
      pricedOutputTokens: Number(r.priced_output_tokens ?? 0),
      pricedCacheReadTokens: Number(r.priced_cache_read_tokens ?? 0),
      pricedCacheWriteTokens: Number(r.priced_cache_write_tokens ?? 0),
    });
  }
  return out;
}

/** Stable fingerprint of effective alias evidence. An empty set has its own value. */
export function bedrockRegistryFingerprint(
  registry: readonly BedrockIdentityNames[],
  registries?: HistoricalBedrockRegistrySnapshot["registries"],
): string {
  const rows = registry
    .map(({ name, aliases }) => JSON.stringify([name, [...new Set(aliases ?? [])].sort()]))
    .sort();
  const prefix = registries === undefined ? "v1" : `v2:${[...registries].sort().join(",")}`;
  return `${prefix}:${createHash("sha256").update(rows.join("\n")).digest("hex")}`;
}

function requireKnownBedrockRegistries(
  fingerprints: Iterable<string>,
  available: HistoricalBedrockRegistrySnapshot["registries"],
): void {
  for (const fingerprint of fingerprints) {
    if (!fingerprint.startsWith("v2:")) continue;
    const known = fingerprint.split(":")[1]!.split(",").filter(Boolean);
    for (const tool of known) {
      if (!available.some((present) => present === tool)) {
        throw new Error(`could not read the previously seen ${tool} identity registry`);
      }
    }
  }
}

const isLegacyBedrockFingerprint = (fingerprint: string): boolean => /^v1:[0-9a-f]{64}$/.test(fingerprint);

/**
 * Unpriced Codex transcript days including their blank share, for Bedrock identities. The evidence
 * `extractHistoricalHistoryEvents` uses to attribute priced `hh:bedrock:...` days to projects.
 */
export async function loadUnpricedProjectDays(tx: SQL, zone: string, names: readonly string[], proof?: ArchiveProof): Promise<UnpricedProjectDayTotal[]> {
  if (names.length === 0) return [];
  // A conflicting archive key cannot name a project. Keep its tokens in the day denominator.
  const rows = (await tx.unsafe(`
      SELECT identity, to_char(ts AT TIME ZONE $1::text, 'YYYY-MM-DD') AS day,
        CASE WHEN ${historicalSessionProof.session} IS NOT NULL THEN COALESCE(lower(trim(project)), '') ELSE '' END AS project,
        CASE WHEN ${historicalSessionProof.missingReference} AND NULLIF(trim(project), '') IS NOT NULL
             THEN ${historicalSessionProof.session} END AS needs_archive,
        COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens
      FROM gateway_usage g ${historicalSessionProof.join}
      WHERE historical_active AND app = $2
        AND historical_key LIKE 'tr:%'
        AND provider = 'codex'
        AND COALESCE(est_cost_usd, 0) = 0
        AND identity = ANY($3::text[])
      GROUP BY 1, 2, 3, 4`, [zone, HISTORICAL_INGEST_APP, [...names]])) as Record<string, unknown>[];
  const pending = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!r.needs_archive) continue;
    const identity = String(r.identity);
    const sessions = pending.get(identity) ?? new Set<string>();
    sessions.add(String(r.needs_archive));
    pending.set(identity, sessions);
  }
  const verified = new Map<string, Set<string>>();
  for (const [identity, sessions] of pending) {
    // A pair the stored proof covers needs no archive read. Any other pair is read now and reported as missing from the stored rows.
    const unknown = new Set<string>();
    const archived = new Set<string>();
    for (const session of sessions) {
      const known = proof?.pairs.get(identity)?.get(session);
      if (known === undefined) unknown.add(session);
      else if (known) archived.add(session);
    }
    if (unknown.size > 0) {
      const live = await archivedCodexSessions(tx, identity, unknown);
      for (const session of unknown) {
        if (live.has(session)) archived.add(session);
        if (proof) {
          proof.missing.add(identity);
          const known = proof.pairs.get(identity) ?? new Map<string, boolean>();
          known.set(session, live.has(session));
          proof.pairs.set(identity, known);
        }
      }
    }
    verified.set(identity, archived);
  }

  // Recombine split groups after checking the archive. Every token remains in the account-day denominator.
  const out = new Map<string, UnpricedProjectDayTotal>();
  for (const r of rows) {
    if (!r.day) continue;
    const identity = String(r.identity ?? "");
    const day = String(r.day);
    const project = r.needs_archive && !verified.get(identity)?.has(String(r.needs_archive)) ? "" : String(r.project);
    const key = JSON.stringify([identity, day, project]);
    const total = out.get(key) ?? { identity, day, project, tokens: 0 };
    total.tokens += Number(r.tokens ?? 0);
    out.set(key, total);
  }
  return [...out.values()];
}

/**
 * The archive proof of the Bedrock shares: for every pending (account, session) pair of the given accounts, whether the Codex archive
 * holds a record of that session for that account. `pairs` is the proof; `missing` names the accounts whose stored rows lacked a pair
 * that the ledger named (the publisher reseeds those accounts, so one read of the ledger repairs the rows).
 */
export interface ArchiveProof {
  pairs: Map<string, Map<string, boolean>>;
  missing: Set<string>;
}

const EMPTY_PROOF = (): ArchiveProof => ({ pairs: new Map(), missing: new Set() });

/** Rows to recheck in one refresh. More dirty rows wait for the next tick, and readers check them directly meanwhile. */
const ARCHIVE_PROOF_REFRESH_LIMIT = 1000;

interface ProofRow { identity: string; session: string; archived: boolean | null; dirty: boolean; ledger_dirty: boolean; version: string | number }

/** Pending (account, session) pairs of the ledger: the rows whose project needs archive proof for a missing session reference. */
async function pendingLedgerPairs(db: SQL, names: readonly string[]): Promise<Array<{ identity: string; session: string }>> {
  if (names.length === 0) return [];
  return (await db.unsafe(`
      SELECT DISTINCT identity, ${historicalSessionProof.session} AS session
      FROM gateway_usage g ${historicalSessionProof.join}
      WHERE historical_active AND app = $1
        AND historical_key LIKE 'tr:%'
        AND provider = 'codex'
        AND COALESCE(est_cost_usd, 0) = 0
        AND identity = ANY($2::text[])
        AND ${historicalSessionProof.missingReference} AND NULLIF(trim(project), '') IS NOT NULL
        AND ${historicalSessionProof.session} IS NOT NULL`, [HISTORICAL_INGEST_APP, [...names]])) as Array<{ identity: string; session: string }>;
}

const groupSessions = (rows: ReadonlyArray<{ identity: string; session: string }>): Map<string, Set<string>> => {
  const out = new Map<string, Set<string>>();
  for (const { identity, session } of rows) out.set(identity, (out.get(identity) ?? new Set<string>()).add(session));
  return out;
};

/** Digest of one proof. An empty proof has no digest, which keeps the state of a ledger without pending references. */
export function archiveProofDigest(proof: ArchiveProof): string {
  const lines: string[] = [];
  for (const [identity, sessions] of proof.pairs) for (const [session, archived] of sessions) lines.push(JSON.stringify([identity, session, archived]));
  return lines.length === 0 ? "" : createHash("sha256").update(lines.sort().join("\n")).digest("hex");
}

/**
 * Read the proof for these accounts. It reads the stored dependency rows of seeded accounts, so only rows marked dirty need an archive
 * read (one batched read per `EVIDENCE_BATCH` sessions), and an idle ledger needs none. Accounts not seeded yet read the ledger for
 * their pending pairs, as before the rows existed. A pair that stopped being pending is left out of the proof.
 * It never writes: a reader inside a repeatable-read transaction cannot lose or fork a marker.
 */
export async function resolveArchiveProof(db: SQL, names: readonly string[]): Promise<ArchiveProof> {
  const proof = EMPTY_PROOF();
  if (names.length === 0) return proof;
  const seeded = new Set((await db`SELECT identity FROM gateway_usage_archive_proof_seed WHERE identity = ANY(${[...names]}::text[])` as Array<{ identity: string }>)
    .map((row) => row.identity));
  const stored = seeded.size === 0 ? [] : (await db`
    SELECT identity, session, archived, dirty, ledger_dirty, version FROM gateway_usage_archive_proof
    WHERE identity = ANY(${[...seeded]}::text[])`) as ProofRow[];
  const unread = new Map<string, Set<string>>();
  const want = (identity: string, session: string): void => {
    unread.set(identity, (unread.get(identity) ?? new Set<string>()).add(session));
  };
  const setPair = (identity: string, session: string, archived: boolean): void => {
    const sessions = proof.pairs.get(identity) ?? new Map<string, boolean>();
    sessions.set(session, archived);
    proof.pairs.set(identity, sessions);
  };
  // Only a row that a ledger change marked can be a pair that is no longer pending. Check just those, per account.
  const marked = groupSessions(stored.filter((row) => row.ledger_dirty));
  const stillPending = new Map<string, Set<string>>();
  for (const [identity, sessions] of marked) {
    for (const row of await pendingLedgerPairs(db, [identity])) if (sessions.has(row.session)) stillPending.set(identity, (stillPending.get(identity) ?? new Set<string>()).add(row.session));
  }
  for (const row of stored) {
    if (row.ledger_dirty && !stillPending.get(row.identity)?.has(row.session)) continue;
    if (row.dirty || row.archived === null) want(row.identity, row.session);
    else setPair(row.identity, row.session, row.archived);
  }
  const unseeded = names.filter((name) => !seeded.has(name));
  for (const { identity, session } of await pendingLedgerPairs(db, unseeded)) want(identity, session);
  for (const [identity, sessions] of unread) {
    const archived = await archivedCodexSessions(db, identity, sessions);
    for (const session of sessions) setPair(identity, session, archived.has(session));
  }
  return proof;
}

/** The published account names and proof digest. A ledger that never published has none. */
async function readProofPublication(db: SQL): Promise<{ names: string[]; digest: string }> {
  const [row] = (await db`SELECT names, digest FROM gateway_usage_archive_proof_publication WHERE id = 1`) as Array<{ names: string[]; digest: string }>;
  return { names: row?.names ?? [], digest: row?.digest ?? "" };
}

/**
 * Whether the archive proof differs from the one the last complete publication used. It checks the accounts of that publication, aliases
 * included, so it needs no registry. Proof of other accounts, tools and sessions marks nothing, and clean rows read no archive.
 */
async function archiveProofStale(db: SQL): Promise<boolean> {
  const published = await readProofPublication(db);
  if (published.names.length === 0) return false;
  return archiveProofDigest(await resolveArchiveProof(db, published.names)) !== published.digest;
}

/**
 * Bring the stored dependency rows of the published accounts up to date, outside any publication transaction. It seeds accounts that
 * have no rows yet, drops rows that stopped being pending, and rereads the archive only for marked rows. A result is stored only if
 * no marker arrived since it was read (the version still matches), so a change during the read keeps its row marked.
 * Failure is safe: readers check marked rows themselves.
 */
export async function refreshArchiveProof(sql: SQL, { limit = ARCHIVE_PROOF_REFRESH_LIMIT, statementMs }: { limit?: number; statementMs?: number } = {}): Promise<{ seeded: number; rechecked: number; dropped: number }> {
  const out = { seeded: 0, rechecked: 0, dropped: 0 };
  const { names } = await readProofPublication(sql);
  if (names.length === 0) return out;
  const seeded = new Set((await sql`SELECT identity FROM gateway_usage_archive_proof_seed WHERE identity = ANY(${[...names]}::text[])` as Array<{ identity: string }>)
    .map((row) => row.identity));
  for (const identity of names.filter((name) => !seeded.has(name))) {
    // A session can resolve after the scan but before its dependency exists for the trigger to mark.
    // Recheck newly seeded pairs against the ledger before accepting archive evidence.
    await sql.begin(async (tx) => {
      if (statementMs !== undefined) await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
      const pairs = await pendingLedgerPairs(tx, [identity]);
      if (pairs.length > 0) {
        await tx`INSERT INTO gateway_usage_archive_proof (identity, session, ledger_dirty)
          SELECT ${identity}, session, true FROM unnest(${pairs.map((pair) => pair.session)}::text[]) AS pending(session)
          ON CONFLICT DO NOTHING`;
      }
      await tx`INSERT INTO gateway_usage_archive_proof_seed (identity) VALUES (${identity}) ON CONFLICT DO NOTHING`;
      out.seeded += pairs.length;
    });
  }
  const open = (await sql`
    SELECT identity, session, archived, dirty, ledger_dirty, version FROM gateway_usage_archive_proof
    WHERE identity = ANY(${[...names]}::text[]) AND (dirty OR ledger_dirty)
    ORDER BY identity, session LIMIT ${limit}`) as ProofRow[];
  if (open.length === 0) return out;
  const marked = groupSessions(open.filter((row) => row.ledger_dirty));
  const stillPending = new Map<string, Set<string>>();
  for (const [identity, sessions] of marked) {
    for (const row of await pendingLedgerPairs(sql, [identity])) if (sessions.has(row.session)) stillPending.set(identity, (stillPending.get(identity) ?? new Set<string>()).add(row.session));
  }
  const drop = open.filter((row) => row.ledger_dirty && !stillPending.get(row.identity)?.has(row.session));
  for (const row of drop) {
    out.dropped += (await sql`DELETE FROM gateway_usage_archive_proof WHERE identity = ${row.identity} AND session = ${row.session} AND version = ${row.version}::bigint RETURNING 1`).length;
  }
  const dropped = new Set(drop.map((row) => JSON.stringify([row.identity, row.session])));
  const read = groupSessions(open.filter((row) => !dropped.has(JSON.stringify([row.identity, row.session]))));
  for (const [identity, sessions] of read) {
    const versions = new Map(open.filter((row) => row.identity === identity).map((row) => [row.session, String(row.version)]));
    const archived = await archivedCodexSessions(sql, identity, sessions);
    const list = [...sessions];
    out.rechecked += (await sql`
      UPDATE gateway_usage_archive_proof d
      SET archived = u.archived, dirty = false, ledger_dirty = false, checked_at = now()
      FROM unnest(${list}::text[], ${list.map((session) => versions.get(session)!)}::bigint[], ${list.map((session) => archived.has(session))}::boolean[])
        AS u(session, version, archived)
      WHERE d.identity = ${identity} AND d.session = u.session AND d.version = u.version
      RETURNING 1`).length;
  }
  return out;
}

const hasBedrockHistory = async (tx: SQL): Promise<boolean> => (await tx`
  SELECT EXISTS (
    SELECT 1 FROM gateway_usage_history
    WHERE source IN ('host-snapshot-daily', 'host-snapshot-daily-tokens', 'host-snapshot-models')
      AND lower(trim(provider)) IN ('bedrock', 'aws-bedrock')
  ) AS present`)[0]?.present === true;

interface HistoryReconcileOptions {
  getCutoffs: () => Promise<LiveCutoffs>;
  loadBedrockIdentities?: HistoricalIngestOptions["loadBedrockIdentities"];
}

const EMPTY_RECONCILE = { inserted: 0, minTs: null as string | null, skipped: false };

const readInputs = async (db: SQL) => (await db`
  WITH latest AS (
    SELECT h.source, max(h.generation) AS generation
    FROM gateway_usage_history h
    WHERE h.source IN ('host-snapshot-daily', 'host-snapshot-daily-tokens', 'host-snapshot-models')
    GROUP BY h.source
  )
  SELECT l.source, l.generation, md5(string_agg(extract(epoch FROM h.imported_at)::text, ',' ORDER BY h.provider, h.identity, h.day, h.model)) AS watermark
  FROM latest l JOIN gateway_usage_history h USING (source, generation)
  GROUP BY l.source, l.generation ORDER BY l.source`) as Array<{ source: string; generation: Date | string; watermark: string }>;
const readState = async (db: SQL) => (await db`
  SELECT source, generation, reconcile_version, bedrock_registry_fingerprint, input_watermark, blocked_accounts
  FROM gateway_usage_historical_history_state`) as Array<{
    source: string; generation: Date | string; reconcile_version: number;
    bedrock_registry_fingerprint: string; input_watermark: string | null; blocked_accounts: number;
  }>;
const stale = (inputs: Awaited<ReturnType<typeof readInputs>>, done: Awaited<ReturnType<typeof readState>>) =>
  inputs.some((input) => {
    const row = done.find((r) => r.source === input.source);
    return !row || toIso(row.generation) !== toIso(input.generation) ||
      Number(row.reconcile_version) < HISTORICAL_HISTORY_RECONCILE_VERSION || row.input_watermark !== input.watermark || row.blocked_accounts > 0;
  });

async function readLatestHistory(tx: SQL): Promise<UsageHistoryStored[]> {
  const historyRows = (await tx`
    SELECT h.source, h.generation, h.provider, h.identity, to_char(h.day, 'YYYY-MM-DD') AS day, h.model,
      h.input_tokens, h.output_tokens, h.cache_read_tokens, h.cache_write_tokens, h.messages, h.est_cost_usd,
      to_char(h.first_day, 'YYYY-MM-DD') AS first_day, to_char(h.last_day, 'YYYY-MM-DD') AS last_day, h.zone, h.imported_at
    FROM gateway_usage_history h
    WHERE h.source IN ('host-snapshot-daily', 'host-snapshot-daily-tokens', 'host-snapshot-models')
      AND h.generation = (SELECT max(m.generation) FROM gateway_usage_history m WHERE m.source = h.source)`) as Record<string, unknown>[];

  return historyRows.map((r) => ({
    source: String(r.source),
    generation: toIso(r.generation as Date | string),
    provider: String(r.provider),
    identity: String(r.identity),
    day: r.day === null || r.day === undefined ? null : String(r.day),
    model: r.model === null || r.model === undefined ? null : String(r.model),
    inputTokens: Number(r.input_tokens),
    outputTokens: Number(r.output_tokens),
    cacheReadTokens: Number(r.cache_read_tokens),
    cacheWriteTokens: Number(r.cache_write_tokens),
    messages: Number(r.messages),
    estCostUsd: Number(r.est_cost_usd),
    firstDay: r.first_day === null || r.first_day === undefined ? null : String(r.first_day),
    lastDay: r.last_day === null || r.last_day === undefined ? null : String(r.last_day),
    zone: String(r.zone),
    importedAt: toIso(r.imported_at as Date | string),
  }));
}

/** Compare the same snapshot costs with and without verified aliases. No account details leave this function. */
function monthlyBedrockPreview(direct: HistoricalUsageEvent[], registered: HistoricalUsageEvent[], unverified: Set<string>) {
  const months = new Map<string, { month: string; total: number; direct: number; attributed: number; blank: number }>();
  for (const [isDirect, events] of [[true, direct], [false, registered]] as const) {
    for (const event of events) {
      const cost = event.estCostUsd ?? 0;
      if (!(cost > 0)) continue;
      const month = event.ts.slice(0, 7);
      const row = months.get(month) ?? { month, total: 0, direct: 0, attributed: 0, blank: 0 };
      const named = event.project && !unverified.has(JSON.stringify([event.identity, event.ts.slice(0, 10)]));
      if (isDirect) {
        row.total += cost;
        if (named) row.direct += cost;
      } else if (named) row.attributed += cost;
      else row.blank += cost;
      months.set(month, row);
    }
  }
  return [...months.values()].sort((a, b) => a.month.localeCompare(b.month));
}

async function pausedCoverage(tx: SQL, registry?: HistoricalBedrockRegistrySnapshot) {
  const source = await readLatestHistory(tx);
  const coverage = await inspectSnapshotCoverage(tx, source);
  if (coverage.snapshotZones !== 1) return { ...coverage, bedrockEvidence: null };
  const bedrock = source.filter(row => canonicalGatewayProvider(row.provider) === "bedrock");
  const identities = registry?.registries.includes("Bedrock") && registry.registries.includes("Codex") ? registry.identities : undefined;
  const hosts = new Set(bedrock.map(row => row.identity));
  const names = [...new Set([...hosts, ...(identities ?? []).flatMap(({ name, aliases }) => {
    const group = [name, ...(aliases ?? [])];
    return group.some(account => hosts.has(account)) ? group : [];
  })])];
  const unpricedProjectDays = await loadUnpricedProjectDays(tx, source[0]!.zone || "UTC", names, await resolveArchiveProof(tx, names));
  // Model costs can be distributed across token days. A fallback model date alone is not day evidence.
  const weightedDays = new Set(bedrock.filter(row => row.source === "host-snapshot-daily-tokens" &&
    row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens > 0)
    .map(row => JSON.stringify([row.identity, row.day])));
  // A complete span of the same model can mask a merged fallback in the interval index.
  const unverified = new Set<string>();
  const projected = extractHistoricalHistoryEvents(bedrock, new Map(), {
    unpricedProjectDays,
    onUnsupportedBedrockDay: (identity, day) => unverified.add(JSON.stringify([identity, day])),
  });
  const coversModelDay = snapshotModelDayCheck(bedrock);
  const direct = indexBedrockProjectDays(unpricedProjectDays);
  const accountDays = new Map<string, { identity: string; day: string; named: number; blank: number }>();
  const totals = new Map<string, number>();
  const unmatchedAccountDays = { unverifiedModel: 0, noHostTokens: 0, noCodexTokens: 0, noProject: 0, tokenMismatch: 0, noPricedShare: 0 };
  const previewCostUsd = { total: 0, attributed: 0, partialBlank: 0, unmatched: { ...unmatchedAccountDays } };
  let matchedAccountDays = 0;
  for (const event of projected) {
    const day = event.ts.slice(0, 10);
    const key = JSON.stringify([event.identity, day]);
    totals.set(key, (totals.get(key) ?? 0) + event.inputTokens + event.outputTokens);
    const modelDay = event.historicalKey.startsWith("hh:models:");
    // The splitter compares the whole account day. Even an unpriced fallback can change its token match.
    if (modelDay && (!weightedDays.has(key) || !coversModelDay(event.provider, event.identity, event.model, day))) {
      unverified.add(key);
    }
    const cost = event.estCostUsd ?? 0;
    if (!(cost > 0)) continue;
    previewCostUsd.total += cost;
    // A fallback has no verified day to count, but its cost still belongs in the preview.
    if (modelDay && !weightedDays.has(key)) {
      previewCostUsd.unmatched.unverifiedModel += cost;
      continue;
    }
    const amounts = accountDays.get(key) ?? { identity: event.identity, day, named: 0, blank: 0 };
    if (event.project) amounts.named += cost;
    else amounts.blank += cost;
    accountDays.set(key, amounts);
  }
  let partiallyMatchedAccountDays = 0;
  for (const [key, { identity, day, named, blank }] of accountDays) {
    if (named > 0 && !unverified.has(key)) {
      matchedAccountDays++;
      previewCostUsd.attributed += named;
      previewCostUsd.partialBlank += blank;
      if (blank > 0) partiallyMatchedAccountDays++;
      continue;
    }
    const reason = unverified.has(key) ? "unverifiedModel" :
      bedrockDayRejection(totals.get(key) ?? 0, direct.get(day)?.get(identity)) ?? "noPricedShare";
    unmatchedAccountDays[reason]++;
    previewCostUsd.unmatched[reason] += named + blank;
  }
  const bedrockAliasPreview = identities ? monthlyBedrockPreview(projected,
    extractHistoricalHistoryEvents(bedrock, new Map(), { unpricedProjectDays, bedrockIdentities: identities }), unverified) : null;
  return { ...coverage, ...(registry ? { bedrockAliasPreview } : {}), bedrockEvidence: {
    previewCostUsd, unmatchedAccountDays, partiallyMatchedAccountDays,
    pricedAccountDays: accountDays.size, matchedAccountDays, unverifiedModelDays: unverified.size,
  } };
}

/** Check the same stored inputs as the publisher. Never expose registry names or fingerprints. */
export async function readHistoryPublication(tx: SQL, registry?: HistoricalBedrockRegistrySnapshot) {
  const [control] = await tx`SELECT paused FROM gateway_usage_history_repair_control WHERE id = 1`;
  const inputs = await readInputs(tx);
  const state = await readState(tx);
  // The proof covers the accounts of the last publication and applies to every source alike.
  const proofStale = inputs.length > 0 && await hasBedrockHistory(tx) && await archiveProofStale(tx);
  return {
    paused: typeof control?.paused === "boolean" ? control.paused : null,
    requiredVersion: HISTORICAL_HISTORY_RECONCILE_VERSION,
    snapshotSources: inputs.length,
    staleSources: inputs.filter(input => proofStale || stale([input], state)).length,
    missingSources: state.filter(row => !inputs.some(input => input.source === row.source)).length,
    ...(control?.paused === true ? { coverage: await pausedCoverage(tx, registry) } : {}),
    // Each source records the same batch count.
    blockedAccounts: Math.max(0, ...state.map(row => Number(row.blocked_accounts))),
  };
}

async function reconcileHistoryInTx(
  tx: SQL,
  { getCutoffs, loadBedrockIdentities }: HistoryReconcileOptions,
  archive?: ArchiveRepair,
): Promise<{ inserted: number; minTs: string | null; skipped: boolean; published?: boolean }> {
  const [control] = await tx`SELECT paused FROM gateway_usage_history_repair_control WHERE id = 1 FOR UPDATE`;
  if (control?.paused) {
    if (archive) throw new ArchiveRepairDeferred("host-history publication is paused");
    return EMPTY_RECONCILE;
  }
  const hasBedrock = await hasBedrockHistory(tx);
  const inputs = await readInputs(tx);
  if (inputs.length === 0) {
    if (archive) throw new ArchiveRepairDeferred("host-history snapshots are unavailable");
    return EMPTY_RECONCILE;
  }
  const current = await readState(tx);
  const snapshot = hasBedrock ? await loadBedrockIdentities?.() : undefined;
  const available = snapshot?.registries ?? [];
  const bedrockIdentities = snapshot?.identities ?? [];
  const previousFingerprints = new Map(current.map((row) => [row.source, row.bedrock_registry_fingerprint ?? ""]));
  const legacyOriginUnknown = hasBedrock && !(available.includes("Bedrock") && available.includes("Codex"));
  if (hasBedrock) {
    requireKnownBedrockRegistries(previousFingerprints.values(), available);
    if (legacyOriginUnknown) {
      const legacyFingerprint = bedrockRegistryFingerprint(bedrockIdentities);
      if ([...previousFingerprints.values()].some((value) => isLegacyBedrockFingerprint(value) && value !== legacyFingerprint)) {
        throw new Error("could not verify the legacy Bedrock alias evidence with the available identity registries");
      }
    }
  }
  const fingerprint = snapshot ? bedrockRegistryFingerprint(bedrockIdentities, available) : "";
  const fingerprintFor = (source: string): string => {
    const previous = previousFingerprints.get(source) ?? "";
    return legacyOriginUnknown && isLegacyBedrockFingerprint(previous) ? previous : fingerprint || previous;
  };
  const registryChanged = inputs.some((r) => fingerprintFor(r.source) !== (previousFingerprints.get(r.source) ?? ""));
  if (!archive && !stale(inputs, current) && !registryChanged && !(hasBedrock && await archiveProofStale(tx))) return EMPTY_RECONCILE;
  const mapped = await readLatestHistory(tx);
  const zones = new Set(mapped.map((r) => r.zone || "UTC"));
  if (zones.size !== 1) throw new Error("host-history reconciliation needs one snapshot time zone");
  const historyZone = mapped[0]!.zone || "UTC";
  new Intl.DateTimeFormat("en-US", { timeZone: historyZone });
  const transcriptTotals = await loadTranscriptCoverage(tx, historyZone);
  const bedrockHistory = mapped.filter((r) => canonicalGatewayProvider(r.provider) === "bedrock");
  const bedrockNames = new Set([
    ...bedrockHistory.map((row) => row.identity),
    ...bedrockIdentities.flatMap(({ name, aliases }) => [name, ...(aliases ?? [])]),
  ]);
  const proofNames = [...bedrockNames].sort();
  const archiveProof = await resolveArchiveProof(tx, proofNames);
  const unpricedProjectDays = await loadUnpricedProjectDays(tx, historyZone, proofNames, archiveProof);

  const { identities: liveCutoffs, pools: poolLiveCutoffs } = await getCutoffs();
  const liveFirstDayByKey = new Map<string, string>();
  for (const [k, ms] of liveCutoffs) {
    liveFirstDayByKey.set(k, dayInZone(new Date(ms), historyZone));
  }
  const projectHistory = (totals: HistoricalTranscriptTotal[]) => extractHistoricalHistoryEvents(mapped, liveFirstDayByKey, {
    transcriptTotals: totals,
    unpricedProjectDays,
    bedrockIdentities,
    liveFirstMsByKey: liveCutoffs,
    poolLiveFirstMsByProvider: poolLiveCutoffs,
  });

  const evidence = inputs.map((input) => ({ ...input, bedrockRegistryFingerprint: fingerprintFor(input.source), zone: historyZone }));
  if (archive) {
    await tx`UPDATE gateway_usage_history_repairs SET inputs = ${JSON.stringify(evidence)}::text::jsonb WHERE id = ${archive.id}::bigint`;
  }
  const { inserted, minTs, blockedAccounts } = await publishHistoricalRepair(
    tx, evidence, mapped, projectHistory(transcriptTotals), HISTORICAL_HISTORY_RECONCILE_VERSION,
    archive && {
      ...archive,
      projectBeforeActivation: async () => projectHistory(await loadTranscriptCoverage(tx, historyZone, archive.id)),
    },
  );
  for (const r of inputs) {
    const genIso = toIso(r.generation);
    await tx`
      INSERT INTO gateway_usage_historical_history_state (source, generation, reconcile_version, bedrock_registry_fingerprint, input_watermark, events_ingested, blocked_accounts, updated_at)
      VALUES (${r.source}, ${genIso}::timestamptz, ${HISTORICAL_HISTORY_RECONCILE_VERSION}, ${fingerprintFor(r.source)}, ${blockedAccounts === 0 ? r.watermark : null}, ${inserted}, ${blockedAccounts}, now())
      ON CONFLICT (source) DO UPDATE SET
        generation = CASE WHEN EXCLUDED.blocked_accounts = 0 THEN EXCLUDED.generation
          ELSE gateway_usage_historical_history_state.generation END,
        reconcile_version = CASE WHEN EXCLUDED.blocked_accounts = 0 THEN EXCLUDED.reconcile_version
          ELSE gateway_usage_historical_history_state.reconcile_version END,
        bedrock_registry_fingerprint = CASE WHEN EXCLUDED.blocked_accounts = 0 THEN EXCLUDED.bedrock_registry_fingerprint
          ELSE gateway_usage_historical_history_state.bedrock_registry_fingerprint END,
        input_watermark = COALESCE(EXCLUDED.input_watermark, gateway_usage_historical_history_state.input_watermark),
        events_ingested = EXCLUDED.events_ingested,
        blocked_accounts = EXCLUDED.blocked_accounts,
        updated_at = now()`;
  }
  // Record the proof only for a complete publication, so a blocked one stays stale and retries with the same evidence.
  if (blockedAccounts === 0) {
    await tx`
      INSERT INTO gateway_usage_archive_proof_publication (id, names, digest, published_at)
      VALUES (1, ${proofNames}::text[], ${archiveProofDigest(archiveProof)}, now())
      ON CONFLICT (id) DO UPDATE SET names = EXCLUDED.names, digest = EXCLUDED.digest, published_at = EXCLUDED.published_at`;
  }
  // The stored rows lacked pairs that the ledger named. Seed those accounts again so the next read finds them.
  if (archiveProof.missing.size > 0) {
    await tx`DELETE FROM gateway_usage_archive_proof_seed WHERE identity = ANY(${[...archiveProof.missing]}::text[])`;
  }
  return { inserted, minTs, skipped: false, published: true };
}

async function reconcileHistoryPass(
  sql: SQL,
  getCutoffs: (tx: SQL) => Promise<LiveCutoffs>,
  statementMs: number,
  lockMs: number,
  loadBedrockIdentities?: HistoricalIngestOptions["loadBedrockIdentities"],
): Promise<{ inserted: number; minTs: string | null; skipped: boolean }> {
  // The proof rows are filled outside the publication transaction and never block it. Readers check any row left marked.
  const warmProof = async (): Promise<void> => {
    try {
      const [control] = await sql`SELECT paused FROM gateway_usage_history_repair_control WHERE id = 1`;
      if (!control?.paused) await refreshArchiveProof(sql, { statementMs });
    } catch (error) {
      console.warn(`historical ingest: archive proof refresh failed: ${error instanceof Error ? error.name : "error"}`);
    }
  };
  await warmProof();
  const result = await sql.begin(async (tx): Promise<{ inserted: number; minTs: string | null; skipped: boolean; published?: boolean }> => {
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
    await tx`SET LOCAL TIME ZONE 'UTC'`;
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    const [lock] = await tx`SELECT pg_try_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY}) AS got`;
    if (!lock?.got) return { ...EMPTY_RECONCILE, skipped: true };
    return reconcileHistoryInTx(tx, { getCutoffs: () => getCutoffs(tx), loadBedrockIdentities });
  });
  // A publication names new accounts and pairs. Store their proof now so that the next tick starts clean.
  if (result.published) await warmProof();
  return result;
}

type ArchiveKind = "session" | "transcript";

function readSessionParts(sql: SQL, ids: string[], lock = false): Promise<SessionPartDbRow[]> {
  return sql`
      SELECT file_id::text, start_offset, end_offset, plain_bytes, object_bytes, plain_sha256, object_key
      FROM ais_session_part
      WHERE file_id = ANY(${ids}::bigint[])
      ORDER BY file_id, start_offset
      ${lock ? sql`FOR SHARE` : sql``}` as Promise<SessionPartDbRow[]>;
}

function readTranscriptParts(sql: SQL, ids: string[], lock = false): Promise<PartRow[]> {
  return sql`
      SELECT file_id::text, start_offset, end_offset, plain_bytes, object_bytes, sha256, stored_sha256, encrypted, object_key
      FROM ais_transcript_part
      WHERE file_id = ANY(${ids}::bigint[])
      ORDER BY file_id, start_offset
      ${lock ? sql`FOR SHARE` : sql``}` as Promise<PartRow[]>;
}

// Lock the source rows and compare the exact part descriptors read before publication.
async function archiveReadIsCurrent(
  tx: SQL, prepared: readonly PreparedArchive[], kind: ArchiveKind,
): Promise<boolean> {
  const ids = prepared.map(({ file }) => file.id);
  const versions = (kind === "session" ? await tx`
    SELECT f.id::text, f.xmin::text AS file_version, s.xmin::text AS checkpoint_version
    FROM ais_session_file f LEFT JOIN gateway_usage_historical_session_state s ON s.file_id = f.id
    WHERE f.id = ANY(${ids}::bigint[])
      AND NOT EXISTS (
        SELECT 1 FROM ais_session_file g
        WHERE g.kind = f.kind AND g.identity IS NOT DISTINCT FROM f.identity AND g.session_ref = f.session_ref
          AND (g.generation, g.committed_bytes, g.id) > (f.generation, f.committed_bytes, f.id)
      )
    FOR SHARE OF f` : await tx`
    SELECT f.id::text, f.xmin::text AS file_version, s.xmin::text AS checkpoint_version
    FROM ais_transcript_file f LEFT JOIN gateway_usage_historical_file_state s ON s.file_id = f.id
    WHERE f.id = ANY(${ids}::bigint[]) AND f.diverged_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM ais_transcript_file g
        WHERE (g.node, g.tool, g.identity, g.project_key, g.session_id) = (f.node, f.tool, f.identity, f.project_key, f.session_id)
          AND g.generation > f.generation AND g.shipped_bytes > 0 AND g.diverged_at IS NULL
      )
    FOR SHARE OF f`) as Omit<ArchiveCandidateVersion, "generation">[];
  const byId = new Map(versions.map((row) => [row.id, row]));
  if (!prepared.every(({ file }) => {
    const current = byId.get(file.id);
    return current !== undefined && current.file_version === file.file_version && current.checkpoint_version === file.checkpoint_version;
  })) return false;

  const readIds = prepared.flatMap(({ file, parts }) => parts ? [file.id] : []);
  if (readIds.length === 0) return true;
  const parts = kind === "session" ? await readSessionParts(tx, readIds, true) : await readTranscriptParts(tx, readIds, true);
  const byFile = new Map<string, Array<PartRow | SessionPartDbRow>>();
  for (const part of parts) {
    const fileParts = byFile.get(part.file_id);
    if (fileParts) fileParts.push(part);
    else byFile.set(part.file_id, [part]);
  }
  return prepared.every(({ file, parts: original }) =>
    original === undefined || JSON.stringify(original) === JSON.stringify(byFile.get(file.id) ?? []));
}

type PreparedArchive = {
  file: ArchiveCandidateVersion & { rel_path: string | null };
  parts?: readonly (PartRow | SessionPartDbRow)[];
  events: HistoricalUsageEvent[];
  codexHeader?: string | null;
  copyProof?: CodexCopyProof;
};

type CopyPart = [number, number, string];
type CodexCopyProof = { feed: (bytes: Uint8Array) => void; matches: (parts: CopyPart[]) => boolean | undefined };

// Hash the verified plaintext in the other archive's ranges, without retaining file contents.
export function codexCopyProof(manifests: CopyPart[][]): CodexCopyProof {
  const checks = new Map(manifests.map(parts => [JSON.stringify(parts), {
    parts, index: 0, offset: 0, digest: createHash("sha256"), valid: true,
  }]));
  return {
    feed(bytes) {
      for (const check of checks.values()) {
        let pos = 0;
        while (check.valid && pos < bytes.length) {
          const part = check.parts[check.index];
          if (!part || part[0] > check.offset || part[1] <= check.offset) {
            check.valid = false;
            break;
          }
          const count = Math.min(bytes.length - pos, part[1] - check.offset);
          check.digest.update(bytes.subarray(pos, pos + count));
          pos += count;
          check.offset += count;
          if (check.offset === part[1]) {
            check.valid = check.digest.digest("hex") === part[2] && part[0] === (check.parts[check.index - 1]?.[1] ?? 0);
            check.index++;
            check.digest = createHash("sha256");
          }
        }
      }
    },
    matches(parts) {
      const check = checks.get(JSON.stringify(parts));
      return check && check.valid && check.index === parts.length && parts.length > 0;
    },
  };
}

async function codexPeers(sql: SQL, kind: ArchiveKind, ids: string[]) {
  const session = kind === "session";
  const source = session ? sql`s.id` : sql`t.id`;
  const peer = session ? sql`SELECT p.start_offset, p.end_offset, p.sha256 AS hash FROM ais_transcript_part p WHERE p.file_id = t.id`
    : sql`SELECT p.start_offset, p.end_offset, p.plain_sha256 AS hash FROM ais_session_part p WHERE p.file_id = s.id`;
  return await sql`
    SELECT ${source}::text AS source_id, t.identity AS transcript_identity, s.kind, s.identity, s.root, s.rel_path, s.pool, s.session_ref,
      (SELECT jsonb_agg(jsonb_build_array(r.start_offset, r.end_offset, r.hash) ORDER BY r.start_offset)
       FROM (${peer}) r) AS manifest
    FROM ais_transcript_file t JOIN ais_session_file s ON s.node = t.node AND s.rel_path = t.rel_path
    WHERE t.tool = 'codex' AND s.kind = 'codex' AND t.shipped_bytes = s.committed_bytes
      AND ${source} = ANY(${ids}::bigint[])` as Array<Pick<SessionCandidateRow, "kind" | "identity" | "root" | "rel_path" | "pool" | "session_ref">
        & { source_id: string; transcript_identity: string; manifest: CopyPart[] | null }>;
}

async function prepareCopyProofs(sql: SQL, kind: ArchiveKind, ids: string[]) {
  const manifests = new Map<string, CopyPart[][]>();
  if (ids.length) for (const peer of await codexPeers(sql, kind, ids)) {
    if (!peer.manifest) continue;
    const list = manifests.get(peer.source_id) ?? [];
    list.push(peer.manifest);
    manifests.set(peer.source_id, list);
  }
  return new Map(Array.from(manifests, ([id, list]) => [id, codexCopyProof(list)]));
}

// Scope exact plaintext manifests to the same Codex account and source file.
async function reuseCopiedCodexKeys(tx: SQL, item: PreparedArchive, kind: ArchiveKind): Promise<void> {
  const { file, events, codexHeader } = item;
  const sample = events[0];
  if (!codexHeader || !sample?.sessionKey || sample.provider !== "codex" || sample.client !== "codex") return;
  if (kind === "session" && sample.sessionKey === codexHeader) return;

  const copies = await codexPeers(tx, kind, [file.id]);
  const refs = new Set<string>();
  for (const copy of copies) {
    if (copy.transcript_identity !== sample.identity || deriveSessionIdentity({
      kind: copy.kind, identity: copy.identity, root: copy.root, relPath: copy.rel_path, pool: copy.pool,
    }) !== sample.identity) continue;
    const matches = copy.manifest && item.copyProof?.matches(copy.manifest);
    if (matches == null) throw new ArchiveRepairDeferred("the Codex archive copy changed during the read", false);
    if (matches) refs.add(copy.session_ref);
  }
  if (refs.size === 0) return;
  if (refs.size > 1) throw new ArchiveRepairDeferred("the Codex archive copy has ambiguous native references", false);
  const alternate = kind === "session" ? codexHeader : refs.values().next().value;
  if (!alternate || alternate === sample.sessionKey) return;

  const filenameRef = kind === "session" && file.rel_path ? codexRefFromPath(file.rel_path) : null;
  const alternateRefs = [...new Set([alternate, filenameRef])].filter(
    (ref): ref is string => Boolean(ref && ref !== sample.sessionKey),
  );
  const prefix = `tr:codex:${sample.identity}:${sample.sessionKey}:`;
  const aliases = events.flatMap((event) => alternateRefs.map((ref) => ({
    ts: event.ts, key: event.historicalKey, ref,
    alternate: `tr:codex:${sample.identity}:${ref}:${event.historicalKey.slice(prefix.length)}`,
    input: event.inputTokens, output: event.outputTokens, cache_read: event.cacheReadTokens, cache_write: event.cacheWriteTokens,
  })));
  const rows = await tx`
    SELECT a.key, g.historical_key, g.session_key, g.historical_active,
      g.identity = ${sample.identity} AND g.provider = 'codex'
      AND g.app = ${HISTORICAL_INGEST_APP} AND g.session_key IS NOT DISTINCT FROM a.ref
      AND (g.input_tokens, g.output_tokens, g.cache_read_tokens, g.cache_write_tokens) =
        (a.input, a.output, a.cache_read, a.cache_write) AS matches
    FROM jsonb_to_recordset(${JSON.stringify(aliases)}::text::jsonb)
      AS a(ts timestamptz, key text, ref text, alternate text, input bigint, output bigint, cache_read bigint, cache_write bigint)
    JOIN gateway_usage g ON g.ts = a.ts AND g.historical_key = a.alternate
    WHERE NOT EXISTS (
      SELECT 1 FROM gateway_usage c WHERE c.ts = a.ts AND c.historical_key = a.key AND c.historical_active
    )` as Array<{ key: string; historical_key: string; session_key: string; historical_active: boolean; matches: boolean }>;
  const copied = new Map(rows.map((row) => [row.key, row]));
  if (rows.some((row) => !row.matches) || copied.size !== rows.length) {
    throw new ArchiveRepairDeferred("the Codex archive copy has conflicting ledger data", false);
  }

  // Keep the first version and its project. A rolled-back event can return under its original key.
  item.events = events.flatMap((event) => {
    const row = copied.get(event.historicalKey);
    if (!row) return [event];
    if (row.historical_active) return [];
    return [{ ...event, historicalKey: row.historical_key, sessionKey: row.session_key, project: null }];
  });
}

async function prepareArchivePublication(
  tx: SQL, prepared: readonly PreparedArchive[], kind: ArchiveKind,
): Promise<ArchiveRepair | undefined> {
  // This lock also fences commits that land as the repeatable-read snapshot takes the advisory lock.
  const [control] = await tx`SELECT paused FROM gateway_usage_history_repair_control WHERE id = 1 FOR UPDATE`;
  if (!await archiveReadIsCurrent(tx, prepared, kind)) throw new ArchiveRepairDeferred("the archive read is stale", false);
  await authoriseHistoricalWriter(tx);
  // A verified, filename-keyed pre-upgrade row already represents this event. Preserve its identity and payload.
  for (const item of prepared) {
    const { file, events, codexHeader } = item;
    if (kind === "session" && codexHeader !== events[0]?.sessionKey) continue;
    const filenameRef = file.rel_path ? codexRefFromPath(file.rel_path) : null;
    if (!filenameRef) continue;
    const canonicalIds = [...new Set(events.flatMap((e) =>
      e.client === "codex" && e.sessionKey && e.sessionKey !== filenameRef ? [e.sessionKey] : [],
    ))];
    if (kind === "transcript" && canonicalIds.length > 0) {
      const cutoffs = await loadLiveSessionCutoffs(tx, canonicalIds);
      // A file can contain many events. Compact it in place without passing them as function arguments.
      let retained = 0;
      for (const e of events) {
        const cutoff = e.sessionKey ? cutoffs.get(sessionCutoffKey(e.provider, e.identity, e.sessionKey)) : undefined;
        if (cutoff === undefined || Date.parse(e.ts) < cutoff) events[retained++] = e;
      }
      events.length = retained;
    }
    const aliases = events.flatMap((e) => {
      if (e.client !== "codex" || !e.sessionKey || e.sessionKey === filenameRef) return [];
      const prefix = `tr:codex:${e.identity}:${e.sessionKey}:`;
      if (!e.historicalKey.startsWith(prefix)) return [];
      return [{
        ts: e.ts, canonical: e.historicalKey, legacy: `tr:codex:${e.identity}:${filenameRef}:${e.historicalKey.slice(prefix.length)}`,
        identity: e.identity, input: e.inputTokens, output: e.outputTokens, cache_read: e.cacheReadTokens, cache_write: e.cacheWriteTokens,
      }];
    });
    if (aliases.length === 0) continue;
    const rows = (await tx`
      SELECT a.canonical, g.historical_key, g.session_key,
        g.app = ${HISTORICAL_INGEST_APP} AND g.provider = 'codex' AND g.identity = a.identity
        AND g.session_key IS NOT DISTINCT FROM ${filenameRef}
        AND (g.input_tokens, g.output_tokens, g.cache_read_tokens, g.cache_write_tokens) =
            (a.input, a.output, a.cache_read, a.cache_write) AS matches
      FROM jsonb_to_recordset(${JSON.stringify(aliases)}::text::jsonb) AS a(
        ts timestamptz, canonical text, legacy text, identity text, input bigint, output bigint, cache_read bigint, cache_write bigint)
      JOIN gateway_usage g ON g.ts = a.ts AND g.historical_key = a.legacy
      WHERE (${kind}::text = 'transcript' OR g.historical_active)
        AND NOT EXISTS (SELECT 1 FROM gateway_usage c WHERE c.ts = a.ts AND c.historical_key = a.canonical AND c.historical_active)
      `) as Array<{ canonical: string; historical_key: string; session_key: string; matches: boolean }>;
    if (rows.some((r) => !r.matches)) throw new ArchiveRepairDeferred("a Codex filename key has conflicting ledger data");
    const byKey = new Map(rows.map((r) => [r.canonical, r]));
    let retained = 0;
    for (const event of events) {
      const row = byKey.get(event.historicalKey);
      if (row) {
        // A native session keeps its reference. The verified legacy row already accounts for this event.
        if (kind === "session") continue;
        event.historicalKey = row.historical_key;
        event.sessionKey = row.session_key;
      }
      events[retained++] = event;
    }
    events.length = retained;
  }
  for (const item of prepared) await reuseCopiedCodexKeys(tx, item, kind);
  const candidates = prepared.flatMap(({ events }) => events.map((e) => ({
    ts: e.ts, key: e.historicalKey, identity: e.identity, provider: e.provider, shared: isSharedTranscriptIdentity(e.identity),
  })));
  if (candidates.length === 0) return undefined;
  const overlap = (await tx`
    SELECT DISTINCT h.provider, h.identity
    FROM jsonb_to_recordset(${JSON.stringify(candidates)}::text::jsonb)
      AS e(ts timestamptz, key text, identity text, provider text, shared boolean)
    JOIN gateway_usage h ON h.app = ${HISTORICAL_INGEST_APP} AND h.historical_key LIKE 'hh:%'
      AND h.historical_active AND h.provider = e.provider AND (h.identity = e.identity OR e.shared)
      AND (h.historical_key NOT LIKE 'hh:daily:%' OR h.ts BETWEEN e.ts - interval '36 hours' AND e.ts + interval '36 hours')
    WHERE NOT EXISTS (SELECT 1 FROM gateway_usage t WHERE t.ts = e.ts AND t.historical_key = e.key AND t.historical_active)
    `) as Array<{ provider: string; identity: string }>;
  if (overlap.length === 0) return undefined;
  if (control?.paused) throw new ArchiveRepairDeferred("host-history publication is paused");
  const id = await startHistoricalRepair(tx, [], HISTORICAL_HISTORY_RECONCILE_VERSION);
  const checkpoints = { kind, ids: prepared.map((item) => item.file.id) };
  await tx`UPDATE gateway_usage_history_repairs
    SET archive_checkpoints = ${JSON.stringify(checkpoints)}::text::jsonb WHERE id = ${id}::bigint`;
  return { id, accounts: new Set(overlap.map((r) => JSON.stringify([r.provider, r.identity]))) };
}

// Revisit Claude files marked version 6 by an incomplete backfill read.
export const ARCHIVED_PROJECT_METADATA_VERSION = 7;

interface BackfillCandidateRow {
  id: string;
  tool: string;
  session_id: string;
  generation: number;
  project_key: string;
  shipped_bytes: number | string;
}

export interface DetectedProjectBackfillResult {
  filesScanned: number;
  projectsBackfilled: number;
  minBackfilledTs: string | null;
  behind: boolean;
  skipped: boolean;
}

/**
 * Bounded console-side pass that populates `ais_transcript_file.detected_project` for already-shipped
 * transcripts using a decoded Claude folder key or evidence from the stored lines.
 * A complete read advances the version. An incomplete read schedules a retry for the same byte snapshot.
 * Rewinds `gateway_usage_projects_state` for dates that gained a detected project.
 */
export async function backfillTranscriptDetectedProjects(
  sql: SQL,
  archive: HistoricalIngestArchive,
  opts: Pick<HistoricalIngestOptions, "maxFiles" | "maxLineBytes" | "maxBatchBytes" | "concurrency" | "statementTimeoutMs" | "lockTimeoutMs" | "objectTimeoutMs"> = {},
): Promise<DetectedProjectBackfillResult> {
  const maxFiles = Math.max(1, opts.maxFiles ?? HISTORICAL_INGEST_MAX_FILES);
  const maxLineBytes = Math.max(1024, Math.trunc(opts.maxLineBytes ?? HISTORICAL_INGEST_MAX_LINE_BYTES));
  const maxBatchBytes = Math.max(1024, opts.maxBatchBytes ?? HISTORICAL_INGEST_MAX_BATCH_BYTES);
  const concurrency = Math.max(1, Math.min(8, Math.trunc(opts.concurrency ?? HISTORICAL_INGEST_CONCURRENCY)));
  const statementMs = opts.statementTimeoutMs ?? HISTORICAL_INGEST_STATEMENT_TIMEOUT_MS;
  const lockMs = opts.lockTimeoutMs ?? HISTORICAL_INGEST_LOCK_TIMEOUT_MS;
  const objectTimeoutMs = opts.objectTimeoutMs ?? HISTORICAL_INGEST_OBJECT_TIMEOUT_MS;

  const tools = [...HISTORICAL_TRANSCRIPT_TOOLS];
  const candidates = (await sql`
    SELECT tf.id::text, tf.tool, tf.session_id, tf.generation, tf.project_key, tf.shipped_bytes
    FROM ais_transcript_file tf
    WHERE tf.diverged_at IS NULL
      AND tf.shipped_bytes > 0
      AND tf.tool = ANY(${tools}::text[])
      AND COALESCE(tf.detected_project, '') = ''
      AND (tf.metadata_version < ${TRANSCRIPT_METADATA_VERSION}
           OR (tf.tool = 'claude' AND tf.metadata_version < ${ARCHIVED_PROJECT_METADATA_VERSION}))
      AND (tf.project_scan_retry_bytes IS DISTINCT FROM tf.shipped_bytes
           OR tf.project_scan_retry_after <= now()
           OR tf.project_scan_line_limit < ${maxLineBytes})
    ORDER BY (tf.project_scan_retry_bytes IS NOT DISTINCT FROM tf.shipped_bytes),
             tf.project_scan_retry_after NULLS LAST,
             COALESCE(tf.last_event_at, tf.first_event_at, tf.created_at) DESC, tf.id DESC
    LIMIT ${maxFiles + 1}`) as BackfillCandidateRow[];

  let behind = candidates.length > maxFiles;
  const batch = candidates.slice(0, maxFiles);
  if (batch.length === 0) {
    return { filesScanned: 0, projectsBackfilled: 0, minBackfilledTs: null, behind: false, skipped: false };
  }

  const knownProjects = await loadKnownProjects(sql);
  type BackfillOutcome = { file: BackfillCandidateRow } & (
    { detectedProject: string | null } | { retry: "archive" | "line_limit" }
  );
  const outcomes: BackfillOutcome[] = [];
  const toRead: BackfillCandidateRow[] = [];
  let batchBytes = 0;

  for (const file of batch) {
    const decoded = decodeProjectKey(file.project_key, knownProjects, { learned: false });
    if (decoded !== undefined) {
      outcomes.push({ file, detectedProject: file.tool === "claude" ? decoded : null });
      continue;
    }
    const shippedBytes = Number(file.shipped_bytes);
    if (toRead.length > 0 && batchBytes + shippedBytes > maxBatchBytes) {
      behind = true;
      continue;
    }
    toRead.push(file);
    batchBytes += shippedBytes;
  }

  if (toRead.length > 0) {
    const readFileIds = toRead.map((f) => f.id);
    const allParts = (await sql`
      SELECT file_id::text, start_offset, end_offset, plain_bytes, object_bytes, sha256, stored_sha256, encrypted, object_key
      FROM ais_transcript_part
      WHERE file_id = ANY(${readFileIds}::bigint[])
      ORDER BY file_id, start_offset`) as PartRow[];

    const partsByFile = new Map<string, PartRow[]>();
    for (const p of allParts) {
      let list = partsByFile.get(p.file_id);
      if (!list) {
        list = [];
        partsByFile.set(p.file_id, list);
      }
      list.push(p);
    }

    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < toRead.length) {
        const file = toRead[nextIndex++]!;
        const shippedBytes = Number(file.shipped_bytes);
        const tracker = new TranscriptProjectTracker(knownProjects, file.tool === "codex" ? file.session_id : undefined);
        let read: LineReadResult;
        try {
          read = await streamTranscriptLines(
            partsByFile.get(file.id) ?? [],
            shippedBytes,
            archive,
            objectTimeoutMs,
            maxLineBytes,
            (line) => {
              const hit = tracker.observeLine(line);
              return file.tool !== "claude" && Boolean(hit.directProject);
            },
          );
        } catch (err) {
          if (err instanceof SealError && err.kind === "decrypt") throw err;
          outcomes.push({ file, retry: "archive" });
          continue;
        }
        if ("miss" in read) {
          outcomes.push({ file, retry: "archive" });
          continue;
        }
        if (read.skippedRecords > 0) {
          outcomes.push({ file, retry: "line_limit" });
          continue;
        }
        outcomes.push({ file, detectedProject: tracker.resolve({ allowPlurality: true }) ?? null });
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, toRead.length) }, () => worker()));
  }

  if (outcomes.length === 0) {
    return { filesScanned: 0, projectsBackfilled: 0, minBackfilledTs: null, behind, skipped: false };
  }

  const commit = await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return { skipped: true as const, backfilled: 0, minTs: null as string | null };

    let backfilled = 0;
    let minTs: string | null = null;
    let firstEvidenceTs: string | null = null;
    let unknownStart = false;
    for (const outcome of outcomes) {
      const { file } = outcome;
      const retry = "retry" in outcome ? outcome.retry : null;
      const detectedProject = "detectedProject" in outcome ? outcome.detectedProject : null;
      const updated = await tx`
        UPDATE ais_transcript_file
        SET detected_project = COALESCE(${detectedProject}, detected_project),
            metadata_version = CASE WHEN ${retry}::text IS NULL THEN ${ARCHIVED_PROJECT_METADATA_VERSION} ELSE metadata_version END,
            metadata_updated_at = CASE WHEN ${detectedProject}::text IS NULL THEN metadata_updated_at ELSE now() END,
            project_scan_retry_bytes = CASE WHEN ${retry}::text IS NOT NULL THEN shipped_bytes END,
            project_scan_retry_after = CASE WHEN ${retry}::text = 'archive' THEN now() + interval '5 minutes' END,
            project_scan_line_limit = CASE WHEN ${retry}::text = 'line_limit' THEN ${maxLineBytes}::bigint END
        WHERE id = ${file.id}::bigint AND generation = ${file.generation} AND shipped_bytes = ${file.shipped_bytes}::bigint
          AND project_key = ${file.project_key} AND diverged_at IS NULL
          AND COALESCE(detected_project, '') = '' AND metadata_version < ${ARCHIVED_PROJECT_METADATA_VERSION}
        RETURNING first_event_at, COALESCE(first_event_at, last_event_at, created_at) AS event_ts`;
      if (updated.length === 0) {
        behind = true;
        continue;
      }
      if (detectedProject === null) continue;
      backfilled += 1;
      minTs = earliest(minTs, toIso(updated[0]!.event_ts));
      const first = updated[0]!.first_event_at;
      if (first === null) unknownStart = true;
      else firstEvidenceTs = earliest(firstEvidenceTs, toIso(first));
    }
    if (backfilled > 0) {
      // Revisit old blank ledger rows using the same bounded pass as late session evidence.
      // Reset the keyset on the earliest affected day, including when that day was partly scanned.
      const from = unknownStart ? null : firstEvidenceTs;
      await tx`SET LOCAL ais.project_recovery_protocol = '2'`;
      await tx`
        UPDATE gateway_usage_project_recovery_state
        SET done_through = (${from}::timestamptz AT TIME ZONE 'UTC')::date,
            resume_provider = NULL, resume_identity = NULL, resume_session = NULL, updated_at = now()
        WHERE id = 1 AND (${from}::timestamptz IS NULL OR done_through >= (${from}::timestamptz AT TIME ZONE 'UTC')::date)`;
      if (minTs !== null) await rewindProjectsState(tx, minTs);
    }
    return { skipped: false as const, backfilled, minTs };
  });

  if (commit.skipped) {
    return { filesScanned: 0, projectsBackfilled: 0, minBackfilledTs: null, behind: true, skipped: true };
  }
  return {
    filesScanned: outcomes.length,
    projectsBackfilled: commit.backfilled,
    minBackfilledTs: commit.minTs,
    behind,
    skipped: false,
  };
}

interface SessionCandidateRow extends ArchiveCandidateVersion {
  checkpoint_identity?: string | null;
  kind: string;
  identity: string | null;
  root: string | null;
  rel_path: string | null;
  pool: string | null;
  session_ref: string;
  parent_ref?: string | null;
  committed_bytes: number | string;
  cwd: string | null;
  project: string | null;
  started_at: Date | string | null;
}

/** A project archive can split the same path at the config, projects or encoded folder boundary. */
function nativeProjectFile(file: SessionCandidateRow, registry: ClaudeConfigDirRegistry, identity: string): boolean {
  if (!nativeClaudeRoot(file.root)) return false;
  const place = { kind: file.kind, identity: file.identity, pool: file.pool, root: file.root, relPath: file.rel_path };
  return verifiedSessionFolder(place, identity, file.session_ref, false, registry) !== "_";
}

// A later path decoder must never give existing events new ledger keys on replay.
function sessionImportIdentity(file: SessionCandidateRow, registry?: ClaudeConfigDirRegistry): string | null {
  const place = { kind: file.kind, identity: file.identity, root: file.root, relPath: file.rel_path, pool: file.pool };
  // A native root names no account by its folder: keep the key of an earlier import, never re-key it.
  if (isNativeClaude(file) && file.checkpoint_identity?.trim()) return file.checkpoint_identity.trim();
  if (file.kind === "claude" && registry) {
    const owner = registryClaudeIdentity(file.root, registry);
    if (owner && nativeProjectFile(file, registry, owner)) return owner;
  }
  return deriveSessionIdentity(place, file.checkpoint_identity);
}

/** SQL form of `nativeClaudeRoot` for a root with backslashes and trailing slashes already removed. */
const NATIVE_CLAUDE_ROOT_PATTERN = "(^|/)\\.claude/identities/";

const isNativeClaude = (file: Pick<SessionCandidateRow, "kind" | "root">): boolean => file.kind === "claude" && nativeClaudeRoot(file.root) !== undefined;

/**
 * Whether a session file may be keyed and cut off under its import identity. Decided BEFORE any cutoff, fast path or extraction.
 * ok: not native, or no loader is configured (local mode: the earlier path-only behaviour), or the registry proves the key identity.
 * defer: a loader is configured but gave no registry. The file stays unmarked and is retried.
 * block: the registry does not prove the key identity (unmapped, other account, conflicting claims, pool): nothing is keyed or cut off.
 */
type NativeVerdict = "ok" | "defer" | "block";
export function nativeSessionVerdict(
  file: SessionCandidateRow, state: ClaudeRegistryState, conflicted: ReadonlySet<string>,
): NativeVerdict {
  if (!isNativeClaude(file) || state.kind === "none") return "ok";
  if (state.kind === "unavailable") return "defer";
  const identity = sessionImportIdentity(file, state.registry);
  if (!identity || registryClaudeIdentity(file.root, state.registry) !== identity || conflicted.has(file.session_ref)) return "block";
  const place = { kind: file.kind, identity: file.identity, root: file.root, relPath: file.rel_path, pool: file.pool };
  // An account or checkpoint proves no session. Validate the filename even when the folder cannot name a project.
  const native = nativeClaudeRoot(file.root);
  if (!native?.dir || !file.root) return "block";
  const suffix = file.root.replaceAll("\\", "/").replace(/\/+$/, "").slice(native.dir.length);
  const path = suffix + "/" + (file.rel_path ?? "").replaceAll("\\", "/");
  if (path.startsWith("/projects/")) {
    const tail = path.match(/^\/projects\/[^/]+\/(.+)$/u)?.[1];
    if (!tail || claudeRefsFromPath(tail).sessionRef !== file.session_ref) return "block";
    if (native.key && !nativeProjectFile(file, state.registry, identity)) return "block";
  }
  return sessionFileMatchesIdentity(place, identity, state.registry) ? "ok" : "block";
}

/** Use the same registry snapshot for normal and bulk candidates. */
async function nativeGuard(sql: SQL, files: readonly SessionCandidateRow[], state: ClaudeRegistryState): Promise<(file: SessionCandidateRow) => NativeVerdict> {
  const native = files.filter(isNativeClaude);
  if (native.length === 0) return () => "ok";
  const conflicted = state.kind === "available"
    ? await loadConflictedClaudeSessions(sql, native.map((f) => f.session_ref), state.registry)
    : new Set<string>();
  return (file) => nativeSessionVerdict(file, state, conflicted);
}

/** Storage roots and parent sessions cannot establish a working folder. */
async function recoverSessionProject(sql: SQL, file: SessionCandidateRow, identity: string, known: string[], registry?: ClaudeConfigDirRegistry): Promise<string | null> {
  const kind = file.kind;
  // A session that stored evidence ties to several accounts gets no registry proof.
  const conflicted = kind === "claude" ? await loadConflictedClaudeSessions(sql, [file.session_ref, file.parent_ref?.trim() ?? ""], registry) : new Set<string>();
  const regFor = (session: string): ClaudeConfigDirRegistry | undefined => (conflicted.has(session) ? undefined : registry);
  if (kind !== "claude" || !sessionFileMatchesIdentity({
    kind, root: file.root, relPath: file.rel_path, pool: file.pool, identity: file.identity,
  }, identity, regFor(file.session_ref))) return null;
  const copies = (await sql`
    SELECT root, rel_path, pool FROM ais_session_path WHERE file_id = ${file.id}::bigint`) as
    Array<Pick<SessionCandidateRow, "root" | "rel_path" | "pool">>;
  const paths = [file, ...copies].flatMap(row => {
    const { root, rel_path: relPath, pool } = row;
    const place = { kind, root, relPath, pool, identity: row === file ? file.identity : null };
    return verifiedSessionFolder(place, identity, file.session_ref, false, regFor(file.session_ref)) === "_" ? [] : [{ root, relPath }];
  });
  if (!paths.length) return null;
  const parents = !file.parent_ref?.trim() ? [] : (await sql`
    SELECT project, cwd, identity, root, rel_path, pool FROM ais_session_file
    WHERE kind = ${kind} AND session_ref = ${file.parent_ref.trim()} AND id <> ${file.id}::bigint
      AND (project IS NOT NULL OR cwd IS NOT NULL)` as SessionCandidateRow[]).filter(row =>
    sessionFileMatchesIdentity({ kind, root: row.root, relPath: row.rel_path, pool: row.pool, identity: row.identity }, identity, regFor(file.parent_ref?.trim() ?? "")));
  return resolveSessionProject({ kind, records: [{ kind, project: null, cwd: null, paths }],
    parents, transcripts: [], ledgerLabels: [] }, known).label ?? null;
}

interface SessionPartDbRow {
  file_id: string;
  start_offset: number | string;
  end_offset: number | string;
  plain_bytes: number | string;
  object_bytes: number | string;
  plain_sha256: string;
  object_key: string;
}

export interface HistoricalSessionPassResult {
  partialFiles?: number;
  skippedRecords?: number;
  historyEventsInserted?: number;
  deferredOverlap?: boolean;
  filesProcessed: number;
  eventsInserted: number;
  minTs: string | null;
  behind: boolean;
  skipped: boolean;
}

function partialReadStats(files: readonly { skippedRecords?: number }[]): { partialFiles?: number; skippedRecords?: number } {
  let partialFiles = 0;
  let skippedRecords = 0;
  for (const file of files) {
    if (!file.skippedRecords) continue;
    partialFiles += 1;
    skippedRecords += file.skippedRecords;
  }
  return partialFiles === 0 ? {} : { partialFiles, skippedRecords };
}

const EMPTY_SESSION_PASS: HistoricalSessionPassResult = { filesProcessed: 0, eventsInserted: 0, minTs: null, behind: false, skipped: false };

/** The identity cutoff of a provider: the identity's own, else the pool or provider cutoff for a pool identity. */
function makeEffectiveIdentityCutoff(
  liveCutoffs: ReadonlyMap<string, number>,
  poolLiveCutoffs: ReadonlyMap<GatewayProvider, number>,
): (provider: GatewayProvider, identity: string) => number | undefined {
  const providerLiveCutoffs = providerLiveCutoffsFrom(liveCutoffs);
  return (provider, identity) => {
    const direct = liveCutoffs.get(`${provider}\u0000${identity}`);
    if (direct !== undefined) return direct;
    if (isPoolIdentity(identity)) return poolLiveCutoffs.get(provider) ?? providerLiveCutoffs.get(provider);
    return undefined;
  };
}

async function withObjectTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PartReadError("fetch", "the part object read timed out")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Counts of part decodes across one batch: a wrong age key fails EVERY encrypted part, a damaged part fails alone. */
interface DecodeStats {
  decoded: number;
  decryptFailed: number;
}

async function streamSessionLines(
  parts: readonly SessionPartDbRow[],
  committedBytes: number,
  archive: HistoricalSessionArchive,
  objectTimeoutMs: number,
  maxLineBytes: number,
  onLine: (line: string) => boolean | void,
  stats: DecodeStats = { decoded: 0, decryptFailed: 0 },
  proof?: CodexCopyProof,
): Promise<LineReadResult> {
  if (parts.length === 0) return { miss: "no_parts" };
  const lines = createLineFeeder(maxLineBytes, onLine);
  let end = 0;
  for (const part of parts) {
    if (Number(part.object_bytes) > MAX_PART_STORED_BYTES || Number(part.plain_bytes) > MAX_SESSION_PART_PLAIN_BYTES) {
      return { miss: "part_too_large" };
    }
    if (Number(part.start_offset) !== end) return { miss: "gap" };
    let plain: Uint8Array;
    try {
      const stored = await withObjectTimeout(archive.parts.read(part.object_key, { signal: AbortSignal.timeout(objectTimeoutMs) }), objectTimeoutMs);
      // A truncated or padded object is damaged data, checked before any age work.
      if (stored.byteLength !== Number(part.object_bytes)) return { miss: "corrupt_part" };
      plain = await decodePartBytes(
        stored,
        { plainBytes: Number(part.plain_bytes), plainSha256: part.plain_sha256 },
        archive.ageIdentity,
      );
      stats.decoded += 1;
    } catch (err) {
      if (!(err instanceof PartReadError)) throw err;
      // A store outage is not the part's fault: fail the pass and retry next tick.
      if (err.kind === "fetch") throw err;
      // One undecryptable part is recorded as corrupt; the pass fails only when no part of the batch decrypts (wrong key).
      if (err.kind === "decrypt") {
        stats.decryptFailed += 1;
        return { miss: "corrupt_part" };
      }
      return { miss: err.kind === "missing" ? "missing_object" : "corrupt_part" };
    }
    proof?.feed(plain);
    lines.feed(plain);
    end = Number(part.end_offset);
    if (lines.stopped) return { skippedRecords: lines.skippedRecords };
  }
  if (end !== committedBytes) return { miss: "incomplete" };
  lines.end();
  return { skippedRecords: lines.skippedRecords };
}

/**
 * Marks session files that started at or after their live cutoff as `post_cutoff` in one statement, so a tick
 * never spends its file budget (or any object read) on sessions the gateway already measured itself.
 * Runs in the publication transaction after the prepared batch has been validated.
 */
async function markPostCutoffSessions(
  tx: SQL,
  tools: readonly string[],
  cutoffs: LiveCutoffs,
  registryState: ClaudeRegistryState,
): Promise<number> {
  // The `identity` column is NULL in production, so the identity is derived in code and the cutoff test runs here.
  const providerCutoffs = providerLiveCutoffsFrom(cutoffs.identities);
  const effectiveIdentityCutoff = makeEffectiveIdentityCutoff(cutoffs.identities, cutoffs.pools);
  const eligible = tools.filter((t) => t !== "pi" && canonicalGatewayProvider(t) !== undefined);
  const allMs = [...cutoffs.identities.values(), ...cutoffs.pools.values(), ...providerCutoffs.values()];
  if (eligible.length === 0 || allMs.length === 0) return 0;
  const earliestIso = new Date(Math.min(...allMs)).toISOString();
  const candidates = (await tx`
    /* post_cutoff_candidates */
    SELECT f.id::text AS id, f.kind, f.identity, s.identity AS checkpoint_identity, f.root, f.rel_path, f.pool, f.session_ref, f.generation, f.committed_bytes, f.project, f.started_at
    FROM ais_session_file f
    LEFT JOIN gateway_usage_historical_session_state s ON s.file_id = f.id
    WHERE f.kind = ANY(${eligible}::text[])
      AND f.committed_bytes > 0
      AND f.started_at IS NOT NULL
      AND f.started_at >= ${earliestIso}::timestamptz
      AND (
        s.file_id IS NULL
        OR s.generation <> f.generation
        OR (s.committed_bytes <> f.committed_bytes AND COALESCE(s.error, '') <> 'post_cutoff')
      )
      AND (
        ${registryState.kind !== "unavailable"}::boolean
        OR NOT COALESCE(
          f.kind = 'claude' AND regexp_replace(replace(f.root, chr(92), '/'), '/+$', '') ~ ${NATIVE_CLAUDE_ROOT_PATTERN}::text, false)
      )
    LIMIT ${HISTORICAL_INGEST_POST_CUTOFF_BULK_LIMIT} FOR SHARE OF f`) as SessionCandidateRow[];
  const out = { ids: [] as string[], kinds: [] as string[], identities: [] as string[], refs: [] as string[], generations: [] as number[], bytes: [] as number[], projects: [] as Array<string | null> };
  const verdictOf = await nativeGuard(tx, candidates, registryState);
  for (const f of candidates) {
    const provider = canonicalGatewayProvider(f.kind);
    const identity = sessionImportIdentity(f, stateRegistry(registryState));
    if (!provider || !identity) continue;
    // Unproven native claims are never bulk-marked: the checkpoint would fix a key the registry does not support.
    if (verdictOf(f) !== "ok") continue;
    const cutoff = effectiveIdentityCutoff(provider, identity);
    const startedMs = toMs(f.started_at);
    if (cutoff === undefined || !Number.isFinite(startedMs) || startedMs < cutoff) continue;
    out.ids.push(f.id);
    out.kinds.push(f.kind);
    out.identities.push(identity);
    out.refs.push(f.session_ref);
    out.generations.push(Number(f.generation));
    out.bytes.push(Number(f.committed_bytes));
    out.projects.push(validProjectLabel(f.project) ?? null);
  }
  if (out.ids.length === 0) return 0;
  const res = (await tx`
    INSERT INTO gateway_usage_historical_session_state (file_id, tool, identity, session_key, generation, committed_bytes, events_ingested, project, status, error, updated_at)
    SELECT t.id::bigint, t.kind, t.identity, t.ref, t.generation, t.bytes, 0, NULLIF(lower(trim(t.project)), ''), 'done', 'post_cutoff', now()
    FROM unnest(${out.ids}::text[], ${out.kinds}::text[], ${out.identities}::text[], ${out.refs}::text[], ${out.generations}::int[], ${out.bytes}::bigint[], ${out.projects}::text[])
      AS t(id, kind, identity, ref, generation, bytes, project)
    ON CONFLICT (file_id) DO UPDATE SET
      generation = EXCLUDED.generation,
      committed_bytes = EXCLUDED.committed_bytes,
      identity = EXCLUDED.identity,
      project = COALESCE(EXCLUDED.project, gateway_usage_historical_session_state.project),
      status = EXCLUDED.status,
      error = EXCLUDED.error,
      skipped_records = 0,
      line_limit_bytes = 0,
      updated_at = now()
    RETURNING 1`) as unknown[];
  return res.length;
}

/**
 * One bounded pass over the session archive (`ais_session_file`). It reads each pre-cutoff session once per
 * generation and byte size, feeds its lines to the SAME extractor as `ais_transcript_file`, and inserts with the same
 * `tr:` historical keys, so a session that exists in both archives is counted once (`ON CONFLICT DO NOTHING`).
 * The `project` column may be NULL (April to August): the extractor finds the project from the `cwd` lines, and the
 * row `cwd` is only a fallback. New events rewind the project roll-up and force a host-history reconcile.
 */
export async function ingestSessionArchiveBatch(
  sql: SQL,
  archive: HistoricalSessionArchive,
  getCutoffs: () => Promise<LiveCutoffs>,
  opts: Pick<HistoricalIngestOptions, "maxFiles" | "maxLineBytes" | "maxBatchBytes" | "concurrency" | "statementTimeoutMs" | "lockTimeoutMs" | "objectTimeoutMs" | "loadBedrockIdentities" | "loadClaudeRegistry"> = {},
): Promise<HistoricalSessionPassResult> {
  const maxFiles = Math.max(1, opts.maxFiles ?? HISTORICAL_INGEST_MAX_FILES);
  const maxLineBytes = Math.max(1024, Math.trunc(opts.maxLineBytes ?? HISTORICAL_INGEST_MAX_LINE_BYTES));
  const maxBatchBytes = Math.max(1024, opts.maxBatchBytes ?? HISTORICAL_INGEST_MAX_BATCH_BYTES);
  const concurrency = Math.max(1, Math.min(8, Math.trunc(opts.concurrency ?? HISTORICAL_INGEST_CONCURRENCY)));
  const statementMs = opts.statementTimeoutMs ?? HISTORICAL_INGEST_STATEMENT_TIMEOUT_MS;
  const lockMs = opts.lockTimeoutMs ?? HISTORICAL_INGEST_LOCK_TIMEOUT_MS;
  const objectTimeoutMs = opts.objectTimeoutMs ?? HISTORICAL_INGEST_OBJECT_TIMEOUT_MS;

  const tools = [...HISTORICAL_TRANSCRIPT_TOOLS];
  // Resolve the registry before the scan, once, and before the ingest lock (the transaction handle has no registry binding).
  // An unavailable registry must not let native Claude files use the file budget: they cannot be keyed yet and starve other files.
  const registryState = await resolveClaudeRegistry(sql, opts.loadClaudeRegistry);
  // The newest copy of a (kind, identity, session) only: older generations and smaller copies are superseded.
  // `native`: scan every file, only native Claude roots, or everything except them.
  const selectCandidates = async (native: "all" | "only" | "exclude", limit: number) => (await sql`
    SELECT f.id::text, f.kind, f.identity, s.identity AS checkpoint_identity, f.root, f.rel_path, f.pool, f.session_ref, f.parent_ref, f.generation, f.committed_bytes, f.cwd, f.project, f.started_at,
      f.xmin::text AS file_version, s.xmin::text AS checkpoint_version
    FROM ais_session_file f
    LEFT JOIN gateway_usage_historical_session_state s ON s.file_id = f.id
    WHERE f.kind = ANY(${tools}::text[])
      AND f.committed_bytes > 0
      AND (
        s.file_id IS NULL
        OR s.generation <> f.generation
        OR (s.committed_bytes <> f.committed_bytes AND COALESCE(s.error, '') <> 'post_cutoff')
        OR (s.status = 'partial' AND s.line_limit_bytes < ${maxLineBytes})
        OR (s.status = 'done' AND s.line_limit_bytes = 0 AND COALESCE(s.error, '') <> 'post_cutoff' AND f.committed_bytes > ${maxLineBytes})
        OR (s.error = 'no_identity' AND s.updated_at < now() - interval '1 day')
        OR (s.error = 'native_unproven' AND s.updated_at < now() - interval '1 day')
        OR (
          s.status = 'done'
          AND COALESCE(s.error, '') <> 'post_cutoff'
          AND s.project IS NULL
          AND s.attribution_version < ${HISTORICAL_SESSION_ATTRIBUTION_VERSION}
          AND s.line_limit_bytes <= ${maxLineBytes}
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM ais_session_file g
        WHERE g.kind = f.kind
          AND g.identity IS NOT DISTINCT FROM f.identity
          AND g.session_ref = f.session_ref
          AND g.id <> f.id
          AND (g.generation, g.committed_bytes, g.id) > (f.generation, f.committed_bytes, f.id)
      )
      AND (
        ${native}::text = 'all'
        OR (${native}::text = 'only') = COALESCE(
          f.kind = 'claude' AND regexp_replace(replace(f.root, chr(92), '/'), '/+$', '') ~ ${NATIVE_CLAUDE_ROOT_PATTERN}::text, false)
      )
    ORDER BY COALESCE(f.started_at, f.updated_at, f.last_ingest_at) ASC, f.id ASC
    LIMIT ${limit}`) as SessionCandidateRow[];
  const deferNative = registryState.kind === "unavailable";
  const candidates = await selectCandidates(deferNative ? "exclude" : "all", maxFiles + 1);

  let behind = candidates.length > maxFiles;
  const batch = candidates.slice(0, maxFiles);
  // Native Claude files wait for the registry and stay unmarked, with no path fallback and no checkpoint. They hold back the
  // host-history reconcile (its residuals would count their missing events), but they never use the file budget of other files.
  if (deferNative && (await selectCandidates("only", 1)).length > 0) behind = true;
  // An idle tick never scans the ledger for cutoffs.
  if (batch.length === 0) return behind ? { ...EMPTY_SESSION_PASS, behind: true } : EMPTY_SESSION_PASS;

  const cutoffs = await getCutoffs();
  const effectiveIdentityCutoff = makeEffectiveIdentityCutoff(cutoffs.identities, cutoffs.pools);

  interface PreparedSession extends PreparedArchive {
    file: SessionCandidateRow;
    committedBytes: number;
    /** Derived from the row (the `identity` column is NULL in production), spelled as `ais_transcript_file` spells it. */
    identity: string | null;
    status: "done" | "partial" | "skipped";
    skippedRecords?: number;
    error: string | null;
    project: string | null;
  }
  const prepared: PreparedSession[] = [];
  const identityByFile = new Map<string, string>();
  const toRead: SessionCandidateRow[] = [];
  let batchBytes = 0;

  // Native claims are checked before any key, cutoff, post-cutoff fast path or extraction.
  const nativeVerdict = await nativeGuard(sql, batch, registryState);
  for (const file of batch) {
    const committedBytes = Number(file.committed_bytes);
    const verdict = nativeVerdict(file);
    if (verdict === "defer") {
      behind = true;
      continue;
    }
    if (verdict === "block") {
      prepared.push({ file, committedBytes, identity: file.checkpoint_identity ?? null, status: "skipped", error: "native_unproven", project: null, events: [] });
      continue;
    }
    const identity = sessionImportIdentity(file, stateRegistry(registryState)) ?? "";
    if (identity === "") {
      // Recorded honestly: the ledger key needs an identity. `no_identity` is retried after a day, never final.
      prepared.push({ file, committedBytes, identity: null, status: "skipped", error: "no_identity", project: validProjectLabel(file.project) ?? null, events: [] });
      continue;
    }
    identityByFile.set(file.id, identity);
    if (file.kind !== "pi") {
      const provider = canonicalGatewayProvider(file.kind);
      const startedMs = toMs(file.started_at);
      const liveCutoff = provider ? effectiveIdentityCutoff(provider, identity) : undefined;
      if (liveCutoff !== undefined && Number.isFinite(startedMs) && startedMs >= liveCutoff) {
        prepared.push({ file, committedBytes, identity, status: "done", error: "post_cutoff", project: validProjectLabel(file.project) ?? null, events: [] });
        continue;
      }
    }
    if (toRead.length > 0 && batchBytes + committedBytes > maxBatchBytes) {
      behind = true;
      continue;
    }
    toRead.push(file);
    batchBytes += committedBytes;
  }

  let transientErrors = 0;
  let lastTransientError: unknown;
  const decodeStats: DecodeStats = { decoded: 0, decryptFailed: 0 };

  if (toRead.length > 0) {
    const readFileIds = toRead.map((f) => f.id);
    const [knownProjects, sessionCutoffs, allParts, proofs] = await Promise.all([
      loadKnownProjects(sql),
      loadLiveSessionCutoffs(sql, [...new Set(toRead.map((f) => f.session_ref).filter(Boolean))]),
      readSessionParts(sql, readFileIds),
      prepareCopyProofs(sql, "session", toRead.filter(f => f.kind === "codex").map(f => f.id)),
    ]);
    const partsByFile = new Map<string, SessionPartDbRow[]>();
    for (const p of allParts) {
      let list = partsByFile.get(p.file_id);
      if (!list) {
        list = [];
        partsByFile.set(p.file_id, list);
      }
      list.push(p);
    }

    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < toRead.length) {
        const file = toRead[nextIndex++]!;
        const committedBytes = Number(file.committed_bytes);
        const identity = identityByFile.get(file.id)!;
        const cutoffForProvider = (provider: GatewayProvider): number | undefined => {
          const idCutoff = effectiveIdentityCutoff(provider, identity);
          const sessCutoff = sessionCutoffs.get(sessionCutoffKey(provider, identity, file.session_ref));
          if (idCutoff !== undefined && sessCutoff !== undefined) return Math.min(idCutoff, sessCutoff);
          return idCutoff ?? sessCutoff;
        };
        // The row project, else the working folder; the extractor still reads the cwd lines of the transcript itself.
        const cwd = file.cwd?.trim() ?? "";
        const fallbackProject =
          storedProjectLabel(file.project, knownProjects) ??
          (file.kind !== "codex" && cwd !== "" ? (labelFromCwd(cwd, knownProjects) ?? null) : null);
        const extractor = createHistoricalTranscriptExtractor({
          tool: file.kind,
          identity,
          sessionId: file.session_ref,
          nativeSessionRef: true,
          // Compare the primary folder with all verified copies before applying it.
          projectKey: "_",
          detectedProject: fallbackProject,
          knownProjects,
          requireMatchingSessionMeta: true,
          cutoffForProvider,
        });
        const parts = partsByFile.get(file.id) ?? [];
        let read: LineReadResult;
        let codexHeader: string | null | undefined;
        try {
          read = await streamSessionLines(parts, committedBytes, archive, objectTimeoutMs, maxLineBytes, (line) => {
            if (file.kind === "codex" && codexHeader === undefined) codexHeader = parseMetaLine(line)?.id ?? null;
            extractor.pushLine(line);
          }, decodeStats, proofs.get(file.id));
        } catch (err) {
          if (err instanceof PartReadError && err.kind === "decrypt") throw err;
          transientErrors += 1;
          lastTransientError = err;
          behind = true;
          continue;
        }
        if ("miss" in read) {
          prepared.push({ file, parts, committedBytes, identity, status: "skipped", error: read.miss, project: fallbackProject, events: [] });
          continue;
        }
        if (read.skippedRecords > 0) {
          // A missing record can change later event keys and project evidence, so nothing of this read is written.
          prepared.push({ file, parts, committedBytes, identity, status: "partial", error: "oversized_record", project: fallbackProject, events: [], skippedRecords: read.skippedRecords });
          continue;
        }
        let events = extractor.finish();
        let project = events.find((e) => e.project !== null)?.project ?? fallbackProject;
        if (project === null && !extractor.hasProjectConflict) {
          // A parent can contradict the verified folders but cannot supply the label.
          const recovered = (cwd === "" ? undefined : labelFromCwd(cwd, knownProjects)) ?? await recoverSessionProject(sql, file, identity, knownProjects, stateRegistry(registryState));
          if (recovered) {
            project = recovered;
            events = events.map((e) => (e.project === null ? { ...e, project: recovered } : e));
          }
        }
        prepared.push({ file, parts, committedBytes, identity, status: "done", error: null, project, events, codexHeader, copyProof: proofs.get(file.id) });
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, toRead.length) }, () => worker()));
  }

  // Every part of the batch failed to decrypt and none decoded: the age key is wrong. Commit nothing and retry.
  if (decodeStats.decryptFailed > 0 && decodeStats.decoded === 0) throw new PartReadError("decrypt", "no part of the batch could be decrypted");
  if (prepared.length === 0 && transientErrors > 0) throw lastTransientError;
  if (prepared.length === 0) return { ...EMPTY_SESSION_PASS, behind };

  const commit = await sql.begin(async (tx) => {
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
    await tx`SET LOCAL TIME ZONE 'UTC'`;
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return { skipped: true as const, deferredOverlap: false };
    const archiveRepair = await prepareArchivePublication(tx, prepared, "session");
    let inserted = 0;
    let changed = 0;
    let minTs: string | null = null;
    for (const item of prepared) {
      const res = await insertEventsInTx(tx, item.events, { repairBlankProject: true });
      const count = res.inserted;
      inserted += count;
      changed += res.inserted + res.updated;
      if (res.minTs !== null && (minTs === null || res.minTs < minTs)) minTs = res.minTs;
      await tx`
        INSERT INTO gateway_usage_historical_session_state (file_id, tool, identity, session_key, generation, committed_bytes, events_ingested, project, status, error, attribution_version, skipped_records, line_limit_bytes, updated_at)
        VALUES (${item.file.id}::bigint, ${item.file.kind}, ${item.identity}, ${item.file.session_ref}, ${item.file.generation}, ${item.committedBytes}, ${count}, ${item.project}, ${item.status}, ${item.error}, ${HISTORICAL_SESSION_ATTRIBUTION_VERSION}, ${item.skippedRecords ?? 0}, ${maxLineBytes}, now())
        ON CONFLICT (file_id) DO UPDATE SET
          tool = EXCLUDED.tool,
          identity = EXCLUDED.identity,
          session_key = EXCLUDED.session_key,
          generation = EXCLUDED.generation,
          committed_bytes = EXCLUDED.committed_bytes,
          events_ingested = gateway_usage_historical_session_state.events_ingested + EXCLUDED.events_ingested,
          project = COALESCE(EXCLUDED.project, gateway_usage_historical_session_state.project),
          status = EXCLUDED.status,
          error = EXCLUDED.error,
          attribution_version = EXCLUDED.attribution_version,
          skipped_records = EXCLUDED.skipped_records,
          line_limit_bytes = EXCLUDED.line_limit_bytes,
          updated_at = now()
        WHERE (EXCLUDED.generation, EXCLUDED.committed_bytes) > (gateway_usage_historical_session_state.generation, gateway_usage_historical_session_state.committed_bytes)
          OR ((EXCLUDED.generation, EXCLUDED.committed_bytes) = (gateway_usage_historical_session_state.generation, gateway_usage_historical_session_state.committed_bytes)
              AND (EXCLUDED.status <> 'partial' OR gateway_usage_historical_session_state.line_limit_bytes = 0
                   OR (gateway_usage_historical_session_state.status <> 'done'
                       AND EXCLUDED.line_limit_bytes >= gateway_usage_historical_session_state.line_limit_bytes)))`;
    }
    let history = EMPTY_RECONCILE;
    if (archiveRepair) {
      if (changed === 0) throw new ArchiveRepairDeferred("the overlapping archive could not write a ledger row");
      history = await reconcileHistoryInTx(tx, {
        getCutoffs: async () => cutoffs, loadBedrockIdentities: opts.loadBedrockIdentities,
      }, archiveRepair);
    } else if (changed > 0) {
      await tx`UPDATE gateway_usage_historical_history_state SET reconcile_version = 0 WHERE reconcile_version <> 0`;
    }
    await fenceHistoricalPublication(tx);
    if (minTs !== null) await rewindProjectsState(tx, minTs);
    if (history.minTs !== null && (minTs === null || history.minTs < minTs)) minTs = history.minTs;
    const bulkMarked = await markPostCutoffSessions(tx, tools, cutoffs, registryState);
    return { skipped: false as const, inserted, minTs, historyEventsInserted: history.inserted, bulkMarked };
  }).catch((err: unknown) => {
    if (err instanceof ArchiveRepairDeferred) return { skipped: true as const, deferredOverlap: err.allowBaselineReconcile };
    if ((err as { errno?: string } | null)?.errno === "40001") return { skipped: true as const, deferredOverlap: false };
    throw err;
  });
  if (commit.skipped) return { ...EMPTY_SESSION_PASS, deferredOverlap: commit.deferredOverlap, behind: true, skipped: true };
  return { filesProcessed: prepared.length + commit.bulkMarked, ...partialReadStats(prepared), eventsInserted: commit.inserted, historyEventsInserted: commit.historyEventsInserted, minTs: commit.minTs, behind, skipped: false };
}

/**
 * One bounded leader pass of pre-gateway historical usage ingestion into `gateway_usage`.
 * Safe to call repeatedly on a timer: idempotent across restarts, bounded by file count and
 * statement timeouts, and rewinds `gateway_usage_projects_state` automatically when older rows land.
 */
export async function ingestHistoricalUsageBatch(
  sql: SQL,
  opts: HistoricalIngestOptions = {},
): Promise<HistoricalIngestResult> {
  const result = await ingestHistoricalUsageBatchInner(sql, opts);
  if (opts.recoverProjects !== true || result.skipped || result.behind) return result;
  // Archive files are caught up: recover the project of blank rows from the stored evidence (bounded, idempotent).
  const recovery = await recoverHistoricalProjects(sql, opts.loadClaudeRegistry ? { claudeRegistry: opts.loadClaudeRegistry } : {});
  if (recovery.skipped) return { ...result, behind: true };
  return {
    ...result,
    projectRowsRecovered: recovery.rowsRecovered,
    minInsertedTs: result.minInsertedTs === null || (recovery.minTs !== null && recovery.minTs < result.minInsertedTs) ? (recovery.minTs ?? result.minInsertedTs) : result.minInsertedTs,
    behind: recovery.behind,
  };
}

async function ingestHistoricalUsageBatchInner(
  sql: SQL,
  opts: HistoricalIngestOptions = {},
): Promise<HistoricalIngestResult> {
  const maxFiles = Math.max(1, opts.maxFiles ?? HISTORICAL_INGEST_MAX_FILES);
  const maxLineBytes = Math.max(1024, Math.trunc(opts.maxLineBytes ?? HISTORICAL_INGEST_MAX_LINE_BYTES));
  const maxBatchBytes = Math.max(1024, opts.maxBatchBytes ?? HISTORICAL_INGEST_MAX_BATCH_BYTES);
  const concurrency = Math.max(1, Math.min(8, Math.trunc(opts.concurrency ?? HISTORICAL_INGEST_CONCURRENCY)));
  const statementMs = opts.statementTimeoutMs ?? HISTORICAL_INGEST_STATEMENT_TIMEOUT_MS;
  const lockMs = opts.lockTimeoutMs ?? HISTORICAL_INGEST_LOCK_TIMEOUT_MS;
  const objectTimeoutMs = opts.objectTimeoutMs ?? HISTORICAL_INGEST_OBJECT_TIMEOUT_MS;

  let cachedCutoffs: Promise<LiveCutoffs> | undefined;
  const loadCutoffs = (): Promise<LiveCutoffs> => {
    cachedCutoffs ??= loadLiveCutoffs(sql, statementMs, opts.poolMembersByProvider).catch((err: unknown) => {
      cachedCutoffs = undefined;
      throw err;
    });
    return cachedCutoffs;
  };
  const reconcileCutoffs = (tx: SQL): Promise<LiveCutoffs> => cachedCutoffs ?? readLiveCutoffs(tx, opts.poolMembersByProvider);

  // Session archive pass: runs once transcripts are caught up, and before the host-history reconcile so the
  // residuals already see every recovered session event.
  const sessionPassOpts = { loadBedrockIdentities: opts.loadBedrockIdentities, loadClaudeRegistry: opts.loadClaudeRegistry, maxFiles, maxLineBytes, maxBatchBytes, concurrency, statementTimeoutMs: statementMs, lockTimeoutMs: lockMs, objectTimeoutMs };
  const runSessionPass = async (): Promise<HistoricalSessionPassResult | undefined> =>
    opts.sessionsArchive ? ingestSessionArchiveBatch(sql, opts.sessionsArchive, loadCutoffs, sessionPassOpts) : undefined;
  const sessionFields = (r: HistoricalSessionPassResult | undefined, prepared: readonly { skippedRecords?: number }[] = []) => {
    const stats = partialReadStats(prepared);
    const partialFiles = (stats.partialFiles ?? 0) + (r?.partialFiles ?? 0);
    const skippedRecords = (stats.skippedRecords ?? 0) + (r?.skippedRecords ?? 0);
    return {
      ...(r && r.filesProcessed > 0 ? { sessionFilesProcessed: r.filesProcessed } : {}),
      ...(partialFiles > 0 ? { partialFiles, skippedRecords } : {}),
    };
  };
  const SKIPPED: HistoricalIngestResult = { filesProcessed: 0, eventsInserted: 0, historyEventsInserted: 0, minInsertedTs: null, behind: true, skipped: true };
  const reconcileHeldBatch = async (): Promise<HistoricalIngestResult> => {
    // A larger accepted snapshot can establish a new baseline before the next archive retry.
    const history = await reconcileHistoryPass(sql, reconcileCutoffs, statementMs, lockMs, opts.loadBedrockIdentities);
    return { ...SKIPPED, historyEventsInserted: history.inserted, minInsertedTs: history.minTs };
  };

  if (!opts.archive) {
    const sessionPass = await runSessionPass();
    if (sessionPass?.skipped) return sessionPass.deferredOverlap ? reconcileHeldBatch() : SKIPPED;
    // Defer the host-history reconcile while session backlog remains, exactly as for transcripts.
    const historyPass = sessionPass?.behind
      ? { inserted: 0, minTs: null, skipped: false }
      : await reconcileHistoryPass(sql, reconcileCutoffs, statementMs, lockMs, opts.loadBedrockIdentities);
    if (historyPass.skipped) {
      return {
        ...SKIPPED,
        filesProcessed: sessionPass?.filesProcessed ?? 0,
        eventsInserted: sessionPass?.eventsInserted ?? 0,
        minInsertedTs: sessionPass?.minTs ?? null,
        ...sessionFields(sessionPass),
      };
    }
    return {
      filesProcessed: sessionPass?.filesProcessed ?? 0,
      eventsInserted: sessionPass?.eventsInserted ?? 0,
      historyEventsInserted: historyPass.inserted + (sessionPass?.historyEventsInserted ?? 0),
      ...sessionFields(sessionPass),
      minInsertedTs: earliest(historyPass.minTs, sessionPass?.minTs ?? null),
      behind: sessionPass?.behind ?? false,
      skipped: false,
    };
  }

  const tools = [...HISTORICAL_TRANSCRIPT_TOOLS];
  const candidates = (await sql`
    SELECT f.id::text, f.tool, f.identity, f.project_key, f.session_id, f.rel_path, f.generation, f.shipped_bytes, f.detected_project, f.first_event_at,
      f.xmin::text AS file_version, s.xmin::text AS checkpoint_version
    FROM ais_transcript_file f
    LEFT JOIN gateway_usage_historical_file_state s ON s.file_id = f.id
    WHERE f.diverged_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM ais_transcript_file g
        WHERE (g.node, g.tool, g.identity, g.project_key, g.session_id) = (f.node, f.tool, f.identity, f.project_key, f.session_id)
          AND g.generation > f.generation AND g.shipped_bytes > 0 AND g.diverged_at IS NULL
      )
      AND f.shipped_bytes > 0
      AND f.tool = ANY(${tools}::text[])
      AND (
        s.file_id IS NULL
        OR s.generation <> f.generation
        OR (s.shipped_bytes <> f.shipped_bytes AND COALESCE(s.error, '') <> 'post_cutoff')
        OR (s.status = 'partial' AND s.line_limit_bytes < ${maxLineBytes})
        OR (s.status = 'done' AND s.line_limit_bytes = 0 AND COALESCE(s.error, '') <> 'post_cutoff' AND f.shipped_bytes > ${maxLineBytes})
      )
    ORDER BY COALESCE(f.first_event_at, f.last_event_at, f.created_at) ASC, f.id ASC
    LIMIT ${maxFiles + 1}`) as CandidateFileRow[];

  let behind = candidates.length > maxFiles;
  const batch = candidates.slice(0, maxFiles);
  if (batch.length === 0) {
    const sessionPass = await runSessionPass();
    if (sessionPass?.skipped) return sessionPass.deferredOverlap ? reconcileHeldBatch() : SKIPPED;
    const historyPass = sessionPass?.behind
      ? { inserted: 0, minTs: null, skipped: false }
      : await reconcileHistoryPass(sql, reconcileCutoffs, statementMs, lockMs, opts.loadBedrockIdentities);
    if (historyPass.skipped) {
      return {
        ...SKIPPED,
        filesProcessed: sessionPass?.filesProcessed ?? 0,
        eventsInserted: sessionPass?.eventsInserted ?? 0,
        minInsertedTs: sessionPass?.minTs ?? null,
        ...sessionFields(sessionPass),
      };
    }
    const backfill = await backfillTranscriptDetectedProjects(sql, opts.archive, {
      maxFiles,
      maxLineBytes,
      maxBatchBytes,
      concurrency,
      statementTimeoutMs: statementMs,
      lockTimeoutMs: lockMs,
      objectTimeoutMs,
    });
    const minInsertedTs = earliest(earliest(historyPass.minTs, sessionPass?.minTs ?? null), backfill.minBackfilledTs);
    return {
      filesProcessed: sessionPass?.filesProcessed ?? 0,
      eventsInserted: sessionPass?.eventsInserted ?? 0,
      historyEventsInserted: historyPass.inserted + (sessionPass?.historyEventsInserted ?? 0),
      ...sessionFields(sessionPass),
      ...(backfill.projectsBackfilled > 0 ? { detectedProjectsBackfilled: backfill.projectsBackfilled } : {}),
      minInsertedTs,
      behind: Boolean(sessionPass?.behind) || backfill.behind || backfill.skipped,
      skipped: false,
    };
  }

  interface PreparedFile extends PreparedArchive {
    file: CandidateFileRow;
    shippedBytes: number;
    status: "done" | "partial" | "skipped";
    skippedRecords?: number;
    error: string | null;
    project: string | null;
  }

  const { identities: liveCutoffs, pools: poolLiveCutoffs } = await loadCutoffs();
  const providerLiveCutoffs = providerLiveCutoffsFrom(liveCutoffs);
  const effectiveIdentityCutoff = makeEffectiveIdentityCutoff(liveCutoffs, poolLiveCutoffs);
  const prepared: PreparedFile[] = [];
  const toRead: CandidateFileRow[] = [];
  let batchBytes = 0;
  let postCutoffSkipped = 0;

  for (const file of batch) {
    const shippedBytes = Number(file.shipped_bytes);
    if (file.tool !== "pi") {
      const provider = canonicalGatewayProvider(file.tool);
      const firstEventMs = toMs(file.first_event_at);
      const liveCutoff = provider ? effectiveIdentityCutoff(provider, file.identity) : undefined;
      if (liveCutoff !== undefined && Number.isFinite(firstEventMs) && firstEventMs >= liveCutoff) {
        prepared.push({ file, shippedBytes, status: "done", error: "post_cutoff", project: file.detected_project, events: [] });
        postCutoffSkipped += 1;
        continue;
      }
    }
    if (toRead.length > 0 && batchBytes + shippedBytes > maxBatchBytes) {
      behind = true;
      continue;
    }
    toRead.push(file);
    batchBytes += shippedBytes;
  }

  let transientErrors = 0;
  let lastTransientError: unknown;

  if (toRead.length > 0) {
    const readFileIds = toRead.map((f) => f.id);
    const [knownProjects, sessionCutoffs, allParts, proofs] = await Promise.all([
      loadKnownProjects(sql),
      loadLiveSessionCutoffs(sql, [...new Set(toRead.map((f) => f.session_id).filter(Boolean))]),
      readTranscriptParts(sql, readFileIds),
      prepareCopyProofs(sql, "transcript", toRead.filter(f => f.tool === "codex").map(f => f.id)),
    ]);

    const partsByFile = new Map<string, PartRow[]>();
    for (const p of allParts) {
      let list = partsByFile.get(p.file_id);
      if (!list) {
        list = [];
        partsByFile.set(p.file_id, list);
      }
      list.push(p);
    }

    const archive = opts.archive;
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < toRead.length) {
        const file = toRead[nextIndex++]!;
        const shippedBytes = Number(file.shipped_bytes);
        const cutoffForProvider = (provider: GatewayProvider): number | undefined => {
          const idCutoff = effectiveIdentityCutoff(provider, file.identity);
          const sessCutoff = sessionCutoffs.get(sessionCutoffKey(provider, file.identity, file.session_id));
          if (idCutoff !== undefined && sessCutoff !== undefined) return Math.min(idCutoff, sessCutoff);
          return idCutoff ?? sessCutoff;
        };

        const extractor = createHistoricalTranscriptExtractor({
          tool: file.tool,
          identity: file.identity,
          sessionId: file.session_id,
          projectKey: file.project_key,
          detectedProject: file.detected_project,
          knownProjects,
          cutoffForProvider,
        });

        const parts = partsByFile.get(file.id) ?? [];
        let read: Awaited<ReturnType<typeof streamTranscriptEvents>>;
        try {
          read = await streamTranscriptEvents(
            parts,
            shippedBytes,
            archive,
            objectTimeoutMs,
            maxLineBytes,
            extractor,
            file.tool,
            proofs.get(file.id),
          );
        } catch (err) {
          if (err instanceof SealError && err.kind === "decrypt") throw err;
          transientErrors += 1;
          lastTransientError = err;
          behind = true;
          continue;
        }
        if ("miss" in read) {
          prepared.push({ file, parts, shippedBytes, status: "skipped", error: read.miss, project: file.detected_project, events: [] });
          continue;
        }
        const events = read.events;
        const project = events.find((e) => e.project !== null)?.project ?? file.detected_project ?? null;
        prepared.push({
          file, parts, shippedBytes, project, events, codexHeader: read.codexHeader, copyProof: proofs.get(file.id),
          status: read.skippedRecords > 0 ? "partial" : "done",
          error: read.skippedRecords > 0 ? "oversized_record" : null,
          skippedRecords: read.skippedRecords,
        });
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, toRead.length) }, () => worker()));
  }

  if (prepared.length === 0 && transientErrors > 0) {
    throw lastTransientError;
  }

  const commit = await sql.begin(async (tx) => {
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
    await tx`SET LOCAL TIME ZONE 'UTC'`;
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return { skipped: true as const, deferredOverlap: false };

    const archiveRepair = await prepareArchivePublication(tx, prepared, "transcript");
    let inserted = 0;
    let changed = 0;
    let minTs: string | null = null;
    for (const item of prepared) {
      const res = await insertEventsInTx(tx, item.events, { repairBlankProject: true });
      const count = res.inserted;
      inserted += count;
      changed += res.inserted + res.updated;
      if (res.minTs !== null && (minTs === null || res.minTs < minTs)) minTs = res.minTs;
      await tx`
        INSERT INTO gateway_usage_historical_file_state (file_id, generation, shipped_bytes, events_ingested, project, status, error, skipped_records, line_limit_bytes, updated_at)
        VALUES (${item.file.id}::bigint, ${item.file.generation}, ${item.shippedBytes}, ${count}, ${item.project}, ${item.status}, ${item.error}, ${item.skippedRecords ?? 0}, ${maxLineBytes}, now())
        ON CONFLICT (file_id) DO UPDATE SET
          generation = EXCLUDED.generation,
          shipped_bytes = EXCLUDED.shipped_bytes,
          events_ingested = gateway_usage_historical_file_state.events_ingested + EXCLUDED.events_ingested,
          project = COALESCE(EXCLUDED.project, gateway_usage_historical_file_state.project),
          status = EXCLUDED.status,
          error = EXCLUDED.error,
          skipped_records = EXCLUDED.skipped_records,
          line_limit_bytes = EXCLUDED.line_limit_bytes,
          updated_at = now()
        WHERE (EXCLUDED.generation, EXCLUDED.shipped_bytes) > (gateway_usage_historical_file_state.generation, gateway_usage_historical_file_state.shipped_bytes)
          OR ((EXCLUDED.generation, EXCLUDED.shipped_bytes) = (gateway_usage_historical_file_state.generation, gateway_usage_historical_file_state.shipped_bytes)
              AND (EXCLUDED.status <> 'partial' OR gateway_usage_historical_file_state.line_limit_bytes = 0
                   OR (gateway_usage_historical_file_state.status <> 'done'
                       AND EXCLUDED.line_limit_bytes >= gateway_usage_historical_file_state.line_limit_bytes)))`;
    }
    let history = EMPTY_RECONCILE;
    if (archiveRepair) {
      if (changed === 0) throw new ArchiveRepairDeferred("the overlapping archive could not write a ledger row");
      history = await reconcileHistoryInTx(tx, { getCutoffs: loadCutoffs, loadBedrockIdentities: opts.loadBedrockIdentities }, archiveRepair);
    } else if (changed > 0) {
      await tx`UPDATE gateway_usage_historical_history_state SET reconcile_version = 0 WHERE reconcile_version <> 0`;
    }
    await fenceHistoricalPublication(tx);
    if (minTs !== null) await rewindProjectsState(tx, minTs);
    if (history.minTs !== null && (minTs === null || history.minTs < minTs)) minTs = history.minTs;
    let bulkMarked = 0;
    if (behind && postCutoffSkipped > 0) {
      const directCutoffTools: string[] = [];
      const directCutoffIdentities: string[] = [];
      const directCutoffIso: string[] = [];
      const poolCutoffTools: string[] = [];
      const poolCutoffIso: string[] = [];
      for (const tool of HISTORICAL_TRANSCRIPT_TOOLS) {
        if (tool === "pi") continue;
        const provider = canonicalGatewayProvider(tool);
        if (!provider) continue;
        const prefix = `${provider}\u0000`;
        for (const [key, ms] of liveCutoffs) {
          if (!key.startsWith(prefix)) continue;
          directCutoffTools.push(tool);
          directCutoffIdentities.push(key.slice(prefix.length));
          directCutoffIso.push(new Date(ms).toISOString());
        }
        const poolMs = poolLiveCutoffs.get(provider) ?? providerLiveCutoffs.get(provider);
        if (poolMs !== undefined) {
          poolCutoffTools.push(tool);
          poolCutoffIso.push(new Date(poolMs).toISOString());
        }
      }
      if (directCutoffTools.length > 0 || poolCutoffTools.length > 0) {
        const bulkRows = (await tx`
          WITH direct_cutoffs AS (
            SELECT tool, identity, first_ts::timestamptz AS first_ts
            FROM unnest(
              COALESCE(${directCutoffTools.length > 0 ? directCutoffTools : null}::text[], ARRAY[]::text[]),
              COALESCE(${directCutoffIdentities.length > 0 ? directCutoffIdentities : null}::text[], ARRAY[]::text[]),
              COALESCE(${directCutoffIso.length > 0 ? directCutoffIso : null}::text[], ARRAY[]::text[])
            ) AS t(tool, identity, first_ts)
          ),
          provider_cutoffs AS (
            SELECT tool, first_ts::timestamptz AS first_ts
            FROM unnest(
              COALESCE(${poolCutoffTools.length > 0 ? poolCutoffTools : null}::text[], ARRAY[]::text[]),
              COALESCE(${poolCutoffIso.length > 0 ? poolCutoffIso : null}::text[], ARRAY[]::text[])
            ) AS t(tool, first_ts)
          ),
          post_cutoff AS (
            SELECT f.id, f.generation, f.shipped_bytes, f.detected_project
            FROM ais_transcript_file f
            LEFT JOIN gateway_usage_historical_file_state s ON s.file_id = f.id
            LEFT JOIN direct_cutoffs dc ON dc.tool = f.tool AND dc.identity = f.identity
            LEFT JOIN provider_cutoffs pc ON pc.tool = f.tool
              AND (lower(trim(f.identity)) IN ('swap', 'pool') OR lower(trim(f.identity)) LIKE '%-pool')
            WHERE f.diverged_at IS NULL
              AND f.shipped_bytes > 0
              AND f.tool = ANY(${tools}::text[])
              AND f.tool <> 'pi'
              AND f.first_event_at IS NOT NULL
              AND COALESCE(dc.first_ts, pc.first_ts) IS NOT NULL
              AND f.first_event_at >= COALESCE(dc.first_ts, pc.first_ts)
              AND (
                s.file_id IS NULL
                OR s.generation <> f.generation
                OR (s.shipped_bytes <> f.shipped_bytes AND COALESCE(s.error, '') <> 'post_cutoff')
              )
            LIMIT ${HISTORICAL_INGEST_POST_CUTOFF_BULK_LIMIT} FOR SHARE OF f
          ),
          upserted AS (
            INSERT INTO gateway_usage_historical_file_state (file_id, generation, shipped_bytes, events_ingested, project, status, error, updated_at)
            SELECT id, generation, shipped_bytes, 0, detected_project, 'done', 'post_cutoff', now()
            FROM post_cutoff
            ON CONFLICT (file_id) DO UPDATE SET
              generation = EXCLUDED.generation,
              shipped_bytes = EXCLUDED.shipped_bytes,
              project = COALESCE(EXCLUDED.project, gateway_usage_historical_file_state.project),
              status = EXCLUDED.status,
              error = EXCLUDED.error,
              skipped_records = 0,
              line_limit_bytes = 0,
              updated_at = now()
            RETURNING 1
          )
          SELECT count(*)::int AS count FROM upserted`) as Array<{ count?: number | string }>;
        bulkMarked = Number(bulkRows[0]?.count ?? 0);
      }
    }
    return { skipped: false as const, inserted, minTs, historyEventsInserted: history.inserted, bulkMarked };
  }).catch((err: unknown) => {
    if (err instanceof ArchiveRepairDeferred) return { skipped: true as const, deferredOverlap: err.allowBaselineReconcile };
    if ((err as { errno?: string } | null)?.errno === "40001") return { skipped: true as const, deferredOverlap: false };
    throw err;
  });

  if (commit.skipped) return commit.deferredOverlap ? reconcileHeldBatch() : SKIPPED;

  // Overlaps publish with their residuals. Other host-history changes can wait until the archives catch up.
  const sessionPass = behind ? undefined : await runSessionPass();
  const heldHistory = sessionPass?.deferredOverlap ? await reconcileHeldBatch() : null;
  const deferHistory = behind || Boolean(sessionPass?.behind) || Boolean(sessionPass?.skipped);
  const historyPass = deferHistory
    ? { inserted: 0, minTs: null, skipped: false }
    : await reconcileHistoryPass(sql, reconcileCutoffs, statementMs, lockMs, opts.loadBedrockIdentities);
  const backfill = deferHistory || historyPass.skipped
    ? { filesScanned: 0, projectsBackfilled: 0, minBackfilledTs: null, behind: false, skipped: false }
    : await backfillTranscriptDetectedProjects(sql, opts.archive, {
        maxFiles,
        maxLineBytes,
        maxBatchBytes,
        concurrency,
        statementTimeoutMs: statementMs,
        lockTimeoutMs: lockMs,
        objectTimeoutMs,
      });
  const minInsertedTs = earliest(
    earliest(earliest(commit.minTs, historyPass.minTs), earliest(sessionPass?.minTs ?? null, heldHistory?.minInsertedTs ?? null)),
    backfill.minBackfilledTs,
  );
  return {
    filesProcessed: prepared.length + commit.bulkMarked + (sessionPass?.filesProcessed ?? 0),
    eventsInserted: commit.inserted + (sessionPass?.eventsInserted ?? 0),
    historyEventsInserted: commit.historyEventsInserted + historyPass.inserted + (sessionPass?.historyEventsInserted ?? 0) + (heldHistory?.historyEventsInserted ?? 0),
    ...sessionFields(sessionPass, prepared),
    ...(backfill.projectsBackfilled > 0 ? { detectedProjectsBackfilled: backfill.projectsBackfilled } : {}),
    minInsertedTs,
    behind: deferHistory || historyPass.skipped || backfill.behind || backfill.skipped,
    skipped: false,
  };
}
