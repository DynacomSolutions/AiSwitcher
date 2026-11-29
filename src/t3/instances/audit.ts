import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { GATEWAY_TOKEN_PREFIX } from "../../identities/claude-gateway-entry.ts";
import { t3Paths } from "../../identities/t3-anthropic-proxy.ts";
import { planT3Instances, type GatewayApp, type PlannedInstance } from "./plan.ts";

/**
 * Owner rule 29 Nov 2026: every T3 provider goes through the AIS gateway with its gateway app token, never direct. The audit reads
 * T3's settings.json and the instance folders and gives one row per instance the plan owns. It never prints a token: a token is
 * named by a 6-character fingerprint at most.
 *
 * pass: every base URL of the instance has the gateway host, and every key the instance holds starts with the gateway prefix.
 * fail: a base URL names another host (or none is found), a key has no gateway prefix, or the instance has no gateway token.
 */

export interface AuditRow {
  id: string;
  driver: string;
  /** The hosts of the base URLs found, or `none`. */
  host: string;
  /** `gateway app <name>` when a gateway token was found for that app, else `none`. */
  tokenSource: string;
  /** Short fingerprint of the token, or empty. */
  fingerprint: string;
  verdict: "pass" | "fail";
  reason?: string;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);

const BASE_KEY = /base_?url$/i;
const SECRET_KEY = /(?:^|_)(?:api_?key|auth_?token|access_?token)$/i;
const FILES = ["config.toml", "auth.json", "opencode.json", "settings.json", "token", ".env", join(".gemini", ".env")];

export interface Evidence {
  urls: string[];
  /** Secrets found under key names that hold a credential; `redacted` counts the entries T3 redacted after reading. */
  secrets: string[];
  redacted: number;
}

function addKeyValue(ev: Evidence, key: string, value: string): void {
  const v = value.trim();
  if (v === "") return;
  if (BASE_KEY.test(key)) ev.urls.push(v);
  else if (SECRET_KEY.test(key)) ev.secrets.push(v);
}

function walkJson(ev: Evidence, node: unknown, depth = 0): void {
  if (depth > 6) return;
  const o = obj(node);
  if (!o) {
    if (Array.isArray(node)) for (const n of node) walkJson(ev, n, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === "string") addKeyValue(ev, k, v);
    else walkJson(ev, v, depth + 1);
  }
}

