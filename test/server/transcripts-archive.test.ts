import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { createApp, type ConsoleAppDeps } from "../../src/server/app.ts";
import { TranscriptShipper } from "../../src/gateway/transcripts/shipper.ts";
import { ArchiveReadError, TranscriptArchive, type ArchiveQuery, type ArchiveReadStore, type ArchiveSessionRow, type LedgerSession } from "../../src/server/transcripts/archive.ts";
import { AGE, CLAUDE_A, CODEX_C, MemoryIndex, MemoryStore, UUID_A, UUID_C, claudeLines, makeRoot, writeRel } from "../gateway/transcript-kit.ts";

/** The reader over the in-memory index and store that the shipper wrote, so the two halves are tested together. */
class FakeReadStore implements ArchiveReadStore {
  ledgerRows: LedgerSession[] = [];
  ledgerFails = false;
  constructor(private readonly index: MemoryIndex) {}

  async nodes() {
    return [...this.index.nodes.values()];
  }

  private rows(): ArchiveSessionRow[] {
    return this.index.files.map((f) => ({
      fileId: f.id,
      node: f.node,
      tool: f.tool,
      identity: f.identity,
      projectKey: f.projectKey,
      sessionId: f.sessionId,
      generation: f.generation,
      relPath: f.relPath,
      shippedBytes: f.shippedBytes,
      parts: this.index.parts.get(f.id)?.length ?? 0,
      firstEventAtMs: f.firstEventAtMs,
      lastEventAtMs: f.lastEventAtMs,
      lastShippedAtMs: f.lastShippedAtMs,
      divergedGenerations: this.index.files.filter((o) => o.node === f.node && o.tool === f.tool && o.identity === f.identity && o.sessionId === f.sessionId && o.generation < f.generation).length,
    }));
  }

  async sessions(q: ArchiveQuery) {
    const newest = new Map<string, ArchiveSessionRow>();
    for (const r of this.rows()) {
      const k = `${r.node}|${r.tool}|${r.identity}|${r.projectKey}|${r.sessionId}`;
      if (r.shippedBytes > 0 && (!newest.get(k) || r.generation > newest.get(k)!.generation)) newest.set(k, r);
    }
    return [...newest.values()]
      .filter((r) => (!q.tool || r.tool === q.tool) && (!q.identity || r.identity === q.identity) && (!q.node || r.node === q.node))
      .sort((a, b) => (b.lastEventAtMs ?? 0) - (a.lastEventAtMs ?? 0))
      .slice(0, q.limit);
  }

  async parts(fileId: number) {
    return (this.index.parts.get(fileId) ?? []).map((p) => ({ startOffset: p.startOffset, endOffset: p.endOffset, plainBytes: p.plainBytes, sha256: p.sha256, storedSha256: p.storedSha256, encrypted: p.encrypted, objectBytes: p.objectBytes, objectKey: p.objectKey }));
  }

  async session(key: { node: string; tool: string; identity: string; projectKey: string; sessionId: string; generation?: number }) {
    return this.rows()
      .filter((r) => r.node === key.node && r.tool === key.tool && r.identity === key.identity && r.projectKey === key.projectKey && r.sessionId === key.sessionId && (key.generation === undefined || r.generation === key.generation))
      .sort((a, b) => b.generation - a.generation)[0];
  }

  async ledger(keys: string[]) {
    if (this.ledgerFails) throw new Error("no ledger");
    return this.ledgerRows.filter((l) => keys.includes(l.sessionKey));
  }
}

const ARCHIVE_OPTS = { windowBytes: 4 * 1024 * 1024, ageIdentity: AGE.identity };
const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

async function shipped(files: Record<string, string>, node = "node-a", index = new MemoryIndex(), store = new MemoryStore()) {
  const dir = await makeRoot();
  roots.push(dir);
  for (const [rel, text] of Object.entries(files)) await writeRel(dir, rel, text);
  const shipper = new TranscriptShipper({ root: dir, node, index, store, concurrency: 2, flushGapMs: 0, settleMs: 60_000, partBytes: 2048, retryMs: 1000, recipient: AGE.recipient, log: () => undefined });
  await shipper.scanOnce();
  return { dir, index, store, shipper };
}

