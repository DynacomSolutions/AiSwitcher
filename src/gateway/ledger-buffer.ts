import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aisLedgerSpoolDir } from "../shared/ais-home.ts";
import type { GatewayStore } from "./store.ts";
import type { UsageRow } from "./types.ts";

const BATCH_SIZE = 500;
/** Default maximum number of rows written to each durable spool segment before rotating. */
export const DEFAULT_SEGMENT_MAX_ROWS = 1_000;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_REPLAYED_IDS = 10_000;
const PENDING_FILE = "pending.jsonl";
const REJECTED_FILE = "rejected.jsonl";
const INFLIGHT_PREFIX = "inflight-";
const INFLIGHT_SUFFIX = ".jsonl";
const SEGMENT_PREFIX = "seg-";
const SEGMENT_SUFFIX = ".jsonl";
const SEGMENT_PATTERN = /^seg-(\d+)-(\d+)\.jsonl$/;
const CKPT_SUFFIX = ".ckpt";
const CKPT_TMP_SUFFIX = ".ckpt.tmp";

/** Default durable spool directory for the gateway ledger (`AIS_GATEWAY_LEDGER_SPOOL_DIR` or `~/.ais/state/gateway-ledger-spool`). */
export function defaultLedgerSpoolDir(env: Record<string, string | undefined> = process.env): string {
  const configured = env.AIS_GATEWAY_LEDGER_SPOOL_DIR?.trim();
  return configured ? configured : aisLedgerSpoolDir();
}

/** True for Postgres SQLSTATE class 22 (data exception) or 23 (integrity violation). */
export function isDataError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { errno?: unknown; code?: unknown };
  for (const v of [e.errno, e.code]) {
    if (typeof v === "string" && /^2[23][0-9A-Z]{3}$/.test(v)) return true;
  }
  return false;
}

/** Error class and code (SQLSTATE or errno) only: messages can carry connection strings or row values. */
export function errorTag(err: unknown): string {
  const e = err as { name?: unknown; code?: unknown; errno?: unknown } | null;
  const parts = [typeof e?.name === "string" ? e.name : "Error"];
  for (const v of [e?.code, e?.errno]) if (typeof v === "string" || typeof v === "number") parts.push(String(v));
  return parts.join(" ");
}

export interface LedgerBufferOptions {
  max: number;
  flushMs: number;
  /**
   * Directory for durable JSONL spill and quarantine files. When set, queue
   * overflow, shutdown-pending rows, and permanent DB-rejected rows are written
   * to disk instead of discarded, and pending rows are automatically replayed
   * on flush and startup.
   */
  spoolDir?: string | null;
  /**
   * Maximum rows per durable spool segment file before rotating to a new
   * segment. Defaults to 1,000.
   */
  segmentMaxRows?: number;
}

interface SpoolEntry {
  id: string;
  row: UsageRow;
}

interface ActiveSegment {
  filename: string;
  rows: number;
}

function isSpoolEntry(v: unknown): v is SpoolEntry {
  if (typeof v !== "object" || v === null) return false;
  const o = v as { id?: unknown; row?: unknown };
  return typeof o.id === "string" && o.id.length > 0 && typeof o.row === "object" && o.row !== null;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isLegacyInflightFile(name: string): boolean {
  return name.startsWith(INFLIGHT_PREFIX) && name.endsWith(INFLIGHT_SUFFIX);
}

function isSegmentFile(name: string): boolean {
  return SEGMENT_PATTERN.test(name);
}

function isSpoolDataFile(name: string): boolean {
  return name === PENDING_FILE || isLegacyInflightFile(name) || isSegmentFile(name);
}

function checkpointPathFor(filePath: string): string {
  return `${filePath}${CKPT_SUFFIX}`;
}

/**
 * Reads and validates a `.ckpt` sidecar byte offset for `filePath`.
 * Returns `0` if the checkpoint is missing, malformed, out of range, or does not
 * land on a line boundary (either `0` or immediately following a `0x0a` LF byte).
 */
function readValidatedCheckpointOffset(filePath: string, fileSize: number): number {
  const ckptPath = checkpointPathFor(filePath);
  let raw: string;
  try {
    raw = readFileSync(ckptPath, "utf8");
  } catch {
    return 0;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return 0;
    const offset = (parsed as { offset?: unknown }).offset;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset <= 0 || offset > fileSize) {
      return 0;
    }
    const probe = Buffer.allocUnsafe(1);
    const fd = openSync(filePath, "r");
    try {
      const n = readSync(fd, probe, 0, 1, offset - 1);
      if (n === 1 && probe[0] === 0x0a) {
        return offset;
      }
      // Also allow EOF without trailing newline.
      if (offset === fileSize) {
        return offset;
      }
    } finally {
      closeSync(fd);
    }
    return 0;
  } catch {
    return 0;
  }
}

