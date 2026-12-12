import { afterEach, describe, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { walkTranscripts, type TranscriptFile } from "../../src/gateway/transcripts/classify.ts";
import { shipperConfigFromEnv } from "../../src/gateway/transcripts/config.ts";
import { openTranscript, UnsafeFile } from "../../src/gateway/transcripts/safe-open.ts";
import { runShipper, renderShipperMetrics } from "../../src/gateway/transcripts/serve.ts";
import { MAX_PART_PLAIN_BYTES, openPart, sealPart, sha256Hex } from "../../src/gateway/transcripts/seal.ts";
import { TranscriptShipper, type ShipperOptions } from "../../src/gateway/transcripts/shipper.ts";
import { AGE, CLAUDE_A, CLAUDE_B, MemoryIndex, MemoryStore, UUID_A, UUID_B, claudeLines, makeRoot, writeRel } from "./transcript-kit.ts";

/** Safety, shutdown, memory and start behaviour of the transcript shipper. All data is synthetic. */

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const tmp = async (): Promise<string> => {
  const d = await mkdtemp(join(tmpdir(), "ais-transcript-safety-"));
  dirs.push(d);
  return d;
};
const root = async (): Promise<string> => {
  const d = await makeRoot();
  dirs.push(d);
  return d;
};

function make(rootDir: string, index = new MemoryIndex(), store = new MemoryStore(), over: Partial<ShipperOptions> = {}) {
  let t = Date.now();
  const logs: string[] = [];
  const shipper = new TranscriptShipper({
    root: rootDir,
    node: "node-a",
    index,
    store,
    concurrency: 1,
    flushGapMs: 0,
    settleMs: 60_000,
    partBytes: 1024 * 1024,
    retryMs: 1000,
    recipient: AGE.recipient,
    now: () => t,
    log: (m) => logs.push(m),
    ...over,
  });
  return { shipper, index, store, logs, clock: { advance: (ms: number) => (t += ms) } };
}

const listed = async (rootDir: string): Promise<TranscriptFile[]> => {
  const out: TranscriptFile[] = [];
  for await (const f of walkTranscripts(rootDir)) out.push(f);
  return out;
};

describe("safe open", () => {
  test("opens a regular file that matches the listing", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    const [f] = await listed(r);
    const o = await openTranscript(r, f!.path, f!);
    expect(o.size).toBe(f!.size);
    await o.fh.close();
  });

  test("a symlink put in place after the listing is refused and its target is never read", async () => {
    const r = await root();
    const outside = await tmp();
    const path = await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    const [f] = await listed(r);
    await writeFile(join(outside, "foreign.jsonl"), "SYNTHETIC_FIXTURE foreign\n");
    await rm(path);
    await symlink(join(outside, "foreign.jsonl"), path);
    await expect(openTranscript(r, path, f!)).rejects.toMatchObject({ name: "UnsafeFile", reason: "symlink" });
  });

  test("a FIFO put in place after the listing is refused without blocking", async () => {
    const r = await root();
    const path = await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    const [f] = await listed(r);
    await rm(path);
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
    const t0 = Date.now();
    await expect(openTranscript(r, path, f!)).rejects.toMatchObject({ reason: "not_regular" });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test("a file swapped for another file (new inode) is refused", async () => {
    const r = await root();
    const path = await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    const [f] = await listed(r);
    // The new file exists before the old one goes, so it cannot get the old inode.
    await writeFile(`${path}.new`, "{}\n");
    await rename(`${path}.new`, path);
    await expect(openTranscript(r, path, f!)).rejects.toMatchObject({ reason: "changed" });
  });

  test("a parent folder swapped for a symlink out of the root is refused, even when the inode matches", async () => {
    const r = await root();
    const outside = await tmp();
    const path = await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    const [f] = await listed(r);
    // A hard link keeps the device and inode of the listing, so only the real path check can see the swap.
    const parent = join(r, "claude", "alpha.projects");
    await mkdir(join(outside, "-srv-example-repo"), { recursive: true });
    await link(path, join(outside, "-srv-example-repo", `${UUID_A}.jsonl`));
    await rename(parent, join(r, "claude", "moved"));
    await symlink(outside, parent);
    await expect(openTranscript(r, path, f!)).rejects.toMatchObject({ reason: "outside_root" });
  });

  test("a missing file is refused as missing", async () => {
    const r = await root();
    const path = await writeRel(r, CLAUDE_A, "x\n");
    const [f] = await listed(r);
    await rm(path);
    await expect(openTranscript(r, path, f!)).rejects.toBeInstanceOf(UnsafeFile);
    await expect(openTranscript(r, path, f!)).rejects.toMatchObject({ reason: "missing" });
  });
});

describe("listing ignores symlinks", () => {
  test("a symlinked file and a symlinked folder are not transcripts", async () => {
    const r = await root();
    const outside = await tmp();
    await writeFile(join(outside, "a.jsonl"), "{}\n");
    await mkdir(join(r, "claude", "alpha", "projects", "-srv-example-repo"), { recursive: true });
    await symlink(join(outside, "a.jsonl"), join(r, "claude", "alpha", "projects", "-srv-example-repo", `${UUID_A}.jsonl`));
    await mkdir(join(outside, "-srv-other"), { recursive: true });
    await writeFile(join(outside, "-srv-other", `${UUID_B}.jsonl`), "{}\n");
    await symlink(join(outside, "-srv-other"), join(r, "claude", "alpha", "projects", "-srv-other"));
    expect(await listed(r)).toHaveLength(0);
  });
});

describe("the shipper skips an unsafe swap and goes on", () => {
  test("a file swapped for a symlink between the listing and the open ships nothing; the other file ships", async () => {
    const r = await root();
    const outside = await tmp();
    await writeFile(join(outside, "foreign.jsonl"), "SYNTHETIC_FIXTURE foreign secret\n");
    const a = await writeRel(r, CLAUDE_A, claudeLines("a", 0, 3).join("\n") + "\n");
    const b = await writeRel(r, CLAUDE_B, claudeLines("b", 0, 3).join("\n") + "\n");
    // A is newer, so it ships first (one worker). During its upload, B is swapped for a symlink.
    const store = new MemoryStore();
    const put = store.put.bind(store);
    store.put = async (key, bytes) => {
      await put(key, bytes);
      await rm(b);
      await symlink(join(outside, "foreign.jsonl"), b);
    };
    const { utimes } = await import("node:fs/promises");
    await utimes(a, new Date(), new Date());
    await utimes(b, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
    const { shipper, index, logs } = make(r, undefined, store);
    const res = await shipper.scanOnce();
    expect(res.failures).toBe(0);
    expect(shipper.unsafeSkips).toBe(1);
    expect(logs.join("\n")).toContain("skipped (");
    expect(index.files.filter((f) => f.shippedBytes > 0)).toHaveLength(1);
    expect(store.puts).toHaveLength(1);
    expect(renderShipperMetrics(shipper, "node-a")).toContain('ais_transcript_files_skipped_unsafe_total{node="node-a"} 1');
    // Nothing in the logs names a path.
    expect(logs.join("\n")).not.toContain(r);
  });
});

describe("a file that vanishes is gone, not unsafe", () => {
  test("a file deleted after the listing counts as gone and not as unsafe; a symlink swap still counts as unsafe", async () => {
    const r = await root();
    const outside = await tmp();
    await writeFile(join(outside, "foreign.jsonl"), "SYNTHETIC_FIXTURE foreign secret\n");
    const a = await writeRel(r, CLAUDE_A, claudeLines("a", 0, 3).join("\n") + "\n");
    const b = await writeRel(r, CLAUDE_B, claudeLines("b", 0, 3).join("\n") + "\n");
    const { utimes } = await import("node:fs/promises");
    await utimes(a, new Date(), new Date());
    await utimes(b, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
    const store = new MemoryStore();
    const put = store.put.bind(store);
    store.put = async (key, bytes) => {
      await put(key, bytes);
      await rm(b);
    };
    const { shipper } = make(r, undefined, store);
    const res = await shipper.scanOnce();
    expect(res.failures).toBe(0);
    expect(shipper.goneSkips).toBe(1);
    expect(shipper.unsafeSkips).toBe(0);
    const text = renderShipperMetrics(shipper, "node-a");
    expect(text).toContain('ais_transcript_files_gone_total{node="node-a"} 1');
    expect(text).toContain('ais_transcript_files_skipped_unsafe_total{node="node-a"} 0');
    expect(text).toContain("# HELP ais_transcript_files_gone_total");
  });
});

describe("empty or missing root", () => {
  test("never completes the import, and the metric shows the root is empty", async () => {
    const r = await root();
    const { shipper, index } = make(r);
    const res = await shipper.scanOnce();
    expect(res).toMatchObject({ filesTotal: 0, complete: false });
    expect(index.nodes.get("node-a")!.importCompleteAtMs).toBeNull();
    expect(shipper.rootEmpty).toBe(true);
    expect(renderShipperMetrics(shipper, "node-a")).toContain('ais_transcript_root_empty{node="node-a"} 1');
    const gone = make(join(r, "not-mounted"));
    expect((await gone.shipper.scanOnce()).complete).toBe(false);
    expect(gone.shipper.rootEmpty).toBe(true);
    // Once a file exists and ships, the import completes and the metric clears.
    await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    await shipper.scanOnce();
    expect(index.nodes.get("node-a")!.importCompleteAtMs).not.toBeNull();
    expect(shipper.rootEmpty).toBe(false);
  });
});

describe("shutdown", () => {
  test("an interrupted walk saves no partial total and cannot complete the import", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    await writeRel(r, CLAUDE_B, claudeLines("b", 0, 2).join("\n") + "\n");
    const index = new MemoryIndex();
    const store = new MemoryStore();
    store.failPut = (key) => key.includes(UUID_B);
    const first = await make(r, index, store).shipper.scanOnce();
    expect(first).toMatchObject({ filesTotal: 2, filesShipped: 1, complete: false });
    store.failPut = undefined;
    const saved = index.nodes.get("node-a")!.filesTotal;

    const files = await listed(r);
    const interrupted = make(r, index, store, {
      walk: async function* () {
        yield files.find((f) => f.sessionId === UUID_A)!;
        interrupted.shipper.requestStop();
        yield files.find((f) => f.sessionId === UUID_B)!;
      },
    });
    expect(await interrupted.shipper.scanOnce()).toMatchObject({ shippedParts: 0, complete: false });
    expect(index.nodes.get("node-a")!.filesTotal).toBe(saved);
    expect(index.nodes.get("node-a")!.importCompleteAtMs).toBeNull();

    const resumed = make(r, index, store);
    expect(await resumed.shipper.scanOnce()).toMatchObject({ filesTotal: 2, filesShipped: 2, shippedParts: 1, complete: true });
    const completedAt = index.nodes.get("node-a")!.importCompleteAtMs;
    expect(completedAt).not.toBeNull();
    expect(await resumed.shipper.scanOnce()).toMatchObject({ filesTotal: 2, filesShipped: 2, shippedParts: 0, complete: true });
    expect(index.nodes.get("node-a")!.importCompleteAtMs).toBe(completedAt);
    expect(store.puts).toHaveLength(2);
  });

  test("a live file at the end of a list over 64 files ships before the older backlog", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    await writeRel(r, CLAUDE_B, claudeLines("b", 0, 2).join("\n") + "\n");
    const files = await listed(r);
    const backlog = { ...files.find((f) => f.sessionId === UUID_A)!, mtimeMs: 1_000 };
    const live = { ...files.find((f) => f.sessionId === UUID_B)!, mtimeMs: 9_000_000 };
    const scan = make(r, undefined, undefined, {
      walk: async function* () {
        yield backlog;
        for (let i = 0; i < 70; i += 1) yield { ...backlog, sessionId: `empty-${i}`, size: 0, mtimeMs: 2_000 + i };
        yield live;
      },
    });
    expect(await scan.shipper.scanOnce()).toMatchObject({ filesTotal: 72, filesShipped: 72, shippedParts: 2, complete: true });
    expect(scan.store.puts[0]).toContain(UUID_B);
    expect(scan.store.puts[1]).toContain(UUID_A);
  });

  test("a stop during shipping keeps full totals, never complete, and recovery finishes", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    await writeRel(r, CLAUDE_B, claudeLines("b", 0, 2).join("\n") + "\n");
    const index = new MemoryIndex();
    const store = new MemoryStore();
    const a = make(r, index, store);
    const put = store.put.bind(store);
    store.put = async (key, bytes) => {
      await put(key, bytes);
      a.shipper.requestStop();
    };
    const out = await a.shipper.scanOnce();
    expect(out).toMatchObject({ filesTotal: 2, filesShipped: 1, shippedParts: 1, complete: false });
    expect(index.nodes.get("node-a")!.importCompleteAtMs).toBeNull();
    const b = make(r, index, store);
    store.put = put;
    expect(await b.shipper.scanOnce()).toMatchObject({ filesTotal: 2, filesShipped: 2, shippedParts: 1, complete: true });
  });

  test("a file missing at ship time stays unshipped, blocks completion and recovers on the next pass", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    await writeRel(r, CLAUDE_B, claudeLines("b", 0, 2).join("\n") + "\n");
    const files = await listed(r);
    const gone = files.find((f) => f.sessionId === UUID_B)!;
    const index = new MemoryIndex();
    const store = new MemoryStore();
    const a = make(r, index, store, {
      walk: async function* () {
        yield files.find((f) => f.sessionId === UUID_A)!;
        yield { ...gone, path: join(r, "vanished.jsonl") };
      },
    });
    expect(await a.shipper.scanOnce()).toMatchObject({ filesTotal: 2, filesShipped: 1, complete: false });
    expect(index.nodes.get("node-a")!.importCompleteAtMs).toBeNull();
    const b = make(r, index, store);
    expect(await b.shipper.scanOnce()).toMatchObject({ filesTotal: 2, filesShipped: 2, complete: true });
  });

  test("a stop request ends the pass between files, within one part", async () => {
    const r = await root();
    for (let i = 0; i < 40; i += 1) {
      const id = `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`;
      await writeRel(r, `claude/alpha/projects/-srv-example-repo/${id}.jsonl`, claudeLines("a", 0, 3).join("\n") + "\n");
    }
    const store = new MemoryStore();
    const put = store.put.bind(store);
    let shipper!: TranscriptShipper;
    store.put = async (key, bytes) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      await put(key, bytes);
      shipper.requestStop();
    };
    const made = make(r, undefined, store, { concurrency: 2 });
    shipper = made.shipper;
    const t0 = Date.now();
    const res = await shipper.scanOnce();
    const ms = Date.now() - t0;
    // At most the two files in flight finish; the other 38 are never started.
    expect(res.shippedParts).toBeLessThanOrEqual(2);
    expect(store.puts.length).toBeLessThanOrEqual(2);
    expect(ms).toBeLessThan(1500);
  });

  test("a stop request ends a file between parts", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, claudeLines("a", 0, 400).join("\n") + "\n");
    const store = new MemoryStore();
    const put = store.put.bind(store);
    let shipper!: TranscriptShipper;
    store.put = async (key, bytes) => {
      await put(key, bytes);
      shipper.requestStop();
    };
    const made = make(r, undefined, store, { partBytes: 4096 });
    shipper = made.shipper;
    await shipper.scanOnce();
    expect(store.puts).toHaveLength(1);
  });

  test("stop() returns within the deadline even when a store call never ends, and says the work was abandoned", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, claudeLines("a", 0, 3).join("\n") + "\n");
    const store = new MemoryStore();
    let entered!: () => void;
    const inPut = new Promise<void>((resolve) => (entered = resolve));
    let free!: () => void;
    store.put = () => {
      entered();
      return new Promise<void>((resolve) => (free = resolve));
    };
    const { shipper } = make(r, undefined, store);
    const cfg = shipperConfigFromEnv(env({ AIS_TRANSCRIPT_HEALTH_PORT: "0", AIS_TRANSCRIPT_SCAN_SECONDS: "1" }));
    const running = await runShipper(shipper, cfg, { log: () => undefined, stopDeadlineMs: 400 });
    await inPut;
    const t0 = Date.now();
    const out = await running.stop();
    const ms = Date.now() - t0;
    expect(out.clean).toBe(false);
    expect(ms).toBeGreaterThanOrEqual(350);
    expect(ms).toBeLessThan(1500);
    // The test frees the stuck call so that it closes its file (the real process just exits).
    free();
    await Bun.sleep(50);
  });

  test("stop() with an idle loop returns at once", async () => {
    const r = await root();
    const { shipper } = make(r);
    const cfg = shipperConfigFromEnv(env({ AIS_TRANSCRIPT_HEALTH_PORT: "0", AIS_TRANSCRIPT_SCAN_SECONDS: "30" }));
    const running = await runShipper(shipper, cfg, { log: () => undefined });
    await Bun.sleep(100);
    const t0 = Date.now();
    expect((await running.stop()).clean).toBe(true);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

const env = (over: Record<string, string> = {}): Record<string, string> => ({
  AIS_TRANSCRIPT_ROOT: "/agent-identities",
  AIS_TRANSCRIPT_NODE: "node-a",
  AIS_TRANSCRIPT_STORE_URL: "http://store.example.com",
  AIS_TRANSCRIPT_AGE_RECIPIENT: AGE.recipient,
  AIS_TRANSCRIPT_ACCESS_KEY_ID: "SYNTHETIC_FIXTURE_id",
  AIS_TRANSCRIPT_SECRET_ACCESS_KEY: "SYNTHETIC_FIXTURE_key",
  AIS_GATEWAY_DATABASE_URL: "postgres://u:SYNTHETIC_FIXTURE@db.example.com/x",
  ...over,
});

describe("start steps and liveness", () => {
  test("a start step that fails is retried in the process; liveness stays green and the index metric reads 0 until it works", async () => {
    const r = await root();
    const cfg = shipperConfigFromEnv(env({ AIS_TRANSCRIPT_HEALTH_PORT: "0", AIS_TRANSCRIPT_SCAN_SECONDS: "1" }));
    let attempts = 0;
    const logs: string[] = [];
    const running = await runShipper(
      async () => {
        attempts += 1;
        if (attempts < 3) throw new Error("database down");
        return make(r).shipper;
      },
      cfg,
      { log: (m) => logs.push(m), startRetryMs: 30 },
    );
    const base = `http://127.0.0.1:${running.port}`;
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect(await (await fetch(`${base}/metrics`)).text()).toContain('ais_transcript_index_up{node="node-a"} 0');
    const deadline = Date.now() + 5000;
    while (attempts < 3 && Date.now() < deadline) await Bun.sleep(20);
    await Bun.sleep(200);
    expect(attempts).toBe(3);
    expect(logs.filter((l) => l.includes("start step failed"))).toHaveLength(2);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await running.stop()).clean).toBe(true);
  });
});

