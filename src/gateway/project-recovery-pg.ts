import type { SQL } from "bun";
import { deriveSessionProjectKey, nativeClaudeRoot, sessionFileMatchesIdentity, verifiedSessionFolder, type ClaudeConfigDirRegistry } from "./historical-ingest.ts";
import { loadConflictedClaudeSessions, resolveClaudeRegistry, stateRegistry, type ClaudeRegistryLoader } from "./historical-claude-registry.ts";
import { fenceHistoricalPublication, HISTORICAL_INGEST_LOCK_KEY, rewindProjectsState } from "./historical-ledger-pg.ts";
import { absolutePathFromProjectKey, decodeProjectKey } from "./transcript-project.ts";
import { loadProjectKnowledge } from "./project-knowledge-pg.ts";
import {
  CLAUDE_SESSION_SQL, isRecovered, KEY_PROOF_TOOLS, resolveSessionProject, SAFE_SESSION_SQL, type RecoveryCategory, type SessionEvidence, type SessionRecordEvidence,
} from "./project-recovery.ts";
import type { ProjectRecoveryDiagnostics } from "./types.ts";

/**
 * Bounded, idempotent recovery of the project of blank historical transcript rows (`tr:`), from evidence that is already stored.
 * Raise `PROJECT_RECOVERY_VERSION` to read every day again with new rules.
 *
 * Rules (the evidence and the decision are in `project-recovery.ts`):
 *  - the unit is one session of one UTC day, named by the row's OWN `tr:` key (provider, identity and session id must match the key
 *    exactly; Pi and unknown key shapes are skipped). Evidence is loaded for that provider and identity only, so two accounts or two tools
 *    that reuse a session id never share evidence. A row with no `session_key` gets it from its own key, and only when the archive holds
 *    the session for that provider and identity;
 *  - only the `project` of a BLANK, billable `app = 'historical-ingest'`, `tr:` row changes (and the missing `session_key` above); tokens,
 *    costs, keys and non-blank projects never do. Every change is written to `gateway_usage_project_recovery_rows`, so a later pass can
 *    re-evaluate or roll back its own writes and never touches a label that someone else changed since;
 *  - evidence is never the recovered or historical ledger (live rows only) and never a time guess;
 *  - host-history residuals (`hh:`) carry no session and no project and stay blank.
 * The statistics hold counts by UTC day, provider and category (recomputed from the ledger for a whole day, so they never drift). They
 * hold no session id, identity, folder or label.
 *
 * Bounds: a pass reads at most `maxSessions` session-days (a dense day continues from a keyset on the next pass), runs under a time
 * budget, and after a statement timeout halves its work and tries again, down to one session.
 */
/**
 * Raised to 9: native Claude session roots (`.claude/identities/<dir>`) now prove their account through the stored registry,
 * so every day is read again once. The pass reads the registry fresh; with a loader configured and no registry it writes nothing.
 */
export const PROJECT_RECOVERY_VERSION = 9;
export const PROJECT_RECOVERY_WINDOW_DAYS = 14;
export const PROJECT_RECOVERY_MAX_SESSIONS = 2_000;
export const PROJECT_RECOVERY_MAX_TX_MS = 45_000;
const EVIDENCE_BATCH = 200;
const TRAIL_DAYS = 2;
/** Live ledger rows are read this many days around the evaluated day: the ledger has no session index, so the read stays inside chunk exclusion. */
const LIVE_EVIDENCE_DAYS = 2;
const SWEEP_INTERVAL_MS = 5 * 60_000;
const TIMED_OUT_COOLDOWN_MS = 60 * 60_000;

export interface ProjectRecoveryOptions {
  now?: Date;
  windowDays?: number;
  maxSessions?: number;
  maxTxMs?: number;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  /** Attempts in one call after a statement timeout (default 3): each one halves the work size. */
  attempts?: number;
  /** Source of the authoritative registry for native Claude roots. Omitted: path-only evidence, as before. */
  claudeRegistry?: ClaudeRegistryLoader;
  /** Test hook: runs inside the transaction before each evidence batch is read, with the session budget of the pass. */
  testHook?: (tx: SQL, info: { budget: number; day: string }) => Promise<void>;
}

export interface ProjectRecoveryResult {
  skipped: boolean;
  /** True while days remain between the cursor and today, or after a timeout. */
  behind: boolean;
  from: string | null;
  through: string | null;
  /** Session-days read in this pass. */
  sessions: number;
  rowsRecovered: number;
  /** Rows that this pass's own earlier writes changed again (new evidence) or gave back. */
  rowsRevised: number;
  minTs: string | null;
  timedOut?: boolean;
}

const dayOf = (d: Date): string => d.toISOString().slice(0, 10);
const addDays = (day: string, n: number): string => dayOf(new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000));
const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
const isoOf = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string | Date).toISOString());

/** Runs `fn` in a savepoint when `tx` is a transaction (so a failed read of a TimescaleDB view never aborts it), else directly. */
async function guarded(tx: SQL, fn: (q: SQL) => Promise<void>): Promise<void> {
  const sp = (tx as unknown as { savepoint?: (f: (q: SQL) => Promise<void>) => Promise<void> }).savepoint;
  try {
    if (typeof sp === "function") await sp.call(tx, fn);
    else await fn(tx);
  } catch {
    // The view could not be read: the caller keeps its default.
  }
}

const toolsSql = (): string => KEY_PROOF_TOOLS.map((t) => `'${t}'`).join(", ");
const blank = (a: string): string => `COALESCE(NULLIF(btrim(${a}.project), ''), '') = ''`;
const billable = (a: string): string =>
  `(${a}.status = 'ok' OR ${a}.input_tokens > 0 OR ${a}.output_tokens > 0 OR ${a}.cache_read_tokens > 0 OR ${a}.cache_write_tokens > 0 OR COALESCE(${a}.est_cost_usd, 0) > 0)`;
const tokensOf = (a: string): string => `(${a}.input_tokens + ${a}.output_tokens + ${a}.cache_read_tokens + ${a}.cache_write_tokens)`;
const dayExpr = (a: string): string => `to_char(${a}.ts AT TIME ZONE 'UTC', 'YYYY-MM-DD')`;
/**
 * The session id that the row's OWN key names (see `sessionFromHistoricalKey`): the prefix is the row's provider and identity, exactly. Used as
 * `CROSS JOIN LATERAL (SELECT <this> AS rest) k`.
 */
const derivedKey = (a: string): string =>
  `CASE WHEN ${a}.provider IN (${toolsSql()}) AND ${a}.identity <> '' AND starts_with(${a}.historical_key, 'tr:' || ${a}.provider || ':' || ${a}.identity || ':')
        THEN substr(${a}.historical_key, length('tr:' || ${a}.provider || ':' || ${a}.identity || ':') + 1) END`;
const blankSessionKey = (a: string): string => `(${a}.session_key IS NULL OR ${a}.session_key ~ '^[[:space:]]*$')`;
/** The proven session of a row: the derived id when it is well formed and the stored `session_key` is blank or equal to it. */
const provenSession = (a: string): string => {
  const session = "split_part(k.rest, ':', 1)";
  return `CASE WHEN strpos(k.rest, ':') BETWEEN 1 AND length(k.rest) - 1
      AND ${session} ~ CASE WHEN ${a}.provider = 'claude' THEN '${CLAUDE_SESSION_SQL}' ELSE '${SAFE_SESSION_SQL}' END
      AND (${blankSessionKey(a)} OR btrim(${a}.session_key) = ${session}) THEN ${session} END`;
};
/** Shared proof for a gateway_usage row aliased as g. Keep the whole row when the proof fails. */
export const historicalSessionProof = {
  join: `CROSS JOIN LATERAL (SELECT ${derivedKey("g")} AS rest) k`,
  session: provenSession("g"),
  missingReference: blankSessionKey("g"),
} as const;
const codexEvidence = (a: string): string => `(${a}.provider = 'codex' AND COALESCE(${a}.est_cost_usd, 0) = 0 AND ${a}.input_tokens + ${a}.output_tokens > 0)`;
const TIME_WINDOW = "g.ts >= $1::timestamptz AND g.ts < $2::timestamptz";
const WINDOW = `g.historical_active AND ${TIME_WINDOW}`;
const PROV = "gateway_usage_project_recovery_rows";
const unknownPriorKey = (p: string): string => `(${p}.key_recovered AND NOT ${p}.previous_key_known)`;
const matchesRetraction = (g: string, p: string): string =>
  `(${g}.project IS NOT DISTINCT FROM ${p}.previous_project AND
     (NOT ${p}.expected_key_known OR ${g}.session_key IS NOT DISTINCT FROM ${p}.expected_session_key))`;
