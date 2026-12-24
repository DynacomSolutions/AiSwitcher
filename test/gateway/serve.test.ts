import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createAlerter } from "../../src/gateway/alerts.ts";
import { createGatewayApp, styleForPath } from "../../src/gateway/app.ts";
import { MemoryAutoResetStore } from "../../src/gateway/auto-reset-store.ts";
import { codexAutoResetPools, instrumentRefresh, keepAliveOnce, trackedHeartbeatWrite, recoverOnSuccess, startGateway, type GatewayHooks } from "../../src/gateway/serve.ts";
import { MemoryResetCreditInvalidations } from "../../src/gateway/reset-credit-cache.ts";
import { MemoryRefreshBackend } from "../../src/gateway/refresh-guard.ts";
import { OAuthRefreshError } from "../../src/identities/oauth-refresh.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { MemoryUsageReadings } from "../../src/gateway/usage-readings.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";
import { watchFollowers } from "./follower-watch.ts";

const ADMIN = "adm-test-value-0001-0123456789abcdef";
const enc = new TextEncoder();
const UPSTREAM_CRED = ["upstream", "cred", "fixture"].join("-");
const WRONG_TOKEN = ["aisg", "abcdefgh", "wrongwrong"].join("_");

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

let upstream: ReturnType<typeof Bun.serve>;
let release: () => void;
let gate: Promise<void>;
let store: CapturingStore;
let started: Array<{ stop(): Promise<void> }>;
let alerts: Array<{ kind: string; key: string }>;
let exits: number[];
let accountSeen: Array<{ method: string; path: string; auth: string | null; body: string }>;
let migrateFails: boolean;
let credFails: boolean;
let origWarn: typeof console.warn;
let origInfo: typeof console.info;
let origErr: typeof console.error;

const app: GatewayApp = {
  name: "web",
  owner: "o",
  namespace: "agents", consumer: "agents",
  provider: "claude",
  style: "anthropic",
  target: { kind: "pin", identity: "id1" },
  state: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
};

async function seed(): Promise<string> {
  await store.putApp(app);
  const t = generateToken();
  await store.addToken({ app: "web", prefix: t.prefix, hash: t.hash, createdAt: app.createdAt });
  return t.token;
}

function hooks(over: Partial<GatewayHooks> = {}): GatewayHooks {
  return {
    host: "127.0.0.1",
    refreshBackend: new MemoryRefreshBackend(),
    migrate: async () => {
      if (migrateFails) throw new Error("connect ECONNREFUSED");
    },
    openStore: () => store,
    creds: {
      get: async (_p: string, identity: string) => {
        if (credFails) throw new Error("no credential");
        return { identity, accessToken: UPSTREAM_CRED };
      },
      refreshAfter401: async () => ({ identity: "id1", accessToken: "x" }),
    } as unknown as GatewayHooks["creds"],
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, init);
    }) as typeof fetch,
    usageFor: async () => undefined,
    poolMembers: async () => ["id1"],
    notify: (a) => void alerts.push({ kind: a.kind, key: a.key }),
    warmBackoff: { initialMs: 10, maxMs: 20 },
    ledger: { max: 1000, flushMs: 3_600_000 },
    refreshIntervalMs: 3_600_000,
    exit: (code) => void exits.push(code),
    // The production settle phase waits for 2 s of quiet; the tests do not.
    drain: { settleQuietMs: 30, settleMaxMs: 300 },
    ...over,
  };
}

async function boot(over: Partial<GatewayHooks> = {}, handleSignals = false) {
  const g = await startGateway({ port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken: ADMIN, handleSignals }, hooks({ noHeartbeat: true, ...over }));
  started.push(g);
  return g;
}
const base = (g: { port: number }) => `http://127.0.0.1:${g.port}`;
const status = (url: string) => fetch(url).then((r) => r.status, () => 0);
async function waitFor(fn: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await Bun.sleep(10);
  }
  throw new Error("waitFor timed out");
}

