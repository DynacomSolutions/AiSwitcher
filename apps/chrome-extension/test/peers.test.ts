import { describe, expect, test } from "bun:test";
import type { OpenUrlResult, PeerBrowser } from "../../../src/browser/protocol.ts";
import { Connection } from "../src/background/connection.ts";
import type { SocketLike } from "../src/background/connection.ts";
import { handleMessage } from "../src/background/messages.ts";
import { CHILD_MENU_PREFIX, PARENT_MENU_ID, PeerManager } from "../src/background/peers.ts";
import type { ContextMenuCreateProps, ContextMenusApi } from "../src/background/peers.ts";

function fakeMenus() {
  let items: ContextMenuCreateProps[] = [];
  const api: ContextMenusApi = {
    removeAll: async () => { items = []; },
    create: props => { items.push(props); },
  };
  return { api, items: () => items };
}

class FakeSocket implements SocketLike {
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(d: string) { this.sent.push(JSON.parse(d)); }
  close() {}
  serve(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

const flush = () => new Promise(r => setTimeout(r, 0));

describe("PeerManager", () => {
  test("handleIncomingOpenUrl validates scheme and creates active tab", async () => {
    const created: string[] = [];
    const pm = new PeerManager({
      createTab: async url => { created.push(url); return { id: 101 }; },
      sendOpenUrl: () => true,
    });

    expect(await pm.handleIncomingOpenUrl("r1", "https://example.com/a")).toEqual({ id: "r1", ok: true, tabId: 101 });
    expect(created).toEqual(["https://example.com/a"]);

    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "chrome://settings", "data:text/html,hi"]) {
      const res = await pm.handleIncomingOpenUrl("bad", bad);
      expect(res.ok).toBe(false);
    }
    expect(created).toHaveLength(1);
  });

  test("setPeers updates context menus dynamically and excludes self", async () => {
    const menus = fakeMenus();
    const pm = new PeerManager({
      createTab: async () => ({ id: 1 }),
      sendOpenUrl: () => true,
      menus: menus.api,
    });

    pm.setPeers([
      { id: "self", label: "Self", online: true },
      { id: "dynacom", label: "Work", online: true },
      { id: "personal", label: "personal", online: true },
    ], "self");
    await pm.syncContextMenus();

    expect(pm.list()).toEqual([
      { id: "dynacom", label: "Work", online: true },
      { id: "personal", label: "personal", online: true },
    ]);
    expect(menus.items()).toEqual([
      { id: PARENT_MENU_ID, title: "Open in AIS browser", contexts: ["page", "link"] },
      { id: `${CHILD_MENU_PREFIX}dynacom`, parentId: PARENT_MENU_ID, title: "dynacom (Work)", contexts: ["page", "link"] },
      { id: `${CHILD_MENU_PREFIX}personal`, parentId: PARENT_MENU_ID, title: "personal", contexts: ["page", "link"] },
    ]);

    pm.onDisconnect();
    await pm.syncContextMenus();
    expect(pm.list()).toEqual([]);
    expect(menus.items()).toEqual([]);
  });

  test("handleMenuClick sends linkUrl over pageUrl and resolves on gateway reply", async () => {
    const sent: Array<{ id: string; target: string; url: string }> = [];
    let seq = 0;
    const pm = new PeerManager({
      createTab: async () => ({ id: 1 }),
      sendOpenUrl: (id, target, url) => { sent.push({ id, target, url }); return true; },
      newId: () => `id-${++seq}`,
    });

    const p1 = pm.handleMenuClick({
      menuItemId: `${CHILD_MENU_PREFIX}dynacom`,
      linkUrl: "https://example.com/link",
      pageUrl: "https://example.com/page",
    });
    expect(sent[0]).toEqual({ id: "id-1", target: "dynacom", url: "https://example.com/link" });
    pm.handleOpenUrlReply({ id: "id-1", ok: true, tabId: 55 });
    expect(await p1).toEqual({ id: "id-1", ok: true, tabId: 55 });

    const p2 = pm.handleMenuClick({
      menuItemId: `${CHILD_MENU_PREFIX}personal`,
      pageUrl: "http://example.org/current",
    });
    expect(sent[1]).toEqual({ id: "id-2", target: "personal", url: "http://example.org/current" });
    pm.handleOpenUrlReply({ id: "id-2", ok: false, error: "offline" });
    expect(await p2).toEqual({ id: "id-2", ok: false, error: "offline" });

    // Unrelated menu item is ignored.
    expect(await pm.handleMenuClick({ menuItemId: "other-menu", pageUrl: "https://example.com" })).toBeUndefined();
  });

  test("openUrlInPeer rejects non-http URLs locally and fails pending on disconnect", async () => {
    const sent: unknown[] = [];
    const pm = new PeerManager({
      createTab: async () => ({ id: 1 }),
      sendOpenUrl: (...args) => { sent.push(args); return true; },
      newId: () => "req-1",
    });

    const bad = await pm.openUrlInPeer("dynacom", "chrome://version");
    expect(bad.ok).toBe(false);
    expect(sent).toHaveLength(0);

    const pending = pm.openUrlInPeer("dynacom", "https://example.com");
    pm.onDisconnect();
    expect(await pending).toEqual({ id: "req-1", ok: false, error: "Disconnected from the gateway." });
  });
});

