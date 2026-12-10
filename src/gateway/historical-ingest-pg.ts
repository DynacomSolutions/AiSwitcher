import type { SQL } from "bun";
import { validProjectLabel } from "../shared/project-label.ts";
import {
  canonicalGatewayProvider,
  createHistoricalTranscriptExtractor,
  extractHistoricalHistoryEvents,
  HISTORICAL_INGEST_APP,
  HISTORICAL_TRANSCRIPT_TOOLS,
  isPoolIdentity,
  type HistoricalTranscriptExtractor,
  type HistoricalTranscriptTotal,
  type HistoricalUsageEvent,
} from "./historical-ingest.ts";
import { decodeProjectKey } from "./transcript-project.ts";
import type { ObjectStore } from "./transcripts/object-store.ts";
import { MAX_PART_STORED_BYTES, openPart, SealError } from "./transcripts/seal.ts";
import { TRANSCRIPT_METADATA_VERSION, TranscriptProjectTracker } from "./transcripts/shipper.ts";
import type { GatewayProvider, UsageHistoryStored } from "./types.ts";

/** Own advisory lock key for historical ingestion, separate from tool and project rollups. */
export const HISTORICAL_INGEST_LOCK_KEY = 7_410_160;
/**
 * Monotonic version of the host-history reconciliation algorithm stored in
 * `gateway_usage_historical_history_state.reconcile_version`. Bump this whenever
 * `extractHistoricalHistoryEvents` or `reconcileHistoryPass` changes what rows it emits,
 * so rolling updates cannot let an older pod poison the watermark for the new reconciler.
 */
export const HISTORICAL_HISTORY_RECONCILE_VERSION = 7;

export const HISTORICAL_INGEST_MAX_FILES = 40;
export const HISTORICAL_INGEST_POST_CUTOFF_BULK_LIMIT = 5_000;
/** Maximum length (chars) buffered for a single JSONL line across part boundaries before discarding that corrupt line. */
export const HISTORICAL_INGEST_MAX_LINE_BYTES = 16 * 1024 * 1024;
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

export interface HistoricalIngestOptions {
  /** Archive object store + age identity; when omitted, only the `gateway_usage_history` pass runs. */
  archive?: HistoricalIngestArchive;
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
  minInsertedTs: string | null;
  behind: boolean;
  skipped: boolean;
}

interface CandidateFileRow {
  id: string;
  tool: string;
  identity: string;
  project_key: string;
  session_id: string;
  generation: number;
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
  session_key: string;
  first_ts: Date | string;
}

const toMs = (v: Date | string | null | undefined): number =>
  v instanceof Date ? v.getTime() : typeof v === "string" ? Date.parse(v) : Number.NaN;

const toIso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

async function loadKnownProjects(sql: SQL): Promise<string[]> {
  const rows = (await sql`
    SELECT project FROM gateway_usage_projects_daily WHERE project <> '' GROUP BY project
    UNION
    SELECT lower(trim(project)) FROM ais_session_file WHERE COALESCE(trim(project), '') <> '' GROUP BY lower(trim(project))
    UNION
    SELECT lower(detected_project) FROM ais_transcript_file WHERE COALESCE(detected_project, '') <> '' GROUP BY lower(detected_project)
    UNION
    SELECT lower(trim(default_project)) FROM gateway_apps WHERE COALESCE(trim(default_project), '') <> '' GROUP BY lower(trim(default_project))`) as Array<Record<string, unknown>>;
  return rows
    .map((r) => validProjectLabel(Object.values(r)[0]))
    .filter((s): s is string => s !== undefined);
}

export async function loadLiveIdentityCutoffs(sql: SQL, statementMs: number): Promise<Map<string, number>> {
  const rows = await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    return (await tx`
      SELECT provider, identity, min(ts) AS first_ts
      FROM gateway_usage
      WHERE app <> ${HISTORICAL_INGEST_APP}
        AND app NOT LIKE 'e2e-%'
        AND app NOT LIKE 'smoke-%'
        AND (input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR est_cost_usd > 0)
      GROUP BY provider, identity`) as CutoffRow[];
  });
  const out = new Map<string, number>();
  for (const r of rows) {
    const ms = toMs(r.first_ts);
    if (Number.isFinite(ms)) out.set(`${r.provider}\u0000${r.identity}`, ms);
  }
  return out;
}

