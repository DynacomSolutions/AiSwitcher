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
  const call = (tool: BrowserTool | "session_end", args: Record<string, unknown> = {}, s: Record<string, unknown> = A, id = `d${++n}`) => executor.run({ id, session: s, tool, args } as CallRequest);
  const json = (r: Awaited<ReturnType<typeof call>>) => JSON.parse(r.ok && r.content[0]?.type === "text" ? r.content[0].text : "{}");
  const create = async (s: Record<string, unknown>, url: string): Promise<number> => json(await call("tabs_create", { url }, s)).tabId;
  const state = (executor as unknown as { state: State }).state;
  return { api, tabs, call, json, create, state, executor };
}

type Records = Map<string, { tabs: Array<{ id: number; owned: boolean }> }>;
const records = (tabs: TabManager): Records => (tabs as unknown as { agents: Records }).agents;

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

describe("adopt_tab guards of the holder", () => {
  test("a chat panel holder keeps its tab, also when it made no call for a long time", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    t.tabs.sessions.get("sess-a")!.chat = true;
    clock += 5 * HOLDER_LIVE_MS;
    expect(await t.call("adopt_tab", { tabId: id }, B)).toMatchObject({ ok: false, error: "forbidden_tab" });
    expect(t.tabs.owns("sess-a", id, "alice")).toBe(true);
    expect(t.tabs.owns("sess-b", id, "alice")).toBe(false);
  });

  test("a holder with a grant keeps its tab, also when it made no call for a long time", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    (t.tabs as unknown as { grants: Map<number, string> }).grants.set(777, "sess-a"); // a group of the user, granted to the holder
    clock += 5 * HOLDER_LIVE_MS;
    expect(await t.call("adopt_tab", { tabId: id }, B)).toMatchObject({ ok: false, error: "forbidden_tab" });
    expect(t.tabs.owns("sess-a", id, "alice")).toBe(true);
    expect(t.tabs.owns("sess-b", id, "alice")).toBe(false);
  });

  test("the record of the old chat stops counting the tab as owned, also when the tab stays in the old group", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    await t.tabs.refreshAgents();
    expect([...records(t.tabs).values()].flatMap(r => r.tabs).find(x => x.id === id)?.owned).toBe(true);
    clock += HOLDER_LIVE_MS + 1000;
    t.api.groupNewFailure = "grouping failed"; // B has no group: placing the tab fails, so the tab stays in the group of A
    await t.call("adopt_tab", { tabId: id }, B);
    t.api.groupNewFailure = undefined;
    expect(t.api.tabList.get(id)!.groupId).not.toBe(-1);
    await t.tabs.refreshAgents();
    const entry = [...records(t.tabs).values()].flatMap(r => r.tabs).find(x => x.id === id);
    expect(entry).toBeDefined();
    expect(entry!.owned).toBe(false);
    expect(t.tabs.owns("sess-b", id, "alice")).toBe(true);
  });

  test("an abort while the saved group is read leaves the tab with its holder", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    t.tabs.sessions.get("sess-a")!.approved = new Set([id]);
    clock += HOLDER_LIVE_MS + 1000;
    const read = t.tabs.savedNameOfGroup.bind(t.tabs);
    t.tabs.savedNameOfGroup = async (g: number) => { const r = await read(g); t.state.abort("abort-me"); return r; };
    const r = await t.call("adopt_tab", { tabId: id }, B, "abort-me");
    expect(r).toMatchObject({ ok: false, message: "Call aborted by the gateway." });
    // The tab keeps its owner and its approval: nothing was released.
    expect(t.tabs.owns("sess-a", id, "alice")).toBe(true);
    expect(t.tabs.sessions.get("sess-a")!.approved?.has(id)).toBe(true);
    expect(t.tabs.sessions.get("sess-b")?.approved?.has(id) ?? false).toBe(false);
  });
});

