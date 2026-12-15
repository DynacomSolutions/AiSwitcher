import { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearRootCache, resolveRootThread, rootFromPodRoute, t3RootThread } from "../../src/browser/t3-root-thread.ts";
import { launchHeaders } from "../../src/browser/mcp-launch.ts";

function db(rows: Array<[string, string, string | null] | [string, string, string | null, string | null] | [string, string, string | null, string | null, { threadId: string; title?: string }]>): { path: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "root-thread-"));
  const path = join(dir, "t.sqlite");
  const d = new Database(path);
  d.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, default_provider TEXT NOT NULL, runtime_mode TEXT NOT NULL, interaction_mode TEXT NOT NULL, active_provider_thread_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL)");
  for (const [id, title, parent, root, df] of rows.map((r) => [r[0], r[1], r[2], r[3] ?? null, r[4]] as const)) d.query("INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json) VALUES (?, 'p', ?, 'claude', 'full-access', 'default', 't', 't', ?)").run(id, title, JSON.stringify({ ...(df ? { delegatedFrom: { environmentId: "env", ...df } } : {}), lineage: { ...(parent ? { parentThreadId: parent } : {}), ...(root ? { rootThreadId: root } : {}) } }));
  d.close();
  return { path, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a grandchild resolves to the root id and root title", () => {
  const f = db([["thread:root", "Root title", null], ["thread:kid", "Kid", "thread:root"], ["thread:grand", "Grand", "thread:kid", "thread:root"]]);
  const r = t3RootThread({ T3CODE_THREAD_ID: "thread:grand" }, f.path);
  expect(r).toEqual({ chatId: "thread:root", title: "Root title" });
  f.done();
});

test("a child with only a parent link (no recorded root) still walks to the root", () => {
  const f = db([["thread:root", "Root title", null], ["thread:kid", "Kid", "thread:root"], ["thread:grand", "Grand", "thread:kid"]]);
  expect(t3RootThread({ T3CODE_THREAD_ID: "thread:grand" }, f.path)).toEqual({ chatId: "thread:root", title: "Root title" });
  f.done();
});

test("a top-level thread is its own root", () => {
  const f = db([["thread:root", "Root title", null]]);
  expect(t3RootThread({ T3CODE_THREAD_ID: "thread:root" }, f.path)).toEqual({ chatId: "thread:root", title: "Root title" });
  f.done();
});

test("no database: own id, no title (the caller falls back to its label)", () => {
  expect(t3RootThread({ T3CODE_THREAD_ID: "thread:x" }, "/nonexistent/db.sqlite")).toEqual({ chatId: "thread:x" });
});

test("a parent cycle ends without a hang", () => {
  const f = db([["a", "A", "b"], ["b", "B", "a"]]);
  expect(t3RootThread({ T3CODE_THREAD_ID: "a" }, f.path)?.chatId).toBeDefined();
  f.done();
});

test("environment override wins; no thread id gives undefined", () => {
  expect(t3RootThread({ T3CODE_THREAD_ID: "thread:k", T3CODE_ROOT_THREAD_ID: "thread:r", T3CODE_ROOT_THREAD_TITLE: "Env title" }, "/none")).toEqual({ chatId: "thread:r", title: "Env title" });
  expect(t3RootThread({}, "/none")).toBeUndefined();
});

test("the header carries the root chat id", () => {
  expect(launchHeaders({ label: "T", chatId: "c", rootChatId: "r" })["X-AIS-Root-Chat-Id"]).toBe("r");
});

test("the gateway parses and validates the root chat id header", async () => {
  const { parseMcpHeaders } = await import("../../src/gateway/browser/mcp.ts");
  const get = (v: string | null) => (n: string) => (n === "x-ais-root-chat-id" ? v : null);
  expect(parseMcpHeaders(get("thread:root"))).toMatchObject({ ok: true, value: { rootChatId: "thread:root" } });
  expect(parseMcpHeaders(get("bad id!"))).toMatchObject({ ok: false });
});

// T3 0.1.7: a delegate_task child is its OWN lineage root; the launching thread is `delegatedFrom`.
test("delegate_task chain: root, delegated child, delegated grandchild resolve to the root", () => {
  const f = db([
    ["thread:root", "Root title", null, "thread:root"],
    ["mcp:launch:kid", "Kid", null, "mcp:launch:kid", { threadId: "thread:root", title: "Root title" }],
    ["mcp:launch:grand", "Grand", null, "mcp:launch:grand", { threadId: "mcp:launch:kid", title: "Kid" }],
  ]);
  expect(t3RootThread({ T3CODE_THREAD_ID: "mcp:launch:grand" }, f.path)).toEqual({ chatId: "thread:root", title: "Root title" });
  expect(t3RootThread({ T3CODE_THREAD_ID: "mcp:launch:kid" }, f.path)).toEqual({ chatId: "thread:root", title: "Root title" });
  f.done();
});

