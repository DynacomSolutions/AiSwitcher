import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { cachedScan } from "../../src/server/workers.ts";
import { runScan } from "../../src/server/scan-worker.ts";
import { logStoreFailure, resetStoreFailureLog, scanFailureStatus } from "../../src/server/sessions-store.ts";
import { withDeadline } from "../../src/server/transcripts/routes.ts";
import { createApp, type ConsoleAppDeps } from "../../src/server/app.ts";
import { TranscriptShipper } from "../../src/gateway/transcripts/shipper.ts";
import { ArchiveReadError, deriveParentSessionId, isJsonlTranscriptFile, TranscriptArchive, type ArchivePartRow, type ArchiveQuery, type ArchiveReadStore, type ArchiveSessionRow, type LedgerSession } from "../../src/server/transcripts/archive.ts";
import { AGE, CLAUDE_A, CODEX_C, MemoryIndex, MemoryStore, UUID_A, UUID_C, claudeLines, makeRoot, writeRel } from "../gateway/transcript-kit.ts";

/** The reader over the in-memory index and store that the shipper wrote, so the two halves are tested together. */
class FakeReadStore implements ArchiveReadStore {
  ledgerRows: LedgerSession[] = [];
  ledgerFails = false;
  sessionMeta = new Map<string, { parentRef?: string | null; title?: string | null; model?: string | null }>();
  detectedProjects = new Map<number, string | null>();
  constructor(private readonly index: MemoryIndex) {}

  async nodes() {
    return [...this.index.nodes.values()];
  }

  private rows(): ArchiveSessionRow[] {
    return this.index.files.map((f) => {
      const meta = this.sessionMeta.get(`${f.tool}|${f.sessionId}`);
      return {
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
        detectedProject: this.detectedProjects.has(f.id) ? this.detectedProjects.get(f.id)! : (f.detectedProject ?? null),
        parentSessionId: deriveParentSessionId(f.sessionId, meta?.parentRef ?? null),
        title: meta?.title ?? null,
        model: meta?.model ?? null,
      };
    });
  }

  async sessions(q: ArchiveQuery) {
    const newest = new Map<string, ArchiveSessionRow>();
    for (const r of this.rows()) {
      const k = `${r.node}|${r.tool}|${r.identity}|${r.projectKey}|${r.sessionId}`;
      if (r.shippedBytes > 0 && (!newest.get(k) || r.generation > newest.get(k)!.generation)) newest.set(k, r);
    }
    const sortTs = (r: ArchiveSessionRow): number | null => r.lastEventAtMs ?? r.lastShippedAtMs;
    const sorted = [...newest.values()]
      .filter((r) => (!q.tool || r.tool === q.tool) && (!q.identity || r.identity === q.identity) && (!q.node || r.node === q.node) && (!q.detectedProject || r.detectedProject === q.detectedProject))
      .filter((r) => q.sinceMs === undefined || (sortTs(r) ?? 0) >= q.sinceMs)
      .sort((a, b) => {
        const ta = sortTs(a);
        const tb = sortTs(b);
        if (ta === null && tb !== null) return 1;
        if (ta !== null && tb === null) return -1;
        if (ta !== null && tb !== null && tb !== ta) return tb - ta;
        return b.fileId - a.fileId;
      });
    const afterCursor = q.cursor
      ? sorted.filter((r) => {
          const ts = sortTs(r);
          if (q.cursor!.tsMs === null) return ts === null && r.fileId < q.cursor!.fileId;
          if (ts === null) return true;
          return ts < q.cursor!.tsMs || (ts === q.cursor!.tsMs && r.fileId < q.cursor!.fileId);
        })
      : sorted;
    const offset = Math.max(0, Math.floor(q.offset ?? 0));
    return afterCursor.slice(offset, offset + q.limit);
  }

  async parts(fileId: number): Promise<ArchivePartRow[]> {
    return (this.index.parts.get(fileId) ?? [])
      .slice()
      .sort((a, b) => a.startOffset - b.startOffset)
      .map((p) => ({ startOffset: p.startOffset, endOffset: p.endOffset, plainBytes: p.plainBytes, sha256: p.sha256, storedSha256: p.storedSha256, encrypted: p.encrypted, objectBytes: p.objectBytes, objectKey: p.objectKey }));
  }

  async session(key: { node: string; tool: string; identity: string; projectKey: string; sessionId: string; generation?: number }) {
    return this.rows()
      .filter((r) => r.node === key.node && r.tool === key.tool && r.identity === key.identity && r.projectKey === key.projectKey && r.sessionId === key.sessionId && (key.generation === undefined || r.generation === key.generation))
      .sort((a, b) => b.generation - a.generation)[0];
  }

  async sessionById(fileId: number) {
    return this.rows().find((r) => r.fileId === fileId);
  }

  async partByObjectKey(objectKey: string) {
    for (const row of this.rows()) {
      const found = (await this.parts(row.fileId)).find((p) => p.objectKey === objectKey);
      if (found) return { file: row, part: found };
    }
    return undefined;
  }

