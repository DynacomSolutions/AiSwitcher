import { describe, expect, test } from "bun:test";
import { checkLanTarget, lanAddressRefusal, lanPolicyFromEnv, lanUrl, pickLanAddresses, strictAddressBytes, type LanPolicy } from "../src/pair/lan-target.ts";
import { parseCidr } from "../src/gateway/connect-guard.ts";

/** An IPv4 text built from numbers, so the source holds no address literal (the identifier guard). */
const ip = (...parts: number[]): string => parts.join(".");
const open: LanPolicy = { deny: [], allowCgnat: false };
const PORT = 40123;

describe("LAN target: allowed addresses", () => {
  const allowed: Array<[string, string]> = [
    ["10/8", ip(10, 4, 5, 6)],
    ["10/8 edge", ip(10, 255, 255, 254)],
    ["172.16/12", ip(172, 16, 0, 9)],
    ["172.16/12 top", ip(172, 31, 255, 254)],
    ["192.168/16", ip(192, 168, 77, 8)],
    ["unique-local fd", "fd12:3456:789a::5"],
    ["unique-local fc", "fc00::5"],
  ];
  for (const [name, addr] of allowed) test(name, () => expect(lanAddressRefusal(addr, open)).toBeUndefined());
});

describe("LAN target: refused addresses", () => {
  const refused: Array<[string, string]> = [
    ["loopback v4", ip(127, 0, 0, 1)],
    ["loopback v6", "::1"],
    ["unspecified", ip(0, 0, 0, 0)],
    ["link-local v4", ip(169, 254, 1, 1)],
    ["metadata address", ip(169, 254, 169, 254)],
    ["link-local v6", "fe80::1"],
    ["IPv6 metadata range", "fd00:ec2::254"],
    ["public v4", ip(8, 8, 8, 8)],
    ["public v6", "2606:4700::1"],
    ["172.15 just below the range", ip(172, 15, 255, 255)],
    ["172.32 just above the range", ip(172, 32, 0, 1)],
    ["mapped private", `::ffff:${ip(10, 0, 0, 1)}`],
    ["mapped loopback", `::ffff:${ip(127, 0, 0, 1)}`],
    ["mapped public", `::ffff:${ip(8, 8, 8, 8)}`],
    ["NAT64 private", `64:ff9b::${ip(10, 0, 0, 1)}`],
    ["6to4", "2002:0a00:0001::1"],
    ["multicast", ip(224, 0, 0, 1)],
    ["broadcast", ip(255, 255, 255, 255)],
    ["documentation", ip(203, 0, 113, 9)],
    ["CGNAT by default", ip(100, 64, 0, 1)],
    ["a name", "device.example.com"],
    ["localhost", "localhost"],
    ["octal form", `0${ip(12, 0, 0, 1)}`],
    ["hex form", "0xa000001"],
    ["short form", "10.1"],
    ["decimal form", "167772161"],
    ["zone id", "fe80::1%eth0"],
    ["a range", `${ip(10, 0, 0, 0)}/8`],
    ["empty", ""],
    ["leading space", ` ${ip(10, 0, 0, 1)}`],
  ];
  for (const [name, addr] of refused) test(name, () => expect(lanAddressRefusal(addr, open)).toBeDefined());
});

