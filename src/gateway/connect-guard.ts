import dns from "node:dns";
import net from "node:net";
import os from "node:os";

/**
 * Hosts the Antigravity CLI may not reach through this proxy: for a CONNECT that carries its proxy user, the answer is
 * `502 Bad Gateway` and no tunnel. agy calls `GET www.googleapis.com/oauth2/v2/userinfo` once per session and sends its
 * bearer with it, which is the gateway app token in a pod; the call would hand that token to Google, and these general
 * Google hosts are not gateway routes. agy tolerates the 502 and continues. play.googleapis.com (telemetry with the same
 * bearer) and oauth2.googleapis.com are blocked for the same reason. Other clients are not touched.
 */
export const BLOCKED_CONNECT_HOSTS: ReadonlySet<string> = new Set(["www.googleapis.com", "play.googleapis.com", "oauth2.googleapis.com"]);

/**
 * The destination guard of the gateway CONNECT proxy (usage-proxy.ts).
 *
 * The proxy listens inside the cluster, so a plain tunnel to any address would make it an open forward proxy to the
 * private network, the node addresses and the metadata ranges. This module decides, for one CONNECT target, whether the
 * tunnel may open:
 * - A literal IP is normalised first (decimal, octal, hex and short forms such as `127.1` are read like `inet_aton`
 *   reads them, so the check sees the address the system would dial). A numeric-looking host that cannot be parsed is
 *   refused.
 * - A name is resolved ONCE. Every resolved address is checked, and a single refused address refuses the request. The
 *   caller dials the checked address itself, never the name, so a second lookup cannot return another answer (no DNS
 *   rebinding).
 * - Refused for every client: unspecified and "this network", loopback, private (RFC 1918), shared address space
 *   (RFC 6598), link-local, the documentation, benchmarking and protocol ranges, multicast, reserved and broadcast,
 *   IPv6 unique-local, link-local, multicast, documentation, Teredo and everything outside global unicast, and the
 *   forms that carry an IPv4 address (IPv4-mapped, IPv4-compatible, NAT64 and 6to4) when that address is refused.
 * - The operator adds the node public addresses (and any other range) with `denyAddresses`; the addresses of this
 *   process's own interfaces are always added. No address is written in this file.
 */

/** One range: `bytes` is 4 (IPv4) or 16 (IPv6) bytes long, `prefix` the number of leading bits. */
export interface Cidr {
  bytes: Uint8Array;
  prefix: number;
}

type Range = readonly [name: string, bytes: readonly number[], prefix: number];

/** IPv4 ranges that are never a public destination. Numbers, not text, so no address literal sits in the source. */
const V4_REFUSED: readonly Range[] = [
  ["this-network", [0, 0, 0, 0], 8],
  ["private", [10, 0, 0, 0], 8],
  ["shared-address-space", [100, 64, 0, 0], 10],
  ["loopback", [127, 0, 0, 0], 8],
  ["link-local", [169, 254, 0, 0], 16],
  ["private", [172, 16, 0, 0], 12],
  ["ietf-protocol", [192, 0, 0, 0], 24],
  ["documentation", [192, 0, 2, 0], 24],
  ["6to4-relay", [192, 88, 99, 0], 24],
  ["private", [192, 168, 0, 0], 16],
  ["benchmarking", [198, 18, 0, 0], 15],
  ["documentation", [198, 51, 100, 0], 24],
  ["documentation", [203, 0, 113, 0], 24],
  ["multicast", [224, 0, 0, 0], 4],
  ["reserved", [240, 0, 0, 0], 4],
];

/** Read like `inet_aton`: 1 to 4 parts, each decimal, `0x` hex or leading-zero octal; the last part fills the rest. Undefined when not valid. */
export function parseLooseIpv4(text: string): [number, number, number, number] | undefined {
  const parts = text.split(".");
  if (parts.length < 1 || parts.length > 4) return undefined;
  const values: number[] = [];
  for (const part of parts) {
    let v: number;
    if (/^0x[0-9a-f]+$/i.test(part)) v = Number.parseInt(part.slice(2), 16);
    else if (/^0[0-7]*$/.test(part) && part.length > 1) v = Number.parseInt(part, 8);
    else if (/^(0|[1-9][0-9]*)$/.test(part)) v = Number.parseInt(part, 10);
    else if (part === "0x") v = 0;
    else return undefined;
    if (!Number.isFinite(v)) return undefined;
    values.push(v);
  }
  const last = values.pop()!;
  if (values.some((v) => v > 255)) return undefined;
  const room = 256 ** (4 - values.length);
  if (last >= room) return undefined;
  const out = [0, 0, 0, 0];
  values.forEach((v, i) => (out[i] = v));
  for (let i = 3, rest = last; i >= values.length; i -= 1, rest = Math.floor(rest / 256)) out[i] = rest % 256;
  return out as [number, number, number, number];
}

