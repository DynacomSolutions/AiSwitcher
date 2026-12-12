import { describe, expect, test } from "bun:test";
import type { BrowserTool, CallRequest } from "../../../src/browser/protocol.ts";
import { Executor } from "../src/background/executor.ts";
import { State } from "../src/background/state.ts";
import { TabManager } from "../src/background/tabs.ts";
import { groupTitle, isFallbackLabel } from "../src/shared/group-title.ts";
import { FakeChrome } from "./fakes.ts";

const ROOT = "thread:rootR";
const TITLE = "Fix the checkout page";
const mk = (id: string, chatId: string, root: string, label: string, identity = "alice") => ({ id, identity, label, chatId, rootChatId: root });
let n = 0;
let clock = 9_000_000;

function setup() {
  const api = new FakeChrome();
  const tabs = new TabManager(api, () => clock);
  const executor = new Executor({ api, tabs, state: new State(api.storage) });
  const call = (tool: BrowserTool, args: Record<string, unknown>, s: ReturnType<typeof mk>) => executor.run({ id: `r${++n}`, session: s, tool, args } as CallRequest);
  const json = (r: Awaited<ReturnType<typeof call>>) => JSON.parse(r.ok && r.content[0]?.type === "text" ? r.content[0].text : "{}");
  const create = async (s: ReturnType<typeof mk>): Promise<number> => json(await call("tabs_create", { url: "https://jobs.example.com/x" }, s)).tabId;
  return { api, tabs, call, json, create };
}

describe("group title", () => {
  test("fallback labels and ids are never shown", () => {
    expect(groupTitle("Claude in my-app (a1b2c3)")).toBe("my-app");
    expect(groupTitle("Codex (a1b2c3)")).toBe("Agent tabs");
    expect(groupTitle("thread:abc")).toBe("Agent tabs");
    expect(groupTitle(TITLE)).toBe(TITLE);
    expect(isFallbackLabel("Codex in repo (ffee12)")).toBe(true);
    expect(isFallbackLabel(TITLE)).toBe(false);
  });
});

describe("simultaneous siblings share one group", () => {
  test("parallel first calls of root and children make exactly one group", async () => {
    const t = setup();
    const ss = [mk("a", ROOT, ROOT, TITLE), mk("b", "t3h:k1", ROOT, "Claude in repo (111111)"), mk("c", "t3h:k2", ROOT, "Claude in repo (222222)"), mk("d", "t3h:k3", ROOT, TITLE)];
    const ids = await Promise.all(ss.map(s => t.create(s)));
    expect(new Set(ids.map(id => t.api.tabList.get(id)!.groupId)).size).toBe(1);
    const gid = t.api.tabList.get(ids[0]!)!.groupId;
    expect((await t.api.tabGroups.get(gid))!.title).toBe(TITLE);
  });

  test("a child with a fallback label never shows Claude in or an id", async () => {
    const t = setup();
    const id = await t.create(mk("b", "t3h:k1", ROOT, "Claude in repo (111111)"));
    const title = (await t.api.tabGroups.get(t.api.tabList.get(id)!.groupId))!.title;
    expect(title).toBe("repo");
  });

  test("a stale fallback title is refreshed by the verified root title", async () => {
    const t = setup();
    const a = await t.create(mk("b", "t3h:k1", ROOT, "Codex (111111)"));
    const gid = t.api.tabList.get(a)!.groupId;
    expect((await t.api.tabGroups.get(gid))!.title).toBe("Agent tabs");
    await t.create(mk("a", ROOT, ROOT, TITLE));
    expect((await t.api.tabGroups.get(gid))!.title).toBe(TITLE);
  });

  test("two roots stay separate and an identity never joins another", async () => {
    const t = setup();
    const ids = await Promise.all([t.create(mk("a", ROOT, ROOT, TITLE)), t.create(mk("x", "thread:o", "thread:o", "Other")), t.create(mk("y", "t3h:y", ROOT, TITLE, "bob"))]);
    expect(new Set(ids.map(id => t.api.tabList.get(id)!.groupId)).size).toBe(3);
  });
});

describe("cleanup", () => {
  test("session end closes created tabs, but a live sibling keeps the shared group tabs", async () => {
    const t = setup();
    const a = mk("a", ROOT, ROOT, TITLE);
    const b = mk("b", "t3h:k1", ROOT, TITLE);
    const ta = await t.create(a);
    const tb = await t.create(b);
    await t.call("tabs_context", {}, b); // b is live
    await t.tabs.closeSession("a", "alice");
    expect(t.api.tabList.has(ta)).toBe(true);
    expect(t.tabs.owns("b", ta, "alice")).toBe(true);
    await t.tabs.closeSession("b", "alice");
    expect(t.api.tabList.has(ta)).toBe(false);
    expect(t.api.tabList.has(tb)).toBe(false);
  });

  test("an ended lone session leaves no tab and no record", async () => {
    const t = setup();
    const a = mk("a", ROOT, ROOT, TITLE);
    const ta = await t.create(a);
    await t.tabs.closeSession("a", "alice");
    expect(t.api.tabList.has(ta)).toBe(false);
  });
});
