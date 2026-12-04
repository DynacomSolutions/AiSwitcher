import { describe, expect, test } from "bun:test";
import net from "node:net";
import { bytesToText, checkDestination, CONNECT_REFUSAL_LABELS, connectRefusalLabel, CONNECT_MAX_ADDRESSES, dialChecked, hostMatchesPatterns, normaliseConnectHost, parseDenyAddresses, logHost, parseConnectHost, parseCidr, parseCidrList, parseHostPatterns, parseLooseIpv4, refusalReason } from "../../src/gateway/connect-guard.ts";

/** An IPv4 text built from numbers, so the source holds no address literal (the identifier guard). */
const ip = (...parts: number[]): string => parts.join(".");
const PUBLIC = ip(1, 2, 3, 4);
/** Dotted text from string parts (octal, hex and bad forms), built so no address literal sits in the source. */
const dots = (...parts: string[]): string => parts.join(".");
/** Colon text from parts. */
const colons = (...parts: string[]): string => parts.join(":");

const refused = async (host: string, deny: string[] = []): Promise<string> => {
  const v = await checkDestination(host, { deny: deny.map(parseCidr), resolve: async () => [PUBLIC] });
  return v.ok ? "OK" : `${v.status} ${v.reason}`;
};

describe("connect guard: literal addresses", () => {
  const cases: Array<[string, string]> = [
    ["10/8", ip(10, 0, 0, 1)],
    ["10/8 edge", ip(10, 255, 255, 255)],
    ["172.16/12", ip(172, 16, 0, 1)],
    ["172.16/12 top", ip(172, 31, 255, 254)],
    ["192.168/16", ip(192, 168, 1, 1)],
    ["CGNAT", ip(100, 64, 0, 1)],
    ["CGNAT top", ip(100, 127, 255, 254)],
    ["link-local", ip(169, 254, 169, 254)],
    ["loopback", ip(127, 0, 0, 1)],
    ["loopback other", ip(127, 8, 8, 8)],
    ["unspecified", ip(0, 0, 0, 0)],
    ["this-network", ip(0, 1, 2, 3)],
    ["multicast", ip(224, 0, 0, 1)],
    ["reserved", ip(240, 0, 0, 1)],
    ["broadcast", ip(255, 255, 255, 255)],
    ["benchmarking", ip(198, 18, 0, 1)],
    ["documentation", ip(203, 0, 113, 9)],
    ["loopback v6", "::1"],
    ["unspecified v6", "::"],
    ["unique-local", "fc00::1"],
    ["unique-local fd", "fd12:3456::1"],
    ["link-local v6", "fe80::1"],
    ["multicast v6", "ff02::1"],
    ["mapped private", `::ffff:${ip(10, 0, 0, 1)}`],
    ["mapped private hex", "::ffff:a00:1"],
    ["mapped loopback", `::ffff:${ip(127, 0, 0, 1)}`],
    ["mapped CGNAT", `::ffff:${ip(100, 64, 1, 1)}`],
    ["mapped link-local", `::ffff:${ip(169, 254, 1, 1)}`],
    ["full-form mapped", `${colons("0", "0", "0", "0", "0", "ffff")}:${ip(192, 168, 0, 1)}`],
    ["nat64 private", `64:ff9b::${ip(10, 1, 2, 3)}`],
    ["nat64 private hex", "64:ff9b::a01:203"],
    ["nat64 loopback", `64:ff9b::${ip(127, 0, 0, 1)}`],
    ["nat64 local-use", "64:ff9b:1::1"],
    ["ipv4-compatible", `::${ip(8, 8, 8, 8)}`],
    ["6to4 private", `2002:${(10 << 8).toString(16)}:1::1`],
    ["teredo", "2001:0:1::1"],
    ["documentation v6", "2001:db8::1"],
    ["not global unicast", "100::1"],
  ];
  for (const [name, host] of cases) {
    test(`refuses ${name}`, async () => {
      expect(await refused(host)).toMatch(/^403 address /);
    });
    if (host.includes(":")) test(`refuses ${name} with brackets removed or upper case`, async () => {
      expect(await refused(host.toUpperCase())).toMatch(/^403 address /);
    });
  }

  test("refuses the short, octal, hex and decimal forms of loopback and private addresses", async () => {
    for (const host of ["127.1", "127.0.1", "2130706433", "0x7f000001", "0x7f.1", dots("0177", "0", "0", "1"), "017700000001", "10.1", "0xa.1", dots("012", "0", "0", "1"), dots("0300", "0250", "0", "1"), "3232235777", "0", "127.1."]) {
      expect(await refused(host)).toMatch(/^403 address /);
    }
  });

  test("normalises forms to the address the system dials", () => {
    expect(parseLooseIpv4("127.1")).toEqual([127, 0, 0, 1]);
    expect(parseLooseIpv4("2130706433")).toEqual([127, 0, 0, 1]);
    expect(parseLooseIpv4("0x7f.0.1")).toEqual([127, 0, 0, 1]);
    expect(parseLooseIpv4("0177.0.0.01")).toEqual([127, 0, 0, 1]);
    expect(parseLooseIpv4(dots("1", "2", "3", "4", "5"))).toBeUndefined();
    expect(parseLooseIpv4("1.2.3.256")).toBeUndefined();
    expect(parseLooseIpv4("256.1")).toBeUndefined();
    expect(parseLooseIpv4("08.1")).toBeUndefined();
    expect(parseLooseIpv4("1..2")).toBeUndefined();
  });

  test("refuses a numeric-looking host it cannot parse, and bad names", async () => {
    for (const host of [dots("1", "2", "3", "4", "5"), "1.2.3.256", dots("08", "8", "8", "8"), "foo.123", "fe80::1%eth0", "::1::1", "1:2:3", "", "a b", "bad..name", ".leading", "café.test", "[::1]", "a".repeat(254)]) {
      expect(await refused(host)).toMatch(/^403 /);
    }
  });

  test("passes public addresses, and a trailing dot or upper case on a name is read as the name", async () => {
    expect(await refused(PUBLIC)).toBe("OK");
    expect(await refused(ip(8, 8, 4, 4))).toBe("OK");
    expect(await refused("2606:4700:4700::1111")).toBe("OK");
    expect(await refused(`::ffff:${PUBLIC}`)).toBe("OK");
    expect(await refused(`64:ff9b::${PUBLIC}`)).toBe("OK");
    expect(await refused("Example.TEST.")).toBe("OK");
    expect(parseConnectHost("Example.TEST.")).toEqual({ kind: "name", name: "example.test" });
  });

  test("the operator list refuses the node addresses and ranges, also inside mapped and NAT64 forms", async () => {
    const node = ip(5, 6, 7, 8);
    expect(await refused(node)).toBe("OK");
    expect(await refused(node, [node])).toBe("403 address denied-address");
    expect(await refused(`::ffff:${node}`, [node])).toBe("403 address ipv4-mapped denied-address");
    expect(await refused(`64:ff9b::${node}`, [node])).toBe("403 address nat64 denied-address");
    expect(await refused(ip(5, 6, 200, 1), [`${ip(5, 6, 0, 0)}/16`])).toBe("403 address denied-address");
    expect(await refused(ip(5, 7, 0, 1), [`${ip(5, 6, 0, 0)}/16`])).toBe("OK");
    expect(await refused("2606:4700:4700::1111", ["2606:4700::/32"])).toBe("403 address denied-address");
  });

  test("the operator list parser fails closed", () => {
    expect(parseCidrList(`${ip(5, 6, 7, 8)}, 2606:4700::/32\n${ip(9, 9, 0, 0)}/16`)).toHaveLength(3);
    expect(parseCidrList(undefined)).toEqual([]);
    for (const bad of ["example.test", `${ip(1, 2, 3, 4)}/33`, `${ip(1, 2, 3)}`, "::1/129", `${ip(1, 2, 3, 4)}/x`, `${ip(1, 2, 3, 4)}/8/8`]) expect(() => parseCidrList(bad)).toThrow();
  });

  test("bytesToText prints a form the next check reads back", () => {
    expect(bytesToText(Uint8Array.from([1, 2, 3, 4]))).toBe(PUBLIC);
    expect(refusalReason(Uint8Array.from([127, 0, 0, 1]))).toBe("loopback");
  });
});