beforeEach(() => {
  store = new CapturingStore();
  started = [];
  alerts = [];
  exits = [];
  accountSeen = [];
  migrateFails = false;
  credFails = false;
  gate = new Promise<void>((r) => (release = r));
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const pathname = new URL(req.url).pathname;
      if (pathname.startsWith("/api/")) {
        accountSeen.push({ method: req.method, path: pathname + new URL(req.url).search, auth: req.headers.get("authorization"), body: await req.text() });
        if (pathname === "/api/oauth/profile") return Response.json({ organization: { uuid: "org-member-0000" } });
        if (pathname.endsWith("/reset_rate_limits")) return Response.json({ result: "reset" });
        return Response.json({ five_hour: null, cedar_ember: { eligible: true, grants: [{ id: "grant-1", resets_left: 1 }], next_grant_id: null } });
      }
      if (new URL(req.url).pathname.endsWith("/slow")) {
        return gate.then(() => new Response("{}", { headers: { "content-type": "application/json" } }));
      }
      if (new URL(req.url).pathname.endsWith("/stream")) {
        return new Response(
          new ReadableStream({
            async start(c) {
              c.enqueue(enc.encode('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3,"output_tokens":1}}}\n\n'));
              await gate;
              c.enqueue(enc.encode('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":9}}\n\n'));
              c.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response('{"ok":true,"usage":{"input_tokens":2,"output_tokens":4}}', { headers: { "content-type": "application/json" } });
    },
  });
  origWarn = console.warn;
  origInfo = console.info;
  origErr = console.error;
  console.warn = () => {};
  console.info = () => {};
  console.error = () => {};
});

afterEach(async () => {
  release();
  for (const g of started) await g.stop().catch(() => undefined);
  await upstream.stop(true);
  console.warn = origWarn;
  console.info = origInfo;
  console.error = origErr;
  process.removeAllListeners("SIGTERM");
  process.removeAllListeners("SIGINT");
});

describe("serve lifecycle", () => {
  test("cold start without db stays unready", async () => {
    migrateFails = true;
    const g = await boot();
    expect(await status(`${base(g)}/healthz`)).toBe(200);
    await Bun.sleep(80);
    expect(await status(`${base(g)}/readyz`)).toBe(503);
    expect((await fetch(`${base(g)}/web/v1/messages`, { method: "POST" })).status).toBe(503);
    migrateFails = false;
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
  });

  describe("CONNECT listener readiness", () => {
    const fakeProxy = { port: 4321, stop: async () => {} };
    const metricsOf = async (g: { port: number }): Promise<string> => (await fetch(`${base(g)}/metrics`)).text();
    const text = (url: string) => fetch(url).then(async (r) => ({ status: r.status, body: await r.text() }));
    async function bootConnect(over: Partial<GatewayHooks>) {
      const g = await startGateway({ port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken: ADMIN, connect: { port: 0, tlsDir: "/unused" } }, hooks({ noHeartbeat: true, connectRetry: { initialMs: 5, maxMs: 20 }, ...over }));
      started.push(g);
      return g;
    }

    test("a failed start is retried and logged, /readyz is 503 until it listens, and the metrics follow", async () => {
      const errors: string[] = [];
      console.error = (...a: unknown[]) => void errors.push(a.join(" "));
      let calls = 0;
      let succeed = false;
      const g = await bootConnect({
        startConnectProxy: async () => {
          calls += 1;
          if (!succeed) throw Object.assign(new Error("address already in use"), { code: "EADDRINUSE" });
          return fakeProxy;
        },
      });
      expect(g.connectPort).toBeUndefined();
      await waitFor(() => calls >= 3);
      expect(await text(`${base(g)}/readyz`)).toEqual({ status: 503, body: "connect proxy not listening\n" });
      expect(await status(`${base(g)}/healthz`)).toBe(200); // far inside the 5 minute limit
      const down = await metricsOf(g);
      expect(down).toContain("ais_gateway_connect_proxy_up 0\n");
      expect(down).toContain("ais_gateway_ready 0\n"); // the metric agrees with /readyz
      expect(g.ready()).toBe(false);
      expect(down).toMatch(/ais_gateway_connect_proxy_start_failures_total [3-9]\d*\n/);
      expect(errors.filter((e) => e.includes("connect proxy not started (Error EADDRINUSE)")).length).toBeGreaterThanOrEqual(3);
      succeed = true;
      await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
      const up = await metricsOf(g);
      expect(up).toContain("ais_gateway_connect_proxy_up 1\n");
      expect(up).toContain("ais_gateway_connect_proxy_down_seconds 0\n");
      expect(up).toContain("ais_gateway_ready 1\n");
      expect(g.ready()).toBe(true);
      expect(g.connectPort).toBe(4321); // read after the retry succeeded
      const settled = calls;
      await Bun.sleep(60);
      expect(calls).toBe(settled); // no further attempt once it listens
    });

    test("a start that works first time keeps /readyz 200 and the gauge at 1", async () => {
      const g = await bootConnect({ startConnectProxy: async () => fakeProxy });
      await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
      expect(g.connectPort).toBe(4321);
      expect(await metricsOf(g)).toContain("ais_gateway_connect_proxy_up 1\n");
    });

    test("/healthz answers 503 only after the CONNECT proxy was down for the limit, and recovers when it listens", async () => {
      let clock = Date.parse("2026-11-26T00:00:00.000Z");
      let succeed = false;
      const g = await bootConnect({
        now: () => new Date(clock),
        startConnectProxy: async () => {
          if (!succeed) throw new Error("no certificate");
          return fakeProxy;
        },
        connectRetry: { initialMs: 5, maxMs: 20 },
      });
      expect(await status(`${base(g)}/healthz`)).toBe(200);
      clock += 299_000;
      expect(await status(`${base(g)}/healthz`)).toBe(200);
      clock += 1_000;
      expect(await text(`${base(g)}/healthz`)).toEqual({ status: 503, body: "connect proxy not listening for 300 s\n" });
      expect(await metricsOf(g)).toContain("ais_gateway_connect_proxy_down_seconds 300\n");
      succeed = true;
      await waitFor(async () => (await status(`${base(g)}/healthz`)) === 200);
    });

    test("stop ends the retries, and a start that finishes while stopping is closed with force", async () => {
      let calls = 0;
      const stopped: Array<boolean | undefined> = [];
      let finish!: () => void;
      const slow = new Promise<void>((r) => (finish = r));
      const g = await bootConnect({
        startConnectProxy: async () => {
          calls += 1;
          if (calls < 2) throw new Error("not yet");
          await slow;
          return { port: 4322, stop: async (force?: boolean) => void stopped.push(force) };
        },
      });
      await waitFor(() => calls === 2);
      const stopping = g.stop();
      finish();
      await stopping;
      // Closed at least once, always with force (a second stop of the same proxy is safe).
      expect(stopped.length).toBeGreaterThanOrEqual(1);
      expect(stopped.every((f) => f === true)).toBe(true);
      const settled = calls;
      await Bun.sleep(60);
      expect(calls).toBe(settled);
    });

    test("a listener that dies after start makes the replica not ready, then it is restarted and ready again", async () => {
      let clock = Date.parse("2026-11-26T00:00:00.000Z");
      const downs: Array<() => void> = [];
      const stops: Array<boolean | undefined> = [];
      let port = 5000;
      let healthy = true;
      const g = await bootConnect({
        now: () => new Date(clock),
        startConnectProxy: async (o) => {
          if (!healthy) throw new Error("still failing");
          downs.push(() => o.onDown?.("closed"));
          return { port: port++, stop: async (force?: boolean) => void stops.push(force) };
        },
      });
      expect(g.connectPort).toBe(5000);
      await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
      healthy = false;
      downs[0]!();
      expect(g.ready()).toBe(false);
      expect(g.connectPort).toBeUndefined();
      expect(await text(`${base(g)}/readyz`)).toEqual({ status: 503, body: "connect proxy not listening\n" });
      expect(await metricsOf(g)).toContain("ais_gateway_connect_proxy_up 0\n");
      expect(stops).toEqual([true]); // the dead proxy was closed
      clock += 300_000;
      expect(await status(`${base(g)}/healthz`)).toBe(503); // down for the limit: the kubelet restarts the container
      healthy = true;
      await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
      expect(g.connectPort).toBe(5001);
      expect(await status(`${base(g)}/healthz`)).toBe(200);
      downs[0]!(); // a second report from the old proxy is ignored
      expect(g.ready()).toBe(true);
    });

    test("a start that hangs is given up after the attempt limit, and a late finish is closed", async () => {
      const stops: Array<boolean | undefined> = [];
      let calls = 0;
      let finish!: () => void;
      const hang = new Promise<void>((r) => (finish = r));
      const g = await bootConnect({
        connectRetry: { initialMs: 5, maxMs: 20, attemptTimeoutMs: 30 },
        startConnectProxy: async () => {
          calls += 1;
          if (calls === 1) {
            await hang;
            return { port: 6000, stop: async (force?: boolean) => void stops.push(force) };
          }
          return { port: 6001, stop: async () => {} };
        },
      });
      await waitFor(() => g.connectPort === 6001); // the first attempt timed out; a second one worked
      expect(await metricsOf(g)).toContain("ais_gateway_connect_proxy_start_failures_total 1\n");
      finish();
      await waitFor(() => stops.length === 1);
      expect(stops).toEqual([true]);
      expect(g.connectPort).toBe(6001);
    });

    test("the refused CONNECT counter is present at 0 for every reason once a proxy is configured and counts what the proxy reports", async () => {
      let report: ((label: string) => void) | undefined;
      const g = await bootConnect({
        startConnectProxy: (async (o: { onRefusal?: (label: string) => void }) => {
          report = o.onRefusal;
          return fakeProxy;
        }) as never,
      });
      await waitFor(() => report !== undefined);
      const before = await metricsOf(g);
      for (const reason of ["private", "node", "bad-host", "agy-allowlist", "no-deny-list"]) expect(before).toContain(`ais_gateway_connect_refused_total{reason="${reason}"} 0\n`);
      expect(before).toContain("# TYPE ais_gateway_connect_refused_total counter");
      report!("private");
      report!("private");
      report!("no-deny-list");
      report!("made-up");
      const after = await metricsOf(g);
      expect(after).toContain('ais_gateway_connect_refused_total{reason="private"} 2\n');
      expect(after).toContain('ais_gateway_connect_refused_total{reason="no-deny-list"} 1\n');
      expect(after).toContain('ais_gateway_connect_refused_total{reason="other"} 1\n');
      expect(after).toContain('ais_gateway_connect_refused_total{reason="node"} 0\n');
    });

    test("without a CONNECT proxy configured nothing changes: /readyz and /healthz answer 200 and the gauge is absent", async () => {
      const g = await boot();
      await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
      expect(await text(`${base(g)}/readyz`)).toMatchObject({ status: 200 });
      expect(await status(`${base(g)}/healthz`)).toBe(200);
      const m = await metricsOf(g);
      expect(m).not.toContain("ais_gateway_connect_proxy_up ");
      expect(m).not.toContain("ais_gateway_connect_refused_total");
      expect(m).toContain("ais_gateway_connect_proxy_start_failures_total 0\n");
    });
  });

  test("the CONNECT proxy forwards a reset-credit view and redeem with the member's login, and refuses an unknown gateway token", async () => {
    const token = await seed();
    const tlsDir = await mkdtemp(join(tmpdir(), "gw-connect-tls-"));
    const sh = (cmd: string): void => void Bun.spawnSync(["sh", "-c", cmd], { cwd: tlsDir });
    sh("openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout ca.key -out ca.crt -days 2 -subj /CN=ca -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign 2>/dev/null");
    sh("openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout tls.key -out leaf.csr -subj /CN=api.anthropic.com 2>/dev/null");
    sh("printf 'subjectAltName=DNS:api.anthropic.com\\n' > ext && openssl x509 -req -in leaf.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile ext -out tls.crt 2>/dev/null");
    const g = await startGateway({ port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken: ADMIN, connect: { port: 0, tlsDir } }, hooks({ noHeartbeat: true }));
    started.push(g);
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    expect(g.connectPort).toBeGreaterThan(0);
    const ask = async (bearer: string, req: { method?: string; path?: string; body?: string } = {}): Promise<{ status: number; body: string }> => {
      const net = await import("node:net");
      const tls = await import("node:tls");
      const sock = net.connect(g.connectPort!, "127.0.0.1");
      await new Promise<void>((r) => sock.once("connect", () => r()));
      sock.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nhost: api.anthropic.com:443\r\n\r\n");
      await new Promise<void>((r) => sock.once("data", () => r()));
      const secure = tls.connect({ socket: sock, servername: "api.anthropic.com", ca: await Bun.file(join(tlsDir, "ca.crt")).text() });
      await new Promise<void>((r, j) => (secure.once("secureConnect", () => r()), secure.once("error", j)));
      const payload = req.body ?? "";
      secure.write(`${req.method ?? "GET"} ${req.path ?? "/api/oauth/usage?cedar_ember=1&skip_spend=1"} HTTP/1.1\r\nhost: api.anthropic.com\r\nauthorization: Bearer ${bearer}\r\nuser-agent: claude-cli/2.1.321\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(payload)}\r\nconnection: close\r\n\r\n${payload}`);
      const raw = await new Promise<string>((r) => {
        let out = "";
        secure.on("data", (d: Buffer) => (out += d.toString()));
        secure.on("close", () => r(out));
      });
      return { status: Number(/^HTTP\/1\.1 (\d+)/.exec(raw)?.[1]), body: raw.slice(raw.indexOf("\r\n\r\n") + 4) };
    };
    const view = await ask(token);
    expect(view.status).toBe(200);
    expect(view.body).toContain("grant-1");
    expect(accountSeen[0]).toMatchObject({ method: "GET", path: "/api/oauth/usage?cedar_ember=1&skip_spend=1", auth: `Bearer ${UPSTREAM_CRED}` });
    const redeem = await ask(token, { method: "POST", path: "/api/organizations/org-stale-0000/reset_rate_limits", body: '{"program":"cedar_ember","grant_id":"grant-1","request_id":"r1"}' });
    expect(redeem.status).toBe(200);
    expect(redeem.body).toContain("reset");
    const sent = accountSeen.find((c) => c.method === "POST")!;
    expect(sent.path).toBe("/api/organizations/org-member-0000/reset_rate_limits"); // the stale org was replaced by the member's
    expect(sent.auth).toBe(`Bearer ${UPSTREAM_CRED}`);
    expect(sent.body).toContain("grant-1");
    expect(accountSeen.every((c) => !(c.auth ?? "").includes("aisg_"))).toBe(true);
    const before = accountSeen.length;
    expect((await ask(WRONG_TOKEN.padEnd(57, "x"))).status).toBe(401);
    expect(accountSeen).toHaveLength(before);
  });

  test("ready after warm-up", async () => {
    await seed();
    const g = await boot();
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
  });

  test("an app pinned to a missing identity does not make the gateway unready", async () => {
    const token = await seed();
    await store.putApp({ ...app, name: "broken", target: { kind: "pin", identity: "missing" } });
    const t2 = generateToken();
    await store.addToken({ app: "broken", prefix: t2.prefix, hash: t2.hash, createdAt: app.createdAt });
    const base0 = hooks().creds as { get(p: string, i: string): Promise<unknown> };
    const g = await boot({
      creds: {
        get: async (p: string, i: string) => {
          if (i === "missing") throw new Error("unknown identity");
          return base0.get(p, i);
        },
        refreshAfter401: async () => ({ identity: "x", accessToken: "x" }),
      } as unknown as GatewayHooks["creds"],
    });
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const ok = await fetch(`${base(g)}/web/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" }, body: "{}" });
    expect(ok.status).toBe(200);
    const bad = await fetch(`${base(g)}/broken/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${t2.token}`, "user-agent": "claude-cli/2.1.321" }, body: "{}" });
    expect(bad.status).toBe(502);
    await waitFor(async () => (await (await fetch(`${base(g)}/metrics`)).text()).includes("ais_gateway_credential_unreadable_total"));
    const text = await (await fetch(`${base(g)}/metrics`)).text();
    expect(text).toContain('ais_gateway_credential_unreadable_total{app="broken",provider="claude",identity="missing"} 1');
  });

  test("a revoke on one replica stops the old token on the other at once, and the name cannot be reused", async () => {
    const token = await seed();
    const a = await boot();
    const b = await boot();
    for (const g of [a, b]) await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const call = (g: { port: number }) => fetch(`${base(g)}/web/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" }, body: "{}" });
    expect((await call(a)).status).toBe(200);
    expect((await call(b)).status).toBe(200);
    const admin = (g: { adminPort: number }, path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${g.adminPort}${path}`, { ...init, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" } });
    expect((await admin(a, "/apps/web/revoke", { method: "POST" })).status).toBe(200);
    // The refresh timer is an hour long here, so only the change notice can update B.
    await waitFor(async () => (await call(b)).status === 401);
    expect((await call(a)).status).toBe(401);
    const put = await admin(b, "/apps/web", { method: "PUT", body: JSON.stringify({ owner: "o", namespace: "agents", consumer: "agents", provider: "claude", style: "anthropic", target: { kind: "pin", identity: "id1" } }) });
    expect(put.status).toBe(409);
    expect((await admin(b, "/apps/web/tokens", { method: "POST", body: "{}" })).status).toBe(409);
    expect((await call(a)).status).toBe(401);
    expect((await call(b)).status).toBe(401);
    expect((await store.getApp("web"))?.state).toBe("revoked");
  });

  test("admin token shorter than 32 characters fails startup without printing it", async () => {
    const short = "short-token-value";
    const err = await startGateway({ port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken: short }, hooks()).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("32");
    expect(err?.message).not.toContain(short);
  });

  test("warm-up finishing after stop does not start the cache refresh", async () => {
    let release2!: () => void;
    const hold = new Promise<void>((r) => (release2 = r));
    let listCalls = 0;
    const counting = new CapturingStore();
    counting.listApps = async () => {
      listCalls += 1;
      return [];
    };
    const g = await boot({ migrate: () => hold, openStore: () => counting, refreshIntervalMs: 20 });
    await g.stop();
    release2();
    await Bun.sleep(150);
    expect(listCalls).toBeLessThanOrEqual(1);
  });

  test("responses finishing while draining ask the client to close the connection", async () => {
    const token = await seed();
    const g = await boot({}, true);
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    let buf = "";
    let wake!: () => void;
    const got = new Promise<void>((r) => (wake = r));
    const sock = await Bun.connect({
      hostname: "127.0.0.1",
      port: g.port,
      socket: {
        data(_s, d) {
          buf += new TextDecoder().decode(d);
          if (buf.includes("\r\n\r\n")) wake();
        },
        open(s) {
          s.write(`POST /web/v1/messages/slow HTTP/1.1\r\nHost: x\r\nauthorization: Bearer ${token}\r\nuser-agent: claude-cli/2.1.321\r\ncontent-length: 2\r\n\r\n{}`);
        },
      },
    });
    await Bun.sleep(100);
    process.emit("SIGTERM");
    await Bun.sleep(50);
    release();
    await Promise.race([got, Bun.sleep(2000)]);
    sock.end();
    expect(buf).toContain("HTTP/1.1 200");
    expect(buf.toLowerCase()).toContain("connection: close");
  });

  test("database lost after warm keeps serving from cache", async () => {
    const token = await seed();
    const g = await boot();
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const broken = async (): Promise<never> => {
      throw new Error("db down");
    };
    store.getApp = broken;
    store.listApps = broken;
    store.tokensFor = broken;
    store.appendUsage = broken;
    const res = await fetch(`${base(g)}/web/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" }, body: "{}" });
    expect(res.status).toBe(200);
    expect(await status(`${base(g)}/readyz`)).toBe(200);
  });

  test("sigterm flips readiness, finishes in-flight stream, then exits", async () => {
    const token = await seed();
    const g = await boot({}, true);
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const res = await fetch(`${base(g)}/web/v1/messages/stream`, { method: "POST", headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" }, body: "{}" });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("message_start");

    process.emit("SIGTERM");
    // Readiness is false at once; the open connection can still ask.
    await Bun.sleep(100);
    expect(exits).toEqual([]);
    expect(await status(`${base(g)}/readyz`)).not.toBe(200);
    // The settle phase ends after a short quiet. Then a new client request is refused with a retryable 503, and the
    // probes still answer (the listener stays open until the stream ends).
    await waitFor(async () => (await status(`${base(g)}/web/v1/messages`)) === 503);
    const refused = await fetch(`${base(g)}/web/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" }, body: "{}" });
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("1");
    expect(refused.headers.get("connection")).toBe("close");
    expect(await status(`${base(g)}/healthz`)).toBe(200);
    const during = await (await fetch(`${base(g)}/metrics`)).text();
    expect(during).toContain("ais_gateway_draining 1");
    expect(during).toContain("ais_gateway_inflight_requests 1");
    expect(during).toContain('ais_gateway_drain_phase{phase="wait"} 1');
    expect(during).toMatch(/ais_gateway_drain_refused_total [1-9]/);
    expect(during).toContain("ais_gateway_drain_cut_streams_total 0");

    // The stream is still alive and completes.
    release();
    let rest = "";
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      rest += new TextDecoder().decode(r.value);
    }
    expect(rest).toContain("message_delta");
    await waitFor(() => exits.length > 0);
    expect(exits).toEqual([0]);
    // The ledger was flushed before exit.
    expect(store.written.length).toBe(1);
    expect(store.written[0]!.outputTokens).toBe(9);
  });
});

describe("drain phases", () => {
  test("the settle phase still serves a request that arrives, with connection: close, then new ones get a retryable 503", async () => {
    const token = await seed();
    const g = await boot({ drain: { settleQuietMs: 400, settleMaxMs: 5_000 } }, true);
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const stream = await fetch(`${base(g)}/web/v1/messages/stream`, { method: "POST", headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" }, body: "{}" });
    await stream.body!.getReader().read();

    process.emit("SIGTERM");
    await Bun.sleep(50);
    // Readiness fails at once, but a request that still arrives is served: kube-proxy may still send it here.
    expect(await status(`${base(g)}/readyz`)).toBe(503);
    const late = await fetch(`${base(g)}/web/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" }, body: "{}" });
    expect(late.status).toBe(200);
    expect(late.headers.get("connection")).toBe("close");
    await late.text();
    // After 400 ms without a new request the replica refuses, and it still holds the stream.
    // (No polling here: every request that arrives restarts the quiet time.)
    await Bun.sleep(700);
    expect(await status(`${base(g)}/web/v1/messages`)).toBe(503);
    expect(exits).toEqual([]);
    release();
    await waitFor(() => exits.length > 0);
    expect(exits).toEqual([0]);
  });

  test("with a drain ceiling the replica counts the stream it cuts, stays up for a scrape, then exits", async () => {
    const token = await seed();
    const g = await boot({ drain: { settleQuietMs: 20, settleMaxMs: 200, ceilingMs: 300, cutHoldMs: 600, pollMs: 20 } }, true);
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const stream = await fetch(`${base(g)}/web/v1/messages/stream`, { method: "POST", headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" }, body: "{}" });
    await stream.body!.getReader().read();
    const t0 = Date.now();
    process.emit("SIGTERM");
    // The gate stays shut: the stream outlives the ceiling.
    let seen = "";
    await waitFor(async () => {
      seen = await fetch(`${base(g)}/metrics`).then((r) => r.text(), () => "");
      return seen.includes("ais_gateway_drain_cut_streams_total 1");
    });
    expect(exits).toEqual([]);
    expect(seen).toContain("ais_gateway_drain_inflight_at_start 1");
    await waitFor(() => exits.length > 0, 5_000);
    expect(exits).toEqual([0]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  });

  test("a replica with nothing in flight leaves after the settle phase, not after a timer", async () => {
    await seed();
    const g = await boot({ drain: { settleQuietMs: 30, settleMaxMs: 300 } }, true);
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const t0 = Date.now();
    process.emit("SIGTERM");
    await waitFor(() => exits.length > 0);
    expect(exits).toEqual([0]);
    expect(Date.now() - t0).toBeLessThan(1_500);
  });
});

describe("metrics", () => {
  test("metrics expose counters without token or body content", async () => {
    const token = await seed();
    const g = await boot();
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const secretBody = "PROMPT-SECRET-TEXT";
    const ok = await fetch(`${base(g)}/web/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" }, body: JSON.stringify({ prompt: secretBody }) });
    expect(ok.status).toBe(200);
    await ok.text();
    await fetch(`${base(g)}/web/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${WRONG_TOKEN}` }, body: "{}" });
    await fetch(`${base(g)}/nosuchapp-${"x".repeat(20)}/v1/messages`, { method: "POST", body: "{}" });
    const text = await (await fetch(`${base(g)}/metrics`)).text();
    expect(text).toContain('ais_gateway_requests_total{app="web",provider="claude",identity="id1",status="ok",model="-",thought_level="none"} 1');
    expect(text).toContain('ais_gateway_tokens_total{app="web",provider="claude",identity="id1",kind="output",model="-",thought_level="none"} 4');
    expect(text).toContain('ais_gateway_rejections_total{app="web",reason="bad-token"} 1');
    expect(text).toContain('ais_gateway_rejections_total{app="-",reason="unknown-app"} 1');
    expect(text).toContain("ais_gateway_upstream_seconds_bucket");
    expect(text).toContain("ais_gateway_upstream_seconds_count 1");
    expect(text).toContain("ais_gateway_ledger_buffer_depth");
    expect(text).toContain("ais_gateway_ledger_dropped_total 0");
    expect(text).not.toContain(token);
    expect(text).not.toContain("aisg_");
    expect(text).not.toContain(secretBody);
    expect(text).not.toContain(UPSTREAM_CRED);
    expect(text).not.toContain("nosuchapp");
  });

  test("refresh counter and escaping", () => {
    const m = new PrometheusMetrics({ ledgerDepth: () => 3, ledgerDropped: () => 2 });
    m.refresh("claude", "refreshed");
    m.request({ app: 'we"b\n', provider: "claude", identity: "i", status: "ok", httpStatus: 200, latencyMs: 1500 });
    const text = m.render();
    expect(text).toContain('ais_gateway_refresh_total{provider="claude",outcome="refreshed"} 1');
    expect(text).toContain('app="we\\"b\\n"');
    expect(text).toContain("ais_gateway_ledger_buffer_depth 3");
    expect(text).toContain("ais_gateway_ledger_dropped_total 2");
    expect(text).toContain('ais_gateway_upstream_seconds_bucket{le="2.5"} 1');
    expect(text).toContain('ais_gateway_upstream_seconds_bucket{le="1"} 0');
  });
});

describe("owner alerts", () => {
  test("refresh failure alerts once until recovery", async () => {
    const seen: Array<{ kind: string; key: string }> = [];
    const alerter = createAlerter((a) => void seen.push({ kind: a.kind, key: a.key }));
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    let mode: "fail" | "throw" | "ok" = "fail";
    const refresh = instrumentRefresh(
      (async (_tool: string, id: { name: string }) => {
        if (mode === "throw") throw new Error("boom");
        return { tool: "claude", identity: id.name, outcome: mode === "fail" ? "failed" : "refreshed", written: [], writeFailures: [] };
      }) as never,
      { metrics, alerter },
    );
    const id = { name: "id1", label: "id1", configDir: "/x" } as never;
    await refresh("claude", id, {});
    await refresh("claude", id, {});
    mode = "throw";
    await refresh("claude", id, {}).catch(() => undefined);
    expect(seen).toEqual([{ kind: "refresh-failed", key: "claude/id1" }]);
    mode = "ok";
    await refresh("claude", id, {});
    mode = "fail";
    await refresh("claude", id, {});
    await refresh("claude", { name: "id2", label: "id2", configDir: "/y" } as never, {});
    expect(seen.map((s) => s.key)).toEqual(["claude/id1", "claude/id1", "claude/id2"]);
    const text = metrics.render();
    expect(text).toContain('ais_gateway_refresh_total{provider="claude",outcome="refreshed"} 1');
    expect(text).toContain('ais_gateway_refresh_total{provider="claude",outcome="failed"} 5');
  });

  test("ledger drops alert once until the buffer recovers", async () => {
    const seen: string[] = [];
    const down = new MemoryGatewayStore();
    let fail = true;
    down.appendUsage = async () => {
      if (fail) throw new Error("db down");
    };
    const ledger = new LedgerBuffer(down, { max: 2, flushMs: 3_600_000 });
    const alerter = createAlerter((a) => void seen.push(a.kind));
    const { watchLedger } = await import("../../src/gateway/alerts.ts");
    const check = watchLedger(ledger, alerter);
    const row = (n: number): UsageRow => ({ ts: "2026-11-02T00:00:00.000Z", app: "a", provider: "claude", identity: "i", inputTokens: n, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false });
    for (let i = 0; i < 5; i++) ledger.push(row(i));
    check();
    ledger.push(row(9));
    check();
    expect(seen).toEqual(["ledger-drop"]);
    fail = false;
    await ledger.flush();
    check();
    for (let i = 0; i < 5; i++) ledger.push(row(i));
    check();
    expect(seen).toEqual(["ledger-drop", "ledger-drop"]);
    await ledger.close();
  });
});

describe("rejection reasons", () => {
  test("rejections carry cap, model, reserve and no-headroom reasons", async () => {
    const mk = async (name: string, over: Partial<GatewayApp>): Promise<string> => {
      await store.putApp({ ...app, name, ...over });
      const t = generateToken();
      await store.addToken({ app: name, prefix: t.prefix, hash: t.hash, createdAt: app.createdAt });
      return t.token;
    };
    const tModel = await mk("modelled", { models: ["allowed-model"] });
    const tCap = await mk("capped", { dailyTokens: 5 });
    const tRes = await mk("reserved", { reservePercent: 50 });
    const tPool = await mk("pooled", { target: { kind: "pool" }, reservePercent: 50 });
    await store.appendUsage([{ ts: new Date().toISOString(), app: "capped", provider: "claude", identity: "id1", inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false }]);
    const g = await boot({ now: () => new Date(), usageFor: async (_p, i) => (i === "id1" ? { status: "live", maxUtilization: 99, capturedAt: new Date().toISOString() } : undefined) });
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const post = (name: string, token: string, b: object) => fetch(`${base(g)}/${name}/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" }, body: JSON.stringify(b) });
    expect((await post("modelled", tModel, { model: "other" })).status).toBe(403);
    expect((await post("capped", tCap, { model: "m" })).status).toBe(429);
    expect((await post("reserved", tRes, { model: "m" })).status).toBe(429);
    expect((await post("pooled", tPool, { model: "m" })).status).toBe(429);
    const text = await (await fetch(`${base(g)}/metrics`)).text();
    expect(text).toContain('ais_gateway_rejections_total{app="modelled",reason="model"} 1');
    expect(text).toContain('ais_gateway_rejections_total{app="capped",reason="daily_cap"} 1');
    expect(text).toContain('ais_gateway_rejections_total{app="reserved",reason="reserve"} 1');
    expect(text).toContain('ais_gateway_rejections_total{app="pooled",reason="no_headroom"} 1');
  });
});

describe("error shapes", () => {
  test("pre-auth errors use the app's provider shape when the app is known", async () => {
    await store.putApp(app);
    const deps = { store } as never;
    expect(await styleForPath(deps, "/web/v1/chat")).toBe("anthropic");
    expect(await styleForPath(deps, "/nope/v1/messages")).toBe("anthropic");
    expect(await styleForPath(deps, "/nope/v1/chat/completions")).toBe("openai");
  });

  test("starting-up 503 is OpenAI shaped when the app is unknown", async () => {
    migrateFails = true;
    const g = await boot();
    const res = await fetch(`${base(g)}/web/v1/chat/completions`, { method: "POST" });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error?: { type?: string } }).error?.type).toBe("server_error");
  });
});

describe("stream error metric", () => {
  const metrics = () => new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });

  test("a zero series exists before any error, then counts per app, provider, event and error type", () => {
    const m = metrics();
    expect(m.render()).toContain('ais_gateway_stream_errors_total{app="-",provider="-",event="none",error_type="none"} 0');
    m.streamError({ app: "headlamp-agent-codex2", provider: "codex", event: "response.failed", errorType: undefined });
    m.streamError({ app: "headlamp-agent-codex2", provider: "codex", event: "response.failed", errorType: undefined });
    m.streamError({ app: "k", provider: "claude", event: "error", errorType: "overloaded_error" });
    const out = m.render();
    expect(out).toContain('ais_gateway_stream_errors_total{app="headlamp-agent-codex2",provider="codex",event="response.failed",error_type="none"} 2');
    expect(out).toContain('ais_gateway_stream_errors_total{app="k",provider="claude",event="error",error_type="overloaded_error"} 1');
  });

  test("provider text never becomes an unbounded label", () => {
    const m = metrics();
    m.streamError({ app: "a", provider: "codex", event: "error", errorType: 'bad "type" with spaces\nand a very long tail'.repeat(5) });
    for (let i = 0; i < 60; i++) m.streamError({ app: "a", provider: "codex", event: "error", errorType: `t${i}` });
    const out = m.render();
    expect(out).toContain('error_type="other"');
    expect(out.split("\n").filter((l) => l.startsWith("ais_gateway_stream_errors_total{")).length).toBeLessThanOrEqual(43);
  });
});

describe("alert recovery", () => {
  test("a 200 for the identity clears its alert, so a later failure alerts again", () => {
    const seen: string[] = [];
    const alerter = createAlerter((a) => void seen.push(a.key));
    alerter.raise("refresh-failed", "claude/id1", "x");
    alerter.raise("refresh-failed", "claude/id1", "x");
    const m = recoverOnSuccess(new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 }), alerter);
    m.request({ app: "a", provider: "claude", identity: "id1", status: "upstream_error", httpStatus: 401, latencyMs: 1 });
    alerter.raise("refresh-failed", "claude/id1", "x");
    m.request({ app: "a", provider: "claude", identity: "id1", status: "ok", httpStatus: 200, latencyMs: 1 });
    alerter.raise("refresh-failed", "claude/id1", "x");
    expect(seen).toEqual(["claude/id1", "claude/id1"]);
  });

  test("a store read error alerts with a read-error message and no path; a degraded refresh alerts too", async () => {
    const seen: Array<{ kind: string; key: string; message: string }> = [];
    const alerter = createAlerter((a) => void seen.push({ kind: a.kind, key: a.key, message: a.message }));
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    let result: Record<string, unknown> = { outcome: "skipped-read-error", readError: true, unreadableStores: ["native"] };
    const refresh = instrumentRefresh((async (_t: string, id: { name: string }) => ({ tool: "claude", identity: id.name, written: [], writeFailures: [], detail: "/secret/path", ...result })) as never, { metrics, alerter });
    const id = { name: "r1", label: "r1", configDir: "/x" } as never;
    await refresh("claude", id, {});
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: "store-unreadable", key: "claude/r1" });
    expect(seen[0]!.message).toContain("could not be read");
    expect(seen[0]!.message).toContain("native store");
    expect(seen[0]!.message).not.toContain("/secret/path");
    // A refresh that succeeded while a secondary store was unreadable still alerts, and does not recover.
    const other = { name: "r2", label: "r2", configDir: "/y" } as never;
    result = { outcome: "refreshed", unreadableStores: ["pi"] };
    await refresh("claude", other, {});
    expect(seen.map((a) => a.key)).toEqual(["claude/r1", "claude/r2"]);
    expect(seen[1]!.message).toContain("pi store");
  });

  test("a store-unreadable alert notifies once across keep-alive ticks and a 2xx, and a real refresh failure still notifies", async () => {
    const seen: string[] = [];
    const alerter = createAlerter((a) => void seen.push(`${a.kind} ${a.key}`));
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    let result: Record<string, unknown> = { outcome: "skipped-read-error", readError: true, unreadableStores: ["native"] };
    const refresh = instrumentRefresh((async (_t: string, id: { name: string }) => ({ tool: "claude", identity: id.name, written: [], writeFailures: [], detail: "x", ...result })) as never, { metrics, alerter });
    const accounts = async () => [{ name: "s1", label: "s1", configDir: "/x" } as never];
    const traffic = recoverOnSuccess(metrics, alerter);
    await keepAliveOnce({ refresh, accounts, metrics });
    traffic.request({ provider: "claude", identity: "s1", httpStatus: 200 } as never);
    await keepAliveOnce({ refresh, accounts, metrics });
    expect(seen).toEqual(["store-unreadable claude/s1"]);
    // A genuine refresh failure on the same key is not swallowed by the open read-error alert.
    result = { outcome: "failed" };
    await keepAliveOnce({ refresh, accounts, metrics });
    expect(seen).toEqual(["store-unreadable claude/s1", "refresh-failed claude/s1"]);
    // A clean refresh closes the read-error alert; the next read error notifies again.
    result = { outcome: "refreshed" };
    await keepAliveOnce({ refresh, accounts, metrics });
    result = { outcome: "skipped-read-error", readError: true, unreadableStores: ["native"] };
    await keepAliveOnce({ refresh, accounts, metrics });
    expect(seen.filter((s) => s.startsWith("store-unreadable"))).toHaveLength(2);
  });

  test("no-grant and skipped-revoked outcomes alert; a different token read clears", async () => {
    const seen: string[] = [];
    const alerter = createAlerter((a) => void seen.push(a.key));
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const failed = new Map<string, string>();
    let outcome = "no-grant";
    const refresh = instrumentRefresh((async (_t: string, id: { name: string }) => ({ tool: "codex", identity: id.name, outcome, written: [], writeFailures: [] })) as never, { metrics, alerter, failed });
    const id = { name: "c1", label: "c1", configDir: "/x" } as never;
    await refresh("codex", id, { expectedAccessToken: "old" });
    outcome = "skipped-revoked";
    await refresh("codex", id, { expectedAccessToken: "old" });
    expect(seen).toEqual(["codex/c1"]);
    expect(failed.get("codex/c1")).toBe("old");
    const { watchCredentialReads } = await import("../../src/gateway/serve.ts");
    const creds = watchCredentialReads({ get: async () => ({ identity: "c1", accessToken: "old" }), refreshAfter401: async () => ({ identity: "c1", accessToken: "old" }) } as never, alerter, failed);
    await creds.get("codex", "c1");
    await refresh("codex", id, { expectedAccessToken: "old" });
    expect(seen).toEqual(["codex/c1"]);
    const fresh = watchCredentialReads({ get: async () => ({ identity: "c1", accessToken: "new" }), refreshAfter401: async () => ({ identity: "c1", accessToken: "new" }) } as never, alerter, failed);
    await fresh.get("codex", "c1");
    await refresh("codex", id, { expectedAccessToken: "new" });
    expect(seen).toEqual(["codex/c1", "codex/c1"]);
  });
});

describe("watchCredentialReads keeps class methods", () => {
  test("geminiRouteOf and markBlocked of a CredentialCache instance survive the wrapper", async () => {
    const { watchCredentialReads } = await import("../../src/gateway/serve.ts");
    const blocked: string[] = [];
    class Cache {
      readonly tag = "gemini-route";
      async get() { return { identity: "g1", accessToken: "SYNTHETIC_FIXTURE" }; }
      async refreshAfter401() { return { identity: "g1", accessToken: "SYNTHETIC_FIXTURE" }; }
      async geminiRouteOf(identity: string) { return identity === "u1" && this.tag === "gemini-route" ? ("google-ai-plan" as const) : undefined; }
      async markBlocked(_p: string, identity: string) { blocked.push(identity); }
    }
    const creds = watchCredentialReads(new Cache() as never, { recover: () => undefined } as never, new Map());
    expect(await creds.geminiRouteOf?.("u1")).toBe("google-ai-plan");
    expect(await creds.geminiRouteOf?.("x")).toBeUndefined();
    await creds.markBlocked?.("gemini", "u1", 403);
    expect(blocked).toEqual(["u1"]);
  });
});

describe("canonical identity names", () => {
  test("an alias pin is recorded under the canonical name and its alert clears on a 2xx", async () => {
    await store.putApp({ ...app, target: { kind: "pin", identity: "alias1" } });
    const t = generateToken();
    await store.addToken({ app: "web", prefix: t.prefix, hash: t.hash, createdAt: app.createdAt });
    const seen: string[] = [];
    const alerter = createAlerter((a) => void seen.push(a.key));
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    const gw = createGatewayApp({
      store,
      ledger,
      creds: { get: async () => ({ identity: "id1", accessToken: "t" }), refreshAfter401: async () => ({ identity: "id1", accessToken: "t" }) } as never,
      usageFor: async () => undefined,
      poolMembers: async () => [],
      canonical: async (_p, i) => (i === "alias1" ? "id1" : i),
      fetch: (async () => new Response("{}", { headers: { "content-type": "application/json" } })) as never,
      now: () => new Date(),
      metrics: recoverOnSuccess(metrics, alerter),
    });
    alerter.raise("refresh-failed", "claude/id1", "x");
    const res = await gw.request("http://gw.test/web/v1/messages", { method: "POST", headers: { authorization: `Bearer ${t.token}`, "user-agent": "claude-cli/2.1.321" }, body: "{}" });
    expect(res.status).toBe(200);
    await res.text();
    await ledger.flush();
    expect(store.written[0]!.identity).toBe("id1");
    expect(metrics.render()).toContain('identity="id1"');
    expect(metrics.render()).not.toContain("alias1");
    alerter.raise("refresh-failed", "claude/id1", "x");
    expect(seen).toEqual(["claude/id1", "claude/id1"]);
    await ledger.close();
  });
});

describe("usage prefill", () => {
  test("pools without an identity list prefill every current member", async () => {
    await store.putApp({ ...app, target: { kind: "pool" } });
    const fetched: string[] = [];
    const g = await boot({ poolMembers: async () => ["m1", "m2"], fetchUsage: async (_p, i) => (fetched.push(i), undefined) });
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    await waitFor(() => fetched.includes("m1") && fetched.includes("m2"));
  });
});

describe("canonical names in probes", () => {
  test("the unreadable-credential metric uses the canonical name", async () => {
    await store.putApp({ ...app, target: { kind: "pin", identity: "alias1" } });
    const g = await boot({
      canonical: async (_p, i) => (i === "alias1" ? "id1" : i),
      creds: {
        get: async (_p: string, i: string) => {
          if (i === "alias1") throw new Error("nope");
          return { identity: i, accessToken: "x" };
        },
        refreshAfter401: async () => ({ identity: "x", accessToken: "x" }),
      } as unknown as GatewayHooks["creds"],
    });
    await waitFor(async () => (await (await fetch(`${base(g)}/metrics`)).text()).includes("credential_unreadable_total{"));
    const text = await (await fetch(`${base(g)}/metrics`)).text();
    expect(text).toContain('identity="id1"');
    expect(text).not.toContain('identity="alias1"');
  });
});

describe("canonical resolver", () => {
  test("a failed registry read is cached briefly", async () => {
    const { createCanonicalResolver } = await import("../../src/gateway/serve.ts");
    let loads = 0;
    let t = 0;
    const resolve = createCanonicalResolver(async () => {
      loads += 1;
      throw new SyntaxError("corrupt");
    }, () => t);
    expect(await resolve("claude", "a")).toBe("a");
    expect(await resolve("claude", "a")).toBe("a");
    expect(await resolve("claude", "b")).toBe("b");
    expect(loads).toBe(1);
    t = 61_000;
    await resolve("claude", "a");
    expect(loads).toBe(2);
  });
});

describe("browser relay socket", () => {
  const wsOpen = (url: string): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.onopen = () => resolve(ws);
      ws.onerror = () => reject(new Error("ws error"));
    });
  const closed = (ws: WebSocket): Promise<number> => new Promise((r) => (ws.onclose = (e) => r(e.code)));

  test("hello authenticates, a bad token closes 4401, and drain closes with 1012", async () => {
    await store.putBrowserBinding({ name: "work", target: { kind: "identity", identity: "id1" }, profileLabel: "w", state: "active", createdAt: app.createdAt });
    const t = generateToken();
    await store.addBrowserToken("work", t.prefix, t.hash);
    const g = await boot();
    await waitFor(() => g.ready());
    const url = `ws://127.0.0.1:${g.port}/browser/connect`;

    const bad = await wsOpen(url);
    const badClosed = closed(bad);
    bad.send(JSON.stringify({ t: "hello", token: WRONG_TOKEN, version: "1", paused: false }));
    expect(await badClosed).toBe(4401);

    const ws = await wsOpen(url);
    const welcome = new Promise<{ t: string }>((r) => (ws.onmessage = (e) => r(JSON.parse(String(e.data)) as { t: string })));
    ws.send(JSON.stringify({ t: "hello", token: t.token, version: "1", paused: false }));
    expect((await welcome).t).toBe("welcome");
    await waitFor(async () => (await (await fetch(`${base(g)}/metrics`)).text()).includes("ais_gateway_browsers_connected 1"));

    const drained = closed(ws);
    void g.stop();
    expect(await drained).toBe(1012);
  });
});