describe("memory bound", () => {
  test("two parts over the normal size are never built at once, whatever the worker count", async () => {
    const r = await root();
    const big = `{"type":"user","message":{"role":"user","content":"${"x".repeat(3 * 1024 * 1024)}"}}\n`;
    for (let i = 0; i < 4; i += 1) {
      const id = `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`;
      await writeRel(r, `claude/alpha/projects/-srv-example-repo/${id}.jsonl`, big);
    }
    const store = new MemoryStore();
    const put = store.put.bind(store);
    let live = 0;
    let peak = 0;
    store.put = async (key, bytes) => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((resolve) => setTimeout(resolve, 30));
      await put(key, bytes);
      live -= 1;
    };
    // The part size is 64 KiB, so each 3 MiB line takes the large-part path.
    const { shipper, index } = make(r, undefined, store, { concurrency: 4, partBytes: 64 * 1024 });
    const res = await shipper.scanOnce();
    expect(res.failures).toBe(0);
    expect(index.files.filter((f) => f.shippedBytes > 0)).toHaveLength(4);
    expect(peak).toBe(1);
  });

  test("a line longer than the 32 MiB cap is cut at the cap, and no part is above it", async () => {
    const r = await root();
    const path = join(r, "pi", "p1", "sessions", "b");
    await mkdir(path, { recursive: true });
    const over = 32 * 1024 * 1024 + 4096;
    await writeFile(join(path, "2026-03-01_abc.jsonl"), new Uint8Array(over).fill(120));
    const { shipper, index } = make(r, undefined, undefined, { settleMs: 0 });
    await shipper.scanOnce();
    const parts = index.parts.get(index.files[0]!.id)!;
    expect(parts.length).toBeGreaterThanOrEqual(1);
    for (const p of parts) expect(p.plainBytes).toBeLessThanOrEqual(MAX_PART_PLAIN_BYTES);
    expect(index.files[0]!.shippedBytes).toBe(over);
  }, 60_000);
});