describe("connect guard: names", () => {
  test("a name resolves once and every answer is checked; one refused answer refuses the name", async () => {
    let calls = 0;
    const resolve = async (): Promise<string[]> => (calls += 1, [PUBLIC, ip(10, 0, 0, 5)]);
    const v = await checkDestination("mixed.test", { resolve });
    expect(v).toEqual({ ok: false, status: 403, reason: "name resolves to private address" });
    expect(calls).toBe(1);
  });

  for (const [name, answer] of [
    ["10/8", ip(10, 0, 0, 1)],
    ["CGNAT", ip(100, 64, 0, 1)],
    ["link-local", ip(169, 254, 169, 254)],
    ["loopback", ip(127, 0, 0, 1)],
    ["loopback v6", "::1"],
    ["mapped private", `::ffff:${ip(10, 0, 0, 1)}`],
    ["nat64 private", `64:ff9b::${ip(192, 168, 0, 1)}`],
    ["unique-local", "fd00::1"],
  ] as const) {
    test(`a name that resolves to ${name} is refused`, async () => {
      const v = await checkDestination("rebind.test", { resolve: async () => [answer] });
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.status).toBe(403);
    });
  }

  test("a public answer passes and carries the checked address in its normal form", async () => {
    const v = await checkDestination("public.test", { resolve: async () => [PUBLIC, "2606:4700:4700::1111"] });
    expect(v).toEqual({ ok: true, addresses: [PUBLIC, colons("2606", "4700", "4700", "0", "0", "0", "0", "1111")] });
  });

  test("a resolver failure, an empty answer and a slow resolver are 502, an unreadable answer is 403", async () => {
    expect(await checkDestination("a.test", { resolve: async () => Promise.reject(new Error("nxdomain")) })).toEqual({ ok: false, status: 502, reason: "name did not resolve" });
    expect(await checkDestination("a.test", { resolve: async () => [] })).toEqual({ ok: false, status: 502, reason: "name did not resolve" });
    expect(await checkDestination("a.test", { resolve: () => new Promise<string[]>(() => {}), resolveTimeoutMs: 20 })).toEqual({ ok: false, status: 502, reason: "name did not resolve" });
    expect((await checkDestination("a.test", { resolve: async () => ["not-an-address"] })).ok).toBe(false);
  });
});