/** Reads one config file for base URLs and keys. JSON by parse, anything else (TOML, dotenv) line by line. */
export function scanText(ev: Evidence, name: string, text: string): void {
  if (name === "token") {
    // A bare token file (grok, opencode folders).
    if (text.trim() !== "") ev.secrets.push(text.trim());
    return;
  }
  try {
    walkJson(ev, JSON.parse(text));
    return;
  } catch {
    // not JSON
  }
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) addKeyValue(ev, m[1]!, m[2]!.replace(/^(["'])(.*)\1$/, "$2"));
  }
}

async function readIf(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The evidence of one instance: its settings entry (environment, config) and the config files of its folder. */
export async function gatherEvidence(entry: Json | undefined, folders: readonly string[]): Promise<Evidence> {
  const ev: Evidence = { urls: [], secrets: [], redacted: 0 };
  for (const e of Array.isArray(entry?.environment) ? entry.environment : []) {
    const o = obj(e);
    if (!o || typeof o.name !== "string") continue;
    if (o.valueRedacted === true && o.sensitive === true) {
      if (SECRET_KEY.test(o.name)) ev.redacted += 1;
      continue;
    }
    if (typeof o.value === "string") addKeyValue(ev, o.name, o.value);
  }
  const config = obj(entry?.config);
  for (const f of folders) {
    for (const name of FILES) {
      const text = await readIf(join(f, name));
      if (text !== undefined) scanText(ev, name, text);
    }
  }
  if (typeof config?.homePath === "string") {
    for (const name of FILES) {
      const text = await readIf(join(config.homePath, name));
      if (text !== undefined) scanText(ev, name, text);
    }
  }
  return ev;
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/** The verdict for one instance, from its evidence. Pure. */
export function judge(p: PlannedInstance, driver: string, ev: Evidence, gatewayHost: string): AuditRow {
  const hosts = [...new Set(ev.urls.map((u) => hostOf(u) ?? `invalid(${u.length})`))];
  const gatewayTokens = ev.secrets.filter((s) => s.startsWith(GATEWAY_TOKEN_PREFIX));
  const foreign = ev.secrets.filter((s) => !s.startsWith(GATEWAY_TOKEN_PREFIX) && !/SYNTHETIC_PLACEHOLDER|^\{.*\}$/.test(s));
  const reasons: string[] = [];
  const badHosts = hosts.filter((h) => h !== gatewayHost);
  if (hosts.length === 0) reasons.push("no base URL found");
  if (badHosts.length > 0) reasons.push(`base URL host is not the gateway host (${badHosts.join(",")})`);
  if (foreign.length > 0) reasons.push("a key without the gateway prefix");
  const hasToken = gatewayTokens.length > 0 || ev.redacted > 0;
  if (!hasToken) reasons.push("no gateway token");
  // A URL that does not end with the planned app name uses another app's token.
  const wrongApp = ev.urls.filter((u) => hostOf(u) === gatewayHost && !new URL(u).pathname.split("/").filter(Boolean).includes(p.app));
  if (wrongApp.length > 0) reasons.push(`base URL does not name app ${p.app}`);
  const fingerprint = gatewayTokens[0] ? createHash("sha256").update(gatewayTokens[0]).digest("hex").slice(0, 6) : "";
  return {
    id: p.id,
    driver,
    host: hosts.length > 0 ? hosts.join(",") : "none",
    tokenSource: hasToken ? `gateway app ${p.app}` : "none",
    fingerprint,
    verdict: reasons.length === 0 ? "pass" : "fail",
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
  };
}

export interface AuditOptions {
  apps: readonly GatewayApp[];
  /** The gateway proxy base (`https://<host>/gateway`). Its host is the only host an instance may use. */
  gatewayRoot: string;
  home?: string;
  env?: Record<string, string | undefined>;
  gatewayDir?: string;
  /** A folder with one token file per app (`<dir>/<app>`), as in a pod. A gateway token found there counts for that app. */
  tokenDir?: string;
}

/** One row per instance the plan owns. An instance that is missing from settings.json is a fail. */
export async function auditT3Instances(o: AuditOptions): Promise<AuditRow[]> {
  const home = o.home ?? homedir();
  const t3Home = t3Paths({ home, ...(o.env ? { env: o.env } : {}) }).t3Home;
  let instances: Json = {};
  try {
    instances = obj(obj(JSON.parse((await readFile(join(t3Home, "userdata", "settings.json"), "utf8")) as string))?.providerInstances) ?? {};
  } catch {
    // no settings file: every row fails as missing
  }
  const gatewayHost = hostOf(o.gatewayRoot) ?? "";
  const root = o.gatewayDir ?? join(t3Home, "gateway");
  const rows: AuditRow[] = [];
  for (const p of planT3Instances(o.apps)) {
    const entry = obj(instances[p.id]);
    if (!entry) {
      rows.push({ id: p.id, driver: "none", host: "none", tokenSource: "none", fingerprint: "", verdict: "fail", reason: "instance is not in settings.json" });
      continue;
    }
    const folders = [join(root, p.id)];
    const ev = await gatherEvidence(entry, folders);
    if (o.tokenDir) {
      const t = (await readIf(join(o.tokenDir, p.app)))?.trim();
      if (t) ev.secrets.push(t);
    }
    rows.push(judge(p, typeof entry.driver === "string" ? entry.driver : "unknown", ev, gatewayHost));
  }
  return rows;
}

/** One line of the table: no token value, a fingerprint at most. */
export function auditLine(r: AuditRow): string {
  return `instance=${r.id} driver=${r.driver} host=${r.host} token=${r.tokenSource}${r.fingerprint ? ` fp=${r.fingerprint}` : ""} ${r.verdict}${r.reason ? ` (${r.reason})` : ""}`;
}
