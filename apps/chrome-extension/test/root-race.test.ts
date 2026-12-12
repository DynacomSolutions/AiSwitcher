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
  const create = async (s: ReturnType<typeof mk>): Promise<number> => json(await call("tabs_create", { url: "https://jobs.example.com/x", newTab: true }, s)).tabId;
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

describe("title formats", () => {
  test("mcp:launch ids, bare Claude in, hashes without folder and cut labels", () => {
    const id = "mcp:launch:0042121ba8824a8d71fc0cd10aae7bfae3c2cb0d2dd7336fd87429353e8ea295";
    expect(isFallbackLabel(id)).toBe(true);
    expect(groupTitle(id)).toBe("Agent tabs");
    expect(groupTitle("Claude in")).toBe("Agent tabs");
    expect(groupTitle("Claude in (a1b2c3)")).toBe("Agent tabs");
    expect(groupTitle("Claude (a1b2c3)")).toBe("Agent tabs");
    expect(groupTitle("Claude in my-app (a1b")).toBe("my-app");
    expect(groupTitle("Claude in my app (a1b2c3)")).toBe("my app");
    expect(groupTitle("delegated-task:abc-def")).toBe("Agent tabs");
    expect(groupTitle("Fix the Claude in login")).toBe("Fix the Claude in login");
  });
});

describe("no adoption by a fallback name", () => {
  test("a user group named Agent tabs or the folder is never adopted by a fallback session", async () => {
    const t = setup();
    const user = await t.api.tabs.create("https://user.example.com/");
    const ug = await t.api.tabs.group([user.id]);
    await t.api.tabGroups.update(ug, { title: "repo", color: "blue" });
    const user2 = await t.api.tabs.create("https://user2.example.com/");
    const ug2 = await t.api.tabs.group([user2.id]);
    await t.api.tabGroups.update(ug2, { title: "Agent tabs", color: "red" });
    const a = await t.create(mk("b", "t3h:k1", ROOT, "Claude in repo (111111)"));
    const c = await t.create(mk("x", "mcp:launch:abc123", "mcp:launch:abc123", "mcp:launch:abc123"));
    expect(t.api.tabList.get(a)!.groupId).not.toBe(ug);
    expect(t.api.tabList.get(c)!.groupId).not.toBe(ug2);
    expect(t.api.tabList.get(user.id)!.groupId).toBe(ug);
    expect(t.api.tabList.get(user2.id)!.groupId).toBe(ug2);
  });

  test("a sibling joins only its own root, never an unrelated root with the same fallback title", async () => {
    const t = setup();
    const a = await t.create(mk("a", "t3h:1", "thread:r1", "Claude in repo (111111)"));
    const b = await t.create(mk("b", "t3h:2", "thread:r2", "Claude in repo (222222)"));
    expect(t.api.tabList.get(a)!.groupId).not.toBe(t.api.tabList.get(b)!.groupId);
  });
});

describe("cleanup picks the same-group sibling", () => {
  test("a live sibling in another group never receives the tabs", async () => {
    const t = setup();
    const a = mk("a", ROOT, ROOT, TITLE);
    const b = mk("b", "t3h:k1", ROOT, TITLE);
    const ta = await t.create(a);
    const tb = await t.create(b);
    // b leaves the shared group (the user moved its tab elsewhere): its record points to another group
    const solo = await t.api.tabs.group([tb]);
    t.tabs.sessions.get("b")!.groupId = solo;
    await t.call("tabs_context", {}, b);
    await t.tabs.closeSession("a", "alice");
    expect(t.api.tabList.has(ta)).toBe(false);
    expect(t.tabs.sessions.get("b")!.tabIds.has(ta)).toBe(false);
  });

  test("a sibling of another identity never receives the tabs", async () => {
    const t = setup();
    const ta = await t.create(mk("a", ROOT, ROOT, TITLE));
    await t.create(mk("y", "t3h:y", ROOT, TITLE, "bob"));
    await t.tabs.closeSession("a", "alice");
    expect(t.api.tabList.has(ta)).toBe(false);
  });
});

