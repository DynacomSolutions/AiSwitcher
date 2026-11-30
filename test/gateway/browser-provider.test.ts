import { beforeEach, describe, expect, test } from "bun:test";
import type { BrowserBinding } from "../../src/browser/types.ts";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { createGatewayApp } from "../../src/gateway/app.ts";
import { authAgentToken } from "../../src/gateway/browser/auth.ts";
import { BrowserHub, type HubSocket } from "../../src/gateway/browser/hub.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";

// Browser agent tokens and bindings are per (provider, identity): the same name under two providers is two identities.

const ADMIN = "adm-test-value-0001-0123456789abcdef";
/** Identity names per provider registry. `dyn` exists under codex and kimi, `old` only under claude. */
const REGISTRY: Record<string, string[]> = { claude: ["old", "dyn"], codex: ["dyn", "other"], kimi: ["dyn"] };
/** Pool members per provider registry. */
const POOLS: Record<string, Record<string, string[]>> = { claude: { team: ["dyn"] }, codex: { team: ["other"] }, kimi: {} };

class Ws implements HubSocket {
  sent: Array<{ t: string; req?: { id: string } }> = [];
  send(d: string) { this.sent.push(JSON.parse(d)); }
  close() {}
}

let store: MemoryGatewayStore;
let hub: BrowserHub;
let admin: ReturnType<typeof createAdminApp>;
let proxy: ReturnType<typeof createGatewayApp>;

const browserIdentityExists = async (n: string, provider?: string): Promise<string | undefined> =>
  (provider === undefined ? Object.values(REGISTRY).flat() : REGISTRY[provider] ?? []).includes(n) ? n : undefined;
const browserPoolMembers = async (pool: string, provider?: string): Promise<string[] | undefined> => {
  if (provider !== undefined) return POOLS[provider]?.[pool];
  const all = Object.values(POOLS).flatMap((p) => p[pool] ?? []);
  return Object.values(POOLS).some((p) => pool in p) ? all : undefined;
};

const adm = (path: string, init: RequestInit = {}) =>
  admin.request(`http://admin.test${path}`, { ...init, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" } });
const mint = async (identity: string, provider?: string) => {
  const res = await adm(`/browser/agents/${identity}/tokens`, { method: "POST", ...(provider ? { body: JSON.stringify({ provider }) } : {}) });
  return { status: res.status, body: (await res.json()) as { token?: string; provider?: string; identity?: string; error?: string } };
};
const revoke = (identity: string, provider?: string) => adm(`/browser/agents/${identity}/tokens${provider ? `?provider=${provider}` : ""}`, { method: "DELETE" });

/** Pairs a browser, approves it with `target`, and connects its socket. */
async function bind(name: string, target: unknown): Promise<{ status: number; ws: Ws; binding?: BrowserBinding }> {
  const pair = await proxy.request("http://gw.test/browser/pair", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": name }, body: JSON.stringify({ profileLabel: name }) });
  const { code } = (await pair.json()) as { code: string };
  const res = await adm(`/browser/pairings/${code}/approve`, { method: "POST", body: JSON.stringify({ target, name }) });
  const ws = new Ws();
  const binding = res.status === 200 ? ((await res.json()) as { binding: BrowserBinding }).binding : undefined;
  if (binding) {
    hub.open(ws);
    hub.attach(ws, binding);
  }
  return { status: res.status, ws, binding };
}

/** Answers calls on a socket until stopped. */
function answerAll(ws: Ws): () => void {
  const timer = setInterval(() => {
    for (const m of ws.sent.splice(0)) {
      if (m.req) void hub.message(ws, JSON.stringify({ t: "result", result: { id: m.req.id, ok: true, content: [{ type: "text", text: "done" }] } }));
    }
  }, 2);
  return () => clearInterval(timer);
}

/** The text of a `tabs_context` call, or the error text (401 for a token that is not valid). */
async function tabs(token: string): Promise<string> {
  const res = await proxy.request("http://gw.test/browser/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-ais-session-id": "s1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tabs_context", arguments: {} } }),
  });
  if (res.status === 401) return "error: 401";
  const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return `${body.result.isError ? "error" : "ok"}: ${body.result.content[0]!.text}`;
}

