import type { SQL } from "bun";
import { projectFromCwd } from "../cli/sessions/indexer-shared.ts";
import { loadProjectKnowledge } from "./project-knowledge-pg.ts";
import { validProjectLabel } from "../shared/project-label.ts";
import { ARCHIVE_PROJECT_TOOLS, decodeProjectKey, isRepoScopedProjectKey, labelFromCwd, resolveWindowProjects, type WindowActivity, type WindowBucket } from "./transcript-project.ts";
import type { ProjectsDailyFilter, ProjectsDailyRow, ProjectsDailyView, ProjectsRevision, ProjectSessionsFilter, ProjectSessionsView, ProjectSessionAmounts } from "./types.ts";
import { addDays, capNewestDays, dayInZone, TOOLS_DAILY_MAX_ROWS } from "./tools-rollup.ts";

/**
 * The pod-side daily project rollup (migration 0036). The gateway leader calls `rollupProjectsDaily` on the same timer as the tool rollup
 * (serve.ts). It follows the same rules as `tools-rollup-pg.ts` and nothing else: rows and state keyed by ZONE, whole days recomputed and
 * replaced in one transaction, a pass that loses the advisory lock reports `skipped` (the caller runs it again), a statement and a lock timeout
 * on every chunk, and a zone that is served only while complete (else the newest complete zone, so history never looks empty).
 *
 * Attribution priority for each served request (`status = 'ok'`):
 *  1. `gateway_usage.project` from `X-AIS-Project` when present.
 *  2. The session's `project` (or normalised `cwd`) from `ais_session_file`, joined by `(kind = provider, session_ref = session_key)` on the
 *     newest generation that holds a project or cwd. This attributes traffic that calls the gateway without wrapper shims (such as T3 Code
 *     threads) while keeping token and request totals exact and without double-counting.
 *  3. The transcript archive (`ais_transcript_file`), which needs no enrichment: by session id, else, for a request with no session id, by
 *     the same account and hour when exactly one project is left. The rule and its reasons are in `transcript-project.ts`.
 *  4. The empty project `''` when no source has a valid `org/repo` label.
 */

export const PROJECTS_ROLLUP_TRAIL_DAYS = 1;
export const PROJECTS_ROLLUP_WIDE_TRAIL_DAYS = 14;
export const PROJECTS_ROLLUP_CHUNK_DAYS = 7;
export const PROJECTS_ROLLUP_MAX_CHUNKS = 8;
export const PROJECTS_ROLLUP_STATEMENT_TIMEOUT_MS = 60_000;
export const PROJECTS_ROLLUP_LOCK_TIMEOUT_MS = 5_000;
/** Time limit of one admin read of the rollup rows. */
export const PROJECTS_READ_TIMEOUT_MS = 20_000;
/** At most this many distinct projects per provider, account and day are kept. The rest of that day count under the empty project (a runaway client cannot grow the table). */
export const PROJECTS_PER_IDENTITY_DAY_MAX = 200;
/** Own advisory lock key, so a project pass never waits for a tool pass. */
export const PROJECTS_ROLLUP_LOCK_KEY = 7_410_132;

const DAY = /^\d{4}-\d{2}-\d{2}$/u;

export interface RollupProjectsOptions {
  zone: string;
  now?: Date;
  chunkDays?: number;
  maxChunks?: number;
  trailDays?: number;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  /** Recompute from this day (inclusive), whatever the stored position is. */
  from?: string;
  /** Distinct projects kept per provider, account and day (default PROJECTS_PER_IDENTITY_DAY_MAX). */
  maxProjects?: number;
}

export type RollupProjectsArgs = Omit<RollupProjectsOptions, "zone">;

export interface RollupProjectsResult {
  chunks: number;
  rolledThrough: string | null;
  behind: boolean;
  /** True when contention or a changed cursor prevented a chunk or the zone from completing. */
  skipped: boolean;
}

const num = (v: unknown): number => Number(v ?? 0);

/** True for a Postgres statement timeout (SQLSTATE 57014). */
export function isStatementTimeout(err: unknown): boolean {
  const e = err as { code?: unknown; errno?: unknown; message?: unknown } | null;
  return e?.code === "57014" || e?.errno === "57014" || /statement timeout/iu.test(String(e?.message ?? ""));
}

/** Normalises a session's stored `project` or `cwd` into a valid lower-case `org/repo` label, or undefined. */
export function projectLabelFromSession(project: string | null | undefined, cwd?: string | null): string | undefined {
  const raw = project && project.trim() !== "" ? project : projectFromCwd(cwd);
  return validProjectLabel(raw);
}

/**
 * Chunk rollup statement for `[fromDay, toDay)`.
 * `missing_keys` narrows the `ais_session_file` lookup to distinct `(provider, session_key)` pairs in this chunk that lack `X-AIS-Project`.
 * Each pair does one index lookup on `ais_session_file_session_generation (kind, session_ref, generation)` and normalises `project` or `cwd`
 * to the same lower-case 2-to-3 segment shape as `validProjectLabel`. `top` keeps the busiest projects of each provider, account and day.
 */
