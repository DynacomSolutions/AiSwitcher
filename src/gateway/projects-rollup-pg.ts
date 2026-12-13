import { projectReportDates } from "./project-report-dates.ts";
import type { SQL } from "bun";
import { projectFromCwd } from "../cli/sessions/indexer-shared.ts";
import { deriveSessionPathIdentity, verifiedSessionFolder, sessionFileMatchesIdentity, type ClaudeConfigDirRegistry } from "./historical-ingest.ts";
import { loadConflictedClaudeSessions, resolveClaudeRegistry, stateRegistry, type ClaudeRegistryLoader } from "./historical-claude-registry.ts";
import { labelsOfRecord } from "./project-recovery.ts";
import { loadProjectKnowledge } from "./project-knowledge-pg.ts";
import { contextOfKnown } from "../shared/project-context.ts";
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
 * Project labels use the request header, configured app project, account-scoped session or
 * transcript, nearby ledger evidence, then window or app-day evidence. The daily report and
 * session drilldown share this classification. Missing or ambiguous evidence can leave a blank label.
 */

export const PROJECTS_ROLLUP_TRAIL_DAYS = 2;
export const PROJECTS_ROLLUP_WIDE_TRAIL_DAYS = 14;
export const PROJECTS_ROLLUP_CHUNK_DAYS = 7;
export const PROJECTS_ROLLUP_MAX_CHUNKS = 8;
export const PROJECTS_ROLLUP_STATEMENT_TIMEOUT_MS = 60_000;
export const PROJECTS_ROLLUP_LOCK_TIMEOUT_MS = 5_000;
/** Time limit of one admin read of the rollup rows. */
export const PROJECTS_READ_TIMEOUT_MS = 20_000;
/** Own advisory lock key, so a project pass never waits for a tool pass. */
export const PROJECTS_ROLLUP_LOCK_KEY = 7_410_132;
// A zone change needs its own refresh even when the registry has not changed.
const registryRefresh = new WeakMap<object, { zone: string; fingerprint: string; pendingFrom: string | null }>();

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
  /** Registry source for native Claude roots. Omitted: the loader bound to `sql`, else path-only evidence. */
  claudeRegistry?: ClaudeRegistryLoader;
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

// Evidence follows the event's UTC day. The outer bounds let PostgreSQL exclude chunks before the per-event join.
export const PROJECT_SESSION_EVIDENCE_PREVIOUS_DAYS = 7;
export const PROJECT_SESSION_EVIDENCE_NEXT_DAYS = 1;
const evidenceStart = `(($2::date::timestamp AT TIME ZONE $1::text AT TIME ZONE 'UTC')::date - ${PROJECT_SESSION_EVIDENCE_PREVIOUS_DAYS})::timestamp AT TIME ZONE 'UTC'`;
const evidenceEnd = `(($3::date::timestamp AT TIME ZONE $1::text AT TIME ZONE 'UTC')::date + ${PROJECT_SESSION_EVIDENCE_NEXT_DAYS + 1})::timestamp AT TIME ZONE 'UTC'`;
const evidenceForDay = (row: string, key: string) => `${row}.ts >= (${key}.evidence_day - ${PROJECT_SESSION_EVIDENCE_PREVIOUS_DAYS})::timestamp AT TIME ZONE 'UTC'
    AND ${row}.ts < (${key}.evidence_day + ${PROJECT_SESSION_EVIDENCE_NEXT_DAYS + 1})::timestamp AT TIME ZONE 'UTC'`;
const billable = "(status = 'ok' OR input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR COALESCE(est_cost_usd, 0) > 0)";
export const storedProject = (col: string) => `CASE WHEN ${col} ~* '/(\\.base|\\.worktrees|node_modules(\\..*)?|\\.git|\\.gitignore)$' OR ${col} ~* '(^|/)creating-and-managing-repositories(/|$)' OR ${col} ~ '^[^/]*\\.[^/]*/' THEN NULL ELSE NULLIF(regexp_replace(${col}, '([^/])\\.git$', '\\1', 'i'), '') END`;

