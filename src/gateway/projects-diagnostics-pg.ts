import type { SQL } from "bun";
import { ARCHIVED_PROJECT_METADATA_VERSION, loadLiveCutoffs, readHistoryPublication } from "./historical-ingest-pg.ts";
import { previewNestedClaude, readProjectRecoveryDiagnostics } from "./project-recovery-pg.ts";
import { TRANSCRIPT_METADATA_VERSION } from "./transcripts/shipper.ts";
import type { GatewayProvider, ProjectsDiagnostics, UnattributedBucket } from "./types.ts";

/** Most buckets of the unattributed list; the monthly totals stay complete. */
export const DIAGNOSTICS_MAX_BUCKETS = 100;
const MAX_CUTOFFS = 500;
/** Most (provider, model) pairs of the unpriced list. */
export const UNPRICED_MAX_MODELS = 20;
const STATEMENT_MS = 15_000;
const CUTOFF_MS = 12_000;

const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
const source = (v: unknown): "tr" | "hh" | "live" => (v === "tr" || v === "hh" ? v : "live");

// The source of a ledger row: its historical key prefix, else a live gateway request.
const SOURCE_SQL = `CASE
  WHEN u.app = 'historical-ingest' AND u.historical_key LIKE 'tr:%' THEN 'tr'
  WHEN u.app = 'historical-ingest' AND u.historical_key LIKE 'hh:%' THEN 'hh'
  ELSE 'live' END`;

// The journal contains replaced rows only. Never assemble a fictitious snapshot from different
// replacement batches. Compare the first batch per group with the same group in the current report.
export const RETAINED_PROJECT_COMPARISON_SQL = `
WITH versions AS (
  SELECT h.replaced_at, r.*,
    min(h.replaced_at) OVER (PARTITION BY r.day, r.provider, r.identity, r.client) AS first_change
  FROM gateway_usage_projects_history h
  CROSS JOIN LATERAL jsonb_populate_record(NULL::gateway_usage_projects_daily, h.prior_row) r
  WHERE h.prior_row->>'zone' = $1
), combined AS (
  SELECT true AS prior, day, provider, identity, client, project, requests, unpriced_requests,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd
  FROM versions WHERE replaced_at = first_change
  UNION ALL
  SELECT false, day, provider, identity, client, project, requests, unpriced_requests,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd
  FROM gateway_usage_projects_daily WHERE zone = $1
), totals AS (
  SELECT prior, day, provider, identity, client,
    ARRAY[sum(requests), sum(unpriced_requests), sum(input_tokens), sum(output_tokens),
          sum(cache_read_tokens), sum(cache_write_tokens)] AS counters,
    round(sum(est_cost_usd::numeric), 6) AS cost,
    coalesce(sum(est_cost_usd::numeric) FILTER (WHERE project = ''), 0) AS blank
  FROM combined GROUP BY prior, day, provider, identity, client
), compared AS (
  SELECT provider, a.blank AS previous_blank, b.blank AS current_blank,
    CASE WHEN a.day IS NULL THEN 'current_only' WHEN b.day IS NULL THEN 'retained_only'
         WHEN a.counters = b.counters AND a.cost = b.cost THEN 'balanced' ELSE 'different' END AS comparison
  FROM (SELECT * FROM totals WHERE prior) a
  FULL JOIN (SELECT * FROM totals WHERE NOT prior) b USING (day, provider, identity, client)
)
SELECT provider, comparison, count(*)::int AS groups,
  sum(previous_blank)::float8 AS previous_blank, sum(current_blank)::float8 AS current_blank
FROM compared GROUP BY provider, comparison ORDER BY provider, comparison`;

export async function compareRetainedProjects(tx: SQL, zone: string) {
  const rows = await tx.unsafe(RETAINED_PROJECT_COMPARISON_SQL, [zone]);
  return rows.map((row: Record<string, unknown>) => ({
    provider: String(row.provider), comparison: String(row.comparison), groups: Number(row.groups),
    previousBlankUsd: row.previous_blank == null ? null : Number(row.previous_blank),
    currentBlankUsd: row.current_blank == null ? null : Number(row.current_blank),
  }));
}

