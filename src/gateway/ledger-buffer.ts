import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aisLedgerSpoolDir } from "../shared/ais-home.ts";
import type { GatewayStore } from "./store.ts";
import type { UsageRow } from "./types.ts";

const BATCH_SIZE = 500;
const PENDING_FILE = "pending.jsonl";
const REJECTED_FILE = "rejected.jsonl";
const INFLIGHT_PREFIX = "inflight-";
const INFLIGHT_SUFFIX = ".jsonl";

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
}

interface SpoolEntry {
  id: string;
  row: UsageRow;
}

function isSpoolEntry(v: unknown): v is SpoolEntry {
  if (typeof v !== "object" || v === null) return false;
  const o = v as { id?: unknown; row?: unknown };
  return typeof o.id === "string" && o.id.length > 0 && typeof o.row === "object" && o.row !== null;
}

/**
 * Usage buffer that flushes to the store on a timer. A store outage keeps rows
 * for the next flush. When `spoolDir` is configured, overflow rows and
 * shutdown-pending rows spill to an atomic JSONL journal and replay on
 * subsequent flushes or restart, and permanently rejected DB data-error rows
 * are quarantined to `rejected.jsonl` instead of discarded.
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
  private spoolSeq = 0;
  private readonly replayedIds = new Set<string>();

  constructor(
    private readonly store: GatewayStore,
    opts: LedgerBufferOptions = { max: 50_000, flushMs: 2_000 },
  ) {
    this.max = opts.max;
    this.spoolDir = opts.spoolDir ?? undefined;
    if (this.spoolDir) {
      this.spooledDepthCount = this.countPendingOnDisk();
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

  push(row: UsageRow): void {
    if (this.closed) {
      if (!this.spillPending([row])) {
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
      if (!this.spillPending(overflow)) {
        this.droppedCount += over;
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
      if (this.spillPending(pending)) {
        console.warn(`gateway ledger closed with ${pending.length} unwritten row(s), spooled`);
      } else {
        this.droppedCount += pending.length;
        console.warn(`gateway ledger closed with ${pending.length} unwritten row(s), dropped`);
      }
    }
  }

  private spillPending(rows: UsageRow[]): boolean {
    if (!this.spoolDir || rows.length === 0) return false;
    try {
      mkdirSync(this.spoolDir, { recursive: true });
      const lines = rows.map((row) => JSON.stringify({ id: randomUUID(), row })).join("\n") + "\n";
      appendFileSync(join(this.spoolDir, PENDING_FILE), lines, "utf8");
      this.spooledCount += rows.length;
      this.spooledDepthCount += rows.length;
      return true;
    } catch (err) {
      console.warn(`gateway ledger spool write failed: ${errorTag(err)}`);
      return false;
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
    if (!this.spoolDir || !existsSync(this.spoolDir)) return false;
    try {
      const files = readdirSync(this.spoolDir);
      return files.some((f) => f === PENDING_FILE || (f.startsWith(INFLIGHT_PREFIX) && f.endsWith(INFLIGHT_SUFFIX)));
    } catch {
      return false;
    }
  }

  private listInflightFiles(): string[] {
    if (!this.spoolDir || !existsSync(this.spoolDir)) return [];
    try {
      return readdirSync(this.spoolDir)
        .filter((f) => f.startsWith(INFLIGHT_PREFIX) && f.endsWith(INFLIGHT_SUFFIX))
        .sort();
    } catch {
      return [];
    }
  }

  private countPendingOnDisk(): number {
    if (!this.spoolDir || !existsSync(this.spoolDir)) return 0;
    let total = 0;
    try {
      for (const f of readdirSync(this.spoolDir)) {
        if (f !== PENDING_FILE && !(f.startsWith(INFLIGHT_PREFIX) && f.endsWith(INFLIGHT_SUFFIX))) continue;
        const content = readFileSync(join(this.spoolDir, f), "utf8");
        for (const line of content.split("\n")) {
          if (line.trim().length > 0) total += 1;
        }
      }
    } catch {
      // Ignore unreadable spool dir during recount.
    }
    return total;
  }

  private rotatePending(): void {
    if (!this.spoolDir) return;
    const pendingPath = join(this.spoolDir, PENDING_FILE);
    if (!existsSync(pendingPath)) return;
    try {
      const st = statSync(pendingPath);
      if (st.size === 0) {
        unlinkSync(pendingPath);
        return;
      }
      const seq = String(++this.spoolSeq).padStart(6, "0");
      const target = join(this.spoolDir, `${INFLIGHT_PREFIX}${Date.now()}-${seq}${INFLIGHT_SUFFIX}`);
      renameSync(pendingPath, target);
    } catch (err) {
      if ((err as { code?: string })?.code !== "ENOENT") {
        console.warn(`gateway ledger spool rotate failed: ${errorTag(err)}`);
      }
    }
  }

  private rewriteFileAtomic(filePath: string, entries: SpoolEntry[]): void {
    if (entries.length === 0) {
      try {
        unlinkSync(filePath);
      } catch (err) {
        if ((err as { code?: string })?.code !== "ENOENT") throw err;
      }
      return;
    }
    const tmp = `${filePath}.tmp`;
    const body = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
    writeFileSync(tmp, body, "utf8");
    renameSync(tmp, filePath);
  }

  /** Replays rotated spool files in chronological order. Returns false if a transient store error halted replay. */
  private async drainSpool(): Promise<boolean> {
    if (!this.spoolDir) return true;
    for (;;) {
      this.rotatePending();
      const files = this.listInflightFiles();
      if (files.length === 0) {
        this.spooledDepthCount = this.countPendingOnDisk();
        return true;
      }
      for (const file of files) {
        const filePath = join(this.spoolDir, file);
        let raw: string;
        try {
          raw = readFileSync(filePath, "utf8");
        } catch (err) {
          if ((err as { code?: string })?.code === "ENOENT") continue;
          console.warn(`gateway ledger spool read failed: ${errorTag(err)}`);
          return false;
        }
        const entries: SpoolEntry[] = [];
        const seenInFile = new Set<string>();
        for (const line of raw.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed: unknown = JSON.parse(trimmed);
            if (!isSpoolEntry(parsed)) {
              this.quarantineCorruptLine(trimmed);
              continue;
            }
            if (this.replayedIds.has(parsed.id) || seenInFile.has(parsed.id)) continue;
            seenInFile.add(parsed.id);
            entries.push(parsed);
          } catch {
            this.quarantineCorruptLine(trimmed);
          }
        }
        if (entries.length === 0) {
          this.rewriteFileAtomic(filePath, []);
          this.spooledDepthCount = this.countPendingOnDisk();
          continue;
        }

        let offset = 0;
        while (offset < entries.length) {
          const batch = entries.slice(offset, offset + BATCH_SIZE);
          try {
            await this.store.appendUsage(batch.map((e) => e.row));
            for (const e of batch) this.replayedIds.add(e.id);
            this.replayedCount += batch.length;
            offset += batch.length;
            this.rewriteFileAtomic(filePath, entries.slice(offset));
            this.spooledDepthCount = this.countPendingOnDisk();
          } catch (err) {
            if (isDataError(err)) {
              for (let i = 0; i < batch.length; i++) {
                const entry = batch[i] as SpoolEntry;
                try {
                  await this.store.appendUsage([entry.row]);
                  this.replayedIds.add(entry.id);
                  this.replayedCount += 1;
                  offset += 1;
                } catch (rowErr) {
                  if (isDataError(rowErr)) {
                    const tag = errorTag(rowErr);
                    if (this.quarantineRejected(entry.row, tag)) {
                      console.warn(`gateway ledger quarantined a rejected row: ${tag}`);
                    } else {
                      this.droppedCount += 1;
                      console.warn(`gateway ledger discarded a rejected row: ${tag}`);
                    }
                    offset += 1;
                  } else {
                    this.rewriteFileAtomic(filePath, entries.slice(offset));
                    this.spooledDepthCount = this.countPendingOnDisk();
                    console.warn(`gateway ledger flush failed: ${errorTag(rowErr)}`);
                    return false;
                  }
                }
              }
              this.rewriteFileAtomic(filePath, entries.slice(offset));
              this.spooledDepthCount = this.countPendingOnDisk();
            } else {
              this.rewriteFileAtomic(filePath, entries.slice(offset));
              this.spooledDepthCount = this.countPendingOnDisk();
              console.warn(`gateway ledger flush failed: ${errorTag(err)}`);
              return false;
            }
          }
        }
      }
      if (!existsSync(join(this.spoolDir, PENDING_FILE))) {
        this.spooledDepthCount = this.countPendingOnDisk();
        return true;
      }
    }
  }
}
