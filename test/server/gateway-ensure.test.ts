import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type ConsoleAppDeps } from "../../src/server/app.ts";
import { GatewayAppsEnsurer, geminiCandidates, type EnsureDeps, type ProviderCandidates } from "../../src/server/gateway-ensure.ts";
import { GeminiLoginManager } from "../../src/server/gemini-login.ts";
import { HttpError } from "../../src/server/types.ts";

const ADMIN = { url: "http://admin.example.test", token: "admin-token-SYNTHETIC_FIXTURE" };

interface StoredApp {
  name: string;
  owner: string;
  namespace: string;
  provider: string;
  style: string;
  target: { kind: "pin"; identity: string } | { kind: "pool" };
  state: "active" | "revoked";
}

const existingApp = (over: Partial<StoredApp> & Pick<StoredApp, "name" | "provider" | "target">): StoredApp => ({ owner: "owner-a", namespace: "agents", style: "gemini", state: "active", ...over });

let dir: string;
let secretsPath: string;
let apps: StoredApp[];
let puts: string[];
let kube: string[];
let minted: string[];
let logs: string[];

function fakeFetch(): typeof fetch {
  return (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (url.pathname === "/apps" && method === "GET") return reply(200, { apps });
    const put = /^\/apps\/([^/]+)$/.exec(url.pathname);
    if (put && method === "PUT") {
      const body = JSON.parse(String(init?.body)) as Omit<StoredApp, "name" | "state">;
      const name = put[1]!;
      puts.push(name);
      const have = apps.find((a) => a.name === name);
      if (!have) apps.push({ ...body, name, state: "active" });
      return reply(have ? 200 : 201, { name });
    }
    const tok = /^\/apps\/([^/]+)\/tokens$/.exec(url.pathname);
    if (tok && method === "POST") {
      const token = `gw_${tok[1]}_SYNTHETIC_FIXTURE`;
      minted.push(token);
      return reply(201, { app: tok[1], token, prefix: "gw_x", previousTokensExpireAt: "2026-11-30T00:00:00.000Z" });
    }
    if (tok === null && /^\/apps\/[^/]+$/.test(url.pathname) && method === "GET") {
      const a = apps.find((x) => x.name === url.pathname.slice(6));
      return a ? reply(200, a) : reply(404, { error: "no such app" });
    }
    return reply(404, { error: "unexpected" });
  }) as unknown as typeof fetch;
}