const PROJECT_ATTRIBUTION_SQL = `WITH raw_base AS (
  SELECT (ts AT TIME ZONE $1::text)::date AS day, provider, identity, COALESCE(app, '') AS app, COALESCE(client, '') AS client,
         CASE WHEN project ~* '/(\\.base|\\.worktrees|node_modules(\\..*)?|\\.git|\\.gitignore)$' OR project ~* '(^|/)creating-and-managing-repositories(/|$)' OR project ~ '^[^/]*\\.[^/]*/' THEN NULL ELSE NULLIF(regexp_replace(project, '([^/])\\.git$', '\\1', 'i'), '') END AS project,
         NULLIF(session_key, '') AS session_key,
         COALESCE(historical_key, '') AS historical_key,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd, ts, status, route_kind
  FROM gateway_usage
  WHERE historical_active AND ts >= ($2::date)::timestamp AT TIME ZONE $1::text AND ts < ($3::date)::timestamp AT TIME ZONE $1::text
    AND (status = 'ok' OR input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR COALESCE(est_cost_usd, 0) > 0)
), missing_keys AS (
  SELECT DISTINCT provider, session_key
  FROM raw_base
  WHERE project IS NULL AND session_key IS NOT NULL
), session_projects AS (
  SELECT k.provider, k.session_key, s.project
  FROM missing_keys k
  JOIN LATERAL (
    SELECT lower(trim(raw_proj)) AS project
    FROM (
      SELECT regexp_replace(COALESCE(
        NULLIF(trim(f.project), ''),
        CASE
          WHEN f.cwd ~ '/repositories/[^./][^/]*/(\\.?[a-zA-Z0-9_-][^/]*)' THEN
            regexp_replace(f.cwd, '^.*/repositories/([^./][^/]*)/(\\.?[a-zA-Z0-9_-][^/]*)(/.*)?$', '\\1/\\2')
          WHEN f.cwd ~ '/repositories/\\.worktrees/[^./][^/]*/[^/]+/(\\.?[a-zA-Z0-9_-][^/]*)' THEN
            regexp_replace(f.cwd, '^.*/repositories/\\.worktrees/([^./][^/]*)/[^/]+/(\\.?[a-zA-Z0-9_-][^/]*)(/.*)?$', '\\1/\\2')
          ELSE NULL
        END
      ), '([^/])\\.git$', '\\1', 'i') AS raw_proj
      FROM ais_session_file f
      WHERE f.kind = k.provider AND f.session_ref = k.session_key
        AND (f.project IS NOT NULL OR f.cwd IS NOT NULL)
      ORDER BY f.generation DESC
      LIMIT 1
    ) newest
    WHERE raw_proj IS NOT NULL
      AND lower(trim(raw_proj)) ~ '^[a-z0-9_-][a-z0-9._-]{0,99}(/[a-z0-9_-][a-z0-9._-]{0,99})?/([a-z0-9_-][a-z0-9._-]{0,99}|\\.[a-z0-9_-][a-z0-9._-]{0,98})$'
      AND lower(trim(raw_proj)) !~ '/\\.git$'
      AND lower(trim(raw_proj)) !~ '/(\\.base|\\.worktrees|node_modules(\\..*)?|\\.gitignore)$'
      AND lower(trim(raw_proj)) !~ '(^|/)creating-and-managing-repositories(/|$)'
      AND lower(trim(raw_proj)) !~ '^[^/]*\\.[^/]*/'
      AND lower(trim(raw_proj)) !~ '/\\.(data|claude|agents)$'
      AND lower(trim(raw_proj)) !~ '(\\.(md|txt|patch|tf|git)|-)$'
      AND lower(trim(raw_proj)) !~ '^[0-9]+/'
      AND lower(trim(raw_proj)) !~ '/([^/]*\\.(ya?ml|json|lock|lockb|toml|npmrc|env|log)|bun\\.lock)$'
  ) s ON true
), archive_projects AS (
  SELECT x.provider, x.session_key, x.project FROM jsonb_to_recordset($5::text::jsonb) AS x(provider text, session_key text, project text)
), ledger_session_stats AS (
  SELECT g.provider, g.session_key, min(g.project) AS project, count(DISTINCT g.project) AS project_count
  FROM gateway_usage g
  JOIN missing_keys k ON k.provider = g.provider AND k.session_key = g.session_key
  WHERE g.historical_active AND g.ts >= (($2::date - 7)::timestamp AT TIME ZONE $1::text)
    AND g.ts < (($3::date + 1)::timestamp AT TIME ZONE $1::text)
    AND (g.status = 'ok' OR g.input_tokens > 0 OR g.output_tokens > 0 OR g.cache_read_tokens > 0 OR g.cache_write_tokens > 0 OR COALESCE(g.est_cost_usd, 0) > 0)
    AND NULLIF(g.project, '') IS NOT NULL
  GROUP BY g.provider, g.session_key
), ledger_session_projects AS (
  SELECT provider, session_key, project
  FROM ledger_session_stats
  WHERE project_count = 1
), known_sessions AS (
  SELECT provider, session_key FROM session_projects WHERE project IS NOT NULL
  UNION
  SELECT provider, session_key FROM archive_projects
  UNION
  SELECT provider, session_key FROM ledger_session_stats WHERE project_count > 1
), window_projects AS (
  SELECT DISTINCT ON (x.provider, x.identity, x.bucket, x.day)
    x.provider, x.identity, x.bucket, x.day, x.project
  FROM jsonb_to_recordset($6::text::jsonb) AS x(provider text, identity text, bucket timestamptz, day date, project text)
), resolved_primary AS (
  SELECT r.day, r.provider, r.identity, r.app, r.client, r.session_key, r.historical_key, r.status, r.route_kind, r.project AS stored_project,
         (ks.session_key IS NOT NULL) AS is_known_session,
         COALESCE(r.project, sp.project, ap.project, lsp.project) AS exact_project,
         COALESCE(
           r.project,
           lower(trim(ga.default_project)),
           sp.project,
           ap.project,
           lsp.project,
           CASE WHEN (r.session_key IS NULL OR ks.session_key IS NULL) AND r.historical_key NOT LIKE 'hh:%' THEN wp.project ELSE NULL END
         ) AS project,
         r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens, r.est_cost_usd, r.ts
  FROM raw_base r
  LEFT JOIN session_projects sp ON r.project IS NULL AND sp.provider = r.provider AND sp.session_key = r.session_key
  LEFT JOIN archive_projects ap ON r.project IS NULL AND ap.provider = r.provider AND ap.session_key = r.session_key
  LEFT JOIN ledger_session_projects lsp ON r.project IS NULL AND lsp.provider = r.provider AND lsp.session_key = r.session_key
  LEFT JOIN known_sessions ks ON r.project IS NULL AND r.session_key IS NOT NULL AND ks.provider = r.provider AND ks.session_key = r.session_key
  LEFT JOIN gateway_apps ga ON r.project IS NULL AND ga.name = r.app AND NULLIF(trim(ga.default_project), '') IS NOT NULL
  LEFT JOIN window_projects wp ON r.project IS NULL AND wp.provider = r.provider AND wp.identity = r.identity AND wp.bucket = date_trunc('hour', r.ts) AND wp.day = r.day
), app_identity_day_ranked AS (
  SELECT day, provider, identity, app, exact_project AS project, count(*) AS cnt,
         row_number() OVER (PARTITION BY day, provider, identity, app ORDER BY count(*) DESC, exact_project) AS rn,
         lead(count(*)) OVER (PARTITION BY day, provider, identity, app ORDER BY count(*) DESC, exact_project) AS next_cnt
  FROM resolved_primary
  WHERE exact_project IS NOT NULL AND app <> '' AND app <> 'historical-ingest'
  GROUP BY day, provider, identity, app, exact_project
), app_identity_day_projects AS (
  SELECT day, provider, identity, app, project
  FROM app_identity_day_ranked
  WHERE rn = 1 AND (next_cnt IS NULL OR cnt > next_cnt)
), app_day_projects AS (
  SELECT day, provider, app, min(exact_project) AS project
  FROM resolved_primary
  WHERE exact_project IS NOT NULL AND app <> '' AND app <> 'historical-ingest'
  GROUP BY day, provider, app
  HAVING count(DISTINCT exact_project) = 1
), base AS (
  SELECT rp.day, rp.provider, rp.identity, rp.client, rp.app, rp.session_key, rp.historical_key, rp.status, rp.route_kind, rp.stored_project,
         COALESCE(
           rp.project,
           CASE WHEN rp.session_key IS NULL OR NOT rp.is_known_session THEN COALESCE(aidp.project, adp.project) ELSE NULL END,
           ''
         ) AS project,
         rp.input_tokens, rp.output_tokens, rp.cache_read_tokens, rp.cache_write_tokens, rp.est_cost_usd, rp.ts
  FROM resolved_primary rp
  LEFT JOIN app_identity_day_projects aidp ON rp.project IS NULL AND (rp.session_key IS NULL OR NOT rp.is_known_session) AND aidp.day = rp.day AND aidp.provider = rp.provider AND aidp.identity = rp.identity AND aidp.app = rp.app
  LEFT JOIN app_day_projects adp ON rp.project IS NULL AND (rp.session_key IS NULL OR NOT rp.is_known_session) AND adp.day = rp.day AND adp.provider = rp.provider AND adp.app = rp.app
), top AS (
  SELECT day, provider, identity, project FROM (
    SELECT day, provider, identity, project, row_number() OVER (PARTITION BY day, provider, identity ORDER BY count(*) DESC, project) AS rn
    FROM base WHERE project <> '' GROUP BY day, provider, identity, project
  ) ranked WHERE rn <= $4::int
), classified AS (
  SELECT b.*, COALESCE(t.project, '') AS report_project
  FROM base b LEFT JOIN top t ON t.day = b.day AND t.provider = b.provider AND t.identity = b.identity AND t.project = b.project
)`;

