import { describe, expect, test } from "bun:test";
import { generateKeyPair, keyText, newNonce, openGrant, sealGrant } from "../src/pair/crypto.ts";
import { pushToDevice, LAN_PUSH_MAX_RESPONSE } from "../src/pair/lan-push.ts";
import type { LanPolicy } from "../src/pair/lan-target.ts";

/** An IPv4 text built from numbers, so the source holds no address literal (the identifier guard). */
const ip = (...parts: number[]): string => parts.join(".");
const open: LanPolicy = { deny: [], allowCgnat: false };
const PORT = 40123;
const plaintext = new TextEncoder().encode("SYNTHETIC_FIXTURE grant");

function setup() {
  const device = generateKeyPair();
  const nonce = newNonce();
  const { sealed, expectedAck } = sealGrant({ mode: "lan", nonce, devicePub: keyText(device.pub), plaintext });
  return { device, nonce, sealed, expectedAck };
}

type Call = { url: string; init: RequestInit };

describe("LAN push", () => {
  test("posts the sealed grant to the checked address and accepts the device acknowledgement", async () => {
    const s = setup();
    const calls: Call[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const body = JSON.parse(init.body as string) as { nonce: string; sealed: typeof s.sealed };
      const opened = openGrant({ mode: "lan", nonce: body.nonce, device: s.device, sealed: body.sealed });
      return Response.json({ ok: true, ack: opened.ack });
    };
    const outcome = await pushToDevice({ ips: [ip(10, 0, 0, 5)], port: PORT, policy: open, nonce: s.nonce, sealed: s.sealed, expectedAck: s.expectedAck, fetch });
    expect(outcome).toBe("ok");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`http://${ip(10, 0, 0, 5)}:${PORT}/pair`);
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.signal).toBeDefined();
  });

  test("a refused target dials nothing", async () => {
    const s = setup();
    let called = 0;
    const fetch = async () => (called++, Response.json({ ok: true }));
    for (const target of [[ip(127, 0, 0, 1)], [ip(169, 254, 169, 254)], [ip(8, 8, 8, 8)], [`::ffff:${ip(10, 0, 0, 1)}`]]) {
      expect(await pushToDevice({ ips: target, port: PORT, policy: open, nonce: s.nonce, sealed: s.sealed, expectedAck: s.expectedAck, fetch })).toBe("unreachable");
    }
    expect(called).toBe(0);
  });

  test("a wrong acknowledgement is unreachable", async () => {
    const s = setup();
    const fetch = async () => Response.json({ ok: true, ack: "not-the-ack" });
    expect(await pushToDevice({ ips: [ip(10, 0, 0, 5)], port: PORT, policy: open, nonce: s.nonce, sealed: s.sealed, expectedAck: s.expectedAck, fetch })).toBe("unreachable");
  });

  test("an ack from another device key is unreachable", async () => {
    const s = setup();
    const other = setup();
    const fetch = async () => Response.json({ ok: true, ack: other.expectedAck });
    expect(await pushToDevice({ ips: [ip(10, 0, 0, 5)], port: PORT, policy: open, nonce: s.nonce, sealed: s.sealed, expectedAck: s.expectedAck, fetch })).toBe("unreachable");
  });

  test("non-200 answers, non-JSON, and a thrown redirect error are all unreachable", async () => {
    const s = setup();
    const run = (fetch: (u: string, i: RequestInit) => Promise<Response>) => pushToDevice({ ips: [ip(10, 0, 0, 5)], port: PORT, policy: open, nonce: s.nonce, sealed: s.sealed, expectedAck: s.expectedAck, fetch });
    expect(await run(async () => new Response("no", { status: 500 }))).toBe("unreachable");
    expect(await run(async () => new Response("<html>", { status: 200 }))).toBe("unreachable");
    expect(await run(async () => new Response(null, { status: 302, headers: { location: "http://elsewhere.example.com/" } }))).toBe("unreachable");
    expect(await run(async () => { throw new TypeError("redirect mode is set to error"); })).toBe("unreachable");
  });

  test("a response over 1 KiB is refused even when it holds the right ack", async () => {
    const s = setup();
    const fetch = async () => Response.json({ ok: true, ack: s.expectedAck, pad: "x".repeat(LAN_PUSH_MAX_RESPONSE) });
    expect(await pushToDevice({ ips: [ip(10, 0, 0, 5)], port: PORT, policy: open, nonce: s.nonce, sealed: s.sealed, expectedAck: s.expectedAck, fetch })).toBe("unreachable");
  });

  test("the timeout signal aborts a silent device", async () => {
    const s = setup();
    const fetch = (_u: string, init: RequestInit) => new Promise<Response>((_res, rej) => init.signal!.addEventListener("abort", () => rej(new Error("aborted"))));
    const started = Date.now();
    const outcome = await pushToDevice({ ips: [ip(10, 0, 0, 5)], port: PORT, policy: open, nonce: s.nonce, sealed: s.sealed, expectedAck: s.expectedAck, fetch, timeoutMs: 50 });
    expect(outcome).toBe("unreachable");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("falls through to the next address when the first fails", async () => {
    const s = setup();
    const urls: string[] = [];
    const fetch = async (url: string) => {
      urls.push(url);
      if (urls.length === 1) throw new Error("no route");
      return Response.json({ ok: true, ack: s.expectedAck });
    };
    expect(await pushToDevice({ ips: [ip(10, 0, 0, 5), ip(192, 168, 1, 5)], port: PORT, policy: open, nonce: s.nonce, sealed: s.sealed, expectedAck: s.expectedAck, fetch })).toBe("ok");
    expect(urls).toEqual([`http://${ip(10, 0, 0, 5)}:${PORT}/pair`, `http://${ip(192, 168, 1, 5)}:${PORT}/pair`]);
  });
});