  async partByFileOffset(fileId: number, startOffset: number) {
    const row = await this.sessionById(fileId);
    if (!row) return undefined;
    const found = (await this.parts(fileId)).find((p) => p.startOffset === startOffset);
    return found ? { file: row, part: found } : undefined;
  }

  async find(ref: { tool: string; identity: string; sessionId: string }) {
    return this.rows()
      .filter((r) => r.tool === ref.tool && r.identity === ref.identity && r.sessionId === ref.sessionId && r.shippedBytes > 0)
      .sort((a, b) => (b.lastEventAtMs ?? b.lastShippedAtMs ?? 0) - (a.lastEventAtMs ?? a.lastShippedAtMs ?? 0) || b.generation - a.generation || b.fileId - a.fileId)[0];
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

  test("tools without a normaliser return full raw lines by default and set clipped only when maxLineChars is requested", async () => {
    const longLine = `{"a":"${"x".repeat(6000)}"}`;
    const a = await shipped({ "pi/p1/sessions/b/2026-03-01_abc.jsonl": `{"a":1}\n${longLine}\n` });
    const archive = new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS);
    const full = (await archive.transcript({ node: "node-a", tool: "pi", identity: "p1", projectKey: "b", sessionId: "abc" }))!;
    const fullT = full.transcript as { raw: string[]; truncated: boolean; clipped: boolean };
    expect(fullT.raw).toEqual(['{"a":1}', longLine]);
    expect(fullT.clipped).toBe(false);
    expect(fullT.truncated).toBe(false);

    const preview = (await archive.transcript({ node: "node-a", tool: "pi", identity: "p1", projectKey: "b", sessionId: "abc", maxLineChars: 80 }))!;
    const previewT = preview.transcript as { raw: string[]; truncated: boolean; clipped: boolean };
    expect(previewT.raw[0]).toBe('{"a":1}');
    expect(previewT.raw[1]!.length).toBe(80);
    expect(previewT.raw[1]!.endsWith("…")).toBe(true);
    expect(previewT.clipped).toBe(true);
    expect(previewT.truncated).toBe(true);
  });

  test("retains per-provider spend breakdown and full aggregate totals for multi-provider sessions (H7)", async () => {
    const a = await shipped({ [CLAUDE_A]: claudeLines("a", 0, 6).join("\n") + "\n" });
    const read = new FakeReadStore(a.index);
    read.ledgerRows = [
      { sessionKey: UUID_A, provider: "claude", app: "pool-a", activeIdentity: "alpha", turns: 10, tokens: 2000, estCostUsd: 1.2, firstTs: "2026-03-01T09:00:00.000Z", lastTs: "2026-03-01T09:20:00.000Z" },
      { sessionKey: UUID_A, provider: "bedrock", app: "pool-b", activeIdentity: "aws-main", turns: 4, tokens: 1500, estCostUsd: 0.8, firstTs: "2026-03-01T09:21:00.000Z", lastTs: "2026-03-01T09:35:00.000Z" },
    ];
    const archive = new TranscriptArchive(read, a.store, ARCHIVE_OPTS);
    const listed = (await archive.sessions({ limit: 50 })).sessions[0]!;
    expect(listed.ledger).not.toBeNull();
    expect(listed.ledger!.provider).toBe("claude");
    expect(listed.ledger!.turns).toBe(14);
    expect(listed.ledger!.tokens).toBe(3500);
    expect(listed.ledger!.estCostUsd).toBeCloseTo(2.0, 9);
    expect(listed.ledger!.firstTs).toBe("2026-03-01T09:00:00.000Z");
    expect(listed.ledger!.lastTs).toBe("2026-03-01T09:35:00.000Z");
    expect(listed.ledger!.providers).toHaveLength(2);
    expect(listed.ledger!.providers.map((p) => [p.provider, p.turns, p.estCostUsd])).toEqual([
      ["claude", 10, 1.2],
      ["bedrock", 4, 0.8],
    ]);
    const tx = (await archive.transcript({ node: "node-a", tool: "claude", identity: "alpha", projectKey: "-srv-example-repo", sessionId: UUID_A }))!;
    expect(tx.archive.ledger!.turns).toBe(14);
    expect(tx.archive.ledger!.providers).toHaveLength(2);
  });