beforeEach(() => {
  store = new MemoryGatewayStore();
  hub = new BrowserHub({ authToken: async () => undefined });
  const common = { store, now: () => new Date(), browserIdentityExists, browserPoolMembers, browserHub: hub };
  proxy = createGatewayApp({ ...common } as never);
  admin = createAdminApp({ ...common, adminToken: ADMIN });
});

describe("agent tokens per (provider, identity)", () => {
  test("the same name under two providers gets two tokens, and the answer names both parts", async () => {
    const codex = await mint("dyn", "codex");
    const kimi = await mint("dyn", "kimi");
    expect(codex.body).toMatchObject({ provider: "codex", identity: "dyn" });
    expect(kimi.body).toMatchObject({ provider: "kimi", identity: "dyn" });
    expect(codex.body.token).not.toBe(kimi.body.token);
    expect(await authAgentToken(store, codex.body.token!)).toEqual({ provider: "codex", identity: "dyn" });
    expect(await authAgentToken(store, kimi.body.token!)).toEqual({ provider: "kimi", identity: "dyn" });
  });

  test("a new mint replaces the token of its own provider only", async () => {
    const codex1 = await mint("dyn", "codex");
    const kimi = await mint("dyn", "kimi");
    const codex2 = await mint("dyn", "codex");
    expect(await authAgentToken(store, codex1.body.token!)).toBeUndefined();
    expect(await authAgentToken(store, codex2.body.token!)).toEqual({ provider: "codex", identity: "dyn" });
    expect(await authAgentToken(store, kimi.body.token!)).toEqual({ provider: "kimi", identity: "dyn" });
  });

  test("revoking one provider leaves the other working; no provider revokes all", async () => {
    const codex = await mint("dyn", "codex");
    const kimi = await mint("dyn", "kimi");
    const res = await revoke("dyn", "codex");
    expect(await res.json()).toEqual({ provider: "codex", identity: "dyn", revoked: true });
    expect(await authAgentToken(store, codex.body.token!)).toBeUndefined();
    expect(await authAgentToken(store, kimi.body.token!)).toBeDefined();
    const codex2 = await mint("dyn", "codex");
    expect((await revoke("dyn")).status).toBe(200);
    expect(await authAgentToken(store, codex2.body.token!)).toBeUndefined();
    expect(await authAgentToken(store, kimi.body.token!)).toBeUndefined();
  });

  test("the identity must exist in the registry of the provider asked for", async () => {
    expect((await mint("old", "codex")).status).toBe(404);
    expect((await mint("old", "claude")).status).toBe(200);
    expect((await mint("dyn", "nope")).status).toBe(400);
    expect((await revoke("dyn", "nope")).status).toBe(400);
  });

  test("a mint with no provider (an older CLI) makes a token with no provider and revokes every token of the identity, as before providers", async () => {
    const codex = (await mint("dyn", "codex")).body.token!;
    const claude = (await mint("dyn", "claude")).body.token!;
    const m = await mint("dyn");
    expect(m.body).toEqual({ token: expect.any(String), identity: "dyn" });
    expect(await authAgentToken(store, m.body.token!)).toEqual({ identity: "dyn" });
    expect(await authAgentToken(store, codex)).toBeUndefined();
    expect(await authAgentToken(store, claude)).toBeUndefined();
    // The next mint with no provider replaces it.
    const again = (await mint("dyn")).body.token!;
    expect(await authAgentToken(store, m.body.token!)).toBeUndefined();
    expect(await authAgentToken(store, again)).toEqual({ identity: "dyn" });
  });
});

