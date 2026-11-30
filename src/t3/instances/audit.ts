import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { appTokenKey, readSecretsKey } from "../../cli/gateway/secrets-file.ts";
import { GATEWAY_TOKEN_PREFIX } from "../../identities/claude-gateway-entry.ts";
import { t3Paths } from "../../identities/t3-anthropic-proxy.ts";
import { parse as parseTomlText } from "smol-toml";
import { AGY_APP_ENV, AGY_ENDPOINT_FLAG, AGY_ENV, AGY_GATEWAY_AUTH_TYPE, AGY_GATEWAY_COMMAND_ARGS, AGY_GATEWAY_VARS, AGY_GOOGLE_ENV_VARS, AGY_NATIVE_AUTH_METHOD, AGY_NATIVE_BIN_ENV, AGY_PLACEHOLDER_REFRESH, AGY_PROXY_USER, AGY_T3_LOGIN_FILE, LOGIN_FILE, agyCommandArgs, agyLoginDirs, agyLoginFilePath, agyNativeBin, agyNativeBinProblem, agyNoProxyRequired, noProxyGoogleLeaks, noProxyNames, noProxyRefusedEntries, shownIn, t3AntigravityProfileDir } from "./agy.ts";
import { planT3Instances, type GatewayApp, type InstanceKind, type PlannedInstance } from "./plan.ts";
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
 *   A gemini instance (agy) has one of two forms, and the audit judges the form it finds in `commandArgs`:
 *   - google form (the four arguments of `agyCommandArgs`, agy in its own Google sign-in mode): it fails when the arguments are not
 *     that list for its folder (a mix of the two forms fails here). Its endpoint argument is the base URL of the instance; the app
 *     is the last path segment of that URL. It also fails when `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` is not set, when the entry holds
 *     `AGY_LLM_GATEWAY_URL` or `AGY_LLM_GATEWAY_API_KEY` (agy then uses its gateway mode, the public Gemini API), when `HTTPS_PROXY`
 *     is not set or has no user `agy` (agy then sends the app token to Google with its own calls), when `NO_PROXY` is not set, when a
 *     login file other than the placeholder exists in an agy folder, when the placeholder
 *     holds a Google token (`ya29.`, `1//`) or is not the gateway placeholder (access token with the gateway prefix, refresh token
 *     equal to the marker), or when the settings file of the gateway form selects the `gateway` auth type. The access token of the
 *     placeholder is the token evidence of a host instance (fingerprint only). A pod holds no placeholder in the instance folder:
 *     its token evidence is the token folder, as for every kind.
 *   - gateway form (v0.5.144, `commandArgs` is `["acp"]`, agy in its own gateway mode): its `AGY_LLM_GATEWAY_URL` is its base URL
 *     (the host and app rules above), `antigravity-acp/settings.json` must select the `gateway` auth type, no login file may exist
 *     in an agy folder, and the entry holds no variable of the google form. Its token evidence is the key entry (redacted or not)
 *     or the token folder.
 * native (T3's own `antigravity` driver, switch `AIS_GATEWAY_AGY_NATIVE_BIN`): no URL and no token live in the entry, so it is judged by
 *   shape alone (`judgeNative`): driver `antigravity`, `authMethod` `oauth-personal`, `binaryPath` equal to the switch, one non-empty
 *   `AIS_GATEWAY_AGY_APP` that names the planned app and no other variable. It fails on a Google or proxy variable, on `config.apiKey`,
 *   and on a login file in the T3 profile folder of the instance (T3's usage probe would call Google with the token in it).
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
  /** Gemini only: `commandArgs` equals `agyCommandArgs` for the instance folder (the google form). */
  geminiArgsExact?: boolean;
  /** Gemini only: `commandArgs` equals the argument list of the gateway form. */
  geminiGatewayArgs?: boolean;
  /** Gemini only: the names of the environment variables of the entry, redacted entries included. */
  geminiEnvNames?: string[];
  /** Gemini only: the `HTTPS_PROXY` value of the entry. */
  geminiProxy?: string;
  /** Gemini only: the `NO_PROXY` and `no_proxy` values of the entry. */
  geminiNoProxy?: string;
  geminiNoProxyLower?: string;
  /** Gemini only: why a `NO_PROXY` or `no_proxy` entry has no text value: redacted by T3, or a value that is not a string. */
  geminiNoProxyNoValue?: Record<string, "redacted" | "not a string">;
  /** Gemini only: the tokens of the login file at the placeholder path. Never printed. */
  geminiLogin?: { access?: string; refresh?: string };
  /** Gemini only: a login file other than the placeholder exists in an agy folder. */
  geminiOtherLogin?: boolean;
  /** Gemini only: the `auth.type` of the settings file of the gateway form (undefined when the file or the key is missing). */
  geminiAuthType?: string;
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
  "acp-gemini": [
    // The settings file of the gateway form. The google form fails while it selects the `gateway` auth type; the gateway form needs it.
    { file: join("antigravity-acp", "settings.json"), read: (ev, t) => { const a = str(at(parseJson(t), "auth", "type")); if (a !== undefined) ev.geminiAuthType = a; } },
    TOKEN_FILE,
  ],
};

/**
 * The login files of an agy instance folder. In the google form the placeholder at its path gives its tokens (they count like the
 * token file, never printed); any other file with a login name in an agy folder, or in the legacy Gemini CLI folder, is a fail. In
 * the gateway form every login file is a fail, the placeholder path included.
 */
async function readGeminiLogin(ev: Evidence, folder: string, placeholderIsOurs: boolean): Promise<void> {
  const placeholder = agyLoginFilePath(folder);
  for (const dir of agyLoginDirs(folder)) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue; // a missing folder holds no login
    }
    for (const name of names) {
      if (name === "settings.json" || !LOGIN_FILE.test(name)) continue;
      if (!placeholderIsOurs || join(dir, name) !== placeholder) ev.geminiOtherLogin = true;
      else {
        const j = parseJson((await readIf(placeholder)) ?? "");
        const access = str(at(j, "token", "access_token"));
        ev.geminiLogin = { access, refresh: str(at(j, "token", "refresh_token")) };
        if (access) ev.secrets.push(access);
      }
    }
  }
}

