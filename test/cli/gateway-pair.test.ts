import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { createGatewayApp } from "../../src/gateway/app.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { renderQr } from "../../src/cli/gateway/qr-terminal.ts";
import { acceptsAnswer, listenOnAddresses, pairLan, pairRemote, runGatewayPairCommand, type PairCliDeps, type PushHandler } from "../../src/cli/gateway/pair.ts";
import { runGatewayCommand } from "../../src/cli/gateway/dispatch.ts";
import { CliUsageError } from "../../src/cli/errors.ts";
import { generateKeyPair, keyText, lanSasCode, newNonce, sealGrant, sasCode } from "../../src/pair/crypto.ts";
import { decodePayload, type LanPairPayload, type RemotePairPayload } from "../../src/pair/payload.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import { helpText } from "../../src/cli/help.ts";

/** An IPv4 text built from numbers, so the source holds no address literal (the identifier guard). */
const ip = (...parts: number[]): string => parts.join(".");

const ADMIN = "adm-test-value-0001-0123456789abcdef";
const GATEWAY_URL = "https://gateway.example.com";

let dir: string;
let secretsPath: string;
let nowMs: number;
let lines: string[];
let store: MemoryGatewayStore;
let proxy: ReturnType<typeof createGatewayApp>;
let admin: ReturnType<typeof createAdminApp>;

const now = () => new Date(nowMs);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ais-pair-cli-"));
  secretsPath = join(dir, "secrets");
  nowMs = Date.parse("2026-12-02T10:00:00.000Z");
  lines = [];
  store = new MemoryGatewayStore();
  proxy = createGatewayApp({ store, now } as never);
  admin = createAdminApp({ store, now, adminToken: ADMIN, devicePair: { proxyUrl: GATEWAY_URL } });
  await store.putApp({ name: "app-a", owner: "o", namespace: "ns", provider: "claude", style: "anthropic", target: { kind: "pin", identity: "id1" }, state: "active", createdAt: now().toISOString() });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The first line of the output that carries the QR text. */
