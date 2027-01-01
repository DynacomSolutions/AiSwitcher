import { describe, expect, test } from "bun:test";
import type { CallRequest } from "../../../src/browser/protocol.ts";
import { Executor } from "../src/background/executor.ts";
import { State } from "../src/background/state.ts";
import { TabManager } from "../src/background/tabs.ts";
import { FakeChrome } from "./fakes.ts";

interface SessionMeta {
  id: string;
  identity: string;
  label: string;
  chatId?: string;
  rootChatId?: string;
}

let n = 0;

function setup() {
  const api = new FakeChrome();
  const tabs = new TabManager(api, () => 9_000_000);
  const executor = new Executor({ api, tabs, state: new State(api.storage) });
  const run = (tool: string, args: Record<string, unknown>, s: SessionMeta) =>
    executor.run({ id: `r${++n}`, session: s, tool, args } as unknown as CallRequest);
  const json = (r: Awaited<ReturnType<typeof run>>) =>
    JSON.parse(r.ok && r.content[0]?.type === "text" ? r.content[0].text : "{}");
  const open = async (s: SessionMeta, url = "https://jobs.example.com/x"): Promise<number> =>
    json(await run("tabs_create", { url, newTab: true }, s)).tabId;
  return { api, tabs, run, json, open };
}

