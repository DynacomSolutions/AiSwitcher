import type { SQL } from "bun";
import { disableUnsafeHypertableOptimisations } from "./hypertable-guards-pg.ts";
import { projectFromCwd } from "../cli/sessions/indexer-shared.ts";
import { attachProjectContext, buildProjectContext, type ProjectContext } from "../shared/project-context.ts";
import { validProjectLabel } from "../shared/project-label.ts";

/**
 * The project evidence of the ingest and the rollup, read from EXPLICIT sources only:
 *  - the `X-AIS-Project` header of live requests (the ledger rows that are not historical),
 *  - app default projects,
 *  - canonical `repositories/<org>/<repo>` and `repositories/.worktrees/<org>/<task>/<repo>` folders of session records,
 *  - the `project` of session records and the detected project of transcripts, but ONLY under an owner that an explicit source names.
 *
 * It never reads `gateway_usage_projects_daily`: that table is the output of the attribution, so reading it back made every wrong label
 * a known label that the next pass would accept again (the feedback loop that produced `org/apps`, `org/packages` and registry names).
 */

/** The live-header scan covers this many days of the ledger. A repository without a request in this window is still known from its canonical folder. */
export const LIVE_LABEL_WINDOW_DAYS = 90;
/** How long the result of the live-header scan is reused. The scan reads the busiest table, so it never runs once per chunk. */
const LIVE_LABEL_TTL_MS = 30 * 60_000;

// POSIX patterns, passed as bound parameters.
const CANONICAL_CWD = "/repositories/[^./][^/]*/\\.?[a-zA-Z0-9_-]";
const CANONICAL_TASK_CWD = "/repositories/\\.worktrees/[^./][^/]*/[^/]+/\\.?[a-zA-Z0-9_-]";

const labelOf = (row: Record<string, unknown>): unknown => Object.values(row)[0];

const liveLabelCache = new WeakMap<object, { at: number; labels: Promise<string[]> }>();

/** Header labels of live requests and app default projects. Cached per database handle. */
async function loadExplicitHeaderLabels(sql: SQL, cacheKey: object, now: number, inTransaction?: boolean): Promise<string[]> {
  const hit = liveLabelCache.get(cacheKey);
  if (hit !== undefined && now - hit.at < LIVE_LABEL_TTL_MS) return await hit.labels;
  const labels = (async (): Promise<string[]> => {
    const query = async (handle: SQL): Promise<Array<Record<string, unknown>>> => (await handle`
      SELECT lower(trim(project)) AS project FROM gateway_usage
       WHERE ts >= now() - ${LIVE_LABEL_WINDOW_DAYS}::int * interval '1 day'
         AND COALESCE(app, '') <> 'historical-ingest' AND historical_active AND historical_key IS NULL AND COALESCE(project, '') <> ''
       GROUP BY 1
      UNION
      SELECT lower(trim(default_project)) FROM gateway_apps WHERE COALESCE(trim(default_project), '') <> '' GROUP BY 1`) as Array<Record<string, unknown>>;
    // Bun's TransactionSQL exposes a `.begin` method that throws ERR_POSTGRES_INVALID_TRANSACTION_STATE;
    // detect an active transaction via `.savepoint` (present on TransactionSQL, absent on a pool) or explicit option.
    const inTx = inTransaction ?? typeof (sql as { savepoint?: unknown }).savepoint === "function";
    const rows = !inTx && typeof (sql as { begin?: unknown }).begin === "function"
      ? await sql.begin(async (tx) => {
          await disableUnsafeHypertableOptimisations(tx as unknown as SQL);
          return await query(tx as unknown as SQL);
        })
      : await (async () => {
          if (typeof (sql as { unsafe?: unknown }).unsafe === "function") {
            await disableUnsafeHypertableOptimisations(sql);
          }
          return await query(sql);
        })();
    return rows.map((r) => validProjectLabel(labelOf(r))).filter((s): s is string => s !== undefined);
  })();
  liveLabelCache.set(cacheKey, { at: now, labels });
  labels.catch(() => liveLabelCache.delete(cacheKey));
  return await labels;
}

