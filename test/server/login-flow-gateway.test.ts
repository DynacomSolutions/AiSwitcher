import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteAllOptions } from "../../src/cli/identities/route-all.ts";
import type { HomeFileMeta, HomeStoreClient } from "../../src/gateway/home-store.ts";
import { writeHeartbeat } from "../../src/identities/gateway-heartbeat.ts";
import { classifyLogin, refreshFingerprint, refreshOf } from "../../src/identities/gateway-routed.ts";
import { memberDir } from "../../src/identities/gateway-members.ts";
import { readLoginRevoked, recordLoginRevoked } from "../../src/identities/gateway-revoked.ts";
import { adoptLoginIntoGateway, LoginFlowManager } from "../../src/server/login-flows.ts";
import { gatewayAdoptLoginContent } from "../../src/server/gateway-login.ts";
import { authStatus } from "../../src/server/auth.ts";
import { HttpError } from "../../src/server/types.ts";
import type { ToolConfig } from "../../src/identities/types.ts";

/** A portal sign-in on a gateway-routed identity must end with the gateway using the new login, or say plainly that it did not. */

const CODEX_KEY = "aisg_SYNTHETIC_FIXTURE_codex_key";
const CLAUDE_KEY = "aisg_SYNTHETIC_FIXTURE_claude_key";
const jwt = (exp: number, accountId?: string) =>
  `${btoa(JSON.stringify({ alg: "none" }))}.${btoa(JSON.stringify({ exp, ...(accountId ? { "https://api.openai.com/auth": { chatgpt_account_id: accountId } } : {}) }))}.sig`;
const codexLogin = (n: string, lastRefresh: string, account = "acct-1") =>
  JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: "x", access_token: jwt(Math.floor(Date.now() / 1000) + 864_000, account), refresh_token: `rt-SYNTHETIC_FIXTURE-${n}`, account_id: account }, last_refresh: lastRefresh });
const claudeLogin = (n: string, expiresAt: number) => JSON.stringify({ claudeAiOauth: { accessToken: `sk-ant-SYNTHETIC_FIXTURE-${n}`, refreshToken: `rt-SYNTHETIC_FIXTURE-${n}`, expiresAt, scopes: ["user:inference"] } });
const claudeJson = (uuid: string) => JSON.stringify({ oauthAccount: { accountUuid: uuid } });
const OLD = "2030-01-01T00:00:00.000Z";
const NEW = "2030-01-05T00:00:00.000Z";
const fp = (n: string) => refreshFingerprint(`rt-SYNTHETIC_FIXTURE-${n}`).slice(0, 8);

let home: string;
let folder: string;
let routeOpts: RouteAllOptions;
let savedDir: string | undefined;

const codexCfg = (): ToolConfig => ({
  toolName: "codex",
  realBinaryName: "codex",
  envVarName: "CODEX_HOME",
  globalMemoryProjection: "codex-developer-instructions",
  identitiesJsonPath: join(home, ".codex", "identities.json"),
  identitiesRootDir: join(home, ".codex", "identities"),
});

/** A fresh heartbeat from a member-store gateway that holds the account but has not renewed it (its login is dead). */
async function heartbeat(over: { held?: readonly string[]; ageMs?: number; memberStore?: boolean; renewed?: boolean } = {}) {
  const keys = over.held ?? ["codex/work", "claude/work"];
  await writeHeartbeat(
    {
      version: 1,
      passAt: new Date(Date.now() - (over.ageMs ?? 1000)).toISOString(),
      held: Object.fromEntries(keys.map((k) => [k, over.renewed ? { lastSuccessAt: new Date().toISOString() } : {}])),
      ...(over.memberStore === false ? {} : { memberStore: true }),
    },
    join(home, "heartbeat.json"),
  );
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ais-login-gw-"));
  savedDir = process.env.AIS_GATEWAY_MEMBERS_DIR;
  process.env.AIS_GATEWAY_MEMBERS_DIR = join(home, "members");
  folder = join(home, ".codex", "identities", "work");
  await mkdir(folder, { recursive: true });
  await mkdir(join(home, "proc"), { recursive: true });
  await writeFile(join(home, ".codex", "identities.json"), JSON.stringify({ version: 1, identities: [{ name: "work", label: "work", configDir: folder }] }));
  await writeFile(join(home, "secrets"), `AIS_GATEWAY_APP_AGENTS_CODEX_TOKEN=${CODEX_KEY}\nAIS_GATEWAY_APP_AGENTS_CLAUDE_TOKEN=${CLAUDE_KEY}\n`);
  // routed: the folder holds the gateway entry, the member store holds the (dead) login
  await writeFile(join(folder, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: CODEX_KEY, aisGatewayRouting: { host: "h", at: 1, fingerprints: [] } }));
  await mkdir(memberDir("codex", "work"), { recursive: true });
  await writeFile(join(memberDir("codex", "work"), "auth.json"), codexLogin("dead", OLD));
  await recordLoginRevoked("codex", "work", "token_revoked", fp("dead"));
  await heartbeat();
  routeOpts = {
    registries: { codex: join(home, ".codex", "identities.json"), claude: join(home, ".claude", "identities.json"), grok: join(home, "none-g.json"), kimi: join(home, "none-k.json"), pi: join(home, "none-p.json") },
    secretsPath: join(home, "secrets"),
    memberRoot: join(home, "members"),
    heartbeatPath: join(home, "heartbeat.json"),
    home,
    procRoot: join(home, "proc"),
    port: 47140,
    hostname: "test-host",
    out: () => {},
  };
});
afterEach(async () => {
  if (savedDir === undefined) delete process.env.AIS_GATEWAY_MEMBERS_DIR;
  else process.env.AIS_GATEWAY_MEMBERS_DIR = savedDir;
  await rm(home, { recursive: true, force: true });
});