  test("preserves distinct child vs parent ledger spend without stripping subagent suffixes (H7)", async () => {
    const subA = `claude/alpha.projects/-srv-example-repo/${UUID_A}/subagents/agent-ab12.jsonl`;
    const subB = `claude/alpha.projects/-srv-example-repo/${UUID_A}/subagents/agent-cd34.jsonl`;
    const a = await shipped({
      [CLAUDE_A]: claudeLines("p", 0, 4).join("\n") + "\n",
      [subA]: claudeLines("s1", 0, 2).join("\n") + "\n",
      [subB]: claudeLines("s2", 0, 2).join("\n") + "\n",
    });
    const read = new FakeReadStore(a.index);
    read.ledgerRows = [
      { sessionKey: UUID_A, provider: "claude", app: "pool-a", activeIdentity: "alpha", turns: 10, tokens: 5000, estCostUsd: 2.5, firstTs: "2026-03-01T09:00:00.000Z", lastTs: "2026-03-01T09:10:00.000Z" },
      { sessionKey: `${UUID_A}/ab12`, provider: "claude", app: "pool-a", activeIdentity: "alpha", turns: 3, tokens: 900, estCostUsd: 0.4, firstTs: "2026-03-01T09:02:00.000Z", lastTs: "2026-03-01T09:05:00.000Z" },
    ];
    const archive = new TranscriptArchive(read, a.store, ARCHIVE_OPTS);
    const list = (await archive.sessions({ limit: 50 })).sessions;
    const parent = list.find((s) => s.sessionId === UUID_A)!;
    const childWithLedger = list.find((s) => s.sessionId === `${UUID_A}/ab12`)!;
    const childWithoutLedger = list.find((s) => s.sessionId === `${UUID_A}/cd34`)!;
    expect(parent.ledger).toMatchObject({ turns: 10, tokens: 5000, estCostUsd: 2.5 });
    expect(childWithLedger.ledger).toMatchObject({ turns: 3, tokens: 900, estCostUsd: 0.4 });
    expect(childWithoutLedger.ledger).toBeNull();
  });

