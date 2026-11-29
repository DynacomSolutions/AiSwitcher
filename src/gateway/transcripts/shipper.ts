import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { partObjectKey, walkTranscripts, type TranscriptFile } from "./classify.ts";
import type { NodeProgress, PartRecord, TranscriptFileRow, TranscriptIndex } from "./index-store.ts";
import { ObjectStoreError, type ObjectStore } from "./object-store.ts";

/**
 * The transcript shipper: ships the bytes of every transcript file under a read-only root to the object store, as append-only
 * parts, and records each part in the Postgres index (board row 23.451, release 2).
 *
 * Rules (never weaken):
 * - Local files are opened for reading only. The shipper never writes, renames, truncates or deletes one.
 * - A part is a byte range cut at a line end. The object goes first, the index row second, so the index names no missing
 *   object. A crash between the two leaves an object with no row: the next pass finds the same key and adopts the object
 *   when its bytes hash the same.
 * - Objects are never overwritten and never deleted. A key that holds other bytes is a conflict and starts a new generation.
 * - A file that shrank, or whose head or last shipped bytes changed, is `diverged`: the old generation stays as it is, and the
 *   new content ships as the next generation from byte 0.
 */

export interface ShipperOptions {
  root: string;
  node: string;
  index: TranscriptIndex;
  store: ObjectStore;
  concurrency: number;
  flushGapMs: number;
  settleMs: number;
  partBytes: number;
  retryMs: number;
  now?: () => number;
  log?: (message: string) => void;
}

const HEAD_BYTES = 4096;
/** One line longer than this is cut at the limit, not at a line end. */
const MAX_LINE_BYTES = 256 * 1024 * 1024;
const MAX_RETRY_MS = 15 * 60_000;
const SAVE_EVERY_MS = 10_000;

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

export interface ScanResult extends NodeProgress {
  shippedParts: number;
  shippedBytes: number;
  failures: number;
}

export interface ShipperHealth {
  ok: boolean;
  reasons: string[];
}

interface Tracked {
  row: TranscriptFileRow;
}

class KeyConflict extends Error {}
class Diverged extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** An error text with no path, endpoint or secret: its class and code only. */
export function safeError(err: unknown): string {
  if (err instanceof ObjectStoreError) return err.message;
  const e = err as { name?: unknown; code?: unknown } | null;
  const name = typeof e?.name === "string" ? e.name : "Error";
  const code = typeof e?.code === "string" || typeof e?.code === "number" ? ` (${e.code})` : "";
  return `${name}${code}`;
}

const trackKey = (r: { tool: string; identity: string; projectKey: string; sessionId: string }): string => `${r.tool}\u0000${r.identity}\u0000${r.projectKey}\u0000${r.sessionId}`;

/** The time of the first line that has a `timestamp` (Claude and Codex both write one). */
function eventTimeOf(lines: string[]): number | null {
  for (const line of lines) {
    if (!line.includes("\"timestamp\"")) continue;
    try {
      const t = (JSON.parse(line) as { timestamp?: unknown }).timestamp;
      const ms = typeof t === "string" || typeof t === "number" ? new Date(t).getTime() : NaN;
      if (Number.isFinite(ms) && ms > 0 && ms < 4_102_444_800_000) return ms;
    } catch {
      // A torn or foreign line has no time.
    }
  }
  return null;
}

export function eventTimes(text: string): { first: number | null; last: number | null } {
  const lines = text.split("\n");
  const head = lines.slice(0, 8);
  const tail = lines.slice(-8).reverse();
  return { first: eventTimeOf(head), last: eventTimeOf(tail) };
}

export class TranscriptShipper {
  private readonly tracked = new Map<string, Tracked>();
  private loaded = false;
  private readonly backoff = new Map<string, { until: number; delay: number }>();
  private readonly lastCheck = new Map<string, { size: number; mtimeMs: number }>();
  private readonly now: () => number;
  private readonly log: (m: string) => void;

  // Health and metrics state.
  private lastProgressMs: number;
  private lastStoreOkMs: number;
  private lastStoreFailMs = 0;
  private lastPgOkMs: number;
  private lastPgFailMs = 0;
  failuresTotal = 0;
  lastShipSeconds = 0;
  progress: NodeProgress | undefined;
  lastScanMs = 0;
  ticks = 0;

  constructor(private readonly o: ShipperOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? ((m) => console.warn(`transcript-ship: ${m}`));
    const t = this.now();
    this.lastProgressMs = t;
    this.lastStoreOkMs = t;
    this.lastPgOkMs = t;
  }

