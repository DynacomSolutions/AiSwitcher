import type { SQL } from "bun";
import type { TranscriptRef } from "./classify.ts";

/**
 * The Postgres index of shipped transcripts (migration 0025_transcripts). The shipper is the only writer. The cursor of a
 * file (`shippedBytes`) moves forward only, by compare and set, so two shippers of one node never ship one range twice.
 */

export interface TranscriptFileRow extends TranscriptRef {
  id: number;
  node: string;
  generation: number;
  relPath: string;
  shippedBytes: number;
  headSha256: string | null;
  /** Length of the head that `headSha256` covers (at most 4096). */
  headLen: number;
  /** Hash and length of the last bytes of the last shipped part: the shipper reads them again before it appends. */
  tailSha256: string | null;
  tailLen: number;
  firstEventAtMs: number | null;
  lastEventAtMs: number | null;
  lastShippedAtMs: number | null;
  divergedAtMs: number | null;
  /** Lower-case `org/repo` detected from transcript contents when available (migration 0053). */
  detectedProject?: string | null;
  /** Schema version of metadata extraction last run on this file (migration 0055). */
  metadataVersion?: number;
}

export interface PartRecord {
  startOffset: number;
  endOffset: number;
  plainBytes: number;
  objectBytes: number;
  lines: number;
  /** SHA-256 of the plain bytes (checked after gunzip/decrypt). */
  sha256: string;
  /** SHA-256 of the stored object bytes (checked before gunzip/decrypt). */
  storedSha256: string;
  /** True when the object is age encrypted; false for plain `.jsonl.gz` / `.sqlite.gz` parts (default). */
  encrypted: boolean;
  tailSha256: string;
  tailLen: number;
  objectKey: string;
  firstEventAtMs: number | null;
  lastEventAtMs: number | null;
  /** Lower-case `org/repo` detected from this part's contents (persisted once on `ais_transcript_file`). */
  detectedProject?: string;
  /** Schema version of metadata extraction applied when shipping this part (migration 0055). */
  metadataVersion?: number;
}

export interface NodeProgress {
  filesTotal: number;
  filesShipped: number;
  bytesTotal: number;
  bytesShipped: number;
  filesDiverged: number;
  lastScanAtMs: number;
  /** True only after an uninterrupted scan of a non-empty root leaves no files pending. */
  complete: boolean;
}

export interface NodeStateRow extends NodeProgress {
  node: string;
  failures: number;
  lastError: string | null;
  lastErrorAtMs: number | null;
  lastShipAtMs: number | null;
  importStartedAtMs: number | null;
  importCompleteAtMs: number | null;
}

export interface TranscriptIndex {
  ping(): Promise<void>;
  /** The newest generation of every session of the node. */
  loadNode(node: string): Promise<TranscriptFileRow[]>;
  /** The row of the generation, created with a cursor of 0 when it does not exist. */
  openFile(node: string, ref: TranscriptRef, generation: number, relPath: string): Promise<TranscriptFileRow>;
  /**
   * Records one shipped part and moves the cursor from `part.startOffset` to `part.endOffset`. Returns false, changing
   * nothing, when the cursor is not at `part.startOffset` any more. `head` sets the head hash of a first part.
   */
  commitPart(fileId: number, part: PartRecord, head: { sha256: string; len: number } | null): Promise<boolean>;
  /** Backfills detected project and event timestamps on an already-shipped file without writing a new part. */
  updateFileMetadata?(
    fileId: number,
    meta: { firstEventAtMs: number | null; lastEventAtMs: number | null; detectedProject: string | null; metadataVersion: number },
  ): Promise<void>;
  markDiverged(fileId: number, reason: string): Promise<void>;
  /** Saves progress and preserves the first completion time. `failuresDelta` adds failures. `shippedNow` sets the last ship time. */
  saveNode(node: string, progress: NodeProgress, extra: { failuresDelta: number; lastError?: string; shippedNow: boolean }): Promise<void>;
}

const num = (v: unknown): number => Number(v);
const msOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : new Date(v as string | Date).getTime());

type Row = Record<string, unknown>;

function fileRow(r: Row): TranscriptFileRow {
  return {
    id: num(r.id),
    node: String(r.node),
    tool: String(r.tool),
    identity: String(r.identity),
    projectKey: String(r.project_key),
    sessionId: String(r.session_id),
    generation: num(r.generation),
    relPath: String(r.rel_path),
    shippedBytes: num(r.shipped_bytes),
    headSha256: r.head_sha256 === null || r.head_sha256 === undefined ? null : String(r.head_sha256),
    headLen: r.head_len === null || r.head_len === undefined ? 0 : num(r.head_len),
    tailSha256: r.tail_sha256 === null || r.tail_sha256 === undefined ? null : String(r.tail_sha256),
    tailLen: r.tail_len === null || r.tail_len === undefined ? 0 : num(r.tail_len),
    firstEventAtMs: msOrNull(r.first_event_at),
    lastEventAtMs: msOrNull(r.last_event_at),
    lastShippedAtMs: msOrNull(r.last_shipped_at),
    divergedAtMs: msOrNull(r.diverged_at),
    detectedProject: r.detected_project === null || r.detected_project === undefined ? null : String(r.detected_project),
    metadataVersion: r.metadata_version === null || r.metadata_version === undefined ? 0 : num(r.metadata_version),
  };
}