describe("watchCredentialReads", () => {
  test("keeps the credential signature method", async () => {
    const { CredentialCache } = await import("../../src/gateway/credentials.ts");
    const { watchCredentialReads } = await import("../../src/gateway/serve.ts");
    const w = watchCredentialReads(new CredentialCache({ resolveConfigDir: async () => "/nonexistent" }), { recover() {}, fire() {} } as never, new Map());
    expect(typeof w.signature).toBe("function");
  });
});

describe("store-unreadable raise and recover rules", () => {
  const setup = () => {
    const seen: Array<{ kind: string; key: string; message: string }> = [];
    const alerter = createAlerter((a) => void seen.push({ kind: a.kind, key: a.key, message: a.message }));
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    let result: Record<string, unknown> = {};
    const refresh = instrumentRefresh((async (_t: string, id: { name: string }) => ({ tool: "claude", identity: id.name, written: [], writeFailures: [], detail: "x", ...result })) as never, { metrics, alerter });
    const id = { name: "u1", label: "u1", configDir: "/x" } as never;
    return { seen, refresh, id, set: (r: Record<string, unknown>) => void (result = r) };
  };
  const kinds = (seen: Array<{ kind: string }>) => seen.filter((a) => a.kind === "store-unreadable").length;

  test("a skipped-fresh not-due result carrying unreadableStores raises once", async () => {
    const t = setup();
    t.set({ outcome: "skipped-fresh", storesProbed: true, unreadableStores: ["pi"] });
    await t.refresh("claude", t.id, {});
    await t.refresh("claude", t.id, {});
    expect(t.seen.map((a) => a.kind)).toEqual(["store-unreadable"]);
    expect(t.seen[0]!.message).toContain("pi store");
  });

  test("an adopted-style skipped-fresh (no store probe) keeps the alert open; a probed clean one closes it", async () => {
    const t = setup();
    t.set({ outcome: "skipped-read-error", readError: true, unreadableStores: ["native"] });
    await t.refresh("claude", t.id, {});
    // adopted(), lock-busy and rotated-elsewhere results carry neither unreadableStores nor the probe marker
    t.set({ outcome: "skipped-fresh", detail: "adopted the grant another holder already refreshed - no token request made" });
    await t.refresh("claude", t.id, {});
    t.set({ outcome: "skipped-fresh", detail: "lock busy" });
    await t.refresh("claude", t.id, {});
    t.set({ outcome: "skipped-read-error", readError: true, unreadableStores: ["native"] });
    await t.refresh("claude", t.id, {});
    expect(kinds(t.seen)).toBe(1); // still open: the repeat did not notify again
    t.set({ outcome: "skipped-fresh", storesProbed: true });
    await t.refresh("claude", t.id, {});
    t.set({ outcome: "skipped-read-error", readError: true, unreadableStores: ["native"] });
    await t.refresh("claude", t.id, {});
    expect(kinds(t.seen)).toBe(2); // the probed clean result closed it, so the next one notifies again
  });

  test("the forced 401 path does not claim the existing token stays in use", async () => {
    const t = setup();
    t.set({ outcome: "skipped-read-error", readError: true, unreadableStores: ["native"] });
    await t.refresh("claude", t.id, { force: true, expectedAccessToken: "stale" });
    expect(t.seen[0]!.message).toContain("could not be read");
    expect(t.seen[0]!.message).not.toContain("stays in use");
    const idle = setup();
    idle.set({ outcome: "skipped-read-error", readError: true, unreadableStores: ["native"] });
    await idle.refresh("claude", idle.id, {});
    expect(idle.seen[0]!.message).toContain("stays in use");
  });
});

