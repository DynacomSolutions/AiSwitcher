import type { SQL } from "bun";
import { claudeTranscriptFromLines } from "../../cli/sessions/claude.ts";
import { codexTranscriptFromLines } from "../../cli/sessions/codex.ts";
import { linesOfText } from "../../cli/sessions/lines.ts";
import { clampTextWithFlag, DEFAULT_TAIL_TURNS, MAX_TAIL_TURNS } from "../../cli/sessions/shared.ts";
import type { SessionTool, TranscriptDto } from "../../cli/sessions/types.ts";
import { aggregateSessionProviders, type AggregatedSessionProviders, type ProviderSessionSummary } from "../../gateway/session-usage.ts";
import type { Identity } from "../../identities/types.ts";
import { classifyTranscript, isSqliteTranscript } from "../../gateway/transcripts/classify.ts";
import { readNodeStates, type NodeStateRow } from "../../gateway/transcripts/index-store.ts";
import type { ObjectStore } from "../../gateway/transcripts/object-store.ts";
import { MAX_PART_PLAIN_BYTES, MAX_PART_STORED_BYTES, openPart, SealError } from "../../gateway/transcripts/seal.ts";

/**
 * Console read side of the transcript archive (board row 23.451, release 2). It reads the Postgres index and the object
 * store only, never a local folder, and joins the sessions with the gateway ledger. Docs: `docs/API.md`, "Transcript archive".
 */

export interface ArchiveSessionRow {
  fileId: number;
  node: string;
  tool: string;
  identity: string;
  projectKey: string;
  sessionId: string;
  generation: number;
  relPath: string;
  shippedBytes: number;
  parts: number;
  firstEventAtMs: number | null;
  lastEventAtMs: number | null;
  lastShippedAtMs: number | null;
  /** Older generations of this session that a rewrite replaced. */
  divergedGenerations: number;
  /** Detected org/repo project label persisted on `ais_transcript_file`, if any. */
  detectedProject?: string | null;
  /** Parent session id from `ais_session_file.parent_ref` or `<parent>/<agent>` prefix. */
  parentSessionId?: string | null;
  /** Session title from `ais_session_file`, if available. */
  title?: string | null;
  /** Primary model name from `ais_session_file`, if available. */
  model?: string | null;
}

/** True when a transcript file/part is plain JSONL (not a SQLite snapshot or other binary format). */
export function isJsonlTranscriptFile(relPath: string, objectKey?: string): boolean {
  if (objectKey) {
    const lowerKey = objectKey.toLowerCase();
    if (lowerKey.endsWith(".sqlite.gz.age") || lowerKey.endsWith(".sqlite.gz")) return false;
  }
  const classified = classifyTranscript(relPath);
  if (classified && isSqliteTranscript(classified)) return false;
  const lowerRel = relPath.toLowerCase();
  if (lowerRel.endsWith(".db") || lowerRel.endsWith(".sqlite") || lowerRel.endsWith(".sqlite3") || lowerRel.endsWith(".vscdb")) return false;
  if (lowerRel.endsWith(".jsonl")) return true;
  if (objectKey) {
    const lowerKey = objectKey.toLowerCase();
    if (lowerKey.endsWith(".jsonl.gz.age") || lowerKey.endsWith(".jsonl.gz")) return true;
  }
  return false;
}

/** Resolves the parent session id from `ais_session_file.parent_ref`, falling back to `<parent>/<agent>` prefix. */
export function deriveParentSessionId(sessionId: string, parentRef: string | null | undefined): string | null {
  const trimmed = parentRef?.trim();
  if (trimmed) return trimmed;
  const slash = sessionId.indexOf("/");
  if (slash > 0) return sessionId.slice(0, slash);
  return null;
}

export interface ArchivePartRow {
  startOffset: number;
  endOffset: number;
  plainBytes: number;
  sha256: string;
  /** Hash of the stored (encrypted) object bytes; null for a part stored before encryption. */
  storedSha256: string | null;
  encrypted: boolean;
  /** Stored object size from the index row; the reader checks it against its cap before it fetches. */
  objectBytes: number;
  objectKey: string;
}