describe("thread_end", () => {
  test("validates thread and scope arguments", async () => {
    const t = setup();
    const caller: SessionMeta = { id: "thread-end", identity: "alice", label: "thread end" };
    expect((await t.run("thread_end", {}, caller)).ok).toBe(false);
    expect((await t.run("thread_end", { thread: "" }, caller)).ok).toBe(false);
    expect((await t.run("thread_end", { thread: "t1", scope: "all" }, caller)).ok).toBe(false);
  });

  test("scope thread closes created tabs of exiting thread when no sibling exists", async () => {
    const t = setup();
    const exiting: SessionMeta = { id: "s-exit", identity: "alice", label: "Exit", chatId: "t-exit", rootChatId: "t-exit" };
    const other: SessionMeta = { id: "s-other", identity: "alice", label: "Other", chatId: "t-other", rootChatId: "t-other" };
    const exitTab = await t.open(exiting, "https://a.example.com/exit");
    const otherTab = await t.open(other, "https://a.example.com/other");

    const r = t.json(await t.run("thread_end", { thread: "t-exit", scope: "thread" }, { id: "thread-end", identity: "alice", label: "thread end" }));
    expect(r).toEqual({ thread: "t-exit", scope: "thread", sessionsEnded: 1 });
    expect(t.api.tabList.has(exitTab)).toBe(false);
    expect(t.api.tabList.has(otherTab)).toBe(true);
  });

  test("scope thread hands over shared group tab to live sibling and leaves sibling tab open", async () => {
    const t = setup();
    const parent: SessionMeta = { id: "s-parent", identity: "alice", label: "Parent", chatId: "t-root", rootChatId: "t-root" };
    const child: SessionMeta = { id: "s-child", identity: "alice", label: "Child", chatId: "t-child", rootChatId: "t-root" };
    const parentTab = await t.open(parent, "https://a.example.com/parent");
    const childTab = await t.open(child, "https://a.example.com/child");

    const r = t.json(await t.run("thread_end", { thread: "t-child" }, { id: "thread-end", identity: "alice", label: "thread end" }));
    expect(r).toEqual({ thread: "t-child", scope: "thread", sessionsEnded: 1 });
    expect(t.api.tabList.has(parentTab)).toBe(true);
    expect(t.api.tabList.has(childTab)).toBe(true);
    expect(t.tabs.ownerOf(childTab)).toBe("s-parent");
  });

  test("enforces strict identity isolation", async () => {
    const t = setup();
    const alice: SessionMeta = { id: "s-alice", identity: "alice", label: "Alice", chatId: "t-shared", rootChatId: "t-shared" };
    const aliceTab = await t.open(alice, "https://a.example.com/alice");

    const r = t.json(await t.run("thread_end", { thread: "t-shared", scope: "root" }, { id: "thread-end", identity: "bob", label: "thread end" }));
    expect(r).toEqual({ thread: "t-shared", scope: "root", sessionsEnded: 0 });
    expect(t.api.tabList.has(aliceTab)).toBe(true);
  });

  test("preserves wait_for_user held tabs", async () => {
    const t = setup();
    const s: SessionMeta = { id: "s-held", identity: "alice", label: "Held", chatId: "t-held", rootChatId: "t-held" };
    const heldTab = await t.open(s, "https://a.example.com/held");
    const freeTab = await t.open(s, "https://a.example.com/free");
    expect((await t.run("wait_for_user", { tabId: heldTab, reason: "Sign in" }, s)).ok).toBe(true);

    const r = t.json(await t.run("thread_end", { thread: "t-held", scope: "thread" }, { id: "thread-end", identity: "alice", label: "thread end" }));
    expect(r).toEqual({ thread: "t-held", scope: "thread", sessionsEnded: 1 });
    expect(t.api.tabList.has(heldTab)).toBe(true);
    expect(t.api.tabList.has(freeTab)).toBe(false);
  });

  test("scope root closes all sessions of the root thread tree", async () => {
    const t = setup();
    const parent: SessionMeta = { id: "s-root", identity: "alice", label: "Root", chatId: "t-root", rootChatId: "t-root" };
    const child: SessionMeta = { id: "s-child", identity: "alice", label: "Child", chatId: "t-child", rootChatId: "t-root" };
    const unrelated: SessionMeta = { id: "s-other", identity: "alice", label: "Other", chatId: "t-other", rootChatId: "t-other" };
    const parentTab = await t.open(parent, "https://a.example.com/p");
    const childTab = await t.open(child, "https://a.example.com/c");
    const unrelatedTab = await t.open(unrelated, "https://a.example.com/u");

    const r = t.json(await t.run("thread_end", { thread: "t-root", scope: "root" }, { id: "thread-end", identity: "alice", label: "thread end" }));
    expect(r).toEqual({ thread: "t-root", scope: "root", sessionsEnded: 2 });
    expect(t.api.tabList.has(parentTab)).toBe(false);
    expect(t.api.tabList.has(childTab)).toBe(false);
    expect(t.api.tabList.has(unrelatedTab)).toBe(true);
  });

  test("drops reuse interest of an expired sibling session so reused tab closes when owner ends", async () => {
    let now = 9_000_000;
    const api = new FakeChrome();
    const tabs = new TabManager(api, () => now);
    const executor = new Executor({ api, tabs, state: new State(api.storage) });
    const run = (tool: string, args: Record<string, unknown>, s: SessionMeta) =>
      executor.run({ id: `r${++n}`, session: s, tool, args } as unknown as CallRequest);
    const json = (r: Awaited<ReturnType<typeof run>>) =>
      JSON.parse(r.ok && r.content[0]?.type === "text" ? r.content[0].text : "{}");

    const parent: SessionMeta = { id: "s-parent", identity: "alice", label: "Root", chatId: "t-root", rootChatId: "t-root" };
    const child: SessionMeta = { id: "s-child", identity: "alice", label: "Child", chatId: "t-child", rootChatId: "t-root" };
    const tabId = json(await run("tabs_create", { url: "https://a.example.com/shared", newTab: true }, parent)).tabId as number;
    const reused = json(await run("tabs_create", { url: "https://a.example.com/shared" }, child));
    expect(reused.tabId).toBe(tabId);
    expect(reused.reused).toBe(true);

    // Expire the child session (idle > 30 min): its session bookkeeping is pruned, but its reuse interest remains.
    now += 31 * 60_000;
    tabs.expireIdle();
    expect(tabs.sessions.has("s-child")).toBe(false);

    // Ending the child thread clears its interest; ending the parent then closes the shared tab.
    const rChild = json(await run("thread_end", { thread: "t-child", scope: "thread" }, { id: "thread-end", identity: "alice", label: "thread end" }));
    expect(rChild).toEqual({ thread: "t-child", scope: "thread", sessionsEnded: 1 });
    expect(api.tabList.has(tabId)).toBe(true);

    const rParent = json(await run("thread_end", { thread: "t-root", scope: "thread" }, { id: "thread-end", identity: "alice", label: "thread end" }));
    expect(rParent).toEqual({ thread: "t-root", scope: "thread", sessionsEnded: 1 });
    expect(api.tabList.has(tabId)).toBe(false);
  });
});