const PROJECT_AMOUNTS_SQL = `COUNT(*) AS requests,
  COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens, COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
  COALESCE(SUM(est_cost_usd), 0) AS est_cost_usd,
  COUNT(*) FILTER (WHERE est_cost_usd IS NULL AND (COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)) > 0) AS unpriced_requests`;

export const PROJECTS_ROLLUP_INSERT_SQL = `INSERT INTO gateway_usage_projects_daily
  (zone, day, provider, identity, client, project, requests, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd, unpriced_requests, last_ts)
${PROJECT_ATTRIBUTION_SQL}
SELECT $1::text, day, provider, identity, client, report_project, ${PROJECT_AMOUNTS_SQL}, MAX(ts)
FROM classified
GROUP BY day, provider, identity, client, report_project`;

interface ArchiveRow { provider: string; session_key: string; project_key: string }
interface BucketRow { provider: string; identity: string; bucket: Date | string; day: string; day_start: Date | string; day_end: Date | string }
interface ActivityRow { provider: string; identity: string | null; pool?: string | null; project_key: string | null; start_ts: Date | string | null; end_ts: Date | string | null; weight: number | string | null }

const toMs = (v: Date | string | null | undefined): number =>
  v instanceof Date ? v.getTime() : typeof v === "string" ? Date.parse(v) : Number.NaN;
const toIso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : v);

/**
 * The archive and session window labels of one chunk, read before the insert (inside the same transaction):
 * one per (provider, session id) and one per (provider, account, hour) for unattributed requests.
 * The decoding and window resolution live in TypeScript (`transcript-project.ts`), so they are tested without a database.
 */