const eligibleProvenance = (g: string, p: string): string =>
  `(${p}.historical_key IS NULL OR (${p}.disposition = 'retracted' AND ${p}.expected_key_known AND ${matchesRetraction(g, p)}))`;
const keyChanged = (g: string, p: string): string =>
  `CASE WHEN ${p}.expected_key_known THEN ${g}.session_key IS DISTINCT FROM ${p}.expected_session_key
        WHEN ${p}.key_recovered THEN ${g}.session_key IS DISTINCT FROM ${p}.session_key
        ELSE btrim(${g}.session_key) IS DISTINCT FROM ${p}.session_key END`;

interface RecoveryState { version: number; cursor: string | null; resume: [string, string, string] | null; budget: number | null; sweepDay: string | null; sweepAt: Date | null }

async function readState(tx: SQL): Promise<RecoveryState> {
  await tx`INSERT INTO gateway_usage_project_recovery_state (id, version, done_through) VALUES (1, ${PROJECT_RECOVERY_VERSION}, NULL) ON CONFLICT (id) DO NOTHING`;
  const rows = (await tx`
    SELECT version, to_char(done_through, 'YYYY-MM-DD') AS cursor, resume_provider, resume_identity, resume_session, work_budget,
           to_char(sweep_day, 'YYYY-MM-DD') AS sweep_day, sweep_at
    FROM gateway_usage_project_recovery_state WHERE id = 1`) as Array<Record<string, unknown>>;
  const r = rows[0] ?? {};
  const resume = typeof r.resume_session === "string" && typeof r.resume_provider === "string" && typeof r.resume_identity === "string"
    ? ([r.resume_provider, r.resume_identity, r.resume_session] as [string, string, string]) : null;
  return {
    version: num(r.version), cursor: typeof r.cursor === "string" ? r.cursor : null, resume,
    budget: r.work_budget === null || r.work_budget === undefined ? null : num(r.work_budget),
    sweepDay: typeof r.sweep_day === "string" ? r.sweep_day : null, sweepAt: r.sweep_at ? new Date(r.sweep_at as string | Date) : null,
  };
}

/** Days of `[from, through)` that lie in a compressed TimescaleDB chunk. Such a day is read and counted but never changed (an update would decompress it). */
export async function compressedDays(tx: SQL, from: string, through: string): Promise<Set<string>> {
  const out = new Set<string>();
  {
    await guarded(tx, async (sp) => {
      const present = (await sp`SELECT to_regclass('timescaledb_information.chunks') IS NOT NULL AS ok`) as Array<{ ok: boolean }>;
      if (present[0]?.ok !== true) return;
      const rows = (await sp`
        SELECT to_char(c.range_start AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS s, to_char(c.range_end AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS e,
               (c.range_end AT TIME ZONE 'UTC')::time <> TIME '00:00' AS e_partial
        FROM timescaledb_information.chunks c
        WHERE c.is_compressed AND c.range_start < ${through}::date AND c.range_end > ${from}::date
          AND format('%I.%I', c.hypertable_schema, c.hypertable_name)::regclass = to_regclass('gateway_usage')`) as Array<{ s: string; e: string; e_partial: boolean }>;
      for (const r of rows) {
        // The chunk covers [s, e) (e exclusive, rounded up to a whole day when it ends inside one).
        const end = r.e_partial ? addDays(r.e, 1) : r.e;
        for (let d = r.s; d < end && d < through; d = addDays(d, 1)) if (d >= from) out.add(d);
      }
    });
  }
  return out;
}

function emptyEvidence(kind: string): SessionEvidence {
  return { kind, records: [], parents: [], transcripts: [], ledgerLabels: [] };
}

interface LoadedEvidence extends SessionEvidence { archived: boolean }

/**
 * The stored evidence of up to `EVIDENCE_BATCH` sessions of ONE provider and ONE identity. Every source is filtered by both: session files
 * by kind and by the identity derived from their place (the column is NULL in production), transcripts by tool and identity, parents by
 * the same two. This step reads no ledger rows.
 */
async function loadArchiveEvidence(tx: SQL, provider: string, identity: string, sessions: string[], previewNested = false, registry?: ClaudeConfigDirRegistry): Promise<Map<string, LoadedEvidence>> {
  const out = new Map<string, LoadedEvidence>(sessions.map((k) => [k, { ...emptyEvidence(provider), archived: false }]));
  // A session that stored evidence ties to several accounts gets no registry proof: present ownership cannot settle past conflict.
  const conflicted = provider === "claude" ? await loadConflictedClaudeSessions(tx, sessions, registry) : new Set<string>();
  const regFor = (session: string): ClaudeConfigDirRegistry | undefined => (conflicted.has(session) ? undefined : registry);
  const ownIdentity = (f: { session_ref?: string; identity: string | null; root: string | null; rel_path: string | null; pool: string | null }): boolean =>
    sessionFileMatchesIdentity({ kind: provider, identity: f.identity, root: f.root, relPath: f.rel_path, pool: f.pool }, identity, regFor(f.session_ref ?? ""));

  const allFiles = (await tx`
    SELECT f.id::text AS id, f.session_ref, f.parent_ref, f.project, f.cwd, f.root, f.rel_path, f.pool, f.identity
    FROM ais_session_file f WHERE f.kind = ${provider} AND f.session_ref = ANY(${sessions}::text[])`) as Array<{
    id: string; session_ref: string; parent_ref: string | null; project: string | null; cwd: string | null; root: string | null; rel_path: string | null; pool: string | null; identity: string | null;
  }>;
  const files = allFiles.filter(ownIdentity);
  const ids = files.map((f) => f.id);
  const paths = ids.length === 0 ? [] : ((await tx`
    SELECT file_id::text AS id, root, rel_path, pool FROM ais_session_path WHERE file_id = ANY(${ids}::bigint[])`) as Array<{ id: string; root: string | null; rel_path: string | null; pool: string | null }>);
  const pathsByFile = new Map<string, Array<{ root: string | null; relPath: string | null; pool: string | null }>>();
  for (const p of paths) {
    const list = pathsByFile.get(p.id) ?? [];
    list.push({ root: p.root, relPath: p.rel_path, pool: p.pool });
    pathsByFile.set(p.id, list);
  }
  const parentRefs = [...new Set(files.map((f) => f.parent_ref?.trim()).filter((v): v is string => typeof v === "string" && v !== ""))];
  if (provider === "claude") for (const ref of await loadConflictedClaudeSessions(tx, parentRefs, registry)) conflicted.add(ref);
  const parentRows = parentRefs.length === 0 ? [] : ((await tx`
    SELECT session_ref, project, cwd, root, rel_path, pool, identity FROM ais_session_file
    WHERE kind = ${provider} AND session_ref = ANY(${parentRefs}::text[])`) as Array<{
    session_ref: string; project: string | null; cwd: string | null; root: string | null; rel_path: string | null; pool: string | null; identity: string | null;
  }>).filter(ownIdentity);
  const parentsByRef = new Map<string, Array<{ project: string | null; cwd: string | null }>>();
  for (const p of parentRows) {
    const list = parentsByRef.get(p.session_ref) ?? [];
    list.push({ project: p.project, cwd: p.cwd });
    parentsByRef.set(p.session_ref, list);
  }
  for (const f of files) {
    const ev = out.get(f.session_ref);
    if (ev === undefined) continue;
    const primary = { root: f.root, relPath: f.rel_path, identity: f.identity, pool: f.pool };
    const paths = [primary, ...(pathsByFile.get(f.id) ?? [])].filter(path =>
      verifiedSessionFolder({ kind: provider, ...path }, identity, f.session_ref, previewNested, regFor(f.session_ref)) !== "_");
    const record: SessionRecordEvidence = { kind: provider, project: f.project, cwd: f.cwd, paths };
    (ev.records as SessionRecordEvidence[]).push(record);
    const ref = f.parent_ref?.trim();
    if (ref) (ev.parents as Array<{ project: string | null; cwd: string | null }>).push(...(parentsByRef.get(ref) ?? []));
  }
  const transcripts = (await tx`
    SELECT session_id, detected_project, project_key FROM ais_transcript_file
    WHERE tool = ${provider} AND identity = ${identity} AND session_id = ANY(${sessions}::text[])`) as Array<{
    session_id: string; detected_project: string | null; project_key: string | null;
  }>;
  for (const t of transcripts) {
    (out.get(t.session_id)?.transcripts as Array<{ detectedProject: string | null; projectKey: string | null }> | undefined)?.push({ detectedProject: t.detected_project, projectKey: t.project_key });
  }
  for (const ev of out.values()) ev.archived = ev.records.length > 0 || ev.transcripts.length > 0;
  return out;
}