// App-day and session decisions are local to the provider and account. Limit drilldown work before grouping.
const projectAttributionSql = (scoped = false) => `WITH raw_base AS (
  SELECT (ts AT TIME ZONE $1::text)::date AS day, (ts AT TIME ZONE 'UTC')::date AS evidence_day,
         provider, identity, COALESCE(app, '') AS app, COALESCE(model, '') AS model, COALESCE(client, '') AS client,
         ${storedProject("project")} AS project,
         NULLIF(session_key, '') AS session_key, COALESCE(historical_key, '') AS historical_key,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd, ts
  FROM gateway_usage
  WHERE historical_active AND ts >= ($2::date)::timestamp AT TIME ZONE $1::text AND ts < ($3::date)::timestamp AT TIME ZONE $1::text
    AND ${billable}
    ${scoped ? "AND ($7::text IS NULL OR provider = $7) AND ($8::text IS NULL OR identity = $8)" : ""}
), missing_keys AS (
  SELECT DISTINCT provider, identity, session_key, evidence_day
  FROM raw_base WHERE project IS NULL AND session_key IS NOT NULL AND identity NOT IN ('', '-')
), archive_projects AS (
  SELECT x.* FROM jsonb_to_recordset($4::text::jsonb) AS x(provider text, identity text, session_key text, project text, ambiguous boolean)
), ledger_session_stats AS (
  SELECT k.provider, k.identity, k.session_key, k.evidence_day,
         min(g.project) AS project, count(DISTINCT g.project) AS project_count
  FROM missing_keys k JOIN (
    SELECT provider, identity, session_key, ts, ${storedProject("project")} AS project
    FROM gateway_usage
    WHERE historical_active AND ts >= ${evidenceStart} AND ts < ${evidenceEnd}
      AND ${billable} AND NULLIF(project, '') IS NOT NULL
  ) g ON g.provider = k.provider AND g.identity = k.identity AND g.session_key = k.session_key
    AND ${evidenceForDay("g", "k")}
  GROUP BY k.provider, k.identity, k.session_key, k.evidence_day
), window_projects AS (
  SELECT DISTINCT ON (x.provider, x.identity, x.bucket, x.keyed)
    x.provider, x.identity, x.bucket, x.keyed, x.project
  FROM jsonb_to_recordset($5::text::jsonb) AS x(provider text, identity text, bucket timestamptz, keyed boolean, project text)
), resolved_primary AS (
  SELECT r.day, r.evidence_day, r.provider, r.identity, r.app, r.model, r.client, r.session_key, r.historical_key, r.project AS stored_project,
         (ap.session_key IS NOT NULL OR COALESCE(ls.project_count > 1, false)) AS is_known_session,
         COALESCE(r.project, ap.project, CASE WHEN NOT COALESCE(ap.ambiguous, false) AND ls.project_count = 1 THEN ls.project END) AS exact_project,
         COALESCE(
           r.project,
           lower(trim(ga.default_project)),
           ap.project,
           CASE WHEN NOT COALESCE(ap.ambiguous, false) AND ls.project_count = 1 THEN ls.project END,
           CASE WHEN ap.session_key IS NULL AND COALESCE(ls.project_count, 0) < 2 AND r.historical_key NOT LIKE 'hh:%' THEN wp.project END
         ) AS project,
         r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens, r.est_cost_usd, r.ts
  FROM raw_base r
  LEFT JOIN archive_projects ap ON r.project IS NULL AND ap.provider = r.provider AND ap.identity = r.identity AND ap.session_key = r.session_key
  LEFT JOIN ledger_session_stats ls ON r.project IS NULL AND ls.provider = r.provider AND ls.identity = r.identity
    AND ls.session_key = r.session_key AND ls.evidence_day = r.evidence_day
  LEFT JOIN gateway_apps ga ON r.project IS NULL AND ga.name = r.app AND NULLIF(trim(ga.default_project), '') IS NOT NULL
  LEFT JOIN window_projects wp ON r.project IS NULL AND wp.provider = r.provider AND wp.identity = r.identity
    AND wp.bucket = date_trunc('hour', r.ts, 'UTC') AND wp.keyed = (r.session_key IS NOT NULL)
), app_identity_day_projects AS (
  SELECT day, provider, identity, app, min(exact_project) AS project
  FROM resolved_primary
  WHERE exact_project IS NOT NULL AND app <> '' AND app <> 'historical-ingest' AND identity NOT IN ('', '-')
  GROUP BY day, provider, identity, app
  HAVING count(DISTINCT exact_project) = 1
), base AS (
  SELECT rp.day, rp.evidence_day, rp.provider, rp.identity, rp.client, rp.app, rp.model, rp.session_key, rp.historical_key, rp.stored_project,
         COALESCE(
           rp.project,
           CASE WHEN rp.session_key IS NULL THEN aidp.project END,
           ''
         ) AS project,
         rp.input_tokens, rp.output_tokens, rp.cache_read_tokens, rp.cache_write_tokens, rp.est_cost_usd, rp.ts
  FROM resolved_primary rp
  LEFT JOIN app_identity_day_projects aidp ON rp.project IS NULL AND (rp.session_key IS NULL) AND aidp.day = rp.day AND aidp.provider = rp.provider AND aidp.identity = rp.identity AND aidp.app = rp.app
), classified AS (
  SELECT b.*, b.project AS report_project FROM base b
)`;