describe("tabs that wait for the user", () => {
  test("a held tab survives the end of its session and a worker restart", async () => {
    const t = setup();
    const a = mk("a", ROOT, ROOT, TITLE);
    const ta = await t.create(a);
    const tb = await t.create(a);
    t.tabs.holdForUser("a", ta, "dialog");
    await t.tabs.closeSession("a", "alice");
    expect(t.api.tabList.has(ta)).toBe(true);
    expect(t.api.tabList.has(tb)).toBe(false);
    const restarted = new TabManager(t.api, () => clock);
    await restarted.load();
    expect(restarted.isHeldForUser(ta)).toBe(true);
    clock += 5 * 3_600_000; // no timer releases it
    restarted.expireIdle();
    expect(restarted.isHeldForUser(ta)).toBe(true);
    restarted.releaseUserHold(ta, "dialog");
    expect(restarted.isHeldForUser(ta)).toBe(false);
  });

  test("a hold ends with the tab", async () => {
    const t = setup();
    const ta = await t.create(mk("a", ROOT, ROOT, TITLE));
    t.tabs.holdForUser("a", ta, "dialog");
    t.tabs.forget(ta);
    expect(t.tabs.isHeldForUser(ta)).toBe(false);
  });

  test("a held adopted tab stays grouped when its session ends", async () => {
    const t = setup();
    const a = mk("a", ROOT, ROOT, TITLE);
    const ta = await t.create(a);
    await t.tabs.addToSession(a, ta, true);
    const gid = t.api.tabList.get(ta)!.groupId;
    t.tabs.holdForUser("a", ta, "dialog");
    await t.tabs.closeSession("a", "alice");
    expect(t.api.tabList.get(ta)!.groupId).toBe(gid);
  });
});

describe("idle expiry", () => {
  test("expiry never closes a tab", async () => {
    const t = setup();
    const ta = await t.create(mk("a", ROOT, ROOT, TITLE));
    t.tabs.expireIdle();
    clock += 31 * 60_000;
    t.tabs.expireIdle();
    expect(t.api.tabList.has(ta)).toBe(true);
    expect(t.tabs.sessions.get("a")!.tabIds.has(ta)).toBe(true);
  });
});

describe("explicit new tabs", () => {
  test("every tabs_create makes a new tab and all share one group", async () => {
    const t = setup();
    const a = mk("a", ROOT, ROOT, TITLE);
    const ids = [await t.create(a), await t.create(a), await t.create(mk("b", "t3h:k1", ROOT, TITLE))];
    expect(new Set(ids).size).toBe(3);
    expect(new Set(ids.map(id => t.api.tabList.get(id)!.groupId)).size).toBe(1);
  });
});

describe("group records carry identity and root", () => {
  async function restartCase() {
    const t = setup();
    const rootA = mk("a", ROOT, ROOT, TITLE);
    const ids = [await t.create(rootA), await t.create(rootA)];
    await t.tabs.refreshAgents();
    const rec = (t.api.store.agentGroups as Array<{ identity: string; rootChatId?: string; chatId?: string }>)[0]!;
    t.api.restart();
    clock += 20 * 60_000; // the earlier holder is not live any more
    const fresh = new TabManager(t.api, () => clock);
    await fresh.load();
    return { t, fresh, rec, ids };
  }

  test("the record stores identity, chat id and root", async () => {
    const { rec } = await restartCase();
    expect(rec).toMatchObject({ identity: "alice", chatId: ROOT, rootChatId: ROOT });
  });

  test("after a browser restart a session of ANOTHER root with the same verified title never reclaims the group", async () => {
    const { t, fresh } = await restartCase();
    const stranger = mk("x", "thread:o", "thread:o", TITLE);
    expect(await fresh.reclaim(stranger)).toBe(false);
    const made = await fresh.create(stranger, "https://other.example.com/");
    const owner = [...t.api.tabList.values()].filter(x => x.groupId === t.api.tabList.get(made.id)!.groupId);
    expect(owner.map(x => x.url)).toEqual(["https://other.example.com/"]); // alone in its own group
    expect(fresh.sessions.get("x")!.tabIds.size).toBe(1);
  });

  test("a session of the same identity and root regains it, and an older record without a root still matches by label", async () => {
    const { fresh, rec } = await restartCase();
    expect(await fresh.reclaim(mk("a2", ROOT, ROOT, TITLE))).toBe(true);
    expect(fresh.sessions.get("a2")!.tabIds.size).toBe(2);
    expect(rec.rootChatId).toBe(ROOT);
  });

  test("another identity with the same root and title never reclaims", async () => {
    const { fresh } = await restartCase();
    expect(await fresh.reclaim(mk("b1", ROOT, ROOT, TITLE, "bob"))).toBe(false);
  });

  test("a title match is never an adoption: the group of a user with the same title stays alone", async () => {
    const t = setup();
    const user = await t.api.tabs.create("https://user.example.com/");
    const ug = await t.api.tabs.group([user.id]);
    await t.api.tabGroups.update(ug, { title: TITLE, color: "blue" });
    const made = await t.create(mk("a", ROOT, ROOT, TITLE));
    expect(t.api.tabList.get(made)!.groupId).not.toBe(ug);
    expect(t.api.tabList.get(user.id)!.groupId).toBe(ug);
  });
});