/** Strict dotted decimal, as an IPv6 tail or a resolver answer carries it. */
function parseStrictIpv4(text: string): [number, number, number, number] | undefined {
  if (!/^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$/.test(text)) return undefined;
  const p = text.split(".").map(Number);
  return p.some((n) => n > 255) ? undefined : (p as [number, number, number, number]);
}

/** The 16 bytes of an IPv6 text, or undefined. Zone ids are not accepted. */
export function parseIpv6(text: string): Uint8Array | undefined {
  if (text.includes("%") || !net.isIPv6(text)) return undefined;
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const groupsOf = (s: string): string[] => (s === "" ? [] : s.split(":"));
  const head = groupsOf(halves[0]!);
  const tail = halves.length === 2 ? groupsOf(halves[1]!) : [];
  const words: number[] = [];
  const push = (g: string, isLast: boolean): boolean => {
    if (g.includes(".")) {
      if (!isLast) return false;
      const v4 = parseStrictIpv4(g);
      if (!v4) return false;
      words.push(v4[0] * 256 + v4[1], v4[2] * 256 + v4[3]);
      return true;
    }
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return false;
    words.push(Number.parseInt(g, 16));
    return true;
  };
  const left: number[] = [];
  const right: number[] = [];
  for (const [list, groups, lastIsEnd] of [[left, head, halves.length === 1], [right, tail, true]] as const) {
    words.length = 0;
    for (let i = 0; i < groups.length; i += 1) if (!push(groups[i]!, lastIsEnd && i === groups.length - 1)) return undefined;
    list.push(...words);
  }
  const fill = 8 - left.length - right.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return undefined;
  const all = [...left, ...Array.from({ length: halves.length === 2 ? fill : 0 }, () => 0), ...right];
  if (all.length !== 8) return undefined;
  const out = new Uint8Array(16);
  all.forEach((w, i) => {
    out[i * 2] = w >> 8;
    out[i * 2 + 1] = w & 255;
  });
  return out;
}

function prefixMatch(addr: ArrayLike<number>, base: ArrayLike<number>, prefix: number): boolean {
  if (base.length > addr.length) return false;
  let bits = prefix;
  for (let i = 0; i < addr.length && bits > 0; i += 1, bits -= 8) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if ((addr[i]! & mask) !== (base[i]! & mask)) return false;
  }
  return true;
}

/** Parses `a.b.c.d`, `a.b.c.d/n`, an IPv6 text or `ipv6/n` into a range. Throws on anything else (the operator list fails closed). */
export function parseCidr(text: string): Cidr {
  const [addr, len, ...extra] = text.trim().split("/");
  if (!addr || extra.length > 0 || (len !== undefined && !/^[0-9]{1,3}$/.test(len))) throw new Error(`not an address or range: ${JSON.stringify(text.slice(0, 60))}`);
  const v4 = parseStrictIpv4(addr);
  const bytes = v4 ? Uint8Array.from(v4) : parseIpv6(addr);
  if (!bytes) throw new Error(`not an address or range: ${JSON.stringify(text.slice(0, 60))}`);
  const prefix = len === undefined ? bytes.length * 8 : Number(len);
  if (prefix > bytes.length * 8) throw new Error(`prefix too long: ${JSON.stringify(text.slice(0, 60))}`);
  return { bytes, prefix };
}

/** The operator list: comma, space or newline separated. */
export function parseCidrList(text: string | undefined): Cidr[] {
  return (text ?? "").split(/[\s,]+/).filter(Boolean).map(parseCidr);
}

/** The operator deny list from its environment text: the single word `none` is the explicit opt-out, empty or unset is an empty list (the proxy then fails closed). */
export function parseDenyAddresses(text: string | undefined): Cidr[] | "none" {
  return (text ?? "").trim().toLowerCase() === "none" ? "none" : parseCidrList(text);
}