async function archiveProjects(tx: SQL, zone: string, fromDay: string, toDay: string, cacheKey?: object): Promise<{ bySession: unknown[]; byHour: unknown[] }> {
  const tools = [...ARCHIVE_PROJECT_TOOLS];
  const toolsJson = JSON.stringify(tools);
  // Labels from EXPLICIT evidence only (`project-knowledge-pg.ts`): live header labels, app default projects, canonical repository folders, and
  // session or transcript labels under an owner those name. The rolled-up table is never read back: that fed every wrong label into the next pass.
  const { known } = await loadProjectKnowledge(tx, { cacheKey: cacheKey ?? tx });
  const bySessionRows = (await tx`
    WITH k AS (
      SELECT DISTINCT provider, session_key FROM gateway_usage
      WHERE historical_active AND ts >= (${fromDay}::date)::timestamp AT TIME ZONE ${zone}::text AND ts < (${toDay}::date)::timestamp AT TIME ZONE ${zone}::text
        AND (status = 'ok' OR input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR COALESCE(est_cost_usd, 0) > 0)
        AND COALESCE(project, '') = '' AND COALESCE(session_key, '') <> '' AND provider IN (SELECT jsonb_array_elements_text(${toolsJson}::text::jsonb))
    )
    SELECT k.provider, k.session_key, f.project_key
    FROM k JOIN LATERAL (
      SELECT COALESCE(NULLIF(f.detected_project, ''), NULLIF(f.project_key, '_')) AS project_key
      FROM ais_transcript_file f
      WHERE f.tool = k.provider AND f.session_id = k.session_key
        AND (COALESCE(f.detected_project, '') <> '' OR f.project_key <> '_')
      ORDER BY (COALESCE(f.detected_project, '') <> '') DESC, f.generation DESC LIMIT 1
    ) f ON true`) as ArchiveRow[];
  const bySession: Array<{ provider: string; session_key: string; project: string | null }> = [];
  // A session record whose folder the SQL layout rules cannot read: a repo-local worktree (through the one known owner of its repository)
  // or a folder a learned prefix names. These come first: a session record beats a transcript, as in the SQL.
  const sessionCwdRows = (await tx`
    WITH k AS (
      SELECT DISTINCT provider, session_key FROM gateway_usage
      WHERE historical_active AND ts >= (${fromDay}::date)::timestamp AT TIME ZONE ${zone}::text AND ts < (${toDay}::date)::timestamp AT TIME ZONE ${zone}::text
        AND (status = 'ok' OR input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR COALESCE(est_cost_usd, 0) > 0)
        AND COALESCE(project, '') = '' AND COALESCE(session_key, '') <> '' AND provider IN (SELECT jsonb_array_elements_text(${toolsJson}::text::jsonb))
    )
    SELECT k.provider, k.session_key, f.cwd
    FROM k JOIN LATERAL (
      SELECT f.cwd FROM ais_session_file f
      WHERE f.kind = k.provider AND f.session_ref = k.session_key AND f.cwd IS NOT NULL AND COALESCE(trim(f.project), '') = ''
      ORDER BY f.generation DESC LIMIT 1
    ) f ON true`) as Array<{ provider: string; session_key: string; cwd: string }>;
  const fromSession = new Set<string>();
  for (const r of sessionCwdRows) {
    const label = typeof r.cwd === "string" ? labelFromCwd(r.cwd, known) : undefined;
    if (!label) continue;
    fromSession.add(`${r.provider}\u0000${r.session_key}`);
    bySession.push({ provider: r.provider, session_key: r.session_key, project: label });
  }
  for (const r of bySessionRows) {
    if (fromSession.has(`${r.provider}\u0000${r.session_key}`)) continue;
    const project = decodeProjectKey(r.project_key, known);
    if (project) {
      bySession.push({ provider: r.provider, session_key: r.session_key, project });
    } else if (isRepoScopedProjectKey(r.project_key, known)) {
      bySession.push({ provider: r.provider, session_key: r.session_key, project: null });
    }
  }
  const bucketRows = (await tx`
    SELECT DISTINCT
      provider,
      identity,
      date_trunc('hour', ts) AS bucket,
      to_char((ts AT TIME ZONE ${zone}::text)::date, 'YYYY-MM-DD') AS day,
      ((ts AT TIME ZONE ${zone}::text)::date)::timestamp AT TIME ZONE ${zone}::text AS day_start,
      (((ts AT TIME ZONE ${zone}::text)::date + 1)::timestamp AT TIME ZONE ${zone}::text) AS day_end
    FROM gateway_usage
    WHERE historical_active AND ts >= (${fromDay}::date)::timestamp AT TIME ZONE ${zone}::text AND ts < (${toDay}::date)::timestamp AT TIME ZONE ${zone}::text
      AND (status = 'ok' OR input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR COALESCE(est_cost_usd, 0) > 0)
      AND COALESCE(project, '') = '' AND COALESCE(historical_key, '') NOT LIKE 'hh:%' AND provider IN (SELECT jsonb_array_elements_text(${toolsJson}::text::jsonb))`) as BucketRow[];
  if (bucketRows.length === 0) return { bySession, byHour: [] };

  const ownIdRows = (await tx`
    SELECT DISTINCT provider, identity FROM gateway_usage
    WHERE historical_active AND ts >= (${fromDay}::date)::timestamp AT TIME ZONE ${zone}::text AND ts < (${toDay}::date)::timestamp AT TIME ZONE ${zone}::text
      AND (status = 'ok' OR input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR COALESCE(est_cost_usd, 0) > 0)`) as Array<{ provider: string; identity: string }>;
  const ownIds = new Map<string, Set<string>>();
  for (const r of ownIdRows) {
    let set = ownIds.get(r.provider);
    if (!set) {
      set = new Set<string>();
      ownIds.set(r.provider, set);
    }
    set.add(r.identity);
  }

  const sessionWindowRows = (await tx`
    SELECT f.kind AS provider, f.identity, f.pool,
           COALESCE(NULLIF(trim(f.project), ''), NULLIF(trim(f.cwd), '')) AS project_key,
           COALESCE(f.started_at, f.updated_at, f.last_ingest_at) AS start_ts,
           COALESCE(f.updated_at, f.started_at, f.last_ingest_at) AS end_ts,
           COALESCE(f.committed_bytes, 0) AS weight
    FROM ais_session_file f
    WHERE (f.project IS NOT NULL OR f.cwd IS NOT NULL)
      AND f.kind IN (SELECT jsonb_array_elements_text(${toolsJson}::text::jsonb))
      AND COALESCE(f.updated_at, f.started_at, f.last_ingest_at) >= ((${fromDay}::date - 1)::timestamp AT TIME ZONE ${zone}::text)
      AND COALESCE(f.started_at, f.updated_at, f.last_ingest_at) < ((${toDay}::date + 1)::timestamp AT TIME ZONE ${zone}::text)`) as ActivityRow[];

  const archiveWindowRows = (await tx`
    SELECT f.tool AS provider, f.identity,
           COALESCE(NULLIF(f.detected_project, ''), NULLIF(f.project_key, '_')) AS project_key,
           COALESCE(f.first_event_at, f.created_at) AS start_ts,
           COALESCE(f.last_event_at, f.last_shipped_at, f.created_at) AS end_ts,
           COALESCE(f.shipped_bytes, 0) AS weight
    FROM ais_transcript_file f
    WHERE (COALESCE(f.detected_project, '') <> '' OR f.project_key <> '_')
      AND f.tool IN (SELECT jsonb_array_elements_text(${toolsJson}::text::jsonb))
      AND COALESCE(f.last_event_at, f.last_shipped_at, f.created_at) >= ((${fromDay}::date - 1)::timestamp AT TIME ZONE ${zone}::text)
      AND COALESCE(f.first_event_at, f.created_at) < ((${toDay}::date + 1)::timestamp AT TIME ZONE ${zone}::text)`) as ActivityRow[];

  const activities: WindowActivity[] = [];
  for (const r of [...sessionWindowRows, ...archiveWindowRows]) {
    if (!r.project_key) continue;
    const startMs = toMs(r.start_ts);
    const endMs = toMs(r.end_ts);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    activities.push({
      provider: r.provider,
      identity: r.identity ?? null,
      pool: r.pool ?? null,
      projectKey: r.project_key,
      startMs,
      endMs,
      weight: num(r.weight),
    });
  }
  const buckets: WindowBucket[] = bucketRows.map((r) => ({
    provider: r.provider,
    identity: r.identity,
    bucketMs: toMs(r.bucket),
    bucketIso: toIso(r.bucket),
    day: r.day,
    dayStartMs: toMs(r.day_start),
    dayEndMs: toMs(r.day_end),
  }));
  const byHour = resolveWindowProjects(buckets, activities, known, ownIds);
  return { bySession, byHour };
}

