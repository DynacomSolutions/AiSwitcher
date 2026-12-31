import type { SQL } from "bun";
import { projectFromCwd } from "../cli/sessions/indexer-shared.ts";
import { attachProjectContext, buildProjectContext, type ProjectContext } from "../shared/project-context.ts";
import { validProjectLabel } from "../shared/project-label.ts";

/**
 * The project evidence of the ingest and the rollup, read from EXPLICIT sources only:
 *  - the `X-AIS-Project` header of live requests (`gateway_explicit_project_labels`, written with each live ledger batch),
 *  - app default projects,
 *  - canonical `repositories/<org>/<repo>` and `repositories/.worktrees/<org>/<task>/<repo>` folders of session records,
 *  - the `project` of session records and the detected project of transcripts, but ONLY under an owner that an explicit source names.
 *
 * It never reads `gateway_usage_projects_daily`: that table is the output of the attribution, so reading it back made every wrong label
 * a known label that the next pass would accept again (the feedback loop that produced `org/apps`, `org/packages` and registry names).
 */

/** A live header label counts when a request carried it in this many days. A repository without a request in this window is still known from its canonical folder. */
export const LIVE_LABEL_WINDOW_DAYS = 90;
/** How long the live header labels are reused, so the read never runs once per chunk. */
const LIVE_LABEL_TTL_MS = 30 * 60_000;

// POSIX patterns, passed as bound parameters.
const CANONICAL_CWD = "/repositories/[^./][^/]*/\\.?[a-zA-Z0-9_-]";
const CANONICAL_TASK_CWD = "/repositories/\\.worktrees/[^./][^/]*/[^/]+/\\.?[a-zA-Z0-9_-]";

const labelOf = (row: Record<string, unknown>): unknown => Object.values(row)[0];

const liveLabelCache = new WeakMap<object, { at: number; labels: Promise<string[]> }>();

/** Runs `fn` inside a savepoint when `handle` supports it, so a missing table/view never aborts an outer transaction. */
async function guardedRead<T>(handle: SQL, fallback: T, fn: (q: SQL) => Promise<T>): Promise<T> {
  const sp = (handle as unknown as { savepoint?: (f: (q: SQL) => Promise<T>) => Promise<T> }).savepoint;
  try {
    if (typeof sp === "function") return await sp.call(handle, fn);
    return await fn(handle);
  } catch {
    return fallback;
  }
}

/** Header labels of live requests and app default projects. Cached per database handle. */
async function loadExplicitHeaderLabels(sql: SQL, cacheKey: object, now: number): Promise<string[]> {
  const hit = liveLabelCache.get(cacheKey);
  if (hit !== undefined && now - hit.at < LIVE_LABEL_TTL_MS) return await hit.labels;
  const sinceMs = now - LIVE_LABEL_WINDOW_DAYS * 86_400_000;
  const sinceIso = new Date(sinceMs).toISOString();
  const labels = (async (): Promise<string[]> => {
    // The live header labels come from `gateway_explicit_project_labels` (a plain table that `appendUsage` keeps current)
    // and never from a scan of `gateway_usage`. The 90-day scan `SELECT lower(trim(project)) ... FROM gateway_usage ... GROUP BY 1`
    // ended the shared PostgreSQL 17 + TimescaleDB 2.32.3 server with SIGSEGV again and again (mo-cztaqe, mo-hkls6h), also after
    // every chunk was decompressed. A crash of one backend stops the whole server (`restart_after_crash` is off) and moves the
    // primary of every tenant, so this read must not touch the hypertable at all.
    const explicitRows = await guardedRead<Array<Record<string, unknown>> | null>(sql, null, async (q) => {
      return (await q`
        SELECT lower(trim(project)) AS project FROM gateway_explicit_project_labels
         WHERE last_seen_at >= ${sinceIso}::timestamptz AND COALESCE(trim(project), '') <> ''
         GROUP BY 1`) as Array<Record<string, unknown>>;
    });
    const appRows = (await sql`
      SELECT lower(trim(default_project)) AS project FROM gateway_apps
       WHERE COALESCE(trim(default_project), '') <> ''
       GROUP BY 1`) as Array<Record<string, unknown>>;
    // A failed read of the label table is not cached: it is the only live source, so it is read again on the next call.
    if (explicitRows === null) liveLabelCache.delete(cacheKey);
    const rows = [...(explicitRows ?? []), ...appRows];
    const deduped = new Set<string>();
    for (const r of rows) {
      const valid = validProjectLabel(labelOf(r));
      if (valid !== undefined) deduped.add(valid);
    }
    return [...deduped];
  })();
  liveLabelCache.set(cacheKey, { at: now, labels });
  labels.catch(() => liveLabelCache.delete(cacheKey));
  return await labels;
}

/** Forgets the cached live header labels (tests). */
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
 * `opts.cacheKey` (default `sql`) names the handle the live header labels are cached on.
 */
export async function loadProjectKnowledge(sql: SQL, opts: { cacheKey?: object; now?: number; /** Unused since mo-hkls6h (no hypertable scan). */ inTransaction?: boolean } = {}): Promise<LoadedProjectKnowledge> {
  const header = await loadExplicitHeaderLabels(sql, opts.cacheKey ?? sql, opts.now ?? Date.now());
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