/** Atomically writes `<filePath>.ckpt` via `<filePath>.ckpt.tmp` + `renameSync`. */
function writeCheckpointAtomic(filePath: string, offset: number): void {
  const ckptPath = checkpointPathFor(filePath);
  const tmpPath = `${filePath}${CKPT_TMP_SUFFIX}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify({ offset })}\n`, "utf8");
    renameSync(tmpPath, ckptPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of failed temp checkpoint.
    }
    throw err;
  }
}

function unlinkCheckpointBestEffort(filePath: string): void {
  try {
    unlinkSync(checkpointPathFor(filePath));
  } catch (err) {
    if ((err as { code?: string })?.code !== "ENOENT") {
      console.warn(`gateway ledger spool checkpoint delete failed: ${errorTag(err)}`);
    }
  }
}

/** Counts non-empty lines in a file from `startOffset` onward using a fixed reusable buffer (O(1) memory). */
function countNonEmptyLinesStreaming(filePath: string, buf: Buffer, startOffset = 0): number {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
  } catch (err) {
    if ((err as { code?: string })?.code === "ENOENT") return 0;
    throw err;
  }
  let count = 0;
  let hasNonWhitespace = false;
  let readPos = startOffset;
  try {
    for (;;) {
      const bytesRead = readSync(fd, buf, 0, buf.length, readPos);
      if (bytesRead === 0) break;
      readPos += bytesRead;
      for (let i = 0; i < bytesRead; i++) {
        const b = buf[i] as number;
        if (b === 0x0a) {
          if (hasNonWhitespace) {
            count += 1;
            hasNonWhitespace = false;
          }
        } else if (b !== 0x20 && b !== 0x09 && b !== 0x0d && b !== 0x0b && b !== 0x0c) {
          hasNonWhitespace = true;
        }
      }
    }
    if (hasNonWhitespace) count += 1;
    return count;
  } finally {
    closeSync(fd);
  }
}

/**
 * Bounded-memory streaming line reader over a file descriptor.
 * Supports starting from an arbitrary validated byte offset, splits on raw LF
 * bytes before UTF-8 decoding so multi-byte sequences across chunk boundaries
 * stay intact, and tracks the exact byte offset of the next unread line for
 * durable per-batch checkpointing.
 */
class SpoolLineReader {
  private fd: number | undefined;
  private readonly buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  private pos = 0;
  private len = 0;
  private offset: number;
  private fileReadPos: number;
  private eof = false;

  constructor(filePath: string, startOffset = 0) {
    this.fd = openSync(filePath, "r");
    this.offset = startOffset;
    this.fileReadPos = startOffset;
  }

  /** Exact byte offset of the next unread line in the file. */
  get byteOffset(): number {
    return this.offset;
  }

  /** Reads the next line (without trailing LF) and advances `byteOffset`, or returns null at EOF. */
  nextLine(): string | null {
    if (this.fd === undefined) return null;
    let parts: Buffer[] | undefined;
    let totalLineBytes = 0;

    for (;;) {
      if (this.pos >= this.len) {
        if (this.eof) {
          if (!parts || parts.length === 0) return null;
          this.offset += totalLineBytes;
          return Buffer.concat(parts, totalLineBytes).toString("utf8");
        }
        const bytesRead = readSync(this.fd, this.buf, 0, this.buf.length, this.fileReadPos);
        this.fileReadPos += bytesRead;
        this.pos = 0;
        this.len = bytesRead;
        if (bytesRead === 0) {
          this.eof = true;
          if (!parts || parts.length === 0) return null;
          this.offset += totalLineBytes;
          return Buffer.concat(parts, totalLineBytes).toString("utf8");
        }
      }

      const nlIdx = this.buf.indexOf(0x0a, this.pos);
      if (nlIdx !== -1 && nlIdx < this.len) {
        const sliceLen = nlIdx - this.pos;
        let line: string;
        if (!parts) {
          line = this.buf.toString("utf8", this.pos, nlIdx);
        } else {
          if (sliceLen > 0) {
            parts.push(Buffer.from(this.buf.subarray(this.pos, nlIdx)));
            totalLineBytes += sliceLen;
          }
          line = Buffer.concat(parts, totalLineBytes).toString("utf8");
        }
        this.pos = nlIdx + 1;
        this.offset += (parts ? totalLineBytes : sliceLen) + 1;
        return line;
      }

      const sliceLen = this.len - this.pos;
      if (!parts) parts = [];
      parts.push(Buffer.from(this.buf.subarray(this.pos, this.len)));
      totalLineBytes += sliceLen;
      this.pos = this.len;
    }
  }