describe("keep-alive across every refreshable tool", () => {
  const member = (name: string) => ({ name, label: name, configDir: `/x/${name}` }) as never;

  test("codex, grok and kimi members are kept alive after claude, counted per tool", async () => {
    const calls: string[] = [];
    const counted: string[] = [];
    const refresh = (async (tool: string, id: { name: string }) => {
      calls.push(`${tool}/${id.name}`);
      if (tool === "grok") throw new Error("boom");
      return { tool, identity: id.name, outcome: "refreshed", detail: "", written: [], writeFailures: [] };
    }) as never;
    const byTool: Record<string, never[]> = { claude: [member("c1")], codex: [member("x1"), member("x2")], grok: [member("g1")], kimi: [member("k1")] };
    await keepAliveOnce({
      refresh,
      accounts: async (tool) => byTool[tool] ?? [],
      tools: ["claude", "codex", "grok", "kimi"],
      metrics: { keepAlive: (p: string, o: string) => void counted.push(`${p}:${o}`) },
      sleep: async () => {},
    });
    expect(calls).toEqual(["claude/c1", "codex/x1", "codex/x2", "grok/g1", "kimi/k1"]);
    expect(counted).toEqual(["claude:refreshed", "codex:refreshed", "codex:refreshed", "grok:failed", "kimi:refreshed"]);
  });

  test("an API-key or logged-out entry found by the keep-alive is skipped quietly, a real failure still alerts", async () => {
    const seen: string[] = [];
    const alerter = createAlerter((a) => void seen.push(`${a.kind} ${a.key}`));
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const counted: string[] = [];
    let outcome = "no-grant";
    const refresh = instrumentRefresh((async (_t: string, id: { name: string }) => ({ tool: "codex", identity: id.name, outcome, written: [], writeFailures: [], detail: "x" })) as never, { metrics, alerter });
    const deps = { refresh, accounts: async () => [member("api1")], tools: ["codex"], metrics: { keepAlive: (p: string, o: string) => void counted.push(`${p}:${o}`) } };
    await keepAliveOnce(deps);
    expect(seen).toEqual([]);
    expect(counted).toEqual(["codex:no-grant"]);
    // The request path (no keepAlive flag) still reports a logged-out login.
    await refresh("codex", member("api1"), {});
    expect(seen).toEqual(["refresh-failed codex/api1"]);
  });

  test("a pass records the heartbeat with what it holds and when each login last refreshed", async () => {
    const passes: Array<Record<string, { lastSuccessAt?: string }>> = [];
    const refresh = (async (tool: string, id: { name: string }) => ({ tool, identity: id.name, outcome: id.name === "ok" ? "refreshed" : "skipped-fresh", detail: "", written: [], writeFailures: [] })) as never;
    await keepAliveOnce({
      refresh, accounts: async () => [member("ok"), member("idle")], tools: ["kimi"], metrics: { keepAlive: () => {} },
      now: () => new Date("2026-01-01T00:00:00Z"),
      onPass: async (held) => void passes.push(held),
    });
    expect(passes).toEqual([{ "kimi/ok": { lastSuccessAt: "2026-01-01T00:00:00.000Z" }, "kimi/idle": {} }]);
  });

  test("a failed heartbeat write raises one alert and counts, and the next good write clears it", async () => {
    const seen: string[] = [];
    const alerter = createAlerter((a) => void seen.push(`${a.kind} ${a.key}`));
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const hb = { version: 1 as const, passAt: new Date().toISOString(), held: {} };
    const bad = async () => { throw new Error("EACCES /secret/path"); };
    await trackedHeartbeatWrite({ metrics, alerter }, hb, bad);
    await trackedHeartbeatWrite({ metrics, alerter }, hb, bad);
    expect(seen).toEqual(["heartbeat-write-failed gateway"]);
    await trackedHeartbeatWrite({ metrics, alerter }, hb, async () => {});
    await trackedHeartbeatWrite({ metrics, alerter }, hb, bad);
    expect(seen).toHaveLength(2);
    const text = metrics.render();
    expect(text).toContain('ais_gateway_heartbeat_writes_total{outcome="failed"} 3');
    expect(text).toContain('ais_gateway_heartbeat_writes_total{outcome="ok"} 1');
  });

  test("the gateway keep-alive raises heartbeat-write-failed when the file cannot be written", async () => {
    const saved = process.env.AIS_GATEWAY_HEARTBEAT;
    const dir = await (await import("node:fs/promises")).mkdtemp(join(tmpdir(), "ais-hb-"));
    await Bun.write(join(dir, "afile"), "x");
    process.env.AIS_GATEWAY_HEARTBEAT = join(dir, "afile", "hb.json"); // parent is a regular file: the write fails
    try {
      await boot({ noHeartbeat: false, keepAliveMs: 20, keepAliveAccounts: async () => [] });
      await waitFor(() => alerts.some((a) => a.kind === "heartbeat-write-failed"));
    } finally {
      if (saved === undefined) delete process.env.AIS_GATEWAY_HEARTBEAT; else process.env.AIS_GATEWAY_HEARTBEAT = saved;
    }
  });

  test("a lastSuccessAt in the future, from the map or a minted estimate, is clamped to now", async () => {
    const seenLast: Array<string | null | undefined> = [];
    const refresh = (async (tool: string, id: { name: string }, o?: { lastSuccessAt?: string | null }) => {
      seenLast.push(o?.lastSuccessAt);
      return { tool, identity: id.name, outcome: "skipped-fresh", detail: "", written: [], writeFailures: [] };
    }) as never;
    const at = new Date("2026-01-01T00:00:00Z");
    const lastSuccess = new Map([["kimi/a", "2030-01-01T00:00:00.000Z"]]);
    await keepAliveOnce({ refresh, accounts: async () => [member("a"), member("b")], tools: ["kimi"], lastSuccess, now: () => at, mintedAt: async (_t, acct) => (acct.name === "b" ? Math.floor(at.getTime() / 1000) + 5 * 86_400 : undefined), metrics: { keepAlive: () => {} } });
    expect(seenLast).toEqual([at.toISOString(), at.toISOString()]);
  });

  test("a same-named account in two tools keeps separate revoked marks", async () => {
    const seen: Array<string | undefined> = [];
    const refresh = (async (tool: string, id: { name: string }, opts?: { revokedFingerprint?: string }) => {
      seen.push(`${tool}:${opts?.revokedFingerprint ?? "-"}`);
      return { tool, identity: id.name, outcome: tool === "codex" ? "skipped-revoked" : "refreshed", beforeFingerprint: "fp-c", detail: "", written: [], writeFailures: [] };
    }) as never;
    const revoked = new Map<string, string>();
    const deps = { refresh, accounts: async () => [member("same")], tools: ["codex", "kimi"], metrics: { keepAlive: () => {} }, revoked };
    await keepAliveOnce(deps);
    await keepAliveOnce(deps);
    expect(seen).toEqual(["codex:-", "kimi:-", "codex:fp-c", "kimi:-"]);
  });

  test("keepAliveOnce stops refreshing once shouldStop turns true", async () => {
    let stopping = false;
    const seen: string[] = [];
    const refresh = (async (tool: string, id: { name: string }) => {
      seen.push(id.name);
      stopping = true;
      return { tool, identity: id.name, outcome: "refreshed", detail: "", written: [], writeFailures: [] };
    }) as never;
    await keepAliveOnce({ refresh, accounts: async () => [member("a"), member("b"), member("c")], tools: ["kimi"], metrics: { keepAlive: () => {} }, shouldStop: () => stopping });
    expect(seen).toEqual(["a"]);
  });

  test("the gateway timer keeps codex and kimi members alive through the guard", async () => {
    const backend = new MemoryRefreshBackend();
    const seen = new Set<string>();
    const g = await boot({
      refreshBackend: backend,
      keepAliveMs: 20,
      keepAliveAccounts: async (tool: string) => (tool === "codex" ? [member("cx")] : tool === "kimi" ? [member("km")] : []),
      refreshImpl: (async (tool: string, id: { name: string }, o?: { beforePost?: (i: { fingerprint: string }) => Promise<void> }) => {
        await o?.beforePost?.({ fingerprint: "aaaa1111" });
        seen.add(`${tool}/${id.name}`);
        return { tool, identity: id.name, outcome: "refreshed", detail: "", afterFingerprint: "bbbb2222", written: [], writeFailures: [] };
      }) as never,
    });
    await waitFor(() => seen.has("codex/cx") && seen.has("kimi/km"));
    expect(backend.entries.map((e) => `${e.provider}/${e.identity}`)).toEqual(expect.arrayContaining(["codex/cx", "kimi/km"]));
    await g.stop();
  });
});

describe("kimi renewal retry", () => {
  test("a kimi renewal the guard could not take is tried again after the short retry wait, not a full tick later", async () => {
    const { RefreshGuardRetryable } = await import("../../src/gateway/refresh-guard.ts");
    const member = (name: string) => ({ name, label: name, configDir: `/x/${name}` }) as never;
    const stamps: Array<{ tool: string; at: number }> = [];
    const t0 = Date.now();
    const g = await boot({
      keepAliveMs: 600, // the full tick
      kimiRetryMs: 30,
      keepAliveAccounts: async (tool: string) => (tool === "kimi" || tool === "codex" ? [member(tool === "kimi" ? "km" : "cx")] : []),
      refreshImpl: (async (tool: string, id: { name: string }) => {
        stamps.push({ tool, at: Date.now() - t0 });
        if (tool === "kimi" && stamps.filter((s) => s.tool === "kimi").length === 1) throw new RefreshGuardRetryable("database busy");
        return { tool, identity: id.name, outcome: "refreshed", detail: "", afterFingerprint: "bbbb2222", written: [], writeFailures: [] };
      }) as never,
    });
    await waitFor(() => stamps.filter((s) => s.tool === "kimi").length >= 2);
    const kimi = stamps.filter((s) => s.tool === "kimi");
    expect(kimi[1]!.at - kimi[0]!.at).toBeLessThan(400); // the retry, well before the next full tick
    expect(stamps.filter((s) => s.tool === "codex")).toHaveLength(1); // the retry pass runs kimi only
    await g.stop();
  });
});

describe("gemini keep-alive and shutdown", () => {
  test("stop() waits for a Google One AI pass in flight before the store hooks go away", async () => {
    const events: string[] = [];
    let started = false;
    let finish!: () => void;
    const pass = new Promise<void>((r) => (finish = r));
    const g = await boot({
      geminiKeepAliveMs: 20,
      geminiKeepAlive: (async () => {
        started = true;
        await pass;
        events.push("pass-end");
        return {};
      }) as never,
    });
    await waitFor(() => started);
    const stopped = g.stop().then(() => events.push("stopped"));
    await Bun.sleep(150);
    expect(events).toEqual([]);
    finish();
    await stopped;
    expect(events).toEqual(["pass-end", "stopped"]);
  });
});

describe("idle keep-alive", () => {
  test("a store read error found by the keep-alive raises the refresh-failed alert", async () => {
    const seen: string[] = [];
    const alerter = createAlerter((a) => void seen.push(`${a.kind} ${a.key}`));
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const refresh = instrumentRefresh(
      (async (_t: string, id: { name: string }) => ({ tool: "claude", identity: id.name, outcome: "skipped-read-error", readError: true, written: [], writeFailures: [], detail: "x" })) as never,
      { metrics, alerter },
    );
    await keepAliveOnce({ refresh, accounts: async () => [{ name: "k1", label: "k1", configDir: "/x" } as never], metrics });
    expect(seen).toEqual(["store-unreadable claude/k1"]);
  });

  test("refreshes every managed login without traffic and counts outcomes, a throw counts as failed", async () => {
    const counted: string[] = [];
    const seen: string[] = [];
    const refresh = (async (_t: string, id: { name: string }) => {
      seen.push(id.name);
      if (id.name === "bad") throw new Error("boom");
      return { tool: "claude", identity: id.name, outcome: "refreshed", detail: "", written: [], writeFailures: [] };
    }) as never;
    await keepAliveOnce({
      refresh,
      accounts: async () => [{ name: "a", label: "a", configDir: "/x/a" }, { name: "bad", label: "bad", configDir: "/x/bad" }, { name: "b", label: "b", configDir: "/x/b" }],
      metrics: { keepAlive: (p: string, o: string) => { counted.push(`${p}:${o}`); } },
      sleep: async () => {},
    });
    expect(seen).toEqual(["a", "bad", "b"]);
    expect(counted).toEqual(["claude:refreshed", "claude:failed", "claude:refreshed"]);
  });

  test("a revoked grant is remembered by fingerprint and not refreshed again until it changes", async () => {
    const seen: Array<string | undefined> = [];
    let fp = "fp-1";
    const refresh = (async (_t: string, id: { name: string }, opts?: { revokedFingerprint?: string }) => {
      seen.push(opts?.revokedFingerprint);
      return { tool: "claude", identity: id.name, outcome: opts?.revokedFingerprint === fp ? "skipped-revoked" : "failed", beforeFingerprint: fp, detail: "", written: [], writeFailures: [] };
    }) as never;
    const revoked = new Map<string, string>();
    const accounts = async () => [{ name: "a", label: "a", configDir: "/x/a" }];
    const metrics = { keepAlive: () => {} };
    await keepAliveOnce({ refresh, accounts, metrics, revoked }); // first POST fails, nothing remembered
    revoked.set("claude/a", "fp-1");
    await keepAliveOnce({ refresh, accounts, metrics, revoked });
    expect(seen).toEqual([undefined, "fp-1"]);
    expect(revoked.get("claude/a")).toBe("fp-1");
    fp = "fp-2"; // re-login minted a different grant: the stale mark no longer matches, so the refresh runs
    await keepAliveOnce({ refresh, accounts, metrics, revoked });
    expect(revoked.has("claude/a")).toBe(false);
  });
});

describe("idle keep-alive and the refresh guard", () => {
  const acct = { name: "ka1", label: "ka1", configDir: "/x/ka1" };

  test("the keep-alive refreshes through the guard: lock taken, claim journalled before the request, and stop() waits for it", async () => {
    const backend = new MemoryRefreshBackend();
    let posts = 0;
    let finish!: () => void;
    const hold = new Promise<void>((r) => (finish = r));
    const g = await boot({
      refreshBackend: backend,
      keepAliveMs: 20,
      keepAliveAccounts: async (tool: string) => (tool === "claude" ? [acct] : []),
      refreshImpl: (async (tool: string, id: { name: string }, o?: { beforePost?: (i: { fingerprint: string }) => Promise<void> }) => {
        await o?.beforePost?.({ fingerprint: "aaaa1111" });
        posts += 1;
        await hold;
        return { tool, identity: id.name, outcome: "refreshed", detail: "", afterFingerprint: "bbbb2222", written: [], writeFailures: [] };
      }) as never,
      // The guard reads the stored grant; the fake store has none for this fixture identity.
    });
    await waitFor(() => posts > 0);
    expect(backend.acquires).toBeGreaterThan(0);
    expect(backend.entries[0]).toMatchObject({ provider: "claude", identity: "ka1", oldFp: "aaaa1111" });
    expect(backend.entries[0]?.outcome).toBeUndefined();
    let stopped = false;
    const stopping = g.stop().then(() => (stopped = true));
    await Bun.sleep(60);
    expect(stopped).toBe(false); // the refresh in flight keeps the backend open
    finish();
    await stopping;
    expect(backend.entries[0]).toMatchObject({ outcome: "refreshed", newFp: "bbbb2222" });
  });

  test("a login the gateway does not manage is never refreshed, even when a keep-alive list or a request names it", async () => {
    const sent: string[] = [];
    const checked: string[] = [];
    const impl = (async (tool: string, id: { name: string }, o?: { beforePost?: (i: { fingerprint: string }) => Promise<void> }) => {
      await o?.beforePost?.({ fingerprint: "aaaa1111" });
      sent.push(`${tool}/${id.name}`);
      return { tool, identity: id.name, outcome: "refreshed", detail: "", afterFingerprint: "bbbb2222", written: [], writeFailures: [] };
    }) as never;
    const other = { name: "ka2", label: "ka2", configDir: "/x/ka2" };
    const g = await boot({
      keepAliveMs: 20,
      keepAliveAccounts: async (tool: string) => (tool === "claude" ? [acct, other] : []),
      keepAliveSleep: async () => {},
      refreshImpl: impl,
      isManaged: async (_tool: string, name: string) => {
        checked.push(name);
        return name === "ka1";
      },
    });
    await waitFor(() => sent.length > 0 && checked.includes("ka2"));
    await Bun.sleep(100);
    expect(checked).toContain("ka2");
    expect(sent.every((s) => s === "claude/ka1")).toBe(true);
    expect(sent).not.toContain("claude/ka2");
    await g.stop();
  });

  test("an unmanaged login that is skipped is counted as outcome unmanaged and raises one alert", async () => {
    const impl = (async () => ({ tool: "claude", identity: "ka1", outcome: "refreshed", detail: "", written: [], writeFailures: [] })) as never;
    const g = await boot({ keepAliveMs: 20, keepAliveAccounts: async (tool: string) => (tool === "claude" ? [acct] : []), refreshImpl: impl, isManaged: async () => false });
    await waitFor(() => alerts.some((a) => a.kind === "login-unmanaged"));
    await waitFor(async () => (await (await fetch(`${base(g)}/metrics`)).text()).includes('outcome="unmanaged"'));
    expect(alerts.filter((a) => a.kind === "login-unmanaged")).toEqual([{ kind: "login-unmanaged", key: "claude/ka1" }]);
    await g.stop();
  });

  test("an unreadable registry keeps the login refreshing and raises an alert; only a successful read marks it unmanaged", async () => {
    const sent: string[] = [];
    const impl = (async (tool: string, id: { name: string }) => {
      sent.push(`${tool}/${id.name}`);
      return { tool, identity: id.name, outcome: "refreshed", detail: "", written: [], writeFailures: [] };
    }) as never;
    const g = await boot({ keepAliveMs: 20, keepAliveAccounts: async (tool: string) => (tool === "claude" ? [acct] : []), refreshImpl: impl, isManaged: async () => undefined });
    await waitFor(() => sent.length > 0);
    expect(alerts.some((a) => a.kind === "login-unmanaged")).toBe(false);
    await g.stop();
  });

  test("pool members are only the managed ones, and a pinned unmanaged identity is refused with an alert and a count", async () => {
    const { onlyManaged, watchCredentialReads } = await import("../../src/gateway/serve.ts");
    expect(await onlyManaged("claude", ["a", "b", "c"], async (_t, n) => n !== "b")).toEqual(["a", "c"]);
    const seen: Array<{ kind: string; key: string }> = [];
    const alerter = createAlerter((a) => void seen.push({ kind: a.kind, key: a.key }));
    let reads = 0;
    const inner = { get: async (_p: string, identity: string) => (reads++, { identity, accessToken: "x" }), refreshAfter401: async () => ({ identity: "p", accessToken: "y" }) } as unknown as Parameters<typeof watchCredentialReads>[0];
    const creds = watchCredentialReads(inner, alerter, new Map(), async (_p, name) => name === "stray");
    expect((await creds.get("claude", "pinned")).identity).toBe("pinned");
    const err = await creds.get("claude", "stray").then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf((await import("../../src/gateway/credentials.ts")).GatewayCredentialError);
    expect((err as { code: string }).code).toBe("unmanaged-login");
    expect((err as { clientMessage: string }).clientMessage).toContain("not managed by the gateway");
    expect(reads).toBe(1);
  });

  test("a bare 400/401 (no dead-grant OAuth code) is not remembered as revoked; invalid_grant is", async () => {
    const accounts = async () => [acct];
    const metrics = { keepAlive: () => {} };
    const revoked = new Map<string, string>();
    const bare = (async () => {
      throw new OAuthRefreshError("token refresh rejected (HTTP 400)", true, "fp-9", undefined);
    }) as never;
    await keepAliveOnce({ refresh: bare, accounts, metrics, revoked });
    expect(revoked.size).toBe(0);
    const dead = (async () => {
      throw new OAuthRefreshError("token refresh rejected (HTTP 400 invalid_grant)", true, "fp-9", "invalid_grant");
    }) as never;
    await keepAliveOnce({ refresh: dead, accounts, metrics, revoked });
    expect(revoked.get("claude/ka1")).toBe("fp-9");
  });

  test("lock timeouts and guard-retryable errors do not raise the log-in-again alert", async () => {
    const { SwapLockError } = await import("../../src/identities/claude-swap-lock.ts");
    const { RefreshGuardRetryable } = await import("../../src/gateway/refresh-guard.ts");
    const seen: string[] = [];
    const alerter = createAlerter((a) => void seen.push(a.key));
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    for (const err of [new SwapLockError("busy", "/l", true), new RefreshGuardRetryable("retry")]) {
      const refresh = instrumentRefresh((async () => {
        throw err;
      }) as never, { metrics, alerter });
      await refresh("claude", acct as never, {}).catch(() => undefined);
    }
    expect(seen).toEqual([]);
    expect(metrics.render()).toContain('outcome="lock-timeout"');
    expect(metrics.render()).toContain('outcome="retryable"');
  });
});