export interface LedgerSession {
  sessionKey: string;
  provider: string;
  app: string;
  activeIdentity: string;
  turns: number;
  tokens: number;
  /** ESTIMATE from the ledger, never a provider bill. */
  estCostUsd: number;
  firstTs: string;
  lastTs: string;
}

export interface ArchiveCursor {
  /** Sort timestamp in ms (`COALESCE(last_event_at, last_shipped_at)`), or null when both are null. */
  tsMs: number | null;
  /** Tie-breaker file id (`ais_transcript_file.id`). */
  fileId: number;
}

export function encodeArchiveCursor(cursor: ArchiveCursor): string {
  return Buffer.from(JSON.stringify({ tsMs: cursor.tsMs, fileId: cursor.fileId }), "utf8").toString("base64url");
}

export function decodeArchiveCursor(raw: string): ArchiveCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { tsMs?: unknown; fileId?: unknown };
    const tsMs = parsed.tsMs === null ? null : typeof parsed.tsMs === "number" && Number.isFinite(parsed.tsMs) ? parsed.tsMs : undefined;
    const fileId = typeof parsed.fileId === "number" && Number.isSafeInteger(parsed.fileId) && parsed.fileId >= 0 ? parsed.fileId : undefined;
    if (tsMs === undefined || fileId === undefined) return null;
    return { tsMs, fileId };
  } catch {
    return null;
  }
}

export interface ArchiveQuery {
  tool?: string;
  identity?: string;
  node?: string;
  detectedProject?: string;
  sinceMs?: number;
  limit: number;
  offset?: number;
  cursor?: ArchiveCursor;
}

/** What the reader needs from Postgres. A test gives a fake. */
export interface ArchiveReadStore {
  nodes(): Promise<NodeStateRow[]>;
  sessions(q: ArchiveQuery): Promise<ArchiveSessionRow[]>;
  /** The parts of one file generation, in byte order. */
  parts(fileId: number): Promise<ArchivePartRow[]>;
  /** One session row by its key, newest generation unless `generation` is set. */
  session(key: { node: string; tool: string; identity: string; projectKey: string; sessionId: string; generation?: number }): Promise<ArchiveSessionRow | undefined>;
  /** One session row by its `ais_transcript_file.id`. */
  sessionById(fileId: number): Promise<ArchiveSessionRow | undefined>;
  /** One part row and its parent file row by `ais_transcript_part.object_key`. */
  partByObjectKey(objectKey: string): Promise<{ file: ArchiveSessionRow; part: ArchivePartRow } | undefined>;
  /** One part row and its parent file row by `(file_id, start_offset)`. */
  partByFileOffset(fileId: number, startOffset: number): Promise<{ file: ArchiveSessionRow; part: ArchivePartRow } | undefined>;
  /** The newest copy of one session by tool, identity and session id, over every node and project (the console deep link has no node). */
  find(ref: { tool: string; identity: string; sessionId: string }): Promise<ArchiveSessionRow | undefined>;
  /** Ledger totals by client session id. Reads `gateway_usage` (a missing ledger gives an empty answer). */
  ledger(sessionKeys: string[], sinceMs: number): Promise<LedgerSession[]>;
}

type Row = Record<string, unknown>;
const num = (v: unknown): number => Number(v);
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const msOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : new Date(v as string | Date).getTime());

const SESSION_META_JOIN = `LEFT JOIN LATERAL (
    SELECT sf.parent_ref, sf.title, sf.model
      FROM ais_session_file sf
     WHERE sf.kind = f.tool AND sf.session_ref = f.session_id
     ORDER BY sf.generation DESC, sf.committed_bytes DESC, sf.updated_at DESC NULLS LAST, sf.id DESC
     LIMIT 1
  ) sf ON true`;

const SESSION_SELECT = `f.id, f.node, f.tool, f.identity, f.project_key, f.session_id, f.generation, f.rel_path, f.shipped_bytes,
  f.first_event_at, f.last_event_at, f.last_shipped_at, f.detected_project,
  sf.parent_ref, sf.title, sf.model,
  (SELECT count(*) FROM ais_transcript_part p WHERE p.file_id = f.id) AS parts,
  (SELECT count(*) FROM ais_transcript_file o WHERE o.node = f.node AND o.tool = f.tool AND o.identity = f.identity
     AND o.project_key = f.project_key AND o.session_id = f.session_id AND o.generation < f.generation) AS diverged_generations`;

