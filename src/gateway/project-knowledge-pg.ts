import type { SQL } from "bun";
import { withHypertableScanGuards } from "./hypertable-guards-pg.ts";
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
async function loadExplicitHeaderLabels(sql: SQL, cacheKey: object, now: number, inTransaction?: boolean): Promise<string[]> {
  const hit = liveLabelCache.get(cacheKey);
  if (hit !== undefined && now - hit.at < LIVE_LABEL_TTL_MS) return await hit.labels;
  const sinceMs = now - LIVE_LABEL_WINDOW_DAYS * 86_400_000;
  const sinceIso = new Date(sinceMs).toISOString();
  const labels = (async (): Promise<string[]> => {
    // Use a concrete timestamptz parameter (instead of `now() - $1::int * interval '1 day'`) and split
    // the `UNION` into separate queries so PostgreSQL performs static chunk pruning without
    // TimescaleDB `ChunkAppend` runtime exclusion or parallel `Append` across hypertable chunks.
    // Read live labels from `gateway_explicit_project_labels` first, then clamp any `gateway_usage`
    // scan past the newest compressed chunk to avoid PostgreSQL 17 + TimescaleDB 2.32.3 SIGSEGV on
    // legacy compressed chunks.
    const rows = await withHypertableScanGuards(sql, async (handle) => {
      const explicitRows = await guardedRead<Array<Record<string, unknown>>>(handle, [], async (q) => {
        return (await q`
          SELECT lower(trim(project)) AS project FROM gateway_explicit_project_labels
           WHERE last_seen_at >= ${sinceIso}::timestamptz AND COALESCE(trim(project), '') <> ''
           GROUP BY 1`) as Array<Record<string, unknown>>;
      });
      // Check whether TimescaleDB has compressed chunks on gateway_usage. Fail closed on unexpected
      // lookup errors so a broken catalog/permission check can never fall back to scanning compressed
      // chunks (which triggers a PostgreSQL 17 + TimescaleDB 2.32.3 SIGSEGV). Plain PostgreSQL returns
      // `to_regclass('timescaledb_information.chunks') IS NULL` cleanly (`status: "ok", maxEnd: null`).
      const compressedCheck = await guardedRead<{ status: "ok"; maxEnd: string | null } | { status: "error" }>(
        handle,
        { status: "error" },
        async (q) => {
          const present = (await q`SELECT to_regclass('timescaledb_information.chunks') IS NOT NULL AS ok`) as Array<{ ok?: unknown }>;
          if (present[0]?.ok !== true) return { status: "ok", maxEnd: null };
          const chunkRows = (await q`
            SELECT max(c.range_end) AS max_compressed_end
              FROM timescaledb_information.chunks c
             WHERE c.is_compressed
               AND format('%I.%I', c.hypertable_schema, c.hypertable_name)::regclass = to_regclass('gateway_usage')`) as Array<{ max_compressed_end?: unknown }>;
          const raw = chunkRows[0]?.max_compressed_end;
          if (raw === null || raw === undefined) return { status: "ok", maxEnd: null };
          const ts = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
          if (!Number.isFinite(ts)) return { status: "error" };
          return { status: "ok", maxEnd: new Date(ts).toISOString() };
        },
      );
      const maxCompressedMs = compressedCheck.status === "ok" && compressedCheck.maxEnd !== null
        ? Date.parse(compressedCheck.maxEnd)
        : -Infinity;
      const effectiveSinceMs = maxCompressedMs > sinceMs ? maxCompressedMs : sinceMs;
      // Note: labels seen only in compressed chunks prior to deploy are temporarily excluded while
      // compressed chunks remain; once legacy chunks are decompressed (`maxEnd === null`), the full
      // 90-day window is scanned again automatically, and all new live labels are persisted in
      // `gateway_explicit_project_labels`.
      const usageRows = compressedCheck.status === "ok" && effectiveSinceMs < now
        ? ((await handle`
            SELECT lower(trim(project)) AS project FROM gateway_usage
             WHERE ts >= ${new Date(effectiveSinceMs).toISOString()}::timestamptz
               AND COALESCE(app, '') <> 'historical-ingest' AND historical_active AND historical_key IS NULL AND COALESCE(project, '') <> ''
             GROUP BY 1`) as Array<Record<string, unknown>>)
        : [];
      const appRows = (await handle`
        SELECT lower(trim(default_project)) AS project FROM gateway_apps
         WHERE COALESCE(trim(default_project), '') <> ''
         GROUP BY 1`) as Array<Record<string, unknown>>;
      return [...explicitRows, ...usageRows, ...appRows];
    }, { inTransaction });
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