/** The addresses of this process's own interfaces, as single-address ranges. */
export function localInterfaceRanges(): Cidr[] {
  const out: Cidr[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list ?? []) {
      try {
        out.push(parseCidr(i.address.split("%")[0]!));
      } catch {
        // An address text this parser does not read is skipped; the range tables refuse the same space anyway.
      }
    }
  }
  return out;
}

export function inDenyList(addr: ArrayLike<number>, deny: readonly Cidr[]): boolean {
  return deny.some((d) => d.bytes.length === addr.length && prefixMatch(addr, d.bytes, d.prefix));
}

function classifyV4(b: ArrayLike<number>, deny: readonly Cidr[]): string | undefined {
  for (const [name, base, prefix] of V4_REFUSED) if (prefixMatch(b, base, prefix)) return name;
  if (inDenyList(b, deny)) return "denied-address";
  return undefined;
}

/** The coarse class of one address: the names the range tables use, `public` when no table refuses it, `other` for every other refusal. */
export type AddressClass = "public" | "private" | "unique-local" | "shared-address-space" | "loopback" | "link-local" | "other";

const NAMED_CLASSES: ReadonlySet<string> = new Set(["private", "unique-local", "shared-address-space", "loopback", "link-local"]);

/**
 * Classifies a parsed address (4 or 16 bytes). `reason` is why it may not be a CONNECT destination (undefined when it may);
 * `class` is the coarse class, so a caller with another policy (the LAN pairing target allows only `private` and `unique-local`)
 * reads the same tables instead of repeating them. A forwarded IPv4 form (mapped, NAT64, 6to4) is class `other` or `public`.
 */
export function classifyAddress(b: Uint8Array, deny: readonly Cidr[] = []): { reason: string | undefined; class: AddressClass } {
  const reason = rangeReason(b, deny);
  if (reason === undefined) return { reason, class: "public" };
  return { reason, class: NAMED_CLASSES.has(reason) ? (reason as AddressClass) : "other" };
}

/** Why a parsed address may not be a destination, or undefined when it may. `b` is 4 or 16 bytes. */
export function refusalReason(b: Uint8Array, deny: readonly Cidr[] = []): string | undefined {
  return classifyAddress(b, deny).reason;
}

function rangeReason(b: Uint8Array, deny: readonly Cidr[]): string | undefined {
  if (b.length === 4) return classifyV4(b, deny);
  const zeros = (n: number): boolean => b.subarray(0, n).every((x) => x === 0);
  // Loopback is named before the operator list: the proxy's own `::1` interface is in that list, and the label must still say loopback.
  if (zeros(15) && b[15] === 1) return "loopback";
  if (inDenyList(b, deny)) return "denied-address";
  // IPv4-mapped: judged by the embedded IPv4 address.
  if (zeros(10) && b[10] === 0xff && b[11] === 0xff) {
    const why = classifyV4(b.subarray(12), deny);
    return why ? `ipv4-mapped ${why}` : undefined;
  }
  // The rest of the "::/96" block: unspecified and the deprecated IPv4-compatible form.
  if (zeros(12)) return "unspecified-or-loopback";
  // NAT64 well-known prefix: judged by the embedded IPv4 address. The local-use NAT64 block is refused.
  if (prefixMatch(b, [0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], 96)) {
    const why = classifyV4(b.subarray(12), deny);
    return why ? `nat64 ${why}` : undefined;
  }
  if (prefixMatch(b, [0, 0x64, 0xff, 0x9b, 0, 1], 48)) return "nat64-local";
  if (b[0] === 0xfc || b[0] === 0xfd) return "unique-local";
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return "link-local";
  if (b[0] === 0xff) return "multicast";
  // 6to4: judged by the embedded IPv4 address.
  if (b[0] === 0x20 && b[1] === 0x02) {
    const why = classifyV4(b.subarray(2, 6), deny);
    return why ? `6to4 ${why}` : undefined;
  }
  // Global unicast only (2000::/3), minus the protocol-assignment block (Teredo and others) and the documentation blocks.
  if ((b[0]! & 0xe0) !== 0x20) return "not-global-unicast";
  if (prefixMatch(b, [0x20, 0x01, 0, 0], 23)) return "ietf-protocol";
  if (prefixMatch(b, [0x20, 0x01, 0x0d, 0xb8], 32)) return "documentation";
  if (prefixMatch(b, [0x3f, 0xff], 20)) return "documentation";
  return undefined;
}