const ledger: LedgerSession = { sessionKey: UUID_A, provider: "claude", app: "pool-a", activeIdentity: "alpha", turns: 12, tokens: 3456, estCostUsd: 1.5, firstTs: "2026-03-01T09:00:00.000Z", lastTs: "2026-03-01T09:30:00.000Z" };

describe("TranscriptArchive", () => {
  test("lists the sessions of every node from the index and joins the ledger", async () => {
    const a = await shipped({ [CLAUDE_A]: claudeLines("a", 0, 6).join("\n") + "\n" }, "node-a");
    const b = await shipped({ [CODEX_C]: claudeLines("c", 0, 4).join("\n") + "\n" }, "node-b", a.index, a.store);
    expect(b.index).toBe(a.index);
    const read = new FakeReadStore(a.index);
    read.ledgerRows = [ledger];
    const out = await new TranscriptArchive(read, a.store, ARCHIVE_OPTS).sessions({ limit: 50 });
    expect(out.sessions.map((s) => `${s.node}/${s.tool}/${s.sessionId}`).sort()).toEqual([`node-a/claude/${UUID_A}`, `node-b/codex/${UUID_C}`]);
    const claude = out.sessions.find((s) => s.tool === "claude")!;
    expect(claude.ledger).toMatchObject({ provider: "claude", turns: 12, tokens: 3456, estCostUsd: 1.5, estimate: true });
    expect(out.sessions.find((s) => s.tool === "codex")!.ledger).toBeNull();
    expect(out.nodes.map((n) => n.node).sort()).toEqual(["node-a", "node-b"]);
  });

  test("filters by node, tool and identity, and still answers when the ledger fails", async () => {
    const a = await shipped({ [CLAUDE_A]: claudeLines("a", 0, 3).join("\n") + "\n", [CODEX_C]: claudeLines("c", 0, 3).join("\n") + "\n" });
    const read = new FakeReadStore(a.index);
    read.ledgerFails = true;
    const archive = new TranscriptArchive(read, a.store, ARCHIVE_OPTS);
    expect((await archive.sessions({ limit: 10, tool: "codex" })).sessions).toHaveLength(1);
    expect((await archive.sessions({ limit: 10, node: "node-z" })).sessions).toHaveLength(0);
    expect((await archive.sessions({ limit: 10, identity: "alpha" })).sessions).toHaveLength(1);
  });

  test("reads a transcript through the index and the object store, from several parts, in the file reader's shape", async () => {
    const lines = claudeLines("a", 0, 30);
    const a = await shipped({ [CLAUDE_A]: lines.join("\n") + "\n" });
    expect(a.index.parts.get(1)!.length).toBeGreaterThan(1);
    const out = await new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS).transcript({ node: "node-a", tool: "claude", identity: "alpha", projectKey: "-srv-example-repo", sessionId: UUID_A });
    expect(out).toBeDefined();
    const t = out!.transcript as { turns: { role: string; text: string }[]; totalTurns: number; truncated: boolean };
    expect(t.totalTurns).toBe(30);
    expect(t.truncated).toBe(false);
    expect(t.turns[0]).toMatchObject({ role: "user", text: "Prompt 0 a" });
    expect(t.turns[29]).toMatchObject({ role: "assistant", text: "Answer 29 a" });
    expect(out!.archive).toMatchObject({ node: "node-a", generation: 0, windowed: false, windowStart: 0 });
    expect(out!.archive.parts).toBe(a.index.parts.get(1)!.length);
  });

  test("a window that starts inside the session reads the last parts only and says it is cut", async () => {
    const a = await shipped({ [CLAUDE_A]: claudeLines("a", 0, 60).join("\n") + "\n" });
    const archive = new TranscriptArchive(new FakeReadStore(a.index), a.store, { ...ARCHIVE_OPTS, windowBytes: 4096 });
    const out = (await archive.transcript({ node: "node-a", tool: "claude", identity: "alpha", projectKey: "-srv-example-repo", sessionId: UUID_A }))!;
    expect(out.archive.windowed).toBe(true);
    expect(out.archive.windowStart).toBeGreaterThan(0);
    const t = out.transcript as { turns: { text: string }[]; truncated: boolean };
    expect(t.truncated).toBe(true);
    expect(t.turns.at(-1)!.text).toBe("Answer 59 a");
  });

  test("tools without a normaliser return raw lines", async () => {
    const a = await shipped({ "pi/p1/sessions/b/2026-03-01_abc.jsonl": '{"a":1}\n{"a":2}\n' });
    const out = (await new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS).transcript({ node: "node-a", tool: "pi", identity: "p1", projectKey: "b", sessionId: "abc" }))!;
    expect((out.transcript as { raw: string[] }).raw).toEqual(['{"a":1}', '{"a":2}']);
  });

  test("a previous generation stays readable and the newest one is the default", async () => {
    const a = await shipped({ [CLAUDE_A]: claudeLines("old", 0, 6).join("\n") + "\n" });
    await writeRel(a.dir, CLAUDE_A, claudeLines("new", 0, 2).join("\n") + "\n");
    await a.shipper.scanOnce();
    const archive = new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS);
    const key = { node: "node-a", tool: "claude", identity: "alpha", projectKey: "-srv-example-repo", sessionId: UUID_A };
    const newest = (await archive.transcript(key))!;
    expect(newest.archive.generation).toBe(1);
    expect((newest.transcript as { totalTurns: number }).totalTurns).toBe(2);
    const old = (await archive.transcript({ ...key, generation: 0 }))!;
    expect((old.transcript as { totalTurns: number }).totalTurns).toBe(6);
    expect((await archive.sessions({ limit: 5 })).sessions[0]!.divergedGenerations).toBe(1);
  });

  test("a missing, damaged or altered part is an error, never short text", async () => {
    const a = await shipped({ [CLAUDE_A]: claudeLines("a", 0, 6).join("\n") + "\n" });
    const key = { node: "node-a", tool: "claude", identity: "alpha", projectKey: "-srv-example-repo", sessionId: UUID_A };
    const archive = new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS);
    const objectKey = a.index.parts.get(1)![0]!.objectKey;
    const good = a.store.objects.get(objectKey)!;

    a.store.objects.delete(objectKey);
    await expect(archive.transcript(key)).rejects.toMatchObject({ kind: "missing" });
    a.store.objects.set(objectKey, new Uint8Array([1, 2, 3]));
    await expect(archive.transcript(key)).rejects.toMatchObject({ kind: "integrity" });
    a.store.objects.set(objectKey, Bun.gzipSync(new TextEncoder().encode("{}\n")));
    await expect(archive.transcript(key)).rejects.toBeInstanceOf(ArchiveReadError);
    a.store.objects.set(objectKey, good);
    expect(await archive.transcript(key)).toBeDefined();
    a.store.down = true;
    await expect(archive.transcript(key)).rejects.toMatchObject({ kind: "store" });
  });

  test("shows import progress per node until the history import is complete", async () => {
    const a = await shipped({ [CLAUDE_A]: claudeLines("a", 0, 3).join("\n") + "\n" });
    a.index.nodes.set("node-b", { node: "node-b", filesTotal: 4000, filesShipped: 120, bytesTotal: 900, bytesShipped: 100, filesDiverged: 0, lastScanAtMs: Date.now(), complete: false, failures: 2, lastError: "object store put failed (EIO)", lastErrorAtMs: Date.now(), lastShipAtMs: Date.now(), importStartedAtMs: Date.now(), importCompleteAtMs: null });
    const nodes = await new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS).status();
    const b = nodes.find((n) => n.node === "node-b")!;
    expect(b).toMatchObject({ importComplete: false, importLabel: "import 120 of 4000 files", failures: 2 });
    const done = nodes.find((n) => n.node === "node-a")!;
    expect(done).toMatchObject({ importComplete: true, importLabel: null, filesShipped: 1, filesTotal: 1 });
  });
});

