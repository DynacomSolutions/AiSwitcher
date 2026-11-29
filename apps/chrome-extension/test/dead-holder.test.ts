import { describe, expect, test } from "bun:test";
import type { BrowserTool, CallRequest } from "../../../src/browser/protocol.ts";
import { Executor } from "../src/background/executor.ts";
import { State } from "../src/background/state.ts";
import { HOLDER_LIVE_MS, TabManager } from "../src/background/tabs.ts";
import { FakeChrome } from "./fakes.ts";

// Owner report, 29 Nov 2026: an agent session opened a tab and then stopped (a rate limit). Later `close_tab` of the same chat and
// `adopt_tab` of another session failed with "belongs to another session", and only the owner could close the tab by hand.
const A = { id: "sess-a", identity: "alice", label: "Claude in app (a1b2c3)", chatId: "thread-1" };
/** The next run of the same chat: a new session id, and the label is now the thread title. */
const A2 = { id: "sess-a2", identity: "alice", label: "Fix the build", chatId: "thread-1" };
/** Another chat of the same identity. */
const B = { id: "sess-b", identity: "alice", label: "Other chat", chatId: "thread-2" };
const EVIL = { id: "sess-e", identity: "bob", label: "Other chat", chatId: "thread-9" };
let n = 0;
let clock = 9_000_000;

function setup() {
  const api = new FakeChrome();
  const tabs = new TabManager(api, () => clock);
  const executor = new Executor({ api, tabs, state: new State(api.storage), sleep: async () => {} });
  const call = (tool: BrowserTool | "session_end", args: Record<string, unknown> = {}, s: Record<string, unknown> = A) => executor.run({ id: `d${++n}`, session: s, tool, args } as CallRequest);
  const json = (r: Awaited<ReturnType<typeof call>>) => JSON.parse(r.ok && r.content[0]?.type === "text" ? r.content[0].text : "{}");
  const create = async (s: Record<string, unknown>, url: string): Promise<number> => json(await call("tabs_create", { url }, s)).tabId;
  return { api, tabs, call, json, create };
}

describe("adopt_tab on a tab of another session", () => {
  test("a live holder keeps its tab", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    clock += HOLDER_LIVE_MS - 1000; // A made its last call a moment ago
    const r = await t.call("adopt_tab", { tabId: id }, B);
    expect(r).toMatchObject({ ok: false, error: "forbidden_tab" });
    expect(JSON.stringify(r)).toContain("belongs to another session");
    expect(t.tabs.owns("sess-a", id, "alice")).toBe(true);
    expect(t.tabs.owns("sess-b", id, "alice")).toBe(false);
  });

  test("a running call keeps the holder live", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    t.tabs.callStarted("sess-a");
    clock += 3 * HOLDER_LIVE_MS;
    expect(await t.call("adopt_tab", { tabId: id }, B)).toMatchObject({ ok: false, error: "forbidden_tab" });
    expect(t.tabs.owns("sess-a", id, "alice")).toBe(true);
  });

  test("a holder that is not live gives the tab up: it moves into the caller's group and the caller can close it", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    const mine = await t.create(B, "https://app.example.com/mine");
    await t.tabs.refreshAgents();
    clock += HOLDER_LIVE_MS + 1000;
    const r = await t.call("adopt_tab", { tabId: id }, B);
    expect(r.ok).toBe(true);
    expect(t.tabs.owns("sess-b", id, "alice")).toBe(true);
    expect(t.tabs.owns("sess-a", id, "alice")).toBe(false);
    expect(t.api.tabList.get(id)!.groupId).toBe(t.api.tabList.get(mine)!.groupId);
    expect((await t.call("close_tab", { tabId: id }, B)).ok).toBe(true);
    expect(t.api.tabList.has(id)).toBe(false);
  });

  test("the old chat does not take the adopted tab back through its record", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    await t.tabs.refreshAgents();
    clock += HOLDER_LIVE_MS + 1000;
    expect((await t.call("adopt_tab", { tabId: id }, B)).ok).toBe(true);
    await t.tabs.refreshAgents();
    clock += HOLDER_LIVE_MS + 1000;
    const ctx = t.json(await t.call("tabs_context", {}, A2)); // the old chat comes back
    expect(ctx.sessionTabs.map((x: { tabId: number }) => x.tabId)).not.toContain(id);
    expect(t.tabs.owns("sess-b", id, "alice")).toBe(true);
  });

  test("a holder of another identity never gives the tab up", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    clock += 5 * HOLDER_LIVE_MS;
    expect(await t.call("adopt_tab", { tabId: id }, EVIL)).toMatchObject({ ok: false, error: "forbidden_tab" });
    expect(t.tabs.owns("sess-a", id, "alice")).toBe(true);
  });

  test("a tab that a dead session had approved stays approved for the new owner: close_tab refuses it", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    t.tabs.sessions.get("sess-a")!.approved = new Set([id]);
    clock += HOLDER_LIVE_MS + 1000;
    expect((await t.call("adopt_tab", { tabId: id }, B)).ok).toBe(true);
    expect(await t.call("close_tab", { tabId: id }, B)).toMatchObject({ ok: false, error: "forbidden_tab" });
    expect(t.api.tabList.has(id)).toBe(true);
  });
});

describe("a later session of the same chat id regains its tabs", () => {
  test("the label changed (a thread title arrived): the new session owns the old tabs and can close them", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    await t.tabs.refreshAgents();
    clock += HOLDER_LIVE_MS + 1000;
    const ctx = t.json(await t.call("tabs_context", {}, A2));
    expect(ctx.sessionTabs.map((x: { tabId: number }) => x.tabId)).toEqual([id]);
    expect((await t.call("close_tab", { tabId: id }, A2)).ok).toBe(true);
    expect(t.api.tabList.has(id)).toBe(false);
  });

  test("a live earlier session of the chat keeps its tab", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    await t.tabs.refreshAgents();
    clock += 60_000;
    expect(t.json(await t.call("tabs_context", {}, A2)).sessionTabs).toEqual([]);
    expect(t.tabs.owns("sess-a", id, "alice")).toBe(true);
  });

  test("another chat id with another label never regains", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    await t.tabs.refreshAgents();
    clock += HOLDER_LIVE_MS + 1000;
    expect(t.json(await t.call("tabs_context", {}, B)).sessionTabs).toEqual([]);
    expect(t.tabs.owns("sess-a", id, "alice")).toBe(true);
  });

  test("a new session that already opened its own group takes the old tabs of its chat", async () => {
    const t = setup();
    const old = await t.create(A, "https://app.example.com/1");
    await t.tabs.refreshAgents();
    clock += 60_000;
    const fresh = await t.create(A2, "https://app.example.com/2"); // the old session is still live: a second group
    clock += HOLDER_LIVE_MS + 1000;
    const ctx = t.json(await t.call("tabs_context", {}, A2));
    expect(ctx.sessionTabs.map((x: { tabId: number }) => x.tabId).sort()).toEqual([old, fresh].sort());
    expect((await t.call("close_tab", { tabId: old }, A2)).ok).toBe(true);
  });
});