  close(): void {
    if (this.fd !== undefined) {
      const fd = this.fd;
      this.fd = undefined;
      closeSync(fd);
    }
  }
}

/**
 * Usage buffer that flushes to the store on a timer. A store outage keeps rows
 * for the next flush. When `spoolDir` is configured, overflow rows and
 * shutdown-pending rows spill to segmented JSONL files (`<= 1,000` rows per
 * segment) and stream-replay on subsequent flushes or restart. Legacy single-file
 * spools (`pending.jsonl`, `inflight-*.jsonl`) are drained first via streaming.
 * Permanently rejected DB data-error rows are quarantined to `rejected.jsonl`
 * instead of discarded.
 */
export class LedgerBuffer {
  private rows: UsageRow[] = [];
  private droppedCount = 0;
  private spooledCount = 0;
  private replayedCount = 0;
  private quarantinedCount = 0;
  private spooledDepthCount = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inflight: Promise<void> | undefined;
  private closed = false;
  private readonly max: number;
  private readonly spoolDir: string | undefined;
  private readonly segmentMaxRows: number;
  private activeSegment: ActiveSegment | undefined;
  private lastSegTs = 0;
  private spoolSeq = 0;
  private claimSeq = 0;
  private readonly replayedIds = new Set<string>();
  private replayedFile: string | undefined;

  constructor(
    private readonly store: GatewayStore,
    opts: LedgerBufferOptions = { max: 50_000, flushMs: 2_000 },
  ) {
    this.max = opts.max;
    this.spoolDir = opts.spoolDir ?? undefined;
    const rawSegMax = opts.segmentMaxRows ?? DEFAULT_SEGMENT_MAX_ROWS;
    this.segmentMaxRows = Number.isFinite(rawSegMax) && rawSegMax >= 1 ? Math.floor(rawSegMax) : DEFAULT_SEGMENT_MAX_ROWS;
    if (this.spoolDir) {
      this.initSpoolState();
    }
    this.timer = setInterval(() => void this.flush(), opts.flushMs);
    this.timer.unref?.();
  }

  get depth(): number {
    return this.rows.length;
  }

  get dropped(): number {
    return this.droppedCount;
  }

  get spooled(): number {
    return this.spooledCount;
  }

  get replayed(): number {
    return this.replayedCount;
  }

  get quarantined(): number {
    return this.quarantinedCount;
  }

  get spooledDepth(): number {
    return this.spooledDepthCount;
  }

  /** Number of entry IDs currently tracked for in-progress segment replay deduplication. */
  get replayedIdCount(): number {
    return this.replayedIds.size;
  }

  push(row: UsageRow): void {
    if (this.closed) {
      if (this.spillPending([row]) === 0) {
        this.droppedCount += 1;
      }
      return;
    }
    this.rows.push(row);
    this.trim();
  }

  private trim(): void {
    const over = this.rows.length - this.max;
    if (over > 0) {
      const overflow = this.rows.splice(0, over);
      const written = this.spillPending(overflow);
      if (written < over) {
        this.droppedCount += over - written;
      }
    }
  }

  /** Writes everything buffered (including any spooled rows), in batches. Failures leave rows durable for retry. */
  flush(): Promise<void> {
    if (!this.inflight) {
      this.inflight = this.drain().finally(() => {
        this.inflight = undefined;
      });
    }
    return this.inflight;
  }

  private async drain(): Promise<void> {
    if (this.spoolDir) {
      const ok = await this.drainSpool();
      if (!ok) return;
    }
    while (this.rows.length > 0) {
      const batch = this.rows.splice(0, BATCH_SIZE);
      try {
        await this.store.appendUsage(batch);
      } catch (err) {
        const msg = errorTag(err);
        const requeue = isDataError(err) ? await this.isolate(batch) : batch;
        if (requeue.length > 0) {
          // Store looks down: put unwritten rows back in front of rows pushed meanwhile and wait for the next tick.
          this.rows.unshift(...requeue);
          this.trim();
          console.warn(`gateway ledger flush failed: ${msg}`);
          return;
        }
      }
    }
    if (this.spoolDir && this.hasSpoolFiles()) {
      await this.drainSpool();
    }
  }

