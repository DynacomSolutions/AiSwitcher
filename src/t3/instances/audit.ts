import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { appTokenKey, readSecretsKey } from "../../cli/gateway/secrets-file.ts";
import { GATEWAY_TOKEN_PREFIX } from "../../identities/claude-gateway-entry.ts";
import { t3Paths } from "../../identities/t3-anthropic-proxy.ts";
import { parse as parseTomlText } from "smol-toml";
import { AGY_APP_ENV, AGY_ENDPOINT_FLAG, AGY_ENV, AGY_GATEWAY_COMMAND_ARGS, AGY_GATEWAY_ENV, AGY_DISABLED_REASON, AGY_HOST_ACP_PROBLEM, AGY_NATIVE_AUTH_METHOD, AGY_NATIVE_BIN_ENV, AGY_NATIVE_DROP_CONFIG, AGY_T3_LOGIN_FILE, LOGIN_FILE, agyAcpAcceptsApp, agyAcpLaunch, agyAppToken, agyInstanceEnabled, agyNativeBin, agyNativeBinProblem, isAgyOverrideVariable, isAgyProxyVariable, t3AntigravityProfileDir, type AgyLaunchOptions, type AgyTokenOptions } from "./agy.ts";
import { agyProfileReasons, readAgyProfile, type AgyProfile } from "./agy-profile.ts";
import { isManagedInstanceId, planT3Instances, providerSpecOf, type GatewayApp, type InstanceKind, type PlannedInstance } from "./plan.ts";
import { SUBQ_PROVIDER_ID } from "./subq.ts";
import { LOCALLLM_PROVIDER_ID } from "./localllm.ts";
import { BASALT_PROVIDER_ID } from "./basalt.ts";
import { GEMINI_OPENCODE_PROVIDER_ID } from "./gemini-opencode.ts";
import { TOKEN_STAMP_FILE, tokenStamp } from "./stamp.ts";
import { ZCODE_PROVIDER_ID, zcodeProviderFileIssues } from "./zcode.ts";

/**
 * Owner rule 29 Nov 2026: every T3 provider goes through the AIS gateway with its gateway app token, never direct. The audit reads
 * T3's settings.json and the instance folders and gives one row per instance the plan owns. It never prints a token: a token is
 * named by a 6-character fingerprint at most.
 *
 * pass: every base URL of the instance has the gateway host and names the planned app, and every key the instance holds starts with
 * the gateway prefix. Only the keys the sync writes for the instance kind are read (see FILE_SPECS), never a whole copied config.
 * fail: a base URL names another host (or none is found), a key has no gateway prefix, or the instance has no gateway token.
 *   Gemini ACP uses the configured cluster adapter and the exact arguments and endpoint for the planned app.
 *   Native Gemini stores the adapter path and app binding. The runtime supplies the endpoint and login.
 *   Both forms reject proxy variables and credential overrides. Retained Gemini entries outside the plan fail.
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

const BASE_KEY = /(?:base_?url|gateway_url|endpoint_origin)$/i;
const SECRET_KEY = /(?:^|_)(?:api_?key|auth_?token|access_?token)$/i;

export interface Evidence {
  urls: string[];
  /** Secrets found under key names that hold a credential; `redacted` counts the entries T3 redacted after reading. */
  secrets: string[];
  redacted: number;
  /** Redacted entries: `proved` (the folder hash equals the current token), `stale` (it differs), `unproved` (no hash or no token to compare). Set by the audit. */
  redactedProof?: "proved" | "stale" | "unproved";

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

