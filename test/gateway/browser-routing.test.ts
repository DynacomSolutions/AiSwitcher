import { beforeEach, describe, expect, test } from "bun:test";
import { base64Bytes, MAX_UPLOAD_BYTES } from "../../src/browser/tool-args.ts";
import type { BrowserBinding } from "../../src/browser/types.ts";
import { createGatewayApp } from "../../src/gateway/app.ts";
import { BrowserHub, type HubSocket } from "../../src/gateway/browser/hub.ts";
import { browserPoolMembersAcross, browserPoolMemberNames } from "../../src/gateway/serve.ts";
import { allowedBindings, createBrowserCaller } from "../../src/gateway/browser/routing.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken, hashSecret, parseToken } from "../../src/gateway/tokens.ts";

const b = (name: string, target: BrowserBinding["target"]): BrowserBinding => ({ name, target, profileLabel: name, state: "active", createdAt: "2026-11-04T00:00:00.000Z" });
let members: Record<string, string[]>;
const pools = async (p: string) => members[p] ?? [];

describe("allowedBindings", () => {
  beforeEach(() => {
    members = { main: ["id1", "id2"] };
  });
  test("identity pin matches only that identity", async () => {
    const list = [b("w", { kind: "identity", identity: "id1" })];
    expect(await allowedBindings({ provider: "claude", identity: "id1" }, list, pools)).toHaveLength(1);
    expect(await allowedBindings({ provider: "claude", identity: "id2" }, list, pools)).toHaveLength(0);
  });
  test("pool binding matches members", async () => {
    const list = [b("w", { kind: "pool", pool: "main" })];
    expect(await allowedBindings({ provider: "claude", identity: "id2" }, list, pools)).toHaveLength(1);
    expect(await allowedBindings({ provider: "claude", identity: "zzz" }, list, pools)).toHaveLength(0);
  });
  test("a binding with a provider serves that provider's tokens only; one without serves all (as before)", async () => {
    const agent = (provider: string) => ({ provider, identity: "id1" });
    const list = [
      b("c", { kind: "identity", identity: "id1", provider: "codex" }),
      b("k", { kind: "identity", identity: "id1", provider: "kimi" }),
      b("any", { kind: "identity", identity: "id1" }),
    ];
    const names = async (provider: string) => (await allowedBindings(agent(provider), list, pools)).map((x) => x.name);
    expect(await names("codex")).toEqual(["c", "any"]);
    expect(await names("kimi")).toEqual(["k", "any"]);
    expect(await names("claude")).toEqual(["any"]);
    // A token from before providers has none: it serves the binding with no provider only.
    expect((await allowedBindings({ identity: "id1" }, list, pools)).map((x) => x.name)).toEqual(["any"]);
  });
  test("a pool binding with a provider reads the members of that provider; one without reads all", async () => {
    const seen: Array<string | undefined> = [];
    const byProvider = async (pool: string, provider?: string) => (seen.push(provider), provider === "codex" ? ["only-codex"] : members[pool] ?? []);
    const list = [b("p", { kind: "pool", pool: "main", provider: "codex" }), b("u", { kind: "pool", pool: "main" })];
    expect((await allowedBindings({ provider: "codex", identity: "id1" }, list, byProvider)).map((x) => x.name)).toEqual(["u"]);
    expect((await allowedBindings({ provider: "codex", identity: "only-codex" }, list, byProvider)).map((x) => x.name)).toEqual(["p"]);
    // A claude token never reaches the codex pool binding, so that binding does not even look up members.
    seen.length = 0;
    expect((await allowedBindings({ provider: "claude", identity: "id1" }, list, byProvider)).map((x) => x.name)).toEqual(["u"]);
    expect(seen).toEqual([undefined]);
  });
  test("identity removed from the pool loses access on the next call", async () => {
    const list = [b("w", { kind: "pool", pool: "main" })];
    expect(await allowedBindings({ provider: "claude", identity: "id2" }, list, pools)).toHaveLength(1);
    members.main = ["id1"];
    expect(await allowedBindings({ provider: "claude", identity: "id2" }, list, pools)).toHaveLength(0);
  });
});

class Ws implements HubSocket {
  sent: Array<{ t: string; req?: { id: string; session: { identity: string } } }> = [];
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close() {}
}