  /**
   * Retries a batch the store rejected with a data error, row by row, so one
   * poison row cannot block good ones. Rejected rows are quarantined to
   * `rejected.jsonl` when spooling is enabled, otherwise discarded and counted.
   * Any other error means the store is unwell: the failing row and all untried
   * rows are returned for requeueing, in order.
   */
  private async isolate(batch: UsageRow[]): Promise<UsageRow[]> {
    for (let i = 0; i < batch.length; i++) {
      const row = batch[i] as UsageRow;
      try {
        await this.store.appendUsage([row]);
      } catch (err) {
        if (isDataError(err)) {
          const tag = errorTag(err);
          if (this.quarantineRejected(row, tag)) {
            console.warn(`gateway ledger quarantined a rejected row: ${tag}`);
          } else {
            this.droppedCount += 1;
            console.warn(`gateway ledger discarded a rejected row: ${tag}`);
          }
        } else {
          return batch.slice(i);
        }
      }
    }
    return [];
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.flush();
    if (this.rows.length > 0) {
      const pending = this.rows;
      this.rows = [];
      const written = this.spillPending(pending);
      const dropped = pending.length - written;
      if (written > 0) {
        console.warn(`gateway ledger closed with ${written} unwritten row(s), spooled`);
      }
      if (dropped > 0) {
        this.droppedCount += dropped;
        console.warn(`gateway ledger closed with ${dropped} unwritten row(s), dropped`);
      }
    }
  }

  private initSpoolState(): void {
    if (!this.spoolDir || !existsSync(this.spoolDir)) return;
    try {
      const files = readdirSync(this.spoolDir);
      const fileSet = new Set(files);
      for (const f of files) {
        if (f.endsWith(".jsonl.tmp") && isSpoolDataFile(f.slice(0, -4))) {
          try {
            unlinkSync(join(this.spoolDir, f));
          } catch {
            // Best-effort cleanup of stale rewrite temp files from a prior crash.
          }
          continue;
        }
        if (f.endsWith(CKPT_TMP_SUFFIX) && isSpoolDataFile(f.slice(0, -CKPT_TMP_SUFFIX.length))) {
          try {
            unlinkSync(join(this.spoolDir, f));
          } catch {
            // Best-effort cleanup of stale checkpoint temp files from a prior crash.
          }
          continue;
        }
        if (f.endsWith(CKPT_SUFFIX)) {
          const parent = f.slice(0, -CKPT_SUFFIX.length);
          if (isSpoolDataFile(parent) && !fileSet.has(parent)) {
            try {
              unlinkSync(join(this.spoolDir, f));
            } catch {
              // Best-effort cleanup of orphan checkpoint sidecars.
            }
          }
          continue;
        }
        const m = SEGMENT_PATTERN.exec(f);
        if (!m) continue;
        const ts = Number(m[1]);
        const seq = Number(m[2]);
        if (Number.isSafeInteger(ts) && Number.isSafeInteger(seq)) {
          if (ts > this.lastSegTs || (ts === this.lastSegTs && seq > this.spoolSeq)) {
            this.lastSegTs = ts;
            this.spoolSeq = seq;
          }
        }
      }
      this.spooledDepthCount = this.countPendingOnDisk(files);
    } catch {
      // Ignore unreadable spool dir during startup scan.
    }
  }

  private nextSegmentFilename(): string {
    const now = Date.now();
    if (now > this.lastSegTs) {
      this.lastSegTs = now;
      this.spoolSeq = 1;
    } else if (this.spoolSeq >= 999_999) {
      this.lastSegTs += 1;
      this.spoolSeq = 1;
    } else {
      this.spoolSeq += 1;
    }
    const tsPart = String(this.lastSegTs).padStart(15, "0");
    const seqPart = String(this.spoolSeq).padStart(6, "0");
    return `${SEGMENT_PREFIX}${tsPart}-${seqPart}${SEGMENT_SUFFIX}`;
  }

  /**
   * Appends rows across one or more segment files, rotating whenever the active
   * segment reaches `segmentMaxRows`. Returns the exact number of rows written.
   */
  private spillPending(rows: UsageRow[]): number {
    if (!this.spoolDir || rows.length === 0) return 0;
    let written = 0;
    try {
      mkdirSync(this.spoolDir, { recursive: true });
      while (written < rows.length) {
        if (!this.activeSegment || this.activeSegment.rows >= this.segmentMaxRows) {
          this.activeSegment = { filename: this.nextSegmentFilename(), rows: 0 };
        }
        const room = this.segmentMaxRows - this.activeSegment.rows;
        const slice = rows.slice(written, written + room);
        const lines = slice.map((row) => JSON.stringify({ id: randomUUID(), row })).join("\n") + "\n";
        appendFileSync(join(this.spoolDir, this.activeSegment.filename), lines, "utf8");
        this.activeSegment.rows += slice.length;
        this.spooledCount += slice.length;
        this.spooledDepthCount += slice.length;
        written += slice.length;
        if (this.activeSegment.rows >= this.segmentMaxRows) {
          this.activeSegment = undefined;
        }
      }
      return written;
    } catch (err) {
      this.activeSegment = undefined;
      console.warn(`gateway ledger spool write failed: ${errorTag(err)}`);
      return written;
    }
  }