/** A key can supply a missing session reference only with independent archive evidence for this account. */
export async function archivedCodexSessions(tx: SQL, identity: string, sessions: ReadonlySet<string>): Promise<Set<string>> {
  const refs = [...sessions];
  const archived = new Set<string>();
  for (let i = 0; i < refs.length; i += EVIDENCE_BATCH) {
    const evidence = await loadArchiveEvidence(tx, "codex", identity, refs.slice(i, i + EVIDENCE_BATCH));
    for (const [ref, ev] of evidence) if (ev.archived) archived.add(ref);
  }
  return archived;
}

export async function loadEvidence(tx: SQL, provider: string, identity: string, sessions: string[], day: string, previewNested = false, registry?: ClaudeConfigDirRegistry): Promise<Map<string, LoadedEvidence>> {
  const out = await loadArchiveEvidence(tx, provider, identity, sessions, previewNested, registry);
  // Live rows only, of this provider and identity, near the evaluated day. A live row is active and carries no historical key: an
  // inactive or historical-key row is a stored revision or import, even under a live app, and neither supplies nor contradicts evidence.
  const labels = (await tx`
    SELECT btrim(session_key) AS session_key, lower(btrim(project)) AS project FROM gateway_usage
    WHERE ts >= (${addDays(day, -LIVE_EVIDENCE_DAYS)}::date)::timestamp AT TIME ZONE 'UTC' AND ts < (${addDays(day, LIVE_EVIDENCE_DAYS + 1)}::date)::timestamp AT TIME ZONE 'UTC'
      AND provider = ${provider} AND identity = ${identity} AND app <> 'historical-ingest' AND historical_active AND historical_key IS NULL AND btrim(session_key) = ANY(${sessions}::text[])
      AND COALESCE(NULLIF(btrim(project), ''), '') <> ''
    GROUP BY 1, 2`) as Array<{ session_key: string; project: string }>;
  for (const l of labels) (out.get(l.session_key)?.ledgerLabels as string[] | undefined)?.push(l.project);
  return out;
}

/** One vote per format and archive boundary for each account-session-day, regardless of copies or generations. */
export function claudeFolderFormats(ev: SessionEvidence, known: string[]) {
  const keys = new Set<string>();
  const formats = new Set<"dash" | "absolute" | "other">();
  const roots = new Set<"config" | "projects" | "encoded">();
  for (const rec of ev.records) for (const path of rec.paths) {
    const key = deriveSessionProjectKey(rec.kind, path.relPath, path.root);
    if (key === "_") continue;
    keys.add(key);
    const native = nativeClaudeRoot(path.root);
    if (native?.dir) roots.add(native.key ? "encoded" : path.root!.replaceAll("\\", "/").replace(/\/+$/, "") === native.dir ? "config" : "projects");
  }
  for (const t of ev.transcripts) {
    const key = t.projectKey?.trim();
    if (key && key !== "_") keys.add(key);
  }
  let decodable = false;
  for (const key of keys) {
    formats.add(absolutePathFromProjectKey(key) ? "absolute" : /^-[a-z0-9._-]+$/iu.test(key) ? "dash" : "other");
    if (decodeProjectKey(key, known, { learned: false })) decodable = true;
  }
  return { roots, formats, decodable };
}

/** Stored decisions only. A decodable folder does not prove a recoverable ledger row. */
export async function readClaudeFolderDiagnostics(tx: SQL, registry: ClaudeConfigDirRegistry, cacheKey: object = tx) {
  const candidates = await tx`
    SELECT identity, session_key FROM gateway_usage_project_recovery_days
    WHERE provider = 'claude' AND category = 'folder_not_attributable'
    ORDER BY day, identity, session_key LIMIT ${EVIDENCE_BATCH + 1}` as Array<{ identity: string; session_key: string }>;
  const result = {
    scannedSessionDays: 0, truncated: candidates.length > EVIDENCE_BATCH,
    noVerifiedKey: 0, undecodable: 0, decodable: 0,
    noKeySources: { cwd: 0, project: 0, parent: 0, transcript: 0, none: 0 },
    formats: { dash: 0, absolute: 0, other: 0 }, nativeRoots: { config: 0, projects: 0, encoded: 0 },
  };
  if (!candidates.length) return result;
  const { known } = await loadProjectKnowledge(tx, { cacheKey });
  const groups = new Map<string, string[]>();
  for (const { identity, session_key } of candidates.slice(0, EVIDENCE_BATCH)) {
    if (!groups.has(identity)) {
      if (groups.size >= 8) { result.truncated = true; break; }
      groups.set(identity, []);
    }
    groups.get(identity)!.push(session_key);
  }
  for (const [identity, sessions] of groups) {
    const evidence = await loadArchiveEvidence(tx, "claude", identity, [...new Set(sessions)], false, registry);
    for (const sid of sessions) {
      const ev = evidence.get(sid)!;
      const { roots, formats, decodable } = claudeFolderFormats(ev, known);
      result.scannedSessionDays++;
      if (!formats.size) {
        result.noVerifiedKey++;
        // Count stored fields, even when the value cannot prove a label. Copies do not add votes.
        const cwd = ev.records.some(r => r.cwd?.trim());
        const project = ev.records.some(r => r.project?.trim());
        const parent = ev.parents.some(r => r.cwd?.trim() || r.project?.trim());
        const transcript = ev.transcripts.some(t => t.detectedProject?.trim());
        const sources = result.noKeySources;
        if (cwd) sources.cwd++;
        if (project) sources.project++;
        if (parent) sources.parent++;
        if (transcript) sources.transcript++;
        if (!cwd && !project && !parent && !transcript) sources.none++;
      } else if (decodable) result.decodable++;
      else result.undecodable++;
      for (const root of roots) result.nativeRoots[root]++;
      for (const format of formats) result.formats[format]++;
    }
  }
  return result;
}

/** Compare only unresolved Claude subagents. The recovery worker never enables this candidate rule. */
export async function previewNestedClaude(tx: SQL, registry?: ClaudeConfigDirRegistry) {
  const limit = 12;
  const candidates = await tx.unsafe(`
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day, d.identity, d.session_key
    FROM gateway_usage_project_recovery_days d
    WHERE d.provider = 'claude' AND d.session_key LIKE '%/%'
      AND d.category IN ('folder_not_attributable', 'no_folder_evidence', 'parent_uncorroborated')
      AND EXISTS (
        SELECT 1 FROM ais_session_file f
        LEFT JOIN ais_session_path p ON p.file_id = f.id
        WHERE f.kind = d.provider AND f.session_ref = d.session_key
          AND ((replace(f.rel_path, chr(92), '/') ~ '^[^/]+/subagents/.+/agent-[^/]+[.]jsonl$'
                AND replace(f.root, chr(92), '/') ~ '(^|/)claude/[^/]+([.]projects|/projects)/[^/]+/*$')
            OR (replace(p.rel_path, chr(92), '/') ~ '^[^/]+/subagents/.+/agent-[^/]+[.]jsonl$'
                AND replace(p.root, chr(92), '/') ~ '(^|/)claude/[^/]+([.]projects|/projects)/[^/]+/*$')))
    ORDER BY d.day, d.identity, d.session_key LIMIT ${limit + 1}`) as Array<{ day: string; identity: string; session_key: string }>;
  const result = { scannedSessionDays: 0, truncated: candidates.length > limit, newlyResolvedSessionDays: 0, conflicts: 0, rows: 0, tokens: 0, estCostUsd: 0 };
  if (!candidates.length) return result;
  const { known } = await loadProjectKnowledge(tx);
  for (const { day, identity, session_key: sid } of candidates.slice(0, limit)) {
    result.scannedSessionDays++;
    const evidence = (await loadEvidence(tx, "claude", identity, [sid], day, true, registry)).get(sid)!;
    const current = resolveSessionProject(evidence, known);
    const proposed = resolveSessionProject(evidence, known, true);
    if (proposed.category === "ambiguous_evidence" && current.category !== proposed.category) result.conflicts++;
    if (current.label || current.category === "ambiguous_evidence" || !proposed.label) continue;
    const [balance] = await tx.unsafe(`
      SELECT count(*) AS rows, sum(${tokensOf("g")}) AS tokens, sum(g.est_cost_usd) AS cost
      FROM gateway_usage g CROSS JOIN LATERAL (SELECT ${derivedKey("g")} AS rest) k
      LEFT JOIN ${PROV} p ON p.historical_key = g.historical_key AND p.ts = g.ts
      WHERE ${WINDOW} AND g.provider = 'claude' AND g.identity = $3 AND g.app = 'historical-ingest'
        AND ${provenSession("g")} = $4 AND ${blank("g")} AND ${billable("g")} AND ${eligibleProvenance("g", "p")}`,
      [day + "T00:00:00Z", addDays(day, 1) + "T00:00:00Z", identity, sid]);
    if (!num(balance.rows)) continue;
    result.newlyResolvedSessionDays++;
    result.rows += num(balance.rows);
    result.tokens += num(balance.tokens);
    result.estCostUsd += num(balance.cost);
  }
  return result;
}