const PROJECT_AMOUNTS_SQL = `COUNT(*) AS requests,
  COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens, COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
  COALESCE(SUM(est_cost_usd), 0) AS est_cost_usd,
  COUNT(*) FILTER (WHERE est_cost_usd IS NULL AND (COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)) > 0) AS unpriced_requests`;

export const PROJECTS_ROLLUP_INSERT_SQL = `INSERT INTO gateway_usage_projects_daily
  (zone, day, provider, identity, client, project, model, app, requests, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd, unpriced_requests, last_ts)
${projectAttributionSql()}
SELECT $1::text, day, provider, identity, client, report_project, model, app, ${PROJECT_AMOUNTS_SQL}, MAX(ts)
FROM classified
GROUP BY day, provider, identity, client, report_project, model, app`;

interface SessionKey { provider: string; identity: string; session_key: string }
interface ArchiveRow extends SessionKey { project_key: string; detected_project: string | null }
export function rollupSessionLabel(project: string | null, cwd: string | null, known: Iterable<string>): string | undefined {
  return project?.trim() ? validProjectLabel(project, contextOfKnown(known)) : cwd ? labelFromCwd(cwd, known, { learned: false }) : undefined;
}

interface SessionRecordRow extends SessionKey {
  project: string | null; cwd: string | null; file_identity: string | null; root: string; rel_path: string; pool: string | null;
}
interface BucketRow { provider: string; identity: string; bucket: Date | string; day: string; keyed: boolean }
interface ActivityRow { root?: string; rel_path?: string; provider: string; identity: string | null; pool?: string | null; project_key: string | null; start_ts: Date | string | null; end_ts: Date | string | null; weight: number | string | null }

const toMs = (v: Date | string | null | undefined): number =>
  v instanceof Date ? v.getTime() : typeof v === "string" ? Date.parse(v) : Number.NaN;
const toIso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : v);

/**
 * The archive and session window labels of one chunk, read before the insert (inside the same transaction):
 * one per (provider, account, session id) and one per (provider, account, UTC hour, session presence).
 * The decoding and window resolution live in TypeScript (`transcript-project.ts`), so they are tested without a database.
 */