/** Forgets the cached live-header scan (tests). */
export function resetProjectKnowledgeCache(cacheKey: object): void {
  liveLabelCache.delete(cacheKey);
}

export interface LoadedProjectKnowledge {
  /** Every label the ingest may match a path or a project key against. */
  known: string[];
  context: ProjectContext;
}

/**
 * Reads the evidence and builds the known-label list with its context attached (`contextOfKnown`). `sql` may be a transaction;
 * `opts.cacheKey` (default `sql`) names the handle the live-header scan is cached on.
 */
export async function loadProjectKnowledge(sql: SQL, opts: { cacheKey?: object; now?: number; inTransaction?: boolean } = {}): Promise<LoadedProjectKnowledge> {
  const header = await loadExplicitHeaderLabels(sql, opts.cacheKey ?? sql, opts.now ?? Date.now(), opts.inTransaction);
  const canonical = (await sql`
    SELECT lower(regexp_replace(cwd, '^.*/repositories/([^./][^/]*)/(\\.?[a-zA-Z0-9_-][^/]*)(/.*)?$', '\\1/\\2')) AS project
      FROM ais_session_file WHERE cwd ~ ${CANONICAL_CWD} GROUP BY 1
    UNION
    SELECT lower(regexp_replace(cwd, '^.*/repositories/\\.worktrees/([^./][^/]*)/[^/]+/(\\.?[a-zA-Z0-9_-][^/]*)(/.*)?$', '\\1/\\2'))
      FROM ais_session_file WHERE cwd ~ ${CANONICAL_TASK_CWD} GROUP BY 1`) as Array<Record<string, unknown>>;
  const canonicalLabels = canonical.map((r) => validProjectLabel(labelOf(r))).filter((s): s is string => s !== undefined);
  const explicit = [...header, ...canonicalLabels];
  const owners = new Set(explicit.map((label) => label.split("/")[0]!));

  // Inferred labels (session records, transcript detection) count only under an owner that an explicit source names.
  const inferredRows = (await sql`
    SELECT lower(trim(project)) AS project FROM ais_session_file WHERE COALESCE(trim(project), '') <> '' GROUP BY 1
    UNION
    SELECT lower(detected_project) FROM ais_transcript_file WHERE COALESCE(detected_project, '') <> '' GROUP BY 1`) as Array<Record<string, unknown>>;
  const inferred = inferredRows
    .map((r) => validProjectLabel(labelOf(r)))
    .filter((s): s is string => s !== undefined && owners.has(s.split("/")[0]!));

  const cwdRows = (await sql`
    SELECT cwd, lower(trim(project)) AS project FROM ais_session_file
     WHERE cwd IS NOT NULL AND COALESCE(trim(project), '') <> '' GROUP BY 1, 2`) as Array<{ cwd: unknown; project: unknown }>;
  const cwdEntries: Array<{ cwd: string; label: string }> = [];
  for (const row of cwdRows) {
    const label = validProjectLabel(row.project);
    if (typeof row.cwd === "string" && label !== undefined && owners.has(label.split("/")[0]!)) cwdEntries.push({ cwd: row.cwd, label });
  }
  // A canonical folder is explicit too: its label comes from the path layout, whatever the stored `project` says.
  const canonicalCwds = (await sql`
    SELECT cwd FROM ais_session_file WHERE cwd ~ ${CANONICAL_CWD} OR cwd ~ ${CANONICAL_TASK_CWD} GROUP BY 1`) as Array<{ cwd: unknown }>;
  for (const row of canonicalCwds) {
    if (typeof row.cwd !== "string") continue;
    const label = validProjectLabel(projectFromCwd(row.cwd));
    if (label !== undefined) cwdEntries.push({ cwd: row.cwd, label });
  }

  const context = buildProjectContext({ explicitLabels: explicit, cwdEntries });
  const known = [...new Set([...explicit, ...inferred])].filter((label) => validProjectLabel(label, context) !== undefined);
  return { known: attachProjectContext(known, context), context };
}
