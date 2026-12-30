import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { MAX_OPEN_URL_LENGTH, sanitiseOpenUrlResult, validateOpenUrl } from "../../src/browser/protocol.ts";
import type { BrowserBinding } from "../../src/browser/types.ts";
import { BrowserHub, type HubSocket } from "../../src/gateway/browser/hub.ts";
import { createCallRoutes } from "../../src/gateway/browser/routing.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";

class FakeWs implements HubSocket {
  sent: Array<Record<string, unknown>> = [];
  closed?: { code?: number; reason?: string };
  send(d: string) {
    this.sent.push(JSON.parse(d) as Record<string, unknown>);
    return 1;
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
}

const mkBinding = (name: string, profileLabel: string): BrowserBinding => ({
  name,
  target: { kind: "identity", identity: name },
  profileLabel,
  state: "active",
  createdAt: "2026-12-08T00:00:00.000Z",
});

describe("validateOpenUrl", () => {
  test("accepts http and https URLs", () => {
    expect(validateOpenUrl("https://example.com/docs?q=1#top")).toEqual({ ok: true, url: "https://example.com/docs?q=1#top" });
    expect(validateOpenUrl("  http://example.org/login  ")).toEqual({ ok: true, url: "http://example.org/login" });
  });

  test("rejects disallowed schemes and malformed inputs", () => {
    for (const bad of [
      "javascript:alert(1)",
      "JAVASCRIPT:void(0)",
      "file:///etc/passwd",
      "chrome://settings",
      "chrome-extension://abcdefghijklmnop/sidepanel.html",
      "data:text/html,<h1>hi</h1>",
      "blob:https://example.com/abc",
      "about:blank",
      "ftp://example.com/file.txt",
      "",
      "   ",
      "not-a-url",
      `https://example.com/${"a".repeat(MAX_OPEN_URL_LENGTH)}`,
    ]) {
      expect(validateOpenUrl(bad).ok).toBe(false);
    }
    expect(validateOpenUrl(123).ok).toBe(false);
    expect(validateOpenUrl(null).ok).toBe(false);
  });

  test("sanitiseOpenUrlResult validates shapes and caps error messages", () => {
    expect(sanitiseOpenUrlResult({ id: "r1", ok: true, tabId: 42 })).toEqual({ id: "r1", ok: true, tabId: 42 });
    expect(sanitiseOpenUrlResult({ id: "r1", ok: true, tabId: -1 })).toBeUndefined();
    expect(sanitiseOpenUrlResult({ id: "r1", ok: true, tabId: "42" })).toBeUndefined();
    expect(sanitiseOpenUrlResult({ id: "r2", ok: false, error: "failed" })).toEqual({ id: "r2", ok: false, error: "failed" });
    expect(sanitiseOpenUrlResult({ id: "", ok: false, error: "x" })).toBeUndefined();
  });
});

describe("BrowserHub peer listing and open_url", () => {
  const bWork = mkBinding("work", "Work profile");
  const bPersonal = mkBinding("personal", "Personal profile");
  const bTest = mkBinding("test", "Test profile");
  const tokens: Record<string, BrowserBinding> = { tWork: bWork, tPersonal: bPersonal, tTest: bTest };

  async function connect(hub: BrowserHub, token: string, paused = false): Promise<FakeWs> {
    const ws = new FakeWs();
    hub.open(ws);
    await hub.message(ws, JSON.stringify({ t: "hello", token, version: "1", paused }));
    return ws;
  }

  test("welcome carries peer list and connect/disconnect broadcasts updates excluding self", async () => {
    const hub = new BrowserHub({ authToken: async (t) => tokens[t] });
    const wsWork = await connect(hub, "tWork");
    expect(wsWork.sent[0]).toMatchObject({ t: "welcome", binding: "work", peers: [] });

    const wsPersonal = await connect(hub, "tPersonal");
    expect(wsPersonal.sent[0]).toMatchObject({
      t: "welcome",
      binding: "personal",
      peers: [{ id: "work", label: "Work profile", online: true }],
    });
    expect(wsWork.sent.at(-1)).toEqual({
      t: "peers",
      peers: [{ id: "personal", label: "Personal profile", online: true }],
    });

    const wsTest = await connect(hub, "tTest");
    expect(wsTest.sent[0]).toMatchObject({
      t: "welcome",
      binding: "test",
      peers: [
        { id: "personal", label: "Personal profile", online: true },
        { id: "work", label: "Work profile", online: true },
      ],
    });

    hub.detach(wsPersonal);
    expect(wsWork.sent.at(-1)).toEqual({
      t: "peers",
      peers: [{ id: "test", label: "Test profile", online: true }],
    });
  });

  test("peers_list returns connected peers excluding self", async () => {
    const hub = new BrowserHub({ authToken: async (t) => tokens[t] });
    const wsWork = await connect(hub, "tWork");
    await connect(hub, "tPersonal");
    await hub.message(wsWork, JSON.stringify({ t: "peers_list" }));
    expect(wsWork.sent.at(-1)).toEqual({
      t: "peers",
      peers: [{ id: "personal", label: "Personal profile", online: true }],
    });
  });

  test("WS open_url forwards valid URL to target and replies to sender (even when target is paused)", async () => {
    const hub = new BrowserHub({ authToken: async (t) => tokens[t] });
    const wsWork = await connect(hub, "tWork");
    const wsPersonal = await connect(hub, "tPersonal", true);

    await hub.message(wsWork, JSON.stringify({ t: "open_url", id: "req-1", targetBrowserId: "personal", url: "https://example.com/page" }));
    const forwarded = wsPersonal.sent.at(-1) as { t: string; id: string; url: string };
    expect(forwarded.t).toBe("open_url");
    expect(forwarded.url).toBe("https://example.com/page");
    expect(typeof forwarded.id).toBe("string");

    await hub.message(wsPersonal, JSON.stringify({ t: "open_url_result", result: { id: forwarded.id, ok: true, tabId: 77 } }));
    await Bun.sleep(10);
    expect(wsWork.sent.at(-1)).toEqual({ t: "open_url_reply", result: { id: "req-1", ok: true, tabId: 77 } });
  });

  test("WS open_url rejects disallowed schemes without reaching target", async () => {
    const hub = new BrowserHub({ authToken: async (t) => tokens[t] });
    const wsWork = await connect(hub, "tWork");
    const wsPersonal = await connect(hub, "tPersonal");
    const beforeCount = wsPersonal.sent.length;

    for (const url of ["javascript:alert(1)", "file:///etc/hosts", "chrome://extensions", "data:text/plain,hi"]) {
      await hub.message(wsWork, JSON.stringify({ t: "open_url", id: `bad-${url}`, targetBrowserId: "personal", url }));
      await Bun.sleep(5);
      const reply = wsWork.sent.at(-1) as { t: string; result: { ok: boolean; error?: string } };
      expect(reply.t).toBe("open_url_reply");
      expect(reply.result.ok).toBe(false);
    }
    expect(wsPersonal.sent.length).toBe(beforeCount);
  });

  test("openUrl reports error when target is offline, disconnects, or times out, and ignores results from other sockets", async () => {
    const hub = new BrowserHub({ authToken: async (t) => tokens[t] });
    const offline = await hub.openUrl("missing", "https://example.com", 50);
    expect(offline.ok).toBe(false);

    const wsWork = await connect(hub, "tWork");
    const wsPersonal = await connect(hub, "tPersonal");

    const pDisconnect = hub.openUrl("personal", "https://example.com/a", 5000);
    hub.detach(wsPersonal);
    expect(await pDisconnect).toMatchObject({ ok: false, error: "The target browser disconnected." });

    const pTimeout = hub.openUrl("work", "https://example.com/b", 30);
    const forwarded = wsWork.sent.at(-1) as { id: string };
    const wsOther = await connect(hub, "tTest");
    // Result from another socket must be ignored.
    await hub.message(wsOther, JSON.stringify({ t: "open_url_result", result: { id: forwarded.id, ok: true, tabId: 9 } }));
    expect(await pTimeout).toMatchObject({ ok: false });
  });
});

describe("HTTP /browser/peers and /browser/open-url", () => {
  async function setupHttp() {
    const store = new MemoryGatewayStore();
    const bWork = mkBinding("work", "Work profile");
    const bPersonal = mkBinding("personal", "Personal profile");
    await store.putBrowserBinding(bWork);
    await store.putBrowserBinding(bPersonal);
    const tokWork = generateToken();
    const tokPersonal = generateToken();
    await store.addBrowserToken("work", tokWork.prefix, tokWork.hash);
    await store.addBrowserToken("personal", tokPersonal.prefix, tokPersonal.hash);

    const tokens: Record<string, BrowserBinding> = { [tokWork.token]: bWork, [tokPersonal.token]: bPersonal };
    const hub = new BrowserHub({ authToken: async (t) => tokens[t] });
    const app = new Hono();
    app.route("/browser", createCallRoutes({ store, hub, now: () => new Date() }));

    const wsWork = new FakeWs();
    hub.open(wsWork);
    await hub.message(wsWork, JSON.stringify({ t: "hello", token: tokWork.token, version: "1", paused: false }));
    const wsPersonal = new FakeWs();
    hub.open(wsPersonal);
    await hub.message(wsPersonal, JSON.stringify({ t: "hello", token: tokPersonal.token, version: "1", paused: false }));

    return { app, hub, tokWork: tokWork.token, wsWork, wsPersonal };
  }

  test("GET /browser/peers requires browser token and returns peers excluding self", async () => {
    const { app, tokWork } = await setupHttp();
    const unauth = await app.request("/browser/peers");
    expect(unauth.status).toBe(401);

    const res = await app.request("/browser/peers", { headers: { authorization: `Bearer ${tokWork}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      self: "work",
      peers: [{ id: "personal", label: "Personal profile", online: true }],
    });
  });

  test("POST /browser/open-url validates scheme and forwards to target browser", async () => {
    const { app, hub, tokWork, wsPersonal } = await setupHttp();
    const badScheme = await app.request("/browser/open-url", {
      method: "POST",
      headers: { authorization: `Bearer ${tokWork}`, "content-type": "application/json" },
      body: JSON.stringify({ targetBrowserId: "personal", url: "chrome://settings" }),
    });
    expect(badScheme.status).toBe(400);

    const pending = app.request("/browser/open-url", {
      method: "POST",
      headers: { authorization: `Bearer ${tokWork}`, "content-type": "application/json" },
      body: JSON.stringify({ targetBrowserId: "personal", url: "https://example.org/hello" }),
    });
    await Bun.sleep(10);
    const forwarded = wsPersonal.sent.at(-1) as { t: string; id: string; url: string };
    expect(forwarded).toMatchObject({ t: "open_url", url: "https://example.org/hello" });
    await hub.message(wsPersonal, JSON.stringify({ t: "open_url_result", result: { id: forwarded.id, ok: true, tabId: 15 } }));

    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: forwarded.id, ok: true, tabId: 15 });
  });

  test("POST /browser/open-url refuses chunked bodies over OPEN_URL_MAX_BODY_BYTES with 413 and cancels early", async () => {
    const { app, tokWork } = await setupHttp();
    const chunk = new Uint8Array(16 * 1024);
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 16) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = await app.request("/browser/open-url", {
      method: "POST",
      headers: { authorization: `Bearer ${tokWork}`, "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(6);
  });
});