  private quarantineRejected(row: UsageRow, tag: string): boolean {
    if (!this.spoolDir) return false;
    try {
      mkdirSync(this.spoolDir, { recursive: true });
      const line = JSON.stringify({ id: randomUUID(), ts: new Date().toISOString(), error: tag, row }) + "\n";
      appendFileSync(join(this.spoolDir, REJECTED_FILE), line, "utf8");
      this.quarantinedCount += 1;
      return true;
    } catch (err) {
      console.warn(`gateway ledger quarantine write failed: ${errorTag(err)}`);
      return false;
    }
  }

  private quarantineCorruptLine(raw: string): void {
    if (!this.spoolDir) return;
    try {
      mkdirSync(this.spoolDir, { recursive: true });
      const line = JSON.stringify({ id: randomUUID(), ts: new Date().toISOString(), error: "corrupt_spool_line", raw }) + "\n";
      appendFileSync(join(this.spoolDir, REJECTED_FILE), line, "utf8");
      this.quarantinedCount += 1;
    } catch {
      // Best-effort quarantine of corrupt lines.
    }
  }

  private hasSpoolFiles(): boolean {
    if (this.activeSegment) return true;
    if (!this.spoolDir || !existsSync(this.spoolDir)) return false;
    try {
      return readdirSync(this.spoolDir).some(isSpoolDataFile);
    } catch {
      return false;
    }
  }

  /**
   * Atomically renames legacy `pending.jsonl` to `inflight-<ts>-<seq>.jsonl`
   * before reading so an old-version process shutting down concurrently cannot
   * append rows to `pending.jsonl` while it is being drained and unlinked.
   */
  private rotateLegacyPending(): void {
    if (!this.spoolDir) return;
    const pendingPath = join(this.spoolDir, PENDING_FILE);
    if (!existsSync(pendingPath)) return;
    try {
      const st = statSync(pendingPath);
      if (st.size === 0) {
        unlinkSync(pendingPath);
        unlinkCheckpointBestEffort(pendingPath);
        return;
      }
      const seq = String(++this.claimSeq).padStart(6, "0");
      const target = join(this.spoolDir, `${INFLIGHT_PREFIX}${Date.now()}-${seq}${INFLIGHT_SUFFIX}`);
      renameSync(pendingPath, target);
      const pendingCkpt = checkpointPathFor(pendingPath);
      if (existsSync(pendingCkpt)) {
        try {
          renameSync(pendingCkpt, checkpointPathFor(target));
        } catch {
          // Best-effort carry-over if a checkpoint existed on pending.jsonl.
        }
      }
    } catch (err) {
      if ((err as { code?: string })?.code !== "ENOENT") {
        console.warn(`gateway ledger spool rotate failed: ${errorTag(err)}`);
      }
    }
  }

  /**
   * Lists replayable spool files in strict chronological order:
   * 1. Legacy `inflight-*.jsonl` (oldest pre-upgrade files, including rotated `pending.jsonl`)
   * 2. Segmented `seg-*.jsonl` (lexicographically ordered), excluding any active write segment.
   */
  private listReplayableFiles(excludeFilename?: string): string[] {
    if (!this.spoolDir || !existsSync(this.spoolDir)) return [];
    try {
      const entries = readdirSync(this.spoolDir);
      const legacyInflight: string[] = [];
      const segments: string[] = [];
      for (const f of entries) {
        if (f === excludeFilename) continue;
        if (isLegacyInflightFile(f)) {
          legacyInflight.push(f);
        } else if (isSegmentFile(f)) {
          segments.push(f);
        }
      }
      legacyInflight.sort(compareAscii);
      segments.sort(compareAscii);
      return [...legacyInflight, ...segments];
    } catch {
      return [];
    }
  }