interface Ctx {
  tx: SQL;
  /** True once this pass has finished one evidence batch: the time budget never stops a pass before it did any work. */
  worked: boolean;
  hook: ProjectRecoveryOptions["testHook"];
  known: string[];
  /** Fresh registry of this pass, or undefined when none is configured. Never held across passes. */
  registry?: ClaudeConfigDirRegistry;
  deadline: number;
  budget: number;
  compressed: Set<string>;
  progress: { current: { day: string; provider: string; identity: string; sessions: string[] } | null };
}
interface Totals { sessions: number; recovered: number; revised: number; minTs: string | null; codexChanged: boolean }
interface RecoveryWrites { rows: number; minTs: unknown; codexChanged: boolean }
const noteTs = (t: Totals, ts: unknown): void => {
  const iso = isoOf(ts);
  if (iso !== null && (t.minTs === null || iso < t.minTs)) t.minTs = iso;
};

const dayBounds = (day: string): [string, string] => [`${day}T00:00:00Z`, `${addDays(day, 1)}T00:00:00Z`];

/** Release ownership after an independent edit. An unpriced Codex edit also changes Bedrock evidence. */
async function retireStaleProvenance(tx: SQL, lo: string, hi: string): Promise<string | null> {
  const rows = (await tx.unsafe(
    `WITH stale AS (
       SELECT p.historical_key, p.ts, ${codexEvidence("g")} AS codex_evidence
       FROM ${PROV} p LEFT JOIN gateway_usage g ON g.historical_key = p.historical_key AND g.ts = p.ts AND ${TIME_WINDOW}
         AND g.app = 'historical-ingest'
       WHERE p.ts >= $1::timestamptz AND p.ts < $2::timestamptz AND g.historical_active IS NOT FALSE AND (
         (p.disposition = 'active' AND g.project IS DISTINCT FROM p.label) OR
         (p.disposition = 'retracted' AND (g.historical_key IS NULL OR NOT ${matchesRetraction("g", "p")})))),
     r AS (
       UPDATE ${PROV} p SET disposition = 'manual_override'
       FROM stale s WHERE p.historical_key = s.historical_key AND p.ts = s.ts
       RETURNING p.ts, s.codex_evidence)
     SELECT min(ts) FILTER (WHERE codex_evidence) AS min_ts FROM r`,
    [lo, hi])) as Array<{ min_ts: unknown }>;
  return isoOf(rows[0]?.min_ts);
}

/** The session-days of one day that the pass reads: sessions with blank billable rows and sessions that hold rows the pass wrote. */
async function readCandidates(tx: SQL, lo: string, hi: string, after: [string, string, string], limit: number): Promise<Array<{ provider: string; identity: string; session: string }>> {
  const rows = (await tx.unsafe(
    `SELECT provider, identity, sid FROM (
       SELECT g.provider, g.identity, ${provenSession("g")} AS sid
       FROM gateway_usage g CROSS JOIN LATERAL (SELECT ${derivedKey("g")} AS rest) k
       LEFT JOIN ${PROV} p ON p.historical_key = g.historical_key AND p.ts = g.ts
       WHERE g.app = 'historical-ingest' AND ${WINDOW} AND g.historical_key LIKE 'tr:%' AND ${blank("g")} AND ${billable("g")} AND ${eligibleProvenance("g", "p")}
       UNION
       SELECT p.provider, p.identity, p.session_key
       FROM ${PROV} p JOIN gateway_usage g ON g.historical_key = p.historical_key AND g.ts = p.ts
       WHERE p.ts >= $1::timestamptz AND p.ts < $2::timestamptz AND ${WINDOW} AND g.app = 'historical-ingest' AND p.disposition = 'active' AND g.project = p.label
     ) c
     WHERE sid IS NOT NULL AND (provider, identity, sid) > ($3::text, $4::text, $5::text)
       AND NOT EXISTS (
         SELECT 1 FROM gateway_usage_project_recovery_days d
         WHERE d.day = $1::date AND d.provider = c.provider AND d.identity = c.identity AND d.session_key = c.sid
           AND d.category = 'timed_out' AND d.evaluated_at > now() - ($7::int * interval '1 millisecond'))
     ORDER BY 1, 2, 3 LIMIT $6::int`,
    [lo, hi, after[0], after[1], after[2], limit, TIMED_OUT_COOLDOWN_MS])) as Array<{ provider: string; identity: string; sid: string }>;
  return rows.map((r) => ({ provider: r.provider, identity: r.identity, session: r.sid }));
}

/** Writes the label to the blank rows of the recovered sessions (one statement for the whole batch) and records each written row. */
async function applyRecovered(
  tx: SQL, lo: string, hi: string,
  list: Array<{ provider: string; identity: string; session: string; label: string; archived: boolean }>,
): Promise<RecoveryWrites> {
  if (list.length === 0) return { rows: 0, minTs: null, codexChanged: false };
  const out = (await tx.unsafe(
    `WITH v AS (SELECT * FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::boolean[]) AS x(provider, identity, sid, label, archived)),
     t AS MATERIALIZED (
       SELECT g.ts, g.historical_key, g.provider, g.identity, v.sid, v.label, g.project AS old_project, g.session_key AS old_key,
              ${blankSessionKey("g")} AS fill_key, COALESCE(${unknownPriorKey("p")}, false) AS unknown_key
       FROM gateway_usage g
       JOIN v ON v.provider = g.provider AND v.identity = g.identity
       CROSS JOIN LATERAL (SELECT ${derivedKey("g")} AS rest) k
       LEFT JOIN ${PROV} p ON p.historical_key = g.historical_key AND p.ts = g.ts
       WHERE g.app = 'historical-ingest' AND ${WINDOW} AND g.historical_key LIKE 'tr:%' AND ${blank("g")} AND ${billable("g")} AND ${eligibleProvenance("g", "p")}
         AND ${provenSession("g")} = v.sid
         AND (v.archived OR NOT COALESCE(${unknownPriorKey("p")}, false))
         AND (btrim(g.session_key) = v.sid OR (${blankSessionKey("g")} AND v.archived))),
     u AS (
       UPDATE gateway_usage g SET project = t.label, session_key = CASE WHEN t.fill_key THEN t.sid ELSE g.session_key END FROM t
       WHERE g.historical_key = t.historical_key AND g.ts = t.ts AND ${WINDOW} AND g.app = 'historical-ingest'
         AND g.project IS NOT DISTINCT FROM t.old_project AND g.session_key IS NOT DISTINCT FROM t.old_key
       RETURNING g.historical_key, g.ts, g.session_key, ${codexEvidence("g")} AS codex_evidence),
     i AS (
       INSERT INTO ${PROV} (historical_key, ts, provider, identity, session_key, label, previous_project, key_recovered, previous_session_key, previous_key_known, disposition, version, written_at, expected_session_key, expected_key_known)
       SELECT t.historical_key, t.ts, t.provider, t.identity, t.sid, t.label, t.old_project, t.fill_key OR t.unknown_key,
              CASE WHEN t.fill_key THEN t.old_key END, NOT t.unknown_key, 'active', $8::int, now(), u.session_key, true
       FROM t JOIN u ON u.historical_key = t.historical_key AND u.ts = t.ts
       ON CONFLICT (historical_key, ts) DO UPDATE SET provider = EXCLUDED.provider, identity = EXCLUDED.identity, session_key = EXCLUDED.session_key,
         label = EXCLUDED.label, previous_project = EXCLUDED.previous_project, key_recovered = EXCLUDED.key_recovered, previous_session_key = EXCLUDED.previous_session_key,
         previous_key_known = EXCLUDED.previous_key_known, disposition = EXCLUDED.disposition, version = EXCLUDED.version, written_at = EXCLUDED.written_at,
         expected_session_key = EXCLUDED.expected_session_key, expected_key_known = EXCLUDED.expected_key_known
       RETURNING ts)
     SELECT (SELECT count(*) FROM i)::int AS changed, min(ts) AS min_ts, bool_or(codex_evidence) AS codex_changed FROM u`,
    [lo, hi, list.map((l) => l.provider), list.map((l) => l.identity), list.map((l) => l.session), list.map((l) => l.label), list.map((l) => l.archived), PROJECT_RECOVERY_VERSION],
  )) as Array<{ changed: number; min_ts: unknown; codex_changed: boolean | null }>;
  return { rows: num(out[0]?.changed), minTs: out[0]?.min_ts ?? null, codexChanged: out[0]?.codex_changed === true };
}

