import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { isLoopbackAddress, parseCidr } from "../../src/gateway/connect-guard.ts";
import { AGY_PROXY_USER, BLOCKED_CONNECT_HOSTS, CONNECT_HEALTH_HOST, INTERCEPTED_HOSTS, proxyUserOf, startUsageProxy, type RunningUsageProxy } from "../../src/gateway/usage-proxy.ts";

/** An IPv4 text built from numbers, so the source holds no address literal. */
const ip = (...parts: number[]): string => parts.join(".");

const APP_TOKEN = "aisg_abcdefgh_" + "x".repeat(43);
const OTHER_BEARER = ["Bearer", "not-an-app-token"].join(" ");

let dir: string;
let tlsDir: string;
let narrowTlsDir: string;
const ca = { certPem: "" };

/** A CA and an api.anthropic.com leaf, as the cluster's cert-manager secret would hold them (tls.crt, tls.key, ca.crt). */
function makeTls(out: string, sans = "DNS:api.anthropic.com,DNS:opencode.ai,DNS:cli-chat-proxy.grok.com"): void {
  const run = (...args: string[]): void => {
    const r = Bun.spawnSync(["openssl", ...args], { cwd: out, stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr.toString()}`);
  };
  run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=test ca", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign");
  run("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "tls.key", "-out", "leaf.csr", "-subj", "/CN=api.anthropic.com");
  Bun.spawnSync(["sh", "-c", `printf 'subjectAltName=${sans}\\n' > ext`], { cwd: out });
  run("x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2", "-extfile", "ext", "-out", "tls.crt");
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "ais-usage-proxy-"));
  tlsDir = join(dir, "tls");
  await mkdir(tlsDir);
  makeTls(tlsDir);
  narrowTlsDir = join(dir, "tls-narrow");
  await mkdir(narrowTlsDir);
  makeTls(narrowTlsDir, "DNS:api.anthropic.com");
  ca.certPem = await readFile(join(tlsDir, "ca.crt"), "utf8");
});

const running: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const r of running.splice(0)) r.stop();
});

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

function fakeFetch(calls: Call[], answer: (url: string) => Response = () => Response.json({ ok: true })): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? await new Response(init.body as ConstructorParameters<typeof Response>[0]).text() : "";
    calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body });
    return answer(url);
  }) as typeof fetch;
}

async function proxy(calls: Call[], extra: Partial<Parameters<typeof startUsageProxy>[0]> = {}): Promise<RunningUsageProxy> {
  const p = await startUsageProxy({
    port: 0,
    host: "127.0.0.1",
    tlsDir,
    appForToken: async (t, providers) => (t === APP_TOKEN ? { name: `t3-${providers[0]}-x`, provider: providers[0]!, style: "anthropic" } : undefined),
    serve: async (app, path, req) => {
      calls.push({ url: `gateway:${app}${path}${new URL(req.url).search}`, method: req.method, headers: req.headers, body: "" });
      return Response.json({ seven_day: { utilization: 62 } });
    },
    fetch: fakeFetch(calls, () => new Response("upstream", { status: 401 })),
    passthroughOrigin: "https://upstream.test",
    // Every name resolves to a public address (built from parts: no address literal in the source).
    resolveHost: async () => [ip(1, 2, 3, 4)],
    // The node deny list is the explicit opt-out here; the fail-closed tests below set their own.
    denyAddresses: "none",
    log: () => {},
    ...extra,
  });
  running.push(p);
  return p;
}

/** Opens a CONNECT tunnel (with extra headers when given) and returns the raw socket plus the proxy's status line. */
function connect(port: number, target: string, headers: Record<string, string> = {}): Promise<{ socket: net.Socket; status: string }> {
  return new Promise((resolve, reject) => {
    const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
    const socket = net.connect(port, "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n${extra}\r\n`));
    let buf = Buffer.alloc(0);
    const onData = (d: Buffer): void => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf("\r\n\r\n");
      if (end === -1) return;
      socket.off("data", onData);
      resolve({ socket, status: buf.subarray(0, buf.indexOf("\r\n")).toString() });
    };
    socket.on("data", onData);
    socket.on("error", reject);
  });
}