const FILE_COLUMNS = `f.id, f.node, f.tool, f.identity, f.project_key, f.session_id, f.generation, f.rel_path, f.shipped_bytes, f.head_sha256, f.head_len,
  f.first_event_at, f.last_event_at, f.last_shipped_at, f.diverged_at, f.detected_project, f.metadata_version`;

export class PgTranscriptIndex implements TranscriptIndex {
  constructor(private readonly sql: SQL) {}

  async ping(): Promise<void> {
    await this.sql`SELECT 1`;
  }

  async loadNode(node: string): Promise<TranscriptFileRow[]> {
    const rows = (await this.sql.unsafe(
      `SELECT ${FILE_COLUMNS}, p.tail_sha256, p.tail_len
         FROM (SELECT DISTINCT ON (tool, identity, project_key, session_id) *
                 FROM ais_transcript_file WHERE node = $1
                ORDER BY tool, identity, project_key, session_id, generation DESC) f
         LEFT JOIN LATERAL (SELECT tail_sha256, tail_len FROM ais_transcript_part
                             WHERE file_id = f.id AND end_offset = f.shipped_bytes LIMIT 1) p ON true`,
      [node],
    )) as Row[];
    return rows.map(fileRow);
  }

  async openFile(node: string, ref: TranscriptRef, generation: number, relPath: string): Promise<TranscriptFileRow> {
    const rows = (await this.sql.unsafe(
      `INSERT INTO ais_transcript_file (node, tool, identity, project_key, session_id, generation, rel_path)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (node, tool, identity, project_key, session_id, generation) DO UPDATE SET rel_path = EXCLUDED.rel_path
       RETURNING id`,
      [node, ref.tool, ref.identity, ref.projectKey, ref.sessionId, generation, relPath],
    )) as Row[];
    const id = num(rows[0]!.id);
    const full = (await this.sql.unsafe(
      `SELECT ${FILE_COLUMNS}, p.tail_sha256, p.tail_len
         FROM ais_transcript_file f
         LEFT JOIN LATERAL (SELECT tail_sha256, tail_len FROM ais_transcript_part
                             WHERE file_id = f.id AND end_offset = f.shipped_bytes LIMIT 1) p ON true
        WHERE f.id = $1`,
      [id],
    )) as Row[];
    return fileRow(full[0]!);
  }

  async commitPart(fileId: number, part: PartRecord, head: { sha256: string; len: number } | null): Promise<boolean> {
    return this.sql.begin(async (tx) => {
      const moved = (await tx.unsafe(
        `UPDATE ais_transcript_file
            SET shipped_bytes = $3,
                head_sha256 = COALESCE(head_sha256, $4),
                head_len = CASE WHEN head_sha256 IS NULL THEN $7::integer ELSE head_len END,
                first_event_at = CASE WHEN $5::double precision IS NULL THEN first_event_at
                                      ELSE LEAST(COALESCE(first_event_at, to_timestamp($5::double precision / 1000)), to_timestamp($5::double precision / 1000)) END,
                last_event_at = CASE WHEN $6::double precision IS NULL THEN last_event_at
                                     ELSE GREATEST(COALESCE(last_event_at, to_timestamp($6::double precision / 1000)), to_timestamp($6::double precision / 1000)) END,
                detected_project = COALESCE(detected_project, $8),
                metadata_version = GREATEST(metadata_version, COALESCE($9::integer, 0)),
                metadata_updated_at = CASE WHEN $8::text IS NOT NULL AND detected_project IS NULL THEN now() ELSE metadata_updated_at END,
                last_shipped_at = now()
          WHERE id = $1 AND shipped_bytes = $2
          RETURNING id`,
        [fileId, part.startOffset, part.endOffset, head?.sha256 ?? null, part.firstEventAtMs, part.lastEventAtMs, head?.len ?? null, part.detectedProject ?? null, part.metadataVersion ?? 0],
      )) as Row[];
      if (moved.length === 0) return false;
      await tx.unsafe(
        `INSERT INTO ais_transcript_part
           (file_id, start_offset, end_offset, plain_bytes, object_bytes, lines, sha256, tail_sha256, tail_len, object_key, first_event_at, last_event_at,
            stored_sha256, encrypted)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
                 CASE WHEN $11::double precision IS NULL THEN NULL ELSE to_timestamp($11::double precision / 1000) END,
                 CASE WHEN $12::double precision IS NULL THEN NULL ELSE to_timestamp($12::double precision / 1000) END,
                 $13, $14)`,
        [
          fileId,
          part.startOffset,
          part.endOffset,
          part.plainBytes,
          part.objectBytes,
          part.lines,
          part.sha256,
          part.tailSha256,
          part.tailLen,
          part.objectKey,
          part.firstEventAtMs,
          part.lastEventAtMs,
          part.storedSha256,
          part.encrypted,
        ],
      );
      return true;
    });
  }