  /** Counts pending rows across all spool files (from each file's validated `.ckpt` offset onward) using bounded-memory streaming reads. */
  private countPendingOnDisk(prelistedFiles?: string[]): number {
    if (!this.spoolDir || !existsSync(this.spoolDir)) return 0;
    let total = 0;
    try {
      const files = prelistedFiles ?? readdirSync(this.spoolDir);
      const scanBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      for (const f of files) {
        if (!isSpoolDataFile(f)) continue;
        const filePath = join(this.spoolDir, f);
        let fileSize = 0;
        try {
          fileSize = statSync(filePath).size;
        } catch {
          continue;
        }
        const ckptOffset = readValidatedCheckpointOffset(filePath, fileSize);
        if (ckptOffset >= fileSize) continue;
        total += countNonEmptyLinesStreaming(filePath, scanBuf, ckptOffset);
      }
    } catch {
      // Ignore unreadable spool dir during recount.
    }
    return total;
  }

  private rememberReplayedId(file: string, id: string): void {
    if (this.replayedFile !== undefined && this.replayedFile !== file) {
      if (!this.spoolDir || !existsSync(join(this.spoolDir, this.replayedFile))) {
        this.replayedIds.clear();
      }
    }
    this.replayedFile = file;
    if (this.replayedIds.has(id)) return;
    if (this.replayedIds.size >= MAX_REPLAYED_IDS) {
      const oldest = this.replayedIds.values().next().value;
      if (oldest !== undefined) this.replayedIds.delete(oldest);
    }
    this.replayedIds.add(id);
  }

  private clearReplayedIdsForFile(file: string): void {
    if (this.replayedFile === file) {
      this.replayedIds.clear();
      this.replayedFile = undefined;
    }
  }

  protected writeCheckpoint(filePath: string, offset: number): void {
    writeCheckpointAtomic(filePath, offset);
  }

  protected unlinkSpoolFile(filePath: string): void {
    unlinkSync(filePath);
  }

  /**
   * Atomically claims a `seg-*.jsonl` file by renaming it to
   * `inflight-seg-<ts>-<seq>-<claimTs>-<claimSeq>.jsonl` before reading,
   * carrying any `.ckpt` sidecar across. Prevents a concurrent process
   * appending late rows to the same segment filename from having those rows
   * unlinked when replay completes.
   */
  private claimSegment(file: string): { status: "ready"; file: string } | { status: "gone" } | { status: "error" } {
    if (!this.spoolDir || !isSegmentFile(file)) {
      return { status: "ready", file };
    }
    const srcPath = join(this.spoolDir, file);
    try {
      const stem = file.slice(0, -SEGMENT_SUFFIX.length);
      const seq = String(++this.claimSeq).padStart(6, "0");
      const claimedName = `${INFLIGHT_PREFIX}${stem}-${Date.now()}-${seq}${INFLIGHT_SUFFIX}`;
      const claimedPath = join(this.spoolDir, claimedName);
      renameSync(srcPath, claimedPath);
      const srcCkpt = checkpointPathFor(srcPath);
      if (existsSync(srcCkpt)) {
        try {
          renameSync(srcCkpt, checkpointPathFor(claimedPath));
        } catch {
          // Best-effort carry-over if a checkpoint existed on the segment.
        }
      }
      if (this.replayedFile === file) {
        this.replayedFile = claimedName;
      }
      return { status: "ready", file: claimedName };
    } catch (err) {
      if ((err as { code?: string })?.code === "ENOENT") {
        return { status: "gone" };
      }
      console.warn(`gateway ledger spool claim failed: ${errorTag(err)}`);
      return { status: "error" };
    }
  }

  private flushPendingCorrupt(pendingCorrupt: Array<{ raw: string; endOffset: number }>, upToOffset: number): void {
    while (pendingCorrupt.length > 0 && (pendingCorrupt[0]?.endOffset ?? Infinity) <= upToOffset) {
      const item = pendingCorrupt.shift();
      if (item) this.quarantineCorruptLine(item.raw);
    }
  }

