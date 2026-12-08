import { afterEach, describe, expect, test } from "bun:test";
import { assertSecureUrl } from "../../apps/web/src/lib/secure-url.ts";

describe("assertSecureUrl", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  test("rejects ws:// and http:// URLs when location.protocol is https:", () => {
    (globalThis as { window?: unknown }).window = { location: { protocol: "https:" } };
    expect(() => assertSecureUrl("ws://example.com/realtime", "voice socket")).toThrow(/Refused insecure ws:/);
    expect(() => assertSecureUrl("http://example.com/api/voice", "API request")).toThrow(/Refused insecure http:/);
    expect(() => assertSecureUrl("WS://example.com/realtime", "voice socket")).toThrow(/Refused insecure ws:/);
    expect(() => assertSecureUrl("HTTP://example.com/api/voice", "API request")).toThrow(/Refused insecure http:/);
  });

  test("allows wss://, https://, and relative URLs when location.protocol is https:", () => {
    (globalThis as { window?: unknown }).window = { location: { protocol: "https:" } };
    expect(assertSecureUrl("wss://example.com/realtime", "voice socket")).toBe("wss://example.com/realtime");
    expect(assertSecureUrl("https://example.com/api/voice", "API request")).toBe("https://example.com/api/voice");
    expect(assertSecureUrl("/api/status", "API request")).toBe("/api/status");
    expect(assertSecureUrl("//example.com/api/status", "API request")).toBe("//example.com/api/status");
  });

  test("allows ws:// and http:// on local http://127.0.0.1", () => {
    (globalThis as { window?: unknown }).window = { location: { protocol: "http:" } };
    expect(assertSecureUrl("ws://127.0.0.1:47129/realtime", "voice socket")).toBe("ws://127.0.0.1:47129/realtime");
    expect(assertSecureUrl("http://127.0.0.1:47129/api/status", "API request")).toBe("http://127.0.0.1:47129/api/status");
  });
});
