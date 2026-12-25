import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type ConsoleAppDeps } from "../../src/server/app.ts";
import { recordLoginRevoked } from "../../src/identities/gateway-revoked.ts";
import { refreshFingerprint } from "../../src/identities/gateway-routed.ts";
import { writeGeminiRevoked } from "../../src/identities/gemini-grant.ts";
import { EMPTY_APP_GRACE_MS, ENSURE_PROVIDERS, GatewayAppsEnsurer, RETRY_MAX_MS, RETRY_MIN_MS, defaultCandidates, geminiCandidates, type EnsureDeps, type ProviderCandidates } from "../../src/server/gateway-ensure.ts";
import { writeSubqKey } from "../../src/identities/subq-key.ts";
import { bedrockKeyContent, bedrockKeyPath } from "../../src/identities/bedrock-key.ts";
import { grokbuildKeyContent, grokbuildKeyPath } from "../../src/identities/grokbuild-key.ts";
import { GATEWAY_PROVIDERS } from "../../src/gateway/types.ts";
import { GeminiLoginManager } from "../../src/server/gemini-login.ts";
import { HttpError } from "../../src/server/types.ts";

const ADMIN = { url: "http://admin.example.test", token: "admin-token-SYNTHETIC_FIXTURE" };

interface StoredApp {
  name: string;
  owner: string;
  namespace: string;
  provider: string;
  style: string;
  target: { kind: "pin"; identity: string } | { kind: "pool"; route?: string };
  state: "active" | "revoked";
  consumer?: string;
  models?: string[];
  dailyTokens?: number;
  reservePercent?: number;
  createdAt?: string;
  tokens?: Array<{ prefix: string; createdAt: string; expiresAt?: string }>;
}

const existingApp = (over: Partial<StoredApp> & Pick<StoredApp, "name" | "provider" | "target">): StoredApp => ({ owner: "owner-a", namespace: "agents", style: "gemini", state: "active", ...over });

