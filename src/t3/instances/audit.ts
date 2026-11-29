import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { appTokenKey, readSecretsKey } from "../../cli/gateway/secrets-file.ts";
import { GATEWAY_TOKEN_PREFIX } from "../../identities/claude-gateway-entry.ts";
import { t3Paths } from "../../identities/t3-anthropic-proxy.ts";
import { parse as parseTomlText } from "smol-toml";
import { AGY_AUTH_TYPE, LOGIN_FILE, agyLoginDirs, legacyGeminiDir } from "./agy.ts";
import { planT3Instances, type GatewayApp, type InstanceKind, type PlannedInstance } from "./plan.ts";
import { TOKEN_STAMP_FILE, tokenStamp } from "./stamp.ts";

/**
 * Owner rule 29 Nov 2026: every T3 provider goes through the AIS gateway with its gateway app token, never direct. The audit reads
 * T3's settings.json and the instance folders and gives one row per instance the plan owns. It never prints a token: a token is
 * named by a 6-character fingerprint at most.
 *
 * pass: every base URL of the instance has the gateway host, and every key the instance holds starts with the gateway prefix.
 * Only the keys the sync writes for the instance kind are read (see FILE_SPECS), never a whole copied config.
 * fail: a base URL names another host (or none is found), a key has no gateway prefix, or the instance has no gateway token.
 *   A gemini instance (agy) also fails when `antigravity-acp/settings.json` does not select `auth.type` `gateway`, or when a Google login
 *   file exists in the agy or the legacy Gemini CLI folders (the ACP `authenticate` handler can write another auth type, so the settings
 *   are checked, not trusted).
 * unverified: the only token evidence is a redacted entry (T3 blanks a sensitive value after it reads it) and `.gateway-token-sha` is
 *   missing or no token is known to compare it with. A redacted entry whose hash differs from the current token is a fail.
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
  verdict: "pass" | "fail" | "unverified";
  reason?: string;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);

const BASE_KEY = /(?:base_?url|gateway_url)$/i;
const SECRET_KEY = /(?:^|_)(?:api_?key|auth_?token|access_?token)$/i;

export interface Evidence {
  urls: string[];
  /** Secrets found under key names that hold a credential; `redacted` counts the entries T3 redacted after reading. */
  secrets: string[];
  redacted: number;
  /** Redacted entries: `proved` (the folder hash equals the current token), `stale` (it differs), `unproved` (no hash or no token to compare). Set by the audit. */
  redactedProof?: "proved" | "stale" | "unproved";
  /** Gemini only: the `auth.type` of the folder settings (undefined when the file or key is missing) and whether an OAuth login file exists. */
  geminiAuthType?: string;
  geminiSettingsSeen?: boolean;
  geminiOauthFile?: boolean;
}

function addKeyValue(ev: Evidence, key: string, value: string): void {
  const v = value.trim();
  if (v === "") return;
  if (BASE_KEY.test(key)) ev.urls.push(v);
  else if (SECRET_KEY.test(key)) ev.secrets.push(v);
}

/**
 * What the sync writes per kind, and only that is audited. A copied source `settings.json` (claude) or an identity `config.toml`
 * (codex) can hold unrelated `*_API_KEY` values or MCP `base_url` keys of the user's own; those are not the instance's route to a
 * provider and never count. Each reader gives the base URLs and keys of ONE file at fixed paths.
 */
type FileReader = (ev: Evidence, text: string) => void;
interface FileSpec {
  file: string;
  read: FileReader;
}