describe("POST /browser/call", () => {
  let store: MemoryGatewayStore;
  let hub: BrowserHub;
  let app: ReturnType<typeof createGatewayApp>;
  let agent: string;

  const call = (body: unknown, token = agent) =>
    app.request("http://gw.test/browser/call", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const session = { id: "s1", identity: "spoofed", label: "L" };
  /** Answers the next call on a socket. */
  function answer(ws: Ws, text = "ok") {
    const t = setInterval(() => {
      const c = ws.sent.find((m) => m.t === "call");
      if (!c?.req) return;
      clearInterval(t);
      ws.sent = [];
      void hub.message(ws, JSON.stringify({ t: "result", result: { id: c.req.id, ok: true, content: [{ type: "text", text }] } }));
    }, 2);
  }
  async function connect(binding: BrowserBinding): Promise<Ws> {
    const ws = new Ws();
    hub.open(ws);
    hub.attach(ws, binding);
    return ws;
  }

  beforeEach(async () => {
    members = { main: ["id1", "id2"] };
    store = new MemoryGatewayStore();
    hub = new BrowserHub({ authToken: async () => undefined });
    app = createGatewayApp({ store, now: () => new Date(), browserPoolMembers: async (p: string) => members[p], metrics: undefined, browserHub: hub } as never);
    const t = generateToken();
    const parsed = parseToken(t.token);
    expect(parsed && hashSecret(parsed.secret)).toBe(t.hash);
    await store.addAgentToken({ provider: "claude", identity: "id1", prefix: t.prefix, hash: t.hash, createdAt: "2026-11-04T00:00:00.000Z" });
    agent = t.token;
  });

  test("request_group gets a call limit that stays under the 135 second agent tool timeout", async () => {
    const ws = await connect(b("w", { kind: "identity", identity: "id1" }));
    const limits: number[] = [];
    const orig = hub.call.bind(hub);
    hub.call = ((name: string, req: never, ms: number) => { limits.push(ms); return orig(name, req, ms); }) as typeof hub.call;
    answer(ws);
    await call({ session, tool: "request_group", args: { groupId: 1 } });
    answer(ws);
    await call({ session, tool: "tabs_context" });
    expect(limits[0]).toBe(130_000);
    expect(limits[1]).toBe(30_000);
  });

  test("rejects a missing or wrong agent token", async () => {
    expect((await call({ session, tool: "navigate" }, "aisg_nope_nope")).status).toBe(401);
  });

  test("routes to the identity-pinned binding and overwrites session.identity from the token", async () => {
    const ws = await connect(b("w", { kind: "identity", identity: "id1" }));
    const seen: string[] = [];
    const orig = ws.send.bind(ws);
    ws.send = (d: string) => {
      seen.push((JSON.parse(d) as { req: { session: { identity: string } } }).req.session.identity);
      orig(d);
    };
    answer(ws);
    const res = await call({ session, tool: "navigate", args: { url: "https://example.test" } });
    expect(await res.json()).toMatchObject({ ok: true });
    expect(seen).toEqual(["id1"]);
  });

  test("session_end is relayed to the allowed browser, answered ok", async () => {
    const ws = await connect(b("w", { kind: "identity", identity: "id1" }));
    const tools: string[] = [];
    const orig = ws.send.bind(ws);
    ws.send = (d: string) => { tools.push((JSON.parse(d) as { req: { tool: string } }).req.tool); orig(d); };
    answer(ws);
    const res = await call({ session, tool: "session_end" });
    expect(await res.json()).toMatchObject({ ok: true });
    expect(tools).toEqual(["session_end"]);
  });

  test("session_end with no browser connected is still ok", async () => {
    const res = await call({ session, tool: "session_end" });
    expect(await res.json()).toMatchObject({ ok: true });
  });

  test("routes through a pool binding", async () => {
    const ws = await connect(b("w", { kind: "pool", pool: "main" }));
    answer(ws);
    expect(await (await call({ session, tool: "screenshot" })).json()).toMatchObject({ ok: true });
  });

  test("identity removed from the pool gets no_browser", async () => {
    await connect(b("w", { kind: "pool", pool: "main" }));
    members.main = ["id2"];
    expect(await (await call({ session, tool: "screenshot" })).json()).toMatchObject({ ok: false, error: "no_browser" });
  });

  test("two bindings are ambiguous without browser, and work with it", async () => {
    await connect(b("w1", { kind: "identity", identity: "id1" }));
    const ws2 = await connect(b("w2", { kind: "pool", pool: "main" }));
    expect(await (await call({ session, tool: "screenshot" })).json()).toMatchObject({ ok: false, error: "ambiguous_browser" });
    answer(ws2);
    expect(await (await call({ session, tool: "screenshot", browser: "w2" })).json()).toMatchObject({ ok: true });
  });

  test("a connected binding outside the allowed set is 403", async () => {
    await connect(b("other", { kind: "identity", identity: "id9" }));
    expect((await call({ session, tool: "screenshot", browser: "other" })).status).toBe(403);
  });

  test("an unconnected named browser is no_browser", async () => {
    expect(await (await call({ session, tool: "screenshot", browser: "ghost" })).json()).toMatchObject({ error: "no_browser" });
  });

  test("list_browsers shows only allowed bindings; GET /browser/list is gone", async () => {
    await connect(b("w1", { kind: "identity", identity: "id1" }));
    await connect(b("other", { kind: "identity", identity: "id9" }));
    const r = (await (await call({ session, tool: "list_browsers" })).json()) as { content: Array<{ text: string }> };
    expect((JSON.parse(r.content[0]?.text ?? "[]") as Array<{ name: string }>).map((x) => x.name)).toEqual(["w1"]);
    expect((await app.request("http://gw.test/browser/list", { headers: { authorization: `Bearer ${agent}` } })).status).not.toBe(200);
  });

  test("bad bodies are 400", async () => {
    expect((await call({ session, tool: "nope" })).status).toBe(400);
    expect((await call({ tool: "navigate" })).status).toBe(400);
  });

  test("upload_file takes file content only: a host path, a folder in a name and an oversized upload are 400 and reach no browser", async () => {
    const ws = await connect(b("w", { kind: "identity", identity: "id1" }));
    const upload = (args: Record<string, unknown>) => call({ session, tool: "upload_file", args: { tabId: 1, ref: "ref_1", ...args } });
    const file = { name: "logo.png", mimeType: "image/png", data: "AAAA" };
    const refused = await upload({ paths: ["/etc/passwd"] });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "files is required" });
    expect(await (await upload({ files: [file], paths: ["/etc/passwd"] })).json()).toEqual({ error: "unknown argument paths" });
    expect(await (await upload({ files: [{ ...file, path: "/etc/passwd" }] })).json()).toEqual({ error: "unknown argument path" });
    for (const name of ["/etc/passwd", "..", "dir\\logo.png", ""]) expect((await upload({ files: [{ ...file, name }] })).status).toBe(400);
    expect((await upload({ files: [{ ...file, data: "not base64!" }] })).status).toBe(400);
    expect((await upload({ files: [] })).status).toBe(400);
    const big = await upload({ files: [{ ...file, data: "A".repeat((Math.floor(MAX_UPLOAD_BYTES / 3) + 1) * 4) }] });
    expect(big.status).toBe(400);
    expect(((await big.json()) as { error: string }).error).toContain(`the limit is ${MAX_UPLOAD_BYTES} bytes`);
    expect(ws.sent.some((m) => m.t === "call")).toBe(false);
  });

  test("upload_file forwards the file content to the browser", async () => {
    const ws = await connect(b("w", { kind: "identity", identity: "id1" }));
    const files = [{ name: "logo.png", mimeType: "image/png", data: `${"A".repeat(Math.floor(MAX_UPLOAD_BYTES / 3) * 4)}AA==` }]; // exactly the limit
    expect(base64Bytes(files[0]!.data)).toBe(MAX_UPLOAD_BYTES);
    let forwarded: unknown;
    const orig = ws.send.bind(ws);
    ws.send = (d: string) => {
      const m = JSON.parse(d) as { req?: { tool: string; args: unknown } };
      if (m.req?.tool === "upload_file") forwarded = m.req.args;
      orig(d);
    };
    answer(ws, "Uploaded logo.png.");
    expect(await (await call({ session, tool: "upload_file", args: { tabId: 1, ref: "ref_1", files } })).json()).toMatchObject({ ok: true, content: [{ type: "text", text: "Uploaded logo.png." }] });
    expect(forwarded).toEqual({ tabId: 1, ref: "ref_1", files });
  });

  test("session.id over 128 characters is 400", async () => {
    expect((await call({ session: { id: "x".repeat(129) }, tool: "navigate" })).status).toBe(400);
  });

  test("agent disconnect aborts the call on the extension", async () => {
    const ws = await connect(b("w", { kind: "identity", identity: "id1" }));
    const ac = new AbortController();
    const res = Promise.resolve(app.request(new Request("http://gw.test/browser/call", { method: "POST", signal: ac.signal, headers: { authorization: `Bearer ${agent}`, "content-type": "application/json" }, body: JSON.stringify({ session, tool: "navigate" }) })));
    await Bun.sleep(30);
    expect(ws.sent.some((m) => m.t === "call")).toBe(true);
    ac.abort();
    await Bun.sleep(30);
    expect(ws.sent.some((m) => m.t === "abort")).toBe(true);
    await res.catch(() => undefined);
  });

  async function tokenFor(identity: string): Promise<string> {
    const t = generateToken();
    await store.addAgentToken({ provider: "claude", identity, prefix: t.prefix, hash: t.hash, createdAt: "2026-11-04T00:00:00.000Z" });
    return t.token;
  }
  /** Identity and label the extension is sent for the next call. */
  function capture(ws: Ws): Array<{ identity: string; label: string }> {
    const seen: Array<{ identity: string; label: string }> = [];
    const orig = ws.send.bind(ws);
    ws.send = (d: string) => {
      const s = (JSON.parse(d) as { req?: { session: { identity: string; label: string } } }).req?.session;
      if (s) seen.push({ identity: s.identity, label: s.label });
      orig(d);
    };
    return seen;
  }

  test("pool binding: members a then b forward the same pool identity and label; identity binding keeps the real one", async () => {
    const tokB = await tokenFor("id2");
    const pool = await connect(b("p", { kind: "pool", pool: "main" }));
    const seenPool = capture(pool);
    const sess = { id: "abcdef123", label: "refactor" };
    answer(pool);
    await call({ session: sess, tool: "screenshot" });
    answer(pool);
    await call({ session: { ...sess, label: "refactor" }, tool: "screenshot" }, tokB);
    expect(seenPool).toEqual([{ identity: "pool:main", label: "refactor" }, { identity: "pool:main", label: "refactor" }]);

    const pin = await connect(b("i", { kind: "identity", identity: "id1" }));
    const seenPin = capture(pin);
    answer(pin);
    await call({ session: sess, tool: "screenshot", browser: "i" });
    expect(seenPin).toEqual([{ identity: "id1", label: "refactor" }]);
  });

  test("a non-member is refused a pool binding", async () => {
    const tokZ = await tokenFor("zzz");
    await connect(b("p", { kind: "pool", pool: "main" }));
    expect((await call({ session, tool: "screenshot", browser: "p" }, tokZ)).status).toBe(403);
    expect(await (await call({ session, tool: "screenshot" }, tokZ)).json()).toMatchObject({ ok: false, error: "no_browser" });
  });

  test("a pool name in two tool registries yields the deduped union of members", () => {
    const reg = (accounts: string[]): any => ({ version: 1, identities: [
      ...accounts.map((n) => ({ name: n, label: n, configDir: `/x/${n}` })),
      { name: "team-pool", label: "team-pool", configDir: "/x/p", swapPool: { accounts, active: accounts[0] } },
    ] });
    const claude = reg(["a", "shared"]);
    const codex = reg(["shared", "c"]);
    expect(browserPoolMembersAcross([claude, codex], "team-pool")).toEqual(["a", "shared", "c"]);
    expect(browserPoolMembersAcross([{ version: 1, identities: [] } as any, codex], "team-pool")).toEqual(["shared", "c"]);
    expect(browserPoolMembersAcross([claude, codex], "nope")).toBeUndefined();
  });

  test("a retired pool member is excluded: 403 when naming the pool browser, no_browser otherwise", async () => {
    const file: any = { version: 1, identities: [
      { name: "id1", label: "id1", configDir: "/x/id1" },
      { name: "id2", label: "id2", configDir: "/x/id2", retired: true },
      { name: "main", label: "main", configDir: "/x/main", swapPool: { accounts: ["id1", "id2"], active: "id1" } },
    ] };
    expect(browserPoolMemberNames(file, "main")).toEqual(["id1"]);
    expect(browserPoolMemberNames(file, "nope")).toBeUndefined();
    members = { main: browserPoolMemberNames(file, "main")! };
    const tokB = await tokenFor("id2");
    await connect(b("p", { kind: "pool", pool: "main" }));
    expect((await call({ session, tool: "screenshot", browser: "p" }, tokB)).status).toBe(403);
    expect(await (await call({ session, tool: "screenshot" }, tokB)).json()).toMatchObject({ ok: false, error: "no_browser" });
  });

  test("POST /browser/call refuses chunked bodies over CALL_MAX_BODY_BYTES with 413 and cancels early", async () => {
    const tok = await tokenFor("id1");
    const chunk = new Uint8Array(1024 * 1024);
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 32) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = await app.request("http://gw.test/browser/call", {
      method: "POST",
      headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(18);
  });
});

