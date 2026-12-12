import type { SQL } from "bun";
import { HISTORICAL_INGEST_LOCK_KEY, rewindProjectsState } from "./historical-ingest-pg.ts";
import { loadProjectKnowledge } from "./project-knowledge-pg.ts";
import { isRecovered, resolveSessionProject, type RecoveryCategory, type SessionEvidence, type SessionRecordEvidence } from "./project-recovery.ts";
import type { ProjectRecoveryDiagnostics } from "./types.ts";

/**
 * Bounded, idempotent recovery of the project of blank historical transcript rows (`tr:`), from evidence that is already stored.
 * Raise this number to read every day again with new rules.
 *
 * Rules (the evidence and the decision are in `project-recovery.ts`):
 *  - only the `project` column of a BLANK `app = 'historical-ingest'`, `tr:` row changes; tokens, costs, keys and non-blank projects never do;
 *  - one label per session, and only when every piece of evidence agrees (two labels = ambiguous = unchanged);
 *  - host-history residuals (`hh:`) and rows without a session id carry no evidence and stay blank, counted in the diagnostics.
 * The statistics hold counts by UTC day, provider and category. They hold no session id, folder or label.
 */
export const PROJECT_RECOVERY_VERSION = 1;
export const PROJECT_RECOVERY_WINDOW_DAYS = 14;
export const PROJECT_RECOVERY_MAX_SESSIONS = 2_000;
const EVIDENCE_BATCH = 200;
const TRAIL_DAYS = 2;

export interface ProjectRecoveryOptions {
  now?: Date;
  windowDays?: number;
  maxSessions?: number;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
}

export interface ProjectRecoveryResult {
  skipped: boolean;
  /** True while days remain between the cursor and today. */
  behind: boolean;
  from: string | null;
  through: string | null;
  sessions: number;
  rowsRecovered: number;
  minTs: string | null;
}

const dayOf = (d: Date): string => d.toISOString().slice(0, 10);
const addDays = (day: string, n: number): string => dayOf(new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000));
const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
const BLANK = "COALESCE(NULLIF(trim(project), ''), '') = ''";

interface BlankRow { day: string; provider: string; session_key: string | null; kind: string; rows: number | string; tokens: number | string; cost: number | string }

function emptyEvidence(kind: string): SessionEvidence {
  return { kind, records: [], parents: [], transcripts: [], ledgerLabels: [] };
}

/** Loads the stored evidence of up to `EVIDENCE_BATCH` sessions of one provider. */
async function loadEvidence(tx: SQL, provider: string, keys: string[]): Promise<Map<string, SessionEvidence>> {
  const out = new Map<string, SessionEvidence>(keys.map((k) => [k, emptyEvidence(provider)]));
  const files = (await tx`
    SELECT f.id::text AS id, f.session_ref, f.parent_ref, f.project, f.cwd, f.root, f.rel_path
    FROM ais_session_file f WHERE f.kind = ${provider} AND f.session_ref = ANY(${keys}::text[])`) as Array<{
    id: string; session_ref: string; parent_ref: string | null; project: string | null; cwd: string | null; root: string | null; rel_path: string | null;
  }>;
  const ids = files.map((f) => f.id);
  const paths = ids.length === 0 ? [] : ((await tx`
    SELECT file_id::text AS id, root, rel_path FROM ais_session_path WHERE file_id = ANY(${ids}::bigint[])`) as Array<{ id: string; root: string | null; rel_path: string | null }>);
  const pathsByFile = new Map<string, Array<{ root: string | null; relPath: string | null }>>();
  for (const p of paths) {
    const list = pathsByFile.get(p.id) ?? [];
    list.push({ root: p.root, relPath: p.rel_path });
    pathsByFile.set(p.id, list);
  }
  const parentRefs = [...new Set(files.map((f) => f.parent_ref?.trim()).filter((v): v is string => typeof v === "string" && v !== ""))];
  const parents = parentRefs.length === 0 ? [] : ((await tx`
    SELECT session_ref, project, cwd FROM ais_session_file WHERE kind = ${provider} AND session_ref = ANY(${parentRefs}::text[])`) as Array<{
    session_ref: string; project: string | null; cwd: string | null;
  }>);
  const parentsByRef = new Map<string, Array<{ project: string | null; cwd: string | null }>>();
  for (const p of parents) {
    const list = parentsByRef.get(p.session_ref) ?? [];
    list.push({ project: p.project, cwd: p.cwd });
    parentsByRef.set(p.session_ref, list);
  }
  for (const f of files) {
    const ev = out.get(f.session_ref);
    if (ev === undefined) continue;
    const own = pathsByFile.get(f.id) ?? [];
    const record: SessionRecordEvidence = {
      kind: provider,
      project: f.project,
      cwd: f.cwd,
      paths: own.length > 0 ? own : [{ root: f.root, relPath: f.rel_path }],
    };
    (ev.records as SessionRecordEvidence[]).push(record);
    const ref = f.parent_ref?.trim();
    if (ref) (ev.parents as Array<{ project: string | null; cwd: string | null }>).push(...(parentsByRef.get(ref) ?? []));
  }
  const transcripts = (await tx`
    SELECT session_id, detected_project, project_key FROM ais_transcript_file WHERE tool = ${provider} AND session_id = ANY(${keys}::text[])`) as Array<{
    session_id: string; detected_project: string | null; project_key: string | null;
  }>;
  for (const t of transcripts) {
    (out.get(t.session_id)?.transcripts as Array<{ detectedProject: string | null; projectKey: string | null }> | undefined)?.push({ detectedProject: t.detected_project, projectKey: t.project_key });
  }
  const labels = (await tx`
    SELECT session_key, lower(trim(project)) AS project FROM gateway_usage
    WHERE provider = ${provider} AND session_key = ANY(${keys}::text[]) AND COALESCE(NULLIF(trim(project), ''), '') <> ''
    GROUP BY 1, 2`) as Array<{ session_key: string; project: string }>;
  for (const l of labels) (out.get(l.session_key)?.ledgerLabels as string[] | undefined)?.push(l.project);
  return out;
}