async function loadLiveSessionCutoffs(sql: SQL, sessionIds: string[]): Promise<Map<string, number>> {
  if (sessionIds.length === 0) return new Map();
  const rows = (await sql`
    SELECT provider, session_key, min(ts) AS first_ts
    FROM gateway_usage
    WHERE app <> ${HISTORICAL_INGEST_APP}
      AND app NOT LIKE 'e2e-%'
      AND app NOT LIKE 'smoke-%'
      AND (input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR est_cost_usd > 0)
      AND session_key = ANY(${sessionIds}::text[])
    GROUP BY provider, session_key`) as SessionCutoffRow[];
  const out = new Map<string, number>();
  for (const r of rows) {
    const ms = toMs(r.first_ts);
    if (Number.isFinite(ms)) out.set(`${r.provider}\u0000${r.session_key}`, ms);
  }
  return out;
}

async function insertEventsInTx(tx: SQL, events: readonly HistoricalUsageEvent[]): Promise<number> {
  if (events.length === 0) return 0;
  let inserted = 0;
  for (let i = 0; i < events.length; i += HISTORICAL_INGEST_INSERT_BATCH) {
    const chunk = events.slice(i, i + HISTORICAL_INGEST_INSERT_BATCH);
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
    const rows = (await tx`
      INSERT INTO gateway_usage ${tx(values)}
      ON CONFLICT (ts, historical_key) WHERE historical_key IS NOT NULL DO NOTHING
      RETURNING 1 AS ok`) as Array<{ ok: number }>;
    inserted += rows.length;
  }
  return inserted;
}

async function rewindProjectsState(tx: SQL, minTs: string): Promise<void> {
  await tx`
    UPDATE gateway_usage_projects_state s
    SET rolled_through = LEAST(s.rolled_through, (${minTs}::timestamptz AT TIME ZONE s.zone)::date),
        complete = false
    WHERE s.rolled_through > (${minTs}::timestamptz AT TIME ZONE s.zone)::date`;
}

async function streamTranscriptLines(
  parts: readonly PartRow[],
  shippedBytes: number,
  archive: HistoricalIngestArchive,
  objectTimeoutMs: number,
  maxLineBytes: number,
  onLine: (line: string) => boolean | void,
): Promise<{ ok: true } | { miss: string }> {
  if (parts.length === 0) return { miss: "no_parts" };
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let carry = "";
  let discardingOversizedLine = false;
  let stopped = false;

  const feedChunk = (chunk: string): void => {
    if (chunk.length === 0 || stopped) return;
    let start = 0;
    let nl = chunk.indexOf("\n", start);
    while (nl !== -1) {
      if (discardingOversizedLine) {
        discardingOversizedLine = false;
        carry = "";
      } else {
        const piece = chunk.slice(start, nl);
        if (carry.length + piece.length <= maxLineBytes) {
          const line = carry.length > 0 ? carry + piece : piece;
          carry = "";
          if (onLine(line) === true) {
            stopped = true;
            return;
          }
        } else {
          carry = "";
        }
      }
      start = nl + 1;
      nl = chunk.indexOf("\n", start);
    }
    if (start < chunk.length && !discardingOversizedLine && !stopped) {
      const tail = chunk.slice(start);
      if (carry.length + tail.length > maxLineBytes) {
        carry = "";
        discardingOversizedLine = true;
      } else {
        carry += tail;
      }
    }
  };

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
    feedChunk(decoder.decode(plain, { stream: true }));
    end = Number(part.end_offset);
    if (stopped) return { ok: true };
  }
  if (end !== shippedBytes) return { miss: "incomplete" };
  feedChunk(decoder.decode());
  if (!stopped && !discardingOversizedLine && carry.length > 0) {
    onLine(carry);
  }
  return { ok: true };
}