let dir: string;
let secretsPath: string;
let apps: StoredApp[];
let puts: string[];
let putHeaders: string[];
let clock: number;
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
      putHeaders.push(new Headers(init?.headers).get("if-none-match") ?? "");
      const have = apps.find((a) => a.name === name);
      // Create-only, as the gateway answers it: an existing name is never changed.
      if (have && new Headers(init?.headers).get("if-none-match") === "*") return reply(409, { error: `app "${name}" already exists` });
      if (!have) apps.push({ ...body, name, state: "active", createdAt: new Date(clock).toISOString(), tokens: [] });
      else Object.assign(have, body);
      return reply(have ? 200 : 201, { name });
    }
    const tok = /^\/apps\/([^/]+)\/tokens$/.exec(url.pathname);
    if (tok && method === "POST") {
      const token = `gw_${tok[1]}_SYNTHETIC_FIXTURE`;
      minted.push(token);
      const owner = apps.find((a) => a.name === tok[1]);
      if (owner) owner.tokens = [...(owner.tokens ?? []), { prefix: "gwmint23", createdAt: new Date(clock).toISOString() }];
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
    kubectl: async (args, stdin) => (args[0] === "auth" ? undefined : kube.push(stdin), { code: 0, stderr: "" }),
    env: {},
    candidates: async (p) => candidates[p] ?? { pins: [], pool: false },
    log: (l) => logs.push(l),
    now: () => clock,
    ...over,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ais-ensure-"));
  secretsPath = join(dir, "secrets");
  writeFileSync(secretsPath, "AIS_GATEWAY_PROXY_URL=http://proxy.example.test\n", { mode: 0o600 });
  apps = [existingApp({ name: "unrelated", provider: "claude", style: "anthropic", target: { kind: "pool" } })];
  puts = [];
  putHeaders = [];
  clock = 1_700_000_000_000;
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

  test("gemini gets one pool app per login route, and the route-less pool app becomes the Antigravity pool (owner decision 13 Dec 2026)", async () => {
    apps = [existingApp({ name: "agents-gemini", provider: "gemini", target: { kind: "pool" }, tokens: [{ prefix: "gwlive01", createdAt: new Date(clock).toISOString() }] })];
    const routes = { alice: "antigravity", ultra: "google-ai-plan" } as const;
    const r = await ensurer({ gemini: { pins: ["alice", "ultra"], pool: true, routes } }).run();
    expect(r.failed).toEqual([]);
    expect(r.created).toEqual([
      { name: "agents-gemini-opencode", provider: "gemini", target: { kind: "pool", route: "google-ai-plan" } },
      { name: "t3-gemini-alice", provider: "gemini", target: { kind: "pin", identity: "alice" } },
      { name: "t3-gemini-ultra", provider: "gemini", target: { kind: "pin", identity: "ultra" } },
    ]);
    expect(r.existing).toEqual([{ name: "agents-gemini", provider: "gemini", target: { kind: "pool", route: "antigravity" } }]);
    // The old pool app keeps its name and tokens and gets the route in one update (no create-only header).
    const old = apps.find((a) => a.name === "agents-gemini")!;
    expect(old.target).toEqual({ kind: "pool", route: "antigravity" });
    expect(old.tokens).toHaveLength(1);
    expect(putHeaders[puts.indexOf("agents-gemini")]).toBe("");
    expect(apps.find((a) => a.name === "agents-gemini-opencode")!.target).toEqual({ kind: "pool", route: "google-ai-plan" });
    // A second pass changes nothing.
    puts.length = 0;
    const again = await ensurer({ gemini: { pins: ["alice", "ultra"], pool: true, routes } }).run();
    expect(again.created).toEqual([]);
    expect(puts).toEqual([]);
  });

  test("with no live Antigravity login, the old route-less agents-gemini still gets its route, and no app is created for it", async () => {
    apps = [existingApp({ name: "agents-gemini", provider: "gemini", target: { kind: "pool" }, tokens: [] })];
    const r = await ensurer({ gemini: { pins: ["ultra"], pool: true, routes: { ultra: "google-ai-plan" } } }).run();
    expect(r.failed).toEqual([]);
    expect(apps.find((a) => a.name === "agents-gemini")!.target).toEqual({ kind: "pool", route: "antigravity" });
    expect(r.existing).toEqual([]);
    expect(r.created.map((c) => c.name)).toEqual(["agents-gemini-opencode", "t3-gemini-ultra"]);
  });

  test("gemini with only Ultra logins gets only the OpenCode pool app", async () => {
    const r = await ensurer({ gemini: { pins: ["ultra"], pool: true, routes: { ultra: "google-ai-plan" } } }).run();
    expect(r.created.map((c) => c.name)).toEqual(["agents-gemini-opencode", "t3-gemini-ultra"]);
  });

  test("existing route-less agents-gemini-opencode is upgraded to google-ai-plan while route-less agents-gemini becomes antigravity", async () => {
    apps = [
      existingApp({ name: "agents-gemini", provider: "gemini", target: { kind: "pool" }, tokens: [{ prefix: "gwag0001", createdAt: new Date(clock).toISOString() }] }),
      existingApp({ name: "agents-gemini-opencode", provider: "gemini", target: { kind: "pool" }, tokens: [{ prefix: "gwul0001", createdAt: new Date(clock).toISOString() }] }),
    ];
    const routes = { alice: "antigravity", ultra: "google-ai-plan" } as const;
    const r = await ensurer({ gemini: { pins: ["alice", "ultra"], pool: true, routes } }).run();
    expect(r.failed).toEqual([]);
    expect(r.created.map((c) => c.name)).toEqual(["t3-gemini-alice", "t3-gemini-ultra"]);
    expect(apps.find((a) => a.name === "agents-gemini")!.target).toEqual({ kind: "pool", route: "antigravity" });
    expect(apps.find((a) => a.name === "agents-gemini-opencode")!.target).toEqual({ kind: "pool", route: "google-ai-plan" });
    expect(puts).toContain("agents-gemini");
    expect(puts).toContain("agents-gemini-opencode");
    expect(putHeaders[puts.indexOf("agents-gemini-opencode")]).toBe("");
    // Existing tokens stay intact.
    expect(apps.find((a) => a.name === "agents-gemini-opencode")!.tokens).toHaveLength(1);
    // A second pass makes no further PUTs.
    puts.length = 0;
    const again = await ensurer({ gemini: { pins: ["alice", "ultra"], pool: true, routes } }).run();
    expect(again.failed).toEqual([]);
    expect(puts).toEqual([]);
  });

  test("route-less agents-gemini-opencode without agents-gemini is upgraded to google-ai-plan and never claimed by antigravity", async () => {
    apps = [
      existingApp({ name: "agents-gemini-opencode", provider: "gemini", target: { kind: "pool" }, tokens: [{ prefix: "gwul0002", createdAt: new Date(clock).toISOString() }] }),
    ];
    const routes = { alice: "antigravity", ultra: "google-ai-plan" } as const;
    const r = await ensurer({ gemini: { pins: ["alice", "ultra"], pool: true, routes } }).run();
    expect(r.failed).toEqual([]);
    expect(apps.find((a) => a.name === "agents-gemini-opencode")!.target).toEqual({ kind: "pool", route: "google-ai-plan" });
    expect(apps.find((a) => a.name === "agents-gemini")!.target).toEqual({ kind: "pool", route: "antigravity" });
  });

  describe("pool app namespace", () => {
    const saved = { pool: process.env.AIS_GATEWAY_POOL_APPS_NAMESPACE, apps: process.env.AIS_GATEWAY_APPS_NAMESPACE };
    afterEach(() => {
      for (const [k, v] of [["AIS_GATEWAY_POOL_APPS_NAMESPACE", saved.pool], ["AIS_GATEWAY_APPS_NAMESPACE", saved.apps]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    test("a new pool app gets the agents namespace, even when other apps sit in dev", async () => {
      delete process.env.AIS_GATEWAY_POOL_APPS_NAMESPACE;
      process.env.AIS_GATEWAY_APPS_NAMESPACE = "dev";
      apps = [existingApp({ name: "t3-gemini-bob", provider: "gemini", namespace: "dev", target: { kind: "pin", identity: "bob" } })];
      await ensurer({ gemini: { pins: [], pool: true } }).run();
      expect(apps.find((a) => a.name === "agents-gemini")?.namespace).toBe("agents");
      expect(kube[0]).toContain('"namespace":"agents"');
    });

    test("AIS_GATEWAY_POOL_APPS_NAMESPACE overrides the pool namespace", async () => {
      process.env.AIS_GATEWAY_POOL_APPS_NAMESPACE = "pools";
      await ensurer({ gemini: { pins: [], pool: true } }).run();
      expect(apps.find((a) => a.name === "agents-gemini")?.namespace).toBe("pools");
    });

    test("an existing pool app in dev moves to agents, and its tokens and other fields stay", async () => {
      delete process.env.AIS_GATEWAY_POOL_APPS_NAMESPACE;
      apps = [existingApp({ name: "agents-gemini", provider: "gemini", namespace: "dev", target: { kind: "pool" }, tokens: [{ prefix: "gwlive01", createdAt: new Date(clock).toISOString() }] })];
      const r = await ensurer({ gemini: { pins: [], pool: true } }).run();
      expect(r.failed).toEqual([]);
      expect(r.created).toEqual([]);
      const app = apps[0]!;
      expect(app.namespace).toBe("agents");
      expect(app.owner).toBe("owner-a");
      expect(app.tokens).toHaveLength(1);
      expect(minted).toEqual([]);
      // A second pass is idempotent.
      puts.length = 0;
      await ensurer({ gemini: { pins: [], pool: true } }).run();
      expect(puts).toEqual([]);
    });

    test("the move PUT carries models, dailyTokens and reservePercent", async () => {
      delete process.env.AIS_GATEWAY_POOL_APPS_NAMESPACE;
      apps = [existingApp({ name: "agents-gemini", provider: "gemini", namespace: "dev", target: { kind: "pool" }, models: ["m-one", "m-two"], dailyTokens: 5000, reservePercent: 20 })];
      const bodies: Array<Record<string, unknown>> = [];
      const inner = fakeFetch();
      const spy = ((input: unknown, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "PUT") bodies.push(JSON.parse(String(init?.body)));
        return inner(input as never, init);
      }) as unknown as typeof fetch;
      await ensurer({ gemini: { pins: [], pool: true } }, { fetch: spy }).run();
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({ namespace: "agents", models: ["m-one", "m-two"], dailyTokens: 5000, reservePercent: 20 });
    });

    test("pin apps and pool apps under other names keep their namespace", async () => {
      delete process.env.AIS_GATEWAY_POOL_APPS_NAMESPACE;
      apps = [
        existingApp({ name: "t3-gemini-alice", provider: "gemini", namespace: "dev", target: { kind: "pin", identity: "alice" } }),
        existingApp({ name: "my-own-pool", provider: "gemini", namespace: "dev", target: { kind: "pool" } }),
      ];
      await ensurer({ gemini: { pins: ["alice"], pool: true } }).run();
      expect(apps.map((a) => a.namespace)).toEqual(["dev", "dev"]);
      expect(puts).toEqual([]);
    });

    test("a new pin app still follows AIS_GATEWAY_APPS_NAMESPACE", async () => {
      process.env.AIS_GATEWAY_APPS_NAMESPACE = "dev";
      await ensurer({ gemini: { pins: ["alice"], pool: false } }).run();
      expect(apps.find((a) => a.name === "t3-gemini-alice")?.namespace).toBe("dev");
    });
  });

  test("a product app that sorts before agents never hides the agents-<provider> check", async () => {
    delete process.env.AIS_GATEWAY_POOL_APPS_NAMESPACE;
    const tok = [{ prefix: "gwlive01", createdAt: new Date(clock).toISOString() }];
    apps = [
      existingApp({ name: "abc-gemini", owner: "ais-console-product", provider: "gemini", namespace: "agents", target: { kind: "pool" }, consumer: "abc", tokens: tok }),
      existingApp({ name: "agents-gemini", provider: "gemini", namespace: "dev", target: { kind: "pool" }, tokens: tok }),
    ];
    const r = await ensurer({ gemini: { pins: [], pool: true } }).run();
    expect(r.failed).toEqual([]);
    expect(r.existing.map((e) => e.name)).toEqual(["agents-gemini"]);
    // The standard app was checked: it moved to the pool namespace. The product app is untouched.
    expect(apps.find((a) => a.name === "agents-gemini")?.namespace).toBe("agents");
    expect(puts).toEqual(["agents-gemini"]);
  });

  test("with only a product pool app, ensure still creates agents-<provider>", async () => {
    apps = [existingApp({ name: "abc-gemini", owner: "ais-console-product", provider: "gemini", target: { kind: "pool" }, consumer: "abc" })];
    const r = await ensurer({ gemini: { pins: [], pool: true } }).run();
    expect(r.created.map((e) => e.name)).toEqual(["agents-gemini"]);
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
    expect(await geminiCandidates(root, [reg])).toMatchObject({ pins: ["alice"], pool: true });
  });

  test("new apps get the consumer of the plan names: agents for the pool, t3 for a pin", async () => {
    await ensurer({ gemini: { pins: ["alice"], pool: true } }).run();
    expect(apps.find((a) => a.name === "agents-gemini")?.consumer).toBe("agents");
    expect(apps.find((a) => a.name === "t3-gemini-alice")?.consumer).toBe("t3");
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
    // The write was create-only, so it could not change the app the other replica made.
    expect(putHeaders).toEqual(["*"]);
  });

  test("an app made between the read and the write with another target is never re-pointed", async () => {
    const racing = fakeFetch();
    const racer = ((input: unknown, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "PUT" && !apps.some((a) => a.name === "agents-gemini")) apps.push(existingApp({ name: "agents-gemini", provider: "gemini", target: { kind: "pin", identity: "someone" } }));
      return racing(input as never, init);
    }) as unknown as typeof fetch;
    const r = await ensurer({ gemini: { pins: [], pool: true } }, { fetch: racer }).run();
    expect(r.created).toEqual([]);
    expect(r.failed[0]!.reason).toContain("another target");
    expect(apps.find((a) => a.name === "agents-gemini")!.target).toEqual({ kind: "pin", identity: "someone" });
    expect(minted).toEqual([]);
  });

  test("a name used by an app with another target is a failure, never a change", async () => {
    apps.push(existingApp({ name: "agents-gemini", provider: "gemini", target: { kind: "pin", identity: "someone" } }));
    const r = await ensurer({ gemini: { pins: [], pool: true } }).run();
    expect(r.created).toEqual([]);
    expect(r.failed[0]!.reason).toContain("another target");
    expect(puts).toEqual([]);
  });

  test("a revoked app under the standard name gives a clear failure and changes nothing", async () => {
    apps.push(existingApp({ name: "agents-gemini", provider: "gemini", state: "revoked", target: { kind: "pool" } }));
    const r = await ensurer({ gemini: { pins: [], pool: true } }).run();
    expect(r.created).toEqual([]);
    expect(r.failed[0]!.reason).toContain("taken by a revoked app");
    expect(puts).toEqual([]);
  });

  test("tokens never appear in the result, the log or the failure text", async () => {
    const failing = ensurer({ gemini: { pins: ["alice"], pool: true } }, { kubectl: async (a, stdin) => (a[0] === "auth" ? { code: 0, stderr: "" } : { code: 1, stderr: `denied ${(JSON.parse(stdin) as { stringData: { AIS_GATEWAY_TOKEN: string } }).stringData.AIS_GATEWAY_TOKEN}` }) });
    const r = await failing.run();
    const all = JSON.stringify(r) + logs.join("\n") + JSON.stringify(failing.status());
    expect(all).not.toContain("SYNTHETIC_FIXTURE");
    expect(r.failed.length).toBeGreaterThan(0);
    expect(failing.status().pendingDelivery.length).toBe(2);
  });

  test("a pending delivery is delivered by the next run of the same ensurer, with the token already minted", async () => {
    let ok = false;
    const e = ensurer({ gemini: { pins: ["alice"], pool: true } }, { kubectl: async (a, stdin) => (a[0] === "auth" ? { code: 0, stderr: "" } : ok ? (kube.push(stdin), { code: 0, stderr: "" }) : { code: 1, stderr: "no access" }) });
    const first = await e.run();
    // Both apps were created and report their real provider and kind, never an empty provider.
    expect(first.created).toHaveLength(2);
    expect(first.failed.map((f) => [f.provider, f.target.kind])).toEqual([["gemini", "pool"], ["gemini", "pin"]]);
    expect(e.status().pendingDelivery).toEqual(["agents-gemini", "t3-gemini-alice"]);
    expect(minted).toHaveLength(2);
    ok = true;
    clock += RETRY_MIN_MS;
    const next = await e.run();
    expect(next.failed).toEqual([]);
    expect(next.created).toEqual([]);
    expect(e.status().pendingDelivery).toEqual([]);
    expect(kube).toHaveLength(2);
    // No second mint: the first token was kept in memory and delivered.
    expect(minted).toHaveLength(2);
    expect(readFileSync(secretsPath, "utf8")).toContain("gw_agents-gemini_SYNTHETIC_FIXTURE");
  });

  test("a failing kube write for three passes mints exactly once, and backs off 1 min, 2 min, then doubles", async () => {
    let calls = 0;
    const e = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: async (args) => (args[0] !== "auth" && calls++, { code: 1, stderr: "no access" }) });
    await e.run();
    expect(calls).toBe(1);
    // Inside the backoff nothing is tried and the failure stays visible with its provider.
    const wait = await e.run();
    expect(calls).toBe(1);
    expect(wait.failed[0]!.provider).toBe("gemini");
    expect(wait.failed[0]!.reason).toContain("next try at");
    clock += RETRY_MIN_MS;
    await e.run();
    expect(calls).toBe(2);
    clock += RETRY_MIN_MS; // 1 min after the second failure: still inside the 2 min backoff
    await e.run();
    expect(calls).toBe(2);
    clock += RETRY_MIN_MS;
    await e.run();
    expect(calls).toBe(3);
    expect(minted).toHaveLength(1);
    expect(puts).toHaveLength(1);
    // The delay doubles up to the ceiling.
    for (let i = 0; i < 12; i++) {
      clock += RETRY_MAX_MS;
      await e.run();
    }
    clock += RETRY_MAX_MS - 1;
    const before = calls;
    await e.run();
    expect(calls).toBe(before);
    expect(minted).toHaveLength(1);
  });

  test("a secrets-file failure after a good kube write never rotates, retries only the file, and writes no backup for a no-op", async () => {
    if (process.getuid?.() === 0) return;
    const sec = join(dir, "sec");
    mkdirSync(sec);
    const file = join(sec, "secrets");
    writeFileSync(file, "AIS_GATEWAY_PROXY_URL=http://proxy.example.test\n", { mode: 0o600 });
    chmodSync(sec, 0o500);
    try {
      const e = ensurer({ gemini: { pins: [], pool: true } }, { secretsPath: file });
      const first = await e.run();
      expect(first.failed[0]!.reason).toContain("secrets file");
      expect(kube).toHaveLength(1);
      expect(minted).toHaveLength(1);
      chmodSync(sec, 0o700);
      clock += RETRY_MIN_MS;
      const second = await e.run();
      expect(second.failed).toEqual([]);
      // Only the file step ran again: no second kube write, no second mint.
      expect(kube).toHaveLength(1);
      expect(minted).toHaveLength(1);
      expect(readFileSync(file, "utf8")).toContain("gw_agents-gemini_SYNTHETIC_FIXTURE");
      const baks = readdirSync(sec).filter((n) => n.includes(".bak."));
      expect(baks).toHaveLength(1);
      // A later pass changes nothing and adds no backup.
      clock += RETRY_MAX_MS;
      await e.run();
      expect(readdirSync(sec).filter((n) => n.includes(".bak."))).toEqual(baks);
    } finally {
      chmodSync(sec, 0o700);
    }
  });

  test("a failed token mint is retried without a duplicate app", async () => {
    let failMint = true;
    const base = fakeFetch();
    const flaky = ((input: unknown, init?: RequestInit) => (failMint && /\/tokens$/.test(String(input)) ? Promise.resolve(new Response("{}", { status: 500 })) : base(input as never, init))) as unknown as typeof fetch;
    const e = ensurer({ gemini: { pins: [], pool: true } }, { fetch: flaky });
    await e.run();
    expect(e.status().pendingDelivery).toEqual(["agents-gemini"]);
    failMint = false;
    clock += RETRY_MIN_MS;
    expect((await e.run()).failed).toEqual([]);
    expect(minted).toHaveLength(1);
    expect(puts).toHaveLength(1);
    expect(kube).toHaveLength(1);
  });

  test("a pending app that was revoked meanwhile is dropped, not minted for", async () => {
    let ok = false;
    const e = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: async () => (ok ? { code: 0, stderr: "" } : { code: 1, stderr: "no access" }) });
    await e.run();
    ok = true;
    apps.find((a) => a.name === "agents-gemini")!.state = "revoked";
    clock += RETRY_MIN_MS;
    const r = await e.run();
    expect(e.status().pendingDelivery).toEqual([]);
    expect(minted).toHaveLength(1);
    expect(r.failed.every((f) => !f.reason.includes("not delivered"))).toBe(true);
  });

  describe("in a pod the ensurer uses the Kubernetes API", () => {
    test("the probe and the Secret write go through fetch, never kubectl", async () => {
      const files: Record<string, string> = {
        "/var/run/secrets/kubernetes.io/serviceaccount/token": "SYNTHETIC_FIXTURE_sa_token",
        "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt": "SYNTHETIC_FIXTURE_ca",
      };
      const env = { KUBERNETES_SERVICE_HOST: "192.0.2.1", KUBERNETES_SERVICE_PORT: "443" };
      const seen: Array<{ method: string; url: string }> = [];
      const kubeFetch = (async (url: string, init: { method: string }) => {
        seen.push({ method: init.method, url });
        return new Response(JSON.stringify({ status: { allowed: true } }), { status: 200 });
      }) as unknown as typeof fetch;
      const kubectlCalls: string[][] = [];
      const e = ensurer(
        { gemini: { pins: [], pool: true } },
        { kubectl: async (args) => (kubectlCalls.push(args), { code: 1, stderr: "kubectl must not run" }), env, kubeApi: { env, readFile: (path) => files[path]!, fetch: kubeFetch } },
      );
      const r = await e.run();
      expect(r.failed).toEqual([]);
      expect(kubectlCalls).toEqual([]);
      expect(seen.some((c) => c.method === "POST" && c.url.endsWith("/apis/authorization.k8s.io/v1/selfsubjectaccessreviews"))).toBe(true);
      expect(seen.some((c) => c.method === "PATCH" && /\/api\/v1\/namespaces\/[^/]+\/secrets\/ais-gateway-[^?]+\?fieldManager=ais-gateway&force=true$/.test(c.url))).toBe(true);
    });
  });

  describe("no kube access (a pod with no Role)", () => {
    const refused = "The connection to the server localhost:6443 was refused - did you specify the right host or port?";
    const noKube = (calls: string[][] = []) => async (args: string[]) => (calls.push(args), { code: 1, stderr: refused });

    test("a T3 app is created only: no token, no kube Secret, no secrets key, and one info note per app", async () => {
      const calls: string[][] = [];
      const e = ensurer({ gemini: { pins: ["alice"], pool: true } }, { kubectl: noKube(calls), env: { KUBERNETES_SERVICE_HOST: "kubernetes.default.svc.invalid" } });
      const r = await e.run();
      expect(r.created.map((c) => c.name)).toEqual(["agents-gemini", "t3-gemini-alice"]);
      expect(r.failed).toEqual([]);
      expect(minted).toEqual([]);
      expect(calls.every((c) => c[0] === "auth")).toBe(true);
      expect(readFileSync(secretsPath, "utf8")).not.toContain("GATEWAY_APP_");
      expect(e.status().error).toBeUndefined();
      expect(e.status().pendingDelivery).toEqual([]);
      expect(e.status().notes).toEqual([
        "no kube access in this pod; T3 gets the token through /apps/agents-gemini/instance-token",
        "no kube access in this pod; T3 gets the token through /apps/t3-gemini-alice/instance-token",
      ]);
      // A later pass (the apps are older than the grace) neither mints, nor fails, nor repeats the note or the log line.
      clock += EMPTY_APP_GRACE_MS * 2;
      const again = await e.run();
      expect(again.failed).toEqual([]);
      expect(minted).toEqual([]);
      expect(e.status().notes).toHaveLength(2);
      expect(logs.filter((l) => l.includes("no kube access"))).toHaveLength(2);
    });

    test("a connection-refused answer without a pod marker also counts, and a plain kube failure still fails", async () => {
      const e = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: noKube() });
      expect((await e.run()).failed).toEqual([]);
      expect(minted).toEqual([]);
      apps.length = 1;
      const host = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: async () => ({ code: 1, stderr: "no access" }) });
      expect((await host.run()).failed[0]!.reason).toContain("kube Secret failed");
    });

    test("an in-pod refusal of any kind skips the Secret (no Role)", async () => {
      const e = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: async () => ({ code: 1, stderr: "no" }), env: { KUBERNETES_SERVICE_HOST: "kubernetes.default.svc.invalid" } });
      expect((await e.run()).failed).toEqual([]);
      expect(minted).toEqual([]);
    });

    const forbidden = 'Error from server (Forbidden): secrets is forbidden: User "system:serviceaccount:x:y" cannot patch resource "secrets"';
    const canIThenForbid = (calls: string[][]) => async (args: string[]) => (calls.push(args), args[0] === "auth" ? { code: 0, stderr: "yes" } : { code: 1, stderr: forbidden });

    test("on a host a Forbidden apply is a real failure, never an info note", async () => {
      const calls: string[][] = [];
      const e = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: canIThenForbid(calls), env: {} });
      const r = await e.run();
      expect(r.failed).toHaveLength(1);
      expect(r.failed[0]!.reason).toContain("kube Secret failed");
      expect(r.failed[0]!.reason).toContain("Forbidden");
      expect(e.status().notes).toBeUndefined();
      expect(e.status().pendingDelivery).toHaveLength(1);
    });

    test("in a pod a Forbidden apply skips the Secret with an info note", async () => {
      const e = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: canIThenForbid([]), env: { KUBERNETES_SERVICE_HOST: "kubernetes.default.svc.invalid" } });
      expect((await e.run()).failed).toEqual([]);
      expect(e.status().notes).toHaveLength(1);
    });

    test("in a pod an apply timeout is retried instead of skipping the Secret permanently", async () => {
      let applyCalls = 0;
      const e = ensurer(
        { gemini: { pins: [], pool: true } },
        {
          kubectl: async (args) => {
            if (args[0] === "auth") return { code: 0, stderr: "yes" };
            applyCalls += 1;
            if (applyCalls === 1) return { code: 1, stderr: "kubectl timed out after 20 s (i/o timeout)" };
            return { code: 0, stderr: "" };
          },
          env: { KUBERNETES_SERVICE_HOST: "kubernetes.default.svc.invalid" },
        },
      );
      const first = await e.run();
      expect(applyCalls).toBe(1);
      expect(first.failed).toHaveLength(1);
      expect(first.failed[0]!.reason).toContain("kube Secret failed");
      expect(e.status().notes).toBeUndefined();
      expect(e.status().pendingDelivery).toEqual(["agents-gemini"]);
      expect(minted).toHaveLength(1);
      clock += RETRY_MIN_MS;
      const second = await e.run();
      expect(applyCalls).toBe(2);
      expect(second.failed).toEqual([]);
      expect(e.status().pendingDelivery).toEqual([]);
      expect(minted).toHaveLength(1);
      expect(readFileSync(secretsPath, "utf8")).toContain("gw_agents-gemini_SYNTHETIC_FIXTURE");
    });

    test("the access probe and the apply both carry a request timeout", async () => {
      const calls: string[][] = [];
      const e = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: async (args) => (calls.push(args), { code: 0, stderr: "" }) });
      await e.run();
      const auth = calls.find((c) => c[0] === "auth")!;
      const apply = calls.find((c) => c[0] === "apply")!;
      expect(auth).toContain("--request-timeout=10s");
      expect(apply).toContain("--request-timeout=10s");
    });

    test("with kube access the note goes away and the token is delivered as before", async () => {
      const e = ensurer({ gemini: { pins: [], pool: true } });
      expect((await e.run()).failed).toEqual([]);
      expect(minted).toHaveLength(1);
      expect(kube).toHaveLength(1);
      expect(e.status().notes).toBeUndefined();
    });
  });

  describe("token delivery guards", () => {
    const aged = (over: Partial<StoredApp>): StoredApp => existingApp({ name: "agents-gemini", provider: "gemini", target: { kind: "pool" }, createdAt: new Date(clock - 3_600_000).toISOString(), ...over });

    test("a console restart after the create loses the pending token: the next pass mints nothing and says to rotate by hand", async () => {
      const failing = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: async () => ({ code: 1, stderr: "no access" }) });
      await failing.run();
      expect(minted).toHaveLength(1);
      // A new process: the pending token is gone, and the app lists no deliverable token.
      apps.find((a) => a.name === "agents-gemini")!.tokens = [];
      clock += EMPTY_APP_GRACE_MS;
      const restarted = ensurer({ gemini: { pins: [], pool: true } });
      const r = await restarted.run();
      // A mint is a rotation and two replicas could both do it, so an existing app is never minted for.
      expect(minted).toHaveLength(1);
      expect(puts).toHaveLength(1);
      expect(kube).toHaveLength(0);
      expect(r.failed).toHaveLength(1);
      expect(r.failed[0]!.reason).toContain("ais gateway app rotate agents-gemini");
    });

    test("an app with a working token, a young app with none, and an app under another name are left alone", async () => {
      apps.push(aged({ tokens: [{ prefix: "abcd2345", createdAt: "2026-11-01T00:00:00.000Z" }] }));
      apps.push(aged({ name: "custom-pin", target: { kind: "pin", identity: "alice" }, tokens: [] }));
      await ensurer({ gemini: { pins: ["alice"], pool: true } }).run();
      expect(minted).toEqual([]);
      apps.length = 0;
      apps.push(aged({ createdAt: new Date(clock - 1000).toISOString(), tokens: [] }));
      await ensurer({ gemini: { pins: [], pool: true } }).run();
      expect(minted).toEqual([]);
    });

    test("only expired or instance tokens count as no token: reported, never minted", async () => {
      apps.push(aged({ tokens: [{ prefix: "zinstanc", createdAt: "2026-11-01T00:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" }, { prefix: "oldtoken", createdAt: "2020-10-01T00:00:00.000Z", expiresAt: "2020-10-02T00:00:00.000Z" }] }));
      const r = await ensurer({ gemini: { pins: [], pool: true } }).run();
      expect(minted).toEqual([]);
      expect(r.failed.map((f) => f.reason)).toEqual([expect.stringContaining("ais gateway app rotate agents-gemini")]);
    });

    test("an old app with one legacy z-prefix token and no expiry (made before 26 Nov) is never minted for or rotated", async () => {
      apps.push(aged({ tokens: [{ prefix: "zlegacy2", createdAt: "2026-11-05T00:00:00.000Z" }] }));
      const r = await ensurer({ gemini: { pins: [], pool: true } }).run();
      expect(minted).toEqual([]);
      expect(r.failed).toEqual([]);
    });

    test("a gateway that lists no tokens never makes an app look empty", async () => {
      apps.push(aged({}));
      delete apps[apps.length - 1]!.tokens;
      await ensurer({ gemini: { pins: [], pool: true } }).run();
      expect(minted).toEqual([]);
    });

    test("a lost mint answer never mints a second token, and says what to do", async () => {
      const base = fakeFetch();
      let lose = true;
      const flaky = (async (input: unknown, init?: RequestInit) => {
        const res = await base(input as never, init);
        if (lose && /\/tokens$/.test(String(input)) && init?.method === "POST") throw new Error("The operation timed out");
        return res;
      }) as unknown as typeof fetch;
      const e = ensurer({ gemini: { pins: [], pool: true } }, { fetch: flaky });
      const first = await e.run();
      expect(minted).toHaveLength(1);
      expect(first.failed[0]!.reason).toContain("token mint failed");
      lose = false;
      clock += RETRY_MIN_MS;
      const second = await e.run();
      expect(minted).toHaveLength(1);
      expect(second.failed[0]!.reason).toContain("ais gateway app rotate agents-gemini");
      expect(e.status().pendingDelivery).toEqual(["agents-gemini"]);
      // An older token of the app in the secrets file proves nothing: its prefix is not one of the tokens seen, so the report stays.
      const synthetic = (prefix: string): string => `aisg_${prefix}_${"SYNTHETIC_FIXTURE".padEnd(43, "A")}`;
      writeFileSync(secretsPath, `${readFileSync(secretsPath, "utf8")}AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${synthetic("oldprefx")}\n`);
      clock += RETRY_MAX_MS;
      const stale = await e.run();
      expect(stale.failed[0]!.reason).toContain("ais gateway app rotate agents-gemini");
      expect(JSON.stringify(stale)).not.toContain("oldprefx");
      expect(e.status().pendingDelivery).toEqual(["agents-gemini"]);
      // A person rotates by hand: the secrets file holds a token with a prefix that the app lists, and the pending entry clears without a mint.
      writeFileSync(secretsPath, readFileSync(secretsPath, "utf8").replace(synthetic("oldprefx"), synthetic("gwmint23")));
      clock += RETRY_MAX_MS;
      expect((await e.run()).failed).toEqual([]);
      expect(e.status().pendingDelivery).toEqual([]);
      expect(minted).toHaveLength(1);
    });

    test("a kube delivery error names the Secret, the namespace and the first stderr line only", async () => {
      const long = `error: failed to apply (first line)\n${"error validating data: ValidationError(Secret): unknown field ".repeat(20)}`;
      const e = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: async () => ({ code: 1, stderr: long }) });
      const r = await e.run();
      const reason = r.failed[0]!.reason;
      expect(reason).toContain("Secret ais-gateway-agents-gemini in agents");
      expect(reason).toContain("first line");
      expect(reason).not.toContain("ValidationError");
      expect(reason).not.toContain("SYNTHETIC_FIXTURE");
    });

    test("a revoke after the mint stops the kube and secrets retries", async () => {
      let kubeCalls = 0;
      const e = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: async (args) => (args[0] !== "auth" && kubeCalls++, { code: 1, stderr: "no access" }) });
      await e.run();
      expect(kubeCalls).toBe(1);
      expect(minted).toHaveLength(1);
      apps.find((a) => a.name === "agents-gemini")!.state = "revoked";
      clock += RETRY_MIN_MS;
      const r = await e.run();
      expect(kubeCalls).toBe(1);
      expect(e.status().pendingDelivery).toEqual([]);
      expect(r.failed.every((f) => !f.reason.includes("not delivered"))).toBe(true);
      expect(readFileSync(secretsPath, "utf8")).not.toContain("gw_agents-gemini");
    });

    test("an error text hides a gateway token (aisg_ shape) even when it is not the pending one", async () => {
      const leak = "aisg_abcdefgh_" + "A".repeat(43) + "-SYNTHETIC_FIXTURE";
      const base = fakeFetch();
      const leaky = ((input: unknown, init?: RequestInit) => (String(input).endsWith("/apps") && init?.method === "GET" ? Promise.reject(new Error(`boom ${leak}`)) : base(input as never, init))) as unknown as typeof fetch;
      const r = await ensurer({ gemini: { pins: [], pool: true } }, { fetch: leaky }).run();
      const text = JSON.stringify(r) + logs.join("\n");
      expect(text).not.toContain("abcdefgh_");
      expect(text).toContain("[redacted]");
    });
  });


  test("an alias in the scope resolves to the identity name, and an app pinned by alias counts", async () => {
    const canonical = async (x: string) => (x === "ally" ? "alice" : x);
    const cands = { gemini: { pins: ["alice", "bob"], pool: false, canonical } };
    const r = await ensurer(cands).run({ provider: "gemini", identity: "ally" });
    expect(r.created.map((c) => c.name)).toEqual(["t3-gemini-alice"]);
    apps.push(existingApp({ name: "by-alias", provider: "gemini", target: { kind: "pin", identity: "ally" } }));
    const again = await ensurer({ gemini: { pins: ["alice"], pool: false, canonical } }).run();
    expect(again.created).toEqual([]);
    expect(again.existing.map((x) => x.name)).toEqual(["t3-gemini-alice"]);
  });

  test("ENSURE_PROVIDERS covers every member of GATEWAY_PROVIDERS with its native style", () => {
    expect(Object.keys(ENSURE_PROVIDERS).sort()).toEqual([...GATEWAY_PROVIDERS].sort());
    expect(ENSURE_PROVIDERS.claude).toEqual({ style: "anthropic" });
    expect(ENSURE_PROVIDERS.codex).toEqual({ style: "openai" });
    expect(ENSURE_PROVIDERS.kimi).toEqual({ style: "anthropic" });
    expect(ENSURE_PROVIDERS.grok).toEqual({ style: "openai" });
    expect(ENSURE_PROVIDERS.zai).toEqual({ style: "anthropic" });
    expect(ENSURE_PROVIDERS.opencode).toEqual({ style: "openai" });
    expect(ENSURE_PROVIDERS.gemini).toEqual({ style: "gemini" });
    expect(ENSURE_PROVIDERS.subq).toEqual({ style: "openai" });
    expect(ENSURE_PROVIDERS.bedrock).toEqual({ style: "openai" });
    expect(ENSURE_PROVIDERS.grokbuild).toEqual({ style: "cursor" });
    expect(ENSURE_PROVIDERS.localllm).toEqual({ style: "openai" });
    expect(ENSURE_PROVIDERS.basalt).toEqual({ style: "openai" });
  });

  test("creates agents-<provider> for newly added providers when active and skips when inactive", async () => {
    const added = [
      ["kimi", "anthropic"],
      ["grok", "openai"],
      ["zai", "anthropic"],
      ["opencode", "openai"],
      ["bedrock", "openai"],
      ["grokbuild", "cursor"],
    ] as const;

    for (const [provider] of added) {
      const off = await ensurer({ [provider]: { pins: [], pool: false } }).run({ provider });
      expect(off.created).toEqual([]);
      expect(off.failed).toEqual([]);
    }

    for (const [provider, style] of added) {
      const on = await ensurer({ [provider]: { pins: ["dynacom"], pool: true } }).run({ provider });
      expect(on.failed).toEqual([]);
      expect(on.created).toEqual([
        { name: `agents-${provider}`, provider, target: { kind: "pool" } },
        { name: `t3-${provider}-dynacom`, provider, target: { kind: "pin", identity: "dynacom" } },
      ]);
      const poolApp = apps.find((a) => a.name === `agents-${provider}`);
      expect(poolApp).toMatchObject({ provider, style, target: { kind: "pool" }, consumer: "agents" });
    }
  });

  test("creates t3-subq-<identity> and agents-subq as OpenAI-style apps with the T3 consumers", async () => {
    const r = await ensurer({ subq: { pins: ["dynacom"], pool: true } }).run();
    expect(r.failed).toEqual([]);
    expect(r.created).toEqual([
      { name: "agents-subq", provider: "subq", target: { kind: "pool" } },
      { name: "t3-subq-dynacom", provider: "subq", target: { kind: "pin", identity: "dynacom" } },
    ]);
    expect(apps.filter((a) => a.provider === "subq").map((a) => [a.name, a.style, a.consumer])).toEqual([
      ["agents-subq", "openai", "agents"],
      ["t3-subq-dynacom", "openai", "t3"],
    ]);
    // A second run finds both apps by target and makes nothing.
    const again = await ensurer({ subq: { pins: ["dynacom"], pool: true } }).run();
    expect(again.created).toEqual([]);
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
      // The periodic and trigger passes stay silent: no ensureError and no log line.
      e.trigger();
      await e.run().catch(() => undefined);
      expect(e.status().error).toBeUndefined();
      expect(logs).toEqual([]);
    } finally {
      if (saved[0] !== undefined) process.env.AIS_GATEWAY_ADMIN_URL = saved[0];
      if (saved[1] !== undefined) process.env.AIS_GATEWAY_ADMIN_TOKEN = saved[1];
    }
  });
});