/** Bounded, read-only counts for finding unattributed usage. Runs in one read-only transaction with a statement timeout. */
export async function readProjectsDiagnostics(sql: SQL, now: Date = new Date()): Promise<ProjectsDiagnostics> {
  const parts = await sql.begin("READ ONLY", async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_MS}`);
    // One scan of the ledger feeds both the bucket list and the monthly totals. The filter matches the rollup:
    // billable rows only, and a row counts as unattributed only when its app has no default project either.
    const grouped = (await tx.unsafe(
      `WITH un AS (
         SELECT to_char(u.ts AT TIME ZONE 'UTC', 'YYYY-MM') AS month, ${SOURCE_SQL} AS source,
                u.provider, u.identity, u.app, u.est_cost_usd AS cost,
                (u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_write_tokens) AS tokens
         FROM gateway_usage u
         LEFT JOIN gateway_apps a ON a.name = u.app
         WHERE u.historical_active AND (u.status = 'ok' OR u.input_tokens > 0 OR u.output_tokens > 0 OR u.cache_read_tokens > 0
                OR u.cache_write_tokens > 0 OR u.est_cost_usd > 0)
           AND COALESCE(NULLIF(trim(u.project), ''), NULLIF(trim(a.default_project), ''), '') = ''
       ), buckets AS (
         SELECT month, source, provider, identity, app, count(*) AS requests,
                COALESCE(sum(cost), 0) AS cost, COALESCE(sum(tokens), 0) AS tokens
         FROM un GROUP BY 1, 2, 3, 4, 5
       )
       SELECT 'b' AS kind, month, source, provider, identity, app, requests, cost, tokens FROM (
         SELECT * FROM buckets ORDER BY cost DESC, requests DESC LIMIT ${DIAGNOSTICS_MAX_BUCKETS + 1}
       ) topb
       UNION ALL
       SELECT 't', month, source, NULL, NULL, NULL, sum(requests), sum(cost), NULL
       FROM buckets GROUP BY month, source`,
    )) as Array<Record<string, unknown>>;
    const buckets = grouped
      .filter((r) => r.kind === "b")
      .sort((x, y) => num(y.cost) - num(x.cost) || num(y.requests) - num(x.requests));
    const totals = grouped
      .filter((r) => r.kind === "t")
      .sort((x, y) => String(y.month).localeCompare(String(x.month)) || String(x.source).localeCompare(String(y.source)));
    const files = (await tx`
      SELECT tool, COALESCE(detected_project, '') <> '' AS has_project, (metadata_version < ${TRANSCRIPT_METADATA_VERSION}
        OR (tool = 'claude' AND COALESCE(detected_project, '') = '' AND metadata_version < ${ARCHIVED_PROJECT_METADATA_VERSION})) AS stale, count(*) AS files
      FROM ais_transcript_file GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`) as Array<Record<string, unknown>>;
    const states = (await tx`
      SELECT status, error, count(*) AS files, sum(skipped_records) AS skipped_records
      FROM gateway_usage_historical_file_state GROUP BY 1, 2 ORDER BY 1, 2`) as Array<Record<string, unknown>>;
    const sessionStates = (await tx`
      SELECT status, error, COALESCE(project, '') <> '' AS has_project, attribution_version, count(*) AS files, sum(skipped_records) AS skipped_records
      FROM gateway_usage_historical_session_state GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`) as Array<Record<string, unknown>>;
    // One zone only: the rollup keeps a row set per zone, so summing every zone would double-count each month.
    // Serve the newest complete zone, else the zone with the most progress (same rule as the console reads).
    const zoneRow = (await tx`
      SELECT zone FROM gateway_usage_projects_state ORDER BY complete DESC, rolled_through DESC NULLS LAST, zone LIMIT 1`) as Array<Record<string, unknown>>;
    const rollZone = zoneRow[0]?.zone === undefined ? null : String(zoneRow[0].zone);
    const rolled = rollZone === null ? [] : ((await tx`
      SELECT to_char(day, 'YYYY-MM') AS month, provider, identity,
             COALESCE(sum(est_cost_usd), 0) AS cost, COALESCE(sum(requests), 0) AS requests,
             COALESCE(sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0) AS tokens
      FROM gateway_usage_projects_daily WHERE project = '' AND zone = ${rollZone}
      GROUP BY 1, 2, 3 ORDER BY cost DESC, requests DESC LIMIT ${DIAGNOSTICS_MAX_BUCKETS}`) as Array<Record<string, unknown>>);
    const rolledTotals = rollZone === null ? [] : ((await tx`
      SELECT to_char(day, 'YYYY-MM') AS month,
             COALESCE(sum(est_cost_usd), 0) AS cost, COALESCE(sum(requests), 0) AS requests,
             COALESCE(sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0) AS tokens
      FROM gateway_usage_projects_daily WHERE project = '' AND zone = ${rollZone}
      GROUP BY 1 ORDER BY 1 DESC`) as Array<Record<string, unknown>>);
    const trArchive = (await tx`
      SELECT to_char(COALESCE(first_event_at, last_event_at, created_at) AT TIME ZONE 'UTC', 'YYYY-MM') AS month, tool,
             COALESCE(detected_project, '') <> '' AS has_project, count(*) AS files
      FROM ais_transcript_file GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`) as Array<Record<string, unknown>>;
    const sessArchive = (await tx`
      SELECT to_char(COALESCE(started_at, updated_at, last_ingest_at) AT TIME ZONE 'UTC', 'YYYY-MM') AS month, kind AS tool,
             COALESCE(project, '') <> '' AS has_project, count(*) AS files
      FROM ais_session_file GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`) as Array<Record<string, unknown>>;
    const projectRecovery = await readProjectRecoveryDiagnostics(tx);
    return { rollZone, projectRecovery, buckets, totals, files, states, sessionStates, rolled, rolledTotals, trArchive, sessArchive };
  });

  // The unpriced list is a diagnostic extra: a timeout on it must never fail the endpoint. It runs in its own transaction (a timeout aborts the one above).
  let unpriced: Array<Record<string, unknown>> = [];
  try {
    unpriced = await sql.begin("READ ONLY", async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = ${CUTOFF_MS}`);
      // Rows with tokens and no price: the (provider, model) pairs Loop 7 must price. A NULL cost is "unpriced", never a priced zero.
      return (await tx`
        SELECT provider, COALESCE(NULLIF(trim(model), ''), '') AS model, count(*) AS requests,
               COALESCE(sum(input_tokens + output_tokens), 0) AS tokens
        FROM gateway_usage
        WHERE historical_active AND est_cost_usd IS NULL AND (input_tokens + output_tokens) > 0
        GROUP BY 1, 2 ORDER BY tokens DESC, requests DESC, provider, model LIMIT ${UNPRICED_MAX_MODELS}`) as Array<Record<string, unknown>>;
    });
  } catch {
    unpriced = [];
  }
  // A slow cutoff query must never discard the roll-up and archive parts above: report the failure in `liveCutoffs.error`.
  let identityCutoffs = new Map<string, number>();
  let poolCutoffs = new Map<GatewayProvider, number>();
  let cutoffError: string | undefined;
  try {
    const cutoffs = await loadLiveCutoffs(sql, CUTOFF_MS);
    identityCutoffs = cutoffs.identities;
    poolCutoffs = cutoffs.pools;
  } catch (error) {
    cutoffError = error instanceof Error ? error.message : String(error);
  }
  let historyPublication: ProjectsDiagnostics["historyPublication"] = null;
  try {
    historyPublication = await sql.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_MS}`);
      return readHistoryPublication(tx);
    });
  } catch {
    // A failed watermark scan must not hide the ledger counts. Null means unknown.
  }
  let retainedComparison: ProjectsDiagnostics["retainedComparison"] = null;
  const zone = parts.rollZone;
  if (zone !== null) {
    try {
      retainedComparison = await sql.begin("READ ONLY", async tx => {
        await tx.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_MS}`);
        return { zone, rows: await compareRetainedProjects(tx, zone) };
      });
    } catch {
      // An unavailable journal or timeout cannot turn missing evidence into a zero balance.
    }
  }
  try {
    parts.projectRecovery.nestedClaudePreview = await sql.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async tx => {
      await tx.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_MS}`);
      return previewNestedClaude(tx);
    });
  } catch {
    parts.projectRecovery.nestedClaudePreview = null;
  }
  const iso = (ms: number): string => new Date(ms).toISOString();

  const list: UnattributedBucket[] = parts.buckets.slice(0, DIAGNOSTICS_MAX_BUCKETS).map((r) => ({
    month: String(r.month), source: source(r.source), provider: String(r.provider), identity: String(r.identity), app: String(r.app),
    requests: num(r.requests), estCostUsd: num(r.cost), tokens: num(r.tokens),
  }));
  return {
    generatedAt: now.toISOString(),
    unattributedByMonthSource: list,
    unattributedTruncated: parts.buckets.length > DIAGNOSTICS_MAX_BUCKETS,
    unattributedTotals: parts.totals.map((r) => ({ month: String(r.month), source: source(r.source), requests: num(r.requests), estCostUsd: num(r.cost) })),
    transcriptFileStats: parts.files.map((r) => ({ tool: String(r.tool), hasProject: r.has_project === true, staleMetadata: r.stale === true, files: num(r.files) })),
    historicalFileStateStats: parts.states.map((r) => ({
      status: String(r.status), error: r.error === null || r.error === undefined ? null : String(r.error), files: num(r.files),
      ...(num(r.skipped_records) > 0 ? { skippedRecords: num(r.skipped_records) } : {}),
    })),
    historicalSessionStateStats: parts.sessionStates.map((r) => ({
      status: String(r.status), error: r.error === null || r.error === undefined ? null : String(r.error),
      hasProject: r.has_project === true, attributionVersion: num(r.attribution_version), files: num(r.files),
      ...(num(r.skipped_records) > 0 ? { skippedRecords: num(r.skipped_records) } : {}),
    })),
    postRollupUnattributed: parts.rolled.map((r) => ({
      month: String(r.month), provider: String(r.provider), identity: String(r.identity),
      estCostUsd: num(r.cost), requests: num(r.requests), tokens: num(r.tokens),
    })),
    postRollupUnattributedTotals: parts.rolledTotals.map((r) => ({
      month: String(r.month), estCostUsd: num(r.cost), requests: num(r.requests), tokens: num(r.tokens),
    })),
    projectRecovery: parts.projectRecovery,
    historyPublication,
    retainedComparison,
    unpricedByProviderModel: unpriced.map((r) => ({ provider: String(r.provider), model: String(r.model), requests: num(r.requests), tokens: num(r.tokens) })),
    archiveCoverageByMonth: {
      transcriptFiles: parts.trArchive.map((r) => ({ month: String(r.month), tool: String(r.tool), hasProject: r.has_project === true, files: num(r.files) })),
      sessionFiles: parts.sessArchive.map((r) => ({ month: String(r.month), tool: String(r.tool), hasProject: r.has_project === true, files: num(r.files) })),
    },
    liveCutoffs: {
      identities: [...identityCutoffs]
        .filter(([, ms]) => Number.isFinite(ms))
        .slice(0, MAX_CUTOFFS)
        .map(([key, ms]) => {
          const [provider = "", identity = ""] = key.split("\u0000");
          return { provider, identity, cutoff: iso(ms) };
        })
        .sort((a, b) => a.provider.localeCompare(b.provider) || a.identity.localeCompare(b.identity)),
      pools: [...poolCutoffs].filter(([, ms]) => Number.isFinite(ms)).map(([provider, ms]) => ({ provider, cutoff: iso(ms) })).sort((a, b) => a.provider.localeCompare(b.provider)),
      ...(cutoffError === undefined ? {} : { error: cutoffError }),
    },
  };
}