interface RollupCursor {
  rolled_through: string;
  updated_at: Date | string | null;
  revision: string;
}

async function readCursor(sql: SQL, zone: string): Promise<RollupCursor | undefined> {
  const rows = await sql`
    SELECT to_char(rolled_through, 'YYYY-MM-DD') AS rolled_through, updated_at, xmin::text AS revision
    FROM gateway_usage_projects_state WHERE zone = ${zone}`;
  return rows[0] as RollupCursor | undefined;
}

async function seedCursor(sql: SQL, zone: string, statementMs: number, lockMs: number): Promise<RollupCursor | "busy" | undefined> {
  return await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${PROJECTS_ROLLUP_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return "busy";
    // With no cursor row, use the table lock to order the initial ledger read against rewind UPDATEs.
    await tx`LOCK TABLE gateway_usage_projects_state IN SHARE ROW EXCLUSIVE MODE`;
    const existing = await readCursor(tx, zone);
    if (existing) return existing;
    const rows = await tx`
      INSERT INTO gateway_usage_projects_state (zone, rolled_through)
      SELECT ${zone}, (min(ts) AT TIME ZONE ${zone}::text)::date FROM gateway_usage HAVING min(ts) IS NOT NULL
      RETURNING to_char(rolled_through, 'YYYY-MM-DD') AS rolled_through, updated_at, xmin::text AS revision`;
    return rows[0] as RollupCursor | undefined;
  });
}

const staleCursor = new Error("projects rollup cursor changed");