function ensurer(candidates: Record<string, ProviderCandidates>, over: Partial<EnsureDeps> = {}): GatewayAppsEnsurer {
  return new GatewayAppsEnsurer({
    admin: ADMIN,
    secretsPath,
    fetch: fakeFetch(),
    codexHomesPath: join(dir, "codex-homes.json"),
    kubectl: async (_args, stdin) => (kube.push(stdin), { code: 0, stderr: "" }),
    candidates: async (p) => candidates[p] ?? { pins: [], pool: false },
    log: (l) => logs.push(l),
    now: () => 1_700_000_000_000,
    ...over,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ais-ensure-"));
  secretsPath = join(dir, "secrets");
  writeFileSync(secretsPath, "AIS_GATEWAY_PROXY_URL=http://proxy.example.test\n", { mode: 0o600 });
  apps = [existingApp({ name: "unrelated", provider: "claude", style: "anthropic", target: { kind: "pool" } })];
  puts = [];
  kube = [];
  minted = [];
  logs = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("ensureGatewayApps", () => {
  test("creates the gemini pool app and the gemini pin app when missing, and delivers their tokens", async () => {
    const r = await ensurer({ gemini: { pins: ["alice"], pool: true } }).run();
    expect(r.created).toEqual([
      { name: "agents-gemini", provider: "gemini", target: { kind: "pool" } },
      { name: "t3-gemini-alice", provider: "gemini", target: { kind: "pin", identity: "alice" } },
    ]);
    expect(r.failed).toEqual([]);
    const made = apps.filter((a) => a.provider === "gemini");
    expect(made.map((a) => [a.name, a.style, a.namespace, a.owner])).toEqual([
      ["agents-gemini", "gemini", "agents", "owner-a"],
      ["t3-gemini-alice", "gemini", "agents", "owner-a"],
    ]);
    // Delivery as the CLI does: kube Secret per app, and the secrets file key.
    expect(kube).toHaveLength(2);
    expect(kube[0]).toContain("ais-gateway-agents-gemini");
    const file = readFileSync(secretsPath, "utf8");
    expect(file).toContain("gw_agents-gemini_SYNTHETIC_FIXTURE");
    expect(file).toContain("gw_t3-gemini-alice_SYNTHETIC_FIXTURE");
  });

  test("does nothing when apps with the same targets exist under other names", async () => {
    apps.push(
      existingApp({ name: "my-own-pool", provider: "gemini", target: { kind: "pool" } }),
      existingApp({ name: "custom-pin", provider: "gemini", target: { kind: "pin", identity: "alice" } }),
    );
    const r = await ensurer({ gemini: { pins: ["alice"], pool: true } }).run();
    expect(r.created).toEqual([]);
    expect(r.existing.map((e) => e.name).sort()).toEqual(["custom-pin", "my-own-pool"]);
    expect(puts).toEqual([]);
    expect(minted).toEqual([]);
  });

  test("a revoked app does not count: the target gets a new app", async () => {
    apps.push(existingApp({ name: "old-pin", provider: "gemini", state: "revoked", target: { kind: "pin", identity: "alice" } }));
    const r = await ensurer({ gemini: { pins: ["alice"], pool: false } }).run();
    expect(r.created.map((c) => c.name)).toEqual(["t3-gemini-alice"]);
  });

  test("skips an identity that is not in the candidate list (retired, blocked, deleted, pool-only)", async () => {
    // The default source (defaultCandidates) filters those; here the source drops them, so no app is made for them.
    const r = await ensurer({ gemini: { pins: ["alice"], pool: true } }).run({ provider: "gemini", identity: "alice" });
    expect(r.created.map((c) => c.name)).toContain("t3-gemini-alice");
    expect(r.created.map((c) => c.name)).not.toContain("t3-gemini-retired");
    const none = await ensurer({ gemini: { pins: [], pool: false } }).run();
    expect(none.created).toEqual([]);
  });

  test("the default gemini source skips retired, blocked, deleted and pool-only names", async () => {
    const root = join(dir, "members");
    const reg = join(dir, "reg.json");
    const entry = (name: string, extra: Record<string, unknown> = {}) => ({ name, label: name, configDir: join(dir, name), ...extra });
    writeFileSync(reg, JSON.stringify({ version: 1, identities: [entry("alice"), entry("retired1", { retired: true }), entry("blocked1"), entry("pool1", { swapPool: { accounts: ["alice"] } })] }));
    const grant = JSON.stringify({ accessToken: "at-SYNTHETIC_FIXTURE", refreshToken: "rt-SYNTHETIC_FIXTURE", expiresAt: Date.now() + 3_600_000, projectId: "proj-synthetic", mintedAt: Date.parse("2026-11-01T00:00:00.000Z") });
    for (const name of ["alice", "retired1", "blocked1", "pool1", "deleted1"]) {
      mkdirSync(join(root, "gemini", name), { recursive: true });
      writeFileSync(join(root, "gemini", name, "antigravity.json"), grant);
    }
    writeFileSync(join(root, "gemini", "blocked1", "login-blocked.json"), JSON.stringify({ at: "2026-11-29T00:00:00.000Z", code: "tos_violation", suspended: false }));
    expect(await geminiCandidates(root, [reg])).toEqual({ pins: ["alice"], pool: true });
  });

  test("is idempotent: a second run creates nothing", async () => {
    const e = ensurer({ gemini: { pins: ["alice"], pool: true }, codex: { pins: ["bob"], pool: false } });
    const first = await e.run();
    expect(first.created).toHaveLength(3);
    const second = await e.run();
    expect(second.created).toEqual([]);
    expect(second.existing).toHaveLength(3);
    expect(puts).toHaveLength(3);
    expect(minted).toHaveLength(3);
  });

  test("a replica that loses the race neither duplicates the app nor mints a token", async () => {
    const racing = fakeFetch();
    const racer = ((input: unknown, init?: RequestInit) => {
      // The other replica creates the app just before this PUT.
      if ((init?.method ?? "GET") === "PUT" && !apps.some((a) => a.name === "agents-gemini")) apps.push(existingApp({ name: "agents-gemini", provider: "gemini", target: { kind: "pool" } }));
      return racing(input as never, init);
    }) as unknown as typeof fetch;
    const r = await ensurer({ gemini: { pins: [], pool: true } }, { fetch: racer }).run();
    expect(r.created).toEqual([]);
    expect(r.existing.map((e) => e.name)).toEqual(["agents-gemini"]);
    expect(minted).toEqual([]);
    expect(apps.filter((a) => a.provider === "gemini")).toHaveLength(1);
  });

  test("a name used by an app with another target is a failure, never a change", async () => {
    apps.push(existingApp({ name: "agents-gemini", provider: "gemini", target: { kind: "pin", identity: "someone" } }));
    const r = await ensurer({ gemini: { pins: [], pool: true } }).run();
    expect(r.created).toEqual([]);
    expect(r.failed[0]!.reason).toContain("already used");
    expect(puts).toEqual([]);
  });

  test("tokens never appear in the result, the log or the failure text", async () => {
    const failing = ensurer({ gemini: { pins: ["alice"], pool: true } }, { kubectl: async (_a, stdin) => ({ code: 1, stderr: `denied ${(JSON.parse(stdin) as { stringData: { AIS_GATEWAY_TOKEN: string } }).stringData.AIS_GATEWAY_TOKEN}` }) });
    const r = await failing.run();
    const all = JSON.stringify(r) + logs.join("\n") + JSON.stringify(failing.status());
    expect(all).not.toContain("SYNTHETIC_FIXTURE");
    expect(r.failed.length).toBeGreaterThan(0);
    expect(failing.status().pendingDelivery.length).toBe(2);
    // The next run rotates and delivers the pending apps.
    const heal = ensurer({ gemini: { pins: ["alice"], pool: true } });
    expect((await heal.run()).failed).toEqual([]);
  });

  test("a pending delivery is retried by the next run of the same ensurer", async () => {
    let ok = false;
    const e = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: async (_a, stdin) => (ok ? (kube.push(stdin), { code: 0, stderr: "" }) : { code: 1, stderr: "no access" }) });
    expect((await e.run()).failed).toHaveLength(1);
    expect(e.status().pendingDelivery).toEqual(["agents-gemini"]);
    ok = true;
    const next = await e.run();
    expect(next.failed).toEqual([]);
    expect(e.status().pendingDelivery).toEqual([]);
    expect(kube).toHaveLength(1);
  });

  test("logs each created app by name, provider and target", async () => {
    await ensurer({ gemini: { pins: ["alice"], pool: false } }).run();
    expect(logs.some((l) => l.includes("created t3-gemini-alice") && l.includes("gemini") && l.includes("pin alice"))).toBe(true);
  });

  test("an unreachable gateway is reported, not swallowed", async () => {
    const e = ensurer({ gemini: { pins: ["alice"], pool: false } }, { fetch: (async () => { throw new Error("connect refused"); }) as unknown as typeof fetch });
    const r = await e.run();
    expect(r.failed[0]!.reason).toContain("unreachable");
    expect(e.status().error).toContain("could not be ensured");
  });

  test("no admin configuration fails with 503", async () => {
    const e = new GatewayAppsEnsurer({ secretsPath: join(dir, "none"), candidates: async () => ({ pins: [], pool: false }), log: (l) => logs.push(l) });
    const saved = [process.env.AIS_GATEWAY_ADMIN_URL, process.env.AIS_GATEWAY_ADMIN_TOKEN];
    delete process.env.AIS_GATEWAY_ADMIN_URL;
    delete process.env.AIS_GATEWAY_ADMIN_TOKEN;
    try {
      await expect(e.run()).rejects.toBeInstanceOf(HttpError);
    } finally {
      if (saved[0] !== undefined) process.env.AIS_GATEWAY_ADMIN_URL = saved[0];
      if (saved[1] !== undefined) process.env.AIS_GATEWAY_ADMIN_TOKEN = saved[1];
    }
  });
});

describe("triggers", () => {
  const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
  const headers = { Host: "127.0.0.1:47129" };
  const mutating = { ...headers, "X-AIS-Console": "1", "content-type": "application/json" };
  const appWith = (extra: Partial<ConsoleAppDeps>) => createApp({ ...base, ...extra });

  test("POST /api/gateway/apps/ensure answers created and existing apps, with no token, and needs the console header", async () => {
    const app = appWith({ gatewayEnsure: ensurer({ gemini: { pins: ["alice"], pool: true } }) });
    expect((await app.request("/api/gateway/apps/ensure", { method: "POST", headers })).status).toBe(403);
    const res = await app.request("/api/gateway/apps/ensure", { method: "POST", headers: mutating, body: "{}" });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("SYNTHETIC_FIXTURE");
    const body = JSON.parse(text) as { created: unknown[]; existing: unknown[] };
    expect(body.created).toHaveLength(2);
    const again = (await (await app.request("/api/gateway/apps/ensure", { method: "POST", headers: mutating, body: "{}" })).json()) as { created: unknown[]; existing: unknown[] };
    expect(again.created).toEqual([]);
    expect(again.existing).toHaveLength(2);
  });

  test("the route answers 503 when the feature is not running", async () => {
    expect((await appWith({}).request("/api/gateway/apps/ensure", { method: "POST", headers: mutating, body: "{}" })).status).toBe(503);
  });

  test("adding a pool member triggers the ensure for that tool", async () => {
    const seen: unknown[] = [];
    const app = appWith({
      gatewayPoolMemberAdd: (async () => ({ ok: true })) as never,
      gatewayEnsure: { run: async () => ({ at: "", created: [], existing: [], failed: [] }), status: () => ({ pendingDelivery: [] }), trigger: (scope) => void seen.push(scope) },
    });
    expect((await app.request("/api/gateway/pools/claude/agent-pool/members/alice", { method: "PUT", headers: mutating })).status).toBe(200);
    expect(seen).toEqual([{ provider: "claude" }]);
  });

  test("a failed run shows on the apps list as ensureError", async () => {
    const e = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: async () => ({ code: 1, stderr: "no access" }) });
    await e.run();
    const app = appWith({ gatewayEnsure: e, gatewayApps: { list: async () => ({ configured: true, apps: [], defaultReservePercent: 100 }) } });
    const body = (await (await app.request("/api/gateway/apps", { headers })).json()) as { ensureError?: string };
    expect(body.ensureError).toContain("could not be ensured");
    expect(JSON.stringify(body)).not.toContain("SYNTHETIC_FIXTURE");
  });

  test("a completed Google One AI sign-in calls the trigger for that provider and identity", async () => {
    const root = join(dir, "members");
    const signedIn: Array<[string, string]> = [];
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
    const m = new GeminiLoginManager({
      now: () => 1_700_000_000_000,
      root,
      loadClient: async () => ({ clientId: "id-SYNTHETIC_FIXTURE", clientSecret: "secret-SYNTHETIC_FIXTURE" }),
      excluded: async () => false,
      resolveIdentity: async (n) => n,
      persist: async () => ({ ok: true, note: "" }),
      onSignedIn: (p, i) => void signedIn.push([p, i]),
      fetchImpl: async (url: string) => {
        if (url.startsWith("https://oauth2.googleapis.com/token")) return json(200, { access_token: "at-SYNTHETIC_FIXTURE", refresh_token: "rt-SYNTHETIC_FIXTURE", expires_in: 3600 });
        if (url.includes("loadCodeAssist")) return json(200, { cloudaicompanionProject: "proj-synthetic", currentTier: { id: "standard-tier", name: "Standard" } });
        return json(200, { email: "user@example.com" });
      },
    });
    const f = await m.start("alice");
    const done = await m.submit(f.flowId, "code-SYNTHETIC_FIXTURE");
    expect(done.status).toBe("completed");
    expect(signedIn).toEqual([["gemini", "alice"]]);
  });
});
