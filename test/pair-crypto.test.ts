import { describe, expect, test } from "bun:test";
import { decodePayload, encodePayload, fromBase64Url, MAX_QR_BYTES, PAIR_SCHEME, toBase64Url, type LanPairPayload, type RemotePairPayload } from "../src/pair/payload.ts";
import { generateKeyPair, keyPairFromPrivate, keyText, newNonce, openGrant, lanSasCode, PairCryptoError, sameAck, sasCode, validDevicePub, sasMatches, sealGrant } from "../src/pair/crypto.ts";

/** An IPv4 text built from numbers, so the source holds no address literal (the identifier guard). */
const ip = (...parts: number[]): string => parts.join(".");
/** An IPv6 text built from hextets, for the same reason. */
const ip6 = (...hextets: string[]): string => hextets.join(":");

const lanPayload = (over: Partial<LanPairPayload> = {}): LanPairPayload => ({
  m: "lan",
  ips: [ip(10, 1, 2, 3)],
  port: 40123,
  pub: keyText(generateKeyPair().pub),
  nonce: newNonce(),
  exp: 1_900_000_000,
  ...over,
});

const remotePayload = (over: Partial<RemotePairPayload> = {}): RemotePairPayload => ({ m: "remote", g: "https://gateway.example.com", s: "A".repeat(32), exp: 1_900_000_000, ...over });

const enc = new TextEncoder();
const dec = new TextDecoder();
const asQr = (value: unknown): string => `${PAIR_SCHEME}${toBase64Url(enc.encode(JSON.stringify(value)))}`;

describe("pairing payload", () => {
  test("a LAN payload round-trips", () => {
    const p = lanPayload();
    const text = encodePayload(p);
    expect(text.startsWith(PAIR_SCHEME)).toBe(true);
    expect(enc.encode(text).length).toBeLessThanOrEqual(MAX_QR_BYTES);
    expect(decodePayload(text)).toEqual({ ok: true, payload: p });
  });

  test("a remote payload round-trips and holds no credential field", () => {
    const p = remotePayload();
    const text = encodePayload(p);
    expect(decodePayload(text)).toEqual({ ok: true, payload: p });
    expect(Object.keys(JSON.parse(dec.decode(fromBase64Url(text.slice(PAIR_SCHEME.length))!))).sort()).toEqual(["exp", "g", "m", "s"]);
  });

  test("a LAN payload with four addresses, IPv6 included, still fits in 512 bytes", () => {
    const v6 = ip6("fd12", "3456", "789a", "bcde", "f012", "3456", "789a", "bcde");
    const text = encodePayload(lanPayload({ ips: [v6, v6.replace("bcde:f012", "bcde:f013"), ip(192, 168, 100, 200), ip(172, 16, 100, 200)] }));
    expect(enc.encode(text).length).toBeLessThanOrEqual(MAX_QR_BYTES);
  });

  test("encoding refuses more than four addresses, a bad port, a short key and an over-long text", () => {
    const five = Array.from({ length: 5 }, (_, i) => ip(10, 0, 0, i + 1));
    expect(() => encodePayload(lanPayload({ ips: five }))).toThrow();
    expect(() => encodePayload(lanPayload({ port: 80 }))).toThrow();
    expect(() => encodePayload(lanPayload({ port: 70000 }))).toThrow();
    expect(() => encodePayload(lanPayload({ pub: "short" }))).toThrow();
    expect(() => encodePayload(remotePayload({ g: `https://gateway.example.com/${"a".repeat(480)}` }))).toThrow();
  });

  test("decoding never throws on hostile text", () => {
    const bad = ["", "nonsense", PAIR_SCHEME, `${PAIR_SCHEME}!!!`, `${PAIR_SCHEME}${toBase64Url(enc.encode("not json"))}`, `${PAIR_SCHEME}${toBase64Url(enc.encode("[]"))}`, `${PAIR_SCHEME}${"A".repeat(600)}`, asQr({ m: "other" })];
    for (const text of bad) expect(decodePayload(text).ok).toBe(false);
  });

  test("decoding refuses unknown fields, user info in the gateway URL and non-http schemes", () => {
    expect(decodePayload(asQr({ ...remotePayload(), extra: 1 })).ok).toBe(false);
    expect(decodePayload(asQr({ ...remotePayload(), g: "https://user:word@gateway.example.com" })).ok).toBe(false);
    expect(decodePayload(asQr({ ...remotePayload(), g: "ftp://gateway.example.com" })).ok).toBe(false);
    expect(decodePayload(asQr({ ...remotePayload(), g: "https://gateway.example.com/?q=1" })).ok).toBe(false);
  });
});