/** Runs the pure HTTP Codex device-code flow returning the tokens from `written`. */
function manager(written: string, over: { adopt?: boolean; exitAfter?: Promise<unknown>; flowTimeoutMs?: number } = {}) {
  const parsed = JSON.parse(written) as {
    tokens: { id_token: string; access_token: string; refresh_token: string };
    last_refresh: string;
  };
  const nowMs = Date.parse(parsed.last_refresh);
  return new LoginFlowManager({
    pollIntervalMs: 5,
    devicePollIntervalMs: 5,
    now: () => (Number.isFinite(nowMs) ? nowMs : Date.now()),
    ...(over.flowTimeoutMs ? { flowTimeoutMs: over.flowTimeoutMs } : {}),
    resolveIdentity: async () => ({ cfg: codexCfg(), configDir: folder, identityName: "work" }),
    oauthFetch: (async (url: string) => {
      if (url.endsWith("/deviceauth/usercode")) {
        return Response.json({ device_auth_id: "da-SYNTHETIC_FIXTURE", user_code: "ABCD-EFGH", interval: 1 });
      }
      if (url.endsWith("/deviceauth/token")) {
        if (over.exitAfter) await over.exitAfter;
        return Response.json({
          authorization_code: "ac-SYNTHETIC_FIXTURE",
          code_challenge: "cc-SYNTHETIC_FIXTURE",
          code_verifier: "cv-SYNTHETIC_FIXTURE",
        });
      }
      if (url.endsWith("/oauth/token")) {
        return Response.json({
          id_token: parsed.tokens.id_token,
          access_token: parsed.tokens.access_token,
          refresh_token: parsed.tokens.refresh_token,
        });
      }
      throw new Error(`unexpected url: ${url}`);
    }) as unknown as typeof fetch,
    adoptLogin: over.adopt === false ? async () => undefined : (t, n, d) => adoptLoginIntoGateway(t, n, d, routeOpts),
  });
}

async function portalLogin(written: string, adopt = true) {
  const m = manager(written, { adopt });
  const flow = await m.start("codex", "work");
  for (let i = 0; i < 300 && m.get(flow.flowId).status !== "completed" && m.get(flow.flowId).status !== "failed"; i++) await Bun.sleep(10);
  return m.get(flow.flowId);
}

const storeText = () => readFile(join(memberDir("codex", "work"), "auth.json"), "utf8");
const folderText = () => readFile(join(folder, "auth.json"), "utf8");