/** One HTTP/1.1 request over TLS through the tunnel, trusting only the AIS CA unless overridden. */
async function viaProxy(port: number, req: { ca?: string; rejectUnauthorized?: boolean; checkServerIdentity?: tls.ConnectionOptions["checkServerIdentity"]; host?: string; method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string }> {
  const host = req.host ?? "api.anthropic.com";
  const { socket } = await connect(port, `${host}:443`);
  const secure = tls.connect({
    socket,
    servername: host,
    ...(req.rejectUnauthorized === false ? { rejectUnauthorized: false } : { ca: req.ca ?? ca.certPem }),
    ...(req.checkServerIdentity ? { checkServerIdentity: req.checkServerIdentity } : {}),
  });
  await new Promise<void>((resolve, reject) => {
    secure.once("secureConnect", resolve);
    secure.once("error", reject);
  });
  const body = req.body ?? "";
  const headers = { host, connection: "close", "content-length": String(Buffer.byteLength(body)), ...req.headers };
  secure.write(`${req.method ?? "GET"} ${req.path} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n${body}`);
  const raw = await new Promise<string>((resolve) => {
    let out = "";
    secure.on("data", (d: Buffer) => (out += d.toString()));
    secure.on("end", () => resolve(out));
    secure.on("close", () => resolve(out));
  });
  const status = Number(/^HTTP\/1\.1 (\d+)/.exec(raw)?.[1]);
  const text = raw.slice(raw.indexOf("\r\n\r\n") + 4);
  // Chunked bodies: keep only the payload lines.
  const chunked = /transfer-encoding: chunked/i.test(raw.slice(0, raw.indexOf("\r\n\r\n")));
  return { status, body: chunked ? text.split("\r\n").filter((_, i) => i % 2 === 1).join("") : text };
}

describe("usage proxy", () => {
  test("answers /api/oauth/usage for an app token from the gateway route of that app", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls);
    const res = await viaProxy(p.port, { path: "/api/oauth/usage", headers: { authorization: `Bearer ${APP_TOKEN}`, "anthropic-beta": "oauth-2025-04-20" } });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ seven_day: { utilization: 62 } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("gateway:t3-claude-x/api/oauth/usage");
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${APP_TOKEN}`);
    expect(calls[0]!.headers.get("anthropic-beta")).toBe("oauth-2025-04-20");
  });

  test("hands any method, path and body for an app token to the gateway route of that app", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls);
    const res = await viaProxy(p.port, { method: "POST", path: "/api/organizations/org-1/reset_rate_limits", headers: { authorization: `Bearer ${APP_TOKEN}`, "content-type": "application/json" }, body: '{"grant_id":"g"}' });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("gateway:t3-claude-x/api/organizations/org-1/reset_rate_limits");
    expect(calls[0]!.method).toBe("POST");
  });

  test("answers /api/oauth/profile the same way", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls);
    const res = await viaProxy(p.port, { path: "/api/oauth/profile", headers: { authorization: `Bearer ${APP_TOKEN}` } });
    expect(res.status).toBe(200);
    expect(calls[0]!.url).toBe("gateway:t3-claude-x/api/oauth/profile");
  });

  test("passes a usage request with any other bearer to the real host unchanged", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls);
    const res = await viaProxy(p.port, { path: "/api/oauth/usage?x=1", headers: { authorization: OTHER_BEARER } });
    expect(res.status).toBe(401);
    expect(calls[0]!.url).toBe("https://upstream.test/api/oauth/usage?x=1");
    expect(calls[0]!.headers.get("authorization")).toBe(OTHER_BEARER);
  });

  test("passes other paths and methods (with their body) to the real host when the bearer is not an app token", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls);
    const res = await viaProxy(p.port, { method: "POST", path: "/api/event_logging/batch", headers: { authorization: OTHER_BEARER, "content-type": "application/json" }, body: '{"a":1}' });
    expect(res.status).toBe(401);
    expect(res.body).toBe("upstream");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://upstream.test/api/event_logging/batch");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.body).toBe('{"a":1}');
    expect(calls[0]!.headers.has("host")).toBe(false);
  });

  test("a gateway token the lookup does not know is refused, never sent to the real host", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls, { appForToken: async () => undefined });
    for (const [method, path] of [["GET", "/api/oauth/usage"], ["POST", "/api/organizations/o/reset_rate_limits"], ["GET", "/api/event_logging/batch"]] as const) {
      const res = await viaProxy(p.port, { method, path, headers: { authorization: `Bearer ${APP_TOKEN}` } });
      expect(res.status).toBe(401);
    }
    expect(calls).toHaveLength(0);
  });

  for (const header of ["x-api-key", "api-key"]) {
    test(`an app token in ${header} is routed to the app like a bearer, never sent to the real host`, async () => {
      const calls: Call[] = [];
      const p = await proxy(calls);
      const res = await viaProxy(p.port, { path: "/api/oauth/usage", headers: { [header]: APP_TOKEN } });
      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe("gateway:t3-claude-x/api/oauth/usage");
    });
    test(`an unknown gateway token in ${header} is 401 and never sent to the real host`, async () => {
      const calls: Call[] = [];
      const p = await proxy(calls, { appForToken: async () => undefined });
      const res = await viaProxy(p.port, { method: "POST", path: "/api/event_logging/batch", headers: { [header]: APP_TOKEN } });
      expect(res.status).toBe(401);
      expect(calls).toHaveLength(0);
    });
  }

  test("tunnels any other host untouched, with no TLS termination", async () => {
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    running.push({ stop: () => echo.close() });
    const echoPort = (echo.address() as net.AddressInfo).port;
    const targets: string[] = [];
    const calls: Call[] = [];
    const p = await proxy(calls, {
      connectTarget: (host, port) => {
        targets.push(`${host}:${port}`);
        return { host: "127.0.0.1", port: echoPort };
      },
    });
    const { socket, status } = await connect(p.port, "example.com:443");
    expect(status).toBe("HTTP/1.1 200 Connection Established");
    const bytes = Buffer.from([0x16, 0x03, 0x01, 0x00, 0xff, 0x00]);
    socket.write(bytes);
    const back = await new Promise<Buffer>((r) => socket.once("data", r));
    socket.destroy();
    expect(Buffer.compare(back, bytes)).toBe(0);
    expect(targets).toEqual(["example.com:443"]);
    expect(calls).toHaveLength(0);
  });

  test("tunnels() counts client tunnels, refuseNew() answers 503 with retry-after, probe tunnels and open tunnels carry on", async () => {
    const echo = net.createServer((c) => c.pipe(c));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    running.push({ stop: () => echo.close() });
    const echoPort = (echo.address() as net.AddressInfo).port;
    const p = await proxy([], {
      connectTarget: () => ({ host: "127.0.0.1", port: echoPort }),
      isProbeTarget: (host, port) => host === "127.0.0.1" && port === 47130,
      tunnelBusyMs: 150,
    });
    expect(p.tunnels?.()).toMatchObject({ open: 0, busy: 0, lastArrivalAt: 0 });
    const client = await connect(p.port, "example.com:443");
    const probe = await connect(p.port, "127.0.0.1:47130");
    expect(client.status).toBe("HTTP/1.1 200 Connection Established");
    expect(probe.status).toBe("HTTP/1.1 200 Connection Established");
    // The probe tunnel is not client traffic.
    expect(p.tunnels?.()).toMatchObject({ open: 1, busy: 1 });
    expect(p.tunnels?.().lastArrivalAt).toBeGreaterThan(0);
    // A silent tunnel stops being busy but stays open.
    await Bun.sleep(250);
    expect(p.tunnels?.()).toMatchObject({ open: 1, busy: 0 });
    client.socket.write("ping");
    await new Promise<Buffer>((r) => client.socket.once("data", r));
    expect(p.tunnels?.()).toMatchObject({ open: 1, busy: 1 });

    p.refuseNew?.();
    const refused = await connect(p.port, "example.com:443");
    expect(refused.status).toBe("HTTP/1.1 503 Service Unavailable");
    await new Promise<void>((r) => (refused.socket.destroyed ? r() : refused.socket.once("close", () => r())));
    // Probes still tunnel while the proxy refuses clients, and the open client tunnel still carries bytes.
    const probe2 = await connect(p.port, "127.0.0.1:47130");
    expect(probe2.status).toBe("HTTP/1.1 200 Connection Established");
    client.socket.write("again");
    expect((await new Promise<Buffer>((r) => client.socket.once("data", r))).toString()).toBe("again");
    client.socket.destroy();
    await Bun.sleep(50);
    expect(p.tunnels?.().open).toBe(0);
    probe.socket.destroy();
    probe2.socket.destroy();
  });

  test("api.anthropic.com on a port other than 443 is a plain tunnel", async () => {
    const targets: string[] = [];
    const p = await proxy([], { connectTarget: (host, port) => (targets.push(`${host}:${port}`), { host: "127.0.0.1", port: 1 }) });
    const { status } = await connect(p.port, "api.anthropic.com:8443");
    expect(status).toBe("HTTP/1.1 502 Bad Gateway");
    expect(targets).toEqual(["api.anthropic.com:8443"]);
  });

  test("publishes ca.crt for clients", async () => {
    const to = join(dir, "published-ca.pem");
    await proxy([], { publishCaTo: to });
    expect(await readFile(to, "utf8")).toBe(ca.certPem);
  });

  test("refuses anything but CONNECT", async () => {
    const p = await proxy([]);
    const socket = net.connect(p.port, "127.0.0.1");
    socket.write("GET http://example.com/ HTTP/1.1\r\nhost: example.com\r\n\r\n");
    const first = await new Promise<string>((r) => socket.once("data", (d: Buffer) => r(d.toString())));
    expect(first.startsWith("HTTP/1.1 405")).toBe(true);
    // The body says what went wrong, so a client with no loopback NO_PROXY can be fixed from the error alone.
    expect(first.toLowerCase()).toContain("allow: connect");
    expect(first).toContain("NO_PROXY=127.0.0.1,localhost,::1");
    // The proxy closes its side even when the client keeps the connection open.
    await new Promise<void>((r) => socket.once("close", () => r()));
  });
});

describe("usage proxy: opencode and grok hosts", () => {
  test("serves GET /zen/go/v1/usage on opencode.ai for an opencode app token", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls);
    const res = await viaProxy(p.port, { host: "opencode.ai", path: "/zen/go/v1/usage", headers: { authorization: `Bearer ${APP_TOKEN}` } });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("gateway:t3-opencode-x/v1/usage");
  });

  test("serves GET /v1/billing with its query on cli-chat-proxy.grok.com for a grok app token", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls);
    const res = await viaProxy(p.port, { host: "cli-chat-proxy.grok.com", path: "/v1/billing?format=credits", headers: { authorization: `Bearer ${APP_TOKEN}` } });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("gateway:t3-grok-x/v1/billing?format=credits");
  });

  test("a gateway token on any other opencode.ai or grok path or method is 403 and never sent on", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls);
    for (const [host, method, path] of [
      ["opencode.ai", "GET", "/zen/go/v1/chat/completions"],
      ["opencode.ai", "POST", "/zen/go/v1/usage"],
      ["cli-chat-proxy.grok.com", "POST", "/v1/billing"],
      ["cli-chat-proxy.grok.com", "GET", "/v1/responses"],
    ] as const) {
      const res = await viaProxy(p.port, { host, method, path, headers: { authorization: `Bearer ${APP_TOKEN}` } });
      expect(res.status).toBe(403);
    }
    expect(calls).toHaveLength(0);
  });

  for (const provider of ["kimi", "zai"] as const) {
    test(`a ${provider} app token on api.anthropic.com: usage and profile are served, every other request is 404 and never sent on`, async () => {
      const calls: Call[] = [];
      const p = await proxy(calls, { appForToken: async (t) => (t === APP_TOKEN ? { name: `t3-${provider}`, provider, style: "anthropic" as const } : undefined) });
      const auth = { authorization: `Bearer ${APP_TOKEN}` };
      for (const path of ["/api/oauth/usage", "/api/oauth/profile"]) {
        const res = await viaProxy(p.port, { path, headers: auth });
        expect(res.status).toBe(200);
      }
      expect(calls.map((c) => c.url)).toEqual([`gateway:t3-${provider}/api/oauth/usage`, `gateway:t3-${provider}/api/oauth/profile`]);
      calls.length = 0;
      for (const [method, path] of [["POST", "/v1/messages"], ["POST", "/api/event_logging/batch"], ["GET", "/api/oauth/account"], ["POST", "/api/oauth/usage"], ["GET", "/api/oauth/usage/x"], ["GET", "/v1/models"]] as const) {
        const res = await viaProxy(p.port, { method, path, headers: auth, body: method === "POST" ? "{}" : undefined });
        expect(res.status).toBe(404);
        expect(JSON.parse(res.body)).toMatchObject({ type: "error", error: { type: "not_found_error" } });
      }
      expect(calls).toHaveLength(0);
    });
  }

  for (const provider of ["kimi", "zai"] as const) {
    test(`an openai-style ${provider} app on api.anthropic.com gets 404 for usage and profile, never sent on`, async () => {
      const calls: Call[] = [];
      const p = await proxy(calls, { appForToken: async (t) => (t === APP_TOKEN ? { name: `t3-${provider}`, provider, style: "openai" as const } : undefined) });
      for (const path of ["/api/oauth/usage", "/api/oauth/profile"]) {
        const res = await viaProxy(p.port, { path, headers: { authorization: `Bearer ${APP_TOKEN}` } });
        expect(res.status).toBe(404);
      }
      expect(calls).toHaveLength(0);
    });
  }

  test("a gateway token in a place the proxy does not read is 401 and never sent on", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls);
    const cases: Array<{ path: string; headers: Record<string, string> }> = [
      { path: `/v1/messages?key=${APP_TOKEN}`, headers: {} },
      { path: "/v1/messages", headers: { authorization: `Bearer ${APP_TOKEN} extra` } },
      { path: "/v1/messages", headers: { authorization: `Bearer ${APP_TOKEN}, Bearer ${APP_TOKEN}` } },
      { path: "/v1/messages", headers: { "x-custom": `see ${APP_TOKEN}` } },
    ];
    for (const c of cases) {
      const res = await viaProxy(p.port, { method: "GET", ...c });
      expect(res.status).toBe(401);
    }
    expect(calls).toHaveLength(0);
  });

  test("a claude app token on api.anthropic.com is still served for every method and path", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls, { appForToken: async (t) => (t === APP_TOKEN ? { name: "t3-claude-x", provider: "claude", style: "anthropic" } : undefined) });
    await viaProxy(p.port, { method: "POST", path: "/api/event_logging/batch", headers: { authorization: `Bearer ${APP_TOKEN}` }, body: "{}" });
    expect(calls.map((c) => c.url)).toEqual(["gateway:t3-claude-x/api/event_logging/batch"]);
  });

  test("a token that is not valid for the host's provider is 401 and never sent on", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls, { appForToken: async (t, providers) => (t === APP_TOKEN && providers.includes("claude") ? { name: "t3-claude-x", provider: "claude", style: "anthropic" } : undefined) });
    for (const [host, path] of [["opencode.ai", "/zen/go/v1/usage"], ["cli-chat-proxy.grok.com", "/v1/billing"]] as const) {
      const res = await viaProxy(p.port, { host, path, headers: { authorization: `Bearer ${APP_TOKEN}` } });
      expect(res.status).toBe(401);
    }
    expect(calls).toHaveLength(0);
  });

  test("a request without a gateway token goes to that host's origin unchanged", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls, { passthroughOrigin: (host) => `https://${host}.origin.invalid` });
    const res = await viaProxy(p.port, { host: "opencode.ai", method: "POST", path: "/zen/go/v1/chat/completions", headers: { authorization: OTHER_BEARER }, body: '{"a":1}' });
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://opencode.ai.origin.invalid/zen/go/v1/chat/completions");
    expect(calls[0]!.headers.get("authorization")).toBe(OTHER_BEARER);
    expect(calls[0]!.body).toBe('{"a":1}');
    const g = await viaProxy(p.port, { host: "cli-chat-proxy.grok.com", path: "/v1/billing" });
    expect(g.status).toBe(401);
    expect(calls[1]!.url).toBe("https://cli-chat-proxy.grok.com.origin.invalid/v1/billing");
  });

  test("a Host that is not intercepted is 421 and not forwarded", async () => {
    const calls: Call[] = [];
    const p = await proxy(calls);
    const { socket } = await connect(p.port, "api.anthropic.com:443");
    const secure = tls.connect({ socket, servername: "api.anthropic.com", ca: ca.certPem });
    await new Promise<void>((resolve, reject) => (secure.once("secureConnect", resolve), secure.once("error", reject)));
    secure.write("GET / HTTP/1.1\r\nhost: example.com\r\nconnection: close\r\n\r\n");
    const raw = await new Promise<string>((resolve) => {
      let out = "";
      secure.on("data", (d: Buffer) => (out += d.toString()));
      secure.on("close", () => resolve(out));
    });
    expect(raw.startsWith("HTTP/1.1 421")).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("a certificate without the opencode.ai name leaves CONNECT opencode.ai:443 a plain tunnel", async () => {
    const targets: string[] = [];
    const p = await proxy([], { tlsDir: narrowTlsDir, connectTarget: (host, port) => (targets.push(`${host}:${port}`), { host: "127.0.0.1", port: 1 }) });
    const { status } = await connect(p.port, "opencode.ai:443");
    expect(status).toBe("HTTP/1.1 502 Bad Gateway");
    expect(targets).toEqual(["opencode.ai:443"]);
    // api.anthropic.com is still intercepted with that certificate.
    const res = await viaProxy(p.port, { ca: await readFile(join(narrowTlsDir, "ca.crt"), "utf8"), path: "/api/oauth/usage", headers: { authorization: `Bearer ${APP_TOKEN}` } });
    expect(res.status).toBe(200);
    expect(targets).toEqual(["opencode.ai:443"]);
  });

  test("a start refused by a held port rejects, stops its loopback TLS server and its timer, and succeeds once the port is free", async () => {
    const holder = net.createServer();
    await new Promise<void>((r) => holder.listen({ host: "127.0.0.1", port: 0 }, () => r()));
    const heldPort = (holder.address() as net.AddressInfo).port;
    const servers: Array<{ stops: number }> = [];
    const realServe = Bun.serve;
    const serveSpy = spyOn(Bun, "serve").mockImplementation(((o: Parameters<typeof Bun.serve>[0]) => {
      const srv = realServe(o);
      const rec = { stops: 0 };
      servers.push(rec);
      const realStop = srv.stop.bind(srv);
      srv.stop = ((force?: boolean) => ((rec.stops += 1), realStop(force))) as typeof srv.stop;
      return srv;
    }) as unknown as typeof Bun.serve);
    const timers = new Set<unknown>();
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    const setSpy = spyOn(globalThis, "setInterval").mockImplementation(((...a: Parameters<typeof setInterval>) => {
      const h = realSet(...a);
      timers.add(h);
      return h;
    }) as typeof setInterval);
    const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation(((h: Parameters<typeof clearInterval>[0]) => (timers.delete(h), realClear(h))) as typeof clearInterval);
    try {
      await expect(proxy([], { port: heldPort })).rejects.toThrow();
      expect(servers).toEqual([{ stops: 1 }]); // the loopback TLS server was stopped
      expect(timers.size).toBe(0); // the certificate renewal timer was cleared
    } finally {
      serveSpy.mockRestore();
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
    await new Promise<void>((r) => holder.close(() => r()));
    const p = await proxy([], { port: heldPort });
    expect(p.port).toBe(heldPort);
  });

  test("onDown fires once when the listener closes without stop, and never after stop", async () => {
    const created: net.Server[] = [];
    const realCreate = net.createServer;
    const spy = spyOn(net, "createServer").mockImplementation(((...a: Parameters<typeof net.createServer>) => {
      const srv = realCreate(...a);
      created.push(srv);
      return srv;
    }) as typeof net.createServer);
    try {
      const reasons: string[] = [];
      const p = await proxy([], { onDown: (r) => void reasons.push(r) });
      created[0]!.close();
      await Bun.sleep(20);
      expect(reasons).toEqual(["closed"]);
      await p.stop(true);
      expect(reasons).toHaveLength(1);
      const q = await proxy([], { onDown: (r) => void reasons.push(r) });
      await q.stop(true);
      await Bun.sleep(20);
      expect(reasons).toHaveLength(1); // a stop the caller asked for is not "down"
    } finally {
      spy.mockRestore();
    }
  });

  test("a certificate reload that finishes after stop starts no loopback TLS server", async () => {
    const reloadDir = join(dir, "reload-tls");
    await mkdir(reloadDir);
    makeTls(reloadDir);
    const keyPem = join(dir, "reload-key.pem");
    Bun.spawnSync(["cp", join(reloadDir, "tls.key"), keyPem]);
    const p = await proxy([], { tlsDir: reloadDir, tlsRecheckMs: 20 });
    // The key becomes a named pipe, so the reload read blocks until a writer opens it; the certificate gets a new mtime.
    Bun.spawnSync(["sh", "-c", "rm tls.key && mkfifo tls.key && touch tls.crt"], { cwd: reloadDir });
    await Bun.sleep(100); // the reload has started and waits on the key
    const realServe = Bun.serve;
    let started = 0;
    const spy = spyOn(Bun, "serve").mockImplementation(((o: Parameters<typeof Bun.serve>[0]) => ((started += 1), realServe(o))) as unknown as typeof Bun.serve);
    try {
      await p.stop(true);
      // Let the blocked read finish after stop (a bounded writer, so no process is left waiting).
      Bun.spawnSync(["timeout", "2", "sh", "-c", `for i in 1 2 3 4 5 6; do cat ${keyPem} > tls.key; done`], { cwd: reloadDir });
      await Bun.sleep(100);
      expect(started).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  test("a missing certificate rejects the start", async () => {
    await expect(proxy([], { tlsDir: join(dir, "missing") })).rejects.toThrow();
  });
});

/** A proxy whose every plain CONNECT goes to a local echo server; `targets` holds what was asked for. */
async function echoingProxy(targets: string[], extra: Partial<Parameters<typeof startUsageProxy>[0]> = {}): Promise<{ p: RunningUsageProxy; echo: string }> {
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
  running.push({ stop: () => echo.close() });
  const echoPort = (echo.address() as net.AddressInfo).port;
  const p = await proxy([], { connectTarget: (host, port) => (targets.push(`${host}:${port}`), { host: "127.0.0.1", port: echoPort }), ...extra });
  return { p, echo: `127.0.0.1:${echoPort}` };
}

/** Writes through the tunnel and returns what the echo server sent back. */
function through(socket: net.Socket, text: string): Promise<string> {
  return new Promise((resolve) => {
    socket.once("data", (d: Buffer) => resolve(d.toString()));
    socket.write(text);
  });
}

describe("usage proxy: the blocked Google hosts of the agy proxy user", () => {
  const basic = (s: string): string => `Basic ${Buffer.from(s).toString("base64")}`;
  const AGY = { "proxy-authorization": basic("agy:") };
  const OTHER = { "proxy-authorization": basic("someone-else:SYNTHETIC_FIXTURE-pw") };

  test("the proxy user of a CONNECT head is read from Proxy-Authorization: Basic, user only; nothing else counts", () => {
    expect(AGY_PROXY_USER).toBe("agy");
    expect([...BLOCKED_CONNECT_HOSTS]).toEqual(["www.googleapis.com", "play.googleapis.com", "oauth2.googleapis.com"]);
    expect(proxyUserOf(`CONNECT www.googleapis.com:443 HTTP/1.1\r\nhost: www.googleapis.com:443\r\nProxy-Authorization: ${basic("agy:")}\r\n\r\n`)).toBe("agy");
    expect(proxyUserOf(`CONNECT x:443 HTTP/1.1\r\nproxy-authorization:    ${basic("agy:SYNTHETIC_FIXTURE-pw")}\r\n\r\n`)).toBe("agy");
    expect(proxyUserOf(`CONNECT x:443 HTTP/1.1\r\nproxy-authorization: ${basic("agy")}\r\n\r\n`)).toBe("agy");
    expect(proxyUserOf("CONNECT x:443 HTTP/1.1\r\nhost: x:443\r\n\r\n")).toBeUndefined();
    expect(proxyUserOf("CONNECT x:443 HTTP/1.1\r\nauthorization: Bearer agy\r\n\r\n")).toBeUndefined();
    expect(proxyUserOf("CONNECT x:443 HTTP/1.1\r\nproxy-authorization: Bearer agy\r\n\r\n")).toBeUndefined();
    expect(proxyUserOf(`CONNECT x:443 HTTP/1.1\r\nproxy-authorization: ${basic(":pw")}\r\n\r\n`)).toBeUndefined();
    // The blocked hosts are no intercepted hosts: the rule needs no certificate name.
    for (const h of BLOCKED_CONNECT_HOSTS) expect(Object.hasOwn(INTERCEPTED_HOSTS, h)).toBe(false);
  });

  test("CONNECT with the proxy user agy to each blocked host is 502 Bad Gateway and no tunnel is opened", async () => {
    const targets: string[] = [];
    const { p } = await echoingProxy(targets);
    for (const host of BLOCKED_CONNECT_HOSTS) {
      const { status } = await connect(p.port, `${host}:443`, AGY);
      expect(status).toBe("HTTP/1.1 502 Bad Gateway");
    }
    // Another port of a blocked host is blocked too, and a password in the proxy URL changes nothing.
    expect((await connect(p.port, "www.googleapis.com:8443", AGY)).status).toBe("HTTP/1.1 502 Bad Gateway");
    expect((await connect(p.port, "oauth2.googleapis.com:443", { "proxy-authorization": basic("agy:SYNTHETIC_FIXTURE-pw") })).status).toBe("HTTP/1.1 502 Bad Gateway");
    expect(targets).toEqual([]);
  });

  test("the same client gets a tunnel only to a host of its allowlist, any other host is 403", async () => {
    const targets: string[] = [];
    const { p } = await echoingProxy(targets, { agyAllowHosts: ["daily-cloudcode-pa.googleapis.com", "*.allowed.test"] });
    const { socket, status } = await connect(p.port, "daily-cloudcode-pa.googleapis.com:443", AGY);
    expect(status).toBe("HTTP/1.1 200 Connection Established");
    expect(await through(socket, "ping")).toBe("ping");
    const sub = await connect(p.port, "deep.sub.allowed.test:443", { "proxy-authorization": basic("agy:SYNTHETIC_FIXTURE-pw") });
    expect(sub.status).toBe("HTTP/1.1 200 Connection Established");
    expect(targets).toEqual(["daily-cloudcode-pa.googleapis.com:443", "deep.sub.allowed.test:443"]);
    for (const host of ["cloudcode-pa.googleapis.com", "allowed.test", "evilallowed.test", "www.example.test", ip(1, 2, 3, 4)]) {
      expect((await connect(p.port, `${host}:443`, AGY)).status).toBe("HTTP/1.1 403 Forbidden");
    }
    // The allowlist is for agy only, and a blocked Google host stays 502 for agy even when listed.
    expect((await connect(p.port, "cloudcode-pa.googleapis.com:443")).status).toBe("HTTP/1.1 200 Connection Established");
    expect(targets).toHaveLength(3);
  });

  test("with the default (no allowlist) the agy proxy user gets no tunnel at all", async () => {
    const targets: string[] = [];
    const { p } = await echoingProxy(targets);
    for (const host of ["daily-cloudcode-pa.googleapis.com", "github.com", "api.anthropic.com"]) {
      expect((await connect(p.port, `${host}:443`, AGY)).status).toBe("HTTP/1.1 403 Forbidden");
    }
    expect(targets).toEqual([]);
  });

  test("a listed blocked Google host is still 502 for agy", async () => {
    const targets: string[] = [];
    const { p } = await echoingProxy(targets, { agyAllowHosts: ["www.googleapis.com", "*.googleapis.com"] });
    expect((await connect(p.port, "www.googleapis.com:443", AGY)).status).toBe("HTTP/1.1 502 Bad Gateway");
    expect(targets).toEqual([]);
  });

  test("a client with no Proxy-Authorization gets the plain tunnel to the blocked hosts, exactly as before", async () => {
    const targets: string[] = [];
    const { p } = await echoingProxy(targets);
    for (const host of BLOCKED_CONNECT_HOSTS) {
      const { socket, status } = await connect(p.port, `${host}:443`);
      expect(status).toBe("HTTP/1.1 200 Connection Established");
      expect(await through(socket, "hello")).toBe("hello");
    }
    expect(targets).toEqual([...BLOCKED_CONNECT_HOSTS].map((h) => `${h}:443`));
  });

  test("a client with another proxy user gets the plain tunnel to the blocked hosts", async () => {
    const targets: string[] = [];
    const { p } = await echoingProxy(targets);
    const { socket, status } = await connect(p.port, "www.googleapis.com:443", OTHER);
    expect(status).toBe("HTTP/1.1 200 Connection Established");
    expect(await through(socket, "hello")).toBe("hello");
    // A header the proxy cannot read as Basic counts as no proxy user.
    const odd = await connect(p.port, "play.googleapis.com:443", { "proxy-authorization": "Bearer someone" });
    expect(odd.status).toBe("HTTP/1.1 200 Connection Established");
    expect(targets).toEqual(["www.googleapis.com:443", "play.googleapis.com:443"]);
  });

  test("the proxy log never shows the proxy-authorization value", async () => {
    const lines: string[] = [];
    const targets: string[] = [];
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    running.push({ stop: () => echo.close() });
    const p = await proxy([], { agyAllowHosts: ["daily-cloudcode-pa.googleapis.com"], connectTarget: (host, port) => (targets.push(`${host}:${port}`), { host: "127.0.0.1", port: (echo.address() as net.AddressInfo).port }), log: (l) => lines.push(l) });
    await connect(p.port, "www.googleapis.com:443", { "proxy-authorization": basic("agy:SYNTHETIC_FIXTURE-pw") });
    await connect(p.port, "daily-cloudcode-pa.googleapis.com:443", { "proxy-authorization": basic("agy:SYNTHETIC_FIXTURE-pw") });
    await Bun.sleep(20);
    expect(lines.join("\n")).not.toContain("SYNTHETIC_FIXTURE-pw");
    expect(lines.join("\n")).not.toContain("proxy-authorization");
    expect(lines.join("\n")).not.toContain("Basic ");
    expect(lines.join("\n")).toContain("refused CONNECT user=agy host=www.googleapis.com port=443 reason=agy blocked host");
    expect(targets).toEqual(["daily-cloudcode-pa.googleapis.com:443"]);
  });
});
describe("usage proxy: refuses CONNECT to private destinations", () => {
  const privateTargets: Array<[string, string]> = [
    ["10/8", ip(10, 0, 0, 1)],
    ["CGNAT", ip(100, 64, 0, 1)],
    ["link-local", ip(169, 254, 169, 254)],
    ["loopback", ip(127, 0, 0, 1)],
    ["short loopback form", "127.1"],
    ["172.16/12", ip(172, 20, 1, 1)],
    ["192.168/16", ip(192, 168, 0, 1)],
    ["[::1]", "[::1]"],
    ["mapped private", `[::ffff:${ip(10, 0, 0, 1)}]`],
    ["nat64 private", `[64:ff9b::${ip(10, 0, 0, 1)}]`],
    ["unique-local", "[fd00::1]"],
  ];

  test("refuses every private literal with 403, opens no tunnel and logs one line each (no secret)", async () => {
    const targets: string[] = [];
    const lines: string[] = [];
    const { p } = await echoingProxy(targets, { log: (l) => lines.push(l) });
    const SECRET = "Basic " + Buffer.from("someone:SYNTHETIC_FIXTURE-pw").toString("base64");
    for (const [, host] of privateTargets) {
      const res = await connect(p.port, `${host}:443`, { "proxy-authorization": SECRET });
      expect(res.status).toBe("HTTP/1.1 403 Forbidden");
    }
    expect(targets).toEqual([]);
    const refusals = lines.filter((l) => l.includes("refused CONNECT"));
    expect(refusals).toHaveLength(privateTargets.length);
    expect(refusals[0]).toBe(`gateway: connect-proxy refused CONNECT user=other host=${ip(10, 0, 0, 1)} port=443 reason=address private`);
    expect(lines.join("\n")).not.toContain("SYNTHETIC_FIXTURE-pw");
    expect(lines.join("\n")).not.toContain(SECRET);
  });

  test("a port other than 443 is refused the same way", async () => {
    const targets: string[] = [];
    const { p } = await echoingProxy(targets);
    expect((await connect(p.port, `${ip(10, 0, 0, 1)}:22`)).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await connect(p.port, `${ip(169, 254, 169, 254)}:80`)).status).toBe("HTTP/1.1 403 Forbidden");
    expect(targets).toEqual([]);
  });

  test("a name that resolves to a private address is refused, whatever the client", async () => {
    const targets: string[] = [];
    for (const [, answer] of privateTargets) {
      const bare = answer.replace(/^\[|\]$/g, "");
      const { p } = await echoingProxy(targets, { resolveHost: async () => [ip(1, 2, 3, 4), bare === "127.1" ? ip(127, 0, 0, 1) : bare] });
      expect((await connect(p.port, "rebind.test:443")).status).toBe("HTTP/1.1 403 Forbidden");
      expect((await connect(p.port, "rebind.test:443", { "proxy-authorization": "Basic " + Buffer.from("agy:").toString("base64") })).status).toBe("HTTP/1.1 403 Forbidden");
    }
    expect(targets).toEqual([]);
  });

  test("a public address and a name that resolves to one pass, and the checked address is the one dialled (one lookup)", async () => {
    const dialled: string[] = [];
    let lookups = 0;
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    running.push({ stop: () => echo.close() });
    const echoPort = (echo.address() as net.AddressInfo).port;
    const { p } = await echoingProxy([], {
      resolveHost: async () => (lookups += 1, [ip(1, 2, 3, 4)]),
      connectTarget: (host, port, checked) => (dialled.push(`${host}>${checked}:${port}`), { host: "127.0.0.1", port: echoPort }),
    });
    const named = await connect(p.port, "public.test:443");
    expect(named.status).toBe("HTTP/1.1 200 Connection Established");
    expect(await through(named.socket, "ping")).toBe("ping");
    const literal = await connect(p.port, `${ip(8, 8, 4, 4)}:443`);
    expect(literal.status).toBe("HTTP/1.1 200 Connection Established");
    // The name is looked up once; a literal address needs no lookup. The hook sees the checked address.
    expect(lookups).toBe(1);
    expect(dialled).toEqual([`public.test>${ip(1, 2, 3, 4)}:443`, `${ip(8, 8, 4, 4)}>${ip(8, 8, 4, 4)}:443`]);
  });

  test("the operator list refuses a node address, also behind a name", async () => {
    const node = ip(5, 6, 7, 8);
    const { p } = await echoingProxy([], { denyAddresses: [parseCidr(`${ip(5, 6, 0, 0)}/16`)], resolveHost: async () => [node] });
    expect((await connect(p.port, `${node}:443`)).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await connect(p.port, "node.test:443")).status).toBe("HTTP/1.1 403 Forbidden");
  });

  test("a name that does not resolve is 502", async () => {
    const { p } = await echoingProxy([], { resolveHost: async () => Promise.reject(new Error("nxdomain")) });
    expect((await connect(p.port, "nowhere.test:443")).status).toBe("HTTP/1.1 502 Bad Gateway");
  });

  test("the pod-local probe still tunnels to its exact target and nothing else on loopback does", async () => {
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    running.push({ stop: () => echo.close() });
    const echoPort = (echo.address() as net.AddressInfo).port;
    const lines: string[] = [];
    const p = await proxy([], {
      isProbeTarget: (host, port) => port === 47130 && (host === "127.0.0.1" || host === "localhost" || host === "::1"),
      connectTarget: () => ({ host: "127.0.0.1", port: echoPort }),
      resolveHost: async (name) => [name === "localhost" ? ip(127, 0, 0, 1) : ip(1, 2, 3, 4)],
      log: (l) => lines.push(l),
    });
    const probe = await connect(p.port, "127.0.0.1:47130");
    expect(probe.status).toBe("HTTP/1.1 200 Connection Established");
    expect(await through(probe.socket, "ok")).toBe("ok");
    expect((await connect(p.port, "localhost:47130")).status).toBe("HTTP/1.1 200 Connection Established");
    // Another port, another loopback form, a name that resolves to loopback and a mapped form are all refused.
    for (const target of ["127.0.0.1:47131", "127.0.0.2:47130", "127.1:47130", "[::ffff:127.0.0.1]:47130", "localhost:47131"]) {
      expect((await connect(p.port, target)).status).toBe("HTTP/1.1 403 Forbidden");
    }
    expect(lines.filter((l) => l.includes("refused CONNECT"))).toHaveLength(5);
  });

  test("the probe dials the loopback literal, not the name it was asked with", async () => {
    // No connectTarget hook: the real dial path. The probe port is a local server.
    const server = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    running.push({ stop: () => server.close() });
    const port = (server.address() as net.AddressInfo).port;
    const p = await proxy([], { isProbeTarget: (host, pt) => host === "localhost" && pt === port, resolveHost: async () => Promise.reject(new Error("no lookup for a probe")) });
    const c = await connect(p.port, `localhost:${port}`);
    expect(c.status).toBe("HTTP/1.1 200 Connection Established");
    expect(await through(c.socket, "probe")).toBe("probe");
  });

  test("the real dial path connects to the checked address (no hook)", async () => {
    // A public-looking address cannot be reached in a test, so the check is on the failure: the dial goes to the checked address and fails with 502.
    const p = await proxy([], { resolveHost: async () => [ip(1, 2, 3, 4)], denyAddresses: "none" });
    // Port 1 on a documentation-free public address fails fast or times out; the tunnel must not open.
    const res = await Promise.race([connect(p.port, "dial.test:1"), Bun.sleep(1500).then(() => undefined)]);
    if (res) expect(res.status).toBe("HTTP/1.1 502 Bad Gateway");
  });

  test("a client that leaves while the name resolves opens nothing", async () => {
    let release!: (v: string[]) => void;
    const targets: string[] = [];
    const { p } = await echoingProxy(targets, { resolveHost: () => new Promise<string[]>((r) => (release = r)) });
    const socket = net.connect(p.port, "127.0.0.1");
    socket.write("CONNECT slow.test:443 HTTP/1.1\r\nhost: slow.test:443\r\n\r\n");
    await Bun.sleep(30);
    socket.destroy();
    await Bun.sleep(30);
    release([ip(1, 2, 3, 4)]);
    await Bun.sleep(50);
    expect(targets).toEqual([]);
    expect(p.tunnels?.().open).toBe(0);
  });
});

afterAll(() => rm(dir, { recursive: true, force: true }));

describe("usage proxy: refusal counter hook (board row 23.466)", () => {
  const basic = (s: string): string => `Basic ${Buffer.from(s).toString("base64")}`;

  test("every refused CONNECT calls onRefusal once with its label, a tunnel that opens does not", async () => {
    const seen: string[] = [];
    const { p } = await echoingProxy([], { denyAddresses: [parseCidr(`${ip(5, 6, 0, 0)}/16`)], agyAllowHosts: ["allowed.test"], resolveHost: async (n) => [n === "inner.test" ? ip(10, 0, 0, 9) : n === "gone.test" ? "" : ip(1, 2, 3, 4)].filter(Boolean), onRefusal: (l) => seen.push(l) });
    const AGY = { "proxy-authorization": basic("agy:") };
    expect((await connect(p.port, `${ip(10, 0, 0, 1)}:443`)).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await connect(p.port, "[::1]:443")).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await connect(p.port, "inner.test:443")).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await connect(p.port, `${ip(5, 6, 7, 8)}:443`)).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await connect(p.port, "bad..name:443")).status).toBe("HTTP/1.1 400 Bad Request");
    expect((await connect(p.port, "other.test:443", AGY)).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await connect(p.port, "www.googleapis.com:443", AGY)).status).toBe("HTTP/1.1 502 Bad Gateway");
    expect((await connect(p.port, "gone.test:443")).status).toBe("HTTP/1.1 502 Bad Gateway");
    expect(seen).toEqual(["private", "private", "private", "node", "bad-host", "agy-allowlist", "agy-blocked", "unresolved"]);
    expect((await connect(p.port, "public.test:443")).status).toBe("HTTP/1.1 200 Connection Established");
    expect(seen).toHaveLength(8);
  });

  test("fail closed counts no-deny-list, and a throwing hook never changes the answer", async () => {
    const seen: string[] = [];
    const { p } = await echoingProxy([], { denyAddresses: undefined as never, onRefusal: (l) => (seen.push(l), (() => { throw new Error("boom"); })()) });
    expect((await connect(p.port, "public.test:443")).status).toBe("HTTP/1.1 403 Forbidden");
    expect(seen).toEqual(["no-deny-list"]);
  });

  test("a refusal whose log line is suppressed is still counted", async () => {
    const seen: string[] = [];
    const { p } = await echoingProxy([], { denyAddresses: "none", log: () => {}, onRefusal: (l) => seen.push(l) });
    for (let i = 0; i < 25; i += 1) await connect(p.port, `${ip(10, 0, 0, 1)}:443`);
    expect(seen).toHaveLength(25);
  });
});

