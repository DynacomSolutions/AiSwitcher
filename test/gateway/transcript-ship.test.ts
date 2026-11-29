import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFile, chmod, readdir, readFile, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { classifyTranscript, keySegment, partObjectKey } from "../../src/gateway/transcripts/classify.ts";
import { missingReaderSettings, readerConfigFromEnv, shipperConfigFromEnv } from "../../src/gateway/transcripts/config.ts";
import { renderShipperMetrics } from "../../src/gateway/transcripts/serve.ts";
import { TranscriptShipper, type ShipperOptions } from "../../src/gateway/transcripts/shipper.ts";
import { CLAUDE_A, CLAUDE_B, CODEX_C, MemoryIndex, MemoryStore, UUID_A, claudeLines, makeRoot, ts, writeRel } from "./transcript-kit.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) {
    await unlock(r);
    await rm(r, { recursive: true, force: true });
  }
});

async function unlock(d: string): Promise<void> {
  await chmod(d, 0o755).catch(() => undefined);
  for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory()) await unlock(join(d, e.name));
    else await chmod(join(d, e.name), 0o644).catch(() => undefined);
  }
}

async function root(): Promise<string> {
  const r = await makeRoot();
  roots.push(r);
  return r;
}

const sha = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");

function make(rootDir: string, index = new MemoryIndex(), store = new MemoryStore(), over: Partial<ShipperOptions> = {}) {
  let t = Date.now();
  const clock = { advance: (ms: number) => (t += ms) };
  const shipper = new TranscriptShipper({
    root: rootDir,
    node: "node-a",
    index,
    store,
    concurrency: 2,
    flushGapMs: 0,
    settleMs: 60_000,
    partBytes: 1024 * 1024,
    retryMs: 1000,
    now: () => t,
    log: () => undefined,
    ...over,
  });
  return { shipper, index, store, clock };
}

/** Every file under a folder with size, mtime and content hash, plus the directory names: the shipper must change none. */
async function snapshot(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        out.push(`dir ${p}`);
        await walk(p);
      } else {
        const st = await stat(p);
        out.push(`file ${p} ${st.size} ${st.mtimeMs} ${sha(await readFile(p))}`);
      }
    }
  };
  await walk(dir);
  return out.sort();
}

const plainOf = (store: MemoryStore, keys: string[]): string => keys.map((k) => new TextDecoder().decode(gunzipSync(store.objects.get(k)!))).join("");

describe("classifyTranscript", () => {
  test("maps tool folders to tool, identity, project key and session", () => {
    expect(classifyTranscript(CLAUDE_A)).toEqual({ tool: "claude", identity: "alpha", projectKey: "-srv-example-repo", sessionId: UUID_A });
    expect(classifyTranscript(`claude/alpha/projects/-srv-p/${UUID_A}/subagents/deep/agent-a1.jsonl`)).toEqual({ tool: "claude", identity: "alpha", projectKey: "-srv-p", sessionId: `${UUID_A}/a1` });
    expect(classifyTranscript(CODEX_C)?.sessionId).toBe("33333333-3333-4333-8333-333333333333");
    expect(classifyTranscript("pi/p1/sessions/bucket/2026-03-01_abc.jsonl")).toEqual({ tool: "pi", identity: "p1", projectKey: "bucket", sessionId: "abc" });
    expect(classifyTranscript("grok/g1/sessions/b/sess-1/chat_history.jsonl")).toEqual({ tool: "grok", identity: "g1", projectKey: "b", sessionId: "sess-1" });
    expect(classifyTranscript("kimi/k1/sessions/s1/agents/agent-2/wire.jsonl")?.sessionId).toBe("s1/agent-2");
  });

  test("leaves out other files, hidden paths and database tools", () => {
    expect(classifyTranscript("claude/alpha/history.jsonl")).toBeUndefined();
    expect(classifyTranscript("claude/alpha/projects/key/notes/readme.jsonl")).toBeUndefined();
    expect(classifyTranscript("claude/alpha/.hidden/projects/k/a.jsonl")).toBeUndefined();
    expect(classifyTranscript("codex/beta/session_index.jsonl")).toBeUndefined();
    expect(classifyTranscript("zai/z1/sessions/a.jsonl")).toBeUndefined();
  });

  test("object keys follow tool/identity/project-key/session-id/offset-end", () => {
    const ref = { tool: "claude", identity: "alpha", projectKey: "-srv-p", sessionId: "s1" };
    expect(partObjectKey(ref, 0, 0, 120)).toBe("claude/alpha/-srv-p/s1/0-120.jsonl.gz");
    expect(partObjectKey(ref, 2, 120, 300)).toBe("claude/alpha/-srv-p/s1/g2/120-300.jsonl.gz");
    expect(keySegment("a/b")).toBe("a%2Fb");
    expect(keySegment("..")).toBe("%2E%2E");
  });
});