describe("a session without a label", () => {
  test("never takes the tabs of another session without a label, also when it has a chat id", async () => {
    const t = setup();
    const OLD = { id: "sess-old", identity: "alice", label: "" };
    const NEW = { id: "sess-new", identity: "alice", label: "", chatId: "thread-7" };
    const id = await t.create(OLD, "https://app.example.com/1");
    await t.tabs.refreshAgents();
    clock += HOLDER_LIVE_MS + 1000;
    expect(t.json(await t.call("tabs_context", {}, NEW)).sessionTabs).toEqual([]);
    expect(t.tabs.owns("sess-old", id, "alice")).toBe(true);
    expect(t.tabs.owns("sess-new", id, "alice")).toBe(false);
  });
});

describe("a session without a label that reclaims by chat id", () => {
  test("becomes the holder of the record: a later session with the label cannot take the group from it", async () => {
    const t = setup();
    const NOLABEL = { id: "sess-n", identity: "alice", label: "", chatId: "thread-1" };
    const LATER = { id: "sess-m", identity: "alice", label: A.label, chatId: "thread-1" };
    const id = await t.create(A, "https://app.example.com/1");
    await t.tabs.refreshAgents();
    clock += HOLDER_LIVE_MS + 1000; // A is not live
    expect(t.json(await t.call("tabs_context", {}, NOLABEL)).sessionTabs.map((x: { tabId: number }) => x.tabId)).toEqual([id]);
    clock += 60_000;
    await t.call("tabs_context", {}, NOLABEL); // NOLABEL is live
    expect(t.json(await t.call("tabs_context", {}, LATER)).sessionTabs).toEqual([]);
    expect(t.tabs.owns("sess-n", id, "alice")).toBe(true);
    expect(t.tabs.owns("sess-m", id, "alice")).toBe(false);
    expect([...(t.tabs as unknown as { agents: Map<string, { holder: string }> }).agents.values()].map(r => r.holder)).toEqual(["sess-n"]);
  });
});

describe("adopt_tab hand-over is atomic", () => {
  test("a session of another identity cannot adopt the tab while the caller's own queue is busy", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    clock += HOLDER_LIVE_MS + 1000;
    // Queued work of B: it holds the queue of B after the release, so addToSession of B has not run yet.
    let open!: () => void;
    const gate = new Promise<void>(r => { open = r; });
    let released!: () => void;
    const afterRelease = new Promise<void>(r => { released = r; });
    const serial = (t.tabs as unknown as { serial: (id: string, w: () => Promise<void>) => Promise<void> }).serial.bind(t.tabs);
    const original = t.tabs.releaseDeadHolder.bind(t.tabs);
    t.tabs.releaseDeadHolder = (ref, tabId) => {
      const ok = original(ref, tabId);
      void serial(ref.id, () => gate);
      released();
      return ok;
    };
    const adopting = t.call("adopt_tab", { tabId: id }, B);
    await afterRelease;
    expect(t.tabs.owns("sess-b", id, "alice")).toBe(true); // already B's, before addToSession runs
    expect(await t.call("adopt_tab", { tabId: id }, EVIL)).toMatchObject({ ok: false, error: "forbidden_tab" });
    expect(t.tabs.owns("sess-e", id, "bob")).toBe(false);
    open();
    expect((await adopting).ok).toBe(true);
    expect(t.tabs.owns("sess-b", id, "alice")).toBe(true);
    expect(t.tabs.owns("sess-e", id, "bob")).toBe(false);
  });

  test("a holder with queued work keeps its tab", async () => {
    const t = setup();
    const id = await t.create(A, "https://app.example.com/1");
    clock += HOLDER_LIVE_MS + 1000;
    let open!: () => void;
    const gate = new Promise<void>(r => { open = r; });
    void (t.tabs as unknown as { serial: (id: string, w: () => Promise<void>) => Promise<void> }).serial("sess-a", () => gate);
    expect(await t.call("adopt_tab", { tabId: id }, B)).toMatchObject({ ok: false, error: "forbidden_tab" });
    expect(t.tabs.owns("sess-a", id, "alice")).toBe(true);
    open();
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
