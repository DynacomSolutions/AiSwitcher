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
  let mode: "found" | "404" | "slow" | "shape" | "500" = "found";
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      hits.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization") });
      if (mode === "404") return new Response("nope", { status: 404 });
      if (mode === "500") return new Response("boom", { status: 500 });
      if (mode === "slow") { await new Promise((r) => setTimeout(r, 1500)); return Response.json({ thread: "t", root: "thread:podroot", rootTitle: "Late" }); }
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
});