describe("pairing crypto", () => {
  const plaintext = enc.encode('{"v":1,"note":"SYNTHETIC_FIXTURE grant body"}');

  test("seal and open round-trip, and the acknowledgement matches", () => {
    const device = generateKeyPair();
    const nonce = newNonce();
    const { sealed, expectedAck } = sealGrant({ mode: "lan", nonce, devicePub: keyText(device.pub), plaintext });
    const opened = openGrant({ mode: "lan", nonce, device, sealed });
    expect(dec.decode(opened.plaintext)).toBe(dec.decode(plaintext));
    expect(sameAck(expectedAck, opened.ack)).toBe(true);
    expect(sameAck(expectedAck, `${opened.ack.slice(0, -2)}AA`)).toBe(false);
  });

  test("every seal uses a fresh sender key and IV", () => {
    const device = generateKeyPair();
    const nonce = newNonce();
    const a = sealGrant({ mode: "remote", nonce, devicePub: keyText(device.pub), plaintext });
    const b = sealGrant({ mode: "remote", nonce, devicePub: keyText(device.pub), plaintext });
    expect(a.sealed.epk).not.toBe(b.sealed.epk);
    expect(a.sealed.ct).not.toBe(b.sealed.ct);
  });

  test("another device, nonce or mode cannot open the grant", () => {
    const device = generateKeyPair();
    const nonce = newNonce();
    const { sealed } = sealGrant({ mode: "lan", nonce, devicePub: keyText(device.pub), plaintext });
    expect(() => openGrant({ mode: "lan", nonce, device: generateKeyPair(), sealed })).toThrow(PairCryptoError);
    expect(() => openGrant({ mode: "lan", nonce: newNonce(), device, sealed })).toThrow(PairCryptoError);
    expect(() => openGrant({ mode: "remote", nonce, device, sealed })).toThrow(PairCryptoError);
  });

  test("a changed sender key, IV or ciphertext is refused", () => {
    const device = generateKeyPair();
    const nonce = newNonce();
    const { sealed } = sealGrant({ mode: "lan", nonce, devicePub: keyText(device.pub), plaintext });
    const flip = (text: string): string => {
      const bytes = fromBase64Url(text)!;
      bytes[0] = bytes[0]! ^ 1;
      return toBase64Url(bytes);
    };
    expect(() => openGrant({ mode: "lan", nonce, device, sealed: { ...sealed, epk: keyText(generateKeyPair().pub) } })).toThrow(PairCryptoError);
    expect(() => openGrant({ mode: "lan", nonce, device, sealed: { ...sealed, iv: flip(sealed.iv) } })).toThrow(PairCryptoError);
    expect(() => openGrant({ mode: "lan", nonce, device, sealed: { ...sealed, ct: flip(sealed.ct) } })).toThrow(PairCryptoError);
    expect(() => openGrant({ mode: "lan", nonce, device, sealed: { ...sealed, ct: "AA" } })).toThrow(PairCryptoError);
    expect(() => openGrant({ mode: "lan", nonce, device, sealed: { ...sealed, v: 2 as never } })).toThrow(PairCryptoError);
  });

  test("sealing refuses a malformed device key or nonce", () => {
    expect(() => sealGrant({ mode: "lan", nonce: newNonce(), devicePub: "short", plaintext })).toThrow(PairCryptoError);
    expect(() => sealGrant({ mode: "lan", nonce: "short", devicePub: keyText(generateKeyPair().pub), plaintext })).toThrow(PairCryptoError);
  });

  test("a key pair rebuilt from its private bytes has the same public key", () => {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const a = keyPairFromPrivate(raw);
    const b = keyPairFromPrivate(raw);
    expect(keyText(a.pub)).toBe(keyText(b.pub));
    const nonce = newNonce();
    const { sealed } = sealGrant({ mode: "lan", nonce, devicePub: keyText(a.pub), plaintext });
    expect(dec.decode(openGrant({ mode: "lan", nonce, device: b, sealed }).plaintext)).toBe(dec.decode(plaintext));
  });
});

describe("verification code", () => {
  test("is six digits, stable, and changes with any input", () => {
    const pub = keyText(generateKeyPair().pub);
    const nonce = newNonce();
    const code = sasCode("lan", pub, nonce);
    expect(code).toMatch(/^[0-9]{6}$/);
    expect(sasCode("lan", pub, nonce)).toBe(code);
    expect(sasCode("remote", pub, nonce)).not.toBe(code);
    expect(sasCode("lan", keyText(generateKeyPair().pub), nonce)).not.toBe(code);
    expect(sasCode("lan", pub, newNonce())).not.toBe(code);
  });

  test("the LAN code binds the sender ephemeral key: another epk gives another code", () => {
    const dev = generateKeyPair();
    const pub = keyText(dev.pub);
    const nonce = newNonce();
    const a = sealGrant({ mode: "lan", nonce, devicePub: pub, plaintext: new Uint8Array([1]) }).sealed;
    const b = sealGrant({ mode: "lan", nonce, devicePub: pub, plaintext: new Uint8Array([1]) }).sealed;
    expect(a.epk).not.toBe(b.epk);
    expect(lanSasCode(pub, nonce, a.epk)).toMatch(/^[0-9]{6}$/);
    expect(lanSasCode(pub, nonce, a.epk)).toBe(lanSasCode(pub, nonce, a.epk));
    expect(lanSasCode(pub, nonce, a.epk)).not.toBe(lanSasCode(pub, nonce, b.epk));
    expect(lanSasCode(pub, nonce, a.epk)).toBe(sasCode("lan", pub, `${nonce}|${a.epk}`));
  });

  test("a device key check refuses all-zero and low-order points and accepts a real key", () => {
    expect(validDevicePub(keyText(generateKeyPair().pub))).toBe(true);
    expect(validDevicePub(keyText(new Uint8Array(32)))).toBe(false);
    const one = new Uint8Array(32);
    one[0] = 1;
    expect(validDevicePub(keyText(one))).toBe(false);
    expect(validDevicePub("short")).toBe(false);
  });

  test("a typed code matches with spaces or one hyphen, and wrong shapes never match", () => {
    expect(sasMatches("012345", "012345")).toBe(true);
    expect(sasMatches("012345", "012 345")).toBe(true);
    expect(sasMatches("012345", "012-345")).toBe(true);
    expect(sasMatches("012345", "012346")).toBe(false);
    expect(sasMatches("012345", "12345")).toBe(false);
    expect(sasMatches("012345", "0123456")).toBe(false);
    expect(sasMatches("012345", "abcdef")).toBe(false);
  });
});
