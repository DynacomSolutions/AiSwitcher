import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { NodeProgress, NodeStateRow, PartRecord, TranscriptFileRow, TranscriptIndex } from "../../src/gateway/transcripts/index-store.ts";
import type { TranscriptRef } from "../../src/gateway/transcripts/classify.ts";
import { ObjectStoreError, type ObjectStore } from "../../src/gateway/transcripts/object-store.ts";
import { Decrypter, generateIdentity, identityToRecipient } from "age-encryption";

/** One synthetic age key pair for the whole test run. The private key exists in memory only. */
const generated = await generateIdentity();
export const AGE = { identity: generated, recipient: await identityToRecipient(generated) };

/** The plain bytes of a stored part: age decrypt, then gunzip. */
export async function plainOfStored(stored: Uint8Array): Promise<Uint8Array> {
  const d = new Decrypter();
  d.addIdentity(AGE.identity);
  return Bun.gunzipSync(new Uint8Array(await d.decrypt(stored)));
}

/** Helpers for the transcript shipper and reader tests. All data is synthetic. */

export class MemoryStore implements ObjectStore {
  readonly objects = new Map<string, Uint8Array>();
  readonly puts: string[] = [];
  failPut: ((key: string) => boolean) | undefined;
  down = false;

  private check(op: "put" | "get" | "exists"): void {
    if (this.down) throw new ObjectStoreError(op, "ECONNREFUSED");
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.check("put");
    if (this.failPut?.(key)) throw new ObjectStoreError("put", "EIO");
    if (this.objects.has(key)) throw new Error(`the shipper overwrote ${key}`);
    this.objects.set(key, bytes.slice());
    this.puts.push(key);
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    this.check("get");
    return this.objects.get(key)?.slice();
  }

  async exists(key: string): Promise<boolean> {
    this.check("exists");
    return this.objects.has(key);
  }
}

interface MemFile extends TranscriptFileRow {
  diverged: string | null;
}

/** In-memory index with the same compare-and-set rule as the SQL. */
export class MemoryIndex implements TranscriptIndex {
  readonly files: MemFile[] = [];
  readonly parts = new Map<number, PartRecord[]>();
  readonly nodes = new Map<string, NodeStateRow>();
  down = false;
  failCommits = 0;
  metadataUpdates = 0;
  private nextId = 1;

  private check(): void {
    if (this.down) throw new Error("index down");
  }

  async ping(): Promise<void> {
    this.check();
  }

  async loadNode(node: string): Promise<TranscriptFileRow[]> {
    this.check();
    const best = new Map<string, MemFile>();
    for (const f of this.files.filter((x) => x.node === node)) {
      const k = `${f.tool}|${f.identity}|${f.projectKey}|${f.sessionId}`;
      const cur = best.get(k);
      if (!cur || f.generation > cur.generation) best.set(k, f);
    }
    return [...best.values()].map((f) => ({ ...f }));
  }

  async openFile(node: string, ref: TranscriptRef, generation: number, relPath: string): Promise<TranscriptFileRow> {
    this.check();
    let f = this.files.find((x) => x.node === node && x.tool === ref.tool && x.identity === ref.identity && x.projectKey === ref.projectKey && x.sessionId === ref.sessionId && x.generation === generation);
    if (!f) {
      f = { id: this.nextId++, node, ...ref, generation, relPath, shippedBytes: 0, headSha256: null, headLen: 0, tailSha256: null, tailLen: 0, firstEventAtMs: null, lastEventAtMs: null, lastShippedAtMs: null, divergedAtMs: null, detectedProject: null, metadataVersion: 0, diverged: null };
      this.files.push(f);
    }
    return { ...f };
  }

