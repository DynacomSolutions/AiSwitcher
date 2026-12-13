import type { HistoricalBedrockRegistrySnapshot } from "./historical-bedrock-identities.ts";
import type { SQL } from "bun";
import { ARCHIVED_PROJECT_METADATA_VERSION, loadLiveCutoffs, readHistoryPublication } from "./historical-ingest-pg.ts";
import { resolveClaudeRegistry, stateRegistry } from "./historical-claude-registry.ts";
import { readClaudeFolderDiagnostics, previewNestedClaude, readProjectRecoveryDiagnostics } from "./project-recovery-pg.ts";
import { storedProject } from "./projects-rollup-pg.ts";
import { TRANSCRIPT_METADATA_VERSION } from "./transcripts/shipper.ts";
import type { GatewayProvider, ProjectsDiagnostics, UnattributedBucket } from "./types.ts";

/** Most buckets of the unattributed list; the monthly totals stay complete. */
export const DIAGNOSTICS_MAX_BUCKETS = 100;
const MAX_CUTOFFS = 500;
/** Most (provider, model) pairs of the unpriced list. */
export const UNPRICED_MAX_MODELS = 20;
type PreviewLoader = () => Promise<HistoricalBedrockRegistrySnapshot | undefined>;
const previewLoaders = new WeakMap<SQL, PreviewLoader>();

export function registerBedrockPreviewLoader(sql: SQL, loader: PreviewLoader): void {
  previewLoaders.set(sql, loader);
}

// The home store can share this pool. Read it before the repeatable-read transaction.
async function previewRegistry(sql: SQL) {
  const load = previewLoaders.get(sql);
  if (!load) return;
  try {
    const [control] = await sql.begin("READ ONLY", async tx => {
      await tx.unsafe("SET LOCAL lock_timeout = '1s'");
      return tx`SELECT paused FROM gateway_usage_history_repair_control WHERE id = 1`;
    });
    if (control?.paused === true) return await load();
  } catch {
    // The direct preview remains available during a registry outage.
  }
  return undefined;
}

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
const RETAINED_GROUPS_SQL = `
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
), projects AS (
  SELECT day, provider, identity, client, project,
    sum(CASE WHEN prior THEN -requests ELSE requests END) AS req,
    sum(CASE WHEN prior THEN -unpriced_requests ELSE unpriced_requests END) AS unpriced,
    sum(CASE WHEN prior THEN -input_tokens ELSE input_tokens END) AS inp,
    sum(CASE WHEN prior THEN -output_tokens ELSE output_tokens END) AS outp,
    sum(CASE WHEN prior THEN -cache_read_tokens ELSE cache_read_tokens END) AS reads,
    sum(CASE WHEN prior THEN -cache_write_tokens ELSE cache_write_tokens END) AS writes,
    sum(est_cost_usd::numeric) FILTER (WHERE prior) AS old_cost,
    sum(est_cost_usd::numeric) FILTER (WHERE NOT prior) AS new_cost
  FROM combined GROUP BY day, provider, identity, client, project
), changes AS (
  SELECT *, coalesce(new_cost, 0) - coalesce(old_cost, 0) AS delta
  FROM projects
), balances AS (
  SELECT day, provider, identity, client,
    CASE WHEN sum(old_cost) IS NULL THEN 'current_only' WHEN sum(new_cost) IS NULL THEN 'retained_only'
         WHEN sum(req) = 0 AND sum(unpriced) = 0 AND sum(inp) = 0 AND sum(outp) = 0
           AND sum(reads) = 0 AND sum(writes) = 0 AND round(sum(old_cost), 6) = round(sum(new_cost), 6)
         THEN 'balanced' ELSE 'different' END AS comparison,
    CASE WHEN sum(old_cost) IS NOT NULL THEN coalesce(sum(old_cost) FILTER (WHERE project = ''), 0) END AS previous_blank,
    CASE WHEN sum(new_cost) IS NOT NULL THEN coalesce(sum(new_cost) FILTER (WHERE project = ''), 0) END AS current_blank,
    bool_or(project = '' AND old_cost IS NOT NULL) AS had_blank,
    min(project) FILTER (WHERE project <> '' AND delta < 0) AS lost_project,
    count(*) FILTER (WHERE project <> '' AND (req <> 0 OR unpriced <> 0 OR inp <> 0 OR outp <> 0
      OR reads <> 0 OR writes <> 0 OR delta <> 0)) AS changed_labels,
    bool_or(project = '' AND req > 0 AND unpriced >= 0 AND unpriced < req AND inp >= 0 AND outp >= 0
      AND reads >= 0 AND writes >= 0 AND inp + outp + reads + writes > 0 AND delta > 0) AS blank_grew,
    sum(req) FILTER (WHERE project = '') AS blank_requests,
    sum(inp + outp + reads + writes) FILTER (WHERE project = '') AS blank_tokens,
    sum(delta) = 0 AS exact_cost
  FROM changes GROUP BY day, provider, identity, client
), compared AS (
  SELECT *, current_blank - previous_blank AS change_usd,
    (comparison = 'balanced' AND identity NOT IN ('', '-') AND changed_labels = 1 AND blank_grew AND exact_cost) AS single_loss
  FROM balances
)`;