describe("config", () => {
  const env = {
    AIS_TRANSCRIPT_ROOT: "/agent-identities",
    AIS_TRANSCRIPT_NODE: "node-a",
    AIS_TRANSCRIPT_STORE_URL: "http://store.example.com",
    AIS_TRANSCRIPT_ACCESS_KEY_ID: "SYNTHETIC_FIXTURE_id",
    AIS_TRANSCRIPT_SECRET_ACCESS_KEY: "SYNTHETIC_FIXTURE_key",
    AIS_GATEWAY_DATABASE_URL: "postgres://u:SYNTHETIC_FIXTURE@db.example.com/x",
  };

  test("the shipper reads its settings and defaults the bucket", () => {
    const c = shipperConfigFromEnv(env);
    expect(c.store.bucket).toBe("ais-agent-transcripts");
    expect(c.healthPort).toBe(9464);
    expect(c.concurrency).toBe(3);
  });

  test("a missing setting names the variable only", () => {
    const { AIS_TRANSCRIPT_NODE: _omit, ...rest } = env;
    expect(() => shipperConfigFromEnv(rest)).toThrow("AIS_TRANSCRIPT_NODE is not set");
    expect(() => shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_SECRET_ACCESS_KEY: "" })).toThrow(/^AIS_TRANSCRIPT_SECRET_ACCESS_KEY is not set$/);
  });

  test("the console reader prefers the read key and falls back to the shipper key", () => {
    expect(missingReaderSettings({})).toContain("AIS_TRANSCRIPT_STORE_URL");
    const shared = readerConfigFromEnv(env)!;
    expect(shared.store.accessKeyId).toBe("SYNTHETIC_FIXTURE_id");
    const ro = readerConfigFromEnv({ ...env, AIS_TRANSCRIPT_READ_ACCESS_KEY_ID: "SYNTHETIC_FIXTURE_ro", AIS_TRANSCRIPT_READ_SECRET_ACCESS_KEY: "SYNTHETIC_FIXTURE_rokey" })!;
    expect(ro.store.accessKeyId).toBe("SYNTHETIC_FIXTURE_ro");
    expect(readerConfigFromEnv({ AIS_TRANSCRIPT_STORE_URL: "x" })).toBeUndefined();
  });
});

