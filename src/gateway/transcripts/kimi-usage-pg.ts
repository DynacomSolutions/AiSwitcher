import type { SQL } from "bun";
import { kimiSteps, type KimiStep } from "./kimi-usage.ts";
import type { ObjectStore } from "./object-store.ts";
import { openPart, MAX_PART_STORED_BYTES, SealError } from "./seal.ts";

const MAX_FILES = 12;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_PARTS = 48;

interface FileRow { id: string; shipped_bytes: number; diverged: boolean }
interface PartRow {
  file_id: string;
  start_offset: number;
  end_offset: number;
  plain_bytes: number;
  object_bytes: number;
  sha256: string;
  stored_sha256: string | null;
  encrypted: boolean;
  object_key: string;
}

/** Why the archive cannot give safe steps for a session. Reasons only, never a value. */
export type ArchiveMiss = "no_archive" | "cap_exceeded" | "gap" | "diverged" | "bad_line";
export type ArchiveRead = { steps: KimiStep[] } | { miss: ArchiveMiss };

export class KimiUsageArchive {
  constructor(private readonly sql: SQL, private readonly objects: Pick<ObjectStore, "get">, private readonly ageIdentity?: string) {}

  /** Read every current agent journal of this exact Kimi session. A gap or a cap makes the session unsafe. */
  async steps(session: string): Promise<KimiStep[] | undefined> {
    const read = await this.read(session);
    return "steps" in read ? read.steps : undefined;
  }

  /** Same read as `steps`, with the reason when the session is unsafe. */
  async read(session: string): Promise<ArchiveRead> {
    const snapshot = await this.sql.begin(async (tx) => {
      await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
      await tx`SET LOCAL statement_timeout = '2s'`;
      const files = await tx<FileRow[]>`
        SELECT id::text, shipped_bytes, diverged_at IS NOT NULL AS diverged FROM ais_transcript_file
        WHERE tool = 'kimi'
          AND regexp_replace(split_part(session_id, '/', 1), '^.*~', '') = ${session}
        LIMIT ${MAX_FILES + 1}`;
      if (files.length === 0) return { miss: "no_archive" as const };
      if (files.length > MAX_FILES) return { miss: "cap_exceeded" as const };
      if (files.some((file) => file.diverged)) return { miss: "diverged" as const };
      if (files.some((file) => Number(file.shipped_bytes) === 0)) return { miss: "no_archive" as const };
      if (files.reduce((bytes, file) => bytes + Number(file.shipped_bytes), 0) > MAX_BYTES) return { miss: "cap_exceeded" as const };
      const parts = await tx<PartRow[]>`
        SELECT file_id::text, start_offset, end_offset, plain_bytes, object_bytes, sha256,
          stored_sha256, encrypted, object_key
        FROM ais_transcript_part WHERE file_id = ANY(${files.map((file) => file.id)}::bigint[])
        ORDER BY file_id, start_offset LIMIT ${MAX_PARTS + 1}`;
      return parts.length <= MAX_PARTS ? { files, parts } : { miss: "cap_exceeded" as const };
    });
    if (snapshot.miss) return { miss: snapshot.miss };
    const signal = AbortSignal.timeout(8_000);
    const steps: KimiStep[] = [];
    for (const file of snapshot.files) {
      const lines: string[] = [];
      let end = 0;
      for (const part of snapshot.parts.filter((p) => p.file_id === file.id)) {
        if (Number(part.object_bytes) > MAX_PART_STORED_BYTES) return { miss: "cap_exceeded" };
        if (Number(part.start_offset) !== end) return { miss: "gap" };
        const stored = await this.objects.get(part.object_key, { signal });
        if (!stored || stored.byteLength !== Number(part.object_bytes)) return { miss: "gap" };
        const plain = await openPart(stored, {
          sha256: part.sha256,
          storedSha256: part.stored_sha256,
          encrypted: part.encrypted,
          plainBytes: Number(part.plain_bytes),
        }, this.ageIdentity).catch((error: unknown) => {
          if (error instanceof SealError && error.kind !== "decrypt") return undefined;
          throw error;
        });
        if (!plain) return { miss: "gap" };
        const decoded = new TextDecoder().decode(plain);
        // The shipper can cut an oversized or unsettled line. Refuse an incomplete read.
        if (!decoded.endsWith("\n")) return { miss: "gap" };
        lines.push(decoded);
        end = Number(part.end_offset);
      }
      if (end !== Number(file.shipped_bytes)) return { miss: "gap" };
      const parsed = kimiSteps(lines.flatMap((part) => part.split("\n")));
      if (!parsed) return { miss: "bad_line" };
      steps.push(...parsed);
    }
    return { steps };
  }
}
