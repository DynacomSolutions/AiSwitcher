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
const REGISTRY: Record<string, string[]> = { claude: ["old", "dyn"], codex: ["dyn"], kimi: ["dyn"] };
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

  test("a mint with no provider (an older CLI) is a claude token", async () => {
    const m = await mint("old");
    expect(m.body).toMatchObject({ provider: "claude", identity: "old" });
    expect(await authAgentToken(store, m.body.token!)).toEqual({ provider: "claude", identity: "old" });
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
  /** A token stored before the provider column: the migration default labels it claude. */
  async function storedOldToken(identity: string): Promise<string> {
    const t = generateToken();
    await store.addAgentToken({ provider: "claude", identity, prefix: t.prefix, hash: t.hash, createdAt: "2026-11-04T00:00:00.000Z" });
    return t.token;
  }

  test("an old token is a claude token: it keeps its old bindings and reaches no other provider's binding", async () => {
    const old = await storedOldToken("dyn");
    expect(await authAgentToken(store, old)).toEqual({ provider: "claude", identity: "dyn" });
    // A binding with no provider serves it, as before.
    const legacy = await bind("chrome-legacy", { kind: "identity", identity: "dyn" });
    const claudeOnly = await bind("chrome-claude", { kind: "identity", identity: "dyn", provider: "claude" });
    const codexOnly = await bind("chrome-codex", { kind: "identity", identity: "dyn", provider: "codex" });
    const stops = [answerAll(legacy.ws), answerAll(claudeOnly.ws), answerAll(codexOnly.ws)];
    const res = await proxy.request("http://gw.test/browser/call", { method: "POST", headers: { authorization: `Bearer ${old}`, "content-type": "application/json" }, body: JSON.stringify({ session: { id: "s" }, tool: "list_browsers" }) });
    const names = (JSON.parse(((await res.json()) as { content: Array<{ text: string }> }).content[0]!.text) as Array<{ name: string }>).map((b) => b.name).sort();
    // Never the codex-only browser.
    expect(names).toEqual(["chrome-claude", "chrome-legacy"]);
    for (const s of stops) s();
  });

  test("a binding with no provider still serves the new tokens of its identity, as before; a mint of the old kind revokes the old token", async () => {
    const old = await storedOldToken("old");
    const legacy = await bind("chrome-legacy", { kind: "identity", identity: "old" });
    const stop = answerAll(legacy.ws);
    expect(await tabs(old)).toBe("ok: done");
    const again = (await mint("old")).body.token!;
    expect(await authAgentToken(store, old)).toBeUndefined();
    expect(await tabs(again)).toBe("ok: done");
    stop();
  });
});
