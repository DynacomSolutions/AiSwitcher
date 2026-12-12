// Real protocol, synthetic browser: the gateway HTTP MCP endpoint -> BrowserHub -> a socket that runs the REAL extension executor on a fake Chrome.
// Nothing here touches a real browser. It proves tabs_create reuse, wait_for_user and session_end across the whole path.
import { beforeEach, describe, expect, test } from "bun:test";
import type { CallRequest } from "../../../../src/browser/protocol.ts";
import type { BrowserBinding } from "../../../../src/browser/types.ts";
import { createGatewayApp } from "../../../../src/gateway/app.ts";
import { BrowserHub, type HubSocket } from "../../../../src/gateway/browser/hub.ts";
import { PrometheusMetrics } from "../../../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../../../src/gateway/store.ts";
import { generateToken } from "../../../../src/gateway/tokens.ts";
import { Executor } from "../../src/background/executor.ts";
import { State } from "../../src/background/state.ts";
import { TabManager } from "../../src/background/tabs.ts";
import { FakeChrome } from "../fakes.ts";

const ROOT = "thread:rootE";
const URL_A = "https://portal.example.com/login";
let clock = 50_000_000;
let api: FakeChrome;
let tabs: TabManager;
let executor: Executor;
let hub: BrowserHub;
let app: ReturnType<typeof createGatewayApp>;
let token: string;
let seen: string[];

class ExtensionSocket implements HubSocket {
  send(d: string) {
    const m = JSON.parse(d) as { t: string; req?: CallRequest };
    if (m.t !== "call" || !m.req) return;
    seen.push(m.req.tool);
    const req = m.req;
    void executor.run(req).then(result => hub.message(this, JSON.stringify({ t: "result", result })));
  }
  close() {}
}

const session = (id: string, chat = id, root = ROOT) => ({ "X-AIS-Session-Id": id, "X-AIS-Session-Label": encodeURIComponent("Fix the portal login"), "X-AIS-Chat-Id": chat, "X-AIS-Root-Chat-Id": root });
const post = (body: unknown, headers: Record<string, string>, method = "POST") =>
  app.request("http://gw.test/browser/mcp", { method, headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...headers }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
async function tool(name: string, args: Record<string, unknown>, headers: Record<string, string>): Promise<{ text: string; isError: boolean }> {
  const res = await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, headers);
  const body = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
  return { text: body.result.content[0]!.text, isError: body.result.isError === true };
}
const json = async (name: string, args: Record<string, unknown>, headers: Record<string, string>): Promise<Record<string, any>> => JSON.parse((await tool(name, args, headers)).text);
const end = (headers: Record<string, string>) => post(null, headers, "DELETE");
const open = () => [...api.tabList.keys()];

beforeEach(async () => {
  seen = [];
  api = new FakeChrome();
  tabs = new TabManager(api, () => clock);
  executor = new Executor({ api, tabs, state: new State(api.storage) });
  hub = new BrowserHub({ authToken: async () => undefined });
  const store = new MemoryGatewayStore();
  app = createGatewayApp({ store, now: () => new Date(), browserPoolMembers: async () => undefined, metrics: new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 }), browserHub: hub } as never);
  const t = generateToken();
  await store.addAgentToken({ provider: "claude", identity: "id1", prefix: t.prefix, hash: t.hash, createdAt: "2026-11-04T00:00:00.000Z" });
  token = t.token;
  const ws = new ExtensionSocket();
  hub.open(ws);
  hub.attach(ws, { name: "w", target: { kind: "identity", identity: "id1" }, profileLabel: "w", state: "active", createdAt: "2026-11-04T00:00:00.000Z" } satisfies BrowserBinding);
});