/** Re-evaluates recovery-owned projects after all evidence reads succeed. A null verdict restores the previous project. */
async function reviseOwn(
  tx: SQL, lo: string, hi: string, list: Array<{ provider: string; identity: string; session: string; label: string | null; archived: boolean }>,
): Promise<RecoveryWrites> {
  if (list.length === 0) return { rows: 0, minTs: null, codexChanged: false };
  const out = (await tx.unsafe(
    `WITH v AS (SELECT * FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $8::boolean[]) AS x(provider, identity, sid, label, archived)),
     t AS MATERIALIZED (
       SELECT p.historical_key, p.ts, p.label AS old_label, p.previous_project, p.key_recovered, p.previous_session_key, p.previous_key_known,
              g.session_key AS current_key, ${keyChanged("g", "p")} AS manual_key,
              CASE WHEN NOT (${keyChanged("g", "p")}) AND (NOT p.key_recovered OR v.archived) THEN v.label END AS new_label
       FROM ${PROV} p JOIN v ON v.provider = p.provider AND v.identity = p.identity AND v.sid = p.session_key
       JOIN gateway_usage g ON g.historical_key = p.historical_key AND g.ts = p.ts
       WHERE p.ts >= $1::timestamptz AND p.ts < $2::timestamptz AND ${WINDOW} AND g.app = 'historical-ingest' AND p.disposition = 'active' AND g.project = p.label),
     u AS (
       UPDATE gateway_usage g SET project = CASE WHEN t.new_label IS NULL THEN t.previous_project ELSE t.new_label END,
              session_key = CASE WHEN t.new_label IS NULL AND t.key_recovered AND t.previous_key_known AND NOT t.manual_key
                                 THEN t.previous_session_key ELSE g.session_key END
       FROM t WHERE g.historical_key = t.historical_key AND g.ts = t.ts AND ${WINDOW} AND g.app = 'historical-ingest' AND g.project = t.old_label
         AND g.session_key IS NOT DISTINCT FROM t.current_key AND t.old_label IS DISTINCT FROM t.new_label
       RETURNING g.historical_key, g.ts, g.session_key, ${codexEvidence("g")} AS codex_evidence),
     r AS (
       UPDATE ${PROV} p SET label = COALESCE(t.new_label, p.label), version = $7::int, written_at = now(),
         expected_session_key = u.session_key, expected_key_known = true,
         disposition = CASE WHEN t.manual_key THEN 'manual_override' WHEN t.new_label IS NULL THEN 'retracted' ELSE 'active' END
       FROM t, u WHERE p.historical_key = t.historical_key AND p.ts = t.ts AND u.historical_key = t.historical_key AND u.ts = t.ts
       RETURNING 1)
     SELECT count(*)::int AS changed, min(ts) AS min_ts, bool_or(codex_evidence) AS codex_changed FROM u`,
    [lo, hi, list.map((l) => l.provider), list.map((l) => l.identity), list.map((l) => l.session), list.map((l) => l.label),
      PROJECT_RECOVERY_VERSION, list.map((l) => l.archived)],
  )) as Array<{ changed: number; min_ts: unknown; codex_changed: boolean | null }>;
  return { rows: num(out[0]?.changed), minTs: out[0]?.min_ts ?? null, codexChanged: out[0]?.codex_changed === true };
}

async function writeVerdicts(
  tx: SQL, day: string, list: Array<{ provider: string; identity: string; session: string; category: string; label: string | null; archived: boolean }>,
): Promise<void> {
  if (list.length === 0) return;
  await tx.unsafe(
    `INSERT INTO gateway_usage_project_recovery_days (day, provider, identity, session_key, category, label, archived, version, evaluated_at)
     SELECT $1::date, x.provider, x.identity, x.sid, x.category, x.label, x.archived, $7::int, now()
     FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $8::boolean[]) AS x(provider, identity, sid, category, label, archived)
     ON CONFLICT (day, provider, identity, session_key) DO UPDATE SET category = EXCLUDED.category, label = EXCLUDED.label, archived = EXCLUDED.archived,
       version = EXCLUDED.version, evaluated_at = EXCLUDED.evaluated_at`,
    [day, list.map((l) => l.provider), list.map((l) => l.identity), list.map((l) => l.session), list.map((l) => l.category), list.map((l) => l.label),
      PROJECT_RECOVERY_VERSION, list.map((l) => l.archived)]);
}

/**
 * Recomputes the statistics of one UTC day from the ledger and the stored decisions: every historical `tr:`/`hh:` row that is blank or has
 * recovery provenance, once, in one category. A day is replaced whole, so repeated reads never add up.
 */
export async function recomputeDayStats(tx: SQL, day: string, compressed: boolean): Promise<void> {
  const [lo, hi] = dayBounds(day);
  await tx`DELETE FROM gateway_usage_project_recovery_stats WHERE day = ${day}::date`;
  await tx.unsafe(
    `INSERT INTO gateway_usage_project_recovery_stats (day, provider, category, session_days, rows, unpriced_rows, nonbillable_rows, tokens, est_cost_usd)
     SELECT $3::date, provider, category, count(DISTINCT identity || E'\\x1f' || sid) FILTER (WHERE sid IS NOT NULL), count(*),
            count(*) FILTER (WHERE est_cost_usd IS NULL), count(*) FILTER (WHERE NOT bill), COALESCE(sum(tokens), 0), COALESCE(sum(est_cost_usd), 0)
     FROM (
       SELECT g.provider, g.identity, ${provenSession("g")} AS sid, g.est_cost_usd, ${tokensOf("g")} AS tokens, ${billable("g")} AS bill,
              CASE
                WHEN g.historical_key LIKE 'hh:%' THEN 'host_history_only'
                WHEN p.disposition = 'manual_override' THEN 'manual_override'
                WHEN ${unknownPriorKey("p")} THEN 'previous_key_unknown'
                WHEN p.disposition = 'active' AND g.project = p.label THEN 'recovered'
                WHEN NOT ${billable("g")} THEN 'nonbillable'
                WHEN $4::boolean THEN 'compressed_chunk'
                WHEN ${provenSession("g")} IS NULL AND ${blankSessionKey("g")} THEN 'no_session_key'
                WHEN ${provenSession("g")} IS NULL THEN 'unsupported_key'
                WHEN ${blankSessionKey("g")} AND NOT COALESCE(d.archived, false) AND d.category IS NOT NULL THEN 'no_session_key'
                WHEN d.category IS NULL OR d.category = 'recovered' THEN 'pending'
                ELSE d.category
              END AS category
       FROM gateway_usage g CROSS JOIN LATERAL (SELECT ${derivedKey("g")} AS rest) k
       LEFT JOIN ${PROV} p ON p.historical_key = g.historical_key AND p.ts = g.ts
       LEFT JOIN gateway_usage_project_recovery_days d
         ON d.day = $3::date AND d.provider = g.provider AND d.identity = g.identity AND d.session_key = ${provenSession("g")}
       WHERE g.app = 'historical-ingest' AND ${WINDOW} AND (g.historical_key LIKE 'tr:%' OR g.historical_key LIKE 'hh:%')
         AND (${blank("g")} OR p.historical_key IS NOT NULL)
     ) x GROUP BY provider, category`,
    [lo, hi, day, compressed]);
}