describe("public host", () => {
  const PUBLIC = "gw.public.example";
  const get = (g: { port: number }, path: string, host: string) => fetch(`http://127.0.0.1:${g.port}${path}`, { headers: { host } }).then((r) => r.status);

  test("metrics, health, readiness and pairing are 404 on the public host, and work on the pod address", async () => {
    const g = await boot({ publicHosts: [PUBLIC] });
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    for (const path of ["/metrics", "/healthz", "/readyz", "/browser/pair", "/browser/pair/abc"]) {
      expect(await get(g, path, PUBLIC)).toBe(404);
      expect(await get(g, path, `${PUBLIC.toUpperCase()}:443`)).toBe(404);
    }
    expect(await get(g, "/metrics", "pod-1:47130")).toBe(200);
    expect(await get(g, "/healthz", "pod-1:47130")).toBe(200);
    expect(await get(g, "/readyz", "pod-1:47130")).toBe(200);
    expect(await status(`${base(g)}/metrics`)).toBe(200);
    await g.stop();
  });

  test("encoded and doubled spellings of the operational paths are 404 too, for POST as well as GET", async () => {
    const g = await boot({ publicHosts: [PUBLIC] });
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const call = (method: string, path: string, host: string) => fetch(`http://127.0.0.1:${g.port}${path}`, { method, headers: { host }, ...(method === "POST" ? { body: "{}" } : {}) }).then((r) => r.status);
    for (const path of ["/browser/%70air", "/%62rowser/pair", "/browser/pair/x", "//browser/pair", "/browser//pair", "/%2562rowser/pair", "/BROWSER/PAIR", "/%6detrics", "/%68ealthz", "/readyz/", "/browser/pair%2Fx"]) {
      for (const method of ["GET", "POST"]) expect([method, path, await call(method, path, PUBLIC)]).toEqual([method, path, 404]);
    }
    // on the pod address the pairing route is the real one (not the 404 of the gate)
    expect(await call("POST", "/browser/pair", "pod-1:47130")).not.toBe(404);
    expect(await call("POST", "/browser/%70air", "pod-1:47130")).not.toBe(404);
    await g.stop();
  });

  test("every X-Forwarded-Host value and a Forwarded host= count", async () => {
    const g = await boot({ publicHosts: [PUBLIC] });
    const call = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${g.port}/metrics`, { headers: { host: "pod-1:47130", ...headers } }).then((r) => r.status);
    expect(await call({ "x-forwarded-host": `other.example, ${PUBLIC}` })).toBe(404);
    expect(await call({ "x-forwarded-host": `${PUBLIC}, other.example` })).toBe(404);
    expect(await call({ forwarded: `for=client-a;host="${PUBLIC}";proto=https` })).toBe(404);
    expect(await call({ "x-forwarded-host": "other.example" })).toBe(200);
    await g.stop();
  });

  test("an empty public host list is reported at startup and in the metrics", async () => {
    const warnings: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => void warnings.push(a.join(" "));
    let g: Awaited<ReturnType<typeof boot>>;
    try {
      g = await boot({ publicHosts: [] });
    } finally {
      console.warn = orig;
    }
    expect(warnings.some((w) => w.includes("AIS_GATEWAY_PUBLIC_HOSTS is empty"))).toBe(true);
    expect(await (await fetch(`${base(g)}/metrics`)).text()).toContain("ais_gateway_public_hosts_configured 0");
    await g.stop();
  });

  test("the public host list comes from AIS_GATEWAY_PUBLIC_HOSTS", async () => {
    const prev = process.env.AIS_GATEWAY_PUBLIC_HOSTS;
    process.env.AIS_GATEWAY_PUBLIC_HOSTS = "gw.one.example, gw.two.example";
    try {
      const g = await boot();
      expect(await get(g, "/metrics", "gw.two.example")).toBe(404);
      expect(await get(g, "/metrics", PUBLIC)).toBe(200);
      await g.stop();
    } finally {
      if (prev === undefined) delete process.env.AIS_GATEWAY_PUBLIC_HOSTS;
      else process.env.AIS_GATEWAY_PUBLIC_HOSTS = prev;
    }
  });
});

describe("readiness once warm does not follow the database", () => {
  test("a warm gateway stays ready and serves while the database does not answer", async () => {
    let down = false;
    const g = await boot({ ping: async () => {
      if (down) throw new Error("connect ECONNREFUSED");
    }, pingMs: 50 });
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    down = true;
    await waitFor(async () => (await (await fetch(`${base(g)}/readyz`)).text()) === "ready, database unreachable\n");
    expect(await status(`${base(g)}/readyz`)).toBe(200);
    expect(await status(`${base(g)}/healthz`)).toBe(200);
    expect(g.ready()).toBe(true);
    down = false;
    await waitFor(async () => (await (await fetch(`${base(g)}/readyz`)).text()) === "ready\n");
  });
});

describe("single refresher: dead logins, seeded metrics and the renewal route", () => {
  const acct = { name: "ka1", label: "ka1", configDir: "/x/ka1" };
  const metricsText = async (g: { port: number }): Promise<string> => (await fetch(`${base(g)}/metrics`)).text();
  const deadRefresh = (counter: { posts: number }, fingerprint: string) =>
    (async (_tool: string, _id: { name: string }, o?: { beforePost?: (i: { fingerprint: string }) => Promise<void> }) => {
      await o?.beforePost?.({ fingerprint });
      counter.posts += 1;
      throw new OAuthRefreshError("token refresh rejected (HTTP 400 invalid_grant)", true, fingerprint, "invalid_grant");
    }) as never;

  test("the first dead answer raises one login-revoked alert, is counted once, and nothing is sent again", async () => {
    const backend = new MemoryRefreshBackend();
    const counter = { posts: 0 };
    const g = await boot({ refreshBackend: backend, keepAliveMs: 20, keepAliveAccounts: async (tool: string) => (tool === "claude" ? [acct] : []), refreshImpl: deadRefresh(counter, "aaaa1111") });
    await waitFor(() => alerts.some((a) => a.kind === "login-revoked"));
    await Bun.sleep(150); // several more keep-alive passes
    expect(counter.posts).toBe(1);
    expect(alerts.filter((a) => a.kind === "login-revoked")).toEqual([{ kind: "login-revoked", key: "claude/ka1:aaaa1111" }]);
    expect(backend.entries.filter((e) => e.outcome === "dead")).toHaveLength(1);
    expect(backend.entries[0]).toMatchObject({ outcome: "dead", code: "invalid_grant", oldFp: "aaaa1111" });
    const text = await metricsText(g);
    expect(text).toContain('ais_gateway_refresh_dead_grant_total{provider="claude",identity="ka1",code="invalid_grant"} 1');
    expect(text).toContain('ais_gateway_login_revoked{provider="claude",identity="ka1"} 1');
  });

  test("a new login clears the revoked gauge", async () => {
    let refresh = "r-one";
    const counter = { posts: 0 };
    const grant = () => ({ access_token: "a", refresh_token: refresh, expires_at: 4_000_000_000 });
    const { grantFingerprint } = await import("../../src/identities/oauth-reconcile.ts");
    const dead = deadRefresh(counter, grantFingerprint(grant()));
    const g = await boot({
      keepAliveMs: 20,
      keepAliveAccounts: async (tool: string) => (tool === "claude" ? [acct] : []),
      readGrant: async () => grant(),
      refreshImpl: (async (...a: unknown[]) => (refresh === "r-one" ? (dead as unknown as (...x: unknown[]) => unknown)(...a) : { tool: "claude", identity: "ka1", outcome: "skipped-fresh", detail: "", written: [], writeFailures: [] })) as never,
    });
    await waitFor(async () => (await metricsText(g)).includes('ais_gateway_login_revoked{provider="claude",identity="ka1"} 1'));
    refresh = "r-two"; // the owner logged in again
    await waitFor(async () => (await metricsText(g)).includes('ais_gateway_login_revoked{provider="claude",identity="ka1"} 0'));
  });

  test("GET /limits?fresh=1 always reads upstream fresh without any quiet period", async () => {
    let refresh = "r-one";
    const grant = () => ({ access_token: "a", refresh_token: refresh, expires_at: 4_000_000_000 });
    let reads = 0;
    const g = await boot({
      keepAliveMs: 3_600_000,
      gaugeMs: 20,
      keepAliveAccounts: async (tool: string) => (tool === "codex" ? [acct] : []),
      readGrant: async () => grant(),
      usageFor: undefined,
      poolMembers: async (provider) => (provider === "codex" ? ["ka1"] : []),
      canonical: async (_provider, identity) => identity,
      fetchUsage: async () => { reads++; throw new Error("login rejected"); },
    });
    const refreshOnce = () => fetch(`http://127.0.0.1:${g.adminPort}/limits?provider=codex&fresh=1`, { headers: { authorization: `Bearer ${ADMIN}` } });
    await waitFor(async () => (await metricsText(g)).includes('ais_gateway_login_expiry_timestamp_seconds{provider="codex",identity="ka1"}'));
    expect((await refreshOnce()).status).toBe(200);
    const afterFirst = reads;
    // Force refresh bypasses any quiet period and immediately reads upstream again.
    expect((await refreshOnce()).status).toBe(200);
    expect(reads).toBe(afterFirst + 1);
    refresh = "r-two"; // the owner signed in again
    await Bun.sleep(150);
    expect((await refreshOnce()).status).toBe(200);
    expect(reads).toBe(afterFirst + 2);
  });

  test("the last-success gauge is seeded from the shared journal at start", async () => {
    const backend = new MemoryRefreshBackend();
    const ts = "2026-11-18T13:07:22.000Z";
    backend.entries.push({ id: 1, ts, provider: "claude", identity: "ka1", holder: "pod-9:1", oldFp: "aaaa1111", newFp: "bbbb2222", outcome: "refreshed" });
    const g = await boot({ refreshBackend: backend, keepAliveMs: 3_600_000 });
    await waitFor(async () => (await metricsText(g)).includes("ais_gateway_refresh_last_success_timestamp_seconds{"));
    expect(await metricsText(g)).toContain(`ais_gateway_refresh_last_success_timestamp_seconds{provider="claude",identity="ka1"} ${Math.floor(Date.parse(ts) / 1000)}`);
  });

  test("GET /logins/renewal on the admin port reports the journal and needs the admin token", async () => {
    const backend = new MemoryRefreshBackend();
    backend.entries.push({ id: 1, ts: "2026-11-18T13:07:22.000Z", provider: "claude", identity: "ka1", holder: "pod-9:1", oldFp: "aaaa1111", newFp: "bbbb2222", outcome: "refreshed" });
    const g = await boot({ refreshBackend: backend, keepAliveMs: 3_600_000, keepAliveAccounts: async (tool: string) => (tool === "claude" ? [acct] : []) });
    const url = `http://127.0.0.1:${g.adminPort}/logins/renewal`;
    expect((await fetch(url)).status).toBe(401);
    const res = await fetch(url, { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { logins: Array<Record<string, unknown>> };
    expect(body.logins).toHaveLength(1);
    expect(body.logins[0]).toMatchObject({ provider: "claude", identity: "ka1", renewedBy: "gateway", lastRefreshAt: "2026-11-18T13:07:22.000Z", lastRefreshReplica: "pod-9", lastError: null, revoked: false });
  });

  test("a refusal by the journal (another replica's dead answer) raises no alert, counts no dead answer and rewrites nothing", async () => {
    const { grantFingerprint } = await import("../../src/identities/oauth-reconcile.ts");
    const grant = { access_token: "a", refresh_token: "r-dead", expires_at: 4_000_000_000 };
    const fp = grantFingerprint(grant);
    const backend = new MemoryRefreshBackend();
    backend.entries.push({ id: 1, ts: new Date().toISOString(), provider: "claude", identity: "ka1", holder: "other-pod:1", oldFp: fp, outcome: "dead", code: "invalid_grant" });
    let posts = 0;
    const g = await boot({
      refreshBackend: backend,
      keepAliveMs: 20,
      gaugeMs: 20,
      keepAliveAccounts: async (tool: string) => (tool === "claude" ? [acct] : []),
      readGrant: async () => grant,
      refreshImpl: (async (_t: string, _i: unknown, o?: { beforePost?: (i: { fingerprint: string }) => Promise<void> }) => {
        await o?.beforePost?.({ fingerprint: fp });
        posts += 1;
        return { outcome: "refreshed", detail: "", written: [], writeFailures: [] };
      }) as never,
    });
    await waitFor(async () => (await metricsText(g)).includes('outcome="refused-dead"'));
    await Bun.sleep(100);
    expect(posts).toBe(0);
    expect(alerts.filter((a) => a.kind === "login-revoked" || a.kind === "refresh-failed")).toEqual([]);
    const text = await metricsText(g);
    expect(text).not.toContain("ais_gateway_refresh_dead_grant_total{");
    expect(text).not.toContain('outcome="failed"');
    expect(text).toContain('ais_gateway_login_revoked{provider="claude",identity="ka1"} 1');
  });

  test("every replica re-reads the login gauges each tick: a new sign-in clears revoked with no keep-alive and no refresh", async () => {
    const { grantFingerprint } = await import("../../src/identities/oauth-reconcile.ts");
    let refresh = "r-one";
    const grant = () => ({ access_token: "a", refresh_token: refresh, expires_at: 4_000_000_000 });
    const backend = new MemoryRefreshBackend();
    backend.entries.push({ id: 1, ts: new Date().toISOString(), provider: "claude", identity: "ka1", holder: "other-pod:1", oldFp: grantFingerprint(grant()), outcome: "dead", code: "invalid_grant" });
    const g = await boot({
      refreshBackend: backend,
      keepAliveMs: 3_600_000, // this replica never runs the keep-alive (not the leader)
      gaugeMs: 20,
      keepAliveAccounts: async (tool: string) => (tool === "claude" ? [acct] : []),
      readGrant: async () => grant(),
    });
    await waitFor(async () => (await metricsText(g)).includes('ais_gateway_login_revoked{provider="claude",identity="ka1"} 1'));
    expect(await metricsText(g)).toContain('ais_gateway_login_expiry_timestamp_seconds{provider="claude",identity="ka1"} 4000000000');
    refresh = "r-two";
    await waitFor(async () => (await metricsText(g)).includes('ais_gateway_login_revoked{provider="claude",identity="ka1"} 0'));
  });
});

describe("Codex reset credits", () => {
  test("reconciles past another replica's old reading and sends one consume", async () => {
    const now = new Date().toISOString();
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    const shared = new MemoryUsageReadings();
    await shared.save("codex", "codex-member", { status: "live", maxUtilization: 90, windows: [{ label: "~7d", utilization: 90, resetsAt }], capturedAt: now }, 3_600_000);
    await store.putApp({ ...app, name: "codex-reset", provider: "codex", style: "openai", target: { kind: "pin", identity: "codex-member" } });
    let freshReads = 0;
    let consumes = 0;
    const g = await boot({
      usageFor: undefined,
      usageReadings: shared,
      poolMembers: async (provider) => provider === "codex" ? ["codex-member"] : [],
      canonical: async (_provider, identity) => identity,
      fetchUsage: async (_provider, _identity, opts) => {
        if (!opts?.fresh) return { status: "live", maxUtilization: 90, windows: [{ label: "~7d", utilization: 90, resetsAt }], capturedAt: now };
        freshReads++;
        await Bun.sleep(40);
        const used = freshReads === 1 ? 90 : 42;
        return { status: "live", maxUtilization: used, windows: [{ label: "~7d", utilization: used, resetsAt }], capturedAt: new Date().toISOString() };
      },
      fetch: (async (_input, init) => {
        if (init?.method === "POST") {
          consumes++;
          return Response.json({ code: "reset" });
        }
        return Response.json({ available_count: 1 });
      }) as typeof fetch,
    });
    const response = await fetch(`http://127.0.0.1:${g.adminPort}/limits/codex/codex-member/resets/use`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ redeemRequestId: crypto.randomUUID() }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      identity: "codex-member",
      result: "reset",
      reconciliation: { status: "confirmed", usage: { maxUtilization: 42, windows: [{ utilization: 42 }] } },
    });
    expect(freshReads).toBe(2);
    expect(consumes).toBe(1);
  });

  test("does not confirm timestamp or order drift in unchanged full windows", async () => {
    const baseAt = new Date(Date.now() - 1_000).toISOString();
    const shared = new MemoryUsageReadings();
    await shared.save("codex", "codex-member", { status: "live", maxUtilization: 100, windows: [
      { label: "~7d", utilization: 100, resetsAt: "2026-11-27T10:00:00.000Z" },
      { label: "~5h", utilization: 100, resetsAt: "2026-11-26T15:00:00.000Z" },
    ], capturedAt: baseAt }, 3_600_000);
    await store.putApp({ ...app, name: "codex-reset", provider: "codex", style: "openai", target: { kind: "pin", identity: "codex-member" } });
    let freshReads = 0;
    const g = await boot({
      usageFor: undefined,
      usageReadings: shared,
      poolMembers: async (provider) => provider === "codex" ? ["codex-member"] : [],
      canonical: async (_provider, identity) => identity,
      fetchUsage: async (_provider, _identity, opts) => {
        if (!opts?.fresh) return undefined;
        freshReads++;
        return { status: "live", maxUtilization: 100, windows: [
          { label: "~5h", utilization: 100, resetsAt: "2026-11-26T16:00:00.000Z" },
          { label: "~7d", utilization: 100, resetsAt: "2026-11-27T11:00:00.000Z" },
        ], capturedAt: new Date(Date.parse(baseAt) + freshReads * 1_000).toISOString() };
      },
      fetch: (async (_input, init) => init?.method === "POST" ? Response.json({ code: "reset" }) : Response.json({ available_count: 1 })) as typeof fetch,
    });
    const response = await fetch(`http://127.0.0.1:${g.adminPort}/limits/codex/codex-member/resets/use`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ redeemRequestId: crypto.randomUUID() }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: "reset", reconciliation: { status: "pending", usage: { maxUtilization: 100, stale: true } } });
    expect(freshReads).toBe(3);
  });

  test("does not confirm a fresh figure when the baseline is missing", async () => {
    await store.putApp({ ...app, name: "codex-reset", provider: "codex", style: "openai", target: { kind: "pin", identity: "codex-member" } });
    const g = await boot({
      usageFor: undefined,
      poolMembers: async (provider) => provider === "codex" ? ["codex-member"] : [],
      canonical: async (_provider, identity) => identity,
      fetchUsage: async (_provider, _identity, opts) => opts?.fresh
        ? { status: "live", maxUtilization: 0, windows: [{ label: "~7d", utilization: 0 }], capturedAt: new Date(Date.now() + 1_000).toISOString() }
        : undefined,
      fetch: (async (_input, init) => init?.method === "POST" ? Response.json({ code: "reset" }) : Response.json({ available_count: 1 })) as typeof fetch,
    });
    const response = await fetch(`http://127.0.0.1:${g.adminPort}/limits/codex/codex-member/resets/use`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ redeemRequestId: crypto.randomUUID() }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: "reset", reconciliation: { status: "pending" } });
  });

  test("reports pending and retains last-known usage when OpenAI reads fail", async () => {
    const now = new Date().toISOString();
    const shared = new MemoryUsageReadings();
    await shared.save("codex", "codex-member", { status: "live", maxUtilization: 90, windows: [{ label: "~7d", utilization: 90 }], capturedAt: now }, 3_600_000);
    await store.putApp({ ...app, name: "codex-reset", provider: "codex", style: "openai", target: { kind: "pin", identity: "codex-member" } });
    let freshReads = 0;
    const g = await boot({
      usageFor: undefined,
      usageReadings: shared,
      poolMembers: async (provider) => provider === "codex" ? ["codex-member"] : [],
      canonical: async (_provider, identity) => identity,
      fetchUsage: async (_provider, _identity, opts) => {
        if (opts?.fresh) freshReads++;
        return undefined;
      },
      fetch: (async (_input, init) => init?.method === "POST" ? Response.json({ code: "reset" }) : Response.json({ available_count: 1 })) as typeof fetch,
    });
    const response = await fetch(`http://127.0.0.1:${g.adminPort}/limits/codex/codex-member/resets/use`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ redeemRequestId: crypto.randomUUID() }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      result: "reset",
      reconciliation: { status: "pending", usage: { maxUtilization: 90, stale: true } },
    });
    expect(freshReads).toBe(3);
  });

  test("returns pending when the account-scoped OpenAI read exceeds its deadline", async () => {
    const now = new Date().toISOString();
    const shared = new MemoryUsageReadings();
    await shared.save("codex", "codex-member", { status: "live", maxUtilization: 90, windows: [{ label: "~7d", utilization: 90 }], capturedAt: now }, 3_600_000);
    await store.putApp({ ...app, name: "codex-reset", provider: "codex", style: "openai", target: { kind: "pin", identity: "codex-member" } });
    let freshReads = 0;
    const g = await boot({
      usageFor: undefined,
      usageReadings: shared,
      poolMembers: async (provider) => provider === "codex" ? ["codex-member"] : [],
      canonical: async (_provider, identity) => identity,
      fetchUsage: async (_provider, _identity, opts) => {
        if (!opts?.fresh) return { status: "live", maxUtilization: 90, windows: [{ label: "~7d", utilization: 90 }], capturedAt: now };
        freshReads++;
        return await new Promise(() => {});
      },
      fetch: (async (_input, init) => init?.method === "POST" ? Response.json({ code: "reset" }) : Response.json({ available_count: 1 })) as typeof fetch,
    });
    const startedAt = Date.now();
    const response = await fetch(`http://127.0.0.1:${g.adminPort}/limits/codex/codex-member/resets/use`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ redeemRequestId: crypto.randomUUID() }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      result: "reset",
      reconciliation: { status: "pending", usage: { maxUtilization: 90, stale: true } },
    });
    expect(freshReads).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(8_000);
  }, 9_000);

  test("a failed generation write prevents the POST and releases the spend lock", async () => {
    const invalidations = new MemoryResetCreditInvalidations();
    const invalidate = spyOn(invalidations, "invalidate").mockRejectedValueOnce(new Error("synthetic cache failure"));
    try {
      let posts = 0;
      const g = await boot({
        resetCreditInvalidations: invalidations,
        canonical: async (_provider, identity) => identity,
        fetchUsage: async () => undefined,
        fetch: (async (_input, init) => {
          if (init?.method !== "POST") return Response.json({ available_count: 1 });
          posts++;
          return new Response(null, { status: 403 });
        }) as typeof fetch,
      });
      const spend = () => fetch(`http://127.0.0.1:${g.adminPort}/limits/codex/codex-member/resets/use`, {
        method: "POST",
        headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
        body: JSON.stringify({ redeemRequestId: crypto.randomUUID() }),
      });
      expect((await spend()).status).toBe(502);
      expect(posts).toBe(0);
      expect((await spend()).status).toBe(403);
      expect(invalidate).toHaveBeenCalledTimes(2);
      expect(posts).toBe(1);
    } finally {
      invalidate.mockRestore();
    }
  });

  test("a forwarded POST holds the shared lock across credential refresh and invalidates another replica's cache", async () => {
    const member = "fixture-codex";
    const otherMember = "fixture-other-codex";
    const pinned = "fixture-codex-pinned";
    const pooled = "fixture-codex-pooled";
    const pinnedToken = generateToken();
    const pooledToken = generateToken();
    for (const [name, token, target] of [
      [pinned, pinnedToken, { kind: "pin", identity: member }],
      [pooled, pooledToken, { kind: "pool" }],
    ] as const) {
      await store.putApp({ ...app, name, provider: "codex", style: "openai", target });
      await store.addToken({ app: name, prefix: token.prefix, hash: token.hash, createdAt: app.createdAt });
    }
    const backend = new MemoryRefreshBackend();
    const invalidations = new MemoryResetCreditInvalidations();
    const retryEntered = Promise.withResolvers<void>();
    const releasePost = Promise.withResolvers<void>();
    const contender = Promise.withResolvers<void>();
    const acquire = backend.acquire.bind(backend);
    let watchForContender = false;
    const acquireSpy = spyOn(backend, "acquire").mockImplementation((key, timeout) => {
      if (watchForContender && key.provider !== "codex") contender.resolve();
      return acquire(key, timeout);
    });
    let available = 1;
    const requests: Array<{ query: string; body: string; header: string | null }> = [];
    const forwardedBody = '{ "redeem_request_id": "SYNTHETIC_FIXTURE_FORWARDED", "credit_id": "RateLimitResetCredit_SYNTHETIC_FIXTURE_FORWARDED" }';
    const shared: Partial<GatewayHooks> = {
      refreshBackend: backend,
      resetCreditInvalidations: invalidations,
      keepAliveAccounts: async () => [],
      poolMembers: async () => [member],
      canonical: async (_provider, name) => name,
      fetchUsage: async () => undefined,
      creds: {
        get: async (_provider, identity) => {
          const lock = await backend.acquire({ provider: "codex", identity }, 500);
          await lock.release();
          return { identity, accessToken: "access-SYNTHETIC_FIXTURE_OLD" };
        },
        refreshAfter401: async (_provider, identity) => {
          const lock = await backend.acquire({ provider: "codex", identity }, 500);
          await lock.release();
          return { identity, accessToken: "access-SYNTHETIC_FIXTURE_NEW" };
        },
      },
      fetch: (async (input, init) => {
        const url = new URL(String(input));
        if (init?.method !== "POST") return Response.json({ available_count: available });
        const headers = new Headers(init.headers);
        const body = typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as Uint8Array);
        requests.push({ query: url.search, body, header: headers.get("x-fixture-request") });
        if (!url.search) return Response.json({ code: "no_credit" });
        if (headers.get("authorization") === "Bearer access-SYNTHETIC_FIXTURE_OLD") return new Response(null, { status: 401 });
        retryEntered.resolve();
        await releasePost.promise;
        available = 0;
        return new Response("provider refused", { status: 403, headers: { "retry-after": "15", "content-type": "text/plain" } });
      }) as typeof fetch,
    };
    const a = await boot(shared);
    const b = await boot(shared);
    const inventory = () => fetch(`${base(b)}/${pooled}/wham/rate-limit-reset-credits`, { headers: { authorization: `Bearer ${pooledToken.token}`, "user-agent": "codex_cli_rs/0.167.0" } });
    expect(await (await inventory()).json()).toEqual({ available_count: 1 });
    const forward = fetch(`${base(a)}/${pinned}/wham/rate-limit-reset-credits/consume?fixture=1`, {
      method: "POST",
      headers: { authorization: `Bearer ${pinnedToken.token}`, "content-type": "application/json", "user-agent": "codex_cli_rs/0.167.0", "x-fixture-request": "preserved" },
      body: forwardedBody,
    });
    try {
      await Promise.race([retryEntered.promise, forward.then(() => { throw new Error("forwarded POST did not refresh"); })]);
      expect(await invalidations.version(member)).toBe("1");
      watchForContender = true;
      const manual = fetch(`http://127.0.0.1:${b.adminPort}/limits/codex/${otherMember}/resets/use`, {
        method: "POST",
        headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
        body: JSON.stringify({ redeemRequestId: crypto.randomUUID() }),
      });
      await contender.promise;
      const sent = { query: "?fixture=1", body: forwardedBody, header: "preserved" };
      expect(requests).toEqual([sent, sent]);
      releasePost.resolve();
      const response = await forward;
      expect(response.status).toBe(403);
      expect(response.headers.get("retry-after")).toBe("15");
      expect(await response.text()).toBe("provider refused");
      expect(await (await manual).json()).toMatchObject({ result: "no_credit" });
      expect(requests).toHaveLength(3);
      expect(await invalidations.version(member)).toBe("1");
      expect(await (await inventory()).json()).toEqual({ available_count: 0 });
    } finally {
      releasePost.resolve();
      acquireSpy.mockRestore();
    }
  });

  test("uses the injected fetch and keeps a confirmed zero when usage has no windows", async () => {
    await seed();
    const resetRequests: string[] = [];
    const g = await boot({
      usageFor: undefined,
      identityState: async () => "ok",
      poolMembers: async (provider) => provider === "codex" ? ["codex-member"] : [],
      fetchUsage: async (provider) => provider === "codex" ? { status: "live", maxUtilization: 0, windows: [], capturedAt: new Date().toISOString() } : undefined,
      fetch: (async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname === "/backend-api/wham/rate-limit-reset-credits") {
          resetRequests.push(url.pathname);
          return Response.json({ available_count: 0 });
        }
        return fetch(`http://127.0.0.1:${upstream.port}${url.pathname}${url.search}`, init);
      }) as typeof fetch,
    });
    const admin = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${g.adminPort}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json", ...init.headers },
    });
    expect((await admin("/apps/codex-app", { method: "PUT", body: JSON.stringify({ owner: "o", namespace: "agents", consumer: "agents", provider: "codex", style: "openai", target: { kind: "pin", identity: "codex-member" } }) })).status).toBe(201);
    const { limits } = await (await admin("/limits?provider=codex")).json() as { limits: Array<Record<string, unknown>> };
    expect(limits.find((row) => row.identity === "codex-member")).toMatchObject({ status: "live", maxUtilization: 0, manualReset: { availableCount: 0 } });
    expect(resetRequests).toContain("/backend-api/wham/rate-limit-reset-credits");
  });
});