async function streamTranscriptEvents(
  parts: readonly PartRow[],
  shippedBytes: number,
  archive: HistoricalIngestArchive,
  objectTimeoutMs: number,
  maxLineBytes: number,
  extractor: HistoricalTranscriptExtractor,
): Promise<{ events: HistoricalUsageEvent[] } | { miss: string }> {
  const res = await streamTranscriptLines(parts, shippedBytes, archive, objectTimeoutMs, maxLineBytes, (line) => {
    extractor.pushLine(line);
  });
  if ("miss" in res) return res;
  return { events: extractor.finish() };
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
 * Computes each provider's earliest live gateway timestamp across its **pool member identities** only,
 * so pinned-only non-member accounts (which may enter the gateway earlier) never pull pool-identity
 * transcripts (`swap`, `pool`, `*-pool`) to an early cutoff.
 */
export async function loadLivePoolCutoffs(
  sql: SQL,
  liveCutoffs: ReadonlyMap<string, number>,
  statementMs: number,
  explicitPoolMembers?: ReadonlyMap<GatewayProvider, ReadonlySet<string>>,
): Promise<Map<GatewayProvider, number>> {
  const out = new Map<GatewayProvider, number>();
  if (explicitPoolMembers) {
    for (const [provider, members] of explicitPoolMembers) {
      let minMs: number | undefined;
      for (const member of members) {
        const ms = liveCutoffs.get(`${provider}\u0000${member}`);
        if (ms !== undefined && Number.isFinite(ms) && (minMs === undefined || ms < minMs)) {
          minMs = ms;
        }
      }
      if (minMs !== undefined) out.set(provider, minMs);
    }
  }
  const rows = await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    return (await tx`
      SELECT f.provider, f.identity, f.first_ts
      FROM gateway_apps a
      CROSS JOIN LATERAL (
        SELECT u.provider, u.identity, u.ts AS first_ts
        FROM gateway_usage u
        WHERE u.app = a.name
          AND (u.input_tokens > 0 OR u.output_tokens > 0 OR u.cache_read_tokens > 0 OR u.cache_write_tokens > 0 OR u.est_cost_usd > 0)
          AND u.identity <> '-'
        ORDER BY u.ts ASC
        LIMIT 1
      ) f
      WHERE a.name <> ${HISTORICAL_INGEST_APP}
        AND a.name NOT LIKE 'e2e-%'
        AND a.name NOT LIKE 'smoke-%'
        AND (CASE WHEN jsonb_typeof(a.target) = 'string' THEN (a.target #>> '{}')::jsonb ELSE a.target END)->>'kind' = 'pool'`) as CutoffRow[];
  });
  // Pool members whose own earlier direct traffic must survive: the lateral lookup only finds
  // the first pool row per app, which may belong to a different member.
  const pairProviders: string[] = [];
  const pairIdentities: string[] = [];
  for (const key of liveCutoffs.keys()) {
    const [prov, ident] = key.split("\u0000");
    if (prov && ident && ident !== "-") {
      pairProviders.push(prov);
      pairIdentities.push(ident);
    }
  }
  const memberRows =
    pairProviders.length === 0
      ? []
      : await sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
          return (await tx`
            SELECT p.provider, p.identity
            FROM unnest(${pairProviders}::text[], ${pairIdentities}::text[]) AS p(provider, identity)
            WHERE EXISTS (
              SELECT 1 FROM gateway_usage u
              JOIN gateway_apps pa ON pa.name = u.app
              WHERE u.provider = p.provider
                AND u.identity = p.identity
                AND pa.name <> ${HISTORICAL_INGEST_APP}
                AND pa.name NOT LIKE 'e2e-%'
                AND pa.name NOT LIKE 'smoke-%'
                AND (u.input_tokens > 0 OR u.output_tokens > 0 OR u.cache_read_tokens > 0 OR u.cache_write_tokens > 0 OR u.est_cost_usd > 0)
                AND (CASE WHEN jsonb_typeof(pa.target) = 'string' THEN (pa.target #>> '{}')::jsonb ELSE pa.target END)->>'kind' = 'pool'
              LIMIT 1)`) as { provider: string; identity: string }[];
        });
  for (const r of memberRows) {
    const provider = canonicalGatewayProvider(r.provider);
    if (!provider || explicitPoolMembers?.has(provider)) continue;
    const ms = liveCutoffs.get(`${r.provider}\u0000${r.identity}`);
    if (ms === undefined || !Number.isFinite(ms)) continue;
    const prev = out.get(provider);
    if (prev === undefined || ms < prev) out.set(provider, ms);
  }
  for (const r of rows) {
    const provider = canonicalGatewayProvider(r.provider);
    if (!provider) continue;
    if (explicitPoolMembers?.has(provider)) continue;
    const directMs = liveCutoffs.get(`${r.provider}\u0000${r.identity}`);
    const poolMs = toMs(r.first_ts);
    const ms =
      directMs !== undefined && Number.isFinite(poolMs)
        ? Math.min(directMs, poolMs)
        : directMs !== undefined
          ? directMs
          : Number.isFinite(poolMs)
            ? poolMs
            : undefined;
    if (ms === undefined) continue;
    const prev = out.get(provider);
    if (prev === undefined || ms < prev) out.set(provider, ms);
  }
  return out;
}