const sessionRow = (r: Row): ArchiveSessionRow => {
  const sessionId = String(r.session_id);
  return {
    fileId: num(r.id),
    node: String(r.node),
    tool: String(r.tool),
    identity: String(r.identity),
    projectKey: String(r.project_key),
    sessionId,
    generation: num(r.generation),
    relPath: String(r.rel_path),
    shippedBytes: num(r.shipped_bytes),
    parts: num(r.parts),
    firstEventAtMs: msOrNull(r.first_event_at),
    lastEventAtMs: msOrNull(r.last_event_at),
    lastShippedAtMs: msOrNull(r.last_shipped_at),
    divergedGenerations: num(r.diverged_generations),
    detectedProject: strOrNull(r.detected_project),
    parentSessionId: deriveParentSessionId(sessionId, strOrNull(r.parent_ref)),
    title: strOrNull(r.title),
    model: strOrNull(r.model),
  };
};

const partRow = (r: Row): ArchivePartRow => ({
  startOffset: num(r.start_offset),
  endOffset: num(r.end_offset),
  plainBytes: num(r.plain_bytes),
  objectBytes: num(r.object_bytes),
  sha256: String(r.sha256),
  storedSha256: r.stored_sha256 === null || r.stored_sha256 === undefined ? null : String(r.stored_sha256),
  encrypted: r.encrypted === true,
  objectKey: String(r.object_key),
});

/** The longest one console read may run in Postgres. A pod route must answer in seconds, never wait on a slow query. */
export const ARCHIVE_STATEMENT_TIMEOUT_MS = 4_000;

export class PgArchiveReadStore implements ArchiveReadStore {
  constructor(private readonly sql: SQL, private readonly statementTimeoutMs = ARCHIVE_STATEMENT_TIMEOUT_MS) {}