describe("usage warm readiness", () => {
  const metricsText = async (g: { port: number }): Promise<string> => (await fetch(`${base(g)}/metrics`)).text();
  const readyText = async (g: { port: number }): Promise<{ status: number; text: string }> => {
    const r = await fetch(`${base(g)}/readyz`);
    return { status: r.status, text: await r.text() };
  };
  const limits = async (g: { adminPort: number }) =>
    (await (await fetch(`http://127.0.0.1:${g.adminPort}/limits`, { headers: { authorization: `Bearer ${ADMIN}` } })).json()) as { limits: Array<{ provider: string; identity: string; status: string; maxUtilization?: number }> };
  const LIVE = { status: "live" as const, maxUtilization: 42, windows: [], capturedAt: "2026-11-20T00:00:00.000Z" };

  test("readyz waits for the slow identity, then limits shows its figure", async () => {
    await seed();
    let finish!: () => void;
    const slow = new Promise<void>((r) => (finish = r));
    const g = await boot({ usageFor: undefined, poolMembers: async () => [], fetchUsage: async () => (await slow, LIVE) });
    await Bun.sleep(100);
    const cold = await readyText(g);
    expect(cold.status).toBe(503);
    expect(cold.text).toBe("warming usage cache\n");
    expect(g.ready()).toBe(false);
    const coldMetrics = await metricsText(g);
    expect(coldMetrics).toContain('ais_gateway_readiness_state{state="cold"} 1');
    expect(coldMetrics).toMatch(/ais_pg_pool_max\{app="gateway-node"\} \d+/);
    expect(coldMetrics).toContain('ais_pg_operations_inflight{app="gateway-node"} 0');
    expect(coldMetrics).toMatch(/ais_pg_operations_inflight_peak\{app="gateway-node"\} \d+/);
    expect(coldMetrics).toContain('ais_pg_dedicated_connection_up{app="gateway-node",kind="listen"} 0');
    expect(coldMetrics).not.toContain('ais_pg_dedicated_connection_up{app="gateway-node",kind="leader"}');
    finish();
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const m = await metricsText(g);
    expect(m).toContain("ais_gateway_ready 1");
    expect(m).toContain('ais_gateway_readiness_state{state="warm"} 1');
    expect(m).toContain("ais_gateway_usage_warmup_timeouts_total 0");
    const row = (await limits(g)).limits.find((l) => l.identity === "id1");
    expect(row?.status).toBe("live");
    expect(row?.maxUtilization).toBe(42);
  });

  test("N2: the pool headroom gauge is set only after warm-up, and falls to 0 when the pool has no members", async () => {
    await seed();
    let finish!: () => void;
    const slow = new Promise<void>((r) => (finish = r));
    let members = ["id1"];
    const WEEK = { status: "live" as const, maxUtilization: 20, windows: [{ label: "weekly", utilization: 20 }], capturedAt: "2026-11-20T00:00:00.000Z" };
    const g = await boot({ usageFor: undefined, poolMembers: async () => members, gaugeMs: 20, fetchUsage: async () => (await slow, WEEK) });
    await Bun.sleep(120);
    expect(await metricsText(g)).not.toContain("ais_gateway_pool_members_with_headroom{");
    finish();
    await waitFor(async () => (await metricsText(g)).includes('ais_gateway_pool_members_with_headroom{provider="claude",threshold="0.9"} 1'));
    members = [];
    await waitFor(async () => (await metricsText(g)).includes('ais_gateway_pool_members_with_headroom{provider="claude",threshold="0.9"} 0'));
  });

  test("a never-resolving fetch times out, warns with the identity, and the gateway turns ready", async () => {
    await seed();
    const warnings: string[] = [];
    console.warn = (...a: unknown[]) => void warnings.push(a.join(" "));
    const g = await boot({ usageFor: undefined, poolMembers: async () => [], usageWarmTimeoutMs: 80, fetchUsage: () => new Promise(() => {}) });
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    expect(warnings.some((w) => w.includes("claude/id1"))).toBe(true);
    const m = await metricsText(g);
    expect(m).toContain("ais_gateway_usage_warmup_timeouts_total 1");
    expect(m).toContain("ais_gateway_usage_warmup_cold_identities 1");
    expect(m).toContain('ais_gateway_readiness_state{state="timeout"} 1');
    expect(m).toContain('ais_gateway_readiness_state{state="cold"} 0');
    expect(m).toContain("ais_gateway_ready 1");
  });

  test("readiness drops at once when stop starts", async () => {
    await seed();
    const g = await boot({ usageFor: undefined, poolMembers: async () => [], fetchUsage: async () => LIVE });
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    expect(g.ready()).toBe(true);
    const stopped = g.stop();
    expect(g.ready()).toBe(false);
    await stopped;
  });

  test("a warm set that never resolves still turns ready after the timeout", async () => {
    await seed();
    const warnings: string[] = [];
    console.warn = (...a: unknown[]) => void warnings.push(a.join(" "));
    const g = await boot({ usageFor: undefined, poolMembers: () => new Promise<string[]>(() => {}), usageWarmTimeoutMs: 80, fetchUsage: async () => LIVE });
    const t0 = Date.now();
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200, 1500);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(warnings.some((w) => w.includes("<warm set unreadable>"))).toBe(true);
    expect(await metricsText(g)).toContain("ais_gateway_usage_warmup_timeouts_total 1");
  });

  test("an enumeration that keeps failing ends as a timeout", async () => {
    await seed();
    const g = await boot({ usageFor: undefined, poolMembers: async () => [], canonical: async () => { throw new Error("registry unreadable"); }, usageWarmTimeoutMs: 80, fetchUsage: async () => LIVE });
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200, 1500);
    const m = await metricsText(g);
    expect(m).toContain("ais_gateway_usage_warmup_timeouts_total 1");
    expect(m).toContain('ais_gateway_readiness_state{state="timeout"} 1');
  });

  test("stop during the warm-up is not ready, counts no timeout and warns nothing", async () => {
    await seed();
    const warnings: string[] = [];
    console.warn = (...a: unknown[]) => void warnings.push(a.join(" "));
    const g = await boot({ usageFor: undefined, poolMembers: async () => [], usageWarmTimeoutMs: 150, fetchUsage: () => new Promise(() => {}) });
    await Bun.sleep(30);
    expect(g.ready()).toBe(false);
    const stopped = g.stop();
    expect(g.ready()).toBe(false);
    await stopped;
    await Bun.sleep(250);
    expect(warnings.some((w) => w.includes("ready anyway"))).toBe(false);
  });

  test("the warm-up duration gauge is above zero after a delayed warm", async () => {
    await seed();
    const g = await boot({ usageFor: undefined, poolMembers: async () => [], fetchUsage: async () => (await Bun.sleep(60), LIVE) });
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const m = await metricsText(g);
    const seconds = Number(/ais_gateway_usage_warmup_seconds ([0-9.]+)/.exec(m)?.[1]);
    expect(seconds).toBeGreaterThan(0);
  });

  test("the warm set is the one GET /limits lists, with pool members and aliases", async () => {
    await seed();
    const fetched: string[] = [];
    const g = await boot({
      usageFor: undefined,
      poolMembers: async (p) => (p === "claude" ? ["m1", "alias2"] : []),
      canonical: async (_p, i) => (i === "alias2" ? "m2" : i),
      fetchUsage: async (p, i) => (fetched.push(`${p}/${i}`), LIVE),
    });
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    expect([...new Set(fetched)].sort()).toEqual(["claude/id1", "claude/m1", "claude/m2"]);
    const listed = (await limits(g)).limits.map((l) => `${l.provider}/${l.identity}`).sort();
    expect(listed).toEqual([...new Set(fetched)].sort());
  });

  test("a replica seeded from shared readings shows figures right after ready, though upstream answers 429", async () => {
    await seed();
    const shared = new MemoryUsageReadings();
    await shared.save("claude", "id1", LIVE, 600_000);
    const g = await boot({
      usageFor: undefined,
      poolMembers: async () => [],
      usageReadings: shared,
      fetchUsage: async () => ({ status: "unavailable" as const, error: "429", capturedAt: "2026-11-20T00:00:00.000Z" }),
    });
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const row = (await limits(g)).limits.find((l) => l.identity === "id1");
    expect(row?.status).not.toBe("unavailable");
    expect(row?.maxUtilization).toBe(42);
  });

  test("an empty shared table and a no-figure upstream still turn ready, unavailable only for that identity", async () => {
    await seed();
    const g = await boot({
      usageFor: undefined,
      poolMembers: async (p) => (p === "claude" ? ["m1"] : []),
      usageReadings: new MemoryUsageReadings(),
      fetchUsage: async (_p, i) => (i === "m1" ? LIVE : { status: "unavailable" as const, capturedAt: "2026-11-20T00:00:00.000Z" }),
    });
    await waitFor(async () => (await status(`${base(g)}/readyz`)) === 200);
    const rows = (await limits(g)).limits;
    expect(rows.find((l) => l.identity === "m1")?.maxUtilization).toBe(42);
    expect(rows.find((l) => l.identity === "id1")?.status).toBe("unavailable");
  });
});