describe("seal", () => {
  const text = new TextEncoder().encode(claudeLines("a", 0, 4).join("\n") + "\n");
  const want = { plainBytes: text.byteLength, sha256: sha256Hex(text), encrypted: true };

  test("round trips, and the stored bytes hold no plain text", async () => {
    const sealed = await sealPart(text, AGE.recipient);
    expect(Buffer.from(sealed.stored).includes(Buffer.from("Prompt 0"))).toBe(false);
    expect(await openPart(sealed.stored, { ...want, storedSha256: sealed.storedSha256 }, AGE.identity)).toEqual(text);
  });

  test("refuses damaged, swapped, over-long and over-cap parts, and a wrong or missing key", async () => {
    const sealed = await sealPart(text, AGE.recipient);
    const other = await sealPart(text, AGE.recipient);
    await expect(openPart(other.stored, { ...want, storedSha256: sealed.storedSha256 }, AGE.identity)).rejects.toMatchObject({ kind: "integrity" });
    await expect(openPart(sealed.stored, { ...want, storedSha256: sealed.storedSha256 }, undefined)).rejects.toMatchObject({ kind: "decrypt" });
    const { generateIdentity } = await import("age-encryption");
    await expect(openPart(sealed.stored, { ...want, storedSha256: sealed.storedSha256 }, await generateIdentity())).rejects.toMatchObject({ kind: "decrypt" });
    // The row claims fewer plain bytes than the object holds: the decode stops at the limit and the part is refused.
    await expect(openPart(sealed.stored, { ...want, plainBytes: 10, storedSha256: sealed.storedSha256 }, AGE.identity)).rejects.toMatchObject({ kind: "integrity" });
    await expect(openPart(sealed.stored, { ...want, plainBytes: MAX_PART_PLAIN_BYTES + 1, storedSha256: sealed.storedSha256 }, AGE.identity)).rejects.toMatchObject({ kind: "too_large" });
    await expect(openPart(new Uint8Array(MAX_PART_PLAIN_BYTES + 4 * 1024 * 1024), want, AGE.identity)).rejects.toMatchObject({ kind: "too_large" });
  });

  test("a part stored before encryption (gzip only) still reads", async () => {
    const gz = Bun.gzipSync(text);
    expect(await openPart(gz, { ...want, encrypted: false }, undefined)).toEqual(text);
  });
});
