import net from "node:net";
import os from "node:os";
import { bytesToText, classifyAddress, inDenyList, localInterfaceRanges, parseCidr, parseCidrList, parseIpv6, type Cidr } from "../gateway/connect-guard.ts";
import { LAN_PORT_MAX, LAN_PORT_MIN, MAX_LAN_IPS } from "./payload.ts";

/**
 * The reverse-SSRF guard of the LAN push. The gateway dials an address that a QR code names, so the QR is untrusted input.
 * The rules, all of which must hold:
 * - Only a literal address, in strict dotted-decimal (IPv4) or strict IPv6 text. No name, no zone id, no loose form.
 * - Only RFC 1918 (10/8, 172.16/12, 192.168/16) or IPv6 unique-local (fc00::/7). Never loopback, link-local (the metadata
 *   address is link-local, and the IPv6 one fd00:ec2::/32 is refused by name), IPv4-mapped IPv6, NAT64, 6to4, multicast, documentation or any public address.
 * - Shared address space (RFC 6598, CGNAT) only when AIS_GATEWAY_PAIR_ALLOW_CGNAT=1.
 * - Never an address of this process's own interfaces, and never one in AIS_GATEWAY_PAIR_DENY_ADDRESSES (the cluster pod,
 *   service and node ranges). In a cluster (KUBERNETES_SERVICE_HOST set) an unset deny list refuses every target (fail closed);
 *   the single word `none` is the explicit opt-out.
 * - At most MAX_LAN_IPS addresses, one port of 1024 to 65535, and the fixed path LAN_PUSH_PATH.
 * The range tables are those of the CONNECT guard (src/gateway/connect-guard.ts); this module only adds the narrower policy.
 */

export const LAN_PUSH_PATH = "/pair";
export const PAIR_DENY_ENV = "AIS_GATEWAY_PAIR_DENY_ADDRESSES";
export const PAIR_CGNAT_ENV = "AIS_GATEWAY_PAIR_ALLOW_CGNAT";

/** The IPv6 metadata range of a cloud (inside fc00::/7): always refused, whatever the operator list holds. */
const METADATA_V6: readonly Cidr[] = [parseCidr("fd00:ec2::/32")];

export interface LanPolicy {
  /** Ranges never dialled: this process's own interfaces and the operator list. */
  deny: readonly Cidr[];
  allowCgnat: boolean;
  /** Set when every target must be refused (the deny list is missing in a cluster, or unreadable), with the reason. */
  refuseAll?: string;
}

export type LanTargetResult = { ok: true; ips: string[]; port: number } | { ok: false; reason: string };

export function lanPolicyFromEnv(env: Record<string, string | undefined> = process.env, local: readonly Cidr[] = localInterfaceRanges()): LanPolicy {
  const allowCgnat = env[PAIR_CGNAT_ENV]?.trim() === "1";
  const raw = env[PAIR_DENY_ENV];
  const inCluster = (env.KUBERNETES_SERVICE_HOST ?? "") !== "";
  const base = { allowCgnat };
  if (raw === undefined || raw.trim() === "") {
    if (inCluster) return { deny: local, ...base, refuseAll: `${PAIR_DENY_ENV} is not set` };
    return { deny: local, ...base };
  }
  if (raw.trim().toLowerCase() === "none") return { deny: local, ...base };
  try {
    return { deny: [...local, ...parseCidrList(raw)], ...base };
  } catch {
    return { deny: local, ...base, refuseAll: `${PAIR_DENY_ENV} is not readable` };
  }
}

/** The bytes of a strict literal address, or undefined. */
export function strictAddressBytes(text: string): Uint8Array | undefined {
  if (text.length === 0 || text.length > 45 || /[/%\s]/.test(text)) return undefined;
  if (net.isIPv4(text)) return Uint8Array.from(text.split(".").map(Number));
  return net.isIPv6(text) ? parseIpv6(text) : undefined;
}

/** Why one address may not be dialled, or undefined when it may. */
export function lanAddressRefusal(text: string, policy: LanPolicy): string | undefined {
  if (policy.refuseAll) return policy.refuseAll;
  const bytes = strictAddressBytes(text);
  if (!bytes) return "not a literal address";
  const verdict = classifyAddress(bytes);
  const allowed = verdict.class === "private" || verdict.class === "unique-local" || (verdict.class === "shared-address-space" && policy.allowCgnat);
  if (!allowed) return verdict.reason === undefined ? "public address" : verdict.reason;
  if (inDenyList(bytes, METADATA_V6)) return "metadata";
  // The range tables do not consult the operator list for a private address, so it is checked here.
  if (inDenyList(bytes, policy.deny)) return "denied-address";
  return undefined;
}

/** Checks the addresses and the port of one QR. Returns the addresses to dial (the checked texts, in order) or the first reason. */
export function checkLanTarget(ips: readonly string[], port: number, policy: LanPolicy): LanTargetResult {
  if (!Number.isInteger(port) || port < LAN_PORT_MIN || port > LAN_PORT_MAX) return { ok: false, reason: "port out of range" };
  if (ips.length < 1 || ips.length > MAX_LAN_IPS) return { ok: false, reason: `between 1 and ${MAX_LAN_IPS} addresses are allowed` };
  const seen = new Set<string>();
  for (const ip of ips) {
    const why = lanAddressRefusal(ip, policy);
    if (why) return { ok: false, reason: why };
    // The canonical text, so a duplicate in another spelling is still one address.
    const canonical = bytesToText(strictAddressBytes(ip)!);
    if (seen.has(canonical)) return { ok: false, reason: "duplicate address" };
    seen.add(canonical);
  }
  return { ok: true, ips: [...ips], port };
}

/** The URL of a checked target: the address is the host, so no lookup happens; IPv6 gets brackets. */
export function lanUrl(ip: string, port: number): string {
  return `http://${ip.includes(":") ? `[${ip}]` : ip}:${port}${LAN_PUSH_PATH}`;
}

type Ifaces = ReturnType<typeof os.networkInterfaces>;

/**
 * The addresses of this machine that a LAN pairing may name: not-internal interface addresses in the private ranges (and shared
 * address space only with AIS_GATEWAY_PAIR_ALLOW_CGNAT=1). The gateway deny list is the gateway's concern and not applied here.
 * At most MAX_LAN_IPS, IPv4 first.
 */
export function pickLanAddresses(allowCgnat: boolean, ifaces: Ifaces = os.networkInterfaces()): string[] {
  const v4: string[] = [];
  const v6: string[] = [];
  for (const list of Object.values(ifaces)) {
    for (const i of list ?? []) {
      if (i.internal) continue;
      const text = i.address.split("%")[0]!;
      if (lanAddressRefusal(text, { deny: [], allowCgnat }) !== undefined) continue;
      (net.isIPv4(text) ? v4 : v6).push(text);
    }
  }
  return [...v4, ...v6].slice(0, MAX_LAN_IPS);
}
