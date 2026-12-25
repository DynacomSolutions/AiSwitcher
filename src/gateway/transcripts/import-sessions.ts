import type { SQL } from "bun";
import { randomBytes } from "node:crypto";
import { decodePartBytes, type PartSource } from "../sessions/part-reader.ts";
import { partObjectKey, type TranscriptRef } from "./classify.ts";
import type { PartRecord, TranscriptIndex } from "./index-store.ts";
import type { ObjectStore } from "./object-store.ts";
import { sealPart, sha256Hex } from "./seal.ts";
import { detectProjectFromTranscriptBytes, eventTimesOfBytes, safeError, TRANSCRIPT_METADATA_VERSION } from "./shipper.ts";

/**
 * One-time idempotent, non-destructive importer from `backup-client` (`ais_session_file` / `ais_session_part` +
 * `agent-sessions` HoardDB objects) into the unified AIS transcript archive (`ais_transcript_file` /
 * `ais_transcript_part` + `ais-agent-transcripts` HoardDB objects).
 *
 * Invariants:
 * - Never modifies or deletes any row in `ais_session_*` or any object in either bucket.
 * - Deduplicates strictly by `(tool/kind, sessionRef, startOffset, plainSha256)`.
 * - Re-running after a full or partial import is strictly idempotent (`imported === 0`).
 */

const HEAD_BYTES = 4096;

export interface BackupSessionPart {
  startOffset: number;
  endOffset: number;
  lines: number;
  plainBytes: number;
  objectBytes: number;
  plainSha256: string;
  objectKey: string;
}

export interface BackupSessionFile {
  id: number;
  node: string;
  root: string;
  relPath: string;
  generation: number;
  kind: string;
  identity: string | null;
  project: string | null;
  sessionRef: string;
  committedBytes: number;
  headSha256: string;
  startedAtMs: number | null;
  updatedAtMs: number | null;
  parts: BackupSessionPart[];
}

export interface ExistingTranscriptPart {
  startOffset: number;
  endOffset: number;
  plainBytes: number;
  sha256: string;
}

export interface ExistingTranscriptFile {
  id: number;
  node: string;
  tool: string;
  identity: string;
  projectKey: string;
  sessionId: string;
  generation: number;
  shippedBytes: number;
  headSha256: string | null;
  parts: ExistingTranscriptPart[];
}

/** Read-only source over `ais_session_*` and `ais_transcript_*` for deduplicated import. */
export interface SessionImportSource {
  /** Newest generation of every `(kind, session_ref)` in `ais_session_file` with its ordered parts. */
  listSessionFiles(): Promise<BackupSessionFile[]>;
  /** Existing `ais_transcript_file` generations and parts for `(tool, sessionId)` across all nodes. */
  findExistingTranscriptFiles(tool: string, sessionId: string): Promise<ExistingTranscriptFile[]>;
}

export interface ImportBackupSessionsOptions {
  source: SessionImportSource;
  /** Read-only source for `agent-sessions` encrypted part objects. */
  sessionObjects: PartSource;
  /** Age secret key that decrypts `agent-sessions` objects. Never logged. */
  sessionAgeIdentity: string;
  /** Target transcript Postgres index (`ais_transcript_*`). */
  transcriptIndex: TranscriptIndex;
  /** Target transcript object store (`ais-agent-transcripts`). */
  transcriptStore: ObjectStore;
  /** Optional public age recipient (`age1...`) for encrypting imported transcript parts. Undefined stores plain `.jsonl.gz`. */
  transcriptRecipient?: string;
  /** When true, scans and reports exact counts without writing to object storage or Postgres. */
  dryRun?: boolean;
  log?: (message: string) => void;
}

export interface ImportBackupSessionsResult {
  dryRun: boolean;
  scanned: number;
  imported: number;
  deduped: number;
  skipped: number;
  partsScanned: number;
  partsImported: number;
  partsDeduped: number;
  bytesImported: number;
  errors: number;
}

type Row = Record<string, unknown>;
const num = (v: unknown): number => Number(v);
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const msOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : new Date(v as string | Date).getTime());

/** Postgres implementation of `SessionImportSource`. Strictly read-only on `ais_session_*`. */
export class PgSessionImportSource implements SessionImportSource {
  constructor(private readonly sql: SQL) {}