  /**
   * Streams one spool file from its validated `.ckpt` byte offset in bounded
   * `BATCH_SIZE` batches, persisting an atomic O(1) `.ckpt` sidecar after every
   * committed batch. Claims `seg-*.jsonl` files via atomic rename before
   * reading, writes any pending prior checkpoint before committing a new batch,
   * and defers corrupt-line quarantine until the covering checkpoint succeeds.
   * Halts immediately if checkpoint persistence fails. Deletes the data file
   * and its `.ckpt` once fully flushed. Returns false if replay halted due to a
   * transient error or persistence failure.
   */
  private async replaySpoolFile(rawFile: string): Promise<boolean> {
    if (!this.spoolDir) return true;
    const claimed = this.claimSegment(rawFile);
    if (claimed.status === "gone") {
      this.spooledDepthCount = this.countPendingOnDisk();
      return true;
    }
    if (claimed.status === "error") {
      return false;
    }
    const file = claimed.file;
    const filePath = join(this.spoolDir, file);
    let fileSize: number;
    try {
      fileSize = statSync(filePath).size;
    } catch (err) {
      if ((err as { code?: string })?.code === "ENOENT") {
        unlinkCheckpointBestEffort(filePath);
        this.clearReplayedIdsForFile(file);
        this.spooledDepthCount = this.countPendingOnDisk();
        return true;
      }
      console.warn(`gateway ledger spool read failed: ${errorTag(err)}`);
      return false;
    }

    const startOffset = readValidatedCheckpointOffset(filePath, fileSize);
    if (startOffset >= fileSize) {
      try {
        this.unlinkSpoolFile(filePath);
      } catch (err) {
        if ((err as { code?: string })?.code !== "ENOENT") {
          console.warn(`gateway ledger spool delete failed: ${errorTag(err)}`);
          return false;
        }
      }
      unlinkCheckpointBestEffort(filePath);
      this.clearReplayedIdsForFile(file);
      return true;
    }

    let reader: SpoolLineReader;
    try {
      reader = new SpoolLineReader(filePath, startOffset);
    } catch (err) {
      if ((err as { code?: string })?.code === "ENOENT") {
        unlinkCheckpointBestEffort(filePath);
        this.clearReplayedIdsForFile(file);
        this.spooledDepthCount = this.countPendingOnDisk();
        return true;
      }
      console.warn(`gateway ledger spool read failed: ${errorTag(err)}`);
      return false;
    }

    let halted = false;
    let durableOffset = startOffset;

    try {
      for (;;) {
        const batch: Array<{ entry: SpoolEntry; endOffset: number; linesCovered: number }> = [];
        const pendingCorrupt: Array<{ raw: string; endOffset: number }> = [];
        const seenInBatch = new Set<string>();
        let pendingSkipped = 0;
        let skippedBeforeBatch = 0;
        let firstNewRowStartOffset = durableOffset;

        try {
          while (batch.length < BATCH_SIZE) {
            const lineStartOffset = reader.byteOffset;
            const rawLine = reader.nextLine();
            if (rawLine === null) break;
            const lineEndOffset = reader.byteOffset;
            const trimmed = rawLine.trim();
            if (!trimmed) continue;
            try {
              const parsed: unknown = JSON.parse(trimmed);
              if (!isSpoolEntry(parsed)) {
                pendingCorrupt.push({ raw: trimmed, endOffset: lineEndOffset });
                pendingSkipped += 1;
                continue;
              }
              if (this.replayedIds.has(parsed.id) || seenInBatch.has(parsed.id)) {
                pendingSkipped += 1;
                continue;
              }
              seenInBatch.add(parsed.id);
              if (batch.length === 0) {
                firstNewRowStartOffset = lineStartOffset;
                skippedBeforeBatch = pendingSkipped;
                pendingSkipped = 0;
                batch.push({ entry: parsed, endOffset: lineEndOffset, linesCovered: 1 });
              } else {
                batch.push({ entry: parsed, endOffset: lineEndOffset, linesCovered: pendingSkipped + 1 });
                pendingSkipped = 0;
              }
            } catch {
              pendingCorrupt.push({ raw: trimmed, endOffset: lineEndOffset });
              pendingSkipped += 1;
            }
          }
        } catch (err) {
          console.warn(`gateway ledger spool read failed: ${errorTag(err)}`);
          halted = true;
          break;
        }

        if (batch.length === 0) {
          const endOffset = reader.byteOffset;
          if (endOffset > durableOffset) {
            try {
              this.writeCheckpoint(filePath, endOffset);
              durableOffset = endOffset;
              this.flushPendingCorrupt(pendingCorrupt, endOffset);
              if (pendingSkipped > 0) {
                this.spooledDepthCount = Math.max(0, this.spooledDepthCount - pendingSkipped);
              }
            } catch (ckptErr) {
              console.warn(`gateway ledger spool checkpoint write failed: ${errorTag(ckptErr)}`);
              halted = true;
            }
          }
          break;
        }

        if (firstNewRowStartOffset > durableOffset) {
          try {
            this.writeCheckpoint(filePath, firstNewRowStartOffset);
            durableOffset = firstNewRowStartOffset;
            this.flushPendingCorrupt(pendingCorrupt, firstNewRowStartOffset);
            if (skippedBeforeBatch > 0) {
              this.spooledDepthCount = Math.max(0, this.spooledDepthCount - skippedBeforeBatch);
            }
          } catch (ckptErr) {
            console.warn(`gateway ledger spool checkpoint write failed: ${errorTag(ckptErr)}`);
            halted = true;
            break;
          }
        }

        const batchEndOffset = reader.byteOffset;
        const batchTotalLines = batch.reduce((sum, b) => sum + b.linesCovered, 0) + pendingSkipped;
        try {
          await this.store.appendUsage(batch.map((b) => b.entry.row));
          for (const b of batch) this.rememberReplayedId(file, b.entry.id);
          this.replayedCount += batch.length;
          try {
            this.writeCheckpoint(filePath, batchEndOffset);
            durableOffset = batchEndOffset;
            this.flushPendingCorrupt(pendingCorrupt, batchEndOffset);
            this.spooledDepthCount = Math.max(0, this.spooledDepthCount - batchTotalLines);
          } catch (ckptErr) {
            console.warn(`gateway ledger spool checkpoint write failed: ${errorTag(ckptErr)}`);
            halted = true;
            break;
          }
        } catch (err) {
          if (isDataError(err)) {
            let resolvedLines = 0;
            let lastResolvedOffset = durableOffset;
            let rowTransientFailure = false;
            for (let i = 0; i < batch.length; i++) {
              const item = batch[i] as { entry: SpoolEntry; endOffset: number; linesCovered: number };
              try {
                await this.store.appendUsage([item.entry.row]);
                this.rememberReplayedId(file, item.entry.id);
                this.replayedCount += 1;
                resolvedLines += item.linesCovered;
                lastResolvedOffset = item.endOffset;
              } catch (rowErr) {
                if (isDataError(rowErr)) {
                  const tag = errorTag(rowErr);
                  if (this.quarantineRejected(item.entry.row, tag)) {
                    console.warn(`gateway ledger quarantined a rejected row: ${tag}`);
                  } else {
                    this.droppedCount += 1;
                    console.warn(`gateway ledger discarded a rejected row: ${tag}`);
                  }
                  this.rememberReplayedId(file, item.entry.id);
                  resolvedLines += item.linesCovered;
                  lastResolvedOffset = item.endOffset;
                } else {
                  rowTransientFailure = true;
                  console.warn(`gateway ledger flush failed: ${errorTag(rowErr)}`);
                  break;
                }
              }
            }

            if (rowTransientFailure) {
              if (lastResolvedOffset > durableOffset) {
                try {
                  this.writeCheckpoint(filePath, lastResolvedOffset);
                  durableOffset = lastResolvedOffset;
                  this.flushPendingCorrupt(pendingCorrupt, lastResolvedOffset);
                  if (resolvedLines > 0) {
                    this.spooledDepthCount = Math.max(0, this.spooledDepthCount - resolvedLines);
                  }
                } catch (ckptErr) {
                  console.warn(`gateway ledger spool checkpoint write failed: ${errorTag(ckptErr)}`);
                }
              }
              halted = true;
              break;
            }

            try {
              this.writeCheckpoint(filePath, batchEndOffset);
              durableOffset = batchEndOffset;
              this.flushPendingCorrupt(pendingCorrupt, batchEndOffset);
              this.spooledDepthCount = Math.max(0, this.spooledDepthCount - batchTotalLines);
            } catch (ckptErr) {
              console.warn(`gateway ledger spool checkpoint write failed: ${errorTag(ckptErr)}`);
              halted = true;
              break;
            }
          } else {
            console.warn(`gateway ledger flush failed: ${errorTag(err)}`);
            halted = true;
            break;
          }
        }
      }
    } finally {
      reader.close();
    }

    if (halted) {
      return false;
    }

    try {
      this.unlinkSpoolFile(filePath);
    } catch (err) {
      if ((err as { code?: string })?.code !== "ENOENT") {
        console.warn(`gateway ledger spool delete failed: ${errorTag(err)}`);
        return false;
      }
    }
    unlinkCheckpointBestEffort(filePath);
    this.clearReplayedIdsForFile(file);
    return true;
  }

  /** Replays spool files in chronological order. Returns false if a transient store error halted replay. */
  private async drainSpool(): Promise<boolean> {
    if (!this.spoolDir) return true;
    for (;;) {
      this.rotateLegacyPending();
      let files = this.listReplayableFiles(this.activeSegment?.filename);
      if (files.length === 0) {
        if (this.activeSegment) {
          const sealed = this.activeSegment.filename;
          this.activeSegment = undefined;
          files = existsSync(join(this.spoolDir, sealed)) ? [sealed] : [];
        }
        if (files.length === 0) {
          this.replayedIds.clear();
          this.replayedFile = undefined;
          if (!this.hasSpoolFiles()) this.spooledDepthCount = 0;
          return true;
        }
      }
      for (const file of files) {
        const ok = await this.replaySpoolFile(file);
        if (!ok) return false;
      }
    }
  }
}