/** Writes the chunk and advances the same cursor version that planned it. */
async function writeChunk(sql: SQL, zone: string, fromDay: string, toDay: string, revision: string, statementMs: number, lockMs: number, maxProjects: number): Promise<string | undefined> {
  return await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${PROJECTS_ROLLUP_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return undefined;
    if ((await readCursor(tx, zone))?.revision !== revision) throw staleCursor;
    const archive = await archiveProjects(tx, zone, fromDay, toDay, sql);
    await tx`DELETE FROM gateway_usage_projects_daily WHERE zone = ${zone} AND day >= ${fromDay}::date AND day < ${toDay}::date`;
    await tx.unsafe(PROJECTS_ROLLUP_INSERT_SQL, [zone, fromDay, toDay, maxProjects, JSON.stringify(archive.bySession), JSON.stringify(archive.byHour)]);
    // The first day with a reported project comes from the rollup rows just written, not from a second scan of the ledger.
    const first = (await tx`SELECT to_char(min(day), 'YYYY-MM-DD') AS day FROM gateway_usage_projects_daily WHERE zone = ${zone} AND day >= ${fromDay}::date AND day < ${toDay}::date AND project <> ''`)[0] as { day: string | null } | undefined;
    const projectDay = first?.day ?? null;
    // Take the row lock after the scans. Every UPDATE changes xmin, even if it leaves the date unchanged.
    const rows = await tx`
      UPDATE gateway_usage_projects_state
      SET rolled_through = greatest(rolled_through, ${toDay}::date),
          project_data_from = least(project_data_from, ${projectDay}::date),
          updated_at = now()
      WHERE zone = ${zone} AND xmin::text = ${revision}
      RETURNING xmin::text AS revision`;
    if (!rows[0]) throw staleCursor;
    return rows[0].revision as string;
  });
}

/** Marks the zone complete and removes zones nobody writes any more. False when another replica held the lock: the zone is then NOT complete. */
async function completeZone(sql: SQL, zone: string, revision: string, statementMs: number, lockMs: number): Promise<boolean> {
  return await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${PROJECTS_ROLLUP_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return false;
    const rows = await tx`
      UPDATE gateway_usage_projects_state SET complete = true
      WHERE zone = ${zone} AND xmin::text = ${revision}
      RETURNING zone`;
    if (!rows[0]) return false;
    await tx`DELETE FROM gateway_usage_projects_daily d WHERE d.zone <> ${zone} AND NOT EXISTS (SELECT 1 FROM gateway_usage_projects_state s WHERE s.zone = d.zone AND s.updated_at > now() - interval '1 hour')`;
    await tx`DELETE FROM gateway_usage_projects_state WHERE zone <> ${zone} AND updated_at <= now() - interval '1 hour'`;
    return true;
  });
}

/** One rollup pass. Throws on a database error; the caller logs it and tries again on its next tick. */
export async function rollupProjectsDaily(sql: SQL, opts: RollupProjectsOptions): Promise<RollupProjectsResult> {
  const { zone } = opts;
  const now = opts.now ?? new Date();
  let chunkDays = Math.max(1, opts.chunkDays ?? PROJECTS_ROLLUP_CHUNK_DAYS);
  const maxProjects = Math.max(1, Math.trunc(opts.maxProjects ?? PROJECTS_PER_IDENTITY_DAY_MAX));
  const maxChunks = Math.max(1, opts.maxChunks ?? PROJECTS_ROLLUP_MAX_CHUNKS);
  const trail = Math.max(0, opts.trailDays ?? PROJECTS_ROLLUP_TRAIL_DAYS);
  const statementMs = opts.statementTimeoutMs ?? PROJECTS_ROLLUP_STATEMENT_TIMEOUT_MS;
  const lockMs = opts.lockTimeoutMs ?? PROJECTS_ROLLUP_LOCK_TIMEOUT_MS;
  if (opts.from !== undefined && !DAY.test(opts.from)) throw new Error("from must be YYYY-MM-DD");
  const today = dayInZone(now, zone);
  const end = addDays(today, 1);

  const existing = await readCursor(sql, zone);
  const state = existing ?? await seedCursor(sql, zone, statementMs, lockMs);
  if (state === "busy" || !state) return { chunks: 0, rolledThrough: null, behind: false, skipped: state === "busy" };
  let { revision } = state;
  let start = state.rolled_through;
  if (existing) {
    const trailing = addDays(today, -trail);
    start = state.rolled_through < trailing ? state.rolled_through : trailing;
    if (state.updated_at !== undefined && state.updated_at !== null) {
      const meta = (await sql`
        SELECT to_char(min(COALESCE(first_event_at, last_event_at, created_at)) AT TIME ZONE ${zone}::text, 'YYYY-MM-DD') AS day
        FROM ais_transcript_file
        WHERE metadata_updated_at > ${state.updated_at}
          AND (COALESCE(detected_project, '') <> '' OR project_key <> '_')`)[0] as { day: string | null } | undefined;
      if (meta?.day && meta.day < start) {
        const first = (await sql`SELECT to_char(min(ts) AT TIME ZONE ${zone}::text, 'YYYY-MM-DD') AS day FROM gateway_usage`)[0] as { day: string | null } | undefined;
        const clamped = first?.day && meta.day < first.day ? first.day : meta.day;
        if (clamped < start) {
          start = clamped;
          const rows = await sql`
            UPDATE gateway_usage_projects_state SET rolled_through = LEAST(rolled_through, ${clamped}::date)
            WHERE zone = ${zone} AND xmin::text = ${revision}
            RETURNING xmin::text AS revision`;
          if (!rows[0]) return { chunks: 0, rolledThrough: null, behind: true, skipped: true };
          revision = rows[0].revision as string;
        }
      }
    }
  }
  if (opts.from !== undefined && opts.from < start) start = opts.from;

  let chunks = 0;
  let cursor = start;
  while (cursor < end) {
    if (chunks >= maxChunks) return { chunks, rolledThrough: cursor, behind: true, skipped: false };
    const next = addDays(cursor, chunkDays) < end ? addDays(cursor, chunkDays) : end;
    try {
      const written = await writeChunk(sql, zone, cursor, next, revision, statementMs, lockMs, maxProjects);
      if (written === undefined) return { chunks, rolledThrough: cursor, behind: false, skipped: true };
      revision = written;
    } catch (err) {
      if (err === staleCursor) return { chunks, rolledThrough: null, behind: true, skipped: true };
      // A chunk too big for the statement timeout (a first backfill of a busy ledger) is halved and tried again, so the rollup cannot stall for ever.
      if (isStatementTimeout(err) && chunkDays > 1) {
        chunkDays = Math.max(1, Math.floor(chunkDays / 2));
        continue;
      }
      throw err;
    }
    chunks += 1;
    cursor = next;
  }
  if (!(await completeZone(sql, zone, revision, statementMs, lockMs))) return { chunks, rolledThrough: null, behind: true, skipped: true };
  return { chunks, rolledThrough: end, behind: false, skipped: false };
}

