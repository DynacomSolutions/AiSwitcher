import { describe, expect, test } from "bun:test";
import type { BrowserTool, CallRequest } from "../../../src/browser/protocol.ts";
import { Executor } from "../src/background/executor.ts";
import { State } from "../src/background/state.ts";
import { TabManager } from "../src/background/tabs.ts";
import { FakeChrome } from "./fakes.ts";

const ROOT = "thread:root1";
const TITLE = "Fix the login page";
const mk = (id: string, chatId: string, root: string, label = TITLE, identity = "alice") => ({ id, identity, label, chatId, rootChatId: root });
const rootS = mk("s-root", ROOT, ROOT);
const kids = [1, 2, 3].map(i => mk(`s-kid${i}`, `t3h:kid${i}`, ROOT));
const grand = mk("s-grand", "t3h:grand", ROOT);
const bobSameRoot = mk("s-bob", "t3h:bobkid", ROOT, TITLE, "bob");
const foreign = mk("s-foreign", "thread:other", "thread:other", "Other thread");
let n = 0;
let clock = 9_000_000;

function setup() {
  const api = new FakeChrome();
  const tabs = new TabManager(api, () => clock);
  const executor = new Executor({ api, tabs, state: new State(api.storage) });
  const call = (tool: BrowserTool, args: Record<string, unknown>, s: typeof rootS) => executor.run({ id: `r${++n}`, session: s, tool, args } as CallRequest);
  const json = (r: Awaited<ReturnType<typeof call>>) => JSON.parse(r.ok && r.content[0]?.type === "text" ? r.content[0].text : "{}");
  const create = async (s: typeof rootS): Promise<number> => json(await call("tabs_create", { url: "https://jobs.example.com/x", newTab: true }, s)).tabId;
  return { api, tabs, call, json, create };
}