describe("transcript shipper", () => {
  test("ships a file as one part under the documented key, with sha256 and event times", async () => {
    const r = await root();
    const text = claudeLines("a", 0, 6).join("\n") + "\n";
    await writeRel(r, CLAUDE_A, text);
    const { shipper, index, store } = make(r);
    const res = await shipper.scanOnce();
    const key = `claude/alpha/-srv-example-repo/${UUID_A}/0-${Buffer.byteLength(text)}.jsonl.gz`;
    expect([...store.objects.keys()]).toEqual([key]);
    expect(plainOf(store, [key])).toBe(text);
    const f = index.files[0]!;
    expect(f).toMatchObject({ node: "node-a", tool: "claude", identity: "alpha", projectKey: "-srv-example-repo", sessionId: UUID_A, generation: 0, shippedBytes: Buffer.byteLength(text), relPath: CLAUDE_A });
    const part = index.parts.get(f.id)![0]!;
    expect(part).toMatchObject({ startOffset: 0, endOffset: Buffer.byteLength(text), sha256: sha(text), lines: 6, objectKey: key });
    expect(part.firstEventAtMs).toBe(Date.parse(ts(0)));
    expect(part.lastEventAtMs).toBe(Date.parse(ts(5)));
    expect(res).toMatchObject({ shippedParts: 1, failures: 0, filesTotal: 1, filesShipped: 1, complete: true });
  });

  test("resumes from the index after a restart and appends only the new bytes as a new part", async () => {
    const r = await root();
    const first = claudeLines("a", 0, 4).join("\n") + "\n";
    const path = await writeRel(r, CLAUDE_A, first);
    const a = make(r);
    await a.shipper.scanOnce();
    expect(a.store.puts).toHaveLength(1);

    // A new process with the same index and store: nothing is shipped again.
    const b = make(r, a.index, a.store);
    expect((await b.shipper.scanOnce()).shippedParts).toBe(0);
    expect(a.store.puts).toHaveLength(1);

    const more = claudeLines("a", 4, 3).join("\n") + "\n";
    await appendFile(path, more);
    const c = make(r, a.index, a.store);
    expect((await c.shipper.scanOnce()).shippedParts).toBe(1);
    const k1 = `claude/alpha/-srv-example-repo/${UUID_A}/0-${Buffer.byteLength(first)}.jsonl.gz`;
    const k2 = `claude/alpha/-srv-example-repo/${UUID_A}/${Buffer.byteLength(first)}-${Buffer.byteLength(first) + Buffer.byteLength(more)}.jsonl.gz`;
    expect(a.store.puts).toEqual([k1, k2]);
    expect(plainOf(a.store, [k1, k2])).toBe(first + more);
    expect(a.index.files[0]!.shippedBytes).toBe(Buffer.byteLength(first + more));
  });

  test("cuts parts at line ends and ships a file larger than one part as contiguous parts", async () => {
    const r = await root();
    const text = claudeLines("a", 0, 40).join("\n") + "\n";
    await writeRel(r, CLAUDE_A, text);
    const { shipper, index, store } = make(r, undefined, undefined, { partBytes: 4096 });
    await shipper.scanOnce();
    const parts = index.parts.get(index.files[0]!.id)!;
    expect(parts.length).toBeGreaterThan(1);
    let at = 0;
    for (const p of parts) {
      expect(p.startOffset).toBe(at);
      at = p.endOffset;
      expect(new TextDecoder().decode(gunzipSync(store.objects.get(p.objectKey)!)).endsWith("\n")).toBe(true);
    }
    expect(at).toBe(Buffer.byteLength(text));
    expect(plainOf(store, parts.map((p) => p.objectKey))).toBe(text);
  });

  test("holds an unfinished last line of a live file until it ends or the file settles", async () => {
    const r = await root();
    const done = claudeLines("a", 0, 2).join("\n") + "\n";
    const path = await writeRel(r, CLAUDE_A, done + '{"type":"user","mess');
    const { shipper, index, store, clock } = make(r);
    await shipper.scanOnce();
    expect(index.files[0]!.shippedBytes).toBe(Buffer.byteLength(done));
    expect(store.puts).toHaveLength(1);
    // The file has no write for longer than the settle time: the torn last line ships too, so no byte stays pending.
    await utimes(path, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    clock.advance(1000);
    const res = await shipper.scanOnce();
    expect(res.shippedParts).toBe(1);
    expect(res.bytesShipped).toBe(res.bytesTotal);
  });

  test("never writes, renames, truncates or deletes a local file (read-only root)", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, claudeLines("a", 0, 5).join("\n") + "\n");
    await writeRel(r, CLAUDE_B, claudeLines("b", 0, 5).join("\n") + "\n");
    await writeRel(r, CODEX_C, claudeLines("c", 0, 3).join("\n") + "\n");
    await writeRel(r, "claude/alpha/credentials.json", "{}");
    const lock = async (d: string): Promise<void> => {
      for (const e of await readdir(d, { withFileTypes: true })) {
        if (e.isDirectory()) await lock(join(d, e.name));
        else await chmod(join(d, e.name), 0o444);
      }
      await chmod(d, 0o555);
    };
    await lock(r);
    const before = await snapshot(r);
    const { shipper, store } = make(r);
    const res = await shipper.scanOnce();
    expect(res.failures).toBe(0);
    expect(store.objects.size).toBe(3);
    // Content, size, modification times and names are unchanged (a write to a read-only tree would have failed).
    expect(await snapshot(r)).toEqual(before);
  });

  test("a file that shrinks is marked diverged and ships as a new generation; old objects stay", async () => {
    const r = await root();
    const path = await writeRel(r, CLAUDE_A, claudeLines("old", 0, 8).join("\n") + "\n");
    const a = make(r);
    await a.shipper.scanOnce();
    const oldKeys = [...a.store.objects.keys()];
    const oldHash = new Map(oldKeys.map((k) => [k, sha(a.store.objects.get(k)!)]));

    const fresh = claudeLines("new", 0, 3).join("\n") + "\n";
    await writeFile(path, fresh);
    const res = await make(r, a.index, a.store).shipper.scanOnce();
    expect(res.failures).toBe(0);
    const [g0, g1] = a.index.files;
    expect(g0!.diverged).toContain("shrank");
    expect(g0!.generation).toBe(0);
    expect(g1).toMatchObject({ generation: 1, shippedBytes: Buffer.byteLength(fresh) });
    expect(a.store.objects.has(`claude/alpha/-srv-example-repo/${UUID_A}/g1/0-${Buffer.byteLength(fresh)}.jsonl.gz`)).toBe(true);
    for (const k of oldKeys) expect(sha(a.store.objects.get(k)!)).toBe(oldHash.get(k)!);
    expect(res.filesDiverged).toBe(1);
  });

  test("a file whose shipped bytes changed in place is diverged too", async () => {
    const r = await root();
    const text = claudeLines("old", 0, 8).join("\n") + "\n";
    const path = await writeRel(r, CLAUDE_A, text);
    const a = make(r);
    await a.shipper.scanOnce();
    // Other bytes before the cursor (the head), then an append.
    await writeFile(path, text.replace("Prompt 0 old", "Prompt 0 NEW") + claudeLines("x", 8, 2).join("\n") + "\n");
    await make(r, a.index, a.store).shipper.scanOnce();
    expect(a.index.files).toHaveLength(2);
    expect(a.index.files[0]!.diverged).toBeTruthy();
    expect(a.index.files[1]!.generation).toBe(1);
    expect(a.index.files[1]!.shippedBytes).toBeGreaterThan(Buffer.byteLength(text));
  });

  test("a file that shrinks to nothing diverges without a crash", async () => {
    const r = await root();
    const path = await writeRel(r, CLAUDE_A, claudeLines("old", 0, 3).join("\n") + "\n");
    const a = make(r);
    await a.shipper.scanOnce();
    await truncate(path, 0);
    const res = await make(r, a.index, a.store).shipper.scanOnce();
    expect(res.failures).toBe(0);
    expect(a.index.files[0]!.diverged).toContain("shrank");
  });

  test("an object that holds other bytes is never overwritten: the part moves to a new generation", async () => {
    const r = await root();
    const text = claudeLines("a", 0, 3).join("\n") + "\n";
    await writeRel(r, CLAUDE_A, text);
    const store = new MemoryStore();
    const key = `claude/alpha/-srv-example-repo/${UUID_A}/0-${Buffer.byteLength(text)}.jsonl.gz`;
    store.objects.set(key, new Uint8Array([1, 2, 3]));
    const { shipper, index } = make(r, undefined, store);
    const res = await shipper.scanOnce();
    expect(res.failures).toBe(0);
    expect([...store.objects.get(key)!]).toEqual([1, 2, 3]);
    expect(index.files.map((f) => f.generation)).toEqual([0, 1]);
    expect(store.puts).toEqual([`claude/alpha/-srv-example-repo/${UUID_A}/g1/0-${Buffer.byteLength(text)}.jsonl.gz`]);
  });

  test("after a crash between the object and the index row, the next pass adopts the object", async () => {
    const r = await root();
    const text = claudeLines("a", 0, 3).join("\n") + "\n";
    await writeRel(r, CLAUDE_A, text);
    const index = new MemoryIndex();
    const store = new MemoryStore();
    index.failCommits = 1;
    const first = await make(r, index, store).shipper.scanOnce();
    expect(first.failures).toBe(1);
    expect(store.puts).toHaveLength(1);
    expect(index.files[0]!.shippedBytes).toBe(0);
    const b = make(r, index, store);
    b.clock.advance(60_000);
    const second = await b.shipper.scanOnce();
    expect(second.failures).toBe(0);
    expect(store.puts).toHaveLength(1); // adopted, not written twice
    expect(index.files[0]!.shippedBytes).toBe(Buffer.byteLength(text));
  });

  test("import progress counts files and bytes, keeps a failing file pending and retries it later", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, claudeLines("a", 0, 4).join("\n") + "\n");
    await writeRel(r, CLAUDE_B, claudeLines("b", 0, 4).join("\n") + "\n");
    await writeRel(r, CODEX_C, claudeLines("c", 0, 4).join("\n") + "\n");
    const { shipper, index, store, clock } = make(r);
    store.failPut = (k) => k.startsWith("codex/");
    const res = await shipper.scanOnce();
    expect(res).toMatchObject({ filesTotal: 3, filesShipped: 2, failures: 1, complete: false });
    expect(res.bytesShipped).toBeLessThan(res.bytesTotal);
    const state = index.nodes.get("node-a")!;
    expect(state).toMatchObject({ filesTotal: 3, filesShipped: 2, failures: 1, importCompleteAtMs: null });
    expect(state.lastError).toBe("object store put failed (EIO)");
    expect(shipper.failuresTotal).toBe(1);
    const text = renderShipperMetrics(shipper, "node-a");
    expect(text).toContain('ais_transcript_files_pending{node="node-a"} 1');
    expect(text).toMatch(/ais_transcript_bytes_pending\{node="node-a"\} [1-9]/);
    expect(text).toContain('ais_transcript_ship_failures_total{node="node-a"} 1');
    expect(text).toMatch(/ais_transcript_last_ship_timestamp_seconds\{node="node-a"\} [1-9]\d+/);

    // The failed file waits for its back-off, then ships, and the import is complete.
    store.failPut = undefined;
    expect((await shipper.scanOnce()).shippedParts).toBe(0);
    clock.advance(60_000);
    const done = await shipper.scanOnce();
    expect(done).toMatchObject({ shippedParts: 1, filesShipped: 3, complete: true });
    expect(index.nodes.get("node-a")!.importCompleteAtMs).not.toBeNull();
    expect(renderShipperMetrics(shipper, "node-a")).toContain('ais_transcript_files_pending{node="node-a"} 0');
  });

  test("a live file ships at most once per flush gap", async () => {
    const r = await root();
    const path = await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    const { shipper, store, clock } = make(r, undefined, undefined, { flushGapMs: 30_000 });
    await shipper.scanOnce();
    await appendFile(path, claudeLines("a", 2, 2).join("\n") + "\n");
    await shipper.scanOnce();
    expect(store.puts).toHaveLength(1);
    clock.advance(31_000);
    await shipper.scanOnce();
    expect(store.puts).toHaveLength(2);
  });

  test("health fails when the loop is stuck or the store or index stay unreachable", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    const { shipper, index, store, clock } = make(r);
    const min = 60_000;
    await shipper.scanOnce();
    expect(shipper.health(10 * min, 10 * min).ok).toBe(true);

    clock.advance(11 * min);
    expect(shipper.health(10 * min, 10 * min).reasons.join()).toContain("no ship loop progress");
    shipper.beat();
    expect(shipper.health(10 * min, 10 * min).ok).toBe(true);

    store.down = true;
    await expect(shipper.scanOnce()).rejects.toThrow();
    clock.advance(11 * min);
    shipper.beat();
    expect(shipper.health(10 * min, 10 * min).reasons.join()).toContain("object store unreachable");
    store.down = false;
    await shipper.scanOnce();
    expect(shipper.health(10 * min, 10 * min).ok).toBe(true);

    index.down = true;
    await expect(shipper.scanOnce()).rejects.toThrow();
    clock.advance(11 * min);
    shipper.beat();
    expect(shipper.health(10 * min, 10 * min).reasons.join()).toContain("index database unreachable");
  });

  test("a short outage does not fail the health check", async () => {
    const r = await root();
    const { shipper, store, clock } = make(r);
    await shipper.scanOnce();
    store.down = true;
    await expect(shipper.scanOnce()).rejects.toThrow();
    clock.advance(2 * 60_000);
    shipper.beat();
    expect(shipper.health(10 * 60_000, 10 * 60_000).ok).toBe(true);
  });
});