  /** A sign of life of the loop. Health reads it. */
  beat(): void {
    this.lastProgressMs = this.now();
  }

  health(stuckMs: number, unreachableMs: number): ShipperHealth {
    const t = this.now();
    const reasons: string[] = [];
    if (t - this.lastProgressMs > stuckMs) reasons.push(`no ship loop progress for ${Math.round((t - this.lastProgressMs) / 60_000)} min`);
    if (this.lastStoreFailMs >= this.lastStoreOkMs && t - this.lastStoreOkMs > unreachableMs) reasons.push(`object store unreachable for ${Math.round((t - this.lastStoreOkMs) / 60_000)} min`);
    if (this.lastPgFailMs >= this.lastPgOkMs && t - this.lastPgOkMs > unreachableMs) reasons.push(`index database unreachable for ${Math.round((t - this.lastPgOkMs) / 60_000)} min`);
    return { ok: reasons.length === 0, reasons };
  }

  private async pg<T>(fn: () => Promise<T>): Promise<T> {
    try {
      const v = await fn();
      this.lastPgOkMs = this.now();
      return v;
    } catch (err) {
      this.lastPgFailMs = this.now();
      throw err;
    }
  }

  private async st<T>(fn: () => Promise<T>): Promise<T> {
    try {
      const v = await fn();
      this.lastStoreOkMs = this.now();
      return v;
    } catch (err) {
      if (err instanceof ObjectStoreError) this.lastStoreFailMs = this.now();
      throw err;
    }
  }

  /** Probes the index and the store. Run at the start of each pass, so an idle node still notices an outage. */
  async probe(): Promise<void> {
    await this.pg(() => this.o.index.ping());
    await this.st(() => this.o.store.exists("_probe/ping"));
  }