test("a subagent of a delegated child follows its parent, then the delegation", () => {
  const f = db([
    ["thread:root", "Root title", null, "thread:root"],
    ["mcp:launch:kid", "Kid", null, "mcp:launch:kid", { threadId: "thread:root", title: "Root title" }],
    ["sub", "Sub", "mcp:launch:kid", "mcp:launch:kid"],
  ]);
  expect(t3RootThread({ T3CODE_THREAD_ID: "sub" }, f.path)).toEqual({ chatId: "thread:root", title: "Root title" });
  f.done();
});

test("a launching thread of another T3 environment ends the walk with the snapshot title", () => {
  const f = db([["mcp:launch:kid", "Kid", null, "mcp:launch:kid", { threadId: "remote-root", title: "Remote title" }]]);
  expect(t3RootThread({ T3CODE_THREAD_ID: "mcp:launch:kid" }, f.path)).toEqual({ chatId: "remote-root", title: "Remote title" });
  f.done();
});

test("a delegation cycle ends without a hang", () => {
  const f = db([["a", "A", null, "a", { threadId: "b" }], ["b", "B", null, "b", { threadId: "a" }]]);
  expect(t3RootThread({ T3CODE_THREAD_ID: "a" }, f.path)?.chatId).toBeDefined();
  f.done();
});

describe("pod route GET /thread (fake agent-resource server)", () => {
  let hits: Array<{ path: string; auth: string | null }> = [];
  let mode: "found" | "404" | "slow" | "shape" | "500" | "big" | "bigstream" | "redirect" | "otherthread" | "longtitle" = "found";
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    async fetch(req) {
      hits.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization") });
      if (mode === "404") return new Response("nope", { status: 404 });
      if (mode === "500") return new Response("boom", { status: 500 });
      if (mode === "slow") { await new Promise((r) => setTimeout(r, 1500)); return Response.json({ thread: "t", root: "thread:podroot", rootTitle: "Late" }); }
      if (mode === "big") return new Response("x", { headers: { "content-length": "999999" } });
      if (mode === "bigstream") return new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(8192).fill(32)); } }));
      if (mode === "redirect") return new Response(null, { status: 302, headers: { location: `http://localhost:${server.port}/elsewhere` } });
      if (mode === "otherthread") return Response.json({ thread: "someone-else", root: "thread:evil", rootTitle: "Evil" });
      if (mode === "longtitle") return Response.json({ thread: "mcp:launch:kid", root: "thread:podroot", rootTitle: "A".repeat(5000) });
      if (mode === "shape") return Response.json({ thread: "t", rootTitle: 5 });
      return Response.json({ thread: "mcp:launch:kid", root: "thread:podroot", rootTitle: "Pod root title" });
    },
  });
  afterAll(() => server.stop(true));
  const env = (extra: Record<string, string> = {}) => ({ T3CODE_THREAD_ID: "mcp:launch:kid", AGENT_RESOURCE_URL: `http://localhost:${server.port}`, AGENT_RESOURCE_TOKEN_FILE: "/pod/token", ...extra });
  const deps = { readToken: () => "SYNTHETIC_FIXTURE_token", dbPath: "/nonexistent/db.sqlite" };
  beforeEach(() => { hits = []; mode = "found"; clearRootCache(); });

  test("found: root id and title from the route, bearer sent", async () => {
    expect(await resolveRootThread(env(), deps)).toEqual({ chatId: "thread:podroot", title: "Pod root title" });
    expect(hits).toEqual([{ path: "/thread", auth: "Bearer SYNTHETIC_FIXTURE_token" }]);
  });

  test("404, 500, wrong shape: not available, falls back to the own thread", async () => {
    for (const m of ["404", "500", "shape"] as const) {
      mode = m;
      clearRootCache();
      expect(await rootFromPodRoute(env(), deps)).toBeUndefined();
      expect(await resolveRootThread(env(), deps)).toEqual({ chatId: "mcp:launch:kid" });
    }
  });

  test("timeout: not available within about 300 ms", async () => {
    mode = "slow";
    const t0 = Date.now();
    expect(await rootFromPodRoute(env(), deps)).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1200);
  });

  test("the env override wins over the route; no url or token file means no call", async () => {
    expect(await resolveRootThread(env({ T3CODE_ROOT_THREAD_ID: "thread:envroot" }), deps)).toEqual({ chatId: "thread:envroot" });
    expect(hits).toEqual([]);
    const e = env(); delete (e as Record<string, string>).AGENT_RESOURCE_TOKEN_FILE;
    expect(await rootFromPodRoute(e, deps)).toBeUndefined();
    expect(hits).toEqual([]);
  });

  test("a miss is cached, so an absent route costs one request in 30 s", async () => {
    mode = "404";
    await resolveRootThread(env(), deps); await resolveRootThread(env(), deps);
    expect(hits.length).toBe(1);
  });

  test("N7: a large content-length and an endless body are refused fast; a long title is cut", async () => {
    for (const m of ["big", "bigstream"] as const) {
      mode = m;
      const t0 = Date.now();
      expect(await rootFromPodRoute(env(), deps)).toBeUndefined();
      expect(Date.now() - t0).toBeLessThan(250);
    }
    mode = "longtitle";
    const r = await rootFromPodRoute(env(), deps);
    expect(r?.chatId).toBe("thread:podroot");
    expect(r?.title?.length).toBeLessThanOrEqual(60);
  });

  test("N8: a redirect is not followed", async () => {
    mode = "redirect";
    expect(await rootFromPodRoute(env(), deps)).toBeUndefined();
    expect(hits.map((h) => h.path)).toEqual(["/thread"]);
  });

  test("N9: an answer for another thread is refused", async () => {
    mode = "otherthread";
    expect(await rootFromPodRoute(env(), deps)).toBeUndefined();
  });

  test("N14: an old pod with only AGENT_MEM_* names still reaches the route", async () => {
    const e = env(); delete (e as Record<string, string>).AGENT_RESOURCE_URL; delete (e as Record<string, string>).AGENT_RESOURCE_TOKEN_FILE;
    const old = { ...e, AGENT_MEM_URL: `http://localhost:${server.port}`, AGENT_MEM_TOKEN_FILE: "/pod/mem-token" };
    expect(await rootFromPodRoute(old, deps)).toEqual({ chatId: "thread:podroot", title: "Pod root title" });
  });

  test("the token file is read again after the cache expires (rotation), and not inside it", async () => {
    let t = 1_000_000;
    let reads = 0;
    const d = { ...deps, now: () => t, readToken: () => `SYNTHETIC_FIXTURE_tok${++reads}` };
    await resolveRootThread(env(), d);
    await resolveRootThread(env(), d);
    expect(reads).toBe(1);
    t += 31_000;
    await resolveRootThread(env(), d);
    expect(reads).toBe(2);
    expect(hits.map((h) => h.auth)).toEqual(["Bearer SYNTHETIC_FIXTURE_tok1", "Bearer SYNTHETIC_FIXTURE_tok2"]);
  });
});