describe("automatic Codex reset integration", () => {
  const identity = "fixture-codex";
  const pool = "fixture-pool";
  const creditId = "RateLimitResetCredit_SYNTHETIC_FIXTURE_CURRENT";
  const otherCredit = "RateLimitResetCredit_SYNTHETIC_FIXTURE_OTHER";
  const accountId = "account-SYNTHETIC_FIXTURE_CODEX";
  const quota = ' { "error" : { "type" : "usage_limit_reached" } } \n';

  test("canonicalises registry aliases and intersects with the routed union", () => {
    const real = { name: identity, label: identity, configDir: "/x/member", aliases: ["fixture-alias"] };
    expect(codexAutoResetPools({ version: 1, identities: [
      real,
      { name: "not-routed", label: "not-routed", configDir: "/x/not-routed" },
      { name: pool, label: pool, configDir: "/x/pool",
        swapPool: { accounts: ["fixture-alias", identity, "not-routed", "absent"] } },
    ] }, [identity])).toEqual([{ name: pool, members: [identity] }]);
  });

  type Scenario = "success" | "expired" | "missing" | "logged-out" | "preflight" | "version" | "wrong-type" | "wrong-type-recheck" | "model-blocked" | "manual-race" | "generation-unavailable" | "ambiguous" | "credit-mismatch" | "other-pool" | 401 | 422;

  interface SetupOptions {
    /** Holds every provider spend (any scenario) until `releasePost` resolves. */
    gate?: boolean;
    /** Moves the cached weekly reset time by this many milliseconds on each read. */
    resetStepMs?: number;
    /** Runs on each cached usage read. */
    onUsage?: (reads: number) => Promise<void> | void;
    /**
     * Holds the first replay after the renewal at the provider: `headers` sends no answer, `stream` sends an event stream that has no
     * event. A test then ends the leader's client and reads `held`.
     */
    holdReplay?: "headers" | "stream";
  }

  async function setup(scenario: Scenario, advanceVersion?: () => void, options: SetupOptions = {}) {
    let clock = Date.now();
    // A whole minute plus 10 s: a step of a few seconds stays in the same minute.
    const cachedResetMs = Math.ceil((clock + 3_600_000) / 60_000) * 60_000 + 10_000;
    let usageReads = 0;
    const resetAt = Math.floor((clock + 3_600_000) / 1000);
    const expiry = new Date(clock + 600_000).toISOString();
    const lock = new MemoryRefreshBackend();
    const entered = Promise.withResolvers<void>();
    const releasePost = Promise.withResolvers<void>();
    const followerQuota = Promise.withResolvers<void>();
    const auto = new MemoryAutoResetStore(() => clock);
    const readings = new MemoryUsageReadings(() => clock);
    const secondIdentity = "fixture-second";
    const invalidations = new MemoryResetCreditInvalidations();
    const generations = scenario === "generation-unavailable" ? {
      version: async () => { throw new Error("synthetic generation failure"); },
      invalidate: (name: string) => invalidations.invalidate(name),
    } : invalidations;
    const manual = scenario === "manual-race" ? await boot({
      refreshBackend: lock,
      resetCreditInvalidations: invalidations,
      canonical: async (_provider, name) => name,
      fetchUsage: async () => undefined,
      fetch: (async (_url, init) => init?.method === "POST"
        ? Response.json({ code: "nothing_to_reset" })
        : Response.json({ available_count: 1 })) as typeof fetch,
    }) : undefined;
    await auto.setEnabled("codex", pool, true);
    const name = "fixture-auto-codex";
    await store.putApp({ ...app, name, provider: "codex", style: "openai", target: { kind: "pool" } });
    const t = generateToken();
    await store.addToken({ app: name, prefix: t.prefix, hash: t.hash, createdAt: app.createdAt });
    const inventory = (id: string, reset_type = "codex_rate_limits") => Response.json({ available_count: 1, credits: [{ status: "available", id, reset_type, expires_at: expiry }] });
    let served = false;
    let posts = 0;
    let inferences = 0;
    let inventories = 0;
    let ordinaryFresh = 0;
    const requests: Array<Record<string, string>> = [];
    const held = { reached: Promise.withResolvers<void>(), upstreamAborted: false, streamCancelled: Promise.withResolvers<void>() };
    let replayHeld = false;
    const g = await boot({
      now: () => new Date(clock),
      autoReset: { store: auto, pools: async () => [{ name: pool, members: [scenario === "other-pool" ? "fixture-elsewhere" : identity] }] },
      usageReadings: readings,
      refreshBackend: lock,
      resetCreditInvalidations: generations,
      keepAliveAccounts: async () => [],
      usageFor: async () => {
        usageReads++;
        await options.onUsage?.(usageReads);
        return {
          status: served ? "live" : "rate-limited",
          capturedAt: new Date(clock).toISOString(),
          windows: [{ label: "week", utilization: served ? 10 : 100, resetsAt: new Date(options.resetStepMs === undefined ? resetAt * 1000 : cachedResetMs + (usageReads - 1) * options.resetStepMs).toISOString() }],
        };
      },
      fetchUsage: async (_provider, _identity, opts) => {
        if (opts?.fresh) ordinaryFresh++;
        return undefined;
      },
      poolMembers: async (provider) => provider === "codex" ? (scenario === "logged-out" || scenario === "manual-race" ? [identity, secondIdentity] : [identity]) : [],
      canonical: async (_provider, name) => name,
      creds: {
        loggedOut: async (_provider, name) => scenario === "logged-out" && name === secondIdentity,
        get: async (_provider, name) => ({ identity: name, accessToken: "access-SYNTHETIC_FIXTURE_CODEX", accountId }),
        refreshAfter401: async () => { throw new Error("unexpected refresh"); },
      },
      fetch: (async (url, init) => {
        const path = new URL(String(url)).pathname;
        expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe(accountId);
        if (path.endsWith("/usage")) {
          return Response.json({
            rate_limit: { allowed: served, primary_window: {
              limit_window_seconds: 604800, reset_at: resetAt, used_percent: served ? 10 : 100,
            } },
            ...(scenario === "model-blocked" && served ? { additional_rate_limits: [{
              normal_model_slug: "fixture",
              rate_limit: { allowed: false, limit_reached: true, primary_window: {
                limit_window_seconds: 18_000, reset_at: resetAt, used_percent: 20,
              } },
            }] } : {}),
          });
        }
        if (path.endsWith("/rate-limit-reset-credits")) {
          inventories++;
          if (inventories === 1 && manual) {
            const spent = await fetch(`http://127.0.0.1:${manual.adminPort}/limits/codex/${secondIdentity}/resets/use`, {
              method: "POST",
              headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
              body: JSON.stringify({ redeemRequestId: crypto.randomUUID() }),
            });
            expect(spent.status).toBe(200);
            expect(await spent.json()).toMatchObject({ result: "nothing_to_reset" });
            expect(await invalidations.version(secondIdentity)).toBe("1");
          }
          if (scenario === "wrong-type" || (scenario === "wrong-type-recheck" && inventories === 2)) return inventory(creditId, "unrelated");
          if (inventories === 2) {
            if (scenario === "expired") clock += 46_000;
            if (scenario === "missing") return inventory(otherCredit);
            if (scenario === "preflight") throw new Error("synthetic inventory failure");
            if (scenario === "version") advanceVersion?.();
          }
          return inventory(creditId);
        }
        if (path.endsWith("/consume")) {
          posts++;
          requests.push(JSON.parse(String(init?.body)));
          entered.resolve();
          if (scenario === "success" || options.gate) await releasePost.promise;
          if (typeof scenario === "number") return new Response(null, { status: scenario });
          if (scenario === "ambiguous") throw new Error("synthetic connection reset");
          served = true;
          return Response.json({
            code: "reset", windows_reset: 1, ...(scenario === "credit-mismatch" ? { credit: { id: otherCredit } } : {}),
          });
        }
        if (++inferences === 2) followerQuota.resolve();
        if (options.holdReplay && served && !replayHeld) {
          replayHeld = true;
          held.reached.resolve();
          init?.signal?.addEventListener("abort", () => { held.upstreamAborted = true; }, { once: true });
          if (options.holdReplay === "headers") {
            return await new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
          }
          return new Response(new ReadableStream({ cancel: () => held.streamCancelled.resolve() }), { headers: { "content-type": "text/event-stream" } });
        }
        return served ? Response.json({ accepted: true })
          : new Response(quota, { status: 429, headers: { "retry-after": "81" } });
      }) as typeof fetch,
    });
    const call = () => fetch(`${base(g)}/${name}/v1/responses`, {
      method: "POST", body: '{"model":"fixture","stream":false}',
      headers: { authorization: `Bearer ${t.token}`, "user-agent": "codex_cli_rs/0.167.0" },
    });
    return {
      g, token: t.token, auto, call, entered, releasePost, followerQuota, held, requests, readings, invalidations, lock,
      counts: () => ({ posts, inferences, inventories, ordinaryFresh }),
    };
  }

  test("records the provider-reported credit before an automatic mismatch can release the spend lock", async () => {
    const state = await setup("credit-mismatch");
    let redemptionLocked = false;
    const acquire = state.lock.acquire.bind(state.lock);
    spyOn(state.lock, "acquire").mockImplementation(async (scope, timeout) => {
      const handle = await acquire(scope, timeout);
      if (scope.provider !== "internal-codex-redemption") return handle;
      redemptionLocked = true;
      const release = handle.release.bind(handle);
      handle.release = () => {
        redemptionLocked = false;
        return release();
      };
      return handle;
    });
    const persist = state.auto.recordReportedCredit.bind(state.auto);
    const record = spyOn(state.auto, "recordReportedCredit").mockImplementation(async (...args) => {
      expect(redemptionLocked).toBe(true);
      return persist(...args);
    });
    const answer = await state.call();
    expect(answer.status).toBe(429);
    expect(await answer.text()).toBe(quota);
    expect(state.counts()).toMatchObject({ posts: 1, inferences: 1 });
    expect(record).toHaveBeenCalledWith(state.requests[0].redeem_request_id, otherCredit, "reset");
    expect(await state.auto.lastMemberClaim("codex", identity)).toMatchObject({
      status: "unknown", creditId, creditedId: otherCredit,
    });
  });

  test("an automatic spend cannot send if its account guard write fails", async () => {
    const state = await setup("credit-mismatch");
    spyOn(state.auto, "beginSpend").mockRejectedValue(new Error("synthetic failure before commit"));
    const response = await state.call();
    expect(response.status).toBe(429);
    expect(await response.text()).toBe(quota);
    expect(state.counts().posts).toBe(0);
  });

  test("an automatic mismatch leaves its account guarded if every outcome write fails", async () => {
    const state = await setup("credit-mismatch");
    const receipt = spyOn(state.auto, "recordReportedCredit").mockRejectedValue(new Error("synthetic failure before commit"));
    const finish = spyOn(state.auto, "finish").mockRejectedValue(new Error("synthetic failure before commit"));
    const response = await state.call();
    expect(response.status).toBe(429);
    expect(await response.text()).toBe(quota);
    expect(state.counts().posts).toBe(1);
    expect(receipt).toHaveBeenCalledTimes(2);
    expect(finish).toHaveBeenCalledTimes(1);
    expect(await state.auto.lastMemberClaim("codex", identity)).toMatchObject({ spendPending: true });
  });

  test("a pool that holds other members still asks upstream directly without running another pool's recovery", async () => {
    const state = await setup("other-pool");
    const answer = await state.call();
    expect(answer.status).toBe(429);
    await answer.arrayBuffer();
    // Never refuses solely from cached usage: asks upstream directly, and triggers no credit spend or inventory read.
    expect(state.counts()).toMatchObject({ posts: 0, inferences: 1, inventories: 0 });
  });

  test("a follower on the same replica waits for the first request to renew, then runs without a second probe or spend", async () => {
    const state = await setup("success");
    const followers = watchFollowers();
    const first = state.call();
    try {
      await state.entered.promise;
      const second = state.call();
      await followers.until(1);
      // The probe of the first request is in flight: the follower asks no provider and waits for it.
      expect(state.counts()).toMatchObject({ posts: 1, inferences: 1 });
      state.releasePost.resolve();
      expect(await (await first).json()).toEqual({ accepted: true });
      const answer = await second;
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ accepted: true });
      // One provider probe (the first request's 429), one spend, and one answered replay for each of the two requests.
      expect(state.counts()).toMatchObject({ posts: 1, inferences: 3, inventories: 2 });
      const claim = await state.auto.lastMemberClaim("codex", identity);
      expect(claim).toMatchObject({ status: "reset", creditId, creditedId: creditId });
      expect(state.requests).toEqual([{ credit_id: creditId, redeem_request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
      await waitFor(async () => (await state.readings.load("codex", identity))?.reading.maxUtilization === 10);
      expect(state.counts().ordinaryFresh).toBe(0);
    } finally {
      followers.restore();
      state.releasePost.resolve();
    }
  });

  test("a follower gets the pool's own answer when the renewal it waits for fails", async () => {
    const state = await setup(422, undefined, { gate: true });
    const followers = watchFollowers();
    const first = state.call();
    try {
      await state.entered.promise;
      const second = state.call();
      await followers.until(1);
      expect(state.counts()).toMatchObject({ posts: 1, inferences: 1 });
      state.releasePost.resolve();
      const firstAnswer = await first;
      expect(firstAnswer.status).toBe(429);
      await firstAnswer.arrayBuffer();
      const answer = await second;
      expect(answer.status).toBe(429);
      await answer.arrayBuffer();
      // The follower probed nothing and spent nothing.
      expect(state.counts()).toMatchObject({ posts: 1, inferences: 1 });
    } finally {
      followers.restore();
      state.releasePost.resolve();
    }
  });

  test("a follower whose client leaves while it waits makes no provider call and leaves the renewal alone", async () => {
    const state = await setup("success");
    const followers = watchFollowers();
    const first = state.call();
    try {
      await state.entered.promise;
      const gone = new AbortController();
      const second = fetch(`${base(state.g)}/fixture-auto-codex/v1/responses`, {
        method: "POST", body: '{"model":"fixture","stream":false}',
        headers: { authorization: `Bearer ${state.token}`, "user-agent": "codex_cli_rs/0.167.0" }, signal: gone.signal,
      });
      await followers.until(1);
      gone.abort();
      await expect(second).rejects.toThrow();
      // The client side rejects at once. The release must wait until the server has seen the abort and stopped the follower wait timer.
      await followers.untilLeft(1);
      expect(state.counts()).toMatchObject({ posts: 1, inferences: 1 });
      state.releasePost.resolve();
      expect(await (await first).json()).toEqual({ accepted: true });
      expect(state.counts()).toMatchObject({ posts: 1, inferences: 2, inventories: 2 });
    } finally {
      followers.restore();
      state.releasePost.resolve();
    }
  });

  test("a leader client that leaves while the spend runs does not end the renewal for its followers", async () => {
    const state = await setup("success");
    const followers = watchFollowers();
    const leaderGone = new AbortController();
    const leader = fetch(`${base(state.g)}/fixture-auto-codex/v1/responses`, {
      method: "POST", body: '{"model":"fixture","stream":false}',
      headers: { authorization: `Bearer ${state.token}`, "user-agent": "codex_cli_rs/0.167.0" }, signal: leaderGone.signal,
    });
    try {
      await state.entered.promise;
      const follower = state.call();
      await followers.until(1);
      leaderGone.abort();
      await expect(leader).rejects.toThrow();
      // The spend is sent: the follower keeps waiting and no second spend starts.
      expect(state.counts()).toMatchObject({ posts: 1, inferences: 1 });
      state.releasePost.resolve();
      const answer = await follower;
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ accepted: true });
      expect(await state.auto.lastMemberClaim("codex", identity)).toMatchObject({ status: "reset", creditId, creditedId: creditId });
      // The pool is restored: no member hold and no 5 min wait stand in the way of a later request.
      const later = await state.call();
      expect(later.status).toBe(200);
      expect(await later.json()).toEqual({ accepted: true });
      expect(state.counts()).toMatchObject({ posts: 1, inferences: 3 });
    } finally {
      followers.restore();
      state.releasePost.resolve();
    }
  });

  test.each(["headers", "stream"] as const)("a leader client that leaves while its replay waits at the provider (%s) stops the replay and still serves the followers", async (holdReplay) => {
    const state = await setup("success", undefined, { holdReplay });
    const followers = watchFollowers();
    const leaderGone = new AbortController();
    const leader = fetch(`${base(state.g)}/fixture-auto-codex/v1/responses`, {
      method: "POST", body: '{"model":"fixture","stream":false}',
      headers: { authorization: `Bearer ${state.token}`, "user-agent": "codex_cli_rs/0.167.0" }, signal: leaderGone.signal,
    });
    try {
      await state.entered.promise;
      const follower = state.call();
      await followers.until(1);
      state.releasePost.resolve();
      // The spend is done and the replay waits at the provider: the leader's client leaves now.
      await state.held.reached.promise;
      leaderGone.abort();
      await expect(leader).rejects.toThrow();
      await waitFor(async () => state.held.upstreamAborted);
      if (holdReplay === "stream") await state.held.streamCancelled.promise;
      const answer = await follower;
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ accepted: true });
      // One spend. The abandoned replay (call 2) was never answered, and the follower sent its own request (call 3).
      expect(state.counts()).toMatchObject({ posts: 1, inferences: 3 });
      expect(await state.auto.lastMemberClaim("codex", identity)).toMatchObject({ status: "reset", creditId, creditedId: creditId });
    } finally {
      followers.restore();
      state.releasePost.resolve();
    }
  });

  test("no cross-request backoff blocks subsequent requests after an expired reset credit check", async () => {
    const state = await setup("expired", undefined, { resetStepMs: 1_000 });
    const firstAnswer = await state.call();
    expect(firstAnswer.status).toBe(429);
    await firstAnswer.arrayBuffer();
    expect(state.counts()).toMatchObject({ posts: 0, inferences: 1, inventories: 2 });
    const secondAnswer = await state.call();
    expect(secondAnswer.status).toBe(429);
    await secondAnswer.arrayBuffer();
    // No cross-request quota hold: the second request still checks upstream directly (and spends nothing).
    expect(state.counts()).toMatchObject({ posts: 0, inferences: 2, inventories: 2 });
  });

  // The client leaves during one of the cached usage reads of its request, whichever one is the claim pass. The socket close needs
  // a moment to reach the gateway and the test has no signal for it, so the read waits a short bounded time.
  test.each([1, 2, 3])("a client that leaves during cached usage read %i leaves no claim behind", async (leaveAt) => {
    const gone = new AbortController();
    const state = await setup("success", undefined, {
      onUsage: async (reads) => {
        if (reads !== leaveAt) return;
        gone.abort();
        await Bun.sleep(100);
      },
    });
    const first = fetch(`${base(state.g)}/fixture-auto-codex/v1/responses`, {
      method: "POST", body: '{"model":"fixture","stream":false}',
      headers: { authorization: `Bearer ${state.token}`, "user-agent": "codex_cli_rs/0.167.0" }, signal: gone.signal,
    });
    await expect(first).rejects.toThrow();
    await Bun.sleep(100);
    expect(state.counts().posts).toBe(0);
    // A later request probes at once: no claim stands in its way.
    state.releasePost.resolve();
    const later = await state.call();
    expect(later.status).toBe(200);
    expect(state.counts().posts).toBe(1);
  });

  test.each(["expired", "missing", "preflight", 401, 422] as const)("returns the original 429 when the spend fails (%p)", async (scenario) => {
    const state = await setup(scenario);
    const response = await state.call();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("81");
    expect(await response.text()).toBe(quota);
    expect(state.counts()).toMatchObject({ posts: typeof scenario === "number" ? 1 : 0, inferences: 1, inventories: 2 });
    expect(await state.auto.lastMemberClaim("codex", identity)).toMatchObject({ status: "rejected" });
  });

  test("does not claim when a configured routed member lacks fresh proof", async () => {
    const state = await setup("logged-out");
    const response = await state.call();
    expect(response.status).toBe(429);
    expect(await response.text()).toBe(quota);
    expect(state.counts()).toMatchObject({ posts: 0, inferences: 1, inventories: 0 });
    expect(await state.auto.lastMemberClaim("codex", identity)).toBeUndefined();
  });

  test("rejects other reset types before selection and on the locked recheck", async () => {
    const first = await setup("wrong-type");
    expect((await first.call()).status).toBe(429);
    expect(first.counts()).toMatchObject({ posts: 0, inventories: 1 });
    expect(await first.auto.lastMemberClaim("codex", identity)).toBeUndefined();

    const second = await setup("wrong-type-recheck");
    expect((await second.call()).status).toBe(429);
    expect(second.counts()).toMatchObject({ posts: 0, inventories: 2 });
    expect(await second.auto.lastMemberClaim("codex", identity)).toMatchObject({ status: "rejected" });
  });

  test("rejects a claim after another replica manually redeems for a different member", async () => {
    const state = await setup("manual-race");
    const response = await state.call();
    expect(response.status).toBe(429);
    expect(await response.text()).toBe(quota);
    expect(state.counts()).toMatchObject({ posts: 0, inventories: 1 });
    expect(await state.auto.lastMemberClaim("codex", identity)).toMatchObject({ status: "rejected" });
  });

  test("preserves the provider 429 while the requested model remains blocked after reset", async () => {
    const state = await setup("model-blocked");
    const response = await state.call();
    expect(response.status).toBe(429);
    expect(await response.text()).toBe(quota);
    expect(state.counts()).toMatchObject({ posts: 1, inferences: 1 });
  }, 12_000);

  test("returns the original 429 when shared generations are unavailable", async () => {
    const state = await setup("generation-unavailable");
    expect(await (await state.call()).text()).toBe(quota);
    expect(state.counts()).toMatchObject({ posts: 0, inferences: 1, inventories: 0 });
    expect(await state.auto.lastMemberClaim("codex", identity)).toBeUndefined();
  });

  test("keeps the generation advanced after an ambiguous POST and never repeats the spend", async () => {
    const state = await setup("ambiguous");
    expect(await (await state.call()).text()).toBe(quota);
    expect(await state.invalidations.version(identity)).toBe("1");
    expect(state.counts()).toMatchObject({ posts: 1, inferences: 1 });
    expect(await state.auto.lastMemberClaim("codex", identity)).toMatchObject({ status: "unknown" });
  }, 12_000);

  test("does not send the POST after the credit generation changes under the lock", async () => {
    let version = "0";
    const generation = spyOn(MemoryResetCreditInvalidations.prototype, "version").mockImplementation(async () => version);
    try {
      const state = await setup("version", () => { version = "1"; });
      const response = await state.call();
      expect(response.status).toBe(429);
      expect(await response.text()).toBe(quota);
      expect(state.counts()).toMatchObject({ posts: 0, inferences: 1, inventories: 2 });
      expect(await state.auto.lastMemberClaim("codex", identity)).toMatchObject({ status: "rejected" });
    } finally {
      generation.mockRestore();
    }
  });
});