  /** One pass: walk the root, ship what is pending, save the node progress. */
  async scanOnce(): Promise<ScanResult> {
    this.beat();
    await this.probe();
    if (!this.loaded) {
      for (const row of await this.pg(() => this.o.index.loadNode(this.o.node))) this.tracked.set(trackKey(row), { row });
      this.loaded = true;
    }
    const files: TranscriptFile[] = [];
    for await (const f of walkTranscripts(this.o.root)) files.push(f);
    this.beat();

    const t0 = this.now();
    const work = files.filter((f) => this.needsWork(f, t0)).sort((a, b) => b.mtimeMs - a.mtimeMs);
    const result = { shippedParts: 0, shippedBytes: 0, failures: 0, lastError: undefined as string | undefined };
    let lastSave = this.now();
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const f = work[next++];
        if (!f) return;
        try {
          const r = await this.shipFile(f);
          result.shippedParts += r.parts;
          result.shippedBytes += r.bytes;
          this.backoff.delete(trackKey(f));
        } catch (err) {
          result.failures += 1;
          this.failuresTotal += 1;
          result.lastError = safeError(err);
          const key = trackKey(f);
          const delay = Math.min((this.backoff.get(key)?.delay ?? this.o.retryMs / 2) * 2, MAX_RETRY_MS);
          this.backoff.set(key, { until: this.now() + delay, delay });
          this.log(`${f.tool}/${f.identity} ${f.sessionId}: ${result.lastError}`);
        }
        this.beat();
        if (this.now() - lastSave >= SAVE_EVERY_MS) {
          lastSave = this.now();
          // A long import shows its progress while it runs. A failed save is retried at the end of the pass.
          await this.saveProgress(files, result, false).catch(() => undefined);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, this.o.concurrency) }, worker));
    const out = await this.saveProgress(files, result, true);
    this.ticks += 1;
    this.beat();
    return { ...out, shippedParts: result.shippedParts, shippedBytes: result.shippedBytes, failures: result.failures };
  }

  private pendingOf(f: TranscriptFile): number {
    const row = this.tracked.get(trackKey(f))?.row;
    const shipped = row?.shippedBytes ?? 0;
    if (f.size < shipped) return f.size; // shrank: the whole file ships again as a new generation
    return f.size - shipped;
  }

  private needsWork(f: TranscriptFile, t: number): boolean {
    const key = trackKey(f);
    const b = this.backoff.get(key);
    if (b && b.until > t) return false;
    const row = this.tracked.get(key)?.row;
    if (row && f.size < row.shippedBytes) return true; // shrank: a new generation ships
    const pending = this.pendingOf(f);
    if (pending > 0) {
      // A live file ships at most once per flush gap, unless a whole part is waiting. A file with no part yet ships at once.
      if (!row || row.shippedBytes === 0) return true;
      const sinceShip = row.lastShippedAtMs === null ? Infinity : t - row.lastShippedAtMs;
      return sinceShip >= this.o.flushGapMs || pending >= this.o.partBytes;
    }
    if (!row || row.shippedBytes === 0) return false; // empty file
    // Fully shipped by size. A change of the modification time after the last ship may hide a rewrite of the same size.
    const seen = this.lastCheck.get(key);
    if (seen && seen.size === f.size && seen.mtimeMs === f.mtimeMs) return false;
    if (!seen && row.lastShippedAtMs !== null && f.mtimeMs <= row.lastShippedAtMs + 1000) return false;
    return true;
  }

  private async saveProgress(files: TranscriptFile[], r: { failures: number; lastError: string | undefined; shippedBytes: number }, final: boolean): Promise<NodeProgress> {
    let filesShipped = 0;
    let bytesTotal = 0;
    let bytesShipped = 0;
    let diverged = 0;
    for (const f of files) {
      const row = this.tracked.get(trackKey(f))?.row;
      const shipped = row ? Math.min(row.shippedBytes, f.size) : 0;
      bytesTotal += f.size;
      bytesShipped += shipped;
      if (f.size === 0 || shipped >= f.size) filesShipped += 1;
      if (row && row.generation > 0) diverged += 1;
    }
    const filesTotal = files.length;
    const p: NodeProgress = { filesTotal, filesShipped, bytesTotal, bytesShipped, filesDiverged: diverged, lastScanAtMs: this.now(), complete: filesShipped === filesTotal };
    this.progress = p;
    this.lastScanMs = p.lastScanAtMs;
    await this.pg(() => this.o.index.saveNode(this.o.node, p, { failuresDelta: final ? r.failures : 0, ...(r.lastError !== undefined ? { lastError: r.lastError } : {}), shippedNow: r.shippedBytes > 0 }));
    return p;
  }

  /** Ships the pending bytes of one file. Returns the parts and bytes sent. Throws on a failure that the caller counts. */
  private async shipFile(f: TranscriptFile): Promise<{ parts: number; bytes: number }> {
    const key = trackKey(f);
    let attempts = 0;
    for (;;) {
      attempts += 1;
      try {
        return await this.shipFileOnce(f, key);
      } catch (err) {
        if (attempts >= 4 || !(err instanceof Diverged || err instanceof KeyConflict)) throw err;
        const t = this.tracked.get(key)?.row;
        const reason = err instanceof Diverged ? err.reason : "an object of another content holds the key";
        if (t) {
          this.log(`${f.tool}/${f.identity} ${f.sessionId}: diverged (${reason}); shipping a new generation`);
          await this.pg(() => this.o.index.markDiverged(t.id, reason));
          const next = await this.pg(() => this.o.index.openFile(this.o.node, f, t.generation + 1, f.relPath));
          this.tracked.set(key, { row: next });
        }
      }
    }
  }

  private async shipFileOnce(f: TranscriptFile, key: string): Promise<{ parts: number; bytes: number }> {
    // Read-only: the flag is the only way this process touches the file.
    const fh = await open(f.path, "r");
    try {
      const st = await fh.stat();
      const size = st.size;
      const mtimeMs = st.mtimeMs;
      let row = this.tracked.get(key)?.row;
      if (row && row.shippedBytes > 0) await this.verify(fh, row, size);
      if (!row) {
        row = await this.pg(() => this.o.index.openFile(this.o.node, f, 0, f.relPath));
        this.tracked.set(key, { row });
      }
      const settled = this.now() - mtimeMs >= this.o.settleMs;
      let offset = row.shippedBytes;
      let parts = 0;
      let bytes = 0;
      let conflicts = 0;
      while (offset < size) {
        const cut = await this.cut(fh, offset, size, settled);
        if (cut === undefined) break; // an unfinished last line of a live file: wait for the line end
        const plain = cut;
        const end = offset + plain.byteLength;
        const objectKey = partObjectKey(f, row.generation, offset, end);
        const gz = gzipSync(plain, { level: 6 });
        const plainHash = sha256(plain);
        const objectBytes = await this.putObject(objectKey, gz, plainHash);
        const text = new TextDecoder().decode(plain);
        const times = eventTimes(text);
        const tailLen = Math.min(HEAD_BYTES, plain.byteLength);
        const part: PartRecord = {
          startOffset: offset,
          endOffset: end,
          plainBytes: plain.byteLength,
          objectBytes,
          lines: text.split("\n").length - (text.endsWith("\n") ? 1 : 0),
          sha256: plainHash,
          tailSha256: sha256(plain.subarray(plain.byteLength - tailLen)),
          tailLen,
          objectKey,
          firstEventAtMs: times.first,
          lastEventAtMs: times.last,
        };
        const head: { sha256: string; len: number } | null = row.headSha256 === null ? { sha256: sha256(plain.subarray(0, Math.min(HEAD_BYTES, plain.byteLength))), len: Math.min(HEAD_BYTES, plain.byteLength) } : null;
        const ok = await this.pg(() => this.o.index.commitPart(row!.id, part, head));
        if (!ok) {
          // The cursor moved under us (another shipper of this node). Take the stored cursor and go on from it.
          const fresh = await this.pg(() => this.o.index.openFile(this.o.node, f, row!.generation, f.relPath));
          this.tracked.set(key, { row: fresh });
          row = fresh;
          offset = fresh.shippedBytes;
          if (++conflicts > 3) throw new Error("cursor conflict");
          continue;
        }
        row = {
          ...row,
          shippedBytes: end,
          headSha256: row.headSha256 ?? head!.sha256,
          headLen: row.headLen || head?.len || 0,
          tailSha256: part.tailSha256,
          tailLen,
          firstEventAtMs: minNull(row.firstEventAtMs, part.firstEventAtMs),
          lastEventAtMs: maxNull(row.lastEventAtMs, part.lastEventAtMs),
          lastShippedAtMs: this.now(),
        };
        this.tracked.set(key, { row });
        this.lastShipSeconds = Math.floor(this.now() / 1000);
        this.beat();
        parts += 1;
        bytes += plain.byteLength;
        offset = end;
      }
      this.lastCheck.set(key, { size, mtimeMs });
      return { parts, bytes };
    } finally {
      await fh.close();
    }
  }

  /** Throws `Diverged` when the file no longer holds the bytes that were shipped. */
  private async verify(fh: Awaited<ReturnType<typeof open>>, row: TranscriptFileRow, size: number): Promise<void> {
    if (size < row.shippedBytes) throw new Diverged(`shrank from ${row.shippedBytes} to ${size} bytes`);
    if (row.headSha256 && row.headLen > 0) {
      const head = await readAt(fh, 0, row.headLen);
      if (head.byteLength !== row.headLen || sha256(head) !== row.headSha256) throw new Diverged("the head changed");
    }
    if (row.tailSha256 && row.tailLen > 0) {
      const tail = await readAt(fh, row.shippedBytes - row.tailLen, row.tailLen);
      if (tail.byteLength !== row.tailLen || sha256(tail) !== row.tailSha256) throw new Diverged("the shipped bytes changed");
    }
  }

  /**
   * The next part: up to `partBytes` from `offset`, cut at the last line end. A longer line extends the part to its end.
   * Returns undefined when the only bytes left are an unfinished line of a file that is still being written.
   */
  private async cut(fh: Awaited<ReturnType<typeof open>>, offset: number, size: number, settled: boolean): Promise<Uint8Array | undefined> {
    let want = Math.min(this.o.partBytes, size - offset);
    for (;;) {
      const buf = await readAt(fh, offset, want);
      const nl = buf.lastIndexOf(10);
      if (nl >= 0) return buf.subarray(0, nl + 1);
      const reachedEnd = offset + buf.byteLength >= size;
      if (reachedEnd) return settled ? buf : undefined;
      if (want >= MAX_LINE_BYTES) return buf; // a line without an end for 256 MiB is cut here
      want = Math.min(want * 2, MAX_LINE_BYTES, size - offset);
    }
  }

  /** Puts the part object. Returns its stored size. An object with the same plain bytes is adopted. Other bytes are a conflict. */
  private async putObject(key: string, gz: Uint8Array, plainHash: string): Promise<number> {
    if (await this.st(() => this.o.store.exists(key))) {
      const stored = await this.st(() => this.o.store.get(key));
      if (stored) {
        let same = false;
        try {
          same = sha256(gunzipSync(stored)) === plainHash;
        } catch {
          same = false;
        }
        if (same) return stored.byteLength;
      }
      throw new KeyConflict("object key holds other bytes");
    }
    await this.st(() => this.o.store.put(key, gz));
    return gz.byteLength;
  }
}

async function readAt(fh: Awaited<ReturnType<typeof open>>, position: number, length: number): Promise<Uint8Array> {
  const buf = new Uint8Array(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await fh.read(buf, got, length - got, position + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return got === length ? buf : buf.subarray(0, got);
}

const minNull = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.min(a, b));
const maxNull = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b));