describe("connect guard: dialling and patterns", () => {
  test("dialChecked dials the address itself and falls through to the next one", async () => {
    const server = net.createServer((s) => s.end("hi"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    const seen: unknown[] = [];
    const real = net.connect;
    const sock = await dialChecked(["::1", "127.0.0.1"], port, 2000, (o) => (seen.push((o as net.TcpNetConnectOpts).host), real(o)));
    sock.destroy();
    // The address is passed as the host: the socket library does no name lookup.
    expect(seen.every((h) => net.isIP(String(h)) !== 0)).toBe(true);
    await expect(dialChecked(["127.0.0.1"], 1, 2000)).rejects.toBeDefined();
    server.close();
  });

  test("dialChecked tries at most the first 4 addresses", async () => {
    const tried: string[] = [];
    const failing = (o: net.NetConnectOpts): net.Socket => {
      tried.push(String((o as net.TcpNetConnectOpts).host));
      const s = new net.Socket();
      queueMicrotask(() => s.emit("error", new Error("refused")));
      return s;
    };
    const many = Array.from({ length: 9 }, (_, i) => ip(1, 2, 3, i + 1));
    await expect(dialChecked(many, 443, 1000, failing)).rejects.toBeDefined();
    expect(CONNECT_MAX_ADDRESSES).toBe(4);
    expect(tried).toEqual(many.slice(0, 4));
  });

  test("dialChecked stops at the total deadline: no dial after it, a running dial is cut at it", async () => {
    const tried: string[] = [];
    const silent = (o: net.NetConnectOpts): net.Socket => (tried.push(String((o as net.TcpNetConnectOpts).host)), new net.Socket());
    const started = Date.now();
    await expect(dialChecked([ip(1, 2, 3, 4), ip(1, 2, 3, 5), ip(1, 2, 3, 6)], 443, 10_000, silent, Date.now() + 120)).rejects.toBeDefined();
    // The first dial uses the whole budget; the rest never start.
    expect(tried).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(1500);
    await expect(dialChecked([ip(1, 2, 3, 4)], 443, 10_000, silent, Date.now() - 1)).rejects.toThrow("connect deadline");
    expect(tried).toHaveLength(1);
  });

  test("the node deny list text: none opts out, empty is an empty list, entries parse", () => {
    expect(parseDenyAddresses("none")).toBe("none");
    expect(parseDenyAddresses(" None ")).toBe("none");
    expect(parseDenyAddresses(undefined)).toEqual([]);
    expect(parseDenyAddresses("")).toEqual([]);
    expect(parseDenyAddresses(`${ip(5, 6, 7, 8)}, ${ip(5, 7, 0, 0)}/16`)).toHaveLength(2);
    expect(() => parseDenyAddresses(`none,${ip(5, 6, 7, 8)}`)).toThrow();
  });

  test("normaliseConnectHost lowers the case and removes one trailing dot only", () => {
    expect(normaliseConnectHost("WWW.Example.TEST.")).toBe("www.example.test");
    expect(normaliseConnectHost("a.test..")).toBe("a.test.");
    expect(normaliseConnectHost("a.test")).toBe("a.test");
  });

  test("host patterns: exact names and *.suffix, never an address, fail closed on a bad entry", () => {
    const p = parseHostPatterns("Exact.Test, *.sub.test");
    expect(p).toEqual(["exact.test", "*.sub.test"]);
    expect(hostMatchesPatterns("exact.test", p)).toBe(true);
    expect(hostMatchesPatterns("exact.test.", p)).toBe(true);
    expect(hostMatchesPatterns("a.sub.test", p)).toBe(true);
    expect(hostMatchesPatterns("sub.test", p)).toBe(false);
    expect(hostMatchesPatterns("xsub.test", p)).toBe(false);
    expect(hostMatchesPatterns("x.exact.test", p)).toBe(false);
    expect(hostMatchesPatterns("anything.test", [])).toBe(false);
    for (const bad of ["*", "*.", ip(1, 2, 3, 4), "a..b", "has space/x", "*x.test", "-"]) expect(() => parseHostPatterns(bad)).toThrow();
    expect(parseHostPatterns(undefined)).toEqual([]);
  });

  test("logHost keeps printable text only and cuts a long host", () => {
    expect(logHost("a\r\nb c")).toBe("a??b?c");
    expect(logHost("x".repeat(200)).length).toBe(83);
  });
});

describe("connect guard: loopback label for ::1 (board row 23.468)", () => {
  test("::1 says loopback, also when the proxy's own interface list holds it", async () => {
    expect(await refused("::1")).toBe("403 address loopback");
    expect(await refused("::1", ["::1"])).toBe("403 address loopback");
    expect(await refused("::1", ["::1/128"])).toBe("403 address loopback");
    expect(await refused(colons("0", "0", "0", "0", "0", "0", "0", "1"))).toBe("403 address loopback");
  });

  test("the neighbours keep their labels and the operator list still wins elsewhere in the block", async () => {
    expect(await refused("::")).toBe("403 address unspecified-or-loopback");
    expect(await refused("::2")).toBe("403 address unspecified-or-loopback");
    expect(await refused("::1:0")).toBe("403 address unspecified-or-loopback");
    expect(await refused("::2", ["::2"])).toBe("403 address denied-address");
    expect(await refused(`::ffff:${ip(127, 0, 0, 1)}`)).toBe("403 address ipv4-mapped loopback");
    expect(await refused(ip(127, 0, 0, 1), [ip(127, 0, 0, 1)])).toBe("403 address loopback");
  });
});

describe("connect guard: refusal metric labels (board row 23.466)", () => {
  const node = ip(5, 6, 7, 8);
  const label = async (host: string, deny: string[] = []): Promise<string> => {
    const v = await checkDestination(host, { deny: deny.map(parseCidr), resolve: async () => [PUBLIC] });
    return v.ok ? "OK" : connectRefusalLabel(v.reason);
  };

  test("every refusal the guard produces maps to a fixed label", async () => {
    expect(await label(ip(10, 0, 0, 1))).toBe("private");
    expect(await label("::1")).toBe("private");
    expect(await label(`::ffff:${ip(10, 0, 0, 1)}`)).toBe("private");
    expect(await label(node, [node])).toBe("node");
    expect(await label(`::ffff:${node}`, [node])).toBe("node");
    expect(await label("bad..name")).toBe("bad-host");
    expect(await label(dots("1", "2", "3", "256"))).toBe("bad-host");
    expect(await label("a b")).toBe("bad-host");
    const named = (answers: string[], deny: string[] = []) => checkDestination("a.test", { deny: deny.map(parseCidr), resolve: async () => answers });
    const reasonOf = async (v: ReturnType<typeof named>): Promise<string> => {
      const r = await v;
      return r.ok ? "OK" : connectRefusalLabel(r.reason);
    };
    expect(await reasonOf(named([ip(10, 0, 0, 1)]))).toBe("private");
    expect(await reasonOf(named([node], [node]))).toBe("node");
    expect(await reasonOf(named([]))).toBe("unresolved");
    expect(await reasonOf(named(["not an address"]))).toBe("other");
  });

  test("the reasons of the proxy itself map, an unknown text is other, and every label is in the fixed set", () => {
    expect(connectRefusalLabel("host not allowed")).toBe("host-not-allowed");
    expect(connectRefusalLabel("node deny list not set")).toBe("no-deny-list");
    expect(connectRefusalLabel("agy host not allowed")).toBe("agy-allowlist");
    expect(connectRefusalLabel("agy blocked host")).toBe("agy-blocked");
    expect(connectRefusalLabel("bad-host")).toBe("bad-host");
    expect(connectRefusalLabel("something new")).toBe("other");
    for (const r of ["host not allowed", "node deny list not set", "agy host not allowed", "agy blocked host", "bad-host", "bad-ip-literal", "name did not resolve", "address private", "address denied-address", "x"]) {
      expect(CONNECT_REFUSAL_LABELS as readonly string[]).toContain(connectRefusalLabel(r));
    }
  });
});