describe("portal sign-in on a gateway-routed codex identity", () => {
  test("before: the portal reports the dead login as revoked", async () => {
    const e = (await authStatus([codexCfg()])).entries[0]!;
    expect(e.state).toBe("expired");
    expect(e.detail).toContain("re-login required");
  });

  test("without the hand-over the new login sits in the folder and the gateway keeps reading the dead copy", async () => {
    const flow = await portalLogin(codexLogin("new", NEW), false);
    expect(flow.status).toBe("completed");
    expect(classifyLogin("codex", await folderText())).toBe("login");
    expect(refreshOf("codex", await storeText())).toBe("rt-SYNTHETIC_FIXTURE-dead");
  });

  test("the new login of the same account reaches the member store, the folder gets the gateway entry back, the revoked marker ends", async () => {
    const flow = await portalLogin(codexLogin("new", NEW));
    expect(flow.status).toBe("completed");
    expect(flow.note).toBeUndefined();
    expect(refreshOf("codex", await storeText())).toBe("rt-SYNTHETIC_FIXTURE-new");
    expect(classifyLogin("codex", await folderText())).toBe("gateway");
    expect(readLoginRevoked("codex", "work")).toBeUndefined();
    const e = (await authStatus([codexCfg()])).entries[0]!;
    expect(e.state).toBe("ok");
    expect(e.detail).toContain("via gateway member store");
  });

  test("a different account is the owner's choice: the store is replaced (old copy backed up), the folder gets the entry, the flow says who", async () => {
    const flow = await portalLogin(codexLogin("other", NEW, "acct-2"));
    expect(flow.status).toBe("completed");
    expect(flow.note).toBeUndefined();
    expect(flow.gateway?.outcome).toBe("adopted");
    expect(flow.gateway?.message).toContain("work now uses acct-2 (was acct-1)");
    expect(flow.gateway?.accountChange).toEqual({ from: "acct-1", to: "acct-2" });
    expect(refreshOf("codex", await storeText())).toBe("rt-SYNTHETIC_FIXTURE-other");
    expect(classifyLogin("codex", await folderText())).toBe("gateway");
    const backups = readdirSync(memberDir("codex", "work")).filter((f) => f.startsWith("auth.json.pre-gateway."));
    expect(backups.length).toBe(1);
    expect(readFileSync(join(memberDir("codex", "work"), backups[0]!), "utf8")).toContain("rt-SYNTHETIC_FIXTURE-dead");
  });

  test("a login that is not provably fresher still replaces the store copy: the owner signed in", async () => {
    const flow = await portalLogin(codexLogin("older", "2029-12-01T00:00:00.000Z"));
    expect(flow.gateway?.outcome ?? "adopted").toBe("adopted");
    expect(flow.note).toBeUndefined();
    expect(refreshOf("codex", await storeText())).toBe("rt-SYNTHETIC_FIXTURE-older");
    expect(classifyLogin("codex", await folderText())).toBe("gateway");
  });

  test("an identity the gateway does not hold (no store copy) is left alone", async () => {
    await rm(memberDir("codex", "work"), { recursive: true, force: true });
    const plain = codexLogin("plain", NEW);
    const flow = await portalLogin(plain);
    expect(flow.status).toBe("completed");
    expect(flow.note).toBeUndefined();
    expect(JSON.parse(await folderText())).toEqual(JSON.parse(plain));
  });

  for (const [label, hb, expected] of [
    ["no heartbeat", "none", "no gateway heartbeat"],
    ["a stale heartbeat", { ageMs: 3 * 3_600_000 }, "stale"],
    ["a gateway built before the member store", { memberStore: false }, "predates the member store"],
    ["a gateway that does not hold the account", { held: ["codex/other"] }, "does not hold this account"],
  ] as const) {
    test(`${label}: an owner sign-in is never refused for the heartbeat (${expected})`, async () => {
      if (hb === "none") await rm(join(home, "heartbeat.json"));
      else await heartbeat(hb);
      const flow = await portalLogin(codexLogin("new", NEW));
      expect(flow.note).toBeUndefined();
      expect(classifyLogin("codex", await folderText())).toBe("gateway");
      expect(refreshOf("codex", await storeText())).toBe("rt-SYNTHETIC_FIXTURE-new");
    });
  }

  test("a gateway that renewed the dead login before is accepted too", async () => {
    await heartbeat({ renewed: true });
    const flow = await portalLogin(codexLogin("new", NEW));
    expect(flow.note).toBeUndefined();
    expect(refreshOf("codex", await storeText())).toBe("rt-SYNTHETIC_FIXTURE-new");
  });

  test("a session that appears right after the switch is reported, not claimed as success", async () => {
    await writeFile(join(folder, "auth.json"), codexLogin("new", NEW));
    let started = false;
    const opts: RouteAllOptions = {
      ...routeOpts,
      now: () => {
        // routingNow runs under the locks once the store holds the new login, after the session check: a codex session starts here
        if (!started && readFileSync(join(memberDir("codex", "work"), "auth.json"), "utf8").includes("rt-SYNTHETIC_FIXTURE-new")) {
          started = true;
          const dir = join(home, "proc", "4401");
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "cmdline"), "/usr/bin/codex\0resume\0");
          writeFileSync(join(dir, "environ"), `PATH=/x\0CODEX_HOME=${folder}`);
        }
        return Date.now();
      },
    };
    const result = await adoptLoginIntoGateway("codex", "work", folder, opts);
    expect(started).toBe(true);
    expect(result?.outcome).toBe("attention");
    expect(result?.message).toContain("WARNING");
    expect(result?.message).toContain("4401");
  });
});

describe("the flow while the hand-over runs", () => {
  test("a flow in its hand-over cannot time out or be cancelled", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const m = new LoginFlowManager({
      pollIntervalMs: 5,
      devicePollIntervalMs: 5,
      flowTimeoutMs: 40,
      resolveIdentity: async () => ({ cfg: codexCfg(), configDir: folder, identityName: "work" }),
      oauthFetch: (async (url: string) => {
        if (url.endsWith("/deviceauth/usercode")) {
          return Response.json({ device_auth_id: "da-SYNTHETIC_FIXTURE", user_code: "ABCD-EFGH", interval: 1 });
        }
        if (url.endsWith("/deviceauth/token")) {
          return Response.json({ authorization_code: "ac-SYNTHETIC_FIXTURE", code_verifier: "cv-SYNTHETIC_FIXTURE" });
        }
        return Response.json({
          id_token: "id-SYNTHETIC_FIXTURE",
          access_token: jwt(Math.floor(Date.now() / 1000) + 3600, "acct-1"),
          refresh_token: "rt-SYNTHETIC_FIXTURE-new",
        });
      }) as unknown as typeof fetch,
      adoptLogin: async () => {
        await gate;
        return undefined;
      },
    });
    const flow = await m.start("codex", "work");
    await Bun.sleep(120); // well past the flow timeout
    expect(m.get(flow.flowId).status).not.toBe("failed");
    expect(m.get(flow.flowId).error).toBeUndefined();
    expect(() => m.cancel(flow.flowId)).toThrow(HttpError);
    expect(m.get(flow.flowId).status).not.toBe("cancelled");
    release();
    for (let i = 0; i < 100 && m.get(flow.flowId).status !== "completed"; i++) await Bun.sleep(10);
    expect(m.get(flow.flowId).status).toBe("completed");
  });
});