async function loadTranscriptCoverage(
  sql: SQL,
  statementMs: number,
  zone: string,
): Promise<HistoricalTranscriptTotal[]> {
  const rows = await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    return (await tx`
      SELECT provider, identity, to_char(ts AT TIME ZONE ${zone}::text, 'YYYY-MM-DD') AS day,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(est_cost_usd), 0) AS est_cost_usd
      FROM gateway_usage
      WHERE app = ${HISTORICAL_INGEST_APP}
        AND historical_key LIKE 'tr:%'
      GROUP BY 1, 2, 3`) as Record<string, unknown>[];
  });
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
    });
  }
  return out;
}

async function reconcileHistoryPass(
  sql: SQL,
  getLiveCutoffs: () => Promise<Map<string, number>>,
  getPoolLiveCutoffs: () => Promise<Map<GatewayProvider, number>>,
  statementMs: number,
  lockMs: number,
): Promise<{ inserted: number; minTs: string | null; skipped: boolean }> {
  const latest = (await sql`
    SELECT h.source, max(h.generation) AS generation
    FROM gateway_usage_history h
    WHERE h.source IN ('host-snapshot-daily', 'host-snapshot-daily-tokens', 'host-snapshot-models')
    GROUP BY h.source`) as Array<{ source: string; generation: Date | string }>;
  if (latest.length === 0) return { inserted: 0, minTs: null, skipped: false };

  const done = (await sql`
    SELECT source, generation, reconcile_version FROM gateway_usage_historical_history_state`) as Array<{
    source: string;
    generation: Date | string;
    reconcile_version?: number | string | null;
  }>;
  const doneBySource = new Map(
    done.map((r) => [
      r.source,
      {
        generation: toIso(r.generation),
        reconcileVersion: Number(r.reconcile_version ?? 1),
      },
    ]),
  );
  const needsWork = latest.some((r) => {
    const prev = doneBySource.get(r.source);
    return (
      !prev ||
      prev.generation !== toIso(r.generation) ||
      prev.reconcileVersion < HISTORICAL_HISTORY_RECONCILE_VERSION
    );
  });
  if (!needsWork) return { inserted: 0, minTs: null, skipped: false };

  const liveCutoffs = await getLiveCutoffs();
  const poolLiveCutoffs = await getPoolLiveCutoffs();

  const historyRows = (await sql`
    SELECT h.source, h.generation, h.provider, h.identity, to_char(h.day, 'YYYY-MM-DD') AS day, h.model,
      h.input_tokens, h.output_tokens, h.cache_read_tokens, h.cache_write_tokens, h.messages, h.est_cost_usd,
      to_char(h.first_day, 'YYYY-MM-DD') AS first_day, to_char(h.last_day, 'YYYY-MM-DD') AS last_day, h.zone, h.imported_at
    FROM gateway_usage_history h
    WHERE h.source IN ('host-snapshot-daily', 'host-snapshot-daily-tokens', 'host-snapshot-models')
      AND h.generation = (SELECT max(m.generation) FROM gateway_usage_history m WHERE m.source = h.source)`) as Record<string, unknown>[];

  const mapped: UsageHistoryStored[] = historyRows.map((r) => ({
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

  const historyZone = mapped[0]?.zone || "UTC";
  const transcriptTotals = await loadTranscriptCoverage(sql, statementMs, historyZone);

  const liveFirstDayByKey = new Map<string, string>();
  for (const [k, ms] of liveCutoffs) {
    liveFirstDayByKey.set(k, new Date(ms).toISOString().slice(0, 10));
  }
  const events = extractHistoricalHistoryEvents(mapped, liveFirstDayByKey, {
    transcriptTotals,
    liveFirstMsByKey: liveCutoffs,
    poolLiveFirstMsByProvider: poolLiveCutoffs,
  });

  return await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return { inserted: 0, minTs: null, skipped: true };
    const prev = (await tx`
      SELECT min(ts) AS min_ts
      FROM gateway_usage
      WHERE app = ${HISTORICAL_INGEST_APP}
        AND historical_key LIKE 'hh:%'`) as Array<{ min_ts: Date | string | null }>;
    const prevMinTs = prev[0]?.min_ts ? toIso(prev[0].min_ts) : null;
    await tx`
      DELETE FROM gateway_usage
      WHERE app = ${HISTORICAL_INGEST_APP}
        AND historical_key LIKE 'hh:%'`;
    const inserted = await insertEventsInTx(tx, events);
    let minTs: string | null = prevMinTs;
    for (const e of events) {
      if (minTs === null || e.ts < minTs) minTs = e.ts;
    }
    if ((inserted > 0 || prevMinTs !== null) && minTs !== null) await rewindProjectsState(tx, minTs);
    for (const r of latest) {
      const genIso = toIso(r.generation);
      await tx`
        INSERT INTO gateway_usage_historical_history_state (source, generation, reconcile_version, events_ingested, updated_at)
        VALUES (${r.source}, ${genIso}::timestamptz, ${HISTORICAL_HISTORY_RECONCILE_VERSION}, ${inserted}, now())
        ON CONFLICT (source) DO UPDATE SET
          generation = EXCLUDED.generation,
          reconcile_version = EXCLUDED.reconcile_version,
          events_ingested = EXCLUDED.events_ingested,
          updated_at = now()`;
    }
    return { inserted, minTs, skipped: false };
  });
}

interface BackfillCandidateRow {
  id: string;
  tool: string;
  project_key: string;
  shipped_bytes: number | string;
  event_ts?: Date | string | null;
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
 * transcripts whose `project_key` does not decode cleanly (such as `_` Codex rows and org-root Claude
 * sessions). Uses `metadata_version < TRANSCRIPT_METADATA_VERSION` so each file runs once, and rewinds
 * `gateway_usage_projects_state` for dates that gained a detected project.
 */
export async function backfillTranscriptDetectedProjects(
  sql: SQL,
  archive: HistoricalIngestArchive,
  opts: Pick<HistoricalIngestOptions, "maxFiles" | "maxLineBytes" | "maxBatchBytes" | "concurrency" | "statementTimeoutMs" | "lockTimeoutMs" | "objectTimeoutMs"> = {},
): Promise<DetectedProjectBackfillResult> {
  const maxFiles = Math.max(1, opts.maxFiles ?? HISTORICAL_INGEST_MAX_FILES);
  const maxLineBytes = Math.max(1024, opts.maxLineBytes ?? HISTORICAL_INGEST_MAX_LINE_BYTES);
  const maxBatchBytes = Math.max(1024, opts.maxBatchBytes ?? HISTORICAL_INGEST_MAX_BATCH_BYTES);
  const concurrency = Math.max(1, Math.min(8, Math.trunc(opts.concurrency ?? HISTORICAL_INGEST_CONCURRENCY)));
  const statementMs = opts.statementTimeoutMs ?? HISTORICAL_INGEST_STATEMENT_TIMEOUT_MS;
  const lockMs = opts.lockTimeoutMs ?? HISTORICAL_INGEST_LOCK_TIMEOUT_MS;
  const objectTimeoutMs = opts.objectTimeoutMs ?? HISTORICAL_INGEST_OBJECT_TIMEOUT_MS;

  const tools = [...HISTORICAL_TRANSCRIPT_TOOLS];
  const candidates = (await sql`
    SELECT tf.id::text, tf.tool, tf.project_key, tf.shipped_bytes,
           COALESCE(tf.first_event_at, tf.last_event_at, tf.created_at) AS event_ts
    FROM ais_transcript_file tf
    WHERE tf.diverged_at IS NULL
      AND tf.shipped_bytes > 0
      AND tf.tool = ANY(${tools}::text[])
      AND COALESCE(tf.detected_project, '') = ''
      AND tf.metadata_version < ${TRANSCRIPT_METADATA_VERSION}
    ORDER BY COALESCE(tf.last_event_at, tf.first_event_at, tf.created_at) DESC, tf.id DESC
    LIMIT ${maxFiles + 1}`) as BackfillCandidateRow[];

  let behind = candidates.length > maxFiles;
  const batch = candidates.slice(0, maxFiles);
  if (batch.length === 0) {
    return { filesScanned: 0, projectsBackfilled: 0, minBackfilledTs: null, behind: false, skipped: false };
  }

  const knownProjects = await loadKnownProjects(sql);
  interface BackfillOutcome {
    id: string;
    detectedProject: string | null;
    eventTs: string | null;
  }
  const outcomes: BackfillOutcome[] = [];
  const toRead: BackfillCandidateRow[] = [];
  let batchBytes = 0;

  for (const file of batch) {
    const decoded = decodeProjectKey(file.project_key, knownProjects);
    if (decoded !== undefined) {
      outcomes.push({ id: file.id, detectedProject: null, eventTs: null });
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
        const tracker = new TranscriptProjectTracker(knownProjects);
        let read: { ok: true } | { miss: string };
        try {
          read = await streamTranscriptLines(
            partsByFile.get(file.id) ?? [],
            shippedBytes,
            archive,
            objectTimeoutMs,
            maxLineBytes,
            (line) => {
              const hit = tracker.observeLine(line);
              return Boolean(hit.directProject);
            },
          );
        } catch (err) {
          if (err instanceof SealError && err.kind === "decrypt") throw err;
          behind = true;
          continue;
        }
        if ("miss" in read) {
          if (
            read.miss === "no_parts" ||
            read.miss === "corrupt_part" ||
            read.miss === "part_too_large" ||
            read.miss === "gap" ||
            read.miss === "missing_object"
          ) {
            outcomes.push({ id: file.id, detectedProject: null, eventTs: null });
          } else {
            behind = true;
          }
          continue;
        }
        const detected = tracker.resolve({ allowPlurality: true }) ?? null;
        const eventTs = detected && file.event_ts ? toIso(file.event_ts) : null;
        outcomes.push({ id: file.id, detectedProject: detected, eventTs });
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
    for (const item of outcomes) {
      if (item.detectedProject !== null) {
        await tx`
          UPDATE ais_transcript_file
          SET detected_project = COALESCE(NULLIF(detected_project, ''), ${item.detectedProject}),
              metadata_version = GREATEST(metadata_version, ${TRANSCRIPT_METADATA_VERSION}),
              metadata_updated_at = now()
          WHERE id = ${item.id}::bigint`;
        backfilled += 1;
        if (item.eventTs !== null && (minTs === null || item.eventTs < minTs)) {
          minTs = item.eventTs;
        }
      } else {
        await tx`
          UPDATE ais_transcript_file
          SET metadata_version = GREATEST(metadata_version, ${TRANSCRIPT_METADATA_VERSION})
          WHERE id = ${item.id}::bigint`;
      }
    }
    if (backfilled > 0 && minTs !== null) {
      await rewindProjectsState(tx, minTs);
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

/**
 * One bounded leader pass of pre-gateway historical usage ingestion into `gateway_usage`.
 * Safe to call repeatedly on a timer: idempotent across restarts, bounded by file count and
 * statement timeouts, and rewinds `gateway_usage_projects_state` automatically when older rows land.
 */
export async function ingestHistoricalUsageBatch(
  sql: SQL,
  opts: HistoricalIngestOptions = {},
): Promise<HistoricalIngestResult> {
  const maxFiles = Math.max(1, opts.maxFiles ?? HISTORICAL_INGEST_MAX_FILES);
  const maxLineBytes = Math.max(1024, opts.maxLineBytes ?? HISTORICAL_INGEST_MAX_LINE_BYTES);
  const maxBatchBytes = Math.max(1024, opts.maxBatchBytes ?? HISTORICAL_INGEST_MAX_BATCH_BYTES);
  const concurrency = Math.max(1, Math.min(8, Math.trunc(opts.concurrency ?? HISTORICAL_INGEST_CONCURRENCY)));
  const statementMs = opts.statementTimeoutMs ?? HISTORICAL_INGEST_STATEMENT_TIMEOUT_MS;
  const lockMs = opts.lockTimeoutMs ?? HISTORICAL_INGEST_LOCK_TIMEOUT_MS;
  const objectTimeoutMs = opts.objectTimeoutMs ?? HISTORICAL_INGEST_OBJECT_TIMEOUT_MS;

  let cachedLiveCutoffs: Map<string, number> | undefined;
  const getLiveCutoffs = async (): Promise<Map<string, number>> => {
    if (!cachedLiveCutoffs) {
      cachedLiveCutoffs = await loadLiveIdentityCutoffs(sql, statementMs);
    }
    return cachedLiveCutoffs;
  };
  let cachedPoolLiveCutoffs: Map<GatewayProvider, number> | undefined;
  const getPoolLiveCutoffs = async (): Promise<Map<GatewayProvider, number>> => {
    if (!cachedPoolLiveCutoffs) {
      cachedPoolLiveCutoffs = await loadLivePoolCutoffs(sql, await getLiveCutoffs(), statementMs, opts.poolMembersByProvider);
    }
    return cachedPoolLiveCutoffs;
  };

  if (!opts.archive) {
    const historyPass = await reconcileHistoryPass(sql, getLiveCutoffs, getPoolLiveCutoffs, statementMs, lockMs);
    if (historyPass.skipped) {
      return { filesProcessed: 0, eventsInserted: 0, historyEventsInserted: 0, minInsertedTs: null, behind: false, skipped: true };
    }
    return {
      filesProcessed: 0,
      eventsInserted: 0,
      historyEventsInserted: historyPass.inserted,
      minInsertedTs: historyPass.minTs,
      behind: false,
      skipped: false,
    };
  }

  const tools = [...HISTORICAL_TRANSCRIPT_TOOLS];
  const candidates = (await sql`
    SELECT f.id::text, f.tool, f.identity, f.project_key, f.session_id, f.generation, f.shipped_bytes, f.detected_project, f.first_event_at
    FROM ais_transcript_file f
    LEFT JOIN gateway_usage_historical_file_state s ON s.file_id = f.id
    WHERE f.diverged_at IS NULL
      AND f.shipped_bytes > 0
      AND f.tool = ANY(${tools}::text[])
      AND (
        s.file_id IS NULL
        OR s.generation <> f.generation
        OR (s.shipped_bytes <> f.shipped_bytes AND COALESCE(s.error, '') <> 'post_cutoff')
      )
    ORDER BY COALESCE(f.first_event_at, f.last_event_at, f.created_at) ASC, f.id ASC
    LIMIT ${maxFiles + 1}`) as CandidateFileRow[];

  let behind = candidates.length > maxFiles;
  const batch = candidates.slice(0, maxFiles);
  if (batch.length === 0) {
    const historyPass = await reconcileHistoryPass(sql, getLiveCutoffs, getPoolLiveCutoffs, statementMs, lockMs);
    if (historyPass.skipped) {
      return { filesProcessed: 0, eventsInserted: 0, historyEventsInserted: 0, minInsertedTs: null, behind: false, skipped: true };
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
    let minInsertedTs: string | null = historyPass.minTs;
    if (backfill.minBackfilledTs !== null && (minInsertedTs === null || backfill.minBackfilledTs < minInsertedTs)) {
      minInsertedTs = backfill.minBackfilledTs;
    }
    return {
      filesProcessed: 0,
      eventsInserted: 0,
      historyEventsInserted: historyPass.inserted,
      ...(backfill.projectsBackfilled > 0 ? { detectedProjectsBackfilled: backfill.projectsBackfilled } : {}),
      minInsertedTs,
      behind: backfill.behind || backfill.skipped,
      skipped: false,
    };
  }

  interface PreparedFile {
    file: CandidateFileRow;
    shippedBytes: number;
    status: "done" | "skipped";
    error: string | null;
    project: string | null;
    events: HistoricalUsageEvent[];
  }

  const liveCutoffs = await getLiveCutoffs();
  const providerLiveCutoffs = providerLiveCutoffsFrom(liveCutoffs);
  const poolLiveCutoffs = await getPoolLiveCutoffs();
  const effectiveIdentityCutoff = (provider: GatewayProvider, identity: string): number | undefined => {
    const direct = liveCutoffs.get(`${provider}\u0000${identity}`);
    if (direct !== undefined) return direct;
    if (isPoolIdentity(identity)) return poolLiveCutoffs.get(provider) ?? providerLiveCutoffs.get(provider);
    return undefined;
  };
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
    const [knownProjects, sessionCutoffs, allParts] = await Promise.all([
      loadKnownProjects(sql),
      loadLiveSessionCutoffs(sql, [...new Set(toRead.map((f) => f.session_id).filter(Boolean))]),
      sql`
        SELECT file_id::text, start_offset, end_offset, plain_bytes, object_bytes, sha256, stored_sha256, encrypted, object_key
        FROM ais_transcript_part
        WHERE file_id = ANY(${readFileIds}::bigint[])
        ORDER BY file_id, start_offset` as Promise<PartRow[]>,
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
          const sessCutoff = sessionCutoffs.get(`${provider}\u0000${file.session_id}`);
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

        let read: { events: HistoricalUsageEvent[] } | { miss: string };
        try {
          read = await streamTranscriptEvents(
            partsByFile.get(file.id) ?? [],
            shippedBytes,
            archive,
            objectTimeoutMs,
            maxLineBytes,
            extractor,
          );
        } catch (err) {
          if (err instanceof SealError && err.kind === "decrypt") throw err;
          transientErrors += 1;
          lastTransientError = err;
          behind = true;
          continue;
        }
        if ("miss" in read) {
          prepared.push({ file, shippedBytes, status: "skipped", error: read.miss, project: file.detected_project, events: [] });
          continue;
        }
        const events = read.events;
        const project = events.find((e) => e.project !== null)?.project ?? file.detected_project ?? null;
        prepared.push({ file, shippedBytes, status: "done", error: null, project, events });
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, toRead.length) }, () => worker()));
  }

  if (prepared.length === 0 && transientErrors > 0) {
    throw lastTransientError;
  }

  const commit = await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return { skipped: true as const, inserted: 0, minTs: null as string | null };

    let inserted = 0;
    let minTs: string | null = null;
    for (const item of prepared) {
      const count = await insertEventsInTx(tx, item.events);
      inserted += count;
      if (count > 0) {
        for (const e of item.events) {
          if (minTs === null || e.ts < minTs) minTs = e.ts;
        }
      }
      await tx`
        INSERT INTO gateway_usage_historical_file_state (file_id, generation, shipped_bytes, events_ingested, project, status, error, updated_at)
        VALUES (${item.file.id}::bigint, ${item.file.generation}, ${item.shippedBytes}, ${count}, ${item.project}, ${item.status}, ${item.error}, now())
        ON CONFLICT (file_id) DO UPDATE SET
          generation = EXCLUDED.generation,
          shipped_bytes = EXCLUDED.shipped_bytes,
          events_ingested = gateway_usage_historical_file_state.events_ingested + EXCLUDED.events_ingested,
          project = COALESCE(EXCLUDED.project, gateway_usage_historical_file_state.project),
          status = EXCLUDED.status,
          error = EXCLUDED.error,
          updated_at = now()`;
    }
    if (inserted > 0) {
      if (minTs !== null) await rewindProjectsState(tx, minTs);
      await tx`DELETE FROM gateway_usage_historical_history_state`;
    }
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
            LIMIT ${HISTORICAL_INGEST_POST_CUTOFF_BULK_LIMIT}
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
              updated_at = now()
            RETURNING 1
          )
          SELECT count(*)::int AS count FROM upserted`) as Array<{ count?: number | string }>;
        bulkMarked = Number(bulkRows[0]?.count ?? 0);
      }
    }
    return { skipped: false as const, inserted, minTs, bulkMarked };
  });

  if (commit.skipped) {
    return {
      filesProcessed: 0,
      eventsInserted: 0,
      historyEventsInserted: 0,
      minInsertedTs: null,
      behind: true,
      skipped: true,
    };
  }

  // Defer host-history residual reconciliation while catching up on a transcript backlog.
  // Clearing `gateway_usage_historical_history_state` inside the commit transaction ensures
  // the final (`!behind`) batch, or a retry after lock contention, reconciles `hh:` against
  // the complete `tr:` set.
  const historyPass = behind
    ? { inserted: 0, minTs: null, skipped: false }
    : await reconcileHistoryPass(sql, getLiveCutoffs, getPoolLiveCutoffs, statementMs, lockMs);
  const backfill = behind || historyPass.skipped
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
  let minInsertedTs: string | null = commit.minTs;
  if (historyPass.minTs !== null && (minInsertedTs === null || historyPass.minTs < minInsertedTs)) {
    minInsertedTs = historyPass.minTs;
  }
  if (backfill.minBackfilledTs !== null && (minInsertedTs === null || backfill.minBackfilledTs < minInsertedTs)) {
    minInsertedTs = backfill.minBackfilledTs;
  }
  return {
    filesProcessed: prepared.length + commit.bulkMarked,
    eventsInserted: commit.inserted,
    historyEventsInserted: historyPass.inserted,
    ...(backfill.projectsBackfilled > 0 ? { detectedProjectsBackfilled: backfill.projectsBackfilled } : {}),
    minInsertedTs,
    behind: behind || historyPass.skipped || backfill.behind || backfill.skipped,
    skipped: false,
  };
}