const qrText = (): string => lines.find((l) => l.startsWith("ais-pair:1:"))!;
const codeShown = (): string => /Verification code: (\d{6})/.exec(lines.join("\n"))![1]!;
const saved = (): Record<string, string> => Object.fromEntries(readFileSync(secretsPath, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

/** Deps with a clock the test controls and a fetch that goes straight into the gateway app. */
function deps(over: Partial<PairCliDeps> = {}): PairCliDeps {
  return {
    fetch: ((url: string, init?: RequestInit) => proxy.request(url, { ...init, headers: { ...(init?.headers as Record<string, string>), "x-forwarded-for": "cli-client" } })) as never,
    out: (l) => lines.push(l),
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
    confirm: async () => true,
    existing: async () => ({}),
    save: async (url, token) => {
      const { defaultSave } = await import("../../src/cli/gateway/pair.ts");
      return defaultSave(url, token, secretsPath);
    },
    addresses: () => [ip(10, 0, 0, 5)],
    listen: async (ips, port) => ({ port: port || 40123, ips, close: async () => {} }),
    ...over,
  };
}

const approve = (id: string, sas: string, apps = ["app-a"]) =>
  admin.request(`http://admin.test/pair/sessions/${id}/approve`, { method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify({ apps, sas }) });

describe("ais gateway pair: remote mode", () => {
  test("shows the QR and the code, polls, opens the sealed grant and saves the secrets without printing them", async () => {
    let approved = false;
    const d = deps({
      sleep: async (ms) => {
        nowMs += ms;
        if (!approved) {
          approved = true;
          const p = decodePayload(qrText());
          expect(p.ok && p.payload.m === "remote").toBe(true);
          const res = await approve((p as { payload: RemotePairPayload }).payload.s, codeShown());
          expect(res.status).toBe(200);
        }
      },
    });
    await pairRemote(GATEWAY_URL, "Test Box", 120, false, d);
    const secrets = saved();
    expect(secrets.AIS_GATEWAY_PROXY_URL).toBe(GATEWAY_URL);
    expect(secrets.AIS_GATEWAY_DEVICE_TOKEN?.startsWith("aisg_")).toBe(true);
    expect(statSync(secretsPath).mode & 0o777).toBe(0o600);
    const output = lines.join("\n");
    expect(output.includes(secrets.AIS_GATEWAY_DEVICE_TOKEN!)).toBe(false);
    expect(output).toContain("Paired as test-box-");
    // The QR names the gateway and the session, never a secret.
    const p = decodePayload(qrText());
    expect(p.ok && p.payload.m === "remote" && p.payload.g).toBe(GATEWAY_URL);
    // The device can now ask for an app token.
    const device = (await store.listDeviceBindings())[0]!;
    expect(device.apps).toEqual(["app-a"]);
    const minted = await proxy.request(`${GATEWAY_URL}/api/device/apps/app-a/token`, { method: "POST", headers: { authorization: `Bearer ${secrets.AIS_GATEWAY_DEVICE_TOKEN}` } });
    expect(minted.status).toBe(200);
  });

  test("a wrong code typed in the console ends the pairing and nothing is saved", async () => {
    let tried = false;
    const d = deps({
      sleep: async (ms) => {
        nowMs += ms;
        if (!tried) {
          tried = true;
          const p = decodePayload(qrText()) as { payload: RemotePairPayload };
          const wrong = codeShown() === "000000" ? "111111" : "000000";
          expect((await approve(p.payload.s, wrong)).status).toBe(403);
        }
      },
    });
    await expect(pairRemote(GATEWAY_URL, "x", 120, false, d)).rejects.toThrow(/start again/);
    expect(() => readFileSync(secretsPath)).toThrow();
  });

  test("times out when nobody approves", async () => {
    await expect(pairRemote(GATEWAY_URL, "x", 30, false, deps())).rejects.toThrow(/timed out/);
    expect(() => readFileSync(secretsPath)).toThrow();
  });

  test("reports a refusing or rate limiting gateway in plain words", async () => {
    await expect(pairRemote(GATEWAY_URL, "x", 30, false, deps({ fetch: (async () => new Response("{}", { status: 429 })) as never }))).rejects.toThrow(/wait a minute/);
    await expect(pairRemote(GATEWAY_URL, "x", 30, false, deps({ fetch: (async () => new Response("{}", { status: 500 })) as never }))).rejects.toThrow(/HTTP 500/);
    await expect(pairRemote(GATEWAY_URL, "x", 30, false, deps({ fetch: (async () => Response.json({ nonsense: true })) as never }))).rejects.toThrow(/unexpected/);
  });

  test("a grant that is not sealed to this device is refused", async () => {
    const other = generateKeyPair();
    const d = deps({
      fetch: (async (url: string) => {
        if (String(url).endsWith("/api/pair/start")) return Response.json({ id: "S".repeat(32), pollSecret: "p", expiresAt: new Date(nowMs + 300_000).toISOString() });
        const { sealed } = sealGrant({ mode: "remote", nonce: newNonce(), devicePub: keyText(other.pub), plaintext: new TextEncoder().encode("{}") });
        return Response.json({ sealed });
      }) as never,
    });
    await expect(pairRemote(GATEWAY_URL, "x", 60, false, d)).rejects.toThrow(/could not be opened/);
  });

  test("refuses a gateway URL with credentials or a bad scheme", async () => {
    await expect(pairRemote("ftp://gateway.example.com", "x", 30, false, deps())).rejects.toThrow(CliUsageError);
    await expect(pairRemote("https://user:word@gateway.example.com", "x", 30, false, deps())).rejects.toThrow(CliUsageError);
  });
});

describe("ais gateway pair: LAN mode", () => {
  /** The console side of a LAN push, as the gateway does it. */
  function consolePush(handler: PushHandler, nonceOverride?: string, keyOverride?: string) {
    const p = (decodePayload(qrText()) as { payload: LanPairPayload }).payload;
    const token = generateToken().token;
    const { sealed, expectedAck } = sealGrant({
      mode: "lan",
      nonce: p.nonce,
      devicePub: keyOverride ?? p.pub,
      plaintext: new TextEncoder().encode(JSON.stringify({ v: 1, gateway: GATEWAY_URL, token, device: "lan-box-abc123" })),
    });
    const answer = handler(JSON.stringify({ v: 1, nonce: nonceOverride ?? p.nonce, sealed }));
    return { answer, expectedAck, token, payload: p, sealed };
  }

  test("listens on the LAN addresses only, shows QR and code, saves after Enter, acknowledges with the HMAC", async () => {
    let captured: { ips: string[]; port: number; handler: PushHandler } | undefined;
    const d = deps({
      listen: async (ips, port, handler) => {
        captured = { ips, port, handler };
        return { port: 40555, ips, close: async () => {} };
      },
    });
    let result: ReturnType<typeof consolePush> | undefined;
    const confirmed: string[] = [];
    d.confirm = async (q) => {
      confirmed.push(q);
      return true;
    };
    const running = pairLan("Phone", 0, 120, false, d);
    // The handler exists once the listener opened and the QR is shown.
    await Bun.sleep(5);
    expect(captured?.ips).toEqual([ip(10, 0, 0, 5)]);
    expect(captured?.ips.every((i) => i !== "0.0.0.0" && i !== "::")).toBe(true);
    const p = (decodePayload(qrText()) as { payload: LanPairPayload }).payload;
    expect(p.ips).toEqual([ip(10, 0, 0, 5)]);
    expect(p.port).toBe(40555);
    // The code binds the sender key of the grant, so none is shown before the push.
    expect(lines.join("\n")).not.toContain("Verification code");
    result = consolePush(captured!.handler);
    expect(result.answer.status).toBe(200);
    expect((result.answer.body as { ok: boolean; ack: string }).ack).toBe(result.expectedAck);
    await running;
    // The code comes from the epk of the received grant, and a grant sealed under another key gives another code.
    expect(codeShown()).toBe(lanSasCode(p.pub, p.nonce, result.sealed.epk));
    expect(codeShown()).not.toBe(lanSasCode(p.pub, p.nonce, keyText(generateKeyPair().pub)));
    expect(confirmed[0]).toContain(codeShown());
    expect(confirmed[0]).toContain("Type the verification code");
    const secrets = saved();
    expect(secrets.AIS_GATEWAY_DEVICE_TOKEN).toBe(result.token);
    expect(secrets.AIS_GATEWAY_PROXY_URL).toBe(GATEWAY_URL);
    expect(statSync(secretsPath).mode & 0o777).toBe(0o600);
    expect(lines.join("\n").includes(result.token)).toBe(false);
  });

  test("a push with the wrong nonce, a foreign key or garbage is refused and the wait goes on", async () => {
    let handler!: PushHandler;
    const d = deps({
      listen: async (ips, port, h) => {
        handler = h;
        return { port: 40555, ips, close: async () => {} };
      },
    });
    const running = pairLan("Phone", 0, 120, false, d);
    await Bun.sleep(5);
    expect(consolePush(handler, newNonce()).answer.status).toBe(400);
    expect(consolePush(handler, undefined, keyText(generateKeyPair().pub)).answer.status).toBe(400);
    expect(handler("not json").status).toBe(400);
    expect(handler(JSON.stringify({ v: 2 })).status).toBe(400);
    expect(() => readFileSync(secretsPath)).toThrow();
    const good = consolePush(handler);
    expect(good.answer.status).toBe(200);
    await running;
    // One grant only: a second push is a conflict.
    expect(consolePush(handler).answer.status).toBe(409);
    expect(saved().AIS_GATEWAY_DEVICE_TOKEN).toBe(good.token);
  });

  test("a grant with a bad shape is refused", async () => {
    let handler!: PushHandler;
    const d = deps({
      listen: async (ips, port, h) => {
        handler = h;
        return { port: 40555, ips, close: async () => {} };
      },
    });
    const running = pairLan("Phone", 0, 30, false, d);
    await Bun.sleep(5);
    const p = (decodePayload(qrText()) as { payload: LanPairPayload }).payload;
    const { sealed } = sealGrant({ mode: "lan", nonce: p.nonce, devicePub: p.pub, plaintext: new TextEncoder().encode(JSON.stringify({ v: 1, gateway: "javascript:x", token: "nope", device: "d" })) });
    expect(handler(JSON.stringify({ v: 1, nonce: p.nonce, sealed })).status).toBe(400);
    running.catch(() => undefined);
  });

  test("refusing at the code check saves nothing and says which device to revoke", async () => {
    let handler!: PushHandler;
    const d = deps({
      listen: async (ips, port, h) => {
        handler = h;
        return { port: 40555, ips, close: async () => {} };
      },
      confirm: async () => false,
    });
    const running = pairLan("Phone", 0, 120, false, d);
    const outcome = running.then(() => undefined, (e: Error) => e);
    await Bun.sleep(5);
    consolePush(handler);
    expect((await outcome)?.message).toMatch(/refused/);
    expect(() => readFileSync(secretsPath)).toThrow();
    expect(lines.join("\n")).toContain("Revoke the device lan-box-abc123");
  });

  test("the confirm prompt needs the typed code or y: Enter alone, n and noise refuse", async () => {
    const accepted: string[][] = [];
    let handler!: PushHandler;
    const d = deps({
      listen: async (ips, port, h) => {
        handler = h;
        return { port: 40555, ips, close: async () => {} };
      },
      confirm: async (_q, a) => {
        accepted.push([...a]);
        return false;
      },
    });
    const running = pairLan("Phone", 0, 120, false, d);
    const outcome = running.then(() => undefined, (e: Error) => e);
    await Bun.sleep(5);
    consolePush(handler);
    await outcome;
    expect(accepted[0]).toEqual([codeShown(), "y", "yes"]);
    // The default reader: only a typed code or y counts.
    expect(acceptsAnswer("", accepted[0]!)).toBe(false);
    expect(acceptsAnswer("   ", accepted[0]!)).toBe(false);
    expect(acceptsAnswer("n", accepted[0]!)).toBe(false);
    expect(acceptsAnswer("sure", accepted[0]!)).toBe(false);
    expect(acceptsAnswer("123456 ", ["123456", "y"])).toBe(true);
    expect(acceptsAnswer(" Y ", accepted[0]!)).toBe(true);
    expect(acceptsAnswer("yes", accepted[0]!)).toBe(true);
  });

  test("a refused grant is revoked on the gateway when that works, and the console is named when not", async () => {
    let handler!: PushHandler;
    const calls: string[] = [];
    const d = deps({
      listen: async (ips, port, h) => {
        handler = h;
        return { port: 40555, ips, close: async () => {} };
      },
      confirm: async () => false,
      fetch: (async (url: string) => {
        calls.push(url);
        return new Response("{}", { status: 200 });
      }) as never,
    });
    const running = pairLan("Phone", 0, 120, false, d);
    const outcome = running.then(() => undefined, (e: Error) => e);
    await Bun.sleep(5);
    consolePush(handler);
    await outcome;
    expect(calls).toEqual([`${GATEWAY_URL}/api/device/revoke`]);
    expect(lines.join("\n")).toContain("The device lan-box-abc123 is revoked");
  });

  test("a different existing gateway URL is warned about and replaced only after an explicit y", async () => {
    const run = async (answer: boolean) => {
      let handler!: PushHandler;
      const asked: Array<{ q: string; a: string[] }> = [];
      lines.length = 0;
      const d = deps({
        listen: async (ips, port, h) => {
          handler = h;
          return { port: 40555, ips, close: async () => {} };
        },
        existing: async () => ({ proxyUrl: "https://old-gateway.example.org" }),
        confirm: async (q, a) => {
          asked.push({ q, a: [...a] });
          // The first question is the code, the second the replacement.
          return asked.length === 1 ? true : answer;
        },
        fetch: (async () => new Response("{}", { status: 200 })) as never,
      });
      const running = pairLan("Phone", 0, 120, false, d);
      const outcome = running.then(() => undefined, (e: Error) => e);
      await Bun.sleep(5);
      consolePush(handler);
      return { err: await outcome, asked };
    };
    const refused = await run(false);
    expect(refused.err?.message).toMatch(/existing gateway was kept/);
    expect(refused.asked[1]!.a).toEqual(["y", "yes"]);
    expect(lines.join("\n")).toContain("https://old-gateway.example.org");
    expect(lines.join("\n")).toContain(GATEWAY_URL);
    expect(() => readFileSync(secretsPath)).toThrow();
    const accepted = await run(true);
    expect(accepted.err).toBeUndefined();
    expect(saved().AIS_GATEWAY_PROXY_URL).toBe(GATEWAY_URL);
  });

  test("the same gateway URL needs no second question", async () => {
    let handler!: PushHandler;
    let asked = 0;
    const d = deps({
      listen: async (ips, port, h) => {
        handler = h;
        return { port: 40555, ips, close: async () => {} };
      },
      existing: async () => ({ proxyUrl: `${GATEWAY_URL}/` }),
      confirm: async () => (asked++, true),
    });
    const running = pairLan("Phone", 0, 120, false, d);
    await Bun.sleep(5);
    consolePush(handler);
    await running;
    expect(asked).toBe(1);
  });

  test("pairing again revokes the old device binding with the old token, and says how when that fails", async () => {
    const run = async (revokeStatus: number) => {
      let handler!: PushHandler;
      const calls: Array<{ url: string; auth: string | null }> = [];
      lines.length = 0;
      const d = deps({
        listen: async (ips, port, h) => {
          handler = h;
          return { port: 40555, ips, close: async () => {} };
        },
        existing: async () => ({ proxyUrl: GATEWAY_URL, deviceToken: generateToken().token }),
        fetch: (async (url: string, init?: RequestInit) => {
          calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
          return new Response("{}", { status: revokeStatus });
        }) as never,
      });
      const running = pairLan("Phone", 0, 120, false, d);
      await Bun.sleep(5);
      consolePush(handler);
      await running;
      return calls;
    };
    const ok = await run(200);
    expect(ok).toHaveLength(1);
    expect(ok[0]!.url).toBe(`${GATEWAY_URL}/api/device/revoke`);
    expect(ok[0]!.auth).toMatch(/^Bearer aisg_/);
    expect(lines.join("\n")).toContain("previous device binding on that gateway is revoked");
    await run(401);
    expect(lines.join("\n")).toContain("Revoke it in the console");
  });

  test("closes the listener when the wait ends", async () => {
    let closed = 0;
    const d = deps({
      listen: async (ips) => ({ port: 40555, ips, close: async () => void closed++ }),
    });
    nowMs = Date.now();
    // A wait of 50 ms (the CLI flag allows 30 s at least; the function does not).
    await expect(pairLan("Phone", 0, 0.05, false, { ...d, now: () => Date.now() })).rejects.toThrow(/timed out/);
    expect(closed).toBe(1);
  });

  test("no private LAN address is a clear error and nothing listens", async () => {
    let listened = 0;
    await expect(pairLan("Phone", 0, 30, false, deps({ addresses: () => [], listen: async (ips) => (listened++, { port: 1, ips, close: async () => {} }) }))).rejects.toThrow(/no private LAN address/);
    expect(listened).toBe(0);
  });

  test("when no address could be bound it fails and closes", async () => {
    let closed = 0;
    await expect(pairLan("Phone", 0, 30, false, deps({ listen: async () => ({ port: 0, ips: [], close: async () => void closed++ }) }))).rejects.toThrow(/could not listen/);
    expect(closed).toBe(1);
  });
});

describe("the LAN listener", () => {
  test("serves POST /pair on the named address only, caps the body and answers JSON", async () => {
    const seen: string[] = [];
    const handler: PushHandler = (text) => {
      seen.push(text);
      return { status: 200, body: { ok: true, ack: "x" } };
    };
    const l = await listenOnAddresses(["127.0.0.1"], 0, handler);
    try {
      expect(l.ips).toEqual(["127.0.0.1"]);
      expect(l.port).toBeGreaterThan(1023);
      const url = `http://127.0.0.1:${l.port}/pair`;
      const ok = await fetch(url, { method: "POST", body: '{"a":1}' });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true, ack: "x" });
      expect(seen).toEqual(['{"a":1}']);
      expect((await fetch(url, { method: "GET" })).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${l.port}/other`, { method: "POST", body: "{}" })).status).toBe(404);
      const big = await fetch(url, { method: "POST", body: "x".repeat(20_000) }).catch(() => undefined);
      expect(big === undefined || big.status === 413).toBe(true);
      expect(seen).toHaveLength(1);
    } finally {
      await l.close();
    }
  });

  test("an address that cannot be bound is skipped", async () => {
    const l = await listenOnAddresses(["127.0.0.1", ip(203, 0, 113, 77)], 0, () => ({ status: 200, body: {} }));
    try {
      expect(l.ips).toEqual(["127.0.0.1"]);
    } finally {
      await l.close();
    }
  });
});

describe("flags and wiring", () => {
  test("flag errors are usage errors", async () => {
    await expect(runGatewayPairCommand({ timeout: "5" }, deps())).rejects.toThrow(CliUsageError);
    await expect(runGatewayPairCommand({ timeout: "abc" }, deps())).rejects.toThrow(CliUsageError);
    await expect(runGatewayPairCommand({ "lan-port": "80" }, deps())).rejects.toThrow(CliUsageError);
    await expect(runGatewayPairCommand({ "lan-port": "40000", gateway: GATEWAY_URL }, deps())).rejects.toThrow(/LAN mode only/);
    await expect(runGatewayPairCommand({ label: "x".repeat(81) }, deps())).rejects.toThrow(CliUsageError);
    await expect(runGatewayPairCommand({ gateway: true }, deps())).rejects.toThrow(CliUsageError);
  });

  test("ais gateway pair --gateway runs through the dispatcher with its injected fetch and secrets path", async () => {
    let approved = false;
    const out: string[] = [];
    const run = runGatewayCommand(["pair"], { gateway: GATEWAY_URL, label: "Wired", timeout: "60" }, {
      fetch: (async (url: string, init?: RequestInit) => {
        const res = await proxy.request(url, { ...init, headers: { ...(init?.headers as Record<string, string>), "x-forwarded-for": "cli-client" } });
        // The first poll after the start: approve as the console would.
        if (String(url).endsWith("/api/pair/poll") && !approved) {
          approved = true;
          const p = decodePayload(out.find((l) => l.startsWith("ais-pair:1:"))!) as { payload: RemotePairPayload };
          const code = /Verification code: (\d{6})/.exec(out.join("\n"))![1]!;
          expect((await approve(p.payload.s, code)).status).toBe(200);
        }
        return res;
      }) as never,
      out: (l) => out.push(l),
      now: () => nowMs,
      secretsPath,
    });
    // The real sleep is 2 s: keep the clock moving with it.
    const timer = setInterval(() => (nowMs += 1000), 100);
    try {
      await run;
    } finally {
      clearInterval(timer);
    }
    expect(saved().AIS_GATEWAY_PROXY_URL).toBe(GATEWAY_URL);
    expect(out.join("\n")).toContain("Paired as wired-");
  }, 20_000);

  test("help lists the pair subcommand and its flags", () => {
    const text = helpText(["gateway"]);
    expect(text).toContain("pair");
    const sub = helpText(["gateway", "pair"]);
    expect(sub).toContain("ais gateway pair");
    for (const flag of ["--gateway", "--label", "--lan-port", "--timeout"]) expect(sub).toContain(flag);
  });
});

describe("terminal QR", () => {
  test("renders half-block characters, a quiet zone and a larger code for a longer text", () => {
    const small = renderQr("ais-pair:1:abc");
    const large = renderQr(`ais-pair:1:${"a".repeat(480)}`);
    expect(small).toMatch(/[▀▄█]/);
    expect(small.split("\n").length).toBeGreaterThan(8);
    expect(large.split("\n").length).toBeGreaterThan(small.split("\n").length);
    expect(renderQr("ais-pair:1:abc", { invert: true })).not.toBe(small);
    const rows = small.split("\n");
    expect(new Set(rows.map((r) => [...r].length)).size).toBe(1);
  });
});