interface DayOutcome { done: boolean; last: [string, string, string] | null }

/** One day: reads up to `budget` session-days after `resume`, decides, applies and records them, then recomputes the day's statistics. */
async function evaluateDay(ctx: Ctx, day: string, resume: [string, string, string] | null, totals: Totals): Promise<DayOutcome> {
  const { tx } = ctx;
  const [lo, hi] = dayBounds(day);
  if (ctx.compressed.has(day)) {
    await recomputeDayStats(tx, day, true);
    return { done: true, last: null };
  }
  const manualCodexTs = await retireStaleProvenance(tx, lo, hi);
  if (manualCodexTs !== null) {
    noteTs(totals, manualCodexTs);
    totals.codexChanged = true;
  }
  const candidates = await readCandidates(tx, lo, hi, resume ?? ["", "", ""], ctx.budget + 1);
  const batch = candidates.slice(0, ctx.budget);
  let last: [string, string, string] | null = resume;
  let stoppedEarly = false;

  const groups = new Map<string, { provider: string; identity: string; sessions: string[] }>();
  for (const c of batch) {
    const key = `${c.provider}\0${c.identity}`;
    const g = groups.get(key) ?? { provider: c.provider, identity: c.identity, sessions: [] };
    g.sessions.push(c.session);
    groups.set(key, g);
  }
  outer: for (const g of groups.values()) {
    for (let i = 0; i < g.sessions.length; i += EVIDENCE_BATCH) {
      if (ctx.worked && Date.now() > ctx.deadline) { stoppedEarly = true; break outer; }
      const slice = g.sessions.slice(i, i + EVIDENCE_BATCH);
      ctx.progress.current = { day, provider: g.provider, identity: g.identity, sessions: slice };
      if (ctx.hook !== undefined) await ctx.hook(tx, { budget: ctx.budget, day });
      const evidence = await loadEvidence(tx, g.provider, g.identity, slice, day, false, ctx.registry);
      const apply: Array<{ provider: string; identity: string; session: string; label: string; archived: boolean }> = [];
      const verdicts: Array<{ provider: string; identity: string; session: string; category: string; label: string | null; archived: boolean }> = [];
      for (const session of slice) {
        const ev = evidence.get(session)!;
        const res = resolveSessionProject(ev, ctx.known);
        if (isRecovered(res.category) && res.label !== undefined) {
          apply.push({ provider: g.provider, identity: g.identity, session, label: res.label, archived: ev.archived });
        }
        verdicts.push({ provider: g.provider, identity: g.identity, session, category: res.category, label: res.label ?? null, archived: ev.archived });
      }
      // Own rows first (so a moved label is not caught by the blank-row write), then the blank rows.
      const revised = await reviseOwn(tx, lo, hi, verdicts);
      const recovered = await applyRecovered(tx, lo, hi, apply);
      totals.codexChanged ||= revised.codexChanged || recovered.codexChanged;
      await writeVerdicts(tx, day, verdicts);
      totals.sessions += slice.length;
      totals.revised += revised.rows;
      totals.recovered += recovered.rows;
      if (revised.rows > 0) noteTs(totals, revised.minTs);
      if (recovered.rows > 0) noteTs(totals, recovered.minTs);
      last = [g.provider, g.identity, slice[slice.length - 1]!];
      ctx.progress.current = null;
      ctx.worked = true;
    }
  }
  await recomputeDayStats(tx, day, false);
  const done = !stoppedEarly && candidates.length <= ctx.budget;
  return { done, last: done ? null : last };
}

interface RangeOutcome { next: string; resume: [string, string, string] | null; reachedThrough: boolean }

/** Days `[from, through)` in order, from `resume` inside `from`. Stops when the session budget or the time budget is spent. */
async function evaluateRange(ctx: Ctx, from: string, through: string, resume: [string, string, string] | null, totals: Totals): Promise<RangeOutcome> {
  const { tx } = ctx;
  const lo = `${from}T00:00:00Z`;
  const hi = `${through}T00:00:00Z`;
  const daysFound = (await tx.unsafe(
    `SELECT day FROM (
       SELECT ${dayExpr("g")} AS day FROM gateway_usage g
       WHERE g.app = 'historical-ingest' AND ${WINDOW} AND (g.historical_key LIKE 'tr:%' OR g.historical_key LIKE 'hh:%') AND ${blank("g")}
       GROUP BY 1
       UNION
       SELECT ${dayExpr("p")} FROM ${PROV} p WHERE p.ts >= $1::timestamptz AND p.ts < $2::timestamptz GROUP BY 1) d
     ORDER BY 1`, [lo, hi])) as Array<{ day: string }>;
  const days = daysFound.map((r) => r.day);
  // A day with nothing blank and nothing recovered has no rows in the statistics any more.
  await tx.unsafe(
    `DELETE FROM gateway_usage_project_recovery_stats WHERE day >= $1::date AND day < $2::date AND NOT (to_char(day, 'YYYY-MM-DD') = ANY($3::text[]))`,
    [from, through, days]);
  for (const day of days) {
    const resumeHere = day === from ? resume : null;
    if (ctx.budget <= 0 || (ctx.worked && Date.now() > ctx.deadline)) return { next: day, resume: resumeHere, reachedThrough: false };
    const before = totals.sessions;
    const outcome = await evaluateDay(ctx, day, resumeHere, totals);
    if (!outcome.done) return { next: day, resume: outcome.last, reachedThrough: false };
    ctx.budget -= Math.max(1, totals.sessions - before);
  }
  return { next: through, resume: null, reachedThrough: true };
}

const errCode = (err: unknown): string => String((err as { errno?: unknown; code?: unknown } | null)?.errno ?? (err as { code?: unknown } | null)?.code ?? "");

/**
 * One pass. A pass is bounded in sessions, days and time; everything runs in one transaction under the historical-ingest advisory lock;
 * `behind` says another call is due. A statement timeout rolls the pass back, halves the work size of the next one (down to one session)
 * and, at one session, marks that session-day `timed_out` and moves on, so a pass always makes progress.
 */
export async function recoverHistoricalProjects(sql: SQL, opts: ProjectRecoveryOptions = {}): Promise<ProjectRecoveryResult> {
  const progress: Ctx["progress"] = { current: null };
  const skipped: ProjectRecoveryResult = { skipped: true, behind: true, from: null, through: null, sessions: 0, rowsRecovered: 0, rowsRevised: 0, minTs: null };
  const attempts = Math.max(1, Math.trunc(opts.attempts ?? 3));
  // Read fresh on every call. An unavailable registry is not an empty one: a pass without it would retract proven labels.
  const state = await resolveClaudeRegistry(sql, opts.claudeRegistry);
  if (state.kind === "unavailable") return skipped;
  const registry = stateRegistry(state);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await runPass(sql, opts, progress, registry);
    } catch (err) {
      const code = errCode(err);
      if (code === "55P03") return skipped;
      if (code !== "57014") throw err;
      await reduceWork(sql, opts, progress.current);
      progress.current = null;
      if (attempt >= attempts) return { ...skipped, skipped: false, timedOut: true };
    }
  }
}