describe("one tab group per root T3 thread", () => {
  test("root, 3 children and a grandchild open tabs: one group titled with the root title", async () => {
    const t = setup();
    const ids: number[] = [];
    for (const s of [rootS, ...kids, grand]) ids.push(await t.create(s));
    const groups = new Set(ids.map(id => t.api.tabList.get(id)!.groupId));
    expect(groups.size).toBe(1);
    const ctx = t.json(await t.call("tabs_context", {}, grand));
    expect(ctx.groups.map((g: { title: string }) => g.title)).toEqual([TITLE]);
    expect(JSON.stringify(ctx.groups)).not.toContain("Claude in");
    expect(ctx.sessionTabs.length).toBe(5);
  });

  test("a child that opens first still joins the root's group", async () => {
    const t = setup();
    const a = await t.create(kids[0]!);
    const b = await t.create(rootS);
    expect(t.api.tabList.get(a)!.groupId).toBe(t.api.tabList.get(b)!.groupId);
  });

  test("a sibling can use and adopt a tab of a live sibling in the shared group", async () => {
    const t = setup();
    const a = await t.create(rootS);
    const r = await t.call("adopt_tab", { tabId: a }, kids[1]!);
    expect(r.ok).toBe(true);
    // A close by a sibling is allowed too: it owns the tab through the shared root.
    expect(t.tabs.owns(kids[1]!.id, a, "alice")).toBe(true);
    expect(t.tabs.owns(foreign.id, a, "alice")).toBe(false);
  });

  test("a foreign root gets its own group and is refused the tab of another root", async () => {
    const t = setup();
    const a = await t.create(rootS);
    const f = await t.create(foreign);
    expect(t.api.tabList.get(f)!.groupId).not.toBe(t.api.tabList.get(a)!.groupId);
    const r = await t.call("adopt_tab", { tabId: a }, foreign);
    expect(r).toMatchObject({ ok: false, error: "forbidden_tab" });
  });

  test("a saved shared group opens for a sibling of the same root, not for a foreign root", async () => {
    const t = setup();
    await t.create(rootS);
    expect((await t.call("save_group", { name: "work" }, rootS)).ok).toBe(true);
    const mine = await t.call("open_group", { name: "work" }, kids[0]!);
    expect(mine.ok).toBe(true);
    const theirs = await t.call("open_group", { name: "work" }, { ...foreign, identity: "alice" });
    expect(theirs).toMatchObject({ ok: false, error: "forbidden_tab" });
  });

  test("a child never renames the shared group; the root title stays", async () => {
    const t = setup();
    const a = await t.create(rootS);
    await t.create({ ...kids[0]!, label: "Claude in repo (abc123)" });
    await t.call("tabs_context", {}, { ...kids[0]!, label: "Claude in repo (abc123)" });
    await new Promise(r => setTimeout(r, 5));
    const gid = t.api.tabList.get(a)!.groupId;
    expect((await t.api.tabGroups.get(gid))?.title).toBe(TITLE);
  });

  test("sessions with no root id behave as before: one group each", async () => {
    const t = setup();
    const x = { id: "p1", identity: "alice", label: "A" };
    const y = { id: "p2", identity: "alice", label: "B" };
    const a = await t.create(x as typeof rootS);
    const b = await t.create(y as typeof rootS);
    expect(t.api.tabList.get(a)!.groupId).not.toBe(t.api.tabList.get(b)!.groupId);
  });

  test("same root, other identity: own group, every sibling path refused", async () => {
    const t = setup();
    const a = await t.create(rootS);
    const b = await t.create(bobSameRoot);
    expect(t.api.tabList.get(b)!.groupId).not.toBe(t.api.tabList.get(a)!.groupId);
    expect(await t.call("adopt_tab", { tabId: a }, bobSameRoot)).toMatchObject({ ok: false, error: "forbidden_tab" });
    expect(await t.call("read_page", { tabId: a }, bobSameRoot)).toMatchObject({ ok: false });
    expect(await t.call("close_tab", { tabId: a }, bobSameRoot)).toMatchObject({ ok: false });
    expect(await t.call("close_group", { groupId: t.api.tabList.get(a)!.groupId }, bobSameRoot)).toMatchObject({ ok: false });
    const ctx = t.json(await t.call("tabs_context", {}, bobSameRoot));
    expect(ctx.sessionTabs.map((x: { tabId: number }) => x.tabId)).not.toContain(a);
    expect(t.tabs.owns(bobSameRoot.id, a, "bob")).toBe(false);
    expect((await t.call("save_group", { name: "work" }, rootS)).ok).toBe(true);
    expect(await t.call("open_group", { name: "work" }, bobSameRoot)).toMatchObject({ ok: false, error: "forbidden_tab" });
    expect(await t.call("forget_group", { name: "work" }, bobSameRoot)).toMatchObject({ ok: false, error: "forbidden_tab" });
  });

  test("a caller of another identity with a known session id changes nothing and sees nothing", async () => {
    const t = setup();
    const a = await t.create(rootS);
    await t.create(kids[0]!);
    const evil = { id: rootS.id, identity: "bob", label: "x", chatId: "t3h:evil", rootChatId: "thread:evil" };
    const ctx = t.json(await t.call("tabs_context", {}, evil));
    expect(ctx.sessionTabs).toEqual([]);
    expect(t.tabs.sessions.get(rootS.id)!.rootChatId).toBe(ROOT);
    expect(t.tabs.owns(rootS.id, a, "alice")).toBe(true);
  });

  test("N1b: tabs_create by a caller of another identity with a known session id opens no tab", async () => {
    const t = setup();
    await t.create(rootS);
    const before = t.api.tabList.size;
    const evil = { id: rootS.id, identity: "bob", label: "x", chatId: "t3h:evil", rootChatId: ROOT };
    expect(await t.call("tabs_create", { url: "https://jobs.example.com/evil" }, evil)).toMatchObject({ ok: false, error: "forbidden_tab" });
    expect(t.api.tabList.size).toBe(before);
  });
});