describe("portal sign-in on a gateway-routed claude identity", () => {
  const LATER = Date.parse("2031-01-01T00:00:00Z");
  const EARLIER = Date.parse("2030-01-01T00:00:00Z");
  let cfolder: string;
  const cstore = () => memberDir("claude", "work");

  async function seedClaude(opts: { storeAccount?: string | null } = {}) {
    cfolder = join(home, ".claude", "identities", "work");
    await mkdir(cfolder, { recursive: true });
    await writeFile(join(home, ".claude", "identities.json"), JSON.stringify({ version: 1, identities: [{ name: "work", label: "work", configDir: cfolder }] }));
    await writeFile(join(cfolder, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: CLAUDE_KEY, scopes: [] } }));
    await mkdir(cstore(), { recursive: true });
    await writeFile(join(cstore(), ".credentials.json"), claudeLogin("dead", EARLIER));
    if (opts.storeAccount !== null) await writeFile(join(cstore(), ".claude.json"), claudeJson(opts.storeAccount ?? "uuid-1"));
    await recordLoginRevoked("claude", "work", "invalid_grant", fp("dead"));
  }
  /** What `claude auth login` leaves in the folder. */
  async function signIn(expiresAt: number, uuid = "uuid-1") {
    await writeFile(join(cfolder, ".credentials.json"), claudeLogin("new", expiresAt));
    await writeFile(join(cfolder, ".claude.json"), claudeJson(uuid));
  }
  const folderKind = async () => classifyLogin("claude", await readFile(join(cfolder, ".credentials.json"), "utf8"));
  const storeRefresh = async () => refreshOf("claude", await readFile(join(cstore(), ".credentials.json"), "utf8"));

  test("a fresher login of the same account reaches the store and the folder gets the gateway entry back", async () => {
    await seedClaude();
    await signIn(LATER);
    expect(await adoptLoginIntoGateway("claude", "work", cfolder, routeOpts)).toBeUndefined();
    expect(await storeRefresh()).toBe("rt-SYNTHETIC_FIXTURE-new");
    expect(await folderKind()).toBe("gateway");
    expect(readLoginRevoked("claude", "work")).toBeUndefined();
  });

  test("a login that is not fresher still replaces the store copy", async () => {
    await seedClaude();
    await signIn(EARLIER);
    expect(await adoptLoginIntoGateway("claude", "work", cfolder, routeOpts)).toBeUndefined();
    expect(await folderKind()).toBe("gateway");
    expect(await storeRefresh()).toBe("rt-SYNTHETIC_FIXTURE-new");
  });

  test("a store copy with no account record: replaced, the message names no old account", async () => {
    await seedClaude({ storeAccount: null });
    await signIn(LATER);
    expect(await adoptLoginIntoGateway("claude", "work", cfolder, routeOpts)).toBeUndefined();
    expect(await folderKind()).toBe("gateway");
    expect(await storeRefresh()).toBe("rt-SYNTHETIC_FIXTURE-new");
  });

  test("a different account: store replaced, backup made, account record and revoked marker handled, result says now uses B (was A)", async () => {
    await seedClaude();
    await writeFile(join(cstore(), ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "uuid-1", emailAddress: "alice@example.test" } }));
    await writeFile(join(cfolder, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "uuid-2", emailAddress: "bob@example.test" } }));
    await writeFile(join(cfolder, ".credentials.json"), claudeLogin("new", EARLIER));
    const result = await adoptLoginIntoGateway("claude", "work", cfolder, routeOpts);
    expect(result?.outcome).toBe("adopted");
    expect(result?.message).toContain("work now uses bob@example.test (was alice@example.test)");
    expect(await storeRefresh()).toBe("rt-SYNTHETIC_FIXTURE-new");
    expect(await folderKind()).toBe("gateway");
    expect(JSON.parse(await readFile(join(cstore(), ".claude.json"), "utf8")).oauthAccount.accountUuid).toBe("uuid-2");
    expect(readdirSync(cstore()).some((f) => f.startsWith(".credentials.json.pre-gateway."))).toBe(true);
    expect(readLoginRevoked("claude", "work")).toBeUndefined();
  });

  test("an owner sign-in cannot end as 'gateway not updated': sessions are reported, a missing key is an error", async () => {
    await seedClaude();
    await signIn(LATER, "uuid-2");
    await mkdir(join(home, "proc", "4402"), { recursive: true });
    await writeFile(join(home, "proc", "4402", "cmdline"), "/usr/bin/claude\0");
    await writeFile(join(home, "proc", "4402", "environ"), `PATH=/x\0CLAUDE_CONFIG_DIR=${cfolder}`);
    const busy = await adoptLoginIntoGateway("claude", "work", cfolder, routeOpts);
    expect(busy?.outcome).toBe("attention");
    expect(busy?.message).toContain("4402");
    expect(await storeRefresh()).toBe("rt-SYNTHETIC_FIXTURE-new");
    expect(await folderKind()).toBe("gateway");
    // No gateway key anywhere: a real error, not a soft refusal.
    await seedClaude();
    await signIn(LATER);
    await writeFile(join(home, "secrets"), "");
    const noKey = await adoptLoginIntoGateway("claude", "work", cfolder, routeOpts);
    expect(noKey?.outcome).toBe("error");
    expect(await folderKind()).toBe("login");
  });
});