describe("default eligibility", () => {
  const cred = (tag: string) => JSON.stringify({ claudeAiOauth: { accessToken: `at-${tag}-SYNTHETIC_FIXTURE`, refreshToken: `rt-${tag}-SYNTHETIC_FIXTURE`, expiresAt: 4_000_000_000_000 } });
  const entry = (name: string, extra: Record<string, unknown> = {}) => ({ name, label: name, configDir: join(dir, "cfg", name), ...extra });
  let root: string;
  let reg: string;

  beforeEach(() => {
    root = join(dir, "members");
    reg = join(dir, "claude-identities.json");
  });

  const member = (name: string) => {
    mkdirSync(join(root, "claude", name), { recursive: true });
    writeFileSync(join(root, "claude", name, ".credentials.json"), cred(name));
  };
  const revoke = async (name: string) => {
    const refresh = (JSON.parse(cred(name)) as { claudeAiOauth: { refreshToken: string } }).claudeAiOauth.refreshToken;
    expect(await recordLoginRevoked("claude", name, "invalid_grant", refreshFingerprint(refresh).slice(0, 8), root)).toBe(true);
  };

  test("the default bedrock source lists live accounts with a valid key and region", async () => {
    const bedrockReg = join(dir, "bedrock-identities.json");
    writeFileSync(bedrockReg, JSON.stringify({ version: 1, identities: [entry("aws1"), entry("keyless"), entry("gone", { retired: true })] }));
    const p1 = bedrockKeyPath("aws1", root);
    mkdirSync(join(root, "bedrock", "aws1"), { recursive: true });
    writeFileSync(p1, bedrockKeyContent({ apiKey: "bk-SYNTHETIC_FIXTURE", region: "us-east-1" }));
    const p2 = bedrockKeyPath("gone", root);
    mkdirSync(join(root, "bedrock", "gone"), { recursive: true });
    writeFileSync(p2, bedrockKeyContent({ apiKey: "bk-gone-SYNTHETIC_FIXTURE", region: "us-east-1" }));
    expect(await defaultCandidates("bedrock", { root, registryPath: bedrockReg })).toMatchObject({ pins: ["aws1"], pool: true });
  });

  test("the default grokbuild source lists live accounts with an unexpired key", async () => {
    const gbReg = join(dir, "grokbuild-identities.json");
    const nowMs = 1_700_000_000_000;
    writeFileSync(gbReg, JSON.stringify({ version: 1, identities: [entry("live1"), entry("exp1"), entry("gone", { retired: true })] }));
    mkdirSync(join(root, "grokbuild", "live1"), { recursive: true });
    writeFileSync(grokbuildKeyPath("live1", root), grokbuildKeyContent({ apiKey: "gb-live-SYNTHETIC_FIXTURE", apiKeyExpiresAtMs: nowMs + 60_000 }));
    mkdirSync(join(root, "grokbuild", "exp1"), { recursive: true });
    writeFileSync(grokbuildKeyPath("exp1", root), grokbuildKeyContent({ apiKey: "gb-exp-SYNTHETIC_FIXTURE", apiKeyExpiresAtMs: nowMs - 1_000 }));
    expect(await defaultCandidates("grokbuild", { root, registryPath: gbReg, nowMs })).toMatchObject({ pins: ["live1"], pool: true });
  });

  test("the default kimi, grok, zai and opencode sources read each provider's local credential store and reject expired grants without refresh tokens", async () => {
    const nowMs = 1_700_000_000_000;
    const futureSec = Math.floor((nowMs + 3_600_000) / 1000);
    const pastSec = Math.floor((nowMs - 60_000) / 1000);

    // kimi: valid refreshable grant vs expired grant without refresh token
    const kimiDir = join(dir, "cfg", "dynacom-kimi");
    mkdirSync(join(kimiDir, "credentials"), { recursive: true });
    writeFileSync(
      join(kimiDir, "credentials", "kimi-code.json"),
      JSON.stringify({ access_token: "at-kimi-SYNTHETIC_FIXTURE", refresh_token: "rt-kimi-SYNTHETIC_FIXTURE", expires_at: pastSec }),
    );
    const kimiDeadDir = join(dir, "cfg", "dead-kimi");
    mkdirSync(join(kimiDeadDir, "credentials"), { recursive: true });
    writeFileSync(
      join(kimiDeadDir, "credentials", "kimi-code.json"),
      JSON.stringify({ access_token: "at-kimi-dead-SYNTHETIC_FIXTURE", expires_at: pastSec }),
    );
    const kimiReg = join(dir, "kimi-identities.json");
    writeFileSync(
      kimiReg,
      JSON.stringify({
        version: 1,
        identities: [
          { name: "dynacom", label: "dynacom", configDir: kimiDir },
          { name: "expired", label: "expired", configDir: kimiDeadDir },
          entry("nokey"),
        ],
      }),
    );
    expect(await defaultCandidates("kimi", { root, registryPath: kimiReg, nowMs })).toMatchObject({ pins: ["dynacom"], pool: true });

    // grok: valid grant vs expired grant without refresh token
    const grokDir = join(dir, "cfg", "dynacom-grok");
    mkdirSync(grokDir, { recursive: true });
    writeFileSync(
      join(grokDir, "auth.json"),
      JSON.stringify({ "acct-1": { key: "at-grok-SYNTHETIC_FIXTURE", refresh_token: "rt-grok-SYNTHETIC_FIXTURE", expires_at: futureSec } }),
    );
    const grokDeadDir = join(dir, "cfg", "dead-grok");
    mkdirSync(grokDeadDir, { recursive: true });
    writeFileSync(
      join(grokDeadDir, "auth.json"),
      JSON.stringify({ "acct-2": { key: "at-grok-dead-SYNTHETIC_FIXTURE", expires_at: pastSec } }),
    );
    const grokReg = join(dir, "grok-identities.json");
    writeFileSync(
      grokReg,
      JSON.stringify({
        version: 1,
        identities: [
          { name: "dynacom", label: "dynacom", configDir: grokDir },
          { name: "expired", label: "expired", configDir: grokDeadDir },
          entry("nokey"),
        ],
      }),
    );
    expect(await defaultCandidates("grok", { root, registryPath: grokReg, nowMs })).toMatchObject({ pins: ["dynacom"], pool: true });

    // zai
    const zaiDir = join(dir, "cfg", "dynacom-zai");
    mkdirSync(zaiDir, { recursive: true });
    writeFileSync(join(zaiDir, "crush.json"), JSON.stringify({ providers: { zai: { api_key: "zai-SYNTHETIC_FIXTURE" } } }));
    const zaiReg = join(dir, "zai-identities.json");
    writeFileSync(zaiReg, JSON.stringify({ version: 1, identities: [{ name: "dynacom", label: "dynacom", configDir: zaiDir }, entry("nokey")] }));
    expect(await defaultCandidates("zai", { root, registryPath: zaiReg })).toMatchObject({ pins: ["dynacom"], pool: true });

    // opencode (legacy auth.json fallback)
    const ocDir = join(dir, "cfg", "dynacom-oc");
    mkdirSync(join(ocDir, "data", "opencode"), { recursive: true });
    writeFileSync(join(ocDir, "data", "opencode", "auth.json"), JSON.stringify({ "opencode-go": { key: "oc-SYNTHETIC_FIXTURE" } }));
    const ocReg = join(dir, "opencode-identities.json");
    writeFileSync(ocReg, JSON.stringify({ version: 1, identities: [{ name: "dynacom", label: "dynacom", configDir: ocDir }, entry("nokey")] }));
    expect(await defaultCandidates("opencode", { root, registryPath: ocReg })).toMatchObject({ pins: ["dynacom"], pool: true });
  });

  test("in gateway mode, zai, kimi, grok, opencode, bedrock and grokbuild read eligibility directly from the store without a local member store", async () => {
    const nowMs = 1_700_000_000_000;
    const futureSec = Math.floor((nowMs + 3_600_000) / 1000);
    const pastSec = Math.floor((nowMs - 60_000) / 1000);
    const rows = new Map<string, { path: string; kind: "registry" | "derived" | "login" | "hostfile" | "marker"; account: string | null; version: number; updatedAt: string; sha256: string; content: Buffer }>();
    const addRow = (path: string, kind: "registry" | "derived" | "login" | "hostfile" | "marker", account: string | null, value: unknown) => {
      rows.set(path, { path, kind, account, version: 1, updatedAt: new Date(nowMs).toISOString(), sha256: "0".repeat(64), content: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) });
    };

    // zai: host-imported crush.json has kind "hostfile"; retired identity is excluded
    addRow(".zai/identities.json", "registry", null, {
      version: 1,
      identities: [
        { name: "dynacom", label: "dynacom", configDir: "~/.zai/identities/dynacom" },
        { name: "retired-zai", label: "retired-zai", configDir: "~/.zai/identities/retired-zai", retired: true },
      ],
    });
    addRow(".zai/identities/dynacom/crush.json", "hostfile", "zai/dynacom", { providers: { zai: { api_key: "zai-db-SYNTHETIC_FIXTURE" } } });
    addRow(".zai/identities/retired-zai/crush.json", "hostfile", "zai/retired-zai", { providers: { zai: { api_key: "zai-retired-SYNTHETIC_FIXTURE" } } });

    // kimi: valid refreshable grant vs expired grant without refresh token
    addRow(".kimi-code/identities.json", "registry", null, {
      version: 1,
      identities: [
        { name: "dynacom", label: "dynacom", configDir: "~/.kimi-code/identities/dynacom" },
        { name: "expired-kimi", label: "expired-kimi", configDir: "~/.kimi-code/identities/expired-kimi" },
      ],
    });
    addRow(".kimi-code/identities/dynacom/credentials/kimi-code.json", "login", "kimi/dynacom", { access_token: "at-kimi-db-SYNTHETIC_FIXTURE", refresh_token: "rt-kimi-db-SYNTHETIC_FIXTURE", expires_at: futureSec });
    addRow(".kimi-code/identities/expired-kimi/credentials/kimi-code.json", "login", "kimi/expired-kimi", { access_token: "at-kimi-exp-SYNTHETIC_FIXTURE", expires_at: pastSec });

    addRow(".grok/identities.json", "registry", null, { version: 1, identities: [{ name: "dynacom", label: "dynacom", configDir: "~/.grok/identities/dynacom" }] });
    addRow(".grok/identities/dynacom/auth.json", "login", "grok/dynacom", { "acct-1": { key: "at-grok-db-SYNTHETIC_FIXTURE", refresh_token: "rt-grok-db-SYNTHETIC_FIXTURE", expires_at: futureSec } });

    // opencode: both v2 derived key row and host-imported legacy auth.json ("hostfile")
    addRow(".opencode/identities.json", "registry", null, {
      version: 1,
      identities: [
        { name: "dynacom", label: "dynacom", configDir: "~/.opencode/identities/dynacom" },
        { name: "legacy-oc", label: "legacy-oc", configDir: "~/.opencode/identities/legacy-oc" },
      ],
    });
    addRow(".opencode/identities/dynacom/data/opencode/ais-gateway-key.json", "derived", "opencode/dynacom", { "opencode-go": { key: "oc-db-SYNTHETIC_FIXTURE" } });
    addRow(".opencode/identities/legacy-oc/data/opencode/auth.json", "hostfile", "opencode/legacy-oc", { "opencode-go": { key: "oc-legacy-SYNTHETIC_FIXTURE" } });

    addRow(".ais/bedrock/identities.json", "derived", null, { version: 1, identities: [{ name: "aws1", label: "aws1", configDir: "~/.ais/gateway-members/bedrock/aws1" }] });
    addRow(".ais/gateway-members/bedrock/aws1/api-key.json", "login", "bedrock/aws1", bedrockKeyContent({ apiKey: "bk-db-SYNTHETIC_FIXTURE", region: "us-east-1" }));

    // grokbuild: live key vs expired key
    addRow(".ais/grokbuild/identities.json", "derived", null, {
      version: 1,
      identities: [
        { name: "live1", label: "live1", configDir: "~/.ais/gateway-members/grokbuild/live1" },
        { name: "exp1", label: "exp1", configDir: "~/.ais/gateway-members/grokbuild/exp1" },
      ],
    });
    addRow(".ais/gateway-members/grokbuild/live1/api-key.json", "login", "grokbuild/live1", grokbuildKeyContent({ apiKey: "gb-db-SYNTHETIC_FIXTURE", apiKeyExpiresAtMs: nowMs + 60_000 }));
    addRow(".ais/gateway-members/grokbuild/exp1/api-key.json", "login", "grokbuild/exp1", grokbuildKeyContent({ apiKey: "gb-exp-db-SYNTHETIC_FIXTURE", apiKeyExpiresAtMs: nowMs - 1_000 }));

    const fakeStore = {
      list: async () => [...rows.values()].map(({ path, kind, account, version }) => ({ path, kind, account, version, updatedAt: new Date(nowMs).toISOString(), sha256: "0".repeat(64) })),
      get: async (paths: string[]) => paths.flatMap((p) => (rows.has(p) ? [rows.get(p)!] : [])),
      put: async () => ({ ok: true as const, version: 2 }),
      close: async () => {},
    };

    const gw = { store: fakeStore };
    expect(await defaultCandidates("zai", { gatewayRegistry: gw, nowMs })).toMatchObject({ pins: ["dynacom"], pool: true });
    expect(await defaultCandidates("kimi", { gatewayRegistry: gw, nowMs })).toMatchObject({ pins: ["dynacom"], pool: true });
    expect(await defaultCandidates("grok", { gatewayRegistry: gw, nowMs })).toMatchObject({ pins: ["dynacom"], pool: true });
    expect(await defaultCandidates("opencode", { gatewayRegistry: gw, nowMs })).toMatchObject({ pins: ["dynacom", "legacy-oc"], pool: true });
    expect(await defaultCandidates("bedrock", { gatewayRegistry: gw, nowMs })).toMatchObject({ pins: ["aws1"], pool: true });
    expect(await defaultCandidates("grokbuild", { gatewayRegistry: gw, nowMs })).toMatchObject({ pins: ["live1"], pool: true });

    // With no local member store, scoped ensure for DB-backed providers succeeds with no member-store warning.
    const saved = process.env.AIS_GATEWAY_MEMBERS_DIR;
    process.env.AIS_GATEWAY_MEMBERS_DIR = join(dir, "no-such-store");
    try {
      const e = new GatewayAppsEnsurer({
        admin: ADMIN,
        secretsPath,
        fetch: fakeFetch(),
        kubectl: async () => ({ code: 0, stderr: "" }),
        gatewayRegistry: gw,
        log: (l) => logs.push(l),
        now: () => nowMs,
      });
      const r = await e.run({ provider: "kimi" });
      expect(r.failed).toEqual([]);
      expect(r.created.map((c) => c.name)).toEqual(["agents-kimi", "t3-kimi-dynacom"]);
    } finally {
      if (saved === undefined) delete process.env.AIS_GATEWAY_MEMBERS_DIR;
      else process.env.AIS_GATEWAY_MEMBERS_DIR = saved;
    }
  });

  test("the default SubQ source lists live accounts with a stored key, never a retired or keyless one", async () => {
    const subqReg = join(dir, "subq-identities.json");
    writeFileSync(subqReg, JSON.stringify({ version: 1, identities: [entry("dynacom"), entry("keyless"), entry("gone", { retired: true }), entry("Other")] }));
    await writeSubqKey("dynacom", "key-dynacom-SYNTHETIC_FIXTURE", root);
    await writeSubqKey("gone", "key-gone-SYNTHETIC_FIXTURE", root);
    await writeSubqKey("Other", "key-other-SYNTHETIC_FIXTURE", root);
    expect(await defaultCandidates("subq", { root, registryPath: subqReg })).toMatchObject({ pins: ["Other", "dynacom"], pool: true });
    writeFileSync(subqReg, JSON.stringify({ version: 1, identities: [entry("keyless"), entry("gone", { retired: true })] }));
    expect(await defaultCandidates("subq", { root, registryPath: subqReg })).toMatchObject({ pins: [], pool: false });
    // No registry at all: no accounts, no pool.
    expect(await defaultCandidates("subq", { root, registryPath: join(dir, "missing.json") })).toMatchObject({ pins: [], pool: false });
  });

  test("a revoked claude login gets no pin app, and a pool of only revoked members gets no pool app", async () => {
    writeFileSync(reg, JSON.stringify({ version: 1, identities: [entry("alice"), entry("bob"), entry("pool1", { swapPool: { accounts: ["bob"] } })] }));
    member("alice");
    member("bob");
    expect(await defaultCandidates("claude", { root, registryPath: reg })).toMatchObject({ pins: ["alice", "bob"], pool: true });
    await revoke("bob");
    const c = await defaultCandidates("claude", { root, registryPath: reg });
    expect(c.pins).toEqual(["alice"]);
    // The only pool member has a dead login: no live member, no pool app.
    expect(c.pool).toBe(false);
  });

  test("a pool with one live and one revoked member still gets its pool app", async () => {
    writeFileSync(reg, JSON.stringify({ version: 1, identities: [entry("alice"), entry("bob"), entry("pool1", { swapPool: { accounts: ["alice", "bob"] } })] }));
    member("alice");
    member("bob");
    await revoke("bob");
    expect(await defaultCandidates("claude", { root, registryPath: reg })).toMatchObject({ pins: ["alice"], pool: true });
  });

  test("a registry with no swap pool gets a pool app when one live signed-in login exists, as the gateway pool rule says", async () => {
    writeFileSync(reg, JSON.stringify({ version: 1, identities: [entry("alice"), entry("bob")] }));
    expect((await defaultCandidates("claude", { root, registryPath: reg })).pool).toBe(false);
    member("alice");
    expect(await defaultCandidates("claude", { root, registryPath: reg })).toMatchObject({ pins: ["alice"], pool: true });
    await revoke("alice");
    expect((await defaultCandidates("claude", { root, registryPath: reg })).pool).toBe(false);
  });

  test("a pool member named by an alias counts as that live identity", async () => {
    writeFileSync(reg, JSON.stringify({ version: 1, identities: [entry("alice", { aliases: ["ally"] }), entry("pool1", { swapPool: { accounts: ["ally"] } })] }));
    member("alice");
    const c = await defaultCandidates("claude", { root, registryPath: reg });
    expect(c.pool).toBe(true);
    expect(await c.canonical!("ally")).toBe("alice");
  });

  test("a gemini login that needs a new sign-in gets no app", async () => {
    writeFileSync(reg, JSON.stringify({ version: 1, identities: [entry("alice"), entry("carol")] }));
    const grant = (tag: string) => JSON.stringify({ accessToken: `at-${tag}-SYNTHETIC_FIXTURE`, refreshToken: `rt-${tag}-SYNTHETIC_FIXTURE`, expiresAt: Date.now() + 3_600_000, projectId: "proj-synthetic", mintedAt: Date.parse("2026-11-01T00:00:00.000Z") });
    for (const name of ["alice", "carol"]) {
      mkdirSync(join(root, "gemini", name), { recursive: true });
      writeFileSync(join(root, "gemini", name, "antigravity.json"), grant(name));
    }
    await writeGeminiRevoked("carol", `rt-carol-SYNTHETIC_FIXTURE`, "invalid_grant", () => new Date("2026-11-29T00:00:00.000Z"), root);
    expect(await geminiCandidates(root, [reg])).toMatchObject({ pins: ["alice"], pool: true });
  });

  test("a missing member store is reported once as an ensure error, not silence", async () => {
    const saved = process.env.AIS_GATEWAY_MEMBERS_DIR;
    process.env.AIS_GATEWAY_MEMBERS_DIR = join(dir, "no-such-store");
    try {
      const e = new GatewayAppsEnsurer({ admin: ADMIN, secretsPath, fetch: fakeFetch(), kubectl: async () => ({ code: 0, stderr: "" }), log: (l) => logs.push(l), now: () => clock });
      const r = await e.run();
      expect(r.failed).toHaveLength(1);
      expect(e.status().error).toContain("member store is missing");
      await e.run();
      await e.run();
      expect(logs.filter((l) => l.includes("member store is missing"))).toHaveLength(1);
      expect(existsSync(join(dir, "no-such-store"))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.AIS_GATEWAY_MEMBERS_DIR;
      else process.env.AIS_GATEWAY_MEMBERS_DIR = saved;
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

  test("POST /api/gateway/apps/ensure creates agents-kimi when kimi has an active member", async () => {
    const app = appWith({ gatewayEnsure: ensurer({ kimi: { pins: ["dynacom"], pool: true } }) });
    const res = await app.request("/api/gateway/apps/ensure", { method: "POST", headers: mutating, body: JSON.stringify({ provider: "kimi" }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { created: Array<{ name: string; provider: string }>; failed: unknown[] };
    expect(body.failed).toEqual([]);
    expect(body.created.map((c) => c.name)).toEqual(["agents-kimi", "t3-kimi-dynacom"]);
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

  test("saving zai, bedrock or grokbuild keys triggers the ensure for that provider and identity", async () => {
    const seen: unknown[] = [];
    const rows = new Map<string, { path: string; kind: "registry" | "derived" | "login" | "marker"; account: string | null; version: number; updatedAt: string; sha256: string; content: Buffer }>();
    const addRow = (path: string, kind: "registry" | "derived", value: unknown) => {
      rows.set(path, { path, kind, account: null, version: 1, updatedAt: new Date(clock).toISOString(), sha256: "0".repeat(64), content: Buffer.from(JSON.stringify(value)) });
    };
    addRow(".zai/identities.json", "registry", { version: 1, identities: [{ name: "z1", label: "z1", configDir: "~/.zai/identities/z1" }] });
    addRow(".ais/bedrock/identities.json", "derived", { version: 1, identities: [{ name: "b1", label: "b1", configDir: "~/.ais/gateway-members/bedrock/b1" }] });
    addRow(".ais/grokbuild/identities.json", "derived", { version: 1, identities: [{ name: "g1", label: "g1", configDir: "~/.ais/gateway-members/grokbuild/g1" }] });
    const fakeStore = {
      list: async () => [...rows.values()].map(({ path, kind, account, version, updatedAt, sha256 }) => ({ path, kind, account, version, updatedAt, sha256 })),
      get: async (paths: string[]) => paths.flatMap((p) => (rows.has(p) ? [rows.get(p)!] : [])),
      put: async (path: string, content: Buffer, opts: { account: string | null; kind: "registry" | "derived" | "login" | "marker" }) => {
        rows.set(path, { path, kind: opts.kind, account: opts.account, version: 2, updatedAt: new Date(clock).toISOString(), sha256: "0".repeat(64), content });
        return { ok: true as const, version: 2 };
      },
      close: async () => {},
    };
    const app = appWith({
      gatewayRegistry: { store: fakeStore },
      gatewayEnsure: { run: async () => ({ at: "", created: [], existing: [], failed: [] }), status: () => ({ pendingDelivery: [] }), trigger: (scope) => void seen.push(scope) },
    });
    expect((await app.request("/api/auth/zai-key", { method: "POST", headers: mutating, body: JSON.stringify({ tool: "zai", identity: "z1", apiKey: "zai-SYNTHETIC_FIXTURE" }) })).status).toBe(200);
    expect((await app.request("/api/auth/bedrock-key", { method: "POST", headers: mutating, body: JSON.stringify({ identity: "b1", apiKey: "bk-SYNTHETIC_FIXTURE", region: "us-east-1" }) })).status).toBe(200);
    expect((await app.request("/api/auth/grokbuild-key", { method: "POST", headers: mutating, body: JSON.stringify({ identity: "g1", apiKey: "gb-SYNTHETIC_FIXTURE" }) })).status).toBe(200);
    expect(seen).toEqual([
      { provider: "zai", identity: "z1" },
      { provider: "bedrock", identity: "b1" },
      { provider: "grokbuild", identity: "g1" },
    ]);
  });

  test("a failed run shows on the apps list as ensureError", async () => {
    const e = ensurer({ gemini: { pins: [], pool: true } }, { kubectl: async () => ({ code: 1, stderr: "no access" }) });
    await e.run();
    const app = appWith({ gatewayEnsure: e, gatewayApps: { list: async () => ({ configured: true, apps: [], consumers: [], defaultReservePercent: 100 }) } });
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

describe("localllm ensure", () => {
  test("ENSURE_PROVIDERS includes localllm with openai style and defaultCandidates follows AIS_LOCAL_LLM_URL", async () => {
    expect(ENSURE_PROVIDERS.localllm).toEqual({ style: "openai" });
    expect(await defaultCandidates("localllm", { env: {} })).toEqual({ pins: [], pool: false });
    expect(await defaultCandidates("localllm", { env: { AIS_LOCAL_LLM_URL: "http://local-llm.example.invalid:8080/v1" } })).toEqual({ pins: [], pool: true });
  });

  test("ensures agents-localllm pool app when AIS_LOCAL_LLM_URL is set and skips when unset", async () => {
    const off = await ensurer({ localllm: { pins: [], pool: false } }).run({ provider: "localllm" });
    expect(off.created).toEqual([]);
    expect(off.failed).toEqual([]);

    const on = await ensurer({ localllm: { pins: [], pool: true } }).run({ provider: "localllm" });
    expect(on.created).toEqual([{ name: "agents-localllm", provider: "localllm", target: { kind: "pool" } }]);
    expect(on.failed).toEqual([]);
    const created = apps.find((a) => a.name === "agents-localllm");
    expect(created).toMatchObject({ provider: "localllm", style: "openai", target: { kind: "pool" }, consumer: "agents" });
  });
});

describe("basalt ensure", () => {
  test("ENSURE_PROVIDERS includes basalt with openai style and defaultCandidates defaults on unless AIS_BASALT_UPSTREAM is empty", async () => {
    expect(ENSURE_PROVIDERS.basalt).toEqual({ style: "openai" });
    expect(await defaultCandidates("basalt", { env: {} })).toEqual({ pins: [], pool: true });
    expect(await defaultCandidates("basalt", { env: { AIS_BASALT_UPSTREAM: "" } })).toEqual({ pins: [], pool: false });
    expect(await defaultCandidates("basalt", { env: { AIS_BASALT_UPSTREAM: "http://basalt.example.invalid:8080" } })).toEqual({ pins: [], pool: true });
  });

  test("ensures agents-basalt pool app when basalt is active and skips when disabled", async () => {
    const off = await ensurer({ basalt: { pins: [], pool: false } }).run({ provider: "basalt" });
    expect(off.created).toEqual([]);
    expect(off.failed).toEqual([]);

    const on = await ensurer({ basalt: { pins: [], pool: true } }).run({ provider: "basalt" });
    expect(on.created).toEqual([{ name: "agents-basalt", provider: "basalt", target: { kind: "pool" } }]);
    expect(on.failed).toEqual([]);
    const created = apps.find((a) => a.name === "agents-basalt");
    expect(created).toMatchObject({ provider: "basalt", style: "openai", target: { kind: "pool" }, consumer: "agents" });
  });
});