describe("bindings per (provider, identity)", () => {
  test("an approval with a provider is stored with it, and the name must exist under that provider", async () => {
    const ok = await bind("b-codex", { kind: "identity", identity: "dyn", provider: "codex" });
    expect(ok.binding?.target).toEqual({ kind: "identity", identity: "dyn", provider: "codex" });
    expect((await bind("b-bad", { kind: "identity", identity: "old", provider: "codex" })).status).toBe(400);
    expect((await bind("b-bad2", { kind: "identity", identity: "dyn", provider: "nope" })).status).toBe(400);
    expect((await bind("b-pool", { kind: "pool", pool: "team", provider: "kimi" })).status).toBe(400);
    expect((await bind("b-pool2", { kind: "pool", pool: "team", provider: "claude" })).binding?.target).toEqual({ kind: "pool", pool: "team", provider: "claude" });
  });

  test("two providers with the same identity name reach their own browser only", async () => {
    const codexBrowser = await bind("chrome-codex", { kind: "identity", identity: "dyn", provider: "codex" });
    const kimiBrowser = await bind("chrome-kimi", { kind: "identity", identity: "dyn", provider: "kimi" });
    const codex = (await mint("dyn", "codex")).body.token!;
    const kimi = (await mint("dyn", "kimi")).body.token!;
    const stops = [answerAll(codexBrowser.ws), answerAll(kimiBrowser.ws)];
    const listed = async (t: string) => {
      const res = await proxy.request("http://gw.test/browser/call", { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: JSON.stringify({ session: { id: "s" }, tool: "list_browsers" }) });
      const body = (await res.json()) as { content: Array<{ text: string }> };
      return (JSON.parse(body.content[0]!.text) as Array<{ name: string }>).map((b) => b.name);
    };
    expect(await listed(codex)).toEqual(["chrome-codex"]);
    expect(await listed(kimi)).toEqual(["chrome-kimi"]);
    expect(await tabs(codex)).toBe("ok: done");
    expect(await tabs(kimi)).toBe("ok: done");
    // Revoking the codex token leaves the kimi token and both bindings in place.
    await revoke("dyn", "codex");
    expect(await tabs(codex)).toContain("error");
    expect(await tabs(kimi)).toBe("ok: done");
    for (const s of stops) s();
  });

  test("a pool binding with a provider reads the members of that provider's registry", async () => {
    const browser = await bind("chrome-pool", { kind: "pool", pool: "team", provider: "codex" });
    // `dyn` is a member of the claude pool `team`, not of the codex one (`other` is).
    const claude = (await mint("dyn", "claude")).body.token!;
    const stop = answerAll(browser.ws);
    expect(await tabs(claude)).toStartWith("error: no_browser");
    stop();
  });
});