describe("Connection open_url and peers wiring", () => {
  test("delivers peers, handles incoming open_url, and relays open_url_reply", async () => {
    const sock = new FakeSocket();
    const seenPeers: PeerBrowser[][] = [];
    const seenReplies: OpenUrlResult[] = [];
    const conn = new Connection({
      createSocket: () => sock,
      version: "1",
      isPaused: () => false,
      onCall: async req => ({ id: req.id, ok: true, content: [] }),
      onAbort: () => {},
      onStatus: () => {},
      onSignedOut: () => {},
      onPeers: list => seenPeers.push(list),
      onOpenUrl: async (id, url) => ({ id, ok: true, tabId: url.length }),
      onOpenUrlReply: res => seenReplies.push(res),
    });

    conn.start("wss://gw.example.test", "tok");
    sock.onopen!();
    sock.serve({ t: "welcome", binding: "self", target: { kind: "identity", identity: "i" }, peers: [{ id: "work", label: "Work", online: true }] });
    expect(seenPeers[0]).toEqual([{ id: "work", label: "Work", online: true }]);

    sock.serve({ t: "open_url", id: "in-1", url: "https://example.com" });
    await flush();
    expect(sock.sent.at(-1)).toEqual({ t: "open_url_result", result: { id: "in-1", ok: true, tabId: 19 } });

    expect(conn.sendOpenUrl("out-1", "work", "https://example.org")).toBe(true);
    expect(sock.sent.at(-1)).toEqual({ t: "open_url", id: "out-1", targetBrowserId: "work", url: "https://example.org" });

    sock.serve({ t: "open_url_reply", result: { id: "out-1", ok: true, tabId: 88 } });
    expect(seenReplies).toEqual([{ id: "out-1", ok: true, tabId: 88 }]);
  });
});

describe("ais-open-url runtime message", () => {
  const baseDeps = (openUrl: (target: string, url: string) => Promise<OpenUrlResult>) => ({
    runtimeId: "ext1",
    state: { pause: () => {}, resume: () => {}, stop: async () => {}, stopSession: () => {}, resumeSession: () => {}, stopTab: () => {} },
    status: async () => ({ status: "connected" as const, paused: false, inflight: 0, signedIn: true, sessions: [] }),
    setDisconnected: async () => {},
    isMarked: () => true,
    isSessionMarked: () => false,
    grant: async () => "ok" as const,
    revoke: async () => {},
    openUrl,
  });

  test("only extension pages may send ais-open-url", async () => {
    const calls: Array<[string, string]> = [];
    const deps = baseDeps(async (target, url) => { calls.push([target, url]); return { id: "1", ok: true, tabId: 7 }; });

    let contentReplied = false;
    const contentAsync = handleMessage(
      { type: "ais-open-url", targetBrowserId: "work", url: "https://example.com" },
      { id: "ext1", origin: "https://example.com", frameId: 0, tab: { id: 1 } },
      () => { contentReplied = true; },
      deps,
    );
    expect(contentAsync).toBe(false);
    expect(contentReplied).toBe(false);
    expect(calls).toHaveLength(0);

    let panelReply: unknown;
    const panelAsync = handleMessage(
      { type: "ais-open-url", targetBrowserId: "work", url: "https://example.com" },
      { id: "ext1", origin: "chrome-extension://ext1" },
      r => { panelReply = r; },
      deps,
    );
    expect(panelAsync).toBe(true);
    await flush();
    expect(calls).toEqual([["work", "https://example.com"]]);
    expect(panelReply).toEqual({ id: "1", ok: true, tabId: 7 });
  });
});