describe("chat scope", () => {
  const seen: Array<{ session: Record<string, unknown>; args: Record<string, unknown> }> = [];
  const hub = {
    connected: () => [b("w", { kind: "identity", identity: "id1" })],
    call: async (_n: string, req: { id: string; session: Record<string, unknown>; args: Record<string, unknown> }) => { seen.push(req); return { id: req.id, ok: true as const, content: [{ type: "text" as const, text: "ok" }] }; },
    abort: () => {}, revoke: () => {}, extensionVersion: () => undefined,
  };
  const caller = createBrowserCaller({ store: new MemoryGatewayStore(), now: () => new Date(), hub } as never);
  const body = (id: string, tool: string, args: Record<string, unknown>) => ({ session: { id, identity: "x", label: "L" }, tool, args });

  test("two chat principals may both hold the same tab", async () => {
    seen.length = 0;
    const a = await caller({ provider: "claude", identity: "id1" }, body("chat:a", "read_page", { tabId: 7 }), undefined, { binding: "w", color: "red", linked: new Set([7]) });
    const c = await caller({ provider: "claude", identity: "id1" }, body("chat:c", "read_page", { tabId: 7 }), undefined, { binding: "w", color: "blue", linked: new Set([7, 8]) });
    expect(a.body).toMatchObject({ ok: true });
    expect(c.body).toMatchObject({ ok: true });
    expect(seen.map((s) => s.session.color)).toEqual(["red", "blue"]);
  });

  test("a scope on a binding that is not connected is no_browser, and a bad tabId is forbidden_tab", async () => {
    seen.length = 0;
    expect((await caller({ provider: "claude", identity: "id1" }, body("chat:a", "tabs_context", {}), undefined, { binding: "gone", color: "red", linked: new Set() })).body).toMatchObject({ ok: false, error: "no_browser" });
    for (const tabId of [9, "7", null, 7.5]) {
      expect((await caller({ provider: "claude", identity: "id1" }, body("chat:a", "read_page", { tabId }), undefined, { binding: "w", color: "red", linked: new Set([7]) })).body).toMatchObject({ ok: false, error: "forbidden_tab" });
    }
    expect((await caller({ provider: "claude", identity: "id1" }, body("chat:a", "tabs_create", { groupId: 3 }), undefined, { binding: "w", color: "red", linked: new Set([7]) })).body).toMatchObject({ ok: false, error: "forbidden_tab" });
    expect(seen).toHaveLength(0);
  });

  test("list_browsers under a scope shows only the scoped binding", async () => {
    const out = await caller({ provider: "claude", identity: "id1" }, body("chat:a", "list_browsers", {}), undefined, { binding: "w", color: "red", linked: new Set() });
    expect(JSON.stringify(out.body)).toContain('\\"name\\":\\"w\\"');
  });

  test("an external exclusive group is unaffected: no colour, no chat flag, the identity as before", async () => {
    seen.length = 0;
    const out = await caller({ provider: "claude", identity: "id1" }, body("s1", "read_page", { tabId: 9 }));
    expect(out.body).toMatchObject({ ok: true });
    expect(seen[0]?.session).toEqual({ id: "s1", identity: "id1", label: "L" });
    expect((await caller({ provider: "claude", identity: "id1" }, body("chat:s1", "read_page", { tabId: 9 }))).status).toBe(400);
  });
});