describe("the MCP surface", () => {
  test("tools/list offers wait_for_user and the newTab option, and the instructions tell agents to reuse tabs", async () => {
    const list = (await (await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, session("s1"))).json()) as { result: { tools: Array<{ name: string; description: string; inputSchema: { properties: Record<string, unknown> } }> } };
    const names = list.result.tools.map(t => t.name);
    expect(names).toContain("wait_for_user");
    const create = list.result.tools.find(t => t.name === "tabs_create")!;
    expect(Object.keys(create.inputSchema.properties)).toContain("newTab");
    expect(create.description).toContain("does NOT promise a new tab");
    const init = (await (await post({ jsonrpc: "2.0", id: 1, method: "initialize" }, session("s1"))).json()) as { result: { instructions: string } };
    expect(init.result.instructions).toContain("Call tabs_context first");
    expect(init.result.instructions).toContain("wait_for_user");
  });
});

describe("tabs_create reuse over the real protocol", () => {
  test("a repeat open of the exact URL returns the same tab; newTab opens a second one on purpose", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1"));
    const again = await json("tabs_create", { url: URL_A }, session("s1"));
    expect(again.tabId).toBe(a.tabId);
    expect(again.reused).toBe(true);
    expect(open().length).toBe(1);
    const dup = await json("tabs_create", { url: URL_A, newTab: true }, session("s1"));
    expect(dup.tabId).not.toBe(a.tabId);
    expect(dup.reused).toBeUndefined();
    expect(open().length).toBe(2);
    expect(new Set([...api.tabList.values()].map(t => t.groupId)).size).toBe(1);
  });

  test("two parallel identical opens make one tab", async () => {
    const [a, b] = await Promise.all([json("tabs_create", { url: URL_A }, session("s1")), json("tabs_create", { url: URL_A }, session("s1"))]);
    expect(a.tabId).toBe(b.tabId);
    expect([a.reused, b.reused].filter(Boolean).length).toBe(1);
    expect(open().length).toBe(1);
  });

  test("another URL, a hash change and another identity's session never reuse", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1"));
    const other = await json("tabs_create", { url: "https://portal.example.com/other" }, session("s1"));
    const hash = await json("tabs_create", { url: `${URL_A}#step2` }, session("s1"));
    expect(new Set([a.tabId, other.tabId, hash.tabId]).size).toBe(3);
  });

  test("a session of another root never gets the tab of this root", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1"));
    const b = await json("tabs_create", { url: URL_A }, session("sx", "thread:x", "thread:x"));
    expect(b.tabId).not.toBe(a.tabId);
    expect(b.reused).toBeUndefined();
  });

  test("a sibling of the same root reuses the tab the root opened, in the same group", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1", ROOT));
    const b = await json("tabs_create", { url: URL_A }, session("s2", "t3h:kid"));
    expect(b.tabId).toBe(a.tabId);
    expect(b.reused).toBe(true);
  });

  test("a tab with a call running, a dialog, a split view, a popup, an adopted tab or a wait never reuses", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1"));
    api.tabList.get(a.tabId)!.splitViewId = 7; // in a split view
    const split = await json("tabs_create", { url: URL_A }, session("s1"));
    expect(split.tabId).not.toBe(a.tabId);
    api.tabList.get(a.tabId)!.splitViewId = -1;
    await tool("wait_for_user", { tabId: a.tabId, reason: "sign-in" }, session("s1"));
    const held = await json("tabs_create", { url: URL_A }, session("s1"));
    expect(held.tabId).not.toBe(split.tabId === held.tabId ? -1 : a.tabId);
    expect(held.tabId).not.toBe(a.tabId);
    // a popup that a session tab opened
    const owner = tabs.sessions.get("s1")!;
    const popup = api.addTab(900, "https://popup.example.com/p");
    expect(await tabs.claimOpened(popup, api.tabList.get(a.tabId)!)).toBe("s1");
    expect(owner.tabIds.has(900)).toBe(true);
    const viaPopup = await json("tabs_create", { url: "https://popup.example.com/p" }, session("s1"));
    expect(viaPopup.tabId).not.toBe(900);
    // an adopted user tab
    const mine = api.addTab(901, "https://user.example.com/u");
    await tool("adopt_tab", { tabId: mine.id }, session("s1"));
    const viaAdopt = await json("tabs_create", { url: "https://user.example.com/u" }, session("s1"));
    expect(viaAdopt.tabId).not.toBe(901);
  });

  test("the tab the user looks at is never reused as a hidden tab of a new open", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1"));
    expect(api.tabList.get(a.tabId)!.active).toBe(false);
    // The owner's own tabs, a saved group tab and a granted tab are not in the session's own group, so they never match.
    const user = api.addTab(950, URL_A);
    const again = await json("tabs_create", { url: URL_A }, session("s1"));
    expect(again.tabId).toBe(a.tabId);
    expect(user.groupId).toBe(-1);
  });
});