  /** One read in a short transaction with `statement_timeout` set for it only (`SET LOCAL`), so a slow query ends in Postgres too. */
  protected async bounded<T>(fn: (sql: SQL) => Promise<T>): Promise<T> {
    return (await this.sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = ${Math.max(100, Math.floor(this.statementTimeoutMs))}`);
      return fn(tx as unknown as SQL);
    })) as T;
  }

  nodes(): Promise<NodeStateRow[]> {
    return this.bounded((sql) => readNodeStates(sql));
  }

  async sessions(q: ArchiveQuery): Promise<ArchiveSessionRow[]> {
    const offset = Math.max(0, Math.floor(q.offset ?? 0));
    const cursorTsMs = q.cursor ? q.cursor.tsMs : null;
    const cursorFileId = q.cursor ? q.cursor.fileId : null;
    const rows = (await this.bounded((sql) => sql.unsafe(
      `SELECT ${SESSION_SELECT}
         FROM (SELECT DISTINCT ON (node, tool, identity, project_key, session_id) *
                 FROM ais_transcript_file
                WHERE shipped_bytes > 0
                  AND ($1::text IS NULL OR tool = $1) AND ($2::text IS NULL OR identity = $2) AND ($3::text IS NULL OR node = $3)
                ORDER BY node, tool, identity, project_key, session_id, generation DESC) f
         ${SESSION_META_JOIN}
        WHERE ($4::double precision IS NULL OR COALESCE(f.last_event_at, f.last_shipped_at) >= to_timestamp($4::double precision / 1000))
          AND ($9::text IS NULL OR f.detected_project = $9)
          AND ($6::integer IS NULL
               OR ($5::double precision IS NULL AND COALESCE(f.last_event_at, f.last_shipped_at) IS NULL AND f.id < $6)
               OR ($5::double precision IS NOT NULL AND (
                     COALESCE(f.last_event_at, f.last_shipped_at) IS NULL
                     OR COALESCE(f.last_event_at, f.last_shipped_at) < to_timestamp($5::double precision / 1000)
                     OR (COALESCE(f.last_event_at, f.last_shipped_at) = to_timestamp($5::double precision / 1000) AND f.id < $6)
                  )))
        ORDER BY COALESCE(f.last_event_at, f.last_shipped_at) DESC NULLS LAST, f.id DESC
        LIMIT $7 OFFSET $8`,
      [q.tool ?? null, q.identity ?? null, q.node ?? null, q.sinceMs ?? null, cursorTsMs, cursorFileId, q.limit, offset, q.detectedProject ?? null],
    ))) as Row[];
    return rows.map(sessionRow);
  }

  async find(ref: { tool: string; identity: string; sessionId: string }): Promise<ArchiveSessionRow | undefined> {
    const rows = (await this.bounded((sql) => sql.unsafe(
      `SELECT ${SESSION_SELECT} FROM ais_transcript_file f
         ${SESSION_META_JOIN}
        WHERE f.tool = $1 AND f.identity = $2 AND f.session_id = $3 AND f.shipped_bytes > 0
        ORDER BY COALESCE(f.last_event_at, f.last_shipped_at) DESC NULLS LAST, f.generation DESC, f.id DESC LIMIT 1`,
      [ref.tool, ref.identity, ref.sessionId],
    ))) as Row[];
    return rows[0] ? sessionRow(rows[0]) : undefined;
  }

  async parts(fileId: number): Promise<ArchivePartRow[]> {
    const rows = (await this.bounded((sql) => sql.unsafe(`SELECT start_offset, end_offset, plain_bytes, object_bytes, sha256, stored_sha256, encrypted, object_key FROM ais_transcript_part WHERE file_id = $1 ORDER BY start_offset`, [fileId]))) as Row[];
    return rows.map(partRow);
  }

  async session(key: { node: string; tool: string; identity: string; projectKey: string; sessionId: string; generation?: number }): Promise<ArchiveSessionRow | undefined> {
    const rows = (await this.bounded((sql) => sql.unsafe(
      `SELECT ${SESSION_SELECT} FROM ais_transcript_file f
         ${SESSION_META_JOIN}
        WHERE f.node = $1 AND f.tool = $2 AND f.identity = $3 AND f.project_key = $4 AND f.session_id = $5
          AND ($6::integer IS NULL OR f.generation = $6)
        ORDER BY f.generation DESC LIMIT 1`,
      [key.node, key.tool, key.identity, key.projectKey, key.sessionId, key.generation ?? null],
    ))) as Row[];
    return rows[0] ? sessionRow(rows[0]) : undefined;
  }

  async sessionById(fileId: number): Promise<ArchiveSessionRow | undefined> {
    const rows = (await this.bounded((sql) => sql.unsafe(
      `SELECT ${SESSION_SELECT} FROM ais_transcript_file f
         ${SESSION_META_JOIN}
        WHERE f.id = $1
        LIMIT 1`,
      [fileId],
    ))) as Row[];
    return rows[0] ? sessionRow(rows[0]) : undefined;
  }

  async partByObjectKey(objectKey: string): Promise<{ file: ArchiveSessionRow; part: ArchivePartRow } | undefined> {
    const rows = (await this.bounded((sql) => sql.unsafe(
      `SELECT p.start_offset, p.end_offset, p.plain_bytes, p.object_bytes, p.sha256, p.stored_sha256, p.encrypted, p.object_key,
              ${SESSION_SELECT}
         FROM ais_transcript_part p
         JOIN ais_transcript_file f ON f.id = p.file_id
         ${SESSION_META_JOIN}
        WHERE p.object_key = $1
        LIMIT 1`,
      [objectKey],
    ))) as Row[];
    return rows[0] ? { file: sessionRow(rows[0]), part: partRow(rows[0]) } : undefined;
  }

  async partByFileOffset(fileId: number, startOffset: number): Promise<{ file: ArchiveSessionRow; part: ArchivePartRow } | undefined> {
    const rows = (await this.bounded((sql) => sql.unsafe(
      `SELECT p.start_offset, p.end_offset, p.plain_bytes, p.object_bytes, p.sha256, p.stored_sha256, p.encrypted, p.object_key,
              ${SESSION_SELECT}
         FROM ais_transcript_part p
         JOIN ais_transcript_file f ON f.id = p.file_id
         ${SESSION_META_JOIN}
        WHERE p.file_id = $1 AND p.start_offset = $2
        LIMIT 1`,
      [fileId, startOffset],
    ))) as Row[];
    return rows[0] ? { file: sessionRow(rows[0]), part: partRow(rows[0]) } : undefined;
  }

  async ledger(sessionKeys: string[], sinceMs: number): Promise<LedgerSession[]> {
    if (sessionKeys.length === 0) return [];
    // `ts` bounds the scan to the chunks that can hold the sessions. Only served requests with a session key count.
    const rows = (await this.bounded((sql) => sql.unsafe(
      `SELECT session_key, provider,
              (array_agg(app ORDER BY ts DESC))[1] AS app,
              (array_agg(identity ORDER BY ts DESC))[1] AS active_identity,
              count(*) AS turns,
              sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens) AS tokens,
              COALESCE(sum(est_cost_usd), 0) AS est_cost_usd,
              min(ts) AS first_ts, max(ts) AS last_ts
         FROM gateway_usage
        WHERE historical_active AND ts >= to_timestamp($2::double precision / 1000) AND session_key = ANY($1::text[]) AND status = 'ok'
        GROUP BY session_key, provider`,
      [sessionKeys, sinceMs],
    ))) as Row[];
    return rows.map((r) => ({
      sessionKey: String(r.session_key),
      provider: String(r.provider),
      app: String(r.app),
      activeIdentity: String(r.active_identity),
      turns: num(r.turns),
      tokens: num(r.tokens),
      estCostUsd: num(r.est_cost_usd),
      firstTs: new Date(r.first_ts as string | Date).toISOString(),
      lastTs: new Date(r.last_ts as string | Date).toISOString(),
    }));
  }
}

/** Exact session id for ledger joins: subagent/child suffixes are preserved so child and parent spend stay distinct. */
export const ledgerKeyOf = (sessionId: string): string => sessionId;

export class ArchiveReadError extends Error {
  constructor(
    readonly kind: "missing" | "integrity" | "store",
    message: string,
  ) {
    super(message);
    this.name = "ArchiveReadError";
  }
}

export class ArchiveFormatError extends Error {
  constructor(message = "not a jsonl transcript") {
    super(message);
    this.name = "ArchiveFormatError";
  }
}

export interface NodeProgressDto {
  node: string;
  filesTotal: number;
  filesShipped: number;
  bytesTotal: number;
  bytesShipped: number;
  filesDiverged: number;
  failures: number;
  lastShipAt: string | null;
  lastScanAt: string | null;
  lastError: string | null;
  importComplete: boolean;
  /** `import 120 of 4000 files` while the history import runs; null once it is complete. */
  importLabel: string | null;
}

export type ArchiveLedgerProviderDto = ProviderSessionSummary;

export type ArchiveLedgerDto = AggregatedSessionProviders & { estimate: true };

export interface ArchiveSessionDto {
  node: string;
  tool: string;
  identity: string;
  projectKey: string;
  sessionId: string;
  generation: number;
  bytes: number;
  parts: number;
  firstEventAt: string | null;
  lastEventAt: string | null;
  lastShippedAt: string | null;
  /** Older generations that a rewrite replaced (the file shrank or changed before the shipped offset). */
  divergedGenerations: number;
  detectedProject: string | null;
  parentSessionId: string | null;
  title: string | null;
  model: string | null;
  ledger: ArchiveLedgerDto | null;
}

export interface ArchiveTranscriptDto {
  transcript: TranscriptDto | { raw: string[]; session: { id: string; tool: string; identity: string }; truncated: boolean; clipped: boolean };
  archive: { node: string; generation: number; bytes: number; parts: number; windowStart: number; windowed: boolean; lastShippedAt: string | null; ledger: ArchiveSessionDto["ledger"] };
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export function nodeProgressDto(n: NodeStateRow): NodeProgressDto {
  return {
    node: n.node,
    filesTotal: n.filesTotal,
    filesShipped: n.filesShipped,
    bytesTotal: n.bytesTotal,
    bytesShipped: n.bytesShipped,
    filesDiverged: n.filesDiverged,
    failures: n.failures,
    lastShipAt: iso(n.lastShipAtMs),
    lastScanAt: n.lastScanAtMs ? iso(n.lastScanAtMs) : null,
    lastError: n.lastError,
    importComplete: n.importCompleteAtMs !== null,
    importLabel: n.importCompleteAtMs !== null ? null : `import ${n.filesShipped} of ${n.filesTotal} files`,
  };
}

export class TranscriptArchive {
  constructor(
    private readonly store: ArchiveReadStore,
    private readonly objects: ObjectStore,
    private readonly opts: { windowBytes: number; ageIdentity?: string; now?: () => number } = { windowBytes: 4 * 1024 * 1024 },
  ) {}

  async status(): Promise<NodeProgressDto[]> {
    return (await this.store.nodes()).map(nodeProgressDto);
  }

  /** Sessions of every node, newest first, with the ledger joined and full pagination metadata. */
  async sessions(q: ArchiveQuery): Promise<{
    sessions: ArchiveSessionDto[];
    nodes: NodeProgressDto[];
    hasMore: boolean;
    nextCursor: string | null;
    nextOffset: number | null;
  }> {
    const [rawRows, nodes] = await Promise.all([this.store.sessions({ ...q, limit: q.limit + 1 }), this.status()]);
    const hasMore = rawRows.length > q.limit;
    const rows = hasMore ? rawRows.slice(0, q.limit) : rawRows;
    const ledger = await this.ledgerFor(rows);
    const last = rows.at(-1);
    const nextCursor = hasMore && last ? encodeArchiveCursor({ tsMs: last.lastEventAtMs ?? last.lastShippedAtMs, fileId: last.fileId }) : null;
    const nextOffset = hasMore ? (q.offset ?? 0) + rows.length : null;
    return {
      sessions: rows.map((r) => this.dto(r, ledger.get(ledgerKeyOf(r.sessionId)) ?? null)),
      nodes,
      hasMore,
      nextCursor,
      nextOffset,
    };
  }

  private async ledgerFor(rows: ArchiveSessionRow[]): Promise<Map<string, ArchiveLedgerDto>> {
    const out = new Map<string, ArchiveLedgerDto>();
    if (rows.length === 0) return out;
    const oldest = Math.min(...rows.map((r) => r.firstEventAtMs ?? r.lastEventAtMs ?? r.lastShippedAtMs ?? Date.now()));
    const bySession = new Map<string, LedgerSession[]>();
    try {
      for (const l of await this.store.ledger([...new Set(rows.map((r) => ledgerKeyOf(r.sessionId)))], oldest - 86_400_000)) {
        const list = bySession.get(l.sessionKey);
        if (list) list.push(l);
        else bySession.set(l.sessionKey, [l]);
      }
    } catch {
      // The ledger is a join, not the source: the archive still answers without it.
    }
    for (const [sessionKey, entries] of bySession) {
      const aggregated = aggregateSessionProviders(entries);
      if (aggregated) out.set(sessionKey, { ...aggregated, estimate: true });
    }
    return out;
  }

  private dto(r: ArchiveSessionRow, l: ArchiveLedgerDto | null): ArchiveSessionDto {
    return {
      node: r.node,
      tool: r.tool,
      identity: r.identity,
      projectKey: r.projectKey,
      sessionId: r.sessionId,
      generation: r.generation,
      bytes: r.shippedBytes,
      parts: r.parts,
      firstEventAt: iso(r.firstEventAtMs),
      lastEventAt: iso(r.lastEventAtMs),
      lastShippedAt: iso(r.lastShippedAtMs),
      divergedGenerations: r.divergedGenerations,
      detectedProject: r.detectedProject ?? null,
      parentSessionId: deriveParentSessionId(r.sessionId, r.parentSessionId),
      title: r.title ?? null,
      model: r.model ?? null,
      ledger: l,
    };
  }

  /** One session found by tool, identity and session id (the Sessions deep link names no node). */
  async transcriptByRef(ref: { tool: string; identity: string; sessionId: string; tail?: number; maxLineChars?: number }, opts: { signal?: AbortSignal } = {}): Promise<ArchiveTranscriptDto | undefined> {
    const row = await this.store.find(ref);
    if (!row) return undefined;
    return this.transcript(
      {
        node: row.node,
        tool: row.tool,
        identity: row.identity,
        projectKey: row.projectKey,
        sessionId: row.sessionId,
        generation: row.generation,
        ...(ref.tail !== undefined ? { tail: ref.tail } : {}),
        ...(ref.maxLineChars !== undefined ? { maxLineChars: ref.maxLineChars } : {}),
      },
      opts,
    );
  }

  /** Fetches one part from the object store, verifies its caps, hashes, decrypts and gunzips it. */
  private async fetchAndOpenPart(p: ArchivePartRow, signal?: AbortSignal): Promise<Uint8Array> {
    if (p.plainBytes > MAX_PART_PLAIN_BYTES || p.objectBytes > MAX_PART_STORED_BYTES) {
      throw new ArchiveReadError("integrity", `a part is over the read limit (${p.startOffset}-${p.endOffset})`);
    }
    signal?.throwIfAborted();
    let stored: Uint8Array | undefined;
    try {
      stored = await this.objects.get(p.objectKey, { ...(signal ? { signal } : {}) });
      signal?.throwIfAborted();
    } catch {
      throw new ArchiveReadError("store", "the object store did not answer");
    }
    if (!stored) throw new ArchiveReadError("missing", `a part object is missing (${p.startOffset}-${p.endOffset})`);
    try {
      return await openPart(stored, p, this.opts.ageIdentity);
    } catch (err) {
      const kind = err instanceof SealError ? err.kind : "integrity";
      if (err instanceof SealError && kind === "decrypt" && err.message.includes("AIS_TRANSCRIPT_AGE_IDENTITY")) {
        throw new ArchiveReadError("integrity", `a part requires AIS_TRANSCRIPT_AGE_IDENTITY (${p.startOffset}-${p.endOffset})`);
      }
      const what = kind === "decrypt" ? "could not be decrypted" : kind === "too_large" ? "is over the read limit" : "failed its checksum";
      throw new ArchiveReadError("integrity", `a part ${what} (${p.startOffset}-${p.endOffset})`);
    }
  }

  /** Decrypts and returns the raw plain JSONL bytes of one archived part. */
  async rawPart(
    lookup: { objectKey: string } | { fileId: number; startOffset: number },
    opts: { signal?: AbortSignal } = {},
  ): Promise<Uint8Array | undefined> {
    const found = "objectKey" in lookup
      ? await this.store.partByObjectKey(lookup.objectKey)
      : await this.store.partByFileOffset(lookup.fileId, lookup.startOffset);
    if (!found) return undefined;
    if (!isJsonlTranscriptFile(found.file.relPath, found.part.objectKey)) {
      throw new ArchiveFormatError("not a jsonl transcript");
    }
    return this.fetchAndOpenPart(found.part, opts.signal);
  }

  /**
   * Validates the metadata and parts of one archived JSONL session and returns a `ReadableStream` that fetches, decrypts
   * and enqueues one part at a time in `start_offset` order without buffering the whole session in memory.
   */
  async rawStream(
    lookup: { fileId: number } | { node: string; tool: string; identity: string; projectKey: string; sessionId: string; generation?: number },
    opts: { streamSignal?: AbortSignal } = {},
  ): Promise<ReadableStream<Uint8Array> | undefined> {
    const row = "fileId" in lookup ? await this.store.sessionById(lookup.fileId) : await this.store.session(lookup);
    if (!row) return undefined;
    if (!isJsonlTranscriptFile(row.relPath)) {
      throw new ArchiveFormatError("not a jsonl transcript");
    }
    const all = await this.store.parts(row.fileId);
    if (all.length === 0) return undefined;
    let at = 0;
    for (const p of all) {
      if (p.startOffset !== at) throw new ArchiveReadError("integrity", "the index has a gap in the parts of this session");
      at = p.endOffset;
      if (!isJsonlTranscriptFile(row.relPath, p.objectKey)) throw new ArchiveFormatError("not a jsonl transcript");
      if (p.plainBytes > MAX_PART_PLAIN_BYTES || p.objectBytes > MAX_PART_STORED_BYTES) {
        throw new ArchiveReadError("integrity", `a part is over the read limit (${p.startOffset}-${p.endOffset})`);
      }
    }
    if (at !== row.shippedBytes) throw new ArchiveReadError("integrity", "the parts do not reach the shipped size");

    const streamAbort = new AbortController();
    const onExternalAbort = (): void => streamAbort.abort();
    if (opts.streamSignal) {
      if (opts.streamSignal.aborted) streamAbort.abort();
      else opts.streamSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const cleanup = (): void => {
      if (opts.streamSignal) opts.streamSignal.removeEventListener("abort", onExternalAbort);
    };

    let index = 0;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (index >= all.length) {
          cleanup();
          controller.close();
          return;
        }
        const p = all[index++]!;
        try {
          const plain = await this.fetchAndOpenPart(p, streamAbort.signal);
          controller.enqueue(plain);
          if (index >= all.length) {
            cleanup();
            controller.close();
          }
        } catch (err) {
          cleanup();
          controller.error(err);
        }
      },
      cancel: () => {
        cleanup();
        streamAbort.abort();
      },
    });
  }

  /**
   * One session's transcript. Reads the last parts that cover the window, checks each (length and SHA-256 against the index
   * row), joins them and gives the lines to the same normalisers as the file reader (Claude and Codex). Other tools return
   * raw lines. A part that fails a check throws: the page shows an error and never wrong text.
   */
  async transcript(key: { node: string; tool: string; identity: string; projectKey: string; sessionId: string; generation?: number; tail?: number; maxLineChars?: number }, opts: { signal?: AbortSignal } = {}): Promise<ArchiveTranscriptDto | undefined> {
    const row = await this.store.session(key);
    if (!row) return undefined;
    const all = await this.store.parts(row.fileId);
    if (all.length === 0) return undefined;
    let at = 0;
    for (const p of all) {
      if (p.startOffset !== at) throw new ArchiveReadError("integrity", "the index has a gap in the parts of this session");
      at = p.endOffset;
    }
    if (at !== row.shippedBytes) throw new ArchiveReadError("integrity", "the parts do not reach the shipped size");
    // The last parts that fill the window.
    let from = all.length;
    let bytes = 0;
    while (from > 0 && bytes < this.opts.windowBytes) {
      from -= 1;
      bytes += all[from]!.plainBytes;
    }
    const chosen = all.slice(from);
    // Cap before any fetch: a row above the caps is refused, never downloaded or decoded (a part is at most 32 MiB plain).
    for (const p of chosen) {
      if (p.plainBytes > MAX_PART_PLAIN_BYTES || p.objectBytes > MAX_PART_STORED_BYTES) throw new ArchiveReadError("integrity", `a part is over the read limit (${p.startOffset}-${p.endOffset})`);
    }
    const texts: string[] = [];
    for (const p of chosen) {
      const plain = await this.fetchAndOpenPart(p, opts.signal);
      texts.push(new TextDecoder().decode(plain));
    }
    const windowStart = chosen[0]!.startOffset;
    const windowed = windowStart > 0;
    const lines = [...linesOfText(texts.join(""))];
    // A window that starts inside the file may start inside a line.
    if (windowed && lines.length > 0) lines.shift();
    const ledger = (await this.ledgerFor([row])).get(ledgerKeyOf(row.sessionId)) ?? null;
    const archive = { node: row.node, generation: row.generation, bytes: row.shippedBytes, parts: all.length, windowStart, windowed, lastShippedAt: iso(row.lastShippedAtMs), ledger: this.dto(row, ledger).ledger };
    const tail = Math.min(Math.max(1, key.tail ?? DEFAULT_TAIL_TURNS), MAX_TAIL_TURNS);
    const identity = { name: row.identity } as Identity;
    const mtime = async (): Promise<number | undefined> => row.lastEventAtMs ?? row.lastShippedAtMs ?? undefined;
    if (row.tool === "claude" || row.tool === "codex") {
      const read = row.tool === "claude" ? claudeTranscriptFromLines : codexTranscriptFromLines;
      const dto = await read(identity, row.sessionId, lines, mtime, { tail });
      if (windowed) dto.truncated = true;
      return { transcript: dto, archive };
    }
    const tailLines = lines.slice(-tail);
    let clipped = false;
    const raw =
      key.maxLineChars !== undefined
        ? tailLines.map((l) => {
            const clamped = clampTextWithFlag(l, key.maxLineChars);
            if (clamped.clipped) clipped = true;
            return clamped.text;
          })
        : tailLines;
    return {
      transcript: {
        raw,
        session: { id: row.sessionId, tool: row.tool as SessionTool, identity: row.identity },
        truncated: windowed || lines.length > raw.length || clipped,
        clipped,
      },
      archive,
    };
  }
}