  async listSessionFiles(): Promise<BackupSessionFile[]> {
    const fileRows = (await this.sql.unsafe(
      `SELECT DISTINCT ON (kind, session_ref)
              id, node, root, rel_path, generation, kind, identity, project, session_ref,
              committed_bytes, head_sha256, started_at, updated_at
         FROM ais_session_file
        ORDER BY kind, session_ref, generation DESC, committed_bytes DESC, id DESC`,
    )) as Row[];
    const out: BackupSessionFile[] = [];
    for (const r of fileRows) {
      const id = num(r.id);
      const partRows = (await this.sql.unsafe(
        `SELECT start_offset, end_offset, lines, plain_bytes, object_bytes, plain_sha256, object_key
           FROM ais_session_part
          WHERE file_id = $1
          ORDER BY start_offset`,
        [id],
      )) as Row[];
      out.push({
        id,
        node: String(r.node),
        root: String(r.root),
        relPath: String(r.rel_path),
        generation: num(r.generation),
        kind: String(r.kind),
        identity: strOrNull(r.identity),
        project: strOrNull(r.project),
        sessionRef: String(r.session_ref),
        committedBytes: num(r.committed_bytes),
        headSha256: String(r.head_sha256),
        startedAtMs: msOrNull(r.started_at),
        updatedAtMs: msOrNull(r.updated_at),
        parts: partRows.map((p) => ({
          startOffset: num(p.start_offset),
          endOffset: num(p.end_offset),
          lines: num(p.lines),
          plainBytes: num(p.plain_bytes),
          objectBytes: num(p.object_bytes),
          plainSha256: String(p.plain_sha256),
          objectKey: String(p.object_key),
        })),
      });
    }
    return out;
  }

  async findExistingTranscriptFiles(tool: string, sessionId: string): Promise<ExistingTranscriptFile[]> {
    const fileRows = (await this.sql.unsafe(
      `SELECT id, node, tool, identity, project_key, session_id, generation, shipped_bytes, head_sha256
         FROM ais_transcript_file
        WHERE tool = $1 AND session_id = $2
        ORDER BY generation DESC, id DESC`,
      [tool, sessionId],
    )) as Row[];
    const out: ExistingTranscriptFile[] = [];
    for (const r of fileRows) {
      const id = num(r.id);
      const partRows = (await this.sql.unsafe(
        `SELECT start_offset, end_offset, plain_bytes, sha256
           FROM ais_transcript_part
          WHERE file_id = $1
          ORDER BY start_offset`,
        [id],
      )) as Row[];
      out.push({
        id,
        node: String(r.node),
        tool: String(r.tool),
        identity: String(r.identity),
        projectKey: String(r.project_key),
        sessionId: String(r.session_id),
        generation: num(r.generation),
        shippedBytes: num(r.shipped_bytes),
        headSha256: strOrNull(r.head_sha256),
        parts: partRows.map((p) => ({
          startOffset: num(p.start_offset),
          endOffset: num(p.end_offset),
          plainBytes: num(p.plain_bytes),
          sha256: String(p.sha256),
        })),
      });
    }
    return out;
  }
}

function deriveProjectKey(file: BackupSessionFile): string {
  const segs = file.relPath.split("/").filter(Boolean);
  if (file.kind === "claude") {
    const idx = segs.indexOf("projects");
    if (idx >= 0 && segs[idx + 1]) return segs[idx + 1]!;
  }
  return "_";
}

function arePartsContiguous(parts: readonly BackupSessionPart[], committedBytes: number): boolean {
  if (parts.length === 0 || committedBytes <= 0) return false;
  let at = 0;
  for (const p of parts) {
    if (p.startOffset !== at || p.endOffset <= p.startOffset || p.plainBytes !== p.endOffset - p.startOffset) return false;
    at = p.endOffset;
  }
  return at === committedBytes;
}

const partSig = (startOffset: number, sha256: string): string => `${startOffset}:${sha256}`;

/**
 * Runs the idempotent, non-destructive import from `ais_session_*` (`backup-client`) into `ais_transcript_*`.
 * Deduplicates strictly by `(tool/kind, sessionRef, startOffset, plainSha256)`.
 */