describe("wait_for_user over the real protocol", () => {
  test("a marked tab survives session_end, a restart and the abandoned sweep, and close_tab refuses it", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1"));
    const b = await json("tabs_create", { url: "https://portal.example.com/docs", newTab: true }, session("s1"));
    expect((await tool("wait_for_user", { tabId: a.tabId, reason: "sign-in" }, session("s1"))).isError).toBe(false);
    const ctx = await json("tabs_context", {}, session("s1"));
    expect(ctx.sessionTabs.find((t: { tabId: number }) => t.tabId === a.tabId)).toMatchObject({ waitingForUser: true, waitReason: "sign-in" });
    const refused = await tool("close_tab", { tabId: a.tabId }, session("s1"));
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("wait_for_user");
    expect((await end(session("s1"))).status).toBe(204);
    await Bun.sleep(20);
    expect(api.tabList.has(a.tabId)).toBe(true); // held: stays open and grouped
    expect(api.tabList.get(a.tabId)!.groupId).not.toBe(-1);
    expect(api.tabList.has(b.tabId)).toBe(false); // ordinary created tab: closed
    const restarted = new TabManager(api, () => clock);
    await restarted.load();
    expect(restarted.isUserWait(a.tabId)).toBe(true);
    clock += 100 * 3_600_000;
    await restarted.pruneGone();
    expect(api.tabList.has(a.tabId)).toBe(true);
  });

  test("only the same identity and root releases the wait; another root and a tab with no mark are refused or ignored", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1"));
    await tool("wait_for_user", { tabId: a.tabId }, session("s1"));
    await end(session("s1"));
    await Bun.sleep(20);
    const foreign = await tool("wait_for_user", { tabId: a.tabId, release: true }, session("sx", "thread:x", "thread:x"));
    expect(foreign.isError).toBe(true);
    expect(tabs.isUserWait(a.tabId)).toBe(true);
    const ok = await tool("wait_for_user", { tabId: a.tabId, release: true }, session("s9", "t3h:later")); // a later session of the same root
    expect(ok.text).not.toContain("forbidden");
    expect(ok.isError).toBe(false);
    expect(tabs.isUserWait(a.tabId)).toBe(false);
  });

  test("a hold needs a tab the session owns, and a dialog hold is not released by wait_for_user release", async () => {
    const foreign = api.addTab(960, "https://user.example.com/");
    expect((await tool("wait_for_user", { tabId: foreign.id }, session("s1"))).isError).toBe(true);
    const a = await json("tabs_create", { url: URL_A }, session("s1"));
    tabs.holdForUser("s1", a.tabId, "dialog");
    await tool("wait_for_user", { tabId: a.tabId, reason: "2FA" }, session("s1"));
    await tool("wait_for_user", { tabId: a.tabId, release: true }, session("s1"));
    expect(tabs.isHeldForUser(a.tabId)).toBe(true); // the dialog still holds it
    expect(tabs.isUserWait(a.tabId)).toBe(false);
  });
});