const WINDOW_SQL_FROM = "(ts >= (($1::date)::timestamp AT TIME ZONE 'UTC') AND ts < (($2::date)::timestamp AT TIME ZONE 'UTC'))";
const BILLABLE = "(status = 'ok' OR input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR COALESCE(est_cost_usd, 0) > 0)";

interface SessionGroup { day: string; provider: string; sessionKey: string | null; rows: number; tokens: number; cost: number }

async function readBlankTr(tx: SQL, from: string, through: string): Promise<SessionGroup[]> {
  const rows = (await tx.unsafe(
    `SELECT to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, provider, NULLIF(session_key, '') AS session_key,
            count(*) AS rows, COALESCE(sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0) AS tokens,
            COALESCE(sum(est_cost_usd), 0) AS cost
     FROM gateway_usage
     WHERE app = 'historical-ingest' AND historical_key LIKE 'tr:%' AND ${BLANK} AND ${WINDOW_SQL_FROM} AND ${BILLABLE}
     GROUP BY 1, 2, 3`, [from, through])) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    day: String(r.day), provider: String(r.provider), sessionKey: r.session_key === null ? null : String(r.session_key),
    rows: num(r.rows), tokens: num(r.tokens), cost: num(r.cost),
  }));
}

/**
 * One pass over one window of days. A pass is bounded: a window with more than `maxSessions` sessions is halved (down to one day).
 * Everything runs in one transaction under the historical-ingest advisory lock; `behind` says another call is due.
 */