interface ServedState { zone: string; rolled_through: string; project_data_from: string | null; complete: boolean; updated_at: unknown }

/** The state row to serve: the configured zone when complete, else the newest complete zone, else the configured zone, else any. */
async function servedState(sql: SQL, zone: string): Promise<ServedState | undefined> {
  return (await sql`
    SELECT zone, to_char(rolled_through, 'YYYY-MM-DD') AS rolled_through, to_char(project_data_from, 'YYYY-MM-DD') AS project_data_from, complete, updated_at
    FROM gateway_usage_projects_state
    ORDER BY (complete AND zone = ${zone}) DESC, complete DESC, (zone = ${zone}) DESC, updated_at DESC
    LIMIT 1`)[0] as ServedState | undefined;
}

const revisionOf = (st: ServedState): ProjectsRevision => ({
  zone: st.zone,
  rolledThrough: st.rolled_through,
  projectDataFrom: st.project_data_from,
  backfilled: st.complete === true,
  updatedAt: st.updated_at instanceof Date ? st.updated_at.toISOString() : new Date(String(st.updated_at)).toISOString(),
});

export async function readProjectsRevision(sql: SQL, zone: string): Promise<ProjectsRevision | undefined> {
  const st = await servedState(sql, zone);
  return st ? revisionOf(st) : undefined;
}

/** Reads the rollup rows of the served zone. At most `maxRows` rows: the NEWEST days are kept. Undefined when the rollup has never run. */
export async function readProjectsDaily(sql: SQL, filter: ProjectsDailyFilter, zone: string, maxRows = TOOLS_DAILY_MAX_ROWS): Promise<ProjectsDailyView | undefined> {
  const st = await servedState(sql, zone);
  if (!st) return undefined;
  const clientCol = filter.byClient === true ? "client" : "''::text";
  const groupClient = filter.byClient === true ? ", client" : "";
  // The read has its own time limit: a slow read ends with an error and never holds a connection for ever.
  const found = (await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${PROJECTS_READ_TIMEOUT_MS}`);
    return await tx.unsafe(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, provider, identity, ${clientCol} AS client, project, SUM(requests) AS requests, SUM(input_tokens) AS input_tokens,
       SUM(output_tokens) AS output_tokens, SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
       SUM(est_cost_usd) AS est_cost_usd, SUM(unpriced_requests) AS unpriced_requests, MAX(last_ts) AS last_ts
     FROM gateway_usage_projects_daily
     WHERE zone = $1::text AND ($2::date IS NULL OR day >= $2::date) AND ($3::date IS NULL OR day <= $3::date)
       AND ($4::text IS NULL OR provider = $4::text) AND ($5::text IS NULL OR identity = $5::text)
     GROUP BY day, provider, identity${groupClient}, project
     ORDER BY day DESC, provider, identity, client, project
     LIMIT ${maxRows + 1}`,
    [st.zone, filter.from ?? null, filter.to ?? null, filter.provider ?? null, filter.identity ?? null],
    );
  })) as Record<string, unknown>[];
  const capped = capNewestDays(found as Array<Record<string, unknown> & { day: string }>, maxRows);
  return {
    ...revisionOf(st),
    truncated: capped.truncatedBefore !== null,
    truncatedBefore: capped.truncatedBefore,
    rows: capped.rows.reverse().map((r): ProjectsDailyRow => ({
      day: String(r.day), provider: String(r.provider), identity: String(r.identity), client: String(r.client), project: String(r.project),
      requests: num(r.requests), inputTokens: num(r.input_tokens), outputTokens: num(r.output_tokens), cacheReadTokens: num(r.cache_read_tokens),
      cacheWriteTokens: num(r.cache_write_tokens), estCostUsd: num(r.est_cost_usd), unpricedRequests: num(r.unpriced_requests),
      lastTs: r.last_ts instanceof Date ? r.last_ts.toISOString() : r.last_ts === null || r.last_ts === undefined ? null : new Date(String(r.last_ts)).toISOString(),
    })),
  };
}

const PROJECT_SESSION_PAGE_SIZE = 50;

/**
 * Use the same project classification and billable amounts as the daily report. Historical IDs
 * are local to a provider, client and account unless the gateway ties those accounts to the same
 * app and session in this project. A conflicting app or stored project prevents that link.
 */