describe("tokens and bindings from before providers", () => {
  /** A token stored before the provider column: the old CLI wrote it into the folders of every provider, so it has no provider. */
  async function storedOldToken(identity: string): Promise<string> {
    const t = generateToken();
    await store.addAgentToken({ identity, prefix: t.prefix, hash: t.hash, createdAt: "2026-11-04T00:00:00.000Z" });
    return t.token;
  }
  const listed = async (t: string): Promise<string[]> => {
    const res = await proxy.request("http://gw.test/browser/call", { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: JSON.stringify({ session: { id: "s" }, tool: "list_browsers" }) });
    const body = (await res.json()) as { content: Array<{ text: string }> };
    return (JSON.parse(body.content[0]!.text) as Array<{ name: string }>).map((b) => b.name).sort();
  };

  test("an old token has no provider: it serves bindings with no provider and is refused by every provider-scoped binding", async () => {
    const old = await storedOldToken("dyn");
    expect(await authAgentToken(store, old)).toEqual({ identity: "dyn" });
    const legacy = await bind("chrome-legacy", { kind: "identity", identity: "dyn" });
    const claudeOnly = await bind("chrome-claude", { kind: "identity", identity: "dyn", provider: "claude" });
    const codexOnly = await bind("chrome-codex", { kind: "identity", identity: "dyn", provider: "codex" });
    const stops = [answerAll(legacy.ws), answerAll(claudeOnly.ws), answerAll(codexOnly.ws)];
    // Only the binding with no provider: never the claude-scoped one, and never the codex-scoped one.
    expect(await listed(old)).toEqual(["chrome-legacy"]);
    expect(await tabs(old)).toBe("ok: done");
    for (const s of stops) s();
  });

  test("a provider-scoped binding refuses an old token; a new codex token fails a claude-scoped binding", async () => {
    const old = await storedOldToken("dyn");
    const claudeOnly = await bind("chrome-claude", { kind: "identity", identity: "dyn", provider: "claude" });
    const stop = answerAll(claudeOnly.ws);
    const refused = await tabs(old);
    expect(refused).toStartWith("error: no_browser");
    // The answer names the cause and the command that fixes it.
    expect(refused).toContain("no provider");
    expect(refused).toContain("ais browser agent-token dyn --tool=claude");
    const codex = (await mint("dyn", "codex")).body.token!;
    expect(await tabs(codex)).toStartWith("error: no_browser");
    expect(await tabs(codex)).not.toContain("no provider");
    // The claude token of the same name reaches it.
    const claude = (await mint("dyn", "claude")).body.token!;
    expect(await tabs(claude)).toBe("ok: done");
    stop();
  });

  test("an old token passes the pool check with the union of all registries (a Codex pool launch before the rollout)", async () => {
    // `other` is a member of the codex pool `team` only. A launch of that pool sends X-AIS-Pool with the old token.
    const old = await storedOldToken("other");
    const browser = await bind("chrome-team", { kind: "pool", pool: "team" });
    const stop = answerAll(browser.ws);
    const withPool = async (t: string) => {
      const res = await proxy.request("http://gw.test/browser/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${t}`, "x-ais-session-id": "s1", "x-ais-pool": "team" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tabs_context", arguments: {} } }),
      });
      const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      return `${body.result.isError ? "error" : "ok"}: ${body.result.content[0]!.text}`;
    };
    expect(await withPool(old)).toBe("ok: done");
    // A token with a provider reads only the pool of its own registry: the codex token of `dyn` is not in the codex pool `team`.
    expect(await withPool((await mint("dyn", "codex")).body.token!)).toContain("forbidden");
    expect(await withPool((await mint("dyn", "claude")).body.token!)).toBe("ok: done");
    stop();
  });

  test("a mint with no provider gives a token with no provider that passes the Codex pool check", async () => {
    // `other` is a member of the codex pool `team` only. The old CLI writes this token into the Codex folder.
    const token = (await mint("other")).body.token!;
    const browser = await bind("chrome-team", { kind: "pool", pool: "team" });
    const stop = answerAll(browser.ws);
    const res = await proxy.request("http://gw.test/browser/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-ais-session-id": "s1", "x-ais-pool": "team" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tabs_context", arguments: {} } }),
    });
    const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(body.result.isError).toBeUndefined();
    expect(body.result.content[0]!.text).toBe("done");
    stop();
  });

  test("a mint with a provider never touches an old token; a revoke with no provider does", async () => {
    const old = await storedOldToken("dyn");
    const codex = (await mint("dyn", "codex")).body.token!;
    expect(await authAgentToken(store, old)).toEqual({ identity: "dyn" });
    await revoke("dyn", "codex");
    expect(await authAgentToken(store, old)).toEqual({ identity: "dyn" });
    await revoke("dyn");
    expect(await authAgentToken(store, old)).toBeUndefined();
    expect(await authAgentToken(store, codex)).toBeUndefined();
  });

  test("the unscoped revoke ends the old token only and leaves the tokens of every provider", async () => {
    const old = await storedOldToken("dyn");
    const codex = (await mint("dyn", "codex")).body.token!;
    const kimi = (await mint("dyn", "kimi")).body.token!;
    const res = await adm("/browser/agents/dyn/tokens/unscoped", { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ identity: "dyn", revoked: true, unscoped: true });
    expect(await authAgentToken(store, old)).toBeUndefined();
    expect(await authAgentToken(store, codex)).toEqual({ provider: "codex", identity: "dyn" });
    expect(await authAgentToken(store, kimi)).toEqual({ provider: "kimi", identity: "dyn" });
  });
});
