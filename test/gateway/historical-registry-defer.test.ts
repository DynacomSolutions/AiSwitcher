import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { ingestHistoricalUsageBatch } from "../../src/gateway/historical-ingest-pg.ts";
import { FakeObjects, makeKeys, storeParts } from "./sessions-enrich-kit.ts";

/** An unavailable native Claude registry defers only native Claude files. Every name and value here is synthetic. */
const IDENTITY = "acct-a";
const DIR = "/srv/fixture/.claude/identities/custom-dir";
const CWD = "/srv/repositories/acme-org/ergon-repo";
const KEY = "-srv-repositories-acme-org-ergon-repo";

const usageLine = (ts: string, id: string): string => JSON.stringify({
  timestamp: ts, requestId: `req-${id}`, cwd: CWD,
  message: { id: `msg-${id}`, model: "claude-sonnet-4-5-20250929", usage: { input_tokens: 10_000, output_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
});

interface FakeFile { id: string; session: string; root: string | null; relPath: string | null; startedAt: string }

async function harness(files: FakeFile[]) {
  const keys = await makeKeys();
  const objects = new FakeObjects();
  const rows = await storeParts(objects, keys.recipient, "shared", [usageLine("2026-05-02T08:01:00.000Z", "one"), usageLine("2026-05-02T08:02:00.000Z", "two")], 2);
  const committed = rows[rows.length - 1]!.endOffset;
  const state = new Map<string, string>();
  const ledger = new Set<string>();
  const modes: string[] = [];
  let reads = 0;
  const run = (text: string, values: unknown[]): unknown[] => {
    if (text.includes("post_cutoff_candidates")) return [];
    if (text.includes("SELECT f.session_ref AS session")) return [];
    if (text.includes("AS file_version") && !text.includes("f.root")) {
      // The recheck under the lock sees the same unchanged rows.
      const ids = (values.find((v) => Array.isArray(v)) as string[] | undefined) ?? [];
      return ids.map((id) => ({ id, file_version: undefined, checkpoint_version: undefined }));
    }
    if (text.includes("FROM ais_session_file f")) {
      // The scan states its native scope and its row limit as bound values: apply both as the database would.
      const mode = values.find((v) => v === "all" || v === "only" || v === "exclude") as string;
      const limit = Number(values[values.length - 1]);
      modes.push(mode);
      const native = (f: FakeFile): boolean => f.root !== null && /(^|\/)\.claude\/identities\//u.test(f.root);
      return files
        .filter((f) => !state.has(f.id) && (mode === "all" || (mode === "only") === native(f)))
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((f) => ({
          id: f.id, kind: "claude", checkpoint_identity: undefined, identity: f.root === null ? IDENTITY : null, root: f.root, rel_path: f.relPath, pool: null,
          session_ref: f.session, generation: 0, committed_bytes: committed, cwd: null, project: null, started_at: new Date(f.startedAt),
        }));
    }
    if (text.includes("pool_apps")) return [{ provider: "claude", identity: IDENTITY, first_ts: new Date("2026-11-02T00:00:00Z"), is_pool_member: false }];
    if (text.includes("FROM ais_session_part")) {
      const ids = (values.find((v) => Array.isArray(v)) as string[] | undefined) ?? [];
      return ids.flatMap((id) => rows.map((r) => ({
        file_id: id, start_offset: r.startOffset, end_offset: r.endOffset, plain_bytes: r.plainBytes, object_bytes: r.objectBytes, plain_sha256: r.plainSha256, object_key: r.objectKey,
      })));
    }
    if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
    if (text.includes("INSERT INTO gateway_usage_historical_session_state")) {
      state.set(String(values[0]), String(values[9] ?? "ok"));
      return [];
    }
    if (text.includes("INSERT INTO gateway_usage ")) {
      const inserted: Array<{ ok: number }> = [];
      for (const r of values[0] as Array<{ historical_key: string }>) {
        if (ledger.has(r.historical_key)) continue;
        ledger.add(r.historical_key);
        inserted.push({ ok: 1 });
      }
      return inserted;
    }
    return [];
  };
  const sql = Object.assign((first: TemplateStringsArray | unknown[], ...rest: unknown[]) => {
    if (Array.isArray(first) && !("raw" in first)) return first;
    try { return Promise.resolve(run((first as TemplateStringsArray).join("?"), rest)); } catch (err) { return Promise.reject(err); }
  }, {
    unsafe: (text: string) => Promise.resolve(run(text, [])),
    begin: (...a: unknown[]) => (a[a.length - 1] as (tx: unknown) => Promise<unknown>)(sql),
    close: async () => undefined,
  }) as unknown as SQL;
  const archive = { parts: { read: async (key: string) => { reads += 1; return objects.read(key); } }, ageIdentity: keys.identity };
  return { sql, archive, state, ledger, modes, reads: () => reads };
}

const native = (id: string, startedAt: string): FakeFile => ({ id, session: `sess-${id}`, root: DIR, relPath: `projects/${KEY}/sess-${id}.jsonl`, startedAt });
const plain = (id: string, startedAt: string): FakeFile => ({ id, session: `sess-${id}`, root: null, relPath: null, startedAt });
const registry = async () => ({ registry: new Map([[DIR, IDENTITY]]), fingerprint: "fixture", excluded: 0 });
const down = async () => { throw new Error("registry offline"); };

describe("an unavailable Claude registry and the file budget", () => {
  test("the oldest native files never starve other files at maxFiles=1, and the native files get no checkpoint", async () => {
    const h = await harness([native("1", "2026-05-01T00:00:00Z"), native("2", "2026-05-01T01:00:00Z"), plain("3", "2026-05-02T00:00:00Z")]);
    const first = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive, loadClaudeRegistry: down, maxFiles: 1 });
    expect(first.eventsInserted).toBe(2);
    expect([...h.state.keys()]).toEqual(["3"]);
    // Native files still wait: the pass reports it is behind, so no history publishes over their missing events.
    expect(first.behind).toBe(true);
    expect(h.ledger.size).toBe(2);
    // The next pass has nothing but native files: nothing is read, keyed or marked, and it stays behind.
    const reads = h.reads();
    const second = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive, loadClaudeRegistry: down, maxFiles: 1 });
    expect(second.eventsInserted).toBe(0);
    expect(second.behind).toBe(true);
    expect(h.reads()).toBe(reads);
    expect([...h.state.keys()]).toEqual(["3"]);
    // The registry comes back: the deferred files are processed in order, each under its registry key.
    const third = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive, loadClaudeRegistry: registry, maxFiles: 1 });
    expect(third.eventsInserted).toBe(2);
    expect(third.behind).toBe(true);
    const fourth = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive, loadClaudeRegistry: registry, maxFiles: 1 });
    expect(fourth.eventsInserted).toBe(2);
    expect(fourth.behind).toBe(false);
    expect([...h.state.keys()].sort()).toEqual(["1", "2", "3"]);
    for (const key of h.ledger) expect(key.startsWith(`tr:claude:${IDENTITY}:`)).toBe(true);
  });

  test("with no native file pending, an unavailable registry does not hold the pass behind", async () => {
    const h = await harness([plain("3", "2026-05-02T00:00:00Z")]);
    const res = await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive, loadClaudeRegistry: down, maxFiles: 1 });
    expect(res.eventsInserted).toBe(2);
    expect(res.behind).toBe(false);
  });

  test("an available registry and local mode keep one scan over every file", async () => {
    const h = await harness([native("1", "2026-05-01T00:00:00Z"), plain("3", "2026-05-02T00:00:00Z")]);
    await ingestHistoricalUsageBatch(h.sql, { sessionsArchive: h.archive, loadClaudeRegistry: registry, maxFiles: 5 });
    expect(new Set(h.modes)).toEqual(new Set(["all"]));
    expect([...h.state.keys()].sort()).toEqual(["1", "3"]);
  });
});