/** After a timeout: halve the work size; at one session, mark the session-day that timed out so the pass can move past it. */
async function reduceWork(sql: SQL, opts: ProjectRecoveryOptions, current: Ctx["progress"]["current"]): Promise<void> {
  await sql.begin(async (tx) => {
    await tx.unsafe("SET LOCAL statement_timeout = 30000");
    await tx.unsafe("SET LOCAL lock_timeout = 5000");
    await tx`SET LOCAL ais.project_recovery_protocol = '2'`;
    const state = await readState(tx);
    const max = Math.max(1, Math.trunc(opts.maxSessions ?? PROJECT_RECOVERY_MAX_SESSIONS));
    const budget = Math.min(max, state.budget ?? max);
    if (budget > 1 || current === null) {
      await tx`UPDATE gateway_usage_project_recovery_state SET work_budget = ${Math.max(1, Math.floor(budget / 2))}, updated_at = now() WHERE id = 1`;
      return;
    }
    // One session at a time still times out: record it. The candidate read leaves a timed-out session-day alone for TIMED_OUT_COOLDOWN_MS,
    // so the cursor moves on and the next pass reads the other sessions. After the cooldown it is tried again.
    const session = current.sessions[0]!;
    await writeVerdicts(tx, current.day, [{ provider: current.provider, identity: current.identity, session, category: "timed_out", label: null, archived: false }]);
  });
}

async function runPass(sql: SQL, opts: ProjectRecoveryOptions, progress: Ctx["progress"], registry?: ClaudeConfigDirRegistry): Promise<ProjectRecoveryResult> {
  const now = opts.now ?? new Date();
  const today = dayOf(now);
  const maxSessions = Math.max(1, Math.trunc(opts.maxSessions ?? PROJECT_RECOVERY_MAX_SESSIONS));
  const configuredDays = Math.max(1, Math.trunc(opts.windowDays ?? PROJECT_RECOVERY_WINDOW_DAYS));
  const maxTxMs = Math.max(1, Math.trunc(opts.maxTxMs ?? PROJECT_RECOVERY_MAX_TX_MS));
  const skipped: ProjectRecoveryResult = { skipped: true, behind: true, from: null, through: null, sessions: 0, rowsRecovered: 0, rowsRevised: 0, minTs: null };

  return await sql.begin(async (tx) => {
    const deadline = Date.now() + maxTxMs;
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(opts.statementTimeoutMs ?? 120_000)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(opts.lockTimeoutMs ?? 5_000)}`);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return skipped;

    await tx`SET LOCAL ais.project_recovery_protocol = '2'`;
    const state = await readState(tx);
    let budget = Math.min(maxSessions, state.budget ?? maxSessions);
    const days = Math.max(1, Math.min(configuredDays, budget));
    const totals: Totals = { sessions: 0, recovered: 0, revised: 0, minTs: null, codexChanged: false };

    const first = (await tx`
      SELECT min(ts) AS ts FROM gateway_usage WHERE historical_active AND app = 'historical-ingest' AND (historical_key LIKE 'tr:%' OR historical_key LIKE 'hh:%')`) as Array<{ ts: Date | string | null }>;
    const firstDay = first[0]?.ts ? dayOf(new Date(first[0].ts)) : null;
    if (firstDay === null) {
      await tx`UPDATE gateway_usage_project_recovery_state SET version = ${PROJECT_RECOVERY_VERSION}, done_through = ${addDays(today, 1)}::date, resume_provider = NULL, resume_identity = NULL, resume_session = NULL, updated_at = now() WHERE id = 1`;
      return { ...skipped, skipped: false, behind: false, through: today };
    }

    // A new version reads every day again.
    const stale = state.version !== PROJECT_RECOVERY_VERSION || state.cursor === null;
    let cursor = stale ? firstDay : state.cursor!;
    let resume = stale ? null : state.resume;
    // Caught up: read the trailing days again (rows that the ingest adds later), then one step of the background sweep (late evidence on old days).
    const idle = cursor > today;
    if (idle) { cursor = addDays(today, -TRAIL_DAYS); resume = null; }

    const ctx: Ctx = { tx, worked: false, hook: opts.testHook, known: [], deadline, budget, compressed: new Set(), progress, ...(registry ? { registry } : {}) };
    const loaded = await loadProjectKnowledge(tx, { cacheKey: sql });
    ctx.known = loaded.known;

    const through = addDays(cursor, days);
    const end = through > addDays(today, 1) ? addDays(today, 1) : through;
    ctx.compressed = await compressedDays(tx, cursor, end);
    const out = await evaluateRange(ctx, cursor, end, resume, totals);
    budget = ctx.budget;
    let nextCursor = out.next;
    let nextResume = out.resume;
    if (out.reachedThrough && nextCursor > today) { nextCursor = addDays(today, 1); nextResume = null; }

    // The sweep: while idle, and not too often, read one window of old days again.
    let sweepDay = state.sweepDay;
    let sweepAt = state.sweepAt;
    if (idle && out.reachedThrough && budget > 0 && Date.now() < deadline && (sweepAt === null || now.getTime() - sweepAt.getTime() >= SWEEP_INTERVAL_MS)) {
      const from = sweepDay !== null && sweepDay >= firstDay && sweepDay <= today ? sweepDay : firstDay;
      const sweepEnd = (() => { const e = addDays(from, days); return e > addDays(today, 1) ? addDays(today, 1) : e; })();
      ctx.compressed = await compressedDays(tx, from, sweepEnd);
      const swept = await evaluateRange(ctx, from, sweepEnd, null, totals);
      sweepDay = swept.reachedThrough ? (sweepEnd > today ? firstDay : sweepEnd) : swept.next;
      sweepAt = swept.reachedThrough ? now : sweepAt;
      budget = ctx.budget;
    }

    if (totals.minTs !== null) await rewindProjectsState(tx, totals.minTs);
    if (totals.codexChanged) {
      await fenceHistoricalPublication(tx);
      await tx`UPDATE gateway_usage_historical_history_state SET reconcile_version = 0 WHERE reconcile_version <> 0`;
    }
    // Work size: back up after a pass that stayed inside its bounds.
    const nextBudget = Math.min(maxSessions, Math.max(1, (state.budget ?? maxSessions) * 2));
    const behind = nextCursor <= today;
    await tx`
      UPDATE gateway_usage_project_recovery_state
      SET version = ${PROJECT_RECOVERY_VERSION}, done_through = ${nextCursor}::date,
          resume_provider = ${nextResume?.[0] ?? null}, resume_identity = ${nextResume?.[1] ?? null}, resume_session = ${nextResume?.[2] ?? null},
          work_budget = ${nextBudget}, sweep_day = ${sweepDay}::date, sweep_at = ${sweepAt}, updated_at = now()
      WHERE id = 1`;
    return { skipped: false, behind, from: cursor, through: end, sessions: totals.sessions, rowsRecovered: totals.recovered, rowsRevised: totals.revised, minTs: totals.minTs };
  });
}

export interface RollbackOptions {
  /** Inclusive UTC day range. Omitted: every day. */
  fromDay?: string;
  throughDay?: string;
  /** At most this many provenance rows per call (default 20,000). Call again while `more`. */
  limit?: number;
  statementTimeoutMs?: number;
}

/** Restore active project writes and any known original key that still belongs to recovery. Keep provenance and manual overrides. */
export async function rollbackRecoveredProjects(sql: SQL, opts: RollbackOptions = {}): Promise<{ reverted: number; skippedChanged: number; more: boolean; minTs: string | null }> {
  const limit = Math.max(1, Math.trunc(opts.limit ?? 20_000));
  const lo = `${opts.fromDay ?? "1970-01-01"}T00:00:00Z`;
  const hi = `${addDays(opts.throughDay ?? "2999-12-31", 1)}T00:00:00Z`;
  return await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(opts.statementTimeoutMs ?? 120_000)}`);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return { reverted: 0, skippedChanged: 0, more: true, minTs: null };
    await tx`SET LOCAL ais.project_recovery_protocol = '2'`;
    const out = (await tx.unsafe(
      `WITH t AS MATERIALIZED (
         SELECT p.historical_key, p.ts, p.label, p.previous_project, p.key_recovered, p.previous_session_key, p.previous_key_known,
                p.disposition, g.session_key AS current_key, ${keyChanged("g", "p")} AS manual_key,
                ${codexEvidence("g")} AS codex_evidence
         FROM ${PROV} p LEFT JOIN gateway_usage g ON g.historical_key = p.historical_key AND g.ts = p.ts AND ${TIME_WINDOW}
           AND g.app = 'historical-ingest'
         WHERE p.ts >= $1::timestamptz AND p.ts < $2::timestamptz AND g.historical_active IS NOT FALSE AND (
           p.disposition = 'active' OR
           (p.disposition = 'retracted' AND (g.historical_key IS NULL OR NOT ${matchesRetraction("g", "p")})))
         ORDER BY p.ts, p.historical_key LIMIT $3::int),
       u AS (
         UPDATE gateway_usage g SET project = t.previous_project,
                session_key = CASE WHEN t.key_recovered AND t.previous_key_known AND NOT t.manual_key
                                   THEN t.previous_session_key ELSE g.session_key END
         FROM t WHERE g.historical_key = t.historical_key AND g.ts = t.ts AND ${WINDOW}
           AND t.disposition = 'active' AND g.app = 'historical-ingest' AND g.project = t.label AND g.session_key IS NOT DISTINCT FROM t.current_key
         RETURNING g.historical_key, g.ts, g.session_key, ${codexEvidence("g")} AS codex_evidence),
       r AS (
         UPDATE ${PROV} p SET disposition = CASE WHEN t.manual_key OR u.historical_key IS NULL THEN 'manual_override' ELSE 'retracted' END,
           expected_session_key = CASE WHEN u.historical_key IS NOT NULL THEN u.session_key ELSE p.expected_session_key END,
           expected_key_known = u.historical_key IS NOT NULL OR p.expected_key_known
         FROM t LEFT JOIN u ON u.historical_key = t.historical_key AND u.ts = t.ts
         WHERE p.historical_key = t.historical_key AND p.ts = t.ts
         RETURNING p.ts, to_char(p.ts AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                   COALESCE(t.codex_evidence, false) OR COALESCE(u.codex_evidence, false) AS codex_evidence)
       SELECT (SELECT count(*) FROM t)::int AS taken, (SELECT count(*) FROM u)::int AS changed,
              LEAST((SELECT min(ts) FROM u), (SELECT min(ts) FROM r WHERE codex_evidence)) AS min_ts,
              (SELECT bool_or(codex_evidence) FROM r) AS codex_changed,
              (SELECT array_agg(DISTINCT day ORDER BY day) FROM r) AS days`,
      [lo, hi, limit])) as Array<{ taken: number; changed: number; min_ts: unknown; codex_changed: boolean | null; days: string[] | null }>;
    const r = out[0]!;
    const days = r.days ?? [];
    if (days.length > 0) {
      const compressed = await compressedDays(tx, days[0]!, addDays(days[days.length - 1]!, 1));
      for (const day of days) await recomputeDayStats(tx, day, compressed.has(day));
    }
    const minTs = isoOf(r.min_ts);
    if (minTs !== null) await rewindProjectsState(tx, minTs);
    if (r.codex_changed === true) {
      await fenceHistoricalPublication(tx);
      await tx`UPDATE gateway_usage_historical_history_state SET reconcile_version = 0 WHERE reconcile_version <> 0`;
    }
    return { reverted: num(r.changed), skippedChanged: num(r.taken) - num(r.changed), more: num(r.taken) >= limit, minTs };
  });
}