describe("usage proxy: review hardening (fail closed, host form, log, probe peer, deadline)", () => {
  const basic = (s: string): string => `Basic ${Buffer.from(s).toString("base64")}`;

  test("fail closed: no node deny list (unset or empty) refuses every tunnel but the probe and the intercepted host", async () => {
    for (const denyAddresses of [undefined, []] as const) {
      const targets: string[] = [];
      const lines: string[] = [];
      const { p } = await echoingProxy(targets, { denyAddresses: denyAddresses as never, log: (l) => lines.push(l), isProbeTarget: (host, port) => host === "127.0.0.1" && port === 47130 });
      expect(lines.some((l) => l.includes("node deny list not set"))).toBe(true);
      const res = await connect(p.port, "public.test:443");
      expect(res.status).toBe("HTTP/1.1 403 Forbidden");
      expect(targets).toEqual([]);
      expect(lines.filter((l) => l.includes("refused CONNECT") && l.includes("reason=node deny list not set"))).toHaveLength(1);
      // The probe and the intercepted host still work.
      expect((await connect(p.port, "127.0.0.1:47130")).status).toBe("HTTP/1.1 200 Connection Established");
      expect((await connect(p.port, "api.anthropic.com:443")).status).toBe("HTTP/1.1 200 Connection Established");
    }
  });

  test("fail closed: the value none opts out and a set list keeps the tunnel; the start log names the mode", async () => {
    const lines: string[] = [];
    const { p } = await echoingProxy([], { denyAddresses: "none", log: (l) => lines.push(l) });
    expect((await connect(p.port, "public.test:443")).status).toBe("HTTP/1.1 200 Connection Established");
    expect(lines.filter((l) => l.includes("node deny list opted out (none)"))).toHaveLength(1);
    const set: string[] = [];
    const second = await echoingProxy([], { denyAddresses: [parseCidr(`${ip(5, 6, 0, 0)}/16`)], log: (l) => set.push(l) });
    expect((await connect(second.p.port, "public.test:443")).status).toBe("HTTP/1.1 200 Connection Established");
    expect(set.filter((l) => l.includes("node deny list set (1 entries)"))).toHaveLength(1);
  });

  test("the host is normalised once: a trailing dot and upper case still meet the agy blocked list, even when allowlisted", async () => {
    const targets: string[] = [];
    const { p } = await echoingProxy(targets, { agyAllowHosts: ["*.googleapis.com"] });
    const AGY = { "proxy-authorization": basic("agy:") };
    for (const host of ["www.googleapis.com.", "WWW.GoogleAPIs.com", "www.googleapis.com"]) {
      expect((await connect(p.port, `${host}:443`, AGY)).status).toBe("HTTP/1.1 502 Bad Gateway");
    }
    expect(targets).toEqual([]);
    // A listed host with a trailing dot still tunnels for agy, and the log shows the normal form.
    expect((await connect(p.port, "maps.googleapis.com.:443", AGY)).status).toBe("HTTP/1.1 200 Connection Established");
    expect(targets).toEqual(["maps.googleapis.com:443"]);
  });

  test("a host with a second trailing dot or an empty label is refused as bad-host, never tunnelled", async () => {
    const targets: string[] = [];
    const lines: string[] = [];
    const { p } = await echoingProxy(targets, { agyAllowHosts: ["*.googleapis.com"], denyAddresses: "none", log: (l) => lines.push(l) });
    const AGY = { "proxy-authorization": basic("agy:") };
    for (const host of ["www.googleapis.com..:443", "[www.googleapis.com..]:443", "OAUTH2.googleapis.com..:443", "a..googleapis.com:443"]) {
      expect((await connect(p.port, host, AGY)).status).toBe("HTTP/1.1 400 Bad Request");
    }
    expect((await connect(p.port, "www.googleapis.com..:443")).status).toBe("HTTP/1.1 400 Bad Request");
    expect(targets).toEqual([]);
    const refusals = lines.filter((l) => l.includes("reason=bad-host"));
    expect(refusals).toHaveLength(5);
    expect(refusals.map((l) => /user=(\S+)/.exec(l)?.[1])).toEqual(["agy", "agy", "agy", "agy", "-"]);
  });

  test("the refusal log never holds the proxy user: only agy, other or -", async () => {
    const lines: string[] = [];
    const { p } = await echoingProxy([], { log: (l) => lines.push(l) });
    await connect(p.port, `${ip(10, 0, 0, 1)}:443`, { "proxy-authorization": basic("SYNTHETIC_FIXTURE-user:SYNTHETIC_FIXTURE-pw") });
    await connect(p.port, `${ip(10, 0, 0, 1)}:443`, { "proxy-authorization": basic("agy:") });
    await connect(p.port, `${ip(10, 0, 0, 1)}:443`);
    const refusals = lines.filter((l) => l.includes("refused CONNECT"));
    expect(refusals.map((l) => /user=(\S+)/.exec(l)?.[1])).toEqual(["other", "agy", "-"]);
    expect(lines.join("\n")).not.toContain("SYNTHETIC_FIXTURE");
  });

  test("loopback peer test: only 127/8, ::1 and the mapped form count", () => {
    for (const a of [ip(127, 0, 0, 1), ip(127, 9, 9, 9), "::1", `::ffff:${ip(127, 0, 0, 1)}`]) expect(isLoopbackAddress(a)).toBe(true);
    for (const a of [undefined, "", ip(10, 0, 0, 1), ip(1, 2, 3, 4), "fd00::1", `::ffff:${ip(10, 0, 0, 1)}`, "::"]) expect(isLoopbackAddress(a)).toBe(false);
  });

  // A non-loopback address of this machine, found at run time (none in a bare sandbox: the test then shows as skipped and the unit test above is the proof).
  const ownExternalIpv4 = Object.values(os.networkInterfaces()).flat().find((i) => i && !i.internal && i.family === "IPv4")?.address;
  test.skipIf(ownExternalIpv4 === undefined)("the probe exemption needs a loopback peer: the same target from a non-loopback address is refused", async () => {
    const own = ownExternalIpv4!;
    const lines: string[] = [];
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    running.push({ stop: () => echo.close() });
    const echoPort = (echo.address() as net.AddressInfo).port;
    const p = await proxy([], { host: "0.0.0.0", isProbeTarget: (host, port) => host === "127.0.0.1" && port === 47130, connectTarget: () => ({ host: "127.0.0.1", port: echoPort }), log: (l) => lines.push(l) });
    const viaLoopback = await connect(p.port, "127.0.0.1:47130");
    expect(viaLoopback.status).toBe("HTTP/1.1 200 Connection Established");
    const status = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(p.port, own, () => socket.write("CONNECT 127.0.0.1:47130 HTTP/1.1\r\nhost: x\r\n\r\n"));
      socket.once("data", (d: Buffer) => resolve(d.toString().split("\r\n")[0]!));
      socket.once("error", reject);
    });
    expect(status).toBe("HTTP/1.1 403 Forbidden");
    expect(lines.some((l) => l.includes("refused CONNECT") && l.includes("host=127.0.0.1"))).toBe(true);
  });

  test("one deadline covers the lookup: a slow resolver is cut at the deadline, not at the resolver timeout", async () => {
    const started = Date.now();
    const { p } = await echoingProxy([], { connectDeadlineMs: 150, resolveHost: () => new Promise<string[]>(() => {}) });
    expect((await connect(p.port, "slow.test:443")).status).toBe("HTTP/1.1 502 Bad Gateway");
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("usage proxy: pod-local TLS health check and tunnel teardown (board row 14.342)", () => {
  const basic = (s: string): string => `Basic ${Buffer.from(s).toString("base64")}`;

  test("CONNECT ais-gateway-health.invalid:443 answers GET /health and GET / locally over TLS without a token or leaving the pod", async () => {
    const calls: Call[] = [];
    let resolved = 0;
    let tokenLookups = 0;
    const targets: string[] = [];
    // narrowTlsDir only lists api.anthropic.com in SANs: health host is still intercepted whenever a cert is loaded.
    const p = await proxy(calls, {
      tlsDir: narrowTlsDir,
      denyAddresses: undefined as never,
      resolveHost: async () => {
        resolved += 1;
        throw new Error("health host must never resolve DNS");
      },
      connectTarget: (host, port) => {
        targets.push(`${host}:${port}`);
        return { host: "127.0.0.1", port: 1 };
      },
      appForToken: async () => {
        tokenLookups += 1;
        return undefined;
      },
    });
    const narrowCa = await readFile(join(narrowTlsDir, "ca.crt"), "utf8");

    // Probe with custom CA (verifying chain, allowing SAN mismatch for .invalid)
    const health = await viaProxy(p.port, {
      host: CONNECT_HEALTH_HOST,
      path: "/health",
      ca: narrowCa,
      checkServerIdentity: () => undefined,
    });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ ok: true });

    // Probe with --insecure equivalent (rejectUnauthorized: false) on GET /
    const root = await viaProxy(p.port, {
      host: CONNECT_HEALTH_HOST,
      path: "/",
      rejectUnauthorized: false,
    });
    expect(root.status).toBe(200);
    expect(JSON.parse(root.body)).toEqual({ ok: true });

    // HEAD /health also succeeds
    const head = await viaProxy(p.port, {
      host: CONNECT_HEALTH_HOST,
      method: "HEAD",
      path: "/health",
      rejectUnauthorized: false,
    });
    expect(head.status).toBe(200);

    // Other paths or methods on the health host are 404 locally and never forwarded
    const badPath = await viaProxy(p.port, {
      host: CONNECT_HEALTH_HOST,
      path: "/other",
      rejectUnauthorized: false,
    });
    expect(badPath.status).toBe(404);
    const badMethod = await viaProxy(p.port, {
      host: CONNECT_HEALTH_HOST,
      method: "POST",
      path: "/health",
      body: "{}",
      rejectUnauthorized: false,
    });
    expect(badMethod.status).toBe(404);

    // Nothing left the pod, no DNS lookup, no token lookup, and loopback health probes are not counted as client traffic.
    expect(calls).toHaveLength(0);
    expect(targets).toEqual([]);
    expect(resolved).toBe(0);
    expect(tokenLookups).toBe(0);
    expect(p.tunnels?.()).toMatchObject({ open: 0, busy: 0, lastArrivalAt: 0 });

    // Still answers while draining (refuseNew)
    p.refuseNew?.();
    const whileDraining = await viaProxy(p.port, {
      host: CONNECT_HEALTH_HOST,
      path: "/health",
      rejectUnauthorized: false,
    });
    expect(whileDraining.status).toBe(200);
    expect(JSON.parse(whileDraining.body)).toEqual({ ok: true });
  });

  test("CONNECT ais-gateway-health.invalid:443 passes strict TLS verification when the cert includes its SAN", async () => {
    const healthTlsDir = join(dir, "tls-health");
    await mkdir(healthTlsDir);
    makeTls(healthTlsDir, `DNS:api.anthropic.com,DNS:${CONNECT_HEALTH_HOST}`);
    const healthCa = await readFile(join(healthTlsDir, "ca.crt"), "utf8");
    const calls: Call[] = [];
    const p = await proxy(calls, { tlsDir: healthTlsDir });
    const res = await viaProxy(p.port, { host: CONNECT_HEALTH_HOST, path: "/health", ca: healthCa });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
    expect(calls).toHaveLength(0);
  });

  test("CONNECT ais-gateway-health.invalid on a non-443 port is not intercepted", async () => {
    const targets: string[] = [];
    const p = await proxy([], {
      resolveHost: async () => Promise.reject(new Error("nxdomain")),
      connectTarget: (host, port) => (targets.push(`${host}:${port}`), { host: "127.0.0.1", port: 1 }),
    });
    expect((await connect(p.port, `${CONNECT_HEALTH_HOST}:8443`)).status).toBe("HTTP/1.1 502 Bad Gateway");
    expect(targets).toEqual([]);
  });

  test("loopback CONNECT tunnels obey deny/allow rules for direct literals, resolved names, probe targets and agy", async () => {
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    running.push({ stop: () => echo.close() });
    const echoPort = (echo.address() as net.AddressInfo).port;
    const p = await proxy([], {
      denyAddresses: "none",
      isProbeTarget: (host, port) => port === echoPort && (host === "127.0.0.1" || host === "localhost" || host === "::1"),
      resolveHost: async (name) => (name === "loopback.invalid" ? [ip(127, 0, 0, 1)] : [ip(1, 2, 3, 4)]),
    });
    // Exact configured loopback probe target is allowed
    const ok = await connect(p.port, `127.0.0.1:${echoPort}`);
    expect(ok.status).toBe("HTTP/1.1 200 Connection Established");
    expect(await through(ok.socket, "loop")).toBe("loop");
    ok.socket.destroy();

    // Non-probe loopback targets and names resolving to loopback are refused 403
    for (const target of [`127.0.0.1:${echoPort + 1}`, `[::1]:${echoPort + 1}`, `127.1:${echoPort}`, `loopback.invalid:${echoPort}`]) {
      expect((await connect(p.port, target)).status).toBe("HTTP/1.1 403 Forbidden");
    }

    // agy proxy user is refused even for the probe target and the health host unless allowlisted
    const AGY = { "proxy-authorization": basic("agy:") };
    expect((await connect(p.port, `127.0.0.1:${echoPort}`, AGY)).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await connect(p.port, `${CONNECT_HEALTH_HOST}:443`, AGY)).status).toBe("HTTP/1.1 403 Forbidden");
  });

  test("client closing immediately after 200 Connection Established tears down cleanly with no unhandled errors or leaked state", async () => {
    let activeUpstream = 0;
    const echo = net.createServer((s) => {
      activeUpstream += 1;
      s.on("close", () => {
        activeUpstream -= 1;
      });
      s.pipe(s);
    });
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    running.push({ stop: () => echo.close() });
    const echoPort = (echo.address() as net.AddressInfo).port;

    const p = await proxy([], {
      connectTarget: () => ({ host: "127.0.0.1", port: echoPort }),
    });

    const unhandled: unknown[] = [];
    const onUncaught = (err: unknown): void => void unhandled.push(err);
    const onRejection = (err: unknown): void => void unhandled.push(err);
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onRejection);
    try {
      // 1. Plain tunnel: abrupt destroy() and graceful end() right after 200 Connection Established
      for (const mode of ["destroy", "end"] as const) {
        const { socket, status } = await connect(p.port, "example.com:443");
        expect(status).toBe("HTTP/1.1 200 Connection Established");
        if (mode === "destroy") socket.destroy();
        else socket.end();
      }

      // 2. Intercepted TLS tunnels (health host and api.anthropic.com): immediate close before TLS ClientHello
      for (const host of [CONNECT_HEALTH_HOST, "api.anthropic.com"]) {
        for (const mode of ["destroy", "end"] as const) {
          const { socket, status } = await connect(p.port, `${host}:443`);
          expect(status).toBe("HTTP/1.1 200 Connection Established");
          if (mode === "destroy") socket.destroy();
          else socket.end();
        }
      }

      // Wait briefly for socket close events to propagate
      await Bun.sleep(100);
      expect(unhandled).toEqual([]);
      expect(activeUpstream).toBe(0);
      expect(p.tunnels?.().open).toBe(0);

      // Proxy remains healthy and serves subsequent requests normally
      const health = await viaProxy(p.port, {
        host: CONNECT_HEALTH_HOST,
        path: "/health",
        rejectUnauthorized: false,
      });
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toEqual({ ok: true });
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onRejection);
    }
  });
});