export async function importBackupSessions(opts: ImportBackupSessionsOptions): Promise<ImportBackupSessionsResult> {
  const dryRun = opts.dryRun === true;
  const log = opts.log ?? (() => undefined);
  const result: ImportBackupSessionsResult = {
    dryRun,
    scanned: 0,
    imported: 0,
    deduped: 0,
    skipped: 0,
    partsScanned: 0,
    partsImported: 0,
    partsDeduped: 0,
    bytesImported: 0,
    errors: 0,
  };

  const sessionFiles = await opts.source.listSessionFiles();
  for (const file of sessionFiles) {
    result.scanned += 1;
    result.partsScanned += file.parts.length;

    if (!arePartsContiguous(file.parts, file.committedBytes)) {
      result.skipped += 1;
      continue;
    }

    const existing = await opts.source.findExistingTranscriptFiles(file.kind, file.sessionRef);
    const existingSigs = new Set<string>();
    for (const tf of existing) {
      for (const p of tf.parts) existingSigs.add(partSig(p.startOffset, p.sha256));
    }

    // Strict dedupe: if every part of this session already exists in ais_transcript_* with matching (offset, sha256), skip.
    if (file.parts.every((p) => existingSigs.has(partSig(p.startOffset, p.plainSha256)))) {
      result.deduped += 1;
      result.partsDeduped += file.parts.length;
      continue;
    }

    const ref: TranscriptRef = {
      tool: file.kind,
      identity: file.identity?.trim() || "_",
      projectKey: deriveProjectKey(file),
      sessionId: file.sessionRef,
    };

    // Check if an existing ais_transcript_file for the exact (node, tool, identity, projectKey, sessionId) can be appended to.
    const sameTarget = existing
      .filter((tf) => tf.node === file.node && tf.identity === ref.identity && tf.projectKey === ref.projectKey)
      .sort((a, b) => b.generation - a.generation)[0];

    let targetGeneration = 0;
    let partsToShip: BackupSessionPart[] = file.parts;

    if (sameTarget) {
      const sameTargetSigs = new Set(sameTarget.parts.map((p) => partSig(p.startOffset, p.sha256)));
      const prefix = file.parts.filter((p) => p.endOffset <= sameTarget.shippedBytes);
      const suffix = file.parts.filter((p) => p.startOffset >= sameTarget.shippedBytes);
      const canAppend =
        sameTarget.shippedBytes > 0 &&
        suffix.length > 0 &&
        suffix[0]!.startOffset === sameTarget.shippedBytes &&
        prefix.length + suffix.length === file.parts.length &&
        prefix.every((p) => sameTargetSigs.has(partSig(p.startOffset, p.plainSha256)));

      if (canAppend) {
        targetGeneration = sameTarget.generation;
        partsToShip = suffix;
      } else if (sameTarget.shippedBytes > 0) {
        // Never overwrite or mutate an existing generation; import the complete session into the next generation.
        targetGeneration = sameTarget.generation + 1;
        partsToShip = file.parts;
      } else {
        targetGeneration = sameTarget.generation;
        partsToShip = file.parts;
      }
    }

    const dedupedInFile = file.parts.length - partsToShip.length;
    const bytesInFile = partsToShip.reduce((sum, p) => sum + p.plainBytes, 0);

    if (dryRun) {
      result.imported += 1;
      result.partsImported += partsToShip.length;
      result.partsDeduped += dedupedInFile;
      result.bytesImported += bytesInFile;
      continue;
    }

    try {
      const targetRow = await opts.transcriptIndex.openFile(file.node, ref, targetGeneration, file.relPath);
      let importedPartsHere = 0;
      let importedBytesHere = 0;

      for (const p of partsToShip) {
        const stored = await opts.sessionObjects.read(p.objectKey);
        const plain = await decodePartBytes(stored, p, opts.sessionAgeIdentity);
        const encrypted = Boolean(opts.transcriptRecipient);
        const sealed = await sealPart(plain, opts.transcriptRecipient);
        const objectKey = partObjectKey(ref, targetGeneration, p.startOffset, p.endOffset, randomBytes(12).toString("hex"), { encrypted });
        await opts.transcriptStore.put(objectKey, sealed.stored);

        const times = eventTimesOfBytes(plain);
        const firstEventAtMs = times.first ?? file.startedAtMs;
        const lastEventAtMs = times.last ?? file.updatedAtMs;
        const detectedProject =
          (p.startOffset === 0 ? detectProjectFromTranscriptBytes(ref.tool, plain, { sessionId: ref.sessionId }) : undefined) ??
          (file.project || undefined);
        const tailLen = Math.min(HEAD_BYTES, plain.byteLength);
        const part: PartRecord = {
          startOffset: p.startOffset,
          endOffset: p.endOffset,
          plainBytes: plain.byteLength,
          objectBytes: sealed.stored.byteLength,
          lines: p.lines,
          sha256: p.plainSha256,
          storedSha256: sealed.storedSha256,
          encrypted,
          tailSha256: sha256Hex(plain.subarray(plain.byteLength - tailLen)),
          tailLen,
          objectKey,
          firstEventAtMs,
          lastEventAtMs,
          ...(detectedProject ? { detectedProject } : {}),
          metadataVersion: TRANSCRIPT_METADATA_VERSION,
        };
        const head =
          p.startOffset === 0
            ? { sha256: sha256Hex(plain.subarray(0, Math.min(HEAD_BYTES, plain.byteLength))), len: Math.min(HEAD_BYTES, plain.byteLength) }
            : null;
        const committed = await opts.transcriptIndex.commitPart(targetRow.id, part, head);
        if (!committed) {
          throw new Error(`cursor mismatch for ${ref.tool}/${ref.sessionId} at offset ${p.startOffset}`);
        }
        importedPartsHere += 1;
        importedBytesHere += plain.byteLength;
      }

      result.imported += 1;
      result.partsImported += importedPartsHere;
      result.partsDeduped += dedupedInFile;
      result.bytesImported += importedBytesHere;
    } catch (err) {
      result.errors += 1;
      log(`import failed for ${file.kind}/${file.sessionRef}: ${safeError(err)}`);
    }
  }

  return result;
}