async function archiveProjects(tx: SQL, zone: string, fromDay: string, toDay: string, cacheKey?: object, filter?: ProjectSessionsFilter, registry?: ClaudeConfigDirRegistry): Promise<{ bySession: unknown[]; byHour: unknown[] }> {
  const tools = ARCHIVE_PROJECT_TOOLS.filter(tool => filter?.provider == null || tool === filter.provider);
  const toolsJson = JSON.stringify(tools);
  // Labels from EXPLICIT evidence only (`project-knowledge-pg.ts`): live header labels, app default projects, canonical repository folders, and
  // session or transcript labels under an owner those name. The rolled-up table is never read back: that fed every wrong label into the next pass.
  const { known } = await loadProjectKnowledge(tx, { cacheKey: cacheKey ?? tx });
  const missingSessions = `SELECT DISTINCT provider, identity, session_key FROM gateway_usage
    WHERE historical_active AND ts >= $1::date::timestamp AT TIME ZONE $3::text AND ts < $2::date::timestamp AT TIME ZONE $3::text
      AND ${billable} AND (${storedProject("project")}) IS NULL AND NULLIF(session_key, '') IS NOT NULL AND identity NOT IN ('', '-')
      AND ($4::text IS NULL OR provider = $4) AND ($5::text IS NULL OR identity = $5)`;
  const args = [fromDay, toDay, zone, filter?.provider ?? null, filter?.identity ?? null];
  // Older records can lack the identity column. Their root or relative path must prove account ownership.
  // The full-history drilldown previously scanned the active ledger separately for each archive source.
  // Materialise only the distinct missing keys. Keep each source separate so conflicting copies remain visible.
  const archiveRows = await tx.unsafe(`
    WITH missing AS MATERIALIZED (${missingSessions})
    SELECT 'file' AS source, k.*, f.parent_ref, f.project, f.cwd, f.identity AS file_identity, f.root, f.rel_path, f.pool,
           NULL::text AS copy_root, NULL::text AS copy_path, NULL::text AS copy_pool,
           NULL::text AS detected_project, NULL::text AS project_key
    FROM missing k
    JOIN ais_session_file f ON f.kind = k.provider AND f.session_ref = k.session_key
      AND (NULLIF(trim(f.identity), '') IS NULL OR trim(f.identity) = k.identity)
    WHERE NULLIF(trim(f.project), '') IS NOT NULL OR NULLIF(trim(f.cwd), '') IS NOT NULL
       OR (f.kind = 'claude' AND (NULLIF(f.rel_path, '') IS NOT NULL OR NULLIF(f.parent_ref, '') IS NOT NULL))
    UNION ALL
    SELECT DISTINCT 'copy', k.*, NULL, NULL, NULL, f.identity, f.root, f.rel_path, f.pool,
           p.root, p.rel_path, p.pool, NULL, NULL
    FROM missing k
    JOIN ais_session_file f ON f.kind = k.provider AND f.session_ref = k.session_key
    JOIN ais_session_path p ON p.file_id = f.id
    WHERE k.provider = 'claude' AND (p.root, p.rel_path) IS DISTINCT FROM (f.root, f.rel_path)
    UNION ALL
    SELECT DISTINCT 'transcript', k.*, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
           NULL, NULL, NULL, f.detected_project, f.project_key
    FROM missing k
    JOIN ais_transcript_file f ON f.tool = k.provider AND f.identity = k.identity AND f.session_id = k.session_key
    WHERE COALESCE(f.detected_project, '') <> '' OR f.project_key <> '_'`, args) as Array<
      | (SessionRecordRow & { source: "file"; parent_ref: string | null })
      | (Omit<SessionRecordRow, "project" | "cwd"> & { source: "copy"; copy_root: string; copy_path: string; copy_pool: string | null })
      | (ArchiveRow & { source: "transcript" })
    >;
  const sessionRows = archiveRows.filter(row => row.source === "file");
  const copies = archiveRows.filter(row => row.source === "copy");
  const bySessionRows = archiveRows.filter(row => row.source === "transcript");
  // Stored evidence that ties a session to several accounts cancels the registry proof for that session.
  const conflicted = await loadConflictedClaudeSessions(tx, [...new Set(archiveRows.filter(row => row.provider === "claude").map(row => row.session_key))], registry);
  const regFor = (session: string): ClaudeConfigDirRegistry | undefined => (conflicted.has(session) ? undefined : registry);
  // A second copy can supply missing evidence or contradict a label. Never multiply a usage row by joining multiple copies.
  const evidence = new Map<string, { key: SessionKey; labels: Set<string> }>();
  const sessionId = (key: SessionKey) => JSON.stringify([key.provider, key.identity, key.session_key]);
  function observe(key: SessionKey, label: string | undefined, scoped = false) {
    if (!label && !scoped) return;
    const id = sessionId(key);
    let entry = evidence.get(id);
    if (!entry) {
      entry = { key, labels: new Set() };
      evidence.set(id, entry);
    }
    if (label) entry.labels.add(label);
  }
  function observeFolder(key: SessionKey, folder: string) {
    if (!folder || folder === "_") return;
    const label = decodeProjectKey(folder, known, { learned: false });
    observe(key, label, !label && isRepoScopedProjectKey(folder, known));
  }
  const children = new Map<string, SessionKey[]>();
  for (const { provider, identity, session_key, file_identity, root, rel_path, pool, project, cwd, parent_ref } of sessionRows) {
    if (!sessionFileMatchesIdentity({ kind: provider, identity: file_identity, root, relPath: rel_path, pool }, identity, regFor(session_key))) continue;
    const key = { provider, identity, session_key };
    const parent = parent_ref?.trim();
    if (provider === "claude" && parent) {
      const keys = children.get(parent) ?? [];
      keys.push(key);
      children.set(parent, keys);
    }
    observe(key, rollupSessionLabel(project, null, known));
    observe(key, rollupSessionLabel(null, cwd, known));
    observeFolder(key, verifiedSessionFolder({ kind: provider, root, relPath: rel_path, identity: file_identity, pool }, identity, session_key, false, regFor(session_key)));
  }
  for (const { provider, identity, session_key, root, rel_path, pool, file_identity, copy_root, copy_path, copy_pool } of copies) {
    if (!sessionFileMatchesIdentity({ kind: provider, root, relPath: rel_path, identity: file_identity, pool }, identity, regFor(session_key))) continue;
    const folder = verifiedSessionFolder({ kind: provider, root: copy_root, relPath: copy_path, pool: copy_pool }, identity, session_key, false, regFor(session_key));
    observeFolder({ provider, identity, session_key }, folder);
  }
  for (const { provider, identity, session_key, detected_project, project_key } of bySessionRows) {
    const key = { provider, identity, session_key };
    observe(key, rollupSessionLabel(detected_project, null, known));
    observeFolder(key, project_key);
  }
  // As in recovery, a parent can contradict the child's evidence but never supply its first label.
  if (children.size) {
    const refs = [...children.keys()];
    for (const ref of await loadConflictedClaudeSessions(tx, refs, registry)) conflicted.add(ref);
    const parents = (await tx`
      SELECT session_ref, project, cwd, identity, root, rel_path, pool FROM ais_session_file
      WHERE kind = 'claude' AND session_ref = ANY(${refs}::text[]) AND (project IS NOT NULL OR cwd IS NOT NULL)`) as Array<{
      session_ref: string; project: string | null; cwd: string | null; identity: string | null; root: string; rel_path: string; pool: string | null;
    }>;
    for (const row of parents) {
      const place = { kind: "claude", identity: row.identity, root: row.root, relPath: row.rel_path, pool: row.pool };
      for (const key of children.get(row.session_ref) ?? []) {
        if (!sessionFileMatchesIdentity(place, key.identity, regFor(row.session_ref))) continue;
        const entry = evidence.get(sessionId(key));
        if (!entry?.labels.size) continue;
        for (const label of labelsOfRecord(row, known)) if (label) entry.labels.add(label);
      }
    }
  }
  const bySession = Array.from(evidence.values(), ({ key, labels }) => ({
    ...key, project: labels.size === 1 ? [...labels][0] : null, ...(labels.size > 1 ? { ambiguous: true } : {}),
  }));
  const bucketRows = await tx.unsafe(`
    SELECT DISTINCT provider, identity, date_trunc('hour', ts, 'UTC') AS bucket,
      to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, NULLIF(session_key, '') IS NOT NULL AS keyed
    FROM gateway_usage
    WHERE historical_active AND ts >= $1::date::timestamp AT TIME ZONE $3::text AND ts < $2::date::timestamp AT TIME ZONE $3::text
      AND ${billable} AND (${storedProject("project")}) IS NULL AND COALESCE(historical_key, '') NOT LIKE 'hh:%'
      AND ($4::text IS NULL OR provider = $4) AND ($5::text IS NULL OR identity = $5)
      AND (provider <> 'claude' OR NULLIF(session_key, '') IS NULL)
      AND provider IN (SELECT jsonb_array_elements_text($6::text::jsonb))`, [...args, toolsJson]) as BucketRow[];
  if (bucketRows.length === 0) return { bySession, byHour: [] };

  const activityFrom = bucketRows.reduce((day, r) => day < r.day ? day : r.day, bucketRows[0]!.day);
  const activityTo = addDays(bucketRows.reduce((day, r) => day > r.day ? day : r.day, activityFrom), 1);
  // An account's own live or historical usage on that UTC day blocks borrowing its archive windows.
  const ownIdRows = await tx.unsafe(`
    SELECT DISTINCT provider, identity, to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
    FROM gateway_usage
    WHERE historical_active AND ts >= $1::date::timestamp AT TIME ZONE 'UTC' AND ts < $2::date::timestamp AT TIME ZONE 'UTC'
      AND ${billable}`, [activityFrom, activityTo]) as Array<{ provider: string; identity: string; day: string }>;
  const ownIds = new Map<string, Map<string, Set<string>>>();
  for (const r of ownIdRows) {
    let accounts = ownIds.get(r.day);
    if (!accounts) ownIds.set(r.day, accounts = new Map());
    let set = accounts.get(r.provider);
    if (!set) accounts.set(r.provider, set = new Set());
    set.add(r.identity);
  }

  const sessionWindowRows = (await tx`
    SELECT f.kind AS provider, f.identity, f.pool, f.root, f.rel_path,
           COALESCE(NULLIF(trim(f.project), ''), NULLIF(trim(f.cwd), '')) AS project_key,
           COALESCE(f.started_at, f.updated_at, f.last_ingest_at) AS start_ts,
           COALESCE(f.updated_at, f.started_at, f.last_ingest_at) AS end_ts,
           COALESCE(f.committed_bytes, 0) AS weight
    FROM ais_session_file f
    WHERE (f.project IS NOT NULL OR f.cwd IS NOT NULL)
      AND f.kind IN (SELECT jsonb_array_elements_text(${toolsJson}::text::jsonb))
      AND COALESCE(f.updated_at, f.started_at, f.last_ingest_at) >= (${activityFrom}::date::timestamp AT TIME ZONE 'UTC')
      AND COALESCE(f.started_at, f.updated_at, f.last_ingest_at) < (${activityTo}::date::timestamp AT TIME ZONE 'UTC')`) as ActivityRow[];

  const archiveWindowRows = (await tx`
    SELECT f.tool AS provider, f.identity,
           COALESCE(NULLIF(f.detected_project, ''), NULLIF(f.project_key, '_')) AS project_key,
           COALESCE(f.first_event_at, f.created_at) AS start_ts,
           COALESCE(f.last_event_at, f.last_shipped_at, f.created_at) AS end_ts,
           COALESCE(f.shipped_bytes, 0) AS weight
    FROM ais_transcript_file f
    WHERE (COALESCE(f.detected_project, '') <> '' OR f.project_key <> '_')
      AND f.tool IN (SELECT jsonb_array_elements_text(${toolsJson}::text::jsonb))
      AND COALESCE(f.last_event_at, f.last_shipped_at, f.created_at) >= (${activityFrom}::date::timestamp AT TIME ZONE 'UTC')
      AND COALESCE(f.first_event_at, f.created_at) < (${activityTo}::date::timestamp AT TIME ZONE 'UTC')`) as ActivityRow[];

  const activities: WindowActivity[] = [];
  for (const r of [...sessionWindowRows, ...archiveWindowRows]) {
    if (!r.project_key) continue;
    const startMs = toMs(r.start_ts);
    const endMs = toMs(r.end_ts);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    let identity = r.identity ?? null;
    if (r.provider === "claude") {
      const place = { kind: r.provider, root: r.root, relPath: r.rel_path, identity, pool: r.pool };
      identity = identity?.trim() || deriveSessionPathIdentity(place);
      if (!identity || !sessionFileMatchesIdentity(place, identity)) continue; // hour windows never take registry proof: no widening
    }
    activities.push({
      provider: r.provider,
      identity,
      pool: r.pool ?? null,
      projectKey: r.project_key,
      startMs,
      endMs,
      weight: num(r.weight),
    });
  }
  const buckets: WindowBucket[] = bucketRows.map((r) => {
    const dayStartMs = Date.parse(r.day);
    return {
      provider: r.provider, identity: r.identity, bucketMs: toMs(r.bucket), bucketIso: toIso(r.bucket),
      dayStartMs, dayEndMs: dayStartMs + 86_400_000, keyed: r.keyed, ownIdentities: ownIds.get(r.day)?.get(r.provider),
    };
  });
  const byHour = resolveWindowProjects(buckets, activities, known);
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
async function writeChunk(sql: SQL, zone: string, fromDay: string, toDay: string, revision: string, statementMs: number, lockMs: number, registry?: ClaudeConfigDirRegistry): Promise<string | undefined> {
  return await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${PROJECTS_ROLLUP_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return undefined;
    if ((await readCursor(tx, zone))?.revision !== revision) throw staleCursor;
    const archive = await archiveProjects(tx, zone, fromDay, toDay, sql, undefined, registry);
    await tx`DELETE FROM gateway_usage_projects_daily WHERE zone = ${zone} AND day >= ${fromDay}::date AND day < ${toDay}::date`;
    await tx.unsafe(PROJECTS_ROLLUP_INSERT_SQL, [zone, fromDay, toDay, JSON.stringify(archive.bySession), JSON.stringify(archive.byHour)]);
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
  const maxChunks = Math.max(1, opts.maxChunks ?? PROJECTS_ROLLUP_MAX_CHUNKS);
  const trail = Math.max(0, opts.trailDays ?? PROJECTS_ROLLUP_TRAIL_DAYS);
  const statementMs = opts.statementTimeoutMs ?? PROJECTS_ROLLUP_STATEMENT_TIMEOUT_MS;
  const lockMs = opts.lockTimeoutMs ?? PROJECTS_ROLLUP_LOCK_TIMEOUT_MS;
  if (opts.from !== undefined && !DAY.test(opts.from)) throw new Error("from must be YYYY-MM-DD");
  const today = dayInZone(now, zone);
  const end = addDays(today, 1);
  // Fresh per pass, never cached. A loader that cannot give the registry is NOT an empty registry: rewriting days without it would drop
  // published native-root labels and advance the cursor past them. The pass writes nothing and reports `skipped`, so the caller retries.
  const registryState = await resolveClaudeRegistry(sql, opts.claudeRegistry);
  if (registryState.kind === "unavailable") return { chunks: 0, rolledThrough: null, behind: true, skipped: true };
  const registry = stateRegistry(registryState);
  // Read all published Claude days in bounded chunks. An old named day can also need correction.
  const memo = registryRefresh.get(sql);
  let refreshFrom: string | null = null;
  if (registryState.kind === "available") {
    if (memo?.zone === zone && memo.fingerprint === registryState.fingerprint) refreshFrom = memo.pendingFrom;
    else {
      const [first] = await sql`
        SELECT to_char(min(day), 'YYYY-MM-DD') AS first_claude_day
        FROM gateway_usage_projects_daily WHERE zone = ${zone} AND provider = 'claude'`;
      refreshFrom = first?.first_claude_day ?? null;
    }
  }
  const requestedFrom = refreshFrom !== null && (opts.from === undefined || refreshFrom < opts.from) ? refreshFrom : opts.from;
  const remember = (pendingFrom: string | null): void => {
    if (registryState.kind === "available") registryRefresh.set(sql, { zone, fingerprint: registryState.fingerprint, pendingFrom });
  };
  if (refreshFrom !== null) remember(refreshFrom);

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
  if (requestedFrom !== undefined && requestedFrom < start) start = requestedFrom;

  let chunks = 0;
  let cursor = start;
  while (cursor < end) {
    if (chunks >= maxChunks) {
      if (refreshFrom !== null) remember(cursor < refreshFrom ? refreshFrom : cursor);
      return { chunks, rolledThrough: cursor, behind: true, skipped: false };
    }
    const next = addDays(cursor, chunkDays) < end ? addDays(cursor, chunkDays) : end;
    try {
      const written = await writeChunk(sql, zone, cursor, next, revision, statementMs, lockMs, registry);
      if (written === undefined) return { chunks, rolledThrough: cursor, behind: false, skipped: true };
      revision = written;
      if (refreshFrom !== null && next > refreshFrom) remember(next);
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
  remember(null);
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
  const dates = filter.recentAt ? projectReportDates(st.zone, filter.recentAt) : filter;
  const clientCol = filter.byClient === true ? "client" : "''::text";
  const detail = filter.detail ? ", model, app" : "";
  const groupClient = filter.byClient === true ? ", client" : "";
  // The read has its own time limit: a slow read ends with an error and never holds a connection for ever.
  const found = (await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${PROJECTS_READ_TIMEOUT_MS}`);
    return await tx.unsafe(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, provider, identity, ${clientCol} AS client, project${detail}, SUM(requests) AS requests, SUM(input_tokens) AS input_tokens,
       SUM(output_tokens) AS output_tokens, SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
       SUM(est_cost_usd) AS est_cost_usd, SUM(unpriced_requests) AS unpriced_requests, MAX(last_ts) AS last_ts
     FROM gateway_usage_projects_daily
     WHERE zone = $1::text AND ($2::date IS NULL OR day >= $2::date) AND ($3::date IS NULL OR day <= $3::date)
       AND ($4::text IS NULL OR provider = $4::text) AND ($5::text IS NULL OR identity = $5::text)
     GROUP BY day, provider, identity${groupClient}, project${detail}
     ORDER BY day DESC, provider, identity, client, project${detail}
     LIMIT ${maxRows + 1}`,
    [st.zone, dates.from ?? null, dates.to ?? null, filter.provider ?? null, filter.identity ?? null],
    );
  })) as Record<string, unknown>[];
  const capped = capNewestDays(found as Array<Record<string, unknown> & { day: string }>, maxRows);
  return {
    ...revisionOf(st),
    truncated: capped.truncatedBefore !== null,
    truncatedBefore: capped.truncatedBefore,
    rows: capped.rows.reverse().map((r): ProjectsDailyRow => ({
      day: String(r.day), provider: String(r.provider), identity: String(r.identity), client: String(r.client), project: String(r.project),
      ...(filter.detail ? { model: String(r.model), app: String(r.app) } : {}),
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
const PROJECT_SESSIONS_SQL = `${projectAttributionSql(true)},
anchor_keys AS (
  SELECT DISTINCT provider, identity, session_key, client, evidence_day
  FROM classified
  WHERE report_project = $6 AND stored_project = $6 AND $6 <> ''
    AND (historical_key <> '' OR app = 'historical-ingest') AND historical_key NOT LIKE 'hh:%'
    AND identity NOT IN ('', '-') AND session_key IS NOT NULL
    AND ($7::text IS NULL OR provider = $7) AND ($8::text IS NULL OR identity = $8)
), live_anchors AS (
  SELECT k.provider, k.identity, k.session_key, k.client, k.evidence_day, min(COALESCE(g.app, '')) AS app
  FROM anchor_keys k JOIN gateway_usage g ON g.provider = k.provider AND g.identity = k.identity
    AND g.session_key = k.session_key AND regexp_replace(COALESCE(g.client, ''), '[-_](cli|exec)$', '') = k.client
    AND ${evidenceForDay("g", "k")}
  WHERE g.historical_active AND g.ts >= ${evidenceStart} AND g.ts < ${evidenceEnd}
    AND NULLIF(g.historical_key, '') IS NULL AND COALESCE(g.app, '') <> 'historical-ingest'
    AND (g.route_kind IS NULL OR g.route_kind = 'model')
  GROUP BY k.provider, k.identity, k.session_key, k.client, k.evidence_day
  HAVING COUNT(DISTINCT COALESCE(g.app, '')) = 1 AND min(COALESCE(g.app, '')) <> ''
    AND COUNT(DISTINCT NULLIF(trim(g.project), '')) = 1
    AND bool_or(g.status = 'ok' AND ${storedProject("g.project")} = $6)
), selected AS (
  SELECT b.*, CASE
    WHEN b.historical_key = '' AND b.app <> 'historical-ingest' THEN 'other'
    WHEN b.session_key IS NULL OR b.historical_key LIKE 'hh:%' THEN 'without_session'
    WHEN b.stored_project IS NULL AND b.report_project <> '' THEN 'unverified_project'
    ELSE 'sessions'
  END AS category
  FROM classified b
  WHERE b.report_project = $6 AND ($7::text IS NULL OR b.provider = $7) AND ($8::text IS NULL OR b.identity = $8)
), slices AS (
  SELECT b.provider, b.client, b.session_key, b.identity, a.app AS session_app,
    CASE WHEN a.app IS NULL THEN b.identity ELSE '' END AS account_scope,
    b.category = 'sessions' AS project_verified,
    ${PROJECT_AMOUNTS_SQL}
  FROM selected b
  LEFT JOIN live_anchors a ON a.provider = b.provider AND a.identity = b.identity
    AND a.session_key = b.session_key AND a.client = b.client AND a.evidence_day = b.evidence_day AND b.stored_project = $6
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
  LIMIT ${PROJECT_SESSION_PAGE_SIZE + 1} OFFSET $9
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

export async function readProjectSessions(sql: SQL, filter: ProjectSessionsFilter, zone: string, claudeRegistry?: ClaudeRegistryLoader): Promise<ProjectSessionsView | undefined> {
  // The drilldown reads the same fresh registry as the rollup, so the two never disagree about a native root.
  const registry = stateRegistry(await resolveClaudeRegistry(sql, claudeRegistry));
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
    const archive = await archiveProjects(tx, state.zone, from, to, sql, filter, registry);
    const [found] = await tx.unsafe(PROJECT_SESSIONS_SQL, [
      state.zone, from, to, JSON.stringify(archive.bySession), JSON.stringify(archive.byHour),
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