describe("automatic Claude reset integration", () => {
  const identity = "fixture-claude";
  const pool = "claude-fixture-pool";
  const grantId = "full-reset-SYNTHETIC_FIXTURE";
  const quota = '{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}';

  async function setup(enable: "claude" | "codex" | "none", over: { usageStatus?: number } = {}) {
    const clock = Date.now();
    const weeklyReset = new Date(clock + 3_600_000).toISOString();
    const grantEnds = new Date(clock + 600_000).toISOString();
    const auto = new MemoryAutoResetStore(() => clock);
    if (enable === "claude") await auto.setEnabled("claude", pool, true);
    if (enable === "codex") await auto.setEnabled("codex", pool, true);
    const name = "fixture-auto-claude";
    await store.putApp({ ...app, name, provider: "claude", style: "anthropic", target: { kind: "pool" } });
    const t = generateToken();
    await store.addToken({ app: name, prefix: t.prefix, hash: t.hash, createdAt: app.createdAt });
    let served = false;
    const posts: Array<Record<string, unknown>> = [];
    const inferences: string[] = [];
    const agents: string[] = [];
    const g = await boot({
      now: () => new Date(clock),
      autoReset: { store: auto, pools: async (provider) => provider === "claude" ? [{ name: pool, members: [identity] }] : [] },
      keepAliveAccounts: async () => [],
      usageFor: async () => ({
        status: "live", capturedAt: new Date(clock).toISOString(),
        windows: [{ label: "seven-day", utilization: served ? 10 : 100, resetsAt: weeklyReset }],
      }),
      fetchUsage: async () => undefined,
      poolMembers: async (provider) => provider === "claude" ? [identity] : [],
      canonical: async (_provider, member) => member,
      creds: {
        loggedOut: async () => false,
        get: async (_provider, member) => ({ identity: member, accessToken: "access-SYNTHETIC_FIXTURE_CLAUDE" }),
        refreshAfter401: async () => { throw new Error("unexpected refresh"); },
      },
      fetch: (async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/oauth/usage") {
          agents.push(new Headers(init?.headers).get("user-agent") ?? "");
          if (over.usageStatus) return new Response("{}", { status: over.usageStatus });
          return Response.json({
            five_hour: { utilization: 20, resets_at: new Date(clock + 3_600_000).toISOString() },
            seven_day: { utilization: served ? 10 : 100, resets_at: weeklyReset },
            cedar_ember: { eligible: true, grants: served ? [] : [
              { id: grantId, label: "One full limit reset", resets_left: 1, usable_now: true, paused: false, ends_at: grantEnds },
            ] },
          });
        }
        if (path === "/api/oauth/profile") return Response.json({ organization: { uuid: "org-SYNTHETIC" } });
        if (path.endsWith("/reset_rate_limits")) {
          posts.push(JSON.parse(String(init?.body)));
          served = true;
          return Response.json({ result: "reset", grant_id: grantId, cleared: ["seven_day"] });
        }
        inferences.push(path);
        return served
          ? Response.json({ type: "message", content: [] })
          : new Response(quota, { status: 429, headers: {
            "content-type": "application/json", "retry-after": "81", "anthropic-ratelimit-unified-7d-status": "rejected",
          } });
      }) as typeof fetch,
    });
    const call = () => fetch(`${base(g)}/${name}/v1/messages`, {
      method: "POST", body: '{"model":"claude-fixture","max_tokens":1,"messages":[]}',
      headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.321" },
    });
    const resetLog = async () => (await (await fetch(`http://127.0.0.1:${g.adminPort}/reset-log`, { headers: { authorization: `Bearer ${ADMIN}` } })).json()) as {
      rows: Array<Record<string, unknown>>; identities: string[];
    };
    return { auto, call, posts, inferences, agents, resetLog, metrics: () => fetch(`${base(g)}/metrics`).then((r) => r.text()) };
  }

  test("a pool setting spends one grant with fakes and replays the request", async () => {
    const state = await setup("claude");
    const answer = await state.call();
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ type: "message" });
    expect(state.posts).toHaveLength(1);
    expect(state.posts[0]).toMatchObject({ program: "cedar_ember", grant_id: grantId });
    expect(state.agents.every((agent) => agent.startsWith("claude-cli/"))).toBe(true);
    expect(await state.auto.lastMemberClaim("claude", identity)).toMatchObject({ pool, status: "reset", creditId: grantId });
    expect(await state.auto.lastClaim("claude", pool)).toMatchObject({ identity, status: "reset" });
    // The same member name under Codex has no claim.
    expect(await state.auto.lastMemberClaim("codex", identity)).toBeUndefined();
    // The reset log holds the attempt, with the windows of the reading from before it.
    const log = await state.resetLog();
    expect(log.identities).toEqual([identity]);
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0]).toMatchObject({
      provider: "claude", trigger: "auto", actor: "auto-reset-worker", identity, pool, grantId, outcome: "reset",
      before: [{ key: "five_hour", percent: 20 }, { key: "weekly", percent: 100 }],
    });
    expect(await state.metrics()).toContain('ais_gateway_resets_total{provider="claude",trigger="auto",outcome="reset"} 1');
  });

  test("the setting is off by default and a Codex pool setting never spends a Claude grant", async () => {
    for (const enable of ["none", "codex"] as const) {
      const state = await setup(enable);
      const answer = await state.call();
      expect(answer.status).toBe(429);
      await answer.arrayBuffer();
      expect(state.posts).toHaveLength(0);
      expect(await state.auto.lastMemberClaim("claude", identity)).toBeUndefined();
    }
  });

  describe("the manual spend", () => {
    const manual = async (over: Partial<GatewayHooks>) => {
      const g = await boot({
        poolMembers: async () => [identity], canonical: async (_provider, member) => member, keepAliveAccounts: async () => [], ...over,
      });
      return (member = identity) => fetch(`http://127.0.0.1:${g.adminPort}/limits/claude/${member}/resets/${grantId}`, {
        method: "POST", headers: { authorization: `Bearer ${ADMIN}` },
      });
    };
    const pendingClaim = async (auto: MemoryAutoResetStore) => {
      const requestId = crypto.randomUUID();
      await auto.setEnabled("claude", pool, true);
      expect(await auto.claim({
        provider: "claude", eventKey: "manual-spend-fence", pool, identity, creditId: grantId,
        creditExpiresAt: new Date(Date.now() + 600_000).toISOString(), startedAt: new Date().toISOString(), redeemRequestId: requestId,
        usageEvidence: [{ identity, resetAt: new Date(Date.now() + 3_600_000).toISOString(), capturedAt: new Date().toISOString(), weeklyUtilisation: 100 }],
        creditEvidence: { reason: "only_candidate", inventories: [] },
      })).toEqual({ kind: "created" });
      expect(await auto.beginSpend(requestId, identity)).toBe(true);
      return requestId;
    };

    test("it waits while an automatic Claude spend on the same member has no outcome", async () => {
      const auto = new MemoryAutoResetStore();
      let spent = 0;
      const call = await manual({
        autoReset: { store: auto, pools: async () => [] },
        claudeReset: async (member, grant) => { spent++; return { identity: member, grantId: grant, result: "reset", cleared: [] }; },
      });
      const requestId = await pendingClaim(auto);
      const refused = await call();
      expect(refused.status).toBe(409);
      expect(spent).toBe(0);
      // A known outcome clears the fence. The member then accepts the manual spend again.
      await auto.recordReportedCredit(requestId, grantId, "reset");
      expect((await call()).status).toBe(200);
      expect(spent).toBe(1);
    });

    test("it writes a reset log row that the admin API lists", async () => {
      const g = await boot({
        poolMembers: async () => [identity], canonical: async (_provider, member) => member, keepAliveAccounts: async () => [],
        usageFor: async () => ({ status: "live", capturedAt: new Date().toISOString(), windows: [{ label: "seven-day", utilization: 100 }] }),
        claudeReset: async (member, grant) => ({ identity: member, grantId: grant, result: "reset", resetsLeft: 3, cleared: ["seven_day"] }),
      });
      const headers = { authorization: `Bearer ${ADMIN}` };
      const spent = await fetch(`http://127.0.0.1:${g.adminPort}/limits/claude/${identity}/resets/${grantId}`, { method: "POST", headers });
      expect(spent.status).toBe(200);
      const log = await (await fetch(`http://127.0.0.1:${g.adminPort}/reset-log?trigger=manual`, { headers })).json() as { rows: Array<Record<string, unknown>> };
      expect(log.rows).toHaveLength(1);
      expect(log.rows[0]).toMatchObject({
        provider: "claude", trigger: "manual", actor: "user", identity, grantId, outcome: "reset", resetsLeftAfter: 3,
        before: [{ key: "weekly", percent: 100 }],
      });
      expect(await (await fetch(`http://127.0.0.1:${g.adminPort}/reset-log?trigger=auto`, { headers })).json()).toMatchObject({ rows: [] });
    });

    test("it runs inside the redemption lock, one spend at a time", async () => {
      let running = 0;
      let overlap = 0;
      const call = await manual({
        autoReset: { store: new MemoryAutoResetStore(), pools: async () => [] },
        claudeReset: async (member, grant) => {
          overlap = Math.max(overlap, ++running);
          await Bun.sleep(30);
          running--;
          return { identity: member, grantId: grant, result: "reset", cleared: [] };
        },
      });
      const answers = await Promise.all([call(), call("fixture-claude-other"), call()]);
      expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
      expect(overlap).toBe(1);
    });

    test("it awaits the post-reset usage refresh before returning", async () => {
      let current = 100;
      let releaseRefresh!: () => void;
      let refreshStarted!: () => void;
      const started = new Promise<void>((resolve) => { refreshStarted = resolve; });
      const gate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
      let fetchCalls = 0;
      const g = await boot({
        poolMembers: async () => [identity],
        canonical: async (_provider, member) => member,
        keepAliveAccounts: async () => [],
        usageFor: undefined,
        fetchUsage: async (_provider, _member, opts) => {
          fetchCalls++;
          if (opts?.fresh) {
            refreshStarted();
            await gate;
          }
          return {
            status: "live",
            maxUtilization: current,
            windows: [{ label: "seven-day", utilization: current }],
            capturedAt: new Date(Date.now() + fetchCalls * 1_000).toISOString(),
          };
        },
        claudeReset: async (member, grant) => {
          current = 0;
          return { identity: member, grantId: grant, result: "reset", resetsLeft: 1, cleared: ["seven_day"] };
        },
      });
      const headers = { authorization: `Bearer ${ADMIN}` };
      const spendPromise = fetch(`http://127.0.0.1:${g.adminPort}/limits/claude/${identity}/resets/${grantId}`, { method: "POST", headers });
      let settled = false;
      void spendPromise.then(() => { settled = true; });
      await started;
      await Bun.sleep(25);
      expect(settled).toBe(false);
      releaseRefresh();
      const spent = await spendPromise;
      expect(spent.status).toBe(200);
      const limits = await (await fetch(`http://127.0.0.1:${g.adminPort}/limits?provider=claude`, { headers })).json() as {
        limits: Array<{ provider: string; identity: string; maxUtilization?: number; windows?: Array<{ utilization?: number }> }>;
      };
      expect(limits.limits.find((e) => e.provider === "claude" && e.identity === identity)).toMatchObject({
        maxUtilization: 0,
        windows: [{ label: "seven-day", utilization: 0 }],
      });
    });

    test("it still returns 200 if the post-reset usage refresh throws or times out", async () => {
      for (const mode of ["throw", "timeout"] as const) {
        const call = await manual({
          claudeResetRefreshTimeoutMs: 50,
          fetchUsage: async (_provider, _member, opts) => {
            if (!opts?.fresh) return { status: "live", maxUtilization: 100, capturedAt: new Date().toISOString() };
            if (mode === "throw") throw new Error("synthetic refresh failure");
            await new Promise(() => {});
            return undefined;
          },
          claudeReset: async (member, grant) => ({ identity: member, grantId: grant, result: "reset", cleared: ["seven_day"] }),
        });
        const answer = await call();
        expect(answer.status).toBe(200);
      }
    });
  });

  test("a refused usage read is not proof of a full week, so nothing is spent", async () => {
    const state = await setup("claude", { usageStatus: 429 });
    const answer = await state.call();
    expect(answer.status).toBe(429);
    await answer.arrayBuffer();
    expect(state.posts).toHaveLength(0);
  });
});