  async updateFileMetadata(
    fileId: number,
    meta: { firstEventAtMs: number | null; lastEventAtMs: number | null; detectedProject: string | null; metadataVersion: number },
  ): Promise<void> {
    await this.sql.unsafe(
      `UPDATE ais_transcript_file
          SET first_event_at = CASE WHEN $2::double precision IS NULL THEN first_event_at
                                    ELSE LEAST(COALESCE(first_event_at, to_timestamp($2::double precision / 1000)), to_timestamp($2::double precision / 1000)) END,
              last_event_at = CASE WHEN $3::double precision IS NULL THEN last_event_at
                                   ELSE GREATEST(COALESCE(last_event_at, to_timestamp($3::double precision / 1000)), to_timestamp($3::double precision / 1000)) END,
              detected_project = COALESCE(detected_project, $4),
              metadata_version = GREATEST(metadata_version, $5::integer),
              metadata_updated_at = CASE
                WHEN ($4::text IS NOT NULL AND detected_project IS NULL)
                  OR ($2::double precision IS NOT NULL AND first_event_at IS NULL)
                  OR ($3::double precision IS NOT NULL AND last_event_at IS NULL)
                THEN now()
                ELSE metadata_updated_at
              END
        WHERE id = $1`,
      [fileId, meta.firstEventAtMs, meta.lastEventAtMs, meta.detectedProject, meta.metadataVersion],
    );
  }

  async markDiverged(fileId: number, reason: string): Promise<void> {
    await this.sql.unsafe(`UPDATE ais_transcript_file SET diverged_at = COALESCE(diverged_at, now()), divergence = $2 WHERE id = $1`, [fileId, reason.slice(0, 200)]);
  }

  async saveNode(node: string, p: NodeProgress, extra: { failuresDelta: number; lastError?: string; shippedNow: boolean }): Promise<void> {
    await this.sql.unsafe(
      `INSERT INTO ais_transcript_node
         (node, files_total, files_shipped, bytes_total, bytes_shipped, files_diverged, failures, last_error, last_error_at,
          last_ship_at, last_scan_at, import_started_at, import_complete_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8::text IS NULL THEN NULL ELSE now() END,
               CASE WHEN $9::boolean THEN now() ELSE NULL END, now(), now(), CASE WHEN $10::boolean THEN now() ELSE NULL END, now())
       ON CONFLICT (node) DO UPDATE SET
         files_total = EXCLUDED.files_total,
         files_shipped = EXCLUDED.files_shipped,
         bytes_total = EXCLUDED.bytes_total,
         bytes_shipped = EXCLUDED.bytes_shipped,
         files_diverged = EXCLUDED.files_diverged,
         failures = ais_transcript_node.failures + EXCLUDED.failures,
         last_error = COALESCE(EXCLUDED.last_error, ais_transcript_node.last_error),
         last_error_at = COALESCE(EXCLUDED.last_error_at, ais_transcript_node.last_error_at),
         last_ship_at = COALESCE(EXCLUDED.last_ship_at, ais_transcript_node.last_ship_at),
         last_scan_at = now(),
         import_complete_at = COALESCE(ais_transcript_node.import_complete_at, EXCLUDED.import_complete_at),
         updated_at = now()`,
      [node, p.filesTotal, p.filesShipped, p.bytesTotal, p.bytesShipped, p.filesDiverged, extra.failuresDelta, extra.lastError ?? null, extra.shippedNow, p.complete],
    );
  }
}

/** Reads of the console side: node state rows. */
export async function readNodeStates(sql: SQL): Promise<NodeStateRow[]> {
  const rows = (await sql.unsafe(`SELECT * FROM ais_transcript_node ORDER BY node`)) as Row[];
  return rows.map((r) => ({
    node: String(r.node),
    filesTotal: num(r.files_total),
    filesShipped: num(r.files_shipped),
    bytesTotal: num(r.bytes_total),
    bytesShipped: num(r.bytes_shipped),
    filesDiverged: num(r.files_diverged),
    failures: num(r.failures),
    lastError: r.last_error === null || r.last_error === undefined ? null : String(r.last_error),
    lastErrorAtMs: msOrNull(r.last_error_at),
    lastShipAtMs: msOrNull(r.last_ship_at),
    lastScanAtMs: msOrNull(r.last_scan_at) ?? 0,
    importStartedAtMs: msOrNull(r.import_started_at),
    importCompleteAtMs: msOrNull(r.import_complete_at),
    complete: r.import_complete_at !== null && r.import_complete_at !== undefined,
  }));
}