export async function recoverHistoricalProjects(sql: SQL, opts: ProjectRecoveryOptions = {}): Promise<ProjectRecoveryResult> {
  const now = opts.now ?? new Date();
  const today = dayOf(now);
  let windowDays = Math.max(1, Math.trunc(opts.windowDays ?? PROJECT_RECOVERY_WINDOW_DAYS));
  const maxSessions = Math.max(1, Math.trunc(opts.maxSessions ?? PROJECT_RECOVERY_MAX_SESSIONS));
  const skipped: ProjectRecoveryResult = { skipped: true, behind: true, from: null, through: null, sessions: 0, rowsRecovered: 0, minTs: null };

  return await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(opts.statementTimeoutMs ?? 120_000)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(opts.lockTimeoutMs ?? 5_000)}`);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return skipped;

    await tx`INSERT INTO gateway_usage_project_recovery_state (id, version, done_through) VALUES (1, ${PROJECT_RECOVERY_VERSION}, NULL) ON CONFLICT (id) DO NOTHING`;
    const state = (await tx`SELECT version, to_char(done_through, 'YYYY-MM-DD') AS done_through FROM gateway_usage_project_recovery_state WHERE id = 1`) as Array<{ version: number; done_through: string | null }>;
    let cursor = state[0]?.version === PROJECT_RECOVERY_VERSION ? (state[0]?.done_through ?? null) : null;
    if (cursor === null) {
      const first = (await tx`
        SELECT min(ts) AS ts FROM gateway_usage
        WHERE app = 'historical-ingest' AND (historical_key LIKE 'tr:%' OR historical_key LIKE 'hh:%')`) as Array<{ ts: Date | string | null }>;
      const ts = first[0]?.ts;
      if (ts === null || ts === undefined) {
        await tx`UPDATE gateway_usage_project_recovery_state SET version = ${PROJECT_RECOVERY_VERSION}, done_through = ${today}::date, updated_at = now() WHERE id = 1`;
        return { skipped: false, behind: false, from: null, through: today, sessions: 0, rowsRecovered: 0, minTs: null };
      }
      cursor = dayOf(new Date(ts));
      // A new version reads every day again: the old unresolved counts are replaced as their days are read.
    }
    // Once caught up, the trailing days are read again so rows that the ingest adds later are seen.
    const from = cursor > today ? addDays(today, -TRAIL_DAYS) : cursor;

    let through = addDays(from, windowDays);
    let groups = await readBlankTr(tx, from, through);
    while (windowDays > 1 && new Set(groups.map((g) => `${g.provider}\0${g.sessionKey}`)).size > maxSessions) {
      windowDays = Math.max(1, Math.floor(windowDays / 2));
      through = addDays(from, windowDays);
      groups = await readBlankTr(tx, from, through);
    }

    const { known } = await loadProjectKnowledge(tx, { cacheKey: tx });

    // Resolve each session once.
    const byProvider = new Map<string, string[]>();
    for (const g of groups) {
      if (g.sessionKey === null) continue;
      const list = byProvider.get(g.provider) ?? [];
      if (!list.includes(g.sessionKey)) list.push(g.sessionKey);
      byProvider.set(g.provider, list);
    }
    const resolved = new Map<string, { category: RecoveryCategory; label?: string }>();
    for (const [provider, keys] of byProvider) {
      for (let i = 0; i < keys.length; i += EVIDENCE_BATCH) {
        const batch = keys.slice(i, i + EVIDENCE_BATCH);
        const evidence = await loadEvidence(tx, provider, batch);
        for (const key of batch) resolved.set(`${provider}\0${key}`, resolveSessionProject(evidence.get(key)!, known));
      }
    }

    // Apply the recovered labels (only to blank rows of this window) and count what changed.
    const recoveredAgg = new Map<string, { sessions: number; rows: number; tokens: number; cost: number; category: RecoveryCategory }>();
    let rowsRecovered = 0;
    let minTs: string | null = null;
    for (const [id, res] of resolved) {
      if (!isRecovered(res.category) || res.label === undefined) continue;
      const [provider, sessionKey] = id.split("\0") as [string, string];
      const changed = (await tx.unsafe(
        `WITH u AS (
           UPDATE gateway_usage SET project = $3
           WHERE app = 'historical-ingest' AND historical_key LIKE 'tr:%' AND ${BLANK} AND ${WINDOW_SQL_FROM}
             AND provider = $4 AND session_key = $5 AND ${BILLABLE}
           RETURNING ts, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd)
         SELECT to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS rows,
                COALESCE(sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0) AS tokens,
                COALESCE(sum(est_cost_usd), 0) AS cost, min(ts) AS min_ts
         FROM u GROUP BY 1`, [from, through, res.label, provider, sessionKey])) as Array<Record<string, unknown>>;
      for (const c of changed) {
        const key = `${c.day}\0${provider}\0${res.category}`;
        const agg = recoveredAgg.get(key) ?? { sessions: 0, rows: 0, tokens: 0, cost: 0, category: res.category };
        agg.sessions += 1;
        agg.rows += num(c.rows);
        agg.tokens += num(c.tokens);
        agg.cost += num(c.cost);
        recoveredAgg.set(key, agg);
        rowsRecovered += num(c.rows);
        const ts = c.min_ts === null || c.min_ts === undefined ? null : new Date(c.min_ts as string | Date).toISOString();
        if (ts !== null && (minTs === null || ts < minTs)) minTs = ts;
      }
    }

    // Statistics: what is still blank in this window (replaced) and what was recovered now (added).
    await tx`DELETE FROM gateway_usage_project_recovery_stats WHERE day >= ${from}::date AND day < ${through}::date AND category NOT LIKE 'recovered%'`;
    const remaining = await readBlankTr(tx, from, through);
    const stat = new Map<string, { sessions: number; rows: number; tokens: number; cost: number }>();
    const add = (day: string, provider: string, category: string, g: { rows: number; tokens: number; cost: number }): void => {
      const key = `${day}\0${provider}\0${category}`;
      const cur = stat.get(key) ?? { sessions: 0, rows: 0, tokens: 0, cost: 0 };
      cur.sessions += 1;
      cur.rows += g.rows;
      cur.tokens += g.tokens;
      cur.cost += g.cost;
      stat.set(key, cur);
    };
    for (const g of remaining) {
      const category = g.sessionKey === null ? "no_session_key" : (resolved.get(`${g.provider}\0${g.sessionKey}`)?.category ?? "no_session_record");
      // A recovered session whose label could not be applied cannot happen; if it does it stays visible as ambiguous.
      add(g.day, g.provider, isRecovered(category as RecoveryCategory) ? "ambiguous_evidence" : category, g);
    }
    const hh = (await tx.unsafe(
      `SELECT to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, provider, count(*) AS rows,
              COALESCE(sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0) AS tokens,
              COALESCE(sum(est_cost_usd), 0) AS cost
       FROM gateway_usage
       WHERE app = 'historical-ingest' AND historical_key LIKE 'hh:%' AND ${BLANK} AND ${WINDOW_SQL_FROM} AND ${BILLABLE}
       GROUP BY 1, 2`, [from, through])) as Array<Record<string, unknown>>;
    for (const r of hh) add(String(r.day), String(r.provider), "host_history_only", { rows: num(r.rows), tokens: num(r.tokens), cost: num(r.cost) });

    const write = async (day: string, provider: string, category: string, v: { sessions: number; rows: number; tokens: number; cost: number }, accumulate: boolean): Promise<void> => {
      await tx`
        INSERT INTO gateway_usage_project_recovery_stats (day, provider, category, sessions, rows, tokens, est_cost_usd)
        VALUES (${day}::date, ${provider}, ${category}, ${v.sessions}, ${v.rows}, ${v.tokens}, ${v.cost})
        ON CONFLICT (day, provider, category) DO UPDATE SET
          sessions = ${accumulate ? tx`gateway_usage_project_recovery_stats.sessions + EXCLUDED.sessions` : tx`EXCLUDED.sessions`},
          rows = ${accumulate ? tx`gateway_usage_project_recovery_stats.rows + EXCLUDED.rows` : tx`EXCLUDED.rows`},
          tokens = ${accumulate ? tx`gateway_usage_project_recovery_stats.tokens + EXCLUDED.tokens` : tx`EXCLUDED.tokens`},
          est_cost_usd = ${accumulate ? tx`gateway_usage_project_recovery_stats.est_cost_usd + EXCLUDED.est_cost_usd` : tx`EXCLUDED.est_cost_usd`}`;
    };
    for (const [key, v] of stat) {
      const [day, provider, category] = key.split("\0") as [string, string, string];
      await write(day, provider, category, v, false);
    }
    for (const [key, v] of recoveredAgg) {
      const [day, provider, category] = key.split("\0") as [string, string, string];
      await write(day, provider, category, v, true);
    }

    if (rowsRecovered > 0 && minTs !== null) {
      await rewindProjectsState(tx, minTs);
      // The host-history residuals do not depend on projects, so the reconcile state stays as it is.
    }
    const next = through > today ? addDays(today, 1) : through;
    await tx`UPDATE gateway_usage_project_recovery_state SET version = ${PROJECT_RECOVERY_VERSION}, done_through = ${next}::date, updated_at = now() WHERE id = 1`;
    return { skipped: false, behind: next <= today && through <= today, from, through, sessions: resolved.size, rowsRecovered, minTs };
  });
}

/** Aggregate recovery counts for the diagnostics. No session id, folder or label. */
export async function readProjectRecoveryDiagnostics(tx: SQL): Promise<ProjectRecoveryDiagnostics> {
  const state = (await tx`SELECT version, to_char(done_through, 'YYYY-MM-DD') AS done_through FROM gateway_usage_project_recovery_state WHERE id = 1`) as Array<{ version: number; done_through: string | null }>;
  const rows = (await tx`
    SELECT to_char(day, 'YYYY-MM') AS month, provider, category, sum(sessions) AS sessions, sum(rows) AS rows, sum(tokens) AS tokens, sum(est_cost_usd) AS cost
    FROM gateway_usage_project_recovery_stats GROUP BY 1, 2, 3 ORDER BY 1 DESC, 2, 3`) as Array<Record<string, unknown>>;
  return {
    version: PROJECT_RECOVERY_VERSION,
    stateVersion: state[0]?.version ?? null,
    doneThrough: state[0]?.done_through ?? null,
    byMonthProviderCategory: rows.map((r) => ({
      month: String(r.month), provider: String(r.provider), category: String(r.category),
      sessions: num(r.sessions), rows: num(r.rows), tokens: num(r.tokens), estCostUsd: num(r.cost),
    })),
  };
}