  async commitPart(fileId: number, part: PartRecord, head: { sha256: string; len: number } | null): Promise<boolean> {
    this.check();
    if (this.failCommits > 0) {
      this.failCommits -= 1;
      throw new Error("index write failed");
    }
    const f = this.files.find((x) => x.id === fileId)!;
    if (f.shippedBytes !== part.startOffset) return false;
    f.shippedBytes = part.endOffset;
    if (f.headSha256 === null && head) {
      f.headSha256 = head.sha256;
      f.headLen = head.len;
    }
    f.tailSha256 = part.tailSha256;
    f.tailLen = part.tailLen;
    f.lastShippedAtMs = Date.now();
    if (part.firstEventAtMs !== null) f.firstEventAtMs = Math.min(f.firstEventAtMs ?? Infinity, part.firstEventAtMs);
    if (part.lastEventAtMs !== null) f.lastEventAtMs = Math.max(f.lastEventAtMs ?? 0, part.lastEventAtMs);
    if (!f.detectedProject && part.detectedProject) f.detectedProject = part.detectedProject;
    if (part.metadataVersion !== undefined) f.metadataVersion = Math.max(f.metadataVersion ?? 0, part.metadataVersion);
    this.parts.set(fileId, [...(this.parts.get(fileId) ?? []), part]);
    return true;
  }

  async updateFileMetadata(
    fileId: number,
    meta: { firstEventAtMs: number | null; lastEventAtMs: number | null; detectedProject: string | null; metadataVersion: number },
  ): Promise<void> {
    this.check();
    this.metadataUpdates += 1;
    const f = this.files.find((x) => x.id === fileId)!;
    if (meta.firstEventAtMs !== null) f.firstEventAtMs = Math.min(f.firstEventAtMs ?? Infinity, meta.firstEventAtMs);
    if (meta.lastEventAtMs !== null) f.lastEventAtMs = Math.max(f.lastEventAtMs ?? 0, meta.lastEventAtMs);
    if (!f.detectedProject && meta.detectedProject) f.detectedProject = meta.detectedProject;
    f.metadataVersion = Math.max(f.metadataVersion ?? 0, meta.metadataVersion);
  }

  async markDiverged(fileId: number, reason: string): Promise<void> {
    this.check();
    const f = this.files.find((x) => x.id === fileId)!;
    f.diverged = reason;
    f.divergedAtMs = Date.now();
  }

  async saveNode(node: string, p: NodeProgress, extra: { failuresDelta: number; lastError?: string; shippedNow: boolean }): Promise<void> {
    this.check();
    const prev = this.nodes.get(node);
    this.nodes.set(node, {
      node,
      ...p,
      failures: (prev?.failures ?? 0) + extra.failuresDelta,
      lastError: extra.lastError ?? prev?.lastError ?? null,
      lastErrorAtMs: extra.lastError ? Date.now() : prev?.lastErrorAtMs ?? null,
      lastShipAtMs: extra.shippedNow ? Date.now() : prev?.lastShipAtMs ?? null,
      importStartedAtMs: prev?.importStartedAtMs ?? Date.now(),
      importCompleteAtMs: prev?.importCompleteAtMs ?? (p.complete ? Date.now() : null),
    });
  }
}

export const T0 = Date.UTC(2026, 2, 1, 9, 0, 0);
export const ts = (i: number): string => new Date(T0 + i * 1000).toISOString();

export function claudeLines(tag: string, from: number, n: number): string[] {
  const out: string[] = [];
  for (let i = from; i < from + n; i++) {
    out.push(
      i % 2 === 0
        ? JSON.stringify({ type: "user", message: { role: "user", content: `Prompt ${i} ${tag}` }, cwd: "/srv/example-repo", timestamp: ts(i) })
        : JSON.stringify({ type: "assistant", message: { role: "assistant", model: "model-a-1", content: [{ type: "text", text: `Answer ${i} ${tag}` }] }, timestamp: ts(i) }),
    );
  }
  return out;
}

export const UUID_A = "11111111-1111-4111-8111-111111111111";
export const UUID_B = "22222222-2222-4222-8222-222222222222";
export const UUID_C = "33333333-3333-4333-8333-333333333333";

export async function makeRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ais-transcript-"));
}

export async function writeRel(root: string, rel: string, text: string): Promise<string> {
  const path = join(root, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

export const CLAUDE_A = `claude/alpha.projects/-srv-example-repo/${UUID_A}.jsonl`;
export const CLAUDE_B = `claude/alpha/projects/-srv-example-repo/${UUID_B}.jsonl`;
export const CODEX_C = `codex/beta/sessions/2026/03/01/rollout-2026-03-01T09-00-00-${UUID_C}.jsonl`;