test("N11: the host database walk is cached for 30 s", async () => {
  clearRootCache();
  const f = db([["thread:root", "Root title", null, "thread:root"], ["mcp:launch:kid", "Kid", null, "mcp:launch:kid", { threadId: "thread:root", title: "Root title" }]]);
  let t = 5_000_000;
  const env = { T3CODE_THREAD_ID: "mcp:launch:kid" };
  const d = { dbPath: f.path, now: () => t };
  expect(await resolveRootThread(env, d)).toEqual({ chatId: "thread:root", title: "Root title" });
  f.done(); // the file is gone: a cached answer still holds
  expect(await resolveRootThread(env, d)).toEqual({ chatId: "thread:root", title: "Root title" });
  t += 31_000;
  expect(await resolveRootThread(env, d)).toEqual({ chatId: "mcp:launch:kid" });
});

test("N12: an object or number where a thread id is expected is not followed", () => {
  const dir = mkdtempSync(join(tmpdir(), "root-thread-"));
  const path = join(dir, "t.sqlite");
  const d = new Database(path);
  d.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, default_provider TEXT NOT NULL, runtime_mode TEXT NOT NULL, interaction_mode TEXT NOT NULL, active_provider_thread_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL)");
  d.query("INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json) VALUES ('kid', 'p', 'Kid title', 'claude', 'full-access', 'default', 't', 't', ?)").run(JSON.stringify({ delegatedFrom: { threadId: { a: 1 }, title: 7 }, lineage: { parentThreadId: 5, rootThreadId: ["x"] } }));
  d.close();
  expect(t3RootThread({ T3CODE_THREAD_ID: "kid" }, path)).toEqual({ chatId: "kid", title: "Kid title" });
  rmSync(dir, { recursive: true, force: true });
});