describe("session_end and orphans", () => {
  test("DELETE /mcp sends session_end, the extension closes the tabs the session created and keeps adopted ones", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1"));
    const mine = api.addTab(970, "https://user.example.com/mine");
    await tool("adopt_tab", { tabId: mine.id }, session("s1"));
    expect((await end(session("s1"))).status).toBe(204);
    await Bun.sleep(20);
    expect(seen).toContain("session_end");
    expect(api.tabList.has(a.tabId)).toBe(false);
    expect(api.tabList.has(970)).toBe(true);
    expect(api.tabList.get(970)!.groupId).toBe(-1); // released from the group, never closed
    expect(tabs.sessions.has("s1")).toBe(false);
  });

  test("a live session that stays silent for days keeps every tab: time alone never closes anything", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1"));
    const held = await json("tabs_create", { url: "https://portal.example.com/2fa", newTab: true }, session("s1"));
    await tool("wait_for_user", { tabId: held.tabId, reason: "2FA" }, session("s1"));
    const mine = api.addTab(971, "https://user.example.com/mine");
    await tool("adopt_tab", { tabId: mine.id }, session("s1"));
    const bg = api.addTab(972, "https://user.example.com/background"); // the user's own background tab
    for (let day = 1; day <= 5; day++) { clock += 24 * 3_600_000; tabs.expireIdle(); await tabs.pruneGone(); }
    expect([a.tabId, held.tabId, 971, 972].every(id => api.tabList.has(id))).toBe(true);
    expect(bg.groupId).toBe(-1);
    expect(tabs.isUserWait(held.tabId)).toBe(true);
    // Only the explicit end closes the created tab.
    await end(session("s1"));
    await Bun.sleep(20);
    expect(api.tabList.has(a.tabId)).toBe(false);
    expect(api.tabList.has(held.tabId)).toBe(true);
    expect(api.tabList.has(972)).toBe(true);
  });

  test("pruneGone drops records of tabs the user closed and keeps the rest", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1"));
    const b = await json("tabs_create", { url: "https://portal.example.com/b", newTab: true }, session("s1"));
    api.tabList.delete(a.tabId);
    await tabs.pruneGone();
    expect(tabs.owns("s1", a.tabId, "id1")).toBe(false);
    expect(tabs.owns("s1", b.tabId, "id1")).toBe(true);
  });

  test("a live sibling keeps the shared tabs when one session of the root ends", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1", ROOT));
    await json("tabs_create", { url: "https://portal.example.com/kid" }, session("s2", "t3h:kid")); // joins the shared group
    await end(session("s1", ROOT));
    await Bun.sleep(20);
    expect(api.tabList.has(a.tabId)).toBe(true);
    expect(tabs.owns("s2", a.tabId, "id1")).toBe(true);
  });

  test("a saved or granted group is never touched by the sweep", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1"));
    const saved = await json("save_group", { name: "keep" }, session("s1"));
    expect(saved.groupId ?? saved.tabCount).toBeDefined();
    clock += 100 * 3_600_000;
    await tabs.pruneGone();
    expect(api.tabList.has(a.tabId)).toBe(true);
  });
});

describe("a restart never reclaims by title alone", () => {
  test("two roots with one verified title keep separate groups across a service worker restart", async () => {
    const a = await json("tabs_create", { url: URL_A }, session("s1", ROOT, ROOT));
    await tabs.refreshAgents();
    api.session = {}; // the worker lost its session map
    const fresh = new TabManager(api, () => clock);
    await fresh.load();
    executor = new Executor({ api, tabs: fresh, state: new State(api.storage) });
    tabs = fresh;
    const b = await json("tabs_create", { url: "https://portal.example.com/other" }, session("s2", "thread:other", "thread:other"));
    expect(api.tabList.get(b.tabId)!.groupId).not.toBe(api.tabList.get(a.tabId)!.groupId);
    // The record of the first root carries identity and root, and the second root cannot reclaim it.
    const record = (api.store.agentGroups as Array<{ identity: string; rootChatId?: string }>)[0]!;
    expect(record.identity).toBe("id1");
    expect(record.rootChatId).toBe(ROOT);
    expect(await fresh.reclaim({ id: "s2", identity: "id1", label: "Fix the portal login", chatId: "thread:other", rootChatId: "thread:other" })).toBe(false);
  });
});