  test("paginates sessions with cursor and offset without dropping or duplicating entries (M4)", async () => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= 5; i++) {
      files[`pi/p1/sessions/b/2026-03-0${i}_sess${i}.jsonl`] = `{"timestamp":"2026-03-0${i}T12:00:00.000Z","i":${i}}\n`;
    }
    const a = await shipped(files);
    const archive = new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS);

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await archive.sessions({
        limit: 2,
        ...(cursor ? { cursor: JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) } : {}),
      });
      seen.push(...page.sessions.map((s) => s.sessionId));
      cursor = page.nextCursor;
      pages += 1;
      expect(page.hasMore).toBe(cursor !== null);
    } while (cursor !== null);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);

    const byOffset = await archive.sessions({ limit: 2, offset: 2 });
    expect(byOffset.sessions.map((s) => s.sessionId)).toEqual(seen.slice(2, 4));
    expect(byOffset.hasMore).toBe(true);
    expect(byOffset.nextOffset).toBe(4);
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

  test("supports cursor/offset pagination, all=1, and maxLineChars validation on HTTP routes (M4)", async () => {
    const longLine = `{"payload":"${"z".repeat(5000)}"}`;
    const files: Record<string, string> = {};
    for (let i = 1; i <= 4; i++) {
      files[`pi/p1/sessions/b/2026-03-0${i}_s${i}.jsonl`] = `${longLine}\n`;
    }
    const a = await shipped(files);
    const app = appWith({ transcripts: { archive: new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS) } });

    const p1 = (await (await app.request("/api/transcripts/sessions?all=1&limit=2", { headers })).json()) as {
      days: number | null;
      sessions: { sessionId: string }[];
      hasMore: boolean;
      nextCursor: string | null;
      nextOffset: number | null;
    };
    expect(p1.days).toBeNull();
    expect(p1.sessions).toHaveLength(2);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBeTruthy();
    expect(p1.nextOffset).toBe(2);

    const p2 = (await (await app.request(`/api/transcripts/sessions?all=1&limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`, { headers })).json()) as typeof p1;
    expect(p2.sessions).toHaveLength(2);
    expect(p2.hasMore).toBe(false);
    expect(p2.nextCursor).toBeNull();
    expect(new Set([...p1.sessions, ...p2.sessions].map((s) => s.sessionId)).size).toBe(4);

    expect((await app.request("/api/transcripts/sessions?cursor=not-valid-base64-json", { headers })).status).toBe(400);
    expect((await app.request("/api/transcripts/sessions?offset=-1", { headers })).status).toBe(400);

    const q = "node=node-a&tool=pi&identity=p1&project=b&id=s1";
    const full = (await (await app.request(`/api/transcripts/transcript?${q}`, { headers })).json()) as { transcript: { raw: string[]; clipped: boolean; truncated: boolean } };
    expect(full.transcript.raw[0]).toBe(longLine);
    expect(full.transcript.clipped).toBe(false);
    expect(full.transcript.truncated).toBe(false);

    const clipped = (await (await app.request(`/api/transcripts/transcript?${q}&maxLineChars=120`, { headers })).json()) as { transcript: { raw: string[]; clipped: boolean; truncated: boolean } };
    expect(clipped.transcript.raw[0]!.length).toBe(120);
    expect(clipped.transcript.clipped).toBe(true);
    expect(clipped.transcript.truncated).toBe(true);
    expect((await app.request(`/api/transcripts/transcript?${q}&maxLineChars=0`, { headers })).status).toBe(400);
  });

  test("an integrity failure answers 502 and never sends text", async () => {
    const a = await shipped({ [CLAUDE_A]: claudeLines("a", 0, 6).join("\n") + "\n" });
    a.store.objects.set(a.index.parts.get(1)![0]!.objectKey, new Uint8Array([9]));
    const app = appWith({ transcripts: { archive: new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS) } });
    const res = await app.request(`/api/transcripts/transcript?node=node-a&tool=claude&identity=alpha&project=${encodeURIComponent("-srv-example-repo")}&id=${UUID_A}`, { headers });
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toContain("Prompt 0");
  });

  test("raw decrypt routes fail closed with 404 when allowedUsers is unset, header missing, or principal not allowed", async () => {
    const body = claudeLines("a", 0, 6).join("\n") + "\n";
    const a = await shipped({ [CLAUDE_A]: body });
    const archive = new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS);
    const objectKey = a.index.parts.get(1)![0]!.objectKey;

    // 1. allowedUsers unset (empty env) -> 404 with private, no-store
    const closedApp = appWith({ transcripts: { archive, env: {} } });
    for (const path of [`/api/transcripts/part?objectKey=${encodeURIComponent(objectKey)}`, "/api/transcripts/raw?fileId=1"]) {
      const res = await closedApp.request(path, { headers: { ...headers, "x-auth-user": "user:alice" } });
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(await res.json()).toEqual({ error: "not found" });
    }

    // 2. allowedUsers configured via deps: missing header or non-allowed user -> 404
    const gatedApp = appWith({ transcripts: { archive, authUserHeader: "x-auth-user", allowedUsers: ["user:alice"] } });
    for (const path of [`/api/transcripts/part?objectKey=${encodeURIComponent(objectKey)}`, "/api/transcripts/raw?fileId=1"]) {
      const missing = await gatedApp.request(path, { headers });
      expect(missing.status).toBe(404);
      expect(missing.headers.get("cache-control")).toBe("private, no-store");
      expect(await missing.json()).toEqual({ error: "not found" });

      const denied = await gatedApp.request(path, { headers: { ...headers, "x-auth-user": "user:bob" } });
      expect(denied.status).toBe(404);
      expect(denied.headers.get("cache-control")).toBe("private, no-store");
      expect(await denied.json()).toEqual({ error: "not found" });
    }

    // 3. env-driven header name and allowed list works and trims whitespace
    const envApp = appWith({
      transcripts: {
        archive,
        env: { AIS_TRANSCRIPT_AUTH_USER_HEADER: "x-custom-principal", AIS_TRANSCRIPT_AUTH_ALLOWED_USERS: " user:alice , user:carol " },
      },
    });
    const allowed = await envApp.request(`/api/transcripts/part?objectKey=${encodeURIComponent(objectKey)}`, {
      headers: { ...headers, "x-custom-principal": " user:alice " },
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
    expect(allowed.headers.get("cache-control")).toBe("private, no-store");
    expect(await allowed.text()).toBe(body);

    // Existing console routes remain unaffected by the principal gate
    expect((await closedApp.request("/api/transcripts/status", { headers })).status).toBe(200);
    expect((await closedApp.request("/api/transcripts/sessions?all=1", { headers })).status).toBe(200);
  });

  test("GET /api/transcripts/part decrypts by objectKey or (fileId, startOffset) and rejects missing or SQLite parts", async () => {
    const body = claudeLines("a", 0, 30).join("\n") + "\n";
    const a = await shipped({ [CLAUDE_A]: body });
    const parts = a.index.parts.get(1)!;
    expect(parts.length).toBeGreaterThan(1);

    // Add a synthetic SQLite file + part to the index to test 400 rejection
    a.index.files.push({
      id: 99,
      node: "node-a",
      tool: "opencode",
      identity: "alpha",
      projectKey: "_",
      sessionId: "opencode.db",
      generation: 0,
      relPath: "opencode/alpha/data/opencode/opencode.db",
      shippedBytes: 16,
      headSha256: null,
      headLen: 0,
      tailSha256: null,
      tailLen: 0,
      firstEventAtMs: null,
      lastEventAtMs: null,
      lastShippedAtMs: Date.now(),
      divergedAtMs: null,
      diverged: null,
      detectedProject: null,
    });
    const sqliteKey = "opencode/alpha/_/opencode.db/0-16.abcdef0123456789abcdef01.sqlite.gz.age";
    a.index.parts.set(99, [{
      startOffset: 0,
      endOffset: 16,
      plainBytes: 16,
      objectBytes: 32,
      lines: 0,
      sha256: "0".repeat(64),
      storedSha256: "1".repeat(64),
      encrypted: true,
      tailSha256: "0".repeat(64),
      tailLen: 16,
      objectKey: sqliteKey,
      firstEventAtMs: null,
      lastEventAtMs: null,
    }]);

    const archive = new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS);
    const app = appWith({ transcripts: { archive, allowedUsers: ["user:alice"] } });
    const authHeaders = { ...headers, "x-auth-user": "user:alice" };

    // Decrypt every part by objectKey and by (fileId, startOffset) and verify concatenation matches original
    const byKeyChunks: string[] = [];
    const byOffsetChunks: string[] = [];
    for (const p of parts) {
      const r1 = await app.request(`/api/transcripts/part?objectKey=${encodeURIComponent(p.objectKey)}`, { headers: authHeaders });
      expect(r1.status).toBe(200);
      expect(r1.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
      expect(r1.headers.get("cache-control")).toBe("private, no-store");
      byKeyChunks.push(await r1.text());

      const r2 = await app.request(`/api/transcripts/part?fileId=1&startOffset=${p.startOffset}`, { headers: authHeaders });
      expect(r2.status).toBe(200);
      byOffsetChunks.push(await r2.text());
    }
    expect(byKeyChunks.join("")).toBe(body);
    expect(byOffsetChunks.join("")).toBe(body);

    // Not found -> 404
    expect((await app.request("/api/transcripts/part?objectKey=missing-key.jsonl.gz.age", { headers: authHeaders })).status).toBe(404);
    expect((await app.request("/api/transcripts/part?fileId=1&startOffset=999999", { headers: authHeaders })).status).toBe(404);

    // SQLite rejection -> 400
    const sq1 = await app.request(`/api/transcripts/part?objectKey=${encodeURIComponent(sqliteKey)}`, { headers: authHeaders });
    expect(sq1.status).toBe(400);
    expect(await sq1.json()).toEqual({ error: "not a jsonl transcript" });
    const sq2 = await app.request("/api/transcripts/part?fileId=99&startOffset=0", { headers: authHeaders });
    expect(sq2.status).toBe(400);
    expect(await sq2.json()).toEqual({ error: "not a jsonl transcript" });

    // Missing params -> 400
    expect((await app.request("/api/transcripts/part", { headers: authHeaders })).status).toBe(400);
    expect((await app.request("/api/transcripts/part?fileId=1", { headers: authHeaders })).status).toBe(400);
    expect(isJsonlTranscriptFile("opencode/alpha/opencode.db")).toBe(false);
    expect(isJsonlTranscriptFile(CLAUDE_A)).toBe(true);
  });

  test("GET /api/transcripts/raw streams multi-part highest generation in start_offset order without hitting metadata deadline", async () => {
    const gen0Body = claudeLines("old", 0, 20).join("\n") + "\n";
    const gen1Body = claudeLines("new", 0, 30).join("\n") + "\n";
    const a = await shipped({ [CLAUDE_A]: gen0Body });
    // Rewrite with different content to create generation 1 with multiple parts
    await writeRel(a.dir, CLAUDE_A, gen1Body);
    await a.shipper.scanOnce();
    const gen1File = a.index.files.find((f) => f.generation === 1)!;
    const gen1Parts = a.index.parts.get(gen1File.id)!;
    expect(gen1Parts.length).toBeGreaterThan(1);

    // Add a synthetic SQLite file to verify 400 rejection
    a.index.files.push({
      id: 100,
      node: "node-a",
      tool: "opencode",
      identity: "alpha",
      projectKey: "_",
      sessionId: "opencode.db",
      generation: 0,
      relPath: "opencode/alpha/opencode.db",
      shippedBytes: 16,
      headSha256: null,
      headLen: 0,
      tailSha256: null,
      tailLen: 0,
      firstEventAtMs: null,
      lastEventAtMs: null,
      lastShippedAtMs: Date.now(),
      divergedAtMs: null,
      diverged: null,
      detectedProject: null,
    });

    // Slow down S3 reads slightly so total stream time exceeds deadlineMs (120 ms), proving the stream is not aborted by metadata deadline
    const realGet = a.store.get.bind(a.store);
    const fetchedKeys: string[] = [];
    a.store.get = async (key: string) => {
      fetchedKeys.push(key);
      await Bun.sleep(40);
      return realGet(key);
    };

    const archive = new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS);
    const app = appWith({ transcripts: { archive, allowedUsers: ["user:alice"], deadlineMs: 120 } });
    const authHeaders = { ...headers, "x-auth-user": "user:alice" };

    // 1. By session key without generation -> selects highest generation (gen 1)
    const q = `node=node-a&tool=claude&identity=alpha&project=${encodeURIComponent("-srv-example-repo")}&session=${UUID_A}`;
    const res1 = await app.request(`/api/transcripts/raw?${q}`, { headers: authHeaders });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
    expect(res1.headers.get("cache-control")).toBe("private, no-store");
    expect(await res1.text()).toBe(gen1Body);
    expect(fetchedKeys).toEqual(gen1Parts.map((p) => p.objectKey));

    // 2. Explicit generation=0 -> returns generation 0
    const res0 = await app.request(`/api/transcripts/raw?${q}&generation=0`, { headers: authHeaders });
    expect(res0.status).toBe(200);
    expect(await res0.text()).toBe(gen0Body);

    // 3. By fileId -> returns that exact file generation
    const resById = await app.request(`/api/transcripts/raw?fileId=${gen1File.id}`, { headers: authHeaders });
    expect(resById.status).toBe(200);
    expect(await resById.text()).toBe(gen1Body);

    // 4. Not found -> 404
    expect((await app.request("/api/transcripts/raw?fileId=9999", { headers: authHeaders })).status).toBe(404);
    expect((await app.request(`/api/transcripts/raw?${q.replace(UUID_A, "missing")}`, { headers: authHeaders })).status).toBe(404);

    // 5. SQLite rejection -> 400
    const sq = await app.request("/api/transcripts/raw?fileId=100", { headers: authHeaders });
    expect(sq.status).toBe(400);
    expect(await sq.json()).toEqual({ error: "not a jsonl transcript" });
  });

  test("GET /api/transcripts/sessions returns detectedProject, parentSessionId, title, model and filters by detectedProject", async () => {
    const subA = `claude/alpha.projects/-srv-example-repo/${UUID_A}/subagents/agent-ab12.jsonl`;
    const a = await shipped({
      [CLAUDE_A]: claudeLines("p", 0, 4).join("\n") + "\n",
      [subA]: claudeLines("s1", 0, 2).join("\n") + "\n",
      [CODEX_C]: claudeLines("c", 0, 3).join("\n") + "\n",
    });
    const read = new FakeReadStore(a.index);
    const parentFile = a.index.files.find((f) => f.sessionId === UUID_A)!;
    const subFile = a.index.files.find((f) => f.sessionId === `${UUID_A}/ab12`)!;
    const codexFile = a.index.files.find((f) => f.sessionId === UUID_C)!;
    read.detectedProjects.set(parentFile.id, "example-org/alpha-repo");
    read.detectedProjects.set(subFile.id, "example-org/alpha-repo");
    read.detectedProjects.set(codexFile.id, "example-org/beta-repo");
    read.sessionMeta.set(`claude|${UUID_A}`, { parentRef: null, title: "Refactor parser", model: "claude-opus-5-5" });
    read.sessionMeta.set(`codex|${UUID_C}`, { parentRef: "parent-root-1", title: "Fix tests", model: "gpt-6.2-sol" });

    const app = appWith({ transcripts: { archive: new TranscriptArchive(read, a.store, ARCHIVE_OPTS) } });
    const allRes = (await (await app.request("/api/transcripts/sessions?all=1", { headers })).json()) as {
      sessions: {
        sessionId: string;
        detectedProject: string | null;
        parentSessionId: string | null;
        title: string | null;
        model: string | null;
      }[];
    };
    const parentDto = allRes.sessions.find((s) => s.sessionId === UUID_A)!;
    const subDto = allRes.sessions.find((s) => s.sessionId === `${UUID_A}/ab12`)!;
    const codexDto = allRes.sessions.find((s) => s.sessionId === UUID_C)!;

    expect(parentDto).toMatchObject({
      detectedProject: "example-org/alpha-repo",
      parentSessionId: null,
      title: "Refactor parser",
      model: "claude-opus-5-5",
    });
    // Fallback to <parent>/<agent> prefix when ais_session_file has no row
    expect(subDto).toMatchObject({
      detectedProject: "example-org/alpha-repo",
      parentSessionId: UUID_A,
      title: null,
      model: null,
    });
    // Explicit parent_ref from ais_session_file takes precedence
    expect(codexDto).toMatchObject({
      detectedProject: "example-org/beta-repo",
      parentSessionId: "parent-root-1",
      title: "Fix tests",
      model: "gpt-6.2-sol",
    });

    // Filter by detectedProject
    const filtered = (await (await app.request("/api/transcripts/sessions?all=1&detectedProject=example-org%2Fbeta-repo", { headers })).json()) as {
      sessions: { sessionId: string; detectedProject: string | null }[];
    };
    expect(filtered.sessions).toHaveLength(1);
    expect(filtered.sessions[0]!.sessionId).toBe(UUID_C);
  });
});