/** Aggregate recovery counts for the diagnostics. No session id, identity, folder or label. */
export async function readProjectRecoveryDiagnostics(tx: SQL): Promise<ProjectRecoveryDiagnostics> {
  const state = (await tx`SELECT version, to_char(done_through, 'YYYY-MM-DD') AS done_through FROM gateway_usage_project_recovery_state WHERE id = 1`) as Array<{ version: number; done_through: string | null }>;
  const rows = (await tx`
    SELECT to_char(day, 'YYYY-MM') AS month, provider, category, sum(session_days) AS session_days, sum(rows) AS rows, sum(unpriced_rows) AS unpriced_rows,
           sum(nonbillable_rows) AS nonbillable_rows, sum(tokens) AS tokens, sum(est_cost_usd) AS cost
    FROM gateway_usage_project_recovery_stats GROUP BY 1, 2, 3 ORDER BY 1 DESC, 2, 3`) as Array<Record<string, unknown>>;
  let compression: ProjectRecoveryDiagnostics["compression"] = null;
  {
    await guarded(tx, async (sp) => {
      const present = (await sp`SELECT to_regclass('timescaledb_information.chunks') IS NOT NULL AS ok`) as Array<{ ok: boolean }>;
      if (present[0]?.ok !== true) return;
      const hyper = (await sp`
        SELECT count(*) FILTER (WHERE c.is_compressed) AS compressed, count(*) AS chunks
        FROM timescaledb_information.chunks c
        WHERE format('%I.%I', c.hypertable_schema, c.hypertable_name)::regclass = to_regclass('gateway_usage')`) as Array<{ compressed: number | string; chunks: number | string }>;
      if (num(hyper[0]?.chunks) === 0) return;
      compression = { compressedChunks: num(hyper[0]?.compressed), policy: false };
    });
  }
  if (compression !== null) {
    const found: { policy: boolean } = { policy: false };
    await guarded(tx, async (sp) => {
      const policy = (await sp`
        SELECT count(*) AS n FROM timescaledb_information.jobs j
        WHERE j.proc_name = 'policy_compression' AND j.hypertable_name = 'gateway_usage'`) as Array<{ n: number | string }>;
      found.policy = num(policy[0]?.n) > 0;
    });
    compression = { ...(compression as { compressedChunks: number }), policy: found.policy };
  }
  let reconciliation: ProjectRecoveryDiagnostics["reconciliation"] = null;
  const through = state[0]?.done_through ?? null;
  if (through !== null && state[0]?.version === PROJECT_RECOVERY_VERSION) {
    await guarded(tx, async (sp) => {
      const live = (await sp.unsafe(
        `SELECT to_char(g.ts AT TIME ZONE 'UTC', 'YYYY-MM') AS month, count(*) AS rows, COALESCE(sum(${tokensOf("g")}), 0) AS tokens, COALESCE(sum(g.est_cost_usd), 0) AS cost
         FROM gateway_usage g LEFT JOIN ${PROV} p ON p.historical_key = g.historical_key AND p.ts = g.ts
         WHERE g.historical_active AND g.app = 'historical-ingest' AND (g.historical_key LIKE 'tr:%' OR g.historical_key LIKE 'hh:%')
           AND g.ts >= COALESCE((SELECT min(day) FROM gateway_usage_project_recovery_stats), $1::date)::timestamp AT TIME ZONE 'UTC'
           AND g.ts < $1::date::timestamp AT TIME ZONE 'UTC'
           AND (${blank("g")} OR p.historical_key IS NOT NULL)
         GROUP BY 1`, [through])) as Array<Record<string, unknown>>;
      const stats = (await sp.unsafe(
        `SELECT to_char(day, 'YYYY-MM') AS month, sum(rows) AS rows, sum(tokens) AS tokens, sum(est_cost_usd) AS cost
         FROM gateway_usage_project_recovery_stats WHERE day < $1::date GROUP BY 1`, [through])) as Array<Record<string, unknown>>;
      const months = new Map<string, { ledgerRows: number; statsRows: number; ledgerTokens: number; statsTokens: number; ledgerCostUsd: number; statsCostUsd: number }>();
      const slot = (m: string) => months.get(m) ?? (months.set(m, { ledgerRows: 0, statsRows: 0, ledgerTokens: 0, statsTokens: 0, ledgerCostUsd: 0, statsCostUsd: 0 }), months.get(m)!);
      for (const r of live) Object.assign(slot(String(r.month)), { ledgerRows: num(r.rows), ledgerTokens: num(r.tokens), ledgerCostUsd: num(r.cost) });
      for (const r of stats) Object.assign(slot(String(r.month)), { statsRows: num(r.rows), statsTokens: num(r.tokens), statsCostUsd: num(r.cost) });
      reconciliation = [...months].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([month, v]) => ({ month, ...v }));
    });
  }
  return {
    version: PROJECT_RECOVERY_VERSION,
    stateVersion: state[0]?.version ?? null,
    doneThrough: state[0]?.done_through ?? null,
    byMonthProviderCategory: rows.map((r) => ({
      month: String(r.month), provider: String(r.provider), category: String(r.category),
      sessionDays: num(r.session_days), rows: num(r.rows), unpricedRows: num(r.unpriced_rows), nonbillableRows: num(r.nonbillable_rows),
      tokens: num(r.tokens), estCostUsd: num(r.cost),
    })),
    compression,
    reconciliation,
  };
}

export type { RecoveryCategory };