describe("gateway mode direct-to-store persistence (zero pod disk writes)", () => {
  interface MemRow {
    content: Buffer;
    account: string | null;
    kind: HomeFileMeta["kind"];
    version: number;
  }

  function makeMemStore(initial: Record<string, { content: string; account?: string | null; kind?: HomeFileMeta["kind"] }> = {}) {
    const rows = new Map<string, MemRow>();
    const puts: Array<{ path: string; account: string | null; kind: HomeFileMeta["kind"]; expectedVersion: number | null | undefined }> = [];
    let counter = 0;
    let failPuts: (() => Error) | undefined;
    for (const [path, v] of Object.entries(initial)) {
      rows.set(path, {
        content: Buffer.from(v.content, "utf8"),
        account: v.account ?? null,
        kind: v.kind ?? "registry",
        version: ++counter,
      });
    }
    const meta = (path: string, r: MemRow): HomeFileMeta => ({
      path,
      account: r.account,
      kind: r.kind,
      version: r.version,
      sha256: "0",
    });
    const store: Pick<HomeStoreClient, "list" | "get" | "put" | "close"> = {
      list: async () => [...rows.entries()].map(([path, r]) => meta(path, r)),
      get: async (paths) =>
        paths.flatMap((path) => {
          const r = rows.get(path);
          return r ? [{ ...meta(path, r), content: r.content }] : [];
        }),
      put: async (path, content, opts) => {
        if (failPuts) throw failPuts();
        const cur = rows.get(path);
        const exp = opts.expectedVersion;
        const ok = exp === undefined || (exp === null ? cur === undefined : cur?.version === exp);
        if (!ok) {
          return { ok: false as const, ...(cur ? { current: meta(path, cur) } : {}) };
        }
        const nextVer = ++counter;
        rows.set(path, { content: Buffer.from(content), account: opts.account, kind: opts.kind, version: nextVer });
        puts.push({ path, account: opts.account, kind: opts.kind, expectedVersion: exp });
        return { ok: true as const, version: nextVer };
      },
      close: async () => {},
    };
    return {
      store,
      rows,
      puts,
      text: (path: string) => rows.get(path)?.content.toString("utf8"),
      failNextPuts: (fn: () => Error) => {
        failPuts = fn;
      },
    };
  }

  const kimiName = "SYNTHETIC_FIXTURE-device";
  const kimiDir = join(homedir(), ".kimi-code", "identities", kimiName);
  const kimiRow = `.kimi-code/identities/${kimiName}/credentials/kimi-code.json`;
  const kimiGrant = {
    access_token: "at-SYNTHETIC_FIXTURE-kimi", refresh_token: "rt-SYNTHETIC_FIXTURE-kimi", expires_in: 900,
  };
  function kimiDevice(reply: () => Response | Promise<Response>, verification = "https://auth.kimi.com/verify") {
    const m = makeMemStore({
      ".kimi-code/identities.json": {
        content: JSON.stringify({ version: 1, identities: [{ name: kimiName, label: "Test", configDir: kimiDir }] }),
      },
      [kimiRow]: { kind: "login", account: `kimi/${kimiName}`, content: "previous" },
    });
    const calls: string[] = [];
    const signedIn: string[] = [];
    const mgr = new LoginFlowManager({
      gatewayStore: { store: m.store }, devicePollIntervalMs: 1, now: () => Date.parse(NEW),
      resolveBin: () => { throw new Error("No CLI in the console image"); },
      ensureDir: async () => { throw new Error("No local folder"); },
      onSignedIn: (tool, name) => signedIn.push(`${tool}/${name}`),
      oauthFetch: (async (input: string, init: RequestInit) => {
        const body = init.body as URLSearchParams;
        calls.push(new URL(input).pathname);
        if (!body.get("client_id") || init.redirect !== "error" || init.method !== "POST") throw new Error("Invalid request");
        if (input.endsWith("/device_authorization")) return Response.json({
          verification_uri_complete: verification, device_code: "dc-SYNTHETIC_FIXTURE-private",
          user_code: "uc-SYNTHETIC_FIXTURE-public", expires_in: 600, interval: 5,
        });
        if (body.get("grant_type") !== "urn:ietf:params:oauth:grant-type:device_code"
          || body.get("device_code") !== "dc-SYNTHETIC_FIXTURE-private") throw new Error("Invalid grant");
        return reply();
      }) as unknown as typeof fetch,
    });
    const end = async (id: string) => {
      while (mgr.get(id).status === "waiting") await Bun.sleep(1);
      return mgr.get(id);
    };
    return { m, mgr, calls, signedIn, end };
  }

  test("Kimi device approval replaces the gateway login without a CLI, disk copy or token in the response", async () => {
    let pending = true;
    const { m, mgr, calls, signedIn, end } = kimiDevice(() => {
      if (!pending) return Response.json(kimiGrant);
      pending = false;
      return Response.json({ error: "authorization_pending" }, { status: 400 });
    });
    const flow = await mgr.start("kimi", kimiName);
    expect(flow.status).toBe("waiting");
    expect(flow.deviceCode).toBe("uc-SYNTHETIC_FIXTURE-public");
    expect(flow.authUrl).toBe("https://auth.kimi.com/verify");
    expect(JSON.stringify(flow)).not.toContain("dc-SYNTHETIC_FIXTURE-private");
    await expect(mgr.start("kimi", kimiName)).rejects.toMatchObject({ status: 409 });
    const done = await end(flow.flowId);
    expect(done.gateway?.outcome).toBe("adopted");
    expect(calls).toEqual(["/api/oauth/device_authorization", "/api/oauth/token", "/api/oauth/token"]);
    expect(JSON.parse(m.text(kimiRow)!)).toMatchObject({ ...kimiGrant, expires_at: Date.parse(NEW) / 1000 + 900 });
    expect(m.puts).toEqual([{ path: kimiRow, account: `kimi/${kimiName}`, kind: "login", expectedVersion: 2 }]);
    expect(signedIn).toEqual([`kimi/${kimiName}`]);
    expect(existsSync(kimiDir)).toBe(false);
    expect(JSON.stringify(mgr.list())).not.toContain(kimiGrant.access_token);
    expect(JSON.stringify(mgr.list())).not.toContain(kimiGrant.refresh_token);
  });

  test("Kimi cancellation prevents a late approval from replacing the login", async () => {
    const response = Promise.withResolvers<Response>();
    const { mgr, m, calls } = kimiDevice(() => response.promise);
    const flow = await mgr.start("kimi", kimiName);
    while (calls.length < 2) await Bun.sleep(1);
    mgr.cancel(flow.flowId);
    response.resolve(Response.json(kimiGrant));
    await Bun.sleep(1);
    expect(mgr.get(flow.flowId).status).toBe("cancelled");
    expect(m.puts).toHaveLength(0);
  });

  test("Kimi rejects foreign verification URLs and reports failed storage without a success signal", async () => {
    const bad = kimiDevice(() => Response.json(kimiGrant), "https://example.com/verify");
    expect((await bad.mgr.start("kimi", kimiName)).status).toBe("failed");
    expect(bad.calls).toHaveLength(1);
    const { mgr, m, signedIn, end } = kimiDevice(() => Response.json(kimiGrant));
    m.failNextPuts(() => new Error(kimiGrant.refresh_token));
    const done = await end((await mgr.start("kimi", kimiName)).flowId);
    expect(done.gateway?.outcome).toBe("error");
    expect(JSON.stringify(done)).not.toContain(kimiGrant.refresh_token);
    expect(signedIn).toEqual([]);
    expect(m.text(kimiRow)).toBe("previous");
  });

  for (const error of ["access_denied", "expired_token", "incomplete"]) {
    test(`Kimi ${error} keeps the previous login and suppresses the raw error`, async () => {
      const { mgr, m, end } = kimiDevice(() => error === "incomplete"
        ? Response.json({ access_token: kimiGrant.access_token })
        : Response.json({ error, error_description: kimiGrant.access_token }, { status: 400 }));
      const done = await end((await mgr.start("kimi", kimiName)).flowId);
      expect(done.status).toBe("failed");
      expect(JSON.stringify(done)).not.toContain(kimiGrant.access_token);
      expect(m.puts).toHaveLength(0);
    });
  }

  test("codex device-code flow in gateway mode writes directly to PostgreSQL store with zero disk writes", async () => {
    const previousMembers = process.env.AIS_GATEWAY_MEMBERS_DIR;
    delete process.env.AIS_GATEWAY_MEMBERS_DIR;
    try {
      const ghostDir = join(homedir(), ".codex", "identities", "gw-zero-disk-device");
      const m = makeMemStore({
        ".codex/identities.json": {
          content: JSON.stringify({ version: 1, identities: [{ name: "gw-zero-disk-device", label: "GW", configDir: ghostDir }] }),
          kind: "registry",
        },
      });
      const ensureDirCalls: string[] = [];
      const mgr = new LoginFlowManager({
        gatewayStore: { store: m.store },
        devicePollIntervalMs: 5,
        now: () => Date.parse("2030-06-01T12:00:00.000Z"),
        resolveBin: () => undefined,
        ensureDir: async (d) => {
          ensureDirCalls.push(d);
          throw new Error("should not create directory in gateway mode");
        },
        oauthFetch: (async (url: string) => {
          if (url.endsWith("/deviceauth/usercode")) {
            return Response.json({ device_auth_id: "da-SYNTHETIC_FIXTURE", user_code: "DEV1-CODE", interval: 1 });
          }
          if (url.endsWith("/deviceauth/token")) {
            return Response.json({ authorization_code: "ac-SYNTHETIC_FIXTURE", code_verifier: "cv-SYNTHETIC_FIXTURE" });
          }
          return Response.json({
            id_token: jwt(Math.floor(Date.now() / 1000) + 3600, "acct-gw-device"),
            access_token: jwt(Math.floor(Date.now() / 1000) + 3600, "acct-gw-device"),
            refresh_token: "rt-SYNTHETIC_FIXTURE-gw-device",
          });
        }) as unknown as typeof fetch,
      });

      const flow = await mgr.start("codex", "gw-zero-disk-device");
      expect(flow.status).toBe("waiting");
      expect(flow.authUrl).toBe("https://auth.openai.com/codex/device");
      expect(flow.deviceCode).toBe("DEV1-CODE");

      for (let i = 0; i < 200 && mgr.get(flow.flowId).status !== "completed" && mgr.get(flow.flowId).status !== "failed"; i++) {
        await Bun.sleep(5);
      }
      const done = mgr.get(flow.flowId);
      expect(done.status).toBe("completed");
      expect(done.gateway?.outcome).toBe("adopted");
      expect(ensureDirCalls).toEqual([]);
      expect(existsSync(ghostDir)).toBe(false);

      const stored = m.text(".ais/gateway-members/codex/gw-zero-disk-device/auth.json");
      expect(stored).toBeDefined();
      const parsed = JSON.parse(stored!) as { auth_mode: string; OPENAI_API_KEY: null; tokens: Record<string, string>; last_refresh: string };
      expect(parsed.auth_mode).toBe("chatgpt");
      expect(parsed.OPENAI_API_KEY).toBeNull();
      expect(parsed.tokens.account_id).toBe("acct-gw-device");
      expect(parsed.tokens.refresh_token).toBe("rt-SYNTHETIC_FIXTURE-gw-device");
      expect(parsed.last_refresh).toBe("2030-06-01T12:00:00.000Z");
    } finally {
      if (previousMembers !== undefined) process.env.AIS_GATEWAY_MEMBERS_DIR = previousMembers;
    }
  });

  test("codex browser PKCE flow in gateway mode writes replaced-login marker before rotating refresh token and touches zero disk", async () => {
    const previousMembers = process.env.AIS_GATEWAY_MEMBERS_DIR;
    delete process.env.AIS_GATEWAY_MEMBERS_DIR;
    try {
      const ghostDir = join(homedir(), ".codex", "identities", "gw-zero-disk-browser");
      const memberRow = ".ais/gateway-members/codex/gw-zero-disk-browser/auth.json";
      const m = makeMemStore({
        ".codex/identities.json": {
          content: JSON.stringify({
            version: 1,
            identities: [{ name: "gw-zero-disk-browser", label: "GW", configDir: ghostDir, codexLoginMethod: "browser" }],
          }),
          kind: "registry",
        },
        [memberRow]: {
          content: codexLogin("old-browser", OLD, "acct-old"),
          account: "codex/gw-zero-disk-browser",
          kind: "login",
        },
      });
      const mgr = new LoginFlowManager({
        gatewayStore: { store: m.store },
        resolveBin: () => undefined,
        ensureDir: async () => {
          throw new Error("should not create directory in gateway mode");
        },
        oauthFetch: (async () =>
          Response.json({
            id_token: jwt(Math.floor(Date.now() / 1000) + 3600, "acct-new"),
            access_token: jwt(Math.floor(Date.now() / 1000) + 3600, "acct-new"),
            refresh_token: "rt-SYNTHETIC_FIXTURE-new-browser",
          })) as unknown as typeof fetch,
      });

      const flow = await mgr.start("codex", "gw-zero-disk-browser");
      expect(flow.status).toBe("waiting");
      expect(flow.acceptsPaste).toBe(true);
      const state = new URL(flow.authUrl!).searchParams.get("state")!;
      const done = await mgr.submit(
        flow.flowId,
        `http://localhost:1455/auth/callback?code=cb-SYNTHETIC_FIXTURE&state=${encodeURIComponent(state)}`,
      );
      expect(done.status).toBe("completed");
      expect(done.gateway?.outcome).toBe("adopted");
      expect(existsSync(ghostDir)).toBe(false);

      expect(m.puts.map((p) => [p.path.split("/").at(-1), p.kind])).toEqual([
        ["login-replaced.json", "marker"],
        ["auth.json", "login"],
      ]);
      const markerText = m.text(".ais/gateway-members/codex/gw-zero-disk-browser/login-replaced.json")!;
      expect(JSON.parse(markerText).fingerprints).toHaveLength(1);
      expect(markerText).not.toContain("rt-SYNTHETIC_FIXTURE-old-browser");
      expect(refreshOf("codex", m.text(memberRow))).toBe("rt-SYNTHETIC_FIXTURE-new-browser");
    } finally {
      if (previousMembers !== undefined) process.env.AIS_GATEWAY_MEMBERS_DIR = previousMembers;
    }
  });

  test("claude PKCE flow in gateway mode writes .claude.json and .credentials.json directly to store with replaced-login marker and zero disk writes", async () => {
    const previousMembers = process.env.AIS_GATEWAY_MEMBERS_DIR;
    delete process.env.AIS_GATEWAY_MEMBERS_DIR;
    try {
      const ghostDir = join(homedir(), ".claude", "identities", "gw-zero-disk-claude");
      const credRow = ".ais/gateway-members/claude/gw-zero-disk-claude/.credentials.json";
      const m = makeMemStore({
        ".claude/identities.json": {
          content: JSON.stringify({
            version: 1,
            identities: [{ name: "gw-zero-disk-claude", label: "GW Claude", configDir: ghostDir }],
          }),
          kind: "registry",
        },
        [credRow]: {
          content: claudeLogin("old-claude", 1),
          account: "claude/gw-zero-disk-claude",
          kind: "login",
        },
      });
      const mgr = new LoginFlowManager({
        gatewayStore: { store: m.store },
        now: () => 1_700_000_000_000,
        resolveBin: () => undefined,
        ensureDir: async () => {
          throw new Error("should not create directory in gateway mode");
        },
        oauthFetch: (async () =>
          Response.json({
            access_token: "sk-ant-oat01-SYNTHETIC_FIXTURE_GW",
            refresh_token: "sk-ant-ort01-SYNTHETIC_FIXTURE_GW_NEW",
            expires_in: 28800,
            scope: "user:profile user:inference user:voice",
            account: { uuid: "acct-SYNTHETIC_FIXTURE_GW", email_address: "gw@example.com" },
          })) as unknown as typeof fetch,
      });

      const flow = await mgr.start("claude", "gw-zero-disk-claude");
      const state = new URL(flow.authUrl!).searchParams.get("state")!;
      const done = await mgr.submit(flow.flowId, `code-SYNTHETIC_FIXTURE#${state}`);
      expect(done.status).toBe("completed");
      expect(done.gateway?.outcome).toBe("adopted");
      expect(existsSync(ghostDir)).toBe(false);

      expect(m.puts.map((p) => [p.path.split("/").at(-1), p.kind])).toEqual([
        ["login-replaced.json", "marker"],
        [".claude.json", "login"],
        [".credentials.json", "login"],
      ]);
      const creds = JSON.parse(m.text(credRow)!) as { claudeAiOauth: { accessToken: string; refreshToken: string; scopes: string[] } };
      expect(creds.claudeAiOauth.accessToken).toBe("sk-ant-oat01-SYNTHETIC_FIXTURE_GW");
      expect(creds.claudeAiOauth.refreshToken).toBe("sk-ant-ort01-SYNTHETIC_FIXTURE_GW_NEW");
      expect(creds.claudeAiOauth.scopes).toEqual(["user:profile", "user:inference", "user:voice"]);
      const acctJson = JSON.parse(m.text(".ais/gateway-members/claude/gw-zero-disk-claude/.claude.json")!) as { oauthAccount: { emailAddress: string } };
      expect(acctJson.oauthAccount.emailAddress).toBe("gw@example.com");
    } finally {
      if (previousMembers !== undefined) process.env.AIS_GATEWAY_MEMBERS_DIR = previousMembers;
    }
  });

  test("gatewayAdoptLoginContent reports store failure honestly without touching disk", async () => {
    const previousMembers = process.env.AIS_GATEWAY_MEMBERS_DIR;
    delete process.env.AIS_GATEWAY_MEMBERS_DIR;
    try {
      const m = makeMemStore();
      m.failNextPuts(() => new Error("gateway store API unreachable"));
      const out = await gatewayAdoptLoginContent("codex", "c1", { "auth.json": codexLogin("x", NEW) }, { store: m.store });
      expect(out.outcome).toBe("error");
      expect(out.message).toContain("gateway store did not take the new login");
      expect(out.message).not.toContain("rt-SYNTHETIC_FIXTURE-x");
    } finally {
      if (previousMembers !== undefined) process.env.AIS_GATEWAY_MEMBERS_DIR = previousMembers;
    }
  });
});