describe("Sessions routes of a cluster console (read the archive, never host folders)", () => {
  const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
  const headers = { Host: "127.0.0.1:47129" };
  const POD = { KUBERNETES_SERVICE_HOST: "synthetic-api" } as NodeJS.ProcessEnv;
  const podApp = (extra: Partial<ConsoleAppDeps>) => createApp({ ...base, sessionsEnv: POD, ...extra });

  test("the tree comes from the index: slices per tool and identity, a subagent under its session, and an honest source", async () => {
    const sub = `claude/alpha.projects/-srv-example-repo/${UUID_A}/subagents/agent-ab12.jsonl`;
    const a = await shipped({ [CLAUDE_A]: claudeLines("a", 0, 4).join("\n") + "\n", [sub]: claudeLines("s", 0, 2).join("\n") + "\n", [CODEX_C]: claudeLines("c", 0, 3).join("\n") + "\n" });
    const app = podApp({ transcripts: { archive: new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS) } });
    const started = Date.now();
    const res = await app.request("/api/sessions/tree?days=3650", { headers });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { source: string; available: boolean; tools: { tool: string; identity: string; nodes: { id: string; parentId?: string; depth: number; title: string; agentName?: string }[] }[] };
    expect(body).toMatchObject({ source: "store", available: true });
    const claude = body.tools.find((t) => t.tool === "claude")!;
    expect(claude.nodes.find((n) => n.id === UUID_A)).toMatchObject({ depth: 0, title: "repo" });
    expect(claude.nodes.find((n) => n.id === `${UUID_A}/ab12`)).toMatchObject({ parentId: UUID_A, depth: 1, agentName: "ab12" });
    expect(body.tools.find((t) => t.tool === "codex")!.nodes).toHaveLength(1);
    // Only sessions of the last 15 minutes with the active filter: the fixtures are old.
    const active = (await (await app.request("/api/sessions/tree?days=3650&active=1", { headers })).json()) as { tools: unknown[]; available: boolean };
    expect(active.tools).toHaveLength(0);
    expect(active.available).toBe(true);
    const one = (await (await app.request("/api/sessions/tree?days=3650&tool=codex", { headers })).json()) as { tools: { tool: string }[] };
    expect(one.tools.map((t) => t.tool)).toEqual(["codex"]);
  });

  test("a store with no data answers 200 with the reason, not a 500", async () => {
    const empty = new TranscriptArchive(new FakeReadStore(new MemoryIndex()), new MemoryStore(), ARCHIVE_OPTS);
    const app = podApp({ transcripts: { archive: empty } });
    const body = (await (await app.request("/api/sessions/tree", { headers })).json()) as { available: boolean; reason: string; tools: unknown[] };
    expect(body).toMatchObject({ available: false, tools: [] });
    expect(body.reason).toContain("no transcript shipper has reported");
  });

  test("without archive settings the tree names the missing settings and the transcript is a 503", async () => {
    const app = podApp({ transcripts: { env: {} } });
    const body = (await (await app.request("/api/sessions/tree", { headers })).json()) as { available: boolean; reason: string };
    expect(body.available).toBe(false);
    expect(body.reason).toContain("AIS_TRANSCRIPT_STORE_URL");
    expect((await app.request("/api/sessions/transcript?tool=claude&identity=alpha&id=x", { headers })).status).toBe(503);
  });

  test("a store that never answers ends in the deadline, not after minutes", async () => {
    const hang = new Promise<never>(() => undefined);
    const store = { nodes: () => hang, sessions: () => hang, parts: () => hang, session: () => hang, find: () => hang, ledger: () => hang } as unknown as ArchiveReadStore;
    const app = podApp({ transcripts: { archive: new TranscriptArchive(store, new MemoryStore(), ARCHIVE_OPTS), deadlineMs: 150 } });
    const started = Date.now();
    const tree = (await (await app.request("/api/sessions/tree", { headers })).json()) as { available: boolean; reason: string };
    expect(tree.available).toBe(false);
    expect(tree.reason).toContain("did not answer");
    const transcript = await app.request("/api/sessions/transcript?tool=claude&identity=alpha&id=x", { headers });
    expect(transcript.status).toBe(504);
    expect((await app.request("/api/transcripts/sessions", { headers })).status).toBe(504);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("the transcript is read by tool, identity and session id from the archive; an unknown name is a 404", async () => {
    const a = await shipped({ [CLAUDE_A]: claudeLines("a", 0, 6).join("\n") + "\n" });
    const app = podApp({ transcripts: { archive: new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS) } });
    const ok = await app.request(`/api/sessions/transcript?tool=claude&identity=alpha&id=${UUID_A}&tail=3`, { headers });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { transcript: { turns: unknown[]; totalTurns: number }; source: string };
    expect(body.transcript.turns).toHaveLength(3);
    expect(body.transcript.totalTurns).toBe(6);
    expect(body.source).toBe("store");
    expect((await app.request(`/api/sessions/transcript?tool=claude&identity=unknown&id=${UUID_A}`, { headers })).status).toBe(404);
    expect((await app.request("/api/sessions/transcript?tool=claude&identity=alpha&id=nope", { headers })).status).toBe(404);
    expect((await app.request("/api/sessions/transcript?tool=claude&identity=alpha", { headers })).status).toBe(400);
  });

  test("status names the source, and a host install still reads files", async () => {
    const pod = (await (await podApp({}).request("/api/status", { headers })).json()) as { sessionsSource: string };
    expect(pod.sessionsSource).toBe("store");
    const host = createApp({ ...base, sessionsEnv: {} });
    expect(((await (await host.request("/api/status", { headers })).json()) as { sessionsSource: string }).sessionsSource).toBe("files");
    // A name that no registry holds is a 404 on a host too, never a 500. The scan child reports it as a usage error (400).
    const scan = await runScan({ kind: "transcript", tool: "claude", identity: "no-such-identity-zz", id: "x", configs: [] });
    expect(scan.ok).toBe(false);
    expect(scanFailureStatus(scan.status, scan.error)).toBe(404);
    expect(scanFailureStatus(504, "transcript scan timed out after 30s")).toBe(504);
    expect(scanFailureStatus(undefined, "boom")).toBe(500);
  }, 40_000);

  test("the transcript by ref picks the newest copy over nodes, even when an old copy has a higher generation", async () => {
    const old = await shipped({ [CLAUDE_A]: claudeLines("a", 0, 4).join("\n") + "\n" }, "node-a");
    await shipped({ [CLAUDE_A]: claudeLines("a", 0, 10).join("\n") + "\n" }, "node-b", old.index, old.store);
    old.index.files.find((f) => f.node === "node-a")!.generation = 1;
    const app = podApp({ transcripts: { archive: new TranscriptArchive(new FakeReadStore(old.index), old.store, ARCHIVE_OPTS) } });
    const body = (await (await app.request(`/api/sessions/transcript?tool=claude&identity=alpha&id=${UUID_A}`, { headers })).json()) as { transcript: { totalTurns: number } };
    expect(body.transcript.totalTurns).toBe(10);
  });

  test("a failed archive read logs its kind once a minute, with no value in the line", async () => {
    resetStoreFailureLog();
    const hang = new Promise<never>(() => undefined);
    const store = { nodes: () => hang, sessions: () => Promise.reject(new Error("secret-host.invalid refused")), parts: () => hang, session: () => hang, find: () => hang, ledger: () => hang } as unknown as ArchiveReadStore;
    const lines: string[] = [];
    const warn = console.warn;
    console.warn = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      const app = podApp({ transcripts: { archive: new TranscriptArchive(store, new MemoryStore(), ARCHIVE_OPTS) } });
      for (let i = 0; i < 3; i++) await app.request("/api/sessions/tree", { headers });
    } finally {
      console.warn = warn;
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("archive read failed");
    expect(lines[0]).not.toContain("secret-host");
    expect(logStoreFailure("x", undefined, 0)).toBe(true);
    expect(logStoreFailure("x", undefined, 30_000)).toBe(false);
    expect(logStoreFailure("x", undefined, 61_000)).toBe(true);
  });

  test("the deadline aborts the object store read, so no socket or buffer outlives it", async () => {
    let aborted = false;
    let calls = 0;
    const store = new MemoryStore();
    const a = await shipped({ [CLAUDE_A]: claudeLines("a", 0, 6).join("\n") + "\n" });
    a.store.get = (_key: string, opts?: { signal?: AbortSignal }) => {
      calls += 1;
      return new Promise<never>((_, reject) => {
        opts?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });
    };
    void store;
    const app = podApp({ transcripts: { archive: new TranscriptArchive(new FakeReadStore(a.index), a.store, ARCHIVE_OPTS), deadlineMs: 150 } });
    expect((await app.request(`/api/sessions/transcript?tool=claude&identity=alpha&id=${UUID_A}`, { headers })).status).toBe(504);
    await Bun.sleep(20);
    expect(calls).toBe(1);
    expect(aborted).toBe(true);
  });

  test("withDeadline gives the work a signal that fires at the deadline and not before a result", async () => {
    let seen: AbortSignal | undefined;
    await expect(withDeadline((signal) => { seen = signal; return new Promise<never>(() => undefined); }, 50, "x")).rejects.toThrow("did not answer");
    expect(seen?.aborted).toBe(true);
    let ok: AbortSignal | undefined;
    expect(await withDeadline(async (signal) => { ok = signal; return 7; }, 1000, "x")).toBe(7);
    expect(ok?.aborted).toBe(false);
  });

  test("host mode is unchanged: the file scan runs, no archive read, and an unknown identity is a 404 on tree and transcript", async () => {
    const boom = () => { throw new Error("the archive must not be read in host mode"); };
    const store = { nodes: boom, sessions: boom, parts: boom, session: boom, find: boom, ledger: boom } as unknown as ArchiveReadStore;
    const kinds: string[] = [];
    // The scan child reports an unknown identity as a usage error (400); the route must say 404.
    const sessionScan = (async (kind: string, params: { identity?: string }) => {
      kinds.push(kind);
      if (params.identity === "no-such-identity-zz") return { ok: false, status: 400, error: 'No identity named "no-such-identity-zz" found.' };
      return { ok: true, payload: kind === "tree" ? { tools: [], generatedAt: "2026-12-03T00:00:00.000Z", days: 1, cached: false } : { transcript: { turns: [] }, cached: false } };
    }) as unknown as ConsoleAppDeps["sessionScan"];
    const host = createApp({ ...base, sessionsEnv: {}, sessionScan, transcripts: { archive: new TranscriptArchive(store, new MemoryStore(), ARCHIVE_OPTS) } });
    expect((await host.request("/api/sessions/tree?tool=claude&identity=no-such-identity-zz&days=1", { headers })).status).toBe(404);
    expect((await host.request("/api/sessions/transcript?tool=claude&identity=no-such-identity-zz&id=x", { headers })).status).toBe(404);
    const ok = (await (await host.request("/api/sessions/tree?days=1", { headers })).json()) as { source?: string; tools: unknown[] };
    expect(ok.source).toBeUndefined();
    expect(kinds).toEqual(["tree", "transcript", "tree"]);
  });

  test("a failed scan keeps its status through the cache, on the first and on the repeated request", async () => {
    const fail = async () => ({ ok: false as const, status: 400, error: 'No identity named "zz" found.' });
    for (const kind of ["tree", "transcript"] as const) {
      const params = { tool: "claude", identity: `zz-${kind}`, id: "x" };
      const first = await cachedScan(kind, params, 1000, fail as never);
      expect(first).toMatchObject({ ok: false, status: 400 });
      const again = await cachedScan(kind, params, 1000, fail as never);
      expect(again).toMatchObject({ ok: false, status: 400 });
    }
    const timeout = await cachedScan("transcript", { tool: "claude", identity: "t", id: "y" }, 1000, (async () => ({ ok: false as const, status: 504, error: "transcript scan timed out after 30s" })) as never);
    expect(timeout.status).toBe(504);
    expect(scanFailureStatus(timeout.status, timeout.error)).toBe(504);
  });
});