export type ParsedHost = { kind: "ip"; bytes: Uint8Array } | { kind: "name"; name: string } | { kind: "invalid"; reason: string };

/** Reads the host of a CONNECT target (no brackets) as an address or a name. */
export function parseConnectHost(raw: string): ParsedHost {
  if (raw.length === 0 || raw.length > 253) return { kind: "invalid", reason: "bad-host" };
  if (raw.includes(":") || raw.includes("%")) {
    const v6 = parseIpv6(raw);
    return v6 ? { kind: "ip", bytes: v6 } : { kind: "invalid", reason: "bad-ip-literal" };
  }
  const host = (raw.endsWith(".") ? raw.slice(0, -1) : raw).toLowerCase();
  if (!/^[a-z0-9._-]+$/.test(host) || host.startsWith(".") || host.includes("..")) return { kind: "invalid", reason: "bad-host" };
  const lastLabel = host.slice(host.lastIndexOf(".") + 1);
  // A name whose last label is a number is an IPv4 form to the system resolver (`127.1`, `0x7f.1`, `2130706433`).
  if (/^(0x[0-9a-f]*|[0-9]+)$/i.test(lastLabel)) {
    const v4 = parseLooseIpv4(host);
    return v4 ? { kind: "ip", bytes: Uint8Array.from(v4) } : { kind: "invalid", reason: "bad-ip-literal" };
  }
  return { kind: "name", name: host };
}

export type Verdict =
  | { ok: true; addresses: string[] }
  | { ok: false; status: 403 | 502; reason: string };

/** Fixed label set of `ais_gateway_connect_refused_total`; `other` is the overflow label. */
export const CONNECT_REFUSAL_LABELS = ["host-not-allowed", "private", "node", "bad-host", "agy-allowlist", "agy-blocked", "no-deny-list", "unresolved", "other"] as const;
export type ConnectRefusalLabel = (typeof CONNECT_REFUSAL_LABELS)[number];

/**
 * The metric label of one refusal reason text (the text the log line and the 403 body carry): `host-not-allowed` for
 * hosts outside the fixed allow-list, `private` for every refused address class, `node` for the operator list and own
 * interfaces, `bad-host`, `agy-allowlist`, `agy-blocked`, `no-deny-list` and `unresolved` (the 502 of a name that did
 * not resolve). Anything else is `other`.
 */
export function connectRefusalLabel(reason: string): ConnectRefusalLabel {
  switch (reason) {
    case "host not allowed":
      return "host-not-allowed";
    case "node deny list not set":
      return "no-deny-list";
    case "agy host not allowed":
      return "agy-allowlist";
    case "agy blocked host":
      return "agy-blocked";
    case "bad-host":
    case "bad-ip-literal":
      return "bad-host";
    case "name did not resolve":
      return "unresolved";
  }
  if (/^(address|name resolves to) /.test(reason)) return reason.includes("denied-address") ? "node" : "private";
  return "other";
}

/** One resolver answer text as bytes (strict forms only). */
function addressBytes(text: string): Uint8Array | undefined {
  const v4 = parseStrictIpv4(text);
  return v4 ? Uint8Array.from(v4) : parseIpv6(text);
}

export function bytesToText(b: Uint8Array): string {
  if (b.length === 4) return Array.from(b).join(".");
  const words: string[] = [];
  for (let i = 0; i < 16; i += 2) words.push(((b[i]! << 8) | b[i + 1]!).toString(16));
  return words.join(":");
}

export interface GuardOptions {
  /** Extra refused ranges (the node public addresses). */
  deny?: readonly Cidr[];
  /** Resolves a name once to every address; default: the system resolver. */
  resolve?: (name: string) => Promise<string[]>;
  /** Longest wait for the resolver (default 5000 ms). */
  resolveTimeoutMs?: number;
}

export const defaultResolve = async (name: string): Promise<string[]> => (await dns.promises.lookup(name, { all: true, verbatim: true })).map((a) => a.address);

/**
 * Decides one CONNECT target. `ok` carries the checked addresses to dial in order. A refusal is 403 with a short reason; a
 * resolver failure is 502. Never throws.
 */