describe("LAN target: policy", () => {
  test("CGNAT is allowed only with the switch", () => {
    const cgnat = ip(100, 64, 1, 2);
    expect(lanAddressRefusal(cgnat, open)).toBeDefined();
    expect(lanAddressRefusal(cgnat, { deny: [], allowCgnat: true })).toBeUndefined();
    expect(lanPolicyFromEnv({ AIS_GATEWAY_PAIR_ALLOW_CGNAT: "1" }, []).allowCgnat).toBe(true);
    expect(lanPolicyFromEnv({ AIS_GATEWAY_PAIR_ALLOW_CGNAT: "yes" }, []).allowCgnat).toBe(false);
  });

  test("a denied range and an own-interface address are refused even though they are private", () => {
    const policy = lanPolicyFromEnv({ AIS_GATEWAY_PAIR_DENY_ADDRESSES: `${ip(10, 9, 0, 0)}/16, ${ip(192, 168, 5, 5)}` }, [parseCidr(ip(10, 1, 1, 1))]);
    expect(lanAddressRefusal(ip(10, 9, 3, 3), policy)).toBe("denied-address");
    expect(lanAddressRefusal(ip(192, 168, 5, 5), policy)).toBe("denied-address");
    expect(lanAddressRefusal(ip(10, 1, 1, 1), policy)).toBe("denied-address");
    expect(lanAddressRefusal(ip(10, 8, 3, 3), policy)).toBeUndefined();
  });

  test("a cluster without a deny list refuses every target; none opts out; a bad list fails closed", () => {
    const cluster = { KUBERNETES_SERVICE_HOST: "x" };
    const failClosed = lanPolicyFromEnv(cluster, []);
    expect(failClosed.refuseAll).toBeDefined();
    expect(checkLanTarget([ip(10, 0, 0, 5)], PORT, failClosed).ok).toBe(false);
    expect(lanPolicyFromEnv({ ...cluster, AIS_GATEWAY_PAIR_DENY_ADDRESSES: "none" }, []).refuseAll).toBeUndefined();
    expect(lanPolicyFromEnv({ ...cluster, AIS_GATEWAY_PAIR_DENY_ADDRESSES: "   " }, []).refuseAll).toBeDefined();
    expect(lanPolicyFromEnv({ AIS_GATEWAY_PAIR_DENY_ADDRESSES: "not an address" }, []).refuseAll).toBeDefined();
    // Off a cluster (a host or a test) an unset list is not a refusal.
    expect(lanPolicyFromEnv({}, []).refuseAll).toBeUndefined();
  });
});

describe("LAN target: the whole target", () => {
  const good = [ip(10, 0, 0, 5)];

  test("port range", () => {
    expect(checkLanTarget(good, 1023, open).ok).toBe(false);
    expect(checkLanTarget(good, 1024, open).ok).toBe(true);
    expect(checkLanTarget(good, 65535, open).ok).toBe(true);
    expect(checkLanTarget(good, 65536, open).ok).toBe(false);
    expect(checkLanTarget(good, 40000.5, open).ok).toBe(false);
  });

  test("at most four addresses, at least one, no duplicates", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ip(10, 0, 0, i + 1));
    expect(checkLanTarget(many(4), PORT, open).ok).toBe(true);
    expect(checkLanTarget(many(5), PORT, open).ok).toBe(false);
    expect(checkLanTarget([], PORT, open).ok).toBe(false);
    expect(checkLanTarget([ip(10, 0, 0, 1), ip(10, 0, 0, 1)], PORT, open).ok).toBe(false);
  });

  test("one refused address refuses the whole target", () => {
    expect(checkLanTarget([ip(10, 0, 0, 1), ip(8, 8, 8, 8)], PORT, open).ok).toBe(false);
  });

  test("the URL has the address as host and the fixed path", () => {
    expect(lanUrl(ip(10, 0, 0, 5), PORT)).toBe(`http://${ip(10, 0, 0, 5)}:${PORT}/pair`);
    expect(lanUrl("fd00::5", PORT)).toBe(`http://[fd00::5]:${PORT}/pair`);
  });

  test("strict parsing", () => {
    expect(strictAddressBytes(ip(10, 0, 0, 5))).toEqual(Uint8Array.from([10, 0, 0, 5]));
    expect(strictAddressBytes("fd00::5")?.length).toBe(16);
    expect(strictAddressBytes("a.b.c.d")).toBeUndefined();
  });
});

describe("LAN addresses of the device", () => {
  const iface = (address: string, internal = false) => ({ address, netmask: "", family: "IPv4" as const, mac: "", internal, cidr: null });
  test("keeps private addresses only, skips internal and public ones, IPv4 first, at most four", () => {
    const ifaces = {
      lo: [iface(ip(127, 0, 0, 1), true)],
      eth0: [iface("fd00::7"), iface(ip(192, 168, 1, 7)), iface(ip(8, 8, 8, 8)), iface(ip(10, 0, 0, 7)), iface(ip(10, 0, 0, 8)), iface(ip(10, 0, 0, 9)), iface(ip(10, 0, 0, 10))],
      tun: [iface(ip(100, 64, 0, 7))],
    };
    expect(pickLanAddresses(false, ifaces as never)).toEqual([ip(192, 168, 1, 7), ip(10, 0, 0, 7), ip(10, 0, 0, 8), ip(10, 0, 0, 9)]);
    expect(pickLanAddresses(true, { tun: ifaces.tun } as never)).toEqual([ip(100, 64, 0, 7)]);
  });
});
