import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, readdir, readFile, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  classifyTranscript,
  keySegment,
  partObjectKey,
  walkTranscripts,
  type TranscriptFile,
  type WalkTranscriptsError,
  type WalkTranscriptsStats,
} from "../../src/gateway/transcripts/classify.ts";
import { missingReaderSettings, readerConfigFromEnv, shipperConfigFromEnv } from "../../src/gateway/transcripts/config.ts";
import { renderShipperMetrics } from "../../src/gateway/transcripts/serve.ts";
import { detectProjectFromTranscriptBytes, eventTimes, TRANSCRIPT_METADATA_VERSION, TranscriptShipper, type ShipperOptions } from "../../src/gateway/transcripts/shipper.ts";
import { AGE, CLAUDE_A, CLAUDE_B, CODEX_C, MemoryIndex, MemoryStore, UUID_A, claudeLines, makeRoot, plainOfStored, ts, writeRel } from "./transcript-kit.ts";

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
    if (e.isSymbolicLink()) continue;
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
    recipient: AGE.recipient,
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

const plainOf = async (store: MemoryStore, keys: string[]): Promise<string> => (await Promise.all(keys.map(async (k) => new TextDecoder().decode(await plainOfStored(store.objects.get(k)!))))).join("");
/** A part key: `<prefix>/<start>-<end>.<nonce>.jsonl.gz.age`. */
const KEY_RE = (prefix: string, start: number, end: number): RegExp => new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/${start}-${end}\\.[0-9a-f]{24}\\.jsonl\\.gz\\.age$`);

describe("classifyTranscript", () => {
  test("walks a standalone identities root, including sibling Claude projects", async () => {
    const r = await root();
    const subagent = `claude/alpha.projects/-srv-example-repo/${UUID_A}/subagents/deep/agent-a1.jsonl`;
    const paths = [CLAUDE_A, CLAUDE_B, CODEX_C, subagent];
    for (const path of paths) await writeRel(r, path, "{}\n");

    const found = new Map<string, TranscriptFile>();
    for await (const file of walkTranscripts(r)) found.set(file.relPath, file);

    expect([...found.keys()].sort()).toEqual(paths.sort());
    expect(found.get(CLAUDE_A)).toMatchObject({ identity: "alpha", sessionId: UUID_A, path: join(r, CLAUDE_A) });
    expect(found.get(CLAUDE_B)).toMatchObject({ identity: "alpha" });
    expect(found.get(subagent)).toMatchObject({ identity: "alpha", sessionId: `${UUID_A}/a1` });
    expect(found.get(CODEX_C)).toMatchObject({ identity: "beta" });
  });

  test("maps tool folders to tool, identity, project key and session", () => {
    expect(classifyTranscript(CLAUDE_A)).toEqual({ tool: "claude", identity: "alpha", projectKey: "-srv-example-repo", sessionId: UUID_A });
    expect(classifyTranscript(`claude/alpha/projects/-srv-p/${UUID_A}/subagents/deep/agent-a1.jsonl`)).toEqual({ tool: "claude", identity: "alpha", projectKey: "-srv-p", sessionId: `${UUID_A}/a1` });
    expect(classifyTranscript(CODEX_C)?.sessionId).toBe("33333333-3333-4333-8333-333333333333");
    expect(classifyTranscript("pi/p1/sessions/bucket/2026-03-01_abc.jsonl")).toEqual({ tool: "pi", identity: "p1", projectKey: "bucket", sessionId: "abc" });
    expect(classifyTranscript("pi/p1/sessions/2026-03-01_flat.jsonl")).toEqual({ tool: "pi", identity: "p1", projectKey: "_", sessionId: "flat" });
    expect(classifyTranscript("pi/p1/sessions/plain-flat.jsonl")).toEqual({ tool: "pi", identity: "p1", projectKey: "_", sessionId: "plain-flat" });
    expect(classifyTranscript("grok/g1/sessions/b/sess-1/chat_history.jsonl")).toEqual({ tool: "grok", identity: "g1", projectKey: "b", sessionId: "sess-1" });
    expect(classifyTranscript("kimi/k1/sessions/s1/agents/agent-2/wire.jsonl")?.sessionId).toBe("s1/agent-2");
    expect(classifyTranscript("gemini/g1/sessions/b/sess-1.jsonl")).toEqual({ tool: "gemini", identity: "g1", projectKey: "b", sessionId: "sess-1" });
    expect(classifyTranscript(`gemini/g1/agy-state/brain/${UUID_A}/.system_generated/logs/transcript.jsonl`)).toEqual({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_A });
    expect(classifyTranscript(`gemini/g1/agy-state/antigravity-cli/brain/${UUID_A}/.system_generated/logs/transcript.jsonl`)).toEqual({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_A });
    expect(classifyTranscript(`gemini/g1/agy-state/brain/${UUID_A}/.system_generated/logs/transcript_full.jsonl`)).toBeUndefined();
    expect(classifyTranscript("subq/s1/sessions/b/sess-2.jsonl")).toEqual({ tool: "subq", identity: "s1", projectKey: "b", sessionId: "sess-2" });
  });

  test("M2: walks both flat and bucketed Pi session layouts", async () => {
    const r = await root();
    const bucketed = "pi/p1/sessions/bucket-a/2026-04-01_sess-bucketed.jsonl";
    const flat = "pi/p1/sessions/2026-04-01_sess-flat.jsonl";
    await writeRel(r, bucketed, "{}\n");
    await writeRel(r, flat, "{}\n");

    const found = new Map<string, TranscriptFile>();
    for await (const file of walkTranscripts(r)) found.set(file.relPath, file);

    expect([...found.keys()].sort()).toEqual([flat, bucketed].sort());
    expect(found.get(bucketed)).toMatchObject({ tool: "pi", identity: "p1", projectKey: "bucket-a", sessionId: "sess-bucketed" });
    expect(found.get(flat)).toMatchObject({ tool: "pi", identity: "p1", projectKey: "_", sessionId: "sess-flat" });
  });

  test("M1: surfaces inaccessible transcript directories and unclassified files via callbacks and stats", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, "{}\n");
    // Unrecognised nested file under a walked tool directory.
    const strayRel = "pi/p1/sessions/a/b/c/stray.jsonl";
    await writeRel(r, strayRel, "{}\n");

    // Inaccessible directory (non-root uid only; missing root still exercises error surfacing under root).
    const lockedDir = join(r, "codex/beta/sessions/locked");
    await mkdir(lockedDir, { recursive: true });
    await writeRel(r, "codex/beta/sessions/locked/rollout-2026-04-01-44444444-4444-4444-8444-444444444444.jsonl", "{}\n");
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    if (!isRoot) await chmod(lockedDir, 0o000);

    const errors: WalkTranscriptsError[] = [];
    const unclassified: Array<{ path: string; relPath: string }> = [];
    const stats: WalkTranscriptsStats = { dirErrors: 0, statErrors: 0, unclassifiedFiles: 0 };
    const found: TranscriptFile[] = [];
    for await (const file of walkTranscripts(r, {
      stats,
      onError: (err) => errors.push(err),
      onUnclassified: (f) => unclassified.push(f),
    })) {
      found.push(file);
    }

    expect(found.some((f) => f.relPath === CLAUDE_A)).toBe(true);
    expect(unclassified.map((u) => u.relPath)).toEqual([strayRel]);
    expect(stats.unclassifiedFiles).toBe(1);
    if (!isRoot) {
      expect(stats.dirErrors).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ op: "readdir", relPath: "codex/beta/sessions/locked", code: "EACCES" });
    }

    // Missing root itself must also surface a readdir error instead of silently returning empty.
    const missingErrors: WalkTranscriptsError[] = [];
    const missingStats: WalkTranscriptsStats = { dirErrors: 0, statErrors: 0, unclassifiedFiles: 0 };
    for await (const _ of walkTranscripts(join(r, "does-not-exist"), {
      stats: missingStats,
      onError: (err) => missingErrors.push(err),
    })) {
      // no files expected
    }
    expect(missingStats.dirErrors).toBe(1);
    expect(missingErrors[0]).toMatchObject({ op: "readdir", relPath: "", code: "ENOENT" });
  });

  test("walks Antigravity Gemini brain transcripts through an in-root symlink once and skips escaping symlinks", async () => {
    const r = await root();
    const realBrain = join(r, "gemini/g1/agy-state/antigravity-cli/brain");
    const relReal = `gemini/g1/agy-state/antigravity-cli/brain/${UUID_A}/.system_generated/logs/transcript.jsonl`;
    await writeRel(r, relReal, JSON.stringify({
      step_index: 0,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-08T05:57:14Z",
      tool_calls: [{ name: "read_file", args: { Path: "\"/srv/repositories/.worktrees/Acme/t3-h-0123456789ab/Widget/src/app.ts\"" } }],
    }) + "\n");
    await symlink("antigravity-cli/brain", join(r, "gemini/g1/agy-state/brain"));

    // An out-of-root brain symlink must be ignored completely.
    const outside = await root();
    await writeRel(outside, "44444444-4444-4444-8444-444444444444/.system_generated/logs/transcript.jsonl", "{}\n");
    await mkdir(join(r, "gemini/g2/agy-state"), { recursive: true });
    await symlink(outside, join(r, "gemini/g2/agy-state/brain"));

    const found: TranscriptFile[] = [];
    for await (const file of walkTranscripts(r)) found.push(file);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_A });

    // Ship the file and verify created_at event times and detectedProject are persisted.
    const index = new MemoryIndex();
    const store = new MemoryStore();
    const shipper = new TranscriptShipper({ root: r, node: "n1", index, store, concurrency: 1, flushGapMs: 0, settleMs: 0, partBytes: 65536, retryMs: 1000, recipient: AGE.recipient, log: () => undefined });
    const res = await shipper.scanOnce();
    expect(res.shippedParts).toBe(1);
    expect(res.failures).toBe(0);
    const shipped = index.files.find((f) => f.sessionId === UUID_A);
    expect(shipped?.detectedProject).toBe("acme/widget");
    expect(shipped?.firstEventAtMs).toBe(Date.parse("2026-12-08T05:57:14Z"));
  });

  test("detectProjectFromTranscriptBytes matches canonical repo paths in linear time without backtracking", () => {
    const enc = new TextEncoder();
    const pathological = `${"/a".repeat(40)}/nope`;
    const payload = enc.encode(`${JSON.stringify({ content: `Inspecting ${pathological} for config` })}\n`);
    const started = performance.now();
    expect(detectProjectFromTranscriptBytes("gemini", payload)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(100);

    const wtPayload = enc.encode(`${JSON.stringify({ content: "Opened /srv/repositories/.worktrees/Acme/t3-h-123/Widget/src/app.ts" })}\n`);
    expect(detectProjectFromTranscriptBytes("gemini", wtPayload)).toBe("acme/widget");
    const repoPayload = enc.encode(`${JSON.stringify({ content: "Mirror /srv/repositories/Acme/Widget/README.md" })}\n`);
    expect(detectProjectFromTranscriptBytes("gemini", repoPayload)).toBe("acme/widget");
  });

  test("detectProjectFromTranscriptBytes strips trailing prose punctuation from repo paths and reads Claude tool_use blocks", () => {
    const enc = new TextEncoder();
    const cases: Array<[string, string]> = [
      ["Check /srv/repositories/Acme/Ergon.", "acme/ergon"],
      ["Check /srv/repositories/Acme/Beacon.,;:", "acme/beacon"],
      ["See (/srv/repositories/Acme/Widget).", "acme/widget"],
      ["Link [/srv/repositories/Acme/Portal]", "acme/portal"],
      ["Repo /srv/repositories/Acme/My.Repo.", "acme/my.repo"],
      ["Dot repo /srv/repositories/Acme/.cluster.", "acme/.cluster"],
    ];
    for (const [text, expected] of cases) {
      const payload = enc.encode(`${JSON.stringify({ content: text })}\n`);
      expect(detectProjectFromTranscriptBytes("claude", payload)).toBe(expected);
    }

    const claudeToolUse = enc.encode(
      `${JSON.stringify({
        type: "assistant",
        cwd: "/srv/repositories/Acme",
        message: {
          content: [
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/srv/repositories/Acme/Ergon/src/index.ts" } },
          ],
        },
      })}\n`,
    );
    expect(detectProjectFromTranscriptBytes("claude", claudeToolUse)).toBe("acme/ergon");
  });

  test("structured working folders accept backslashes and reject traversal or competing layouts", () => {
    const detect = (cwd: string) => detectProjectFromTranscriptBytes(
      "codex",
      new TextEncoder().encode(JSON.stringify({ type: "session_meta", payload: { cwd } })),
    );
    expect(detect("C:\\work\\repositories\\.worktrees\\Fixture-Org\\task\\Fixture-Repo")).toBe("fixture-org/fixture-repo");
    expect(detect("/srv/repositories/fixture-org\\fixture-repo")).toBeUndefined();
    expect(detect("\\repositories\\fixture-org\\fixture-repo")).toBeUndefined();
    expect(detect("C:repositories\\fixture-org\\fixture-repo")).toBeUndefined();
    expect(detect("/srv/repositories/fixture-org/fixture-repo/..")).toBeUndefined();
    expect(detect("/srv/repositories/fixture-org/fixture-repo/repositories/other-org/other-repo")).toBeUndefined();
    expect(detect("https://example.com/repositories/fixture-org/fixture-repo")).toBeUndefined();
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
    expect(partObjectKey(ref, 0, 0, 120, "ab12")).toBe("claude/alpha/-srv-p/s1/0-120.ab12.jsonl.gz");
    expect(partObjectKey(ref, 2, 120, 300, "ab12")).toBe("claude/alpha/-srv-p/s1/g2/120-300.ab12.jsonl.gz");
    expect(partObjectKey(ref, 0, 0, 120, "ab12", { encrypted: true })).toBe("claude/alpha/-srv-p/s1/0-120.ab12.jsonl.gz.age");
    expect(partObjectKey(ref, 2, 120, 300, "ab12", { encrypted: true })).toBe("claude/alpha/-srv-p/s1/g2/120-300.ab12.jsonl.gz.age");
    expect(keySegment("a/b")).toBe("a%2Fb");
    expect(keySegment("..")).toBe("%2E%2E");
  });
});

describe("config", () => {
  const env = {
    AIS_TRANSCRIPT_ROOT: "/agent-identities",
    AIS_TRANSCRIPT_NODE: "node-a",
    AIS_TRANSCRIPT_STORE_URL: "http://store.example.com",
    AIS_TRANSCRIPT_AGE_RECIPIENT: AGE.recipient,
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

  test("the shipper uses its own session route alongside the gateway transaction route", () => {
    const sessionUrl = "postgres://session.example.com/x";
    const cfg = shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_SESSION_DATABASE_URL: ` ${sessionUrl} ` });
    expect(cfg.sessionDatabaseUrl).toBe(sessionUrl);
    expect(cfg.databaseUrl).toBe(env.AIS_GATEWAY_DATABASE_URL);
  });

  test("a missing setting names the variable only", () => {
    const { AIS_TRANSCRIPT_NODE: _omit, ...rest } = env;
    expect(() => shipperConfigFromEnv(rest)).toThrow("AIS_TRANSCRIPT_NODE is not set");
    expect(() => shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_SECRET_ACCESS_KEY: "" })).toThrow(/^AIS_TRANSCRIPT_SECRET_ACCESS_KEY is not set$/);
  });

  test("the shipper requires an explicit root", () => {
    expect(() => shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_ROOT: undefined })).toThrow("AIS_TRANSCRIPT_ROOT is not set");
  });

  test("the console reader needs its own read key: there is no fallback to the shipper write key", () => {
    expect(missingReaderSettings({})).toContain("AIS_TRANSCRIPT_STORE_URL");
    // Only the write key is set: the archive read stays off and the missing names include the read key.
    expect(readerConfigFromEnv({ ...env, AIS_TRANSCRIPT_AGE_IDENTITY: AGE.identity })).toBeUndefined();
    expect(missingReaderSettings({ ...env, AIS_TRANSCRIPT_AGE_IDENTITY: AGE.identity })).toEqual(["AIS_TRANSCRIPT_READ_ACCESS_KEY_ID", "AIS_TRANSCRIPT_READ_SECRET_ACCESS_KEY"]);
    const ro = readerConfigFromEnv({ ...env, AIS_TRANSCRIPT_READ_ACCESS_KEY_ID: "SYNTHETIC_FIXTURE_ro", AIS_TRANSCRIPT_READ_SECRET_ACCESS_KEY: "SYNTHETIC_FIXTURE_rokey", AIS_TRANSCRIPT_AGE_IDENTITY: AGE.identity })!;
    expect(ro.store.accessKeyId).toBe("SYNTHETIC_FIXTURE_ro");
    expect(ro.ageIdentity).toBe(AGE.identity);
    expect(readerConfigFromEnv({ AIS_TRANSCRIPT_STORE_URL: "x" })).toBeUndefined();
  });

  test("the console decrypts with the session store identity when the archive has none of its own, allows omitting both, and warns/ignores malformed values", () => {
    const read = { ...env, AIS_TRANSCRIPT_READ_ACCESS_KEY_ID: "SYNTHETIC_FIXTURE_ro", AIS_TRANSCRIPT_READ_SECRET_ACCESS_KEY: "SYNTHETIC_FIXTURE_rokey" };
    expect(missingReaderSettings(read)).toEqual([]);
    expect(readerConfigFromEnv(read)!.ageIdentity).toBeUndefined();
    expect(readerConfigFromEnv({ ...read, AIS_SESSIONS_AGE_IDENTITY: AGE.identity })!.ageIdentity).toBe(AGE.identity);

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const fromTranscript = readerConfigFromEnv({ ...read, AIS_TRANSCRIPT_AGE_IDENTITY: "not-an-age-identity-secret" })!;
      expect(fromTranscript.ageIdentity).toBeUndefined();
      expect(warnings.some((w) => w.includes("AIS_TRANSCRIPT_AGE_IDENTITY") && !w.includes("not-an-age-identity-secret"))).toBe(true);

      warnings.length = 0;
      const fromSessions = readerConfigFromEnv({ ...read, AIS_SESSIONS_AGE_IDENTITY: "bad-session-identity-secret" })!;
      expect(fromSessions.ageIdentity).toBeUndefined();
      expect(warnings.some((w) => w.includes("AIS_SESSIONS_AGE_IDENTITY") && !w.includes("bad-session-identity-secret"))).toBe(true);
    } finally {
      console.warn = origWarn;
    }
  });

  test("the shipper defaults to plain gzip even when AIS_TRANSCRIPT_AGE_RECIPIENT is set, and encrypts only with AIS_TRANSCRIPT_ENCRYPT", () => {
    const { AIS_TRANSCRIPT_AGE_RECIPIENT: _omit, ...rest } = env;
    expect(shipperConfigFromEnv(rest).recipient).toBeUndefined();
    expect(shipperConfigFromEnv(env).recipient).toBeUndefined();
    expect(shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_ENCRYPT: "1" }).recipient).toBe(AGE.recipient);
    expect(shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_ENCRYPT: " true " }).recipient).toBe(AGE.recipient);
    expect(shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_ENCRYPT: "TRUE" }).recipient).toBe(AGE.recipient);
    expect(shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_ENCRYPT: "false" }).recipient).toBeUndefined();
    expect(() => shipperConfigFromEnv({ ...rest, AIS_TRANSCRIPT_ENCRYPT: "1" })).toThrow("AIS_TRANSCRIPT_AGE_RECIPIENT is not set");
    expect(() => shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_ENCRYPT: "1", AIS_TRANSCRIPT_AGE_RECIPIENT: AGE.identity })).toThrow(/is not an age recipient/);
    try {
      shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_ENCRYPT: "1", AIS_TRANSCRIPT_AGE_RECIPIENT: AGE.identity });
    } catch (err) {
      expect((err as Error).message).not.toContain(AGE.identity);
    }
  });

  test("a stuck limit no longer than the scan pause plus the call time limits is refused at start", () => {
    expect(() => shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_SCAN_SECONDS: "600", AIS_TRANSCRIPT_STUCK_MINUTES: "10" })).toThrow(/AIS_TRANSCRIPT_STUCK_MINUTES times 60 must be more than/);
    expect(() => shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_SCAN_SECONDS: "20", AIS_TRANSCRIPT_STUCK_MINUTES: "1" })).toThrow(/must be more than 350/);
    expect(() => shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_SCAN_SECONDS: "20", AIS_TRANSCRIPT_STUCK_MINUTES: "10" })).not.toThrow();
    expect(shipperConfigFromEnv({ ...env, AIS_TRANSCRIPT_SCAN_SECONDS: "269", AIS_TRANSCRIPT_STUCK_MINUTES: "10" }).scanSeconds).toBe(269);
  });

});

describe("transcript shipper", () => {
  test("ships a file as one part under the documented key, with sha256 and event times", async () => {
    const r = await root();
    const text = claudeLines("a", 0, 6).join("\n") + "\n";
    await writeRel(r, CLAUDE_A, text);
    const { shipper, index, store } = make(r);
    const res = await shipper.scanOnce();
    const prefix = `claude/alpha/-srv-example-repo/${UUID_A}`;
    const key = [...store.objects.keys()][0]!;
    expect([...store.objects.keys()]).toHaveLength(1);
    expect(key).toMatch(KEY_RE(prefix, 0, Buffer.byteLength(text)));
    expect(await plainOf(store, [key])).toBe(text);
    // The stored bytes are age encrypted (not gzip, not plain text), and the row holds both hashes.
    expect(Buffer.from(store.objects.get(key)!.subarray(0, 7)).toString()).toBe("age-enc");
    expect(Buffer.from(store.objects.get(key)!).includes(Buffer.from("Prompt 0"))).toBe(false);
    const f = index.files[0]!;
    expect(f).toMatchObject({ node: "node-a", tool: "claude", identity: "alpha", projectKey: "-srv-example-repo", sessionId: UUID_A, generation: 0, shippedBytes: Buffer.byteLength(text), relPath: CLAUDE_A });
    const part = index.parts.get(f.id)![0]!;
    expect(part).toMatchObject({ startOffset: 0, endOffset: Buffer.byteLength(text), sha256: sha(text), storedSha256: sha(store.objects.get(key)!), encrypted: true, lines: 6, objectKey: key, objectBytes: store.objects.get(key)!.byteLength });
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
    const prefix = `claude/alpha/-srv-example-repo/${UUID_A}`;
    const [k1, k2] = a.store.puts as [string, string];
    expect(a.store.puts).toHaveLength(2);
    expect(k1).toMatch(KEY_RE(prefix, 0, Buffer.byteLength(first)));
    expect(k2).toMatch(KEY_RE(prefix, Buffer.byteLength(first), Buffer.byteLength(first) + Buffer.byteLength(more)));
    expect(await plainOf(a.store, [k1, k2])).toBe(first + more);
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
      expect(new TextDecoder().decode(await plainOfStored(store.objects.get(p.objectKey)!)).endsWith("\n")).toBe(true);
    }
    expect(at).toBe(Buffer.byteLength(text));
    expect(await plainOf(store, parts.map((p) => p.objectKey))).toBe(text);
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
    expect([...a.store.objects.keys()].some((k) => KEY_RE(`claude/alpha/-srv-example-repo/${UUID_A}/g1`, 0, Buffer.byteLength(fresh)).test(k))).toBe(true);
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

  test("every write has a fresh key, so an existing object is never overwritten", async () => {
    const r = await root();
    const text = claudeLines("a", 0, 3).join("\n") + "\n";
    await writeRel(r, CLAUDE_A, text);
    const store = new MemoryStore();
    // An object that sits where a key without a nonce would be: it stays as it is, and the part ships under its own key.
    const old = `claude/alpha/-srv-example-repo/${UUID_A}/0-${Buffer.byteLength(text)}.jsonl.gz.age`;
    store.objects.set(old, new Uint8Array([1, 2, 3]));
    const { shipper, index } = make(r, undefined, store);
    const res = await shipper.scanOnce();
    expect(res.failures).toBe(0);
    expect([...store.objects.get(old)!]).toEqual([1, 2, 3]);
    expect(index.files.map((f) => f.generation)).toEqual([0]);
    expect(store.puts).toHaveLength(1);
  });

  test("after a crash between the object and the index row, the next pass ships the range again under a new key", async () => {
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
    // The first object is unreferenced and stays (nothing deletes); the second is the one the row names.
    expect(store.puts).toHaveLength(2);
    expect(store.puts[0]).not.toBe(store.puts[1]);
    expect(index.files[0]!.shippedBytes).toBe(Buffer.byteLength(text));
    expect(index.parts.get(index.files[0]!.id)![0]!.objectKey).toBe(store.puts[1]!);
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

  test("the store metric has no series before the first store call ends, then 1 or 0; the index metric reads 0 before the start steps", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    const { shipper, store } = make(r);
    expect(renderShipperMetrics(undefined, "node-a")).not.toContain("ais_transcript_store_up");
    expect(renderShipperMetrics(undefined, "node-a")).toContain('ais_transcript_index_up{node="node-a"} 0');
    expect(renderShipperMetrics(shipper, "node-a")).not.toContain("ais_transcript_store_up");
    await shipper.scanOnce();
    expect(renderShipperMetrics(shipper, "node-a")).toContain('ais_transcript_store_up{node="node-a"} 1');
    store.down = true;
    await expect(shipper.scanOnce()).rejects.toThrow();
    expect(renderShipperMetrics(shipper, "node-a")).toContain('ais_transcript_store_up{node="node-a"} 0');
  });

  test("health fails only when the loop is stuck; a store or index outage shows as up metrics and keeps liveness green", async () => {
    const r = await root();
    await writeRel(r, CLAUDE_A, claudeLines("a", 0, 2).join("\n") + "\n");
    const { shipper, index, store, clock } = make(r);
    const min = 60_000;
    await shipper.scanOnce();
    expect(shipper.health(10 * min).ok).toBe(true);
    expect(renderShipperMetrics(shipper, "node-a")).toContain('ais_transcript_store_up{node="node-a"} 1');

    clock.advance(11 * min);
    expect(shipper.health(10 * min).reasons.join()).toContain("no ship loop progress");
    shipper.beat();
    expect(shipper.health(10 * min).ok).toBe(true);

    // A long store outage: the loop still beats at every pass, liveness stays green, the metric says down.
    store.down = true;
    for (let i = 0; i < 3; i += 1) {
      clock.advance(11 * min);
      await expect(shipper.scanOnce()).rejects.toThrow();
      expect(shipper.health(10 * min).ok).toBe(true);
    }
    expect(shipper.storeUp).toBe(false);
    expect(renderShipperMetrics(shipper, "node-a")).toContain('ais_transcript_store_up{node="node-a"} 0');
    store.down = false;
    await shipper.scanOnce();
    expect(shipper.storeUp).toBe(true);

    index.down = true;
    clock.advance(11 * min);
    await expect(shipper.scanOnce()).rejects.toThrow();
    expect(shipper.health(10 * min).ok).toBe(true);
    expect(shipper.indexUp).toBe(false);
    expect(renderShipperMetrics(shipper, "node-a")).toContain('ais_transcript_index_up{node="node-a"} 0');
  });

  test("detectProjectFromTranscriptBytes extracts project for Kimi and Grok tool calls and eventTimes reads ts", () => {
    const kimiWire = [
      JSON.stringify({ ts: "2026-12-06T10:00:00.000Z", message: { role: "assistant", tool_calls: [{ function: { name: "read_file", arguments: JSON.stringify({ path: "/srv/repositories/.worktrees/Acme/t3-h-0001/KimiProj/src/index.ts" }) } }] } }),
      JSON.stringify({ ts: "2026-12-06T10:05:00.000Z", message: { role: "assistant", content: "Done." } }),
    ].join("\n");
    expect(detectProjectFromTranscriptBytes("kimi", new TextEncoder().encode(kimiWire))).toBe("acme/kimiproj");
    expect(eventTimes(kimiWire)).toEqual({
      first: Date.parse("2026-12-06T10:00:00.000Z"),
      last: Date.parse("2026-12-06T10:05:00.000Z"),
    });

    const grokHistory = JSON.stringify({
      updated_at: "2026-12-06T11:00:00.000Z",
      payload: { content: "The current working directory is `/srv/repositories/Acme/.cluster`." },
    });
    expect(detectProjectFromTranscriptBytes("grok", new TextEncoder().encode(grokHistory))).toBe("acme/.cluster");
  });

  test("extracts Kimi wire.jsonl agentsMdFiles, systemPrompt, and time ms, plus Grok array content blocks", () => {
    const kimiWire = [
      JSON.stringify({ type: "metadata", protocol_version: "1.5", created_at: 1_796_503_723_911 }),
      JSON.stringify({
        type: "changeNotifier.snapshot",
        agentId: "main",
        agentsMdFiles: { "/srv/repositories/.worktrees/Acme/t3-h-1234/Skyline/AGENTS.md": "abc" },
      }),
      JSON.stringify({ type: "usage.record", agentId: "main", time: 1_796_602_261_721 }),
    ].join("\n");
    expect(detectProjectFromTranscriptBytes("kimi", new TextEncoder().encode(kimiWire))).toBe("acme/skyline");
    expect(eventTimes(kimiWire)).toEqual({
      first: 1_796_503_723_911,
      last: 1_796_602_261_721,
    });

    const kimiPromptOnly = JSON.stringify({
      type: "profile.bind",
      systemPrompt: "Working directory: /srv/repositories/Acme/PromptRepo\n",
      time: 1_796_602_261_721,
    });
    expect(detectProjectFromTranscriptBytes("kimi", new TextEncoder().encode(kimiPromptOnly))).toBe("acme/promptrepo");

    const grokArrayContent = JSON.stringify({
      type: "user",
      content: [{ type: "text", text: "<user_info>\nWorkspace Path: /srv/repositories/.worktrees/Acme/t3-h-abcd/GrokRepo\n</user_info>" }],
    });
    expect(detectProjectFromTranscriptBytes("grok", new TextEncoder().encode(grokArrayContent))).toBe("acme/grokrepo");
  });

  test("backfills detectedProject and event timestamps on already-shipped files without re-uploading parts", async () => {
    const r = await root();
    const kimiRel = "kimi/pool/sessions/wd_skyline_abc/session_1/agents/main/wire.jsonl";
    const kimiBody =
      [
        JSON.stringify({ type: "metadata", protocol_version: "1.5", created_at: 1_796_503_723_911 }),
        JSON.stringify({
          type: "changeNotifier.snapshot",
          agentsMdFiles: { "/srv/repositories/.worktrees/Acme/t3-h-1234/Skyline/AGENTS.md": "abc" },
        }),
        JSON.stringify({ type: "usage.record", time: 1_796_602_261_721 }),
      ].join("\n") + "\n";
    await writeRel(r, kimiRel, kimiBody);

    const grokRel = "grok/dynacom/sessions/%2Fsrv%2Frepositories%2FAcme%2FGrokRepo/sess-1/chat_history.jsonl";
    const grokBody =
      JSON.stringify({
        type: "user",
        content: [{ type: "text", text: "<user_info>\nWorkspace Path: /srv/repositories/Acme/GrokRepo\n</user_info>" }],
      }) + "\n";
    await writeRel(r, grokRel, grokBody);

    const { shipper, index, store } = make(r);
    await shipper.scanOnce();
    expect(store.puts).toHaveLength(2);

    // Simulate pre-v0.5.228 shipped rows: full shippedBytes, but metadata_version=0 and NULL detected_project/timestamps.
    for (const f of index.files) {
      f.detectedProject = null;
      f.firstEventAtMs = null;
      f.lastEventAtMs = null;
      f.metadataVersion = 0;
    }
    const { shipper: shipper2 } = make(r, index, store);
    await shipper2.scanOnce();
    // Zero new S3 uploads; both rows backfilled via lightweight updateFileMetadata.
    expect(store.puts).toHaveLength(2);
    expect(index.metadataUpdates).toBe(2);
    const kimiRow = index.files.find((f) => f.tool === "kimi")!;
    expect(kimiRow.detectedProject).toBe("acme/skyline");
    expect(kimiRow.firstEventAtMs).toBe(1_796_503_723_911);
    expect(kimiRow.lastEventAtMs).toBe(1_796_602_261_721);
    expect(kimiRow.metadataVersion).toBe(TRANSCRIPT_METADATA_VERSION);
    const grokRow = index.files.find((f) => f.tool === "grok")!;
    expect(grokRow.detectedProject).toBe("acme/grokrepo");
    expect(grokRow.firstEventAtMs).toBeGreaterThan(0);
    expect(grokRow.lastEventAtMs).toBeGreaterThan(0);
    expect(grokRow.metadataVersion).toBe(TRANSCRIPT_METADATA_VERSION);

    // Next scan does not re-backfill already-upgraded rows.
    await shipper2.scanOnce();
    expect(index.metadataUpdates).toBe(2);
  });

  test("uses plurality project resolution when project_key does not decode (org root or _)", async () => {
    const r = await root();
    const codexRel = "codex/acct-a/sessions/2026/12/05/rollout-2026-12-05T10-00-00-sess-plur.jsonl";
    const codexBody =
      [
        JSON.stringify({ timestamp: "2026-12-05T10:00:00.000Z", type: "session_meta", payload: { cwd: "/srv/repositories/acme" } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call", arguments: JSON.stringify({ file_path: "/srv/repositories/acme/app-one/src/a.ts" }) } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call", arguments: JSON.stringify({ file_path: "/srv/repositories/acme/app-one/src/b.ts" }) } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call", arguments: JSON.stringify({ file_path: "/srv/repositories/acme/app-two/src/c.ts" }) } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call", arguments: JSON.stringify({ file_path: "/srv/repositories/acme/app-three/src/d.ts" }) } }),
      ].join("\n") + "\n";
    await writeRel(r, codexRel, codexBody);

    const { shipper, index } = make(r);
    await shipper.scanOnce();
    const row = index.files.find((f) => f.tool === "codex")!;
    expect(row.detectedProject).toBe("acme/app-one");
    expect(row.metadataVersion).toBe(TRANSCRIPT_METADATA_VERSION);
  });
});