const PROJECT_SESSIONS_SQL = `${PROJECT_ATTRIBUTION_SQL},
live_anchors AS (
  SELECT provider, identity, session_key,
    regexp_replace(client, '[-_](cli|exec)$', '') AS native_client,
    min(app) AS app
  FROM classified
  WHERE stored_project IS NOT NULL AND historical_key = '' AND app <> '' AND app <> 'historical-ingest'
    AND status = 'ok' AND identity NOT IN ('', '-') AND session_key IS NOT NULL
    AND (route_kind IS NULL OR route_kind = 'model') AND $7 <> ''
  GROUP BY provider, identity, session_key, regexp_replace(client, '[-_](cli|exec)$', '')
  HAVING COUNT(DISTINCT app) = 1 AND COUNT(DISTINCT stored_project) = 1 AND min(stored_project) = $7
), selected AS (
  SELECT b.*, CASE
    WHEN b.historical_key = '' AND b.app <> 'historical-ingest' THEN 'other'
    WHEN b.session_key IS NULL OR b.historical_key LIKE 'hh:%' THEN 'without_session'
    WHEN b.stored_project IS NULL AND b.report_project <> '' THEN 'unverified_project'
    ELSE 'sessions'
  END AS category
  FROM classified b
  WHERE b.report_project = $7 AND ($8::text IS NULL OR b.provider = $8) AND ($9::text IS NULL OR b.identity = $9)
), slices AS (
  SELECT b.provider, b.client, b.session_key, b.identity, a.app AS session_app,
    CASE WHEN a.app IS NULL THEN b.identity ELSE '' END AS account_scope,
    b.category = 'sessions' AS project_verified,
    ${PROJECT_AMOUNTS_SQL}
  FROM selected b
  LEFT JOIN live_anchors a ON a.provider = b.provider AND a.identity = b.identity
    AND a.session_key = b.session_key AND a.native_client = b.client AND b.stored_project = $7
  WHERE b.category IN ('sessions', 'unverified_project')
  GROUP BY b.provider, b.client, b.session_key, b.identity, a.app, b.category
), page AS (
  SELECT *, COUNT(*) OVER session_group AS account_count,
    SUM(requests) OVER session_group AS session_requests,
    SUM(input_tokens) OVER session_group AS session_input_tokens,
    SUM(output_tokens) OVER session_group AS session_output_tokens,
    SUM(cache_read_tokens) OVER session_group AS session_cache_read_tokens,
    SUM(cache_write_tokens) OVER session_group AS session_cache_write_tokens,
    SUM(est_cost_usd) OVER session_group AS session_est_cost_usd,
    SUM(unpriced_requests) OVER session_group AS session_unpriced_requests
  FROM slices
  WINDOW session_group AS (PARTITION BY provider, client, session_key, session_app, account_scope, project_verified)
  ORDER BY provider, client, session_key, session_app NULLS LAST, account_scope, project_verified DESC, identity
  LIMIT ${PROJECT_SESSION_PAGE_SIZE + 1} OFFSET $10
), totals AS (
  SELECT category, ${PROJECT_AMOUNTS_SQL} FROM selected GROUP BY category
)
SELECT
  (SELECT jsonb_agg(to_jsonb(p) ORDER BY provider, client, session_key, session_app NULLS LAST, account_scope, project_verified DESC, identity) FROM page p) AS slices,
  (SELECT jsonb_object_agg(category, to_jsonb(t)) FROM totals t) AS totals`;

function readProjectAmounts(row?: Record<string, unknown>, prefix = ""): ProjectSessionAmounts {
  const read = (name: string) => num(row?.[prefix + name]);
  return {
    requests: read("requests"), inputTokens: read("input_tokens"), outputTokens: read("output_tokens"),
    cacheReadTokens: read("cache_read_tokens"), cacheWriteTokens: read("cache_write_tokens"),
    estCostUsd: read("est_cost_usd"), unpricedRequests: read("unpriced_requests"),
  };
}

export async function readProjectSessions(sql: SQL, filter: ProjectSessionsFilter, zone: string): Promise<ProjectSessionsView | undefined> {
  return await sql.begin(async (tx) => {
    await tx.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    await tx.unsafe(`SET LOCAL statement_timeout = ${PROJECTS_READ_TIMEOUT_MS}`);
    await tx`SELECT CASE WHEN current_setting('transaction_timeout', true) IS NOT NULL
      THEN set_config('transaction_timeout', ${String(PROJECTS_READ_TIMEOUT_MS)}, true) END`;
    const state = await servedState(tx, zone);
    if (!state) return undefined;
    const from = filter.from;
    const to = addDays(filter.to, 1);
    // Use the zone in the project report. It can be the previous zone during a rebuild.
    if (state.zone !== filter.zone) return undefined;
    const archive = await archiveProjects(tx, state.zone, from, to, sql);
    const [found] = await tx.unsafe(PROJECT_SESSIONS_SQL, [
      state.zone, from, to, PROJECTS_PER_IDENTITY_DAY_MAX, JSON.stringify(archive.bySession), JSON.stringify(archive.byHour),
      filter.project, filter.provider ?? null, filter.identity ?? null, filter.offset,
    ]) as Array<{ slices: Array<Record<string, unknown>> | null; totals: Record<string, Record<string, unknown>> | null }>;
    const slices = found?.slices ?? [];
    return {
      project: filter.project, from: filter.from, to: filter.to, zone: state.zone, estimate: true,
      slices: slices.slice(0, PROJECT_SESSION_PAGE_SIZE).map((row) => ({
        provider: String(row.provider), client: String(row.client), sessionKey: String(row.session_key),
        identity: String(row.identity), projectVerified: row.project_verified === true, app: typeof row.session_app === "string" ? row.session_app : null,
        accountCount: num(row.account_count), sessionTotal: readProjectAmounts(row, "session_"),
        ...readProjectAmounts(row),
      })),
      nextOffset: slices.length > PROJECT_SESSION_PAGE_SIZE ? filter.offset + PROJECT_SESSION_PAGE_SIZE : null,
      totals: {
        sessions: readProjectAmounts(found?.totals?.sessions),
        withoutSession: readProjectAmounts(found?.totals?.without_session),
        unverifiedProject: readProjectAmounts(found?.totals?.unverified_project),
        other: readProjectAmounts(found?.totals?.other),
      },
    };
  });
}