export const RETAINED_PROJECT_COMPARISON_SQL = `${RETAINED_GROUPS_SQL}
SELECT provider, comparison, count(*)::int AS groups,
  sum(previous_blank)::float8 AS previous_blank, sum(current_blank)::float8 AS current_blank,
  sum(greatest(change_usd, 0))::float8 AS increases, sum(greatest(-change_usd, 0))::float8 AS decreases,
  count(*) FILTER (WHERE single_loss) AS single_groups,
  sum(change_usd) FILTER (WHERE single_loss)::float8 AS single_cost,
  sum(blank_requests) FILTER (WHERE single_loss) AS single_requests,
  sum(blank_tokens) FILTER (WHERE single_loss) AS single_tokens
FROM compared GROUP BY provider, comparison ORDER BY provider, comparison`;

export async function compareRetainedProjects(tx: SQL, zone: string) {
  const rows = await tx.unsafe(RETAINED_PROJECT_COMPARISON_SQL, [zone]);
  return rows.map((row: Record<string, unknown>) => ({
    provider: String(row.provider), comparison: String(row.comparison), groups: Number(row.groups),
    ...(row.comparison === "balanced" ? {
      increasesUsd: num(row.increases), decreasesUsd: num(row.decreases),
      singleProjectLoss: {
        groups: num(row.single_groups), requests: num(row.single_requests), tokens: num(row.single_tokens), estCostUsd: num(row.single_cost),
      },
    } : {}),
    previousBlankUsd: row.previous_blank == null ? null : Number(row.previous_blank),
    currentBlankUsd: row.current_blank == null ? null : Number(row.current_blank),
  }));
}