export async function checkDestination(host: string, opts: GuardOptions = {}): Promise<Verdict> {
  const parsed = parseConnectHost(host);
  const deny = opts.deny ?? [];
  if (parsed.kind === "invalid") return { ok: false, status: 403, reason: parsed.reason };
  if (parsed.kind === "ip") {
    const why = refusalReason(parsed.bytes, deny);
    return why ? { ok: false, status: 403, reason: `address ${why}` } : { ok: true, addresses: [bytesToText(parsed.bytes)] };
  }
  let answers: string[];
  try {
    const resolve = opts.resolve ?? defaultResolve;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      answers = await Promise.race([
        resolve(parsed.name),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), opts.resolveTimeoutMs ?? 5000);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { ok: false, status: 502, reason: "name did not resolve" };
  }
  if (answers.length === 0) return { ok: false, status: 502, reason: "name did not resolve" };
  const addresses: string[] = [];
  for (const text of answers) {
    const bytes = addressBytes(text);
    if (!bytes) return { ok: false, status: 403, reason: "unreadable resolver answer" };
    const why = refusalReason(bytes, deny);
    if (why) return { ok: false, status: 403, reason: `name resolves to ${why} address` };
    addresses.push(bytesToText(bytes));
  }
  return { ok: true, addresses };
}

/** The most resolved addresses one CONNECT dials (the first ones in answer order). */
export const CONNECT_MAX_ADDRESSES = 4;
/** One deadline for the name lookup and every dial of one CONNECT. */
export const CONNECT_TOTAL_DEADLINE_MS = 15_000;

/**
 * Dials the checked addresses in order (at most CONNECT_MAX_ADDRESSES) and returns the first socket that connects. The
 * address itself is dialled, so no second lookup happens. `deadlineAt` (epoch ms) ends the whole attempt: no dial starts
 * after it and a running dial is cut at it.
 */
export async function dialChecked(addresses: readonly string[], port: number, timeoutMs = 10_000, connect: (opts: net.NetConnectOpts) => net.Socket = net.connect, deadlineAt = Number.POSITIVE_INFINITY): Promise<net.Socket> {
  let last: Error = new Error("no address");
  for (const host of addresses.slice(0, CONNECT_MAX_ADDRESSES)) {
    const budget = Math.min(timeoutMs, deadlineAt - Date.now());
    if (budget <= 0) throw new Error("connect deadline");
    try {
      return await new Promise<net.Socket>((resolve, reject) => {
        const s = connect({ host, port });
        const timer = setTimeout(() => {
          s.destroy();
          reject(new Error("connect timeout"));
        }, budget);
        timer.unref?.();
        s.once("connect", () => {
          clearTimeout(timer);
          s.removeAllListeners("error");
          resolve(s);
        });
        s.once("error", (err) => {
          clearTimeout(timer);
          s.destroy();
          reject(err);
        });
      });
    } catch (err) {
      last = err as Error;
    }
  }
  throw last;
}

/** True for a loopback peer address as a socket reports it (127.0.0.0/8, ::1 and the mapped form of 127/8). */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const a = address.toLowerCase().replace(/^::ffff:/, "");
  if (a === "::1") return true;
  const b = net.isIPv4(a) ? a.split(".").map(Number) : undefined;
  return b !== undefined && b[0] === 127;
}

/** One CONNECT host in its single normal form: lower case and without one trailing dot. */
export function normaliseConnectHost(host: string): string {
  const h = host.toLowerCase();
  return h.endsWith(".") ? h.slice(0, -1) : h;
}

/** A host shown in a log line: printable ASCII only, and cut short. */
export function logHost(host: string): string {
  const clean = host.replace(/[^\x21-\x7e]/g, "?");
  return clean.length > 80 ? `${clean.slice(0, 80)}...` : clean;
}

/** Hosts of the `agy` allowlist: an exact name, or `*.suffix` for every name below a suffix. Never an address. */
export function parseHostPatterns(text: string | undefined): string[] {
  const out: string[] = [];
  for (const raw of (text ?? "").split(/[\s,]+/).filter(Boolean)) {
    const p = raw.toLowerCase();
    if (!/^(\*\.)?[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/.test(p) || p.includes("..") || /^(\*\.)?[0-9.]+$/.test(p)) throw new Error(`not a host name or *.suffix pattern: ${JSON.stringify(raw.slice(0, 60))}`);
    out.push(p);
  }
  return out;
}

export function hostMatchesPatterns(host: string, patterns: readonly string[]): boolean {
  const h = (host.endsWith(".") ? host.slice(0, -1) : host).toLowerCase();
  return patterns.some((p) => (p.startsWith("*.") ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}