const zcodeProviderFileRel = join(".zcode", "v2", "provider_config.json");
function zcodeProviderEvidence(ev: Evidence, j: Json | undefined): void {
  const rules = at(j, "config", "providerConfigRules", "providerRules");
  for (const r of Array.isArray(rules) ? rules : []) {
    if (obj(r)?.providerId !== ZCODE_PROVIDER_ID) continue;
    url(ev, at(obj(r), "config", "api", "baseUrl"));
    secret(ev, at(obj(r), "config", "access", "apiKey"));
  }
}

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
  // ZCode: the provider file of the folder holds the app URL and the app token. Only the gateway provider rule counts, not other rules of the file.
  "acp-zai": [{ file: zcodeProviderFileRel, read: (ev, t) => zcodeProviderEvidence(ev, parseJson(t)) }],
  "acp-kimi": [
    { file: "config.toml", read: (ev, t) => { const j = parseToml(t); url(ev, at(j, "providers", "gateway", "base_url")); secret(ev, at(j, "providers", "gateway", "api_key")); } },
    TOKEN_FILE,
  ],
  // The native form holds no file of its own: the audit reads the T3 profile folder (`auditNative`).
  antigravity: [],
  "acp-gemini": [],
  // SubQ: the one provider of the folder opencode.json (the key there is a `{file:token}` reference) and the token file.
  "opencode-subq": [
    { file: "opencode.json", read: (ev, t) => { const j = parseJson(t); url(ev, at(j, "provider", SUBQ_PROVIDER_ID, "options", "baseURL")); secret(ev, at(j, "provider", SUBQ_PROVIDER_ID, "options", "apiKey")); } },
    TOKEN_FILE,
  ],
  // Local LLM: the one provider of the folder opencode.json (the key there is a `{file:token}` reference) and the token file.
  "opencode-localllm": [
    { file: "opencode.json", read: (ev, t) => { const j = parseJson(t); url(ev, at(j, "provider", LOCALLLM_PROVIDER_ID, "options", "baseURL")); secret(ev, at(j, "provider", LOCALLLM_PROVIDER_ID, "options", "apiKey")); } },
    TOKEN_FILE,
  ],
  // Basalt: the one provider of the folder opencode.json (the key there is a `{file:token}` reference) and the token file.
  "opencode-basalt": [
    { file: "opencode.json", read: (ev, t) => { const j = parseJson(t); url(ev, at(j, "provider", BASALT_PROVIDER_ID, "options", "baseURL")); secret(ev, at(j, "provider", BASALT_PROVIDER_ID, "options", "apiKey")); } },
    TOKEN_FILE,
  ],
  // Gemini on a Google AI Ultra login: the `google` provider of the folder opencode.json (a `{file:token}` key) and the token file.
  "opencode-gemini": [
    { file: "opencode.json", read: (ev, t) => { const j = parseJson(t); url(ev, at(j, "provider", GEMINI_OPENCODE_PROVIDER_ID, "options", "baseURL")); secret(ev, at(j, "provider", GEMINI_OPENCODE_PROVIDER_ID, "options", "apiKey")); } },
    TOKEN_FILE,
  ],
};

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
  const envs = environmentOf(entry);
  for (const o of envs) {
    if (typeof o.name !== "string") continue;
    if (o.valueRedacted === true && o.sensitive === true) {
      if (SECRET_KEY.test(o.name)) ev.redacted += 1;
      continue;
    }
    if (typeof o.value === "string") addKeyValue(ev, o.name, o.value);
  }
  const config = obj(entry?.config);
  const dirs = typeof config?.homePath === "string" ? [...folders, config.homePath] : folders;
  for (const dir of dirs) {
    for (const spec of FILE_SPECS[kind]) {
      const text = await readIf(join(dir, spec.file));
      if (text !== undefined) spec.read(ev, text);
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

function environmentOf(entry: Json | undefined): Json[] {
  return (Array.isArray(entry?.environment) ? entry.environment : []).map(obj).filter((value) => value !== undefined);
}

function geminiEnvReasons(envs: Json[], allowGatewayUrl = false): string[] {
  const names = envs.map((e) => e.name).filter((name): name is string => typeof name === "string");
  const proxy = [...new Set(names.filter(isAgyProxyVariable))];
  const overrides = [...new Set(names.filter((name) => isAgyOverrideVariable(name) && (!allowGatewayUrl || name !== AGY_GATEWAY_ENV.url)))];
  const reasons: string[] = [];
  if (proxy.length > 0) reasons.push(`the entry holds prohibited proxy variables (${proxy.join(", ")})`);
  if (overrides.length > 0) reasons.push(`the entry holds prohibited Gemini overrides (${overrides.join(", ")})`);
  return reasons;
}

function geminiAcpReasons(entry: Json, launch: ReturnType<typeof agyAcpLaunch>, url: string, folder: string): string[] {
  const gateway = launch.form === "gateway";
  const envs = environmentOf(entry);
  const reasons = geminiEnvReasons(envs, gateway);
  if (launch.problem) reasons.push(launch.problem);
  const config = obj(entry.config);
  if (entry.driver !== "acpRegistry") reasons.push("driver is not acpRegistry");
  if (config?.source !== "local" || config.agentId !== undefined || config.command !== undefined) reasons.push("config must select the local adapter");
  if (config?.commandPath !== launch.commandPath) reasons.push("commandPath does not name the configured Gemini adapter");
  if (JSON.stringify(config?.commandArgs) !== JSON.stringify(launch.commandArgs)) reasons.push(`commandArgs must match the selected ${launch.form} form and app endpoint`);
  if (config?.apiKey !== undefined) reasons.push("config.apiKey is set");
  const form = gateway ? AGY_GATEWAY_ENV : AGY_ENV;
  const required = [[form.home, folder]];
  if (gateway) required.push([AGY_GATEWAY_ENV.url, url]);
  else required.push([AGY_ENV.fileStorage, "1"]);
  for (const [name, value] of required) {
    const matching = envs.filter((e) => typeof e.name === "string" && e.name.toUpperCase() === name);
    if (matching.length !== 1 || matching[0]?.name !== name || matching[0].value !== value || matching[0].valueRedacted === true || matching[0].sensitive === true) {
      reasons.push(`${name} must name the configured value exactly once`);
    }
  }
  const otherStorage = gateway ? AGY_ENV.fileStorage : "AGY_ACP_FORCE_FILE_STORAGE";
  if (envs.some((e) => typeof e.name === "string" && e.name.toUpperCase() === otherStorage)) reasons.push(`the entry holds ${otherStorage} from the other form`);

  return reasons;
}

/**
 * The login files in the T3 profile folder of a native instance (their paths, never their content). A missing folder holds no login.
 * Any other read error (for example `EACCES` on T3's 0700 folder) is reported, not read as "no login": the audit cannot see inside.
 */
async function nativeLoginFiles(dir: string): Promise<{ files: string[]; unreadable?: string }> {
  try {
    return { files: (await readdir(dir)).filter((n) => n === AGY_T3_LOGIN_FILE || LOGIN_FILE.test(n)).map((n) => join(dir, n)) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { files: [] };
    return { files: [], unreadable: dir };
  }
}

/** The verdict for a native entry (T3's `antigravity` driver). Pure: the login files found are an input. */
export function judgeNative(p: PlannedInstance, entry: Json, nativeBin: string | undefined, loginFiles: readonly string[], more: { unreadable?: string; adapterProblem?: string } = {}): AuditRow {
  const reasons: string[] = [];
  if (more.adapterProblem !== undefined) reasons.push(`the adapter does not pass T3's check: ${more.adapterProblem}`);
  if (more.unreadable !== undefined) reasons.push(`cannot read the T3 profile folder ${more.unreadable}`);
  const config = obj(entry.config);
  const driver = typeof entry.driver === "string" ? entry.driver : "unknown";
  if (driver !== "antigravity") reasons.push(`driver is ${driver}, not antigravity`);
  if (config?.authMethod !== AGY_NATIVE_AUTH_METHOD) reasons.push(`authMethod is not ${AGY_NATIVE_AUTH_METHOD}`);
  const bin = config?.binaryPath;
  if (typeof bin !== "string" || !isAbsolute(bin)) reasons.push("binaryPath is not an absolute path");
  else if (nativeBin !== undefined && bin !== nativeBin) reasons.push(`binaryPath is not the value of ${AGY_NATIVE_BIN_ENV}`);
  for (const key of AGY_NATIVE_DROP_CONFIG) {
    if (config?.[key] !== undefined) reasons.push(`config.${key} is set`);
  }
  const envs = environmentOf(entry);
  const names = envs.map((e) => (typeof e.name === "string" ? e.name : ""));
  reasons.push(...geminiEnvReasons(envs));
  const mine = envs.filter((e) => typeof e.name === "string" && e.name.toUpperCase() === AGY_APP_ENV);
  if (mine.length !== 1) reasons.push(`${AGY_APP_ENV} must be set exactly once (found ${mine.length})`);
  else if (typeof mine[0]!.value !== "string" || mine[0]!.value.trim() === "") reasons.push(`${AGY_APP_ENV} has no value`);
  else if (mine[0]!.name !== AGY_APP_ENV || mine[0]!.sensitive === true || mine[0]!.valueRedacted === true || mine[0]!.value !== p.app) reasons.push(`${AGY_APP_ENV} is not the planned app ${p.app}`);
  const other = names.filter((n) => n !== AGY_APP_ENV && n !== "LANG" && !isAgyProxyVariable(n) && !isAgyOverrideVariable(n));
  if (other.length > 0) reasons.push(`the entry holds other variables (${[...new Set(other)].join(", ")})`);
  if (loginFiles.length > 0) reasons.push(`a Google login file exists in the T3 profile folder (T3 would call Google with it): ${loginFiles.join(", ")}`);
  return { id: p.id, driver, host: "none", tokenSource: "none", fingerprint: "", verdict: reasons.length > 0 ? "fail" : "pass", ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}) };
}

/** Validate the same saved or proposed Gemini instance before publish and in standalone audit. */
export async function auditGeminiEntry(p: PlannedInstance, entry: Json, context: {
  folder: string; t3Home: string; gatewayRoot: string; options: AgyLaunchOptions;
  nativeBin?: string; token?: string; profile?: AgyProfile; allowDisabled?: boolean;
}): Promise<AuditRow> {
  const { folder, t3Home, gatewayRoot, options, nativeBin, token } = context;
  const tokenProblem = token ? [] : [`no gateway token for app ${p.app}`];
  if (!context.allowDisabled && !agyInstanceEnabled(entry)) tokenProblem.push(AGY_DISABLED_REASON);
  if (p.kind === "antigravity") {
    const login = await nativeLoginFiles(t3AntigravityProfileDir(t3Home, p.id));
    const row = judgeNative(p, entry, nativeBin, login.files, { ...(login.unreadable ? { unreadable: login.unreadable } : {}) });
    return withReasons(row, tokenProblem);
  }

  const endpoint = `${gatewayRoot.replace(/\/+$/, "")}/${p.app}`;
  const launch = agyAcpLaunch(options, endpoint, folder);
  const reasons = geminiAcpReasons(entry, launch, endpoint, folder);
  if (!agyAcpAcceptsApp(p.who, p.app)) reasons.push(`the Gemini ACP adapter cannot bind app ${p.app} to instance ${p.id}`);
  try {
    reasons.push(...agyProfileReasons(context.profile ?? await readAgyProfile(folder, endpoint, launch.form), launch.form));
  } catch (error) {
    reasons.push(error instanceof Error ? error.message : "cannot read Gemini profile");
  }
  const envs = environmentOf(entry);
  const args = obj(entry.config)?.commandArgs;
  const base = JSON.stringify(args) === JSON.stringify(AGY_GATEWAY_COMMAND_ARGS)
    ? envs.find((e) => e.name === AGY_GATEWAY_ENV.url)?.value
    : Array.isArray(args) ? args.find((arg) => typeof arg === "string" && arg.startsWith(AGY_ENDPOINT_FLAG))?.slice(AGY_ENDPOINT_FLAG.length) : undefined;
  const ev: Evidence = { urls: [], secrets: token ? [token] : [], redacted: 0 };
  url(ev, base);
  const row = judge(p, typeof entry.driver === "string" ? entry.driver : "unknown", ev, hostOf(gatewayRoot) ?? "");
  return withReasons(row, [...reasons, ...tokenProblem]);
}

function withReasons(row: AuditRow, reasons: string[]): AuditRow {
  return reasons.length === 0 ? row
    : { ...row, verdict: "fail", reason: [...(row.reason ? [row.reason] : []), ...reasons].join("; ") };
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

export interface AuditOptions extends AgyLaunchOptions, AgyTokenOptions {
  apps: readonly GatewayApp[];
  /** The gateway proxy base (`https://<host>/gateway`). Its host is the only host an instance may use. */
  gatewayRoot: string;
  home?: string;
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

/**
 * What a managed Z.AI (ZCode) entry must also have. `ZCODE_ENDPOINT_ORIGIN` sends the one call of the ACP server outside the provider to the
 * gateway (it is a base URL for the audit, so a vendor host there already fails). The provider file must pass the CLI schema (`zcodeProviderFileIssues`). The legacy `v2/config.json` must not exist: the
 * quota client of the ACP server sends the key in it to a vendor host.
 */
async function zcodeReasons(entry: Json, folder: string): Promise<string[]> {
  const reasons: string[] = [];
  const envs = (Array.isArray(entry.environment) ? entry.environment : []).map(obj);
  const origin = envs.find((e) => e?.name === "ZCODE_ENDPOINT_ORIGIN");
  if (typeof origin?.value !== "string" || origin.value.trim() === "") reasons.push("ZCODE_ENDPOINT_ORIGIN is not set (ZCode would ask the vendor host for its client configuration)");
  const legacy = join(folder, ".zcode", "v2", "config.json");
  if ((await readIf(legacy)) !== undefined) reasons.push("the legacy ZCode credentials file .zcode/v2/config.json exists (its key goes to a vendor host)");
  // A provider file that the CLI rejects leaves ZCode on its built-in vendor provider.
  const text = await readIf(join(folder, zcodeProviderFileRel));
  const issues = text === undefined ? [] : zcodeProviderFileIssues(parseJson(text));
  if (issues.length > 0) reasons.push(`the ZCode provider file would be rejected by the CLI (${issues.slice(0, 3).join("; ")})`);
  return reasons;
}

/**
 * What a managed SubQ entry must also have: a local OpenCode ACP config (`source: "local"`, `commandPath`, `commandArgs: ["acp"]`)
 * without `agentId`, so T3 Code does not share the `opencode` registry model cache with `t3-opencode-*`.
 */
function subqReasons(entry: Json): string[] {
  const reasons: string[] = [];
  const config = obj(entry.config);
  if (entry.driver !== "acpRegistry") reasons.push("driver is not acpRegistry");
  if (config?.source !== "local") reasons.push("config.source must be local");
  if (config?.agentId !== undefined) reasons.push("config.agentId must be absent");
  if (typeof config?.commandPath !== "string" || config.commandPath.trim() === "") reasons.push("config.commandPath is missing");
  if (JSON.stringify(config?.commandArgs) !== JSON.stringify(["acp"])) reasons.push('config.commandArgs must be ["acp"]');
  return reasons;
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
  // The native switch, as the sync reads it. A relative value throws, as in the sync.
  const nativeBin = agyNativeBin(o.env?.[AGY_NATIVE_BIN_ENV] ?? process.env[AGY_NATIVE_BIN_ENV]);
  // The same adapter check as the sync. A failed check fails every native entry (the sync made none in that case).
  const adapterProblem = nativeBin === undefined ? undefined : await agyNativeBinProblem(nativeBin);
  const plan = planT3Instances(o.apps, { geminiNative: nativeBin !== undefined && adapterProblem === undefined });
  if (adapterProblem && o.apps.some((app) => app.provider === "gemini")) {
    rows.push({ id: AGY_NATIVE_BIN_ENV, driver: "none", host: "none", tokenSource: "none", fingerprint: "", verdict: "fail", reason: adapterProblem });
  }
  for (const p of plan) {
    const entry = obj(instances[p.id]);
    if (!entry) {
      rows.push({ id: p.id, driver: "none", host: "none", tokenSource: "none", fingerprint: "", verdict: "fail", reason: p.kind === "acp-gemini" && o.flavour !== "pod" ? AGY_HOST_ACP_PROBLEM : "instance is not in settings.json" });
      continue;
    }
    const folders = [join(root, p.id)];
    if (p.kind === "antigravity" || p.kind === "acp-gemini") {
      const token = await agyAppToken(o, p.app);
      rows.push(await auditGeminiEntry(p, entry, {
        folder: folders[0]!, t3Home, gatewayRoot: o.gatewayRoot, options: o,
        ...(nativeBin ? { nativeBin } : {}), ...(token ? { token } : {}),
      }));
      continue;
    }
    // Pod companion usage twin (e.g. OpenCode): the chat instance (ACP) has no opencode.json of its own. Its base URL is in the folder of its usage twin, which the
    // adapter and the usage login read; the twin's settings entry names the folder.
    if (providerSpecOf(p.provider)?.podUsageCompanion && entry.driver === "acpRegistry") {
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
    const row = judge(p, typeof entry.driver === "string" ? entry.driver : "unknown", ev, gatewayHost);
    const extra = p.kind === "acp-zai" ? await zcodeReasons(entry, folders[0]!) : p.kind === "opencode-subq" || p.kind === "opencode-localllm" || p.kind === "opencode-basalt" || p.kind === "opencode-gemini" ? subqReasons(entry) : [];
    rows.push(withReasons(row, extra));
  }
  // A skipped conversion or removal can leave a managed Gemini entry outside the active plan.
  const planned = new Set(plan.map((p) => p.id));
  for (const [id, value] of Object.entries(instances)) {
    if (!id.startsWith("t3-gemini-") || planned.has(id) || !isManagedInstanceId(id, { entry: value })) continue;
    const entry = obj(value);
    const reasons = ["retained Gemini entry is outside the active plan", ...geminiEnvReasons(environmentOf(entry))];
    if (obj(entry?.config)?.apiKey !== undefined) reasons.push("config.apiKey is set");
    if (o.flavour !== "pod" && id.endsWith("-acp")) reasons.push(AGY_HOST_ACP_PROBLEM);
    const driver = typeof entry?.driver === "string" ? entry.driver : "unknown";
    rows.push({ id, driver, host: "none", tokenSource: "none", fingerprint: "", verdict: "fail", reason: reasons.join("; ") });
  }
  return rows;
}

/** One line of the table: no token value, a fingerprint at most. */
export function auditLine(r: AuditRow): string {
  return `instance=${r.id} driver=${r.driver} host=${r.host} token=${r.tokenSource}${r.fingerprint ? ` fp=${r.fingerprint}` : ""} ${r.verdict}${r.reason ? ` (${r.reason})` : ""}`;
}