function parseJson(text: string): Json | undefined {
  try {
    return obj(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function parseToml(text: string): Json | undefined {
  try {
    return obj(parseTomlText(text));
  } catch {
    return undefined;
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const at = (root: Json | undefined, ...path: string[]): unknown => path.reduce<unknown>((n, k) => obj(n)?.[k], root);
const url = (ev: Evidence, v: unknown): void => {
  const t = str(v)?.trim();
  if (t) ev.urls.push(t);
};
const secret = (ev: Evidence, v: unknown): void => {
  const t = str(v)?.trim();
  if (t) ev.secrets.push(t);
};

/** The bare token file every driver writes into the instance folder. */
const TOKEN_FILE: FileSpec = { file: "token", read: (ev, text) => secret(ev, text) };

const FILE_SPECS: Record<InstanceKind, readonly FileSpec[]> = {
  claude: [
    // settings.json: only the gateway env keys the sync sets (ANTHROPIC_BASE_URL; the keys it removes must not hold a vendor key).
    { file: "settings.json", read: (ev, t) => { const j = parseJson(t); url(ev, at(j, "env", "ANTHROPIC_BASE_URL")); secret(ev, at(j, "env", "ANTHROPIC_API_KEY")); secret(ev, at(j, "env", "ANTHROPIC_AUTH_TOKEN")); } },
    // Claude keeps the gateway token in the credentials entry, not in settings.json.
    { file: ".credentials.json", read: (ev, t) => secret(ev, at(parseJson(t), "claudeAiOauth", "accessToken")) },
    TOKEN_FILE,
  ],
  codex: [
    { file: "config.toml", read: (ev, t) => { const j = parseToml(t); url(ev, at(j, "chatgpt_base_url")); url(ev, at(j, "model_providers", "ais-gateway", "base_url")); } },
    { file: "auth.json", read: (ev, t) => secret(ev, at(parseJson(t), "tokens", "access_token")) },
    TOKEN_FILE,
  ],
  opencode: [
    { file: "opencode.json", read: (ev, t) => { const j = parseJson(t); url(ev, at(j, "provider", "gateway", "options", "baseURL")); secret(ev, at(j, "provider", "gateway", "options", "apiKey")); } },
    TOKEN_FILE,
  ],
  grok: [TOKEN_FILE],
  "acp-grok": [TOKEN_FILE],
  "acp-zai": [TOKEN_FILE],
  "acp-kimi": [
    { file: "config.toml", read: (ev, t) => { const j = parseToml(t); url(ev, at(j, "providers", "gateway", "base_url")); secret(ev, at(j, "providers", "gateway", "api_key")); } },
    TOKEN_FILE,
  ],
  "acp-gemini": [
    { file: join("antigravity-acp", "settings.json"), read: (ev, t) => { ev.geminiSettingsSeen = true; const a = at(parseJson(t), "auth", "type"); ev.geminiAuthType = typeof a === "string" ? a : undefined; } },
    TOKEN_FILE,
  ],
};

/** True when a file that looks like a stored Google login sits in a folder where agy (or the legacy Gemini CLI) keeps one. */
async function hasLoginFile(folder: string): Promise<boolean> {
  for (const dir of [...agyLoginDirs(folder), legacyGeminiDir(folder)]) {
    try {
      if ((await readdir(dir)).some((name) => name !== "settings.json" && LOGIN_FILE.test(name))) return true;
    } catch {
      // a missing folder holds no login
    }
  }
  return false;
}

async function readIf(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The evidence of one instance: its settings entry (environment, config) and the files its kind has in the instance folders. */
export async function gatherEvidence(kind: InstanceKind, entry: Json | undefined, folders: readonly string[]): Promise<Evidence> {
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
  const dirs = typeof config?.homePath === "string" ? [...folders, config.homePath] : [...folders];
  for (const dir of dirs) {
    for (const spec of FILE_SPECS[kind]) {
      const text = await readIf(join(dir, spec.file));
      if (text !== undefined) spec.read(ev, text);
    }
    if (kind === "acp-gemini" && (await hasLoginFile(dir))) ev.geminiOauthFile = true;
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
  // A redacted entry counts as a token only when its hash proves it is the current gateway token.
  const redactedCounts = ev.redacted > 0 && ev.redactedProof === "proved";
  const hasToken = gatewayTokens.length > 0 || redactedCounts;
  const unverified = !hasToken && ev.redacted > 0 && ev.redactedProof !== "stale";
  if (ev.redacted > 0 && ev.redactedProof === "stale") reasons.push("a redacted key does not match the current gateway token");
  if (!hasToken && !unverified && !reasons.some((r) => r.startsWith("a redacted key"))) reasons.push("no gateway token");
  if (p.kind === "acp-gemini") {
    if (ev.geminiOauthFile) reasons.push("a Google login file (oauth or credentials) exists");
    if (ev.geminiAuthType !== AGY_AUTH_TYPE) reasons.push(`auth type is not ${AGY_AUTH_TYPE} (${ev.geminiSettingsSeen ? (ev.geminiAuthType ?? "unset") : "no settings.json"})`);
  }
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
    verdict: reasons.length > 0 ? "fail" : unverified ? "unverified" : "pass",
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : unverified ? { reason: "unverified: the key is redacted and .gateway-token-sha does not prove it is the current gateway token" } : {}),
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
  /** The secrets file (host): gives the app token that a redacted entry's hash is compared with. */
  secretsPath?: string;
}

/** The current token of an app (a pod: the token file, a host: the secrets file), only to compare hashes. Never returned in a row. */
async function currentToken(o: AuditOptions, app: string): Promise<string | undefined> {
  if (o.tokenDir) {
    const t = (await readIf(join(o.tokenDir, app)))?.trim();
    if (t) return t;
  }
  try {
    return (await readSecretsKey(appTokenKey(app), o.secretsPath))?.trim() || undefined;
  } catch {
    return undefined;
  }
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
    // Pod OpenCode: the chat instance (ACP) has no opencode.json of its own. Its base URL is in the folder of its usage twin, which the
    // adapter and the usage login read; the twin's settings entry names the folder.
    if (p.kind === "opencode" && entry.driver === "acpRegistry") {
      const twin = obj(instances[`${p.id}-usage`]);
      const named = (Array.isArray(twin?.environment) ? twin.environment : []).map(obj).find((e) => e?.name === "OPENCODE_CONFIG_DIR");
      folders.push(typeof named?.value === "string" && named.value !== "" ? named.value : join(root, `${p.id}-usage`));
    }
    const ev = await gatherEvidence(p.kind, entry, folders);
    if (ev.redacted > 0) {
      const current = await currentToken(o, p.app);
      let stamp: string | undefined;
      for (const dir of folders) stamp ??= (await readIf(join(dir, TOKEN_STAMP_FILE)))?.trim();
      ev.redactedProof = !current || !stamp ? "unproved" : stamp === tokenStamp(current) ? "proved" : "stale";
    }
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
