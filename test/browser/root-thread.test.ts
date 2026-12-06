import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t3RootThread } from "../../src/browser/t3-root-thread.ts";
import { launchHeaders } from "../../src/browser/mcp-launch.ts";

function db(rows: Array<[string, string, string | null]>): { path: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "root-thread-"));
  const path = join(dir, "t.sqlite");
  const d = new Database(path);
  d.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, parent_thread_id TEXT)");
  for (const r of rows) d.query("INSERT INTO orchestration_v2_projection_threads (thread_id, title, parent_thread_id) VALUES (?, ?, ?)").run(...r);
  d.close();
  return { path, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a grandchild resolves to the root id and root title", () => {
  const f = db([["thread:root", "Root title", null], ["thread:kid", "Kid", "thread:root"], ["thread:grand", "Grand", "thread:kid"]]);
  const r = t3RootThread({ T3CODE_THREAD_ID: "thread:grand" }, f.path);
  expect(r).toEqual({ chatId: "thread:root", title: "Root title" });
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