async function readIf(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Records why a gemini `NO_PROXY` or `no_proxy` entry has no text value (the audit then fails closed, with the true reason). */
function noValue(ev: Evidence, name: string, why: "redacted" | "not a string"): void {
  if (name === AGY_ENV.noProxy || name === AGY_ENV.noProxyLower) ev.geminiNoProxyNoValue = { ...ev.geminiNoProxyNoValue, [name]: why };
}

/** The evidence of one instance: its settings entry (environment, config) and the files its kind has in the instance folders. */
export async function gatherEvidence(kind: InstanceKind, entry: Json | undefined, folders: readonly string[]): Promise<Evidence> {
  const ev: Evidence = { urls: [], secrets: [], redacted: 0 };
  const names: string[] = [];
  for (const e of Array.isArray(entry?.environment) ? entry.environment : []) {
    const o = obj(e);
    if (!o || typeof o.name !== "string") continue;
    names.push(o.name);
    if (o.valueRedacted === true && o.sensitive === true) {
      if (SECRET_KEY.test(o.name)) ev.redacted += 1;
      if (kind === "acp-gemini") noValue(ev, o.name, "redacted");
      continue;
    }
    if (typeof o.value !== "string") {
      if (kind === "acp-gemini") noValue(ev, o.name, "not a string");
    } else {
      addKeyValue(ev, o.name, o.value);
      if (kind === "acp-gemini" && o.name === AGY_ENV.proxy) ev.geminiProxy = o.value.trim();
      if (kind === "acp-gemini" && o.name === AGY_ENV.noProxy) ev.geminiNoProxy = o.value;
      if (kind === "acp-gemini" && o.name === AGY_ENV.noProxyLower) ev.geminiNoProxyLower = o.value;
    }
  }
  const config = obj(entry?.config);
  const dirs = typeof config?.homePath === "string" ? [...folders, config.homePath] : [...folders];
  const geminiArgs = Array.isArray(config?.commandArgs) ? config.commandArgs.filter((a): a is string => typeof a === "string") : [];
  // The form is read from the arguments before the folders: the gateway form counts every login file, the google form has a placeholder.
  const gatewayForm = kind === "acp-gemini" && JSON.stringify(geminiArgs) === JSON.stringify(AGY_GATEWAY_COMMAND_ARGS);
  for (const dir of dirs) {
    for (const spec of FILE_SPECS[kind]) {
      const text = await readIf(join(dir, spec.file));
      if (text !== undefined) spec.read(ev, text);
    }
    if (kind === "acp-gemini") await readGeminiLogin(ev, dir, !gatewayForm);
  }
  if (kind === "acp-gemini") {
    const base = geminiArgs.find((a) => a.startsWith(AGY_ENDPOINT_FLAG))?.slice(AGY_ENDPOINT_FLAG.length) ?? "";
    if (base !== "") ev.urls.push(base);
    ev.geminiGatewayArgs = gatewayForm;
    ev.geminiArgsExact = dirs.length > 0 && dirs.every((dir) => JSON.stringify(geminiArgs) === JSON.stringify(agyCommandArgs(base, dir)));
    ev.geminiEnvNames = names;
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

const proxyUser = (proxy: string): string | undefined => {
  try {
    return new URL(proxy).username || undefined;
  } catch {
    return undefined;
  }
};

/** The fail reasons of a gemini instance. The form is the one the arguments name: a mix is judged as the google form and fails on the arguments. */
function geminiReasons(ev: Evidence, gatewayHost: string): string[] {
  const out: string[] = [];
  const names = ev.geminiEnvNames ?? [];
  if (ev.geminiGatewayArgs) {
    // The gateway form (v0.5.144). Its URL variable is its base URL: the host and app rules of every instance apply to it.
    const googleVars = AGY_GOOGLE_ENV_VARS.filter((v) => names.includes(v));
    if (googleVars.length > 0) out.push(`the gateway form holds variables of the google form (${googleVars.join(", ")})`);
    if (ev.geminiAuthType !== AGY_GATEWAY_AUTH_TYPE) out.push(`auth type is not ${AGY_GATEWAY_AUTH_TYPE} (${ev.geminiAuthType ?? "no settings.json"})`);
    if (ev.geminiOtherLogin || ev.geminiLogin) out.push("a login file exists (the gateway form holds none)");
    return out;
  }
  if (!ev.geminiArgsExact) out.push(`commandArgs is not ${agyCommandArgs("<URL>", "<instance folder>").join(" ")}`);
  if (!names.includes(AGY_ENV.fileStorage)) out.push(`${AGY_ENV.fileStorage} is not set`);
  const gatewayVars = AGY_GATEWAY_VARS.filter((v) => names.includes(v));
  if (gatewayVars.length > 0) out.push(`the entry holds ${gatewayVars.join(", ")} (agy then uses its gateway mode)`);
  // Without the proxy, agy sends the app token to Google with its own calls. NO_PROXY keeps the calls to the gateway app direct.
  // The last value wins in the audit, and T3 may apply another: a repeated spelling fails, as for NO_PROXY below.
  for (const name of [AGY_ENV.proxy, AGY_ENV.proxy.toLowerCase()]) if (names.filter((n) => n === name).length > 1) out.push(`${name} is set more than once`);
  if (ev.geminiProxy === undefined) out.push("HTTPS_PROXY is not set (agy then sends the app token to Google)");
  else if (proxyUser(ev.geminiProxy) !== AGY_PROXY_USER) out.push(`HTTPS_PROXY has no user ${AGY_PROXY_USER}`);
  // The tools agy starts inherit the proxy; the CONNECT proxy answers 403 to every host that is not on the agy allowlist. Both spellings must name the gateway, Service and loopback hosts.
  for (const [name, value] of [[AGY_ENV.noProxy, ev.geminiNoProxy], [AGY_ENV.noProxyLower, ev.geminiNoProxyLower]] as const) {
    if (!names.includes(name)) out.push(`${name} is not set`);
    else {
      // T3 may apply any of several entries of one name: more than one fails, so the one that the audit reads is the only one.
      if (names.filter((n) => n === name).length > 1) out.push(`${name} is set more than once`);
      // A redacted value keeps no text: the checks below cannot run, so the audit fails closed.
      if (value === undefined) {
        out.push(`${name} is ${ev.geminiNoProxyNoValue?.[name] ?? "redacted"}, the audit cannot check it`);
        continue;
      }
      const have = new Set(noProxyNames(value));
      const missing = agyNoProxyRequired(gatewayHost).filter((h) => !have.has(h));
      if (missing.length > 0) out.push(`${name} lacks ${missing.join(", ")} (a proxy 403 for those hosts)`);
      // `*`, or an entry that Go matches to a Google host of the CONNECT block list, sends agy's calls (with the app token) direct to Google.
      const leaks = noProxyGoogleLeaks(value);
      if (leaks.length > 0) out.push(`${name} holds ${leaks.join(", ")} (agy would then call Google direct and send the app token there)`);
      // The sync writes strict entries only. Any other entry (`host:`, `[host]:443`, `\u0085*`, a fullwidth name) is one that Go may read
      // in a way that this audit does not model: it can send a Google host direct. Fail it, with the entry cut and escaped.
      const refused = noProxyRefusedEntries(value);
      const listed = noProxyNames(value);
      if (refused.length > 0) out.push(`${name} holds ${refused.map((e) => shownIn(value, e, listed.indexOf(e) + 1)).join(", ")} (not a strict entry: Go may read it as a Google host or as *)`);
    }
  }
  if (ev.geminiOtherLogin) out.push("another Google login file (oauth or credentials) exists");
  const login = ev.geminiLogin;
  if (login) {
    if (login.access?.startsWith("ya29.") || login.refresh?.startsWith("1//")) out.push("the login file holds a Google token");
    else if (!login.access?.startsWith(GATEWAY_TOKEN_PREFIX) || login.refresh !== AGY_PLACEHOLDER_REFRESH) out.push("the login file is not the gateway placeholder");
  }
  if (ev.geminiAuthType === AGY_GATEWAY_AUTH_TYPE) out.push(`antigravity-acp/settings.json selects the ${AGY_GATEWAY_AUTH_TYPE} auth type`);
  return out;
}

/** Names that a native entry must not hold: with any of them agy or T3 would reach Google or the public Gemini API on its own. */
const NATIVE_FORBIDDEN_ENV = ["AGY_LLM_GATEWAY_URL", "AGY_LLM_GATEWAY_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "HTTPS_PROXY"];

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
  if (config?.apiKey !== undefined && config.apiKey !== "") reasons.push("config.apiKey is set");
  const envs = (Array.isArray(entry.environment) ? entry.environment : []).map(obj);
  const names = envs.map((e) => (typeof e?.name === "string" ? e.name : ""));
  const forbidden = names.filter((n) => NATIVE_FORBIDDEN_ENV.includes(n.toUpperCase()));
  if (forbidden.length > 0) reasons.push(`the entry holds ${[...new Set(forbidden)].join(", ")}`);
  const mine = envs.filter((e) => e?.name === AGY_APP_ENV);
  if (mine.length !== 1) reasons.push(`${AGY_APP_ENV} must be set exactly once (found ${mine.length})`);
  else if (typeof mine[0]!.value !== "string" || mine[0]!.value.trim() === "") reasons.push(`${AGY_APP_ENV} has no value`);
  else if (mine[0]!.value !== p.app) reasons.push(`${AGY_APP_ENV} is not the planned app ${p.app}`);
  const other = names.filter((n) => n !== AGY_APP_ENV && !NATIVE_FORBIDDEN_ENV.includes(n.toUpperCase()));
  if (other.length > 0) reasons.push(`the entry holds other variables (${[...new Set(other)].join(", ")})`);
  if (loginFiles.length > 0) reasons.push(`a Google login file exists in the T3 profile folder (T3 would call Google with it): ${loginFiles.join(", ")}`);
  return { id: p.id, driver, host: "none", tokenSource: "none", fingerprint: "", verdict: reasons.length > 0 ? "fail" : "pass", ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}) };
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
  if (p.kind === "acp-gemini") reasons.push(...geminiReasons(ev, gatewayHost));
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
  for (const p of planT3Instances(o.apps, { geminiNative: nativeBin !== undefined })) {
    const entry = obj(instances[p.id]);
    if (!entry) {
      rows.push({ id: p.id, driver: "none", host: "none", tokenSource: "none", fingerprint: "", verdict: "fail", reason: `instance is not in settings.json${p.kind === "antigravity" && adapterProblem !== undefined ? ` (the adapter does not pass T3's check: ${adapterProblem})` : ""}` });
      continue;
    }
    if (p.kind === "antigravity") {
      const login = await nativeLoginFiles(t3AntigravityProfileDir(t3Home, p.id));
      rows.push(judgeNative(p, entry, nativeBin, login.files, { ...(login.unreadable ? { unreadable: login.unreadable } : {}), ...(adapterProblem ? { adapterProblem } : {}) }));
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
    const row = judge(p, typeof entry.driver === "string" ? entry.driver : "unknown", ev, gatewayHost);
    const extra = p.kind === "acp-zai" ? await zcodeReasons(entry, folders[0]!) : [];
    rows.push(extra.length === 0 ? row : { ...row, verdict: "fail", reason: [...(row.verdict === "fail" && row.reason ? [row.reason] : []), ...extra].join("; ") });
  }
  return rows;
}

/** One line of the table: no token value, a fingerprint at most. */
export function auditLine(r: AuditRow): string {
  return `instance=${r.id} driver=${r.driver} host=${r.host} token=${r.tokenSource}${r.fingerprint ? ` fp=${r.fingerprint}` : ""} ${r.verdict}${r.reason ? ` (${r.reason})` : ""}`;
}