describe("GET /api/transcripts/*", () => {
  const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
  const headers = { Host: "127.0.0.1:47129" };
  const appWith = (extra: Partial<ConsoleAppDeps>) => createApp({ ...base, ...extra });

  test("without settings the status route names what is missing and the data routes answer 503", async () => {
    const app = appWith({ transcripts: { env: {} } });
    const status = await app.request("/api/transcripts/status", { headers });
    expect(status.status).toBe(200);
    const body = (await status.json()) as { enabled: boolean; missing: string[] };
    expect(body.enabled).toBe(false);
    expect(body.missing).toContain("AIS_TRANSCRIPT_STORE_URL");
    expect((await app.request("/api/transcripts/sessions", { headers })).status).toBe(503);
    expect((await app.request("/api/transcripts/transcript?node=a&tool=claude&identity=x&project=p&id=s", { headers })).status).toBe(503);
  });

  test("serves status, sessions and a transcript, and keeps the console guard", async () => {
    const a = await shipped({ [CLAUDE_A]: claudeLines("a", 0, 6).join("\n") + "\n" });
    const read = new FakeReadStore(a.index);
    read.ledgerRows = [ledger];
    const app = appWith({ transcripts: { archive: new TranscriptArchive(read, a.store, ARCHIVE_OPTS) } });

    const status = (await (await app.request("/api/transcripts/status", { headers })).json()) as { enabled: boolean; nodes: { node: string; importComplete: boolean }[] };
    expect(status.enabled).toBe(true);
    expect(status.nodes[0]).toMatchObject({ node: "node-a", importComplete: true });

    const list = (await (await app.request("/api/transcripts/sessions?days=36500&tool=claude", { headers })).json()) as { sessions: { sessionId: string; ledger: { turns: number } | null }[] };
    expect(list.sessions[0]).toMatchObject({ sessionId: UUID_A, ledger: { turns: 12 } });

    const q = `node=node-a&tool=claude&identity=alpha&project=${encodeURIComponent("-srv-example-repo")}&id=${UUID_A}`;
    const t = await app.request(`/api/transcripts/transcript?${q}&tail=3`, { headers });
    expect(t.status).toBe(200);
    expect(((await t.json()) as { transcript: { turns: unknown[] } }).transcript.turns).toHaveLength(3);

    expect((await app.request("/api/transcripts/transcript?node=node-a", { headers })).status).toBe(400);
    expect((await app.request(`/api/transcripts/transcript?${q.replace(UUID_A, "nope")}`, { headers })).status).toBe(404);
    expect((await app.request(`/api/transcripts/transcript?${q}&generation=-1`, { headers })).status).toBe(400);
    expect((await appWith({ peerAddress: "203.0.113.9", transcripts: { archive: new TranscriptArchive(read, a.store, ARCHIVE_OPTS) } }).request("/api/transcripts/status", { headers })).status).toBe(401);
  });

  test("an integrity failure answers 502 and never sends text", async () => {
    const a = await shipped({ [CLAUDE_A]: claudeLines("a", 0, 6).join("\n") + "\n" });
    a.store.objects.set(a.index.parts.get(1)![0]!.objectKey, new Uint8Array([9]));
    const app = appWith({ transcripts: { archive: new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS) } });
    const res = await app.request(`/api/transcripts/transcript?node=node-a&tool=claude&identity=alpha&project=${encodeURIComponent("-srv-example-repo")}&id=${UUID_A}`, { headers });
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toContain("Prompt 0");
  });
});