/** Give the all-date evidence scan its own deadline, independent of the diagnostic recount. */
export async function readRetainedSessionPreview(sql: SQL) {
  return sql.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async tx => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_MS}`);
    const [state] = await tx`SELECT zone FROM gateway_usage_projects_state
      ORDER BY complete DESC, rolled_through DESC NULLS LAST, zone LIMIT 1`;
    if (!state?.zone) return undefined;
    const zone = String(state.zone);
    const rows = await previewRetainedSessions(tx, zone);
    return { zone, rows };
  });
}

// A retained balance is not a request ID. Only examine groups where the full set of blank
// live requests matches the movement and there was no earlier blank balance. Never write labels.
export async function previewRetainedSessions(tx: SQL, zone: string) {
  // Keep the journal and ledger reads in the same repeatable snapshot but give each its own
  // statement budget. Pass PostgreSQL's text directly back so JS never rounds numeric balances.
  const [batch] = await tx.unsafe(`${RETAINED_GROUPS_SQL}
    SELECT jsonb_agg(g)::text AS payload FROM (
      SELECT day, provider, identity, client, had_blank, lost_project, blank_requests, blank_tokens, change_usd
      FROM compared WHERE single_loss
    ) g`, [zone]);
  if (batch.payload === null) return [];
  const dated: Record<string, unknown>[] = await tx.unsafe(`WITH retained AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset($2::text::jsonb) AS g(day date, provider text, identity text, client text,
      had_blank boolean, lost_project text, blank_requests numeric, blank_tokens numeric, change_usd numeric)
  ), losses AS MATERIALIZED (
    SELECT c.day, c.provider, c.identity, c.client, c.lost_project AS project, d.app, d.model, d.est_cost_usd::numeric AS cost, d.est_cost_usd AS cost_f8,
           d.requests, d.input_tokens, d.output_tokens, d.cache_read_tokens, d.cache_write_tokens, d.unpriced_requests
    FROM retained c
    JOIN gateway_usage_projects_daily d USING (day, provider, identity, client)
    WHERE d.zone = $1 AND d.project = '' AND NOT c.had_blank AND c.lost_project IS NOT NULL
  ), live_losses AS MATERIALIZED (
    -- Reject a mixed group as a whole before choosing dates for the ledger scan.
    -- Keep every loss in checks so the preview still accounts for imported spend.
    SELECT l.* FROM losses l WHERE NOT EXISTS (
      SELECT 1 FROM losses h WHERE h.app = 'historical-ingest'
        AND (h.day, h.provider, h.identity, h.client) = (l.day, l.provider, l.identity, l.client)
    )
  ), live_blanks AS MATERIALIZED (
    -- Probe the (app, ts) index once per distinct local day and app. Separate midnights
    -- preserve short and long days. Aggregate before joining sessions to the lost project.
    SELECT w.day, w.app, b.*
    FROM (SELECT DISTINCT day, app FROM live_losses) w
    CROSS JOIN LATERAL (
      SELECT u.provider, u.identity, coalesce(u.client, '') AS client, coalesce(u.model, '') AS model,
             u.session_key, count(*) AS req, sum(u.input_tokens) AS inp, sum(u.output_tokens) AS outp,
             sum(u.cache_read_tokens) AS reads, sum(u.cache_write_tokens) AS writes,
             count(*) FILTER (WHERE u.est_cost_usd IS NULL AND
               (u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_write_tokens) > 0) AS unpriced,
             coalesce(sum(u.est_cost_usd::numeric), 0) AS cost
      FROM gateway_usage u
      WHERE u.app = w.app AND u.ts >= w.day::timestamp AT TIME ZONE $1
        AND u.ts < (w.day + 1)::timestamp AT TIME ZONE $1
        -- Keep membership as a filter so PostgreSQL can hash the small set of loss keys
        -- before it materialises unrelated requests from the same busy app.
        AND ((w.day, u.app, u.provider, u.identity, coalesce(u.client, ''), coalesce(u.model, '')) IN
          (SELECT day, app, provider, identity, client, model FROM live_losses)) IS TRUE
        AND u.historical_active AND u.historical_key IS NULL AND (${storedProject("u.project")}) IS NULL
        AND (u.status = 'ok' OR u.input_tokens > 0 OR u.output_tokens > 0 OR u.cache_read_tokens > 0
          OR u.cache_write_tokens > 0 OR u.est_cost_usd > 0)
      GROUP BY u.provider, u.identity, coalesce(u.client, ''), coalesce(u.model, ''), u.session_key
    ) b
  ), candidates AS MATERIALIZED (
    SELECT u.*, l.project
    FROM live_losses l JOIN live_blanks u USING (day, provider, identity, client, app, model)
  ), matched AS (
    SELECT day, provider, identity, client, app, model, sum(req) AS req, sum(inp) AS inp, sum(outp) AS outp,
           sum(reads) AS reads, sum(writes) AS writes, sum(unpriced) AS unpriced, sum(cost) AS cost
    FROM candidates GROUP BY day, provider, identity, client, app, model
  ), extra_keys AS MATERIALIZED (
    -- Only groups with raw blank requests above the daily blank count need the named-label trace.
    -- Every key of such a group is traced so one unbalanced app or model rejects the whole group.
    SELECT l.day, l.provider, l.identity, l.client, l.app, l.model
    FROM (
      SELECT x.*, bool_or(m.req > x.requests) OVER (PARTITION BY day, provider, identity, client) AS extra
      FROM losses x LEFT JOIN matched m USING (day, provider, identity, client, app, model)
    ) l WHERE l.extra
  ), named_daily AS MATERIALIZED (
    SELECT k.day, k.provider, k.identity, k.client, k.app, k.model, sum(d.requests) AS req,
           sum(d.unpriced_requests) AS unpriced, sum(d.input_tokens) AS inp, sum(d.output_tokens) AS outp,
           sum(d.cache_read_tokens) AS reads, sum(d.cache_write_tokens) AS writes, sum(d.est_cost_usd::numeric) AS cost
    FROM extra_keys k JOIN gateway_usage_projects_daily d
      ON (d.zone, d.day, d.provider, d.identity, d.client, d.app, d.model) = ($1, k.day, k.provider, k.identity, k.client, k.app, k.model)
    WHERE d.project <> '' GROUP BY k.day, k.provider, k.identity, k.client, k.app, k.model
  ), named_stored AS MATERIALIZED (
    -- Same indexed (app, ts) probe per local day and app as live_blanks, for rows that already carry a stored label.
    SELECT w.day, w.app, b.*
    FROM (SELECT DISTINCT day, app FROM extra_keys) w
    CROSS JOIN LATERAL (
      SELECT u.provider, u.identity, coalesce(u.client, '') AS client, coalesce(u.model, '') AS model,
             count(*) AS req, sum(u.input_tokens) AS inp, sum(u.output_tokens) AS outp,
             sum(u.cache_read_tokens) AS reads, sum(u.cache_write_tokens) AS writes,
             count(*) FILTER (WHERE u.est_cost_usd IS NULL AND
               (u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_write_tokens) > 0) AS unpriced,
             coalesce(sum(u.est_cost_usd::numeric), 0) AS cost
      FROM gateway_usage u
      WHERE u.app = w.app AND u.ts >= w.day::timestamp AT TIME ZONE $1
        AND u.ts < (w.day + 1)::timestamp AT TIME ZONE $1
        AND ((w.day, u.app, u.provider, u.identity, coalesce(u.client, ''), coalesce(u.model, '')) IN
          (SELECT day, app, provider, identity, client, model FROM extra_keys)) IS TRUE
        AND u.historical_active AND u.historical_key IS NULL AND (${storedProject("u.project")}) IS NOT NULL
        AND (u.status = 'ok' OR u.input_tokens > 0 OR u.output_tokens > 0 OR u.cache_read_tokens > 0
          OR u.cache_write_tokens > 0 OR u.est_cost_usd > 0)
      GROUP BY u.provider, u.identity, coalesce(u.client, ''), coalesce(u.model, '')
    ) b
  ), cost_keys AS MATERIALIZED (
    -- Replay each key with matching counts and a cost difference. Another key can still reject the group.
    SELECT l.day, l.provider, l.identity, l.client, l.app, l.model
    FROM losses l JOIN matched m USING (day, provider, identity, client, app, model)
    WHERE m.req = l.requests AND m.unpriced = l.unpriced_requests AND m.cost IS DISTINCT FROM l.cost
      AND (m.inp, m.outp, m.reads, m.writes) = (l.input_tokens, l.output_tokens, l.cache_read_tokens, l.cache_write_tokens)
  ), cost_replay AS MATERIALIZED (
    -- One flat float8 SUM over the same active billable raw blank requests, never a sum of session subtotals.
    -- PostgreSQL may add float8 values in another order than the rollup did, so equality here is a hint, not proof.
    SELECT w.day, w.app, b.*
    FROM (SELECT DISTINCT day, app FROM cost_keys) w
    CROSS JOIN LATERAL (
      SELECT u.provider, u.identity, coalesce(u.client, '') AS client, coalesce(u.model, '') AS model,
             coalesce(sum(u.est_cost_usd), 0) AS cost
      FROM gateway_usage u
      WHERE u.app = w.app AND u.ts >= w.day::timestamp AT TIME ZONE $1
        AND u.ts < (w.day + 1)::timestamp AT TIME ZONE $1
        AND ((w.day, u.app, u.provider, u.identity, coalesce(u.client, ''), coalesce(u.model, '')) IN
          (SELECT day, app, provider, identity, client, model FROM cost_keys)) IS TRUE
        AND u.historical_active AND u.historical_key IS NULL AND (${storedProject("u.project")}) IS NULL
        AND (u.status = 'ok' OR u.input_tokens > 0 OR u.output_tokens > 0 OR u.cache_read_tokens > 0
          OR u.cache_write_tokens > 0 OR u.est_cost_usd > 0)
      GROUP BY u.provider, u.identity, coalesce(u.client, ''), coalesce(u.model, '')
    ) b
  ), traced AS MATERIALIZED (
    -- Only live evidence counts on both ledger probes. Imported rows in daily totals or float summation
    -- differences can leave a group unexplained. Never round a difference into a match.
    -- Balanced: the excess raw blank movement equals the named daily growth over stored labels, on all
    -- seven counters. Any other result stays an unexplained extra. This never selects a project.
    SELECT l.day, l.provider, l.identity, l.client, l.app, l.model,
      (coalesce(m.req, 0) - l.requests, coalesce(m.unpriced, 0) - l.unpriced_requests,
       coalesce(m.inp, 0) - l.input_tokens, coalesce(m.outp, 0) - l.output_tokens,
       coalesce(m.reads, 0) - l.cache_read_tokens, coalesce(m.writes, 0) - l.cache_write_tokens,
       coalesce(m.cost, 0) - l.cost) IS NOT DISTINCT FROM
      (coalesce(nd.req, 0) - coalesce(ns.req, 0), coalesce(nd.unpriced, 0) - coalesce(ns.unpriced, 0),
       coalesce(nd.inp, 0) - coalesce(ns.inp, 0), coalesce(nd.outp, 0) - coalesce(ns.outp, 0),
       coalesce(nd.reads, 0) - coalesce(ns.reads, 0), coalesce(nd.writes, 0) - coalesce(ns.writes, 0),
       coalesce(nd.cost, 0) - coalesce(ns.cost, 0)) AS offset_ok
    FROM losses l
    JOIN extra_keys k USING (day, provider, identity, client, app, model)
    LEFT JOIN matched m USING (day, provider, identity, client, app, model)
    LEFT JOIN named_daily nd USING (day, provider, identity, client, app, model)
    LEFT JOIN named_stored ns USING (day, provider, identity, client, app, model)
  ), checks AS (
    SELECT l.day, l.provider, l.identity, l.client, CASE
      WHEN bool_and(l.app = 'historical-ingest') THEN 'historical_import'
      WHEN bool_or(l.app = 'historical-ingest') THEN 'mixed_sources'
      WHEN bool_or(m.day IS NULL) THEN 'no_live_candidates'
      WHEN bool_or(m.req < l.requests) AND bool_or(m.req > l.requests) THEN 'mixed_request_counts'
      WHEN bool_or(m.req < l.requests) THEN 'fewer_live_requests'
      WHEN bool_or(m.req > l.requests) THEN CASE WHEN bool_and(coalesce(t.offset_ok, false))
        THEN 'extra_live_requests_offset' ELSE 'extra_live_requests' END
      WHEN bool_or(m.unpriced IS DISTINCT FROM l.unpriced_requests) THEN 'unpriced_counts'
      WHEN bool_or((m.inp, m.outp, m.reads, m.writes) IS DISTINCT FROM
        (l.input_tokens, l.output_tokens, l.cache_read_tokens, l.cache_write_tokens)) THEN 'token_counts'
      WHEN bool_or(m.cost IS DISTINCT FROM l.cost) THEN CASE
        WHEN bool_and(m.cost IS NOT DISTINCT FROM l.cost OR coalesce(f.cost = l.cost_f8, false))
        THEN 'cost_float_replay' ELSE 'cost' END
    END AS mismatch,
    -- Per key (day, provider, account, client, app, model), matched raw numeric minus daily numeric. Keep the keys apart
    -- until the signed, absolute and maximum figures exist, so opposite differences never cancel. Reuses the joined rows.
    count(*) FILTER (WHERE m.cost IS DISTINCT FROM l.cost) AS diff_keys,
    coalesce(sum(m.cost - l.cost) FILTER (WHERE m.cost IS DISTINCT FROM l.cost), 0) AS diff_signed,
    coalesce(sum(abs(m.cost - l.cost)) FILTER (WHERE m.cost IS DISTINCT FROM l.cost), 0) AS diff_abs,
    coalesce(max(abs(m.cost - l.cost)) FILTER (WHERE m.cost IS DISTINCT FROM l.cost), 0) AS diff_max
    FROM losses l LEFT JOIN matched m USING (day, provider, identity, client, app, model)
    LEFT JOIN traced t USING (day, provider, identity, client, app, model)
    LEFT JOIN cost_replay f USING (day, provider, identity, client, app, model)
    GROUP BY l.day, l.provider, l.identity, l.client
  ), checked AS MATERIALIZED (
    SELECT c.*, CASE WHEN g.day IS NULL THEN 'prior_blank' ELSE g.mismatch END AS mismatch,
           g.diff_keys, g.diff_signed, g.diff_abs, g.diff_max
    FROM retained c LEFT JOIN checks g USING (day, provider, identity, client)
  ), eligible AS MATERIALIZED (
    SELECT c.* FROM candidates c JOIN checked g USING (day, provider, identity, client) WHERE g.mismatch IS NULL
  ), sessions AS (
    SELECT provider, identity, client, app, session_key, project, sum(req) AS req,
           sum(inp + outp + reads + writes) AS tokens, sum(cost) AS cost
    FROM eligible WHERE nullif(trim(session_key), '') IS NOT NULL
    GROUP BY provider, identity, client, app, session_key, project
  )
  SELECT provider, 'unmatched_balance' AS reason, mismatch, sum(blank_requests) AS requests,
         sum(blank_tokens) AS tokens, sum(change_usd)::float8 AS cost, NULL::text AS payload,
         CASE WHEN mismatch IN ('cost', 'cost_float_replay') THEN sum(diff_keys) END AS diff_keys,
         CASE WHEN mismatch IN ('cost', 'cost_float_replay') THEN trim_scale(sum(diff_signed))::text END AS diff_signed,
         CASE WHEN mismatch IN ('cost', 'cost_float_replay') THEN trim_scale(sum(diff_abs))::text END AS diff_abs,
         CASE WHEN mismatch IN ('cost', 'cost_float_replay') THEN trim_scale(max(diff_max))::text END AS diff_max
  FROM checked WHERE mismatch IS NOT NULL GROUP BY provider, mismatch
  UNION ALL
  SELECT provider, 'no_session', NULL, sum(req), sum(inp + outp + reads + writes), sum(cost)::float8, NULL, NULL, NULL, NULL, NULL
  FROM eligible WHERE nullif(trim(session_key), '') IS NULL GROUP BY provider
  UNION ALL
  SELECT NULL, NULL, NULL, NULL, NULL, NULL, jsonb_agg(s)::text, NULL, NULL, NULL, NULL FROM sessions s HAVING count(*) > 0`,
  [zone, batch.payload]);

  // Only balanced, identified sessions need an all-date search. Do not return partial totals
  // if that search fails. The transaction holds the same snapshot across all three reads.
  const pending = dated.find(r => r.payload !== null);
  const rows = dated.filter(r => r.payload === null);
  if (pending) {
    const confirmed = await tx.unsafe(`WITH eligible AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset($1::text::jsonb) AS s(provider text, identity text, client text,
      app text, session_key text, project text, req numeric, tokens numeric, cost numeric)
  ), session_rows AS MATERIALIZED (
    SELECT k.provider, k.identity, k.session_key, u.app, coalesce(u.client, '') AS client,
           ${storedProject("u.project")} AS project, u.status, u.route_kind
    FROM (SELECT DISTINCT provider, identity, session_key FROM eligible) k
    JOIN gateway_usage u USING (provider, identity, session_key)
    WHERE u.session_key IS NOT NULL AND u.historical_active AND u.app <> 'historical-ingest' AND u.historical_key IS NULL
  ), anchors AS (
    SELECT provider, identity, session_key, min(app) AS app, min(client) AS client,
           min(project) AS project, count(DISTINCT project) AS labels,
           count(DISTINCT app) AS apps, count(DISTINCT client) AS clients,
           bool_or(status = 'ok' AND project IS NOT NULL AND
             (route_kind IS NULL OR route_kind = 'model')) AS successful
    FROM session_rows GROUP BY provider, identity, session_key
  ), evidence AS (
    SELECT e.*, CASE
      WHEN a.apps > 1 OR a.clients > 1 OR a.labels > 1 OR a.project <> e.project THEN 'conflict'
      WHEN a.successful AND a.project = e.project AND a.app = e.app AND a.client = e.client
        AND trim(e.app) <> '' AND trim(e.client) <> '' THEN 'same_session'
      ELSE 'unconfirmed' END AS reason
    FROM eligible e LEFT JOIN anchors a USING (provider, identity, session_key)
  )
  SELECT provider, reason, sum(req) AS requests, sum(tokens) AS tokens,
         sum(cost)::float8 AS cost FROM evidence GROUP BY provider, reason`, [pending.payload]);
    rows.push(...confirmed);
  }
  return rows.map(r => ({
    provider: String(r.provider), reason: String(r.reason), ...(r.mismatch ? { mismatch: String(r.mismatch) } : {}),
    requests: num(r.requests), tokens: num(r.tokens), estCostUsd: num(r.cost),
    ...(r.diff_signed == null ? {} : { costDifference: {
      disputedKeys: num(r.diff_keys), signedUsd: String(r.diff_signed), absoluteUsd: String(r.diff_abs), maxAbsoluteUsd: String(r.diff_max),
    } }),
  })).sort((a, b) => a.provider.localeCompare(b.provider) || a.reason.localeCompare(b.reason)
    || (a.mismatch ?? "").localeCompare(b.mismatch ?? ""));
}

// Host projection (`hh:`) ledger updates that the audit trigger recorded without a repair id. A cost-only edit
// changes `est_cost_usd` from NULL to a number and nothing else. The audit table is joined to the ledger by
// (ts, historical_key), the ledger's own unique key, so retained rows with `historical_active = false` still count.
// Provider and identity come from the ledger row only, so an identical account spelling under two providers is two accounts.
// Nothing here reads an actor, a label or an identifier of the edit.
export const HOST_PROJECTION_EDITS_SQL = `
WITH edits AS (
  SELECT a.ts, a.historical_key, bool_and(COALESCE(
    a.operation = $1::text AND a.old_row->'est_cost_usd' = 'null'::jsonb AND jsonb_typeof(a.new_row->'est_cost_usd') = 'number'
    AND a.old_row - 'est_cost_usd' = a.new_row - 'est_cost_usd',
    false)) AS cost_only
  FROM gateway_usage_historical_audit a
  WHERE a.table_name = 'gateway_usage' AND a.repair_id IS NULL AND a.historical_key LIKE 'hh:%'
  GROUP BY a.ts, a.historical_key
), matched AS (
  SELECT e.cost_only, g.provider, g.identity
  FROM edits e LEFT JOIN gateway_usage g ON g.ts = e.ts AND g.historical_key = e.historical_key
), accounts AS (
  SELECT bool_or(cost_only) AS has_cost, bool_or(NOT cost_only) AS has_other
  FROM matched WHERE provider IS NOT NULL GROUP BY provider, identity
)
SELECT
  (SELECT count(*) FILTER (WHERE cost_only) FROM matched) AS cost_rows,
  (SELECT count(*) FILTER (WHERE NOT cost_only) FROM matched) AS other_rows,
  (SELECT count(*) FILTER (WHERE provider IS NULL) FROM matched) AS unmatched_rows,
  (SELECT count(*) FILTER (WHERE has_cost AND NOT has_other) FROM accounts) AS cost_accounts,
  (SELECT count(*) FILTER (WHERE has_other AND NOT has_cost) FROM accounts) AS other_accounts,
  (SELECT count(*) FILTER (WHERE has_cost AND has_other) FROM accounts) AS mixed_accounts`;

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
  const registry = await previewRegistry(sql);
  const publication = (snapshot?: HistoricalBedrockRegistrySnapshot) =>
    sql.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_MS}`);
      return readHistoryPublication(tx, snapshot);
    });
  try {
    historyPublication = await publication(registry);
  } catch {
    // A timeout on the wider alias scan must not suppress the direct check.
    if (registry) historyPublication = await publication().catch(() => null);
  }
  // Its own read-only transaction: a slow or failed audit scan leaves null (unknown, never zero) and keeps every other part.
  let unrecordedHostEdits: ProjectsDiagnostics["unrecordedHostEdits"] = null;
  try {
    unrecordedHostEdits = await sql.begin("READ ONLY", async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_MS}`);
      await tx.unsafe("SET LOCAL lock_timeout = '1s'");
      const [r] = (await tx.unsafe(HOST_PROJECTION_EDITS_SQL, ["UPDATE"])) as Array<Record<string, unknown>>;
      if (!r) return null;
      return {
        rows: { costOnly: num(r.cost_rows), other: num(r.other_rows), unmatched: num(r.unmatched_rows) },
        accounts: { costOnly: num(r.cost_accounts), other: num(r.other_accounts), mixed: num(r.mixed_accounts) },
      };
    });
  } catch {
    // Null means unknown.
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
  const state = await resolveClaudeRegistry(sql);
  try {
    parts.projectRecovery.claudeFolders = state.kind !== "available" ? null :
      await sql.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async tx => {
        await tx.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_MS}`);
        return readClaudeFolderDiagnostics(tx, state.registry, sql);
      });
  } catch {
    parts.projectRecovery.claudeFolders = null;
  }
  try {
    parts.projectRecovery.nestedClaudePreview = state.kind === "unavailable" ? null : await sql.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async tx => {
      await tx.unsafe(`SET LOCAL statement_timeout = ${STATEMENT_MS}`);
      return previewNestedClaude(tx, stateRegistry(state));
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
    unrecordedHostEdits,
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
