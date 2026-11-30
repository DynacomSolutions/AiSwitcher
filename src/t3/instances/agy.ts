import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import net from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { BLOCKED_CONNECT_HOSTS } from "../../gateway/connect-guard.ts";

/**
 * The Gemini CLI is deprecated (Google stopped serving consumer requests on 18 June 2026). The T3 Gemini entries run the Antigravity
 * CLI as an ACP server (docs/agents/gateway.md, "Gemini"). An entry has one of two forms (`AgyForm`).
 *
 * `google`: agy uses its own Google sign-in mode. It calls `POST /v1internal:<method>` on the Code Assist host, and
 * `--cloud_code_endpoint` points those calls at the gateway app, which forwards them and swaps only `Authorization` and the body
 * field `project`. The bearer agy sends is the access token of its login file: the gateway app token (a placeholder, never a
 * Google token).
 * `gateway`: the form of v0.5.144. agy uses its own gateway mode and sends the public Gemini API to the gateway app
 * (`AGY_LLM_GATEWAY_URL`). The settings file selects the `gateway` auth type, and no login file exists.
 *
 * Proved with agy 1.5.20 (google form):
 * - agy ignores `GEMINI_HOME` for its login and settings files. `--gemini-dir=<folder>` moves them to `<folder>/antigravity-cli/`.
 *   Without it agy reads `<HOME>/.gemini/antigravity-cli/`, where a personal Google login can be. The sync never writes there.
 * - `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` makes agy read the login file also where a D-Bus session bus exists (a host). agy does not
 *   read `AGY_CLI_FORCE_FILE_STORAGE` or `AGY_ACP_FORCE_FILE_STORAGE`.
 * - With `AGY_LLM_GATEWAY_URL` and `AGY_LLM_GATEWAY_API_KEY` in the environment, agy uses its gateway mode, also with the flag. A
 *   google-form entry holds neither.
 * - The login file needs `auth_method` and `token.expiry` (RFC 3339, with a zone). A far expiry stops every refresh call.
 * - `--disable-telemetry` stops the `play.googleapis.com/log` call. One `www.googleapis.com/oauth2/v2/userinfo` call per session
 *   stays, with the bearer. `HTTPS_PROXY` with the user `AGY_PROXY_USER` sends it to the gateway CONNECT proxy, which answers 502.
 */

export type AgyForm = "gateway" | "google";

/** The agent binary and its ACP argument. The tarball ships the executable as `antigravity`; the installer saves it as `agy`. */
export const AGY_BINARY = "agy";

/** The gateway form (v0.5.144). */
export const AGY_GATEWAY_COMMAND_ARGS: readonly string[] = ["acp"];
/** The `auth.type` of the settings file of the gateway form. */
export const AGY_GATEWAY_AUTH_TYPE = "gateway";
/** Environment of the gateway form. The URL variable is the base of the gateway app. */
export const AGY_GATEWAY_ENV = {
  home: "GEMINI_HOME",
  url: "AGY_LLM_GATEWAY_URL",
  fileStorage: "AGY_ACP_FORCE_FILE_STORAGE",
} as const;
/** `GEMINI_HOME` is the instance folder of the gateway form; agy reads and writes its ACP settings under `antigravity-acp`. */
export const agySettingsPath = (folder: string): string => join(folder, "antigravity-acp", "settings.json");
type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
/**
 * The text of `antigravity-acp/settings.json` of the gateway form: `auth.type` is `gateway`, every other key stays (a text that is
 * not a JSON object is replaced). agy has no documented default-model key, so no model is written.
 */
export function agySettingsText(existing: string | undefined): string {
  let cur: Json = {};
  try {
    const parsed: unknown = existing === undefined ? undefined : JSON.parse(existing);
    if (isObj(parsed)) cur = parsed;
  } catch {}
  const auth = isObj(cur.auth) ? cur.auth : {};
  return `${JSON.stringify({ ...cur, auth: { ...auth, type: AGY_GATEWAY_AUTH_TYPE } }, null, 2)}\n`;
}

/** The google form. */
/** The flag that names the base of the Code Assist calls: the gateway app URL (`<gateway root>/<app>`, no trailing slash). */
export const AGY_ENDPOINT_FLAG = "--cloud_code_endpoint=";
const AGY_DIR_FLAG = "--gemini-dir=";

/** The arguments of the agy ACP server of the google form, in this order. The audit accepts only this list. */
export const agyCommandArgs = (url: string, folder: string): string[] => ["acp", "--disable-telemetry", `${AGY_ENDPOINT_FLAG}${url}`, `${AGY_DIR_FLAG}${folder}`];

/** Environment of the google form. */
export const AGY_ENV = {
  /** Kept for the cluster adapter: it names the instance folder. agy itself ignores it for its login file. */
  home: "GEMINI_HOME",
  /** Makes agy read the login file, also where a D-Bus session bus exists. */
  fileStorage: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  proxy: "HTTPS_PROXY",
  noProxy: "NO_PROXY",
  /** The lower case form: Go (agy) and most tools read either spelling, and a host environment may already hold the lower case one. Go (agy) reads the upper case `NO_PROXY` first, so for agy it wins; curl and some other tools read the lower case one first. Both are written with the same value. */
  noProxyLower: "no_proxy",
} as const;
/** The variables of the google form that the gateway form must not hold: an entry with both forms fails the audit. */
export const AGY_GOOGLE_ENV_VARS: readonly string[] = [AGY_ENV.fileStorage, AGY_ENV.proxy, AGY_ENV.noProxy, AGY_ENV.noProxyLower];
/** With the URL and the key set, agy uses its gateway mode (the public Gemini API), also with `AGY_ENDPOINT_FLAG`. A google-form entry holds neither. */
export const AGY_GATEWAY_VARS: readonly string[] = ["AGY_LLM_GATEWAY_URL", "AGY_LLM_GATEWAY_API_KEY"];

/** The user of the `HTTPS_PROXY` value: the gateway CONNECT proxy blocks the Google hosts only for a client with this user. */
export const AGY_PROXY_USER = "agy";

/** The data folder of agy (`--gemini-dir`): agy keeps its login file and its settings there. */
export const agyDataDir = (folder: string): string => join(folder, "antigravity-cli");
export const agyLoginFilePath = (folder: string): string => join(agyDataDir(folder), "antigravity-oauth-token");
/** The Gemini CLI home of earlier syncs. Only its stale `.env` (plaintext token) is removed; a login file there still fails the audit. */
export const legacyGeminiDir = (folder: string): string => join(folder, ".gemini");
export const legacyGeminiEnvPath = (folder: string): string => join(legacyGeminiDir(folder), ".env");
/** Folders where agy (or the legacy Gemini CLI) can keep a login file. The audit fails when one holds a login file other than the placeholder. */
export const agyLoginDirs = (folder: string): string[] => [agyDataDir(folder), join(folder, "antigravity-acp"), legacyGeminiDir(folder)];
/** A file name that looks like a stored login. */
export const LOGIN_FILE = /oauth|cred|token|keyring/i;

/** The `refresh_token` of the placeholder login: a fixed marker, not a secret. The audit reads it as proof that the file is the placeholder. */
export const AGY_PLACEHOLDER_REFRESH = "ais-gateway-placeholder";
export const AGY_PLACEHOLDER_EMAIL = "agy@ais-gateway.invalid";
/** Far in the future, RFC 3339 with a zone: agy makes no refresh call before it. */
const PLACEHOLDER_EXPIRY = "2099-12-31T23:59:59Z";

/** The text of the agy login file of a gateway app (google form). The access token is the gateway app token; the other fields have the shape agy writes itself. */
export function agyPlaceholderLoginText(token: string): string {
  const login = {
    token: { access_token: token, token_type: "Bearer", refresh_token: AGY_PLACEHOLDER_REFRESH, expiry: PLACEHOLDER_EXPIRY, expires_in: 2280000000 },
    auth_method: "consumer",
    id_token_email: AGY_PLACEHOLDER_EMAIL,
  };
  return `${JSON.stringify(login, null, 2)}\n`;
}

/** The `HTTPS_PROXY` value of an agy instance: the gateway CONNECT proxy URL with the user `AGY_PROXY_USER` and no password. */
export function agyProxyUrl(connectProxyUrl: string): string {
  const u = new URL(connectProxyUrl);
  u.username = AGY_PROXY_USER;
  u.password = "";
  return u.toString().replace(/\/$/, "");
}

/** The Service names of the gateway in a cluster: the app Service and the CONNECT proxy Service. */
export const GATEWAY_SERVICE_NAMES: readonly string[] = ["ais-gateway", "ais-gateway-connect"];
/** The default namespace of the gateway Service; `AIS_GATEWAY_NAMESPACE` overrides it. */
const GATEWAY_NAMESPACE_DEFAULT = "dev";
/** Suffixes of in-cluster names: a Service short name with its namespace, and the cluster domain. */
const CLUSTER_SUFFIXES: readonly string[] = [".svc", ".cluster.local"];
/** The loopback names an agy tool may call. */
const LOOPBACK_NAMES: readonly string[] = ["localhost", "127.0.0.1", "::1"];
/** The environment variable with more `NO_PROXY` hosts, comma separated (the gateway public host, set by the chart). Never a literal in this repository. */
export const AGY_NO_PROXY_EXTRA_ENV = "AIS_GATEWAY_NO_PROXY_HOSTS";

/**
 * The hosts every agy `NO_PROXY` must name, in order: the gateway app host, the Service names (short forms, which need no
 * namespace), the in-cluster suffixes and the loopback names. The audit requires exactly these. Every name is built from parts, so
 * no cluster host is a literal here.
 */
export function agyNoProxyRequired(gatewayHost: string): string[] {
  return [gatewayHost.toLowerCase(), ...GATEWAY_SERVICE_NAMES, ...CLUSTER_SUFFIXES, ...LOOPBACK_NAMES].filter(Boolean);
}

/** The Service names in full and with a namespace: `<svc>.<ns>.svc.cluster.local` and `<svc>.<ns>.svc` for every Service. The two-label `<svc>.<ns>` form is left out: its last label can be a public TLD (`dev`). */
function serviceNamesWithNamespace(namespace: string): string[] {
  return GATEWAY_SERVICE_NAMES.flatMap((svc) => [[svc, namespace, "svc", "cluster", "local"].join("."), [svc, namespace, "svc"].join(".")]);
}

const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_NAME = /^\.?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const IP_CHARS = /^[0-9a-f:.]+$/;

/** Splits a `NO_PROXY` entry into host and optional port, as Go does; undefined when the shape is wrong (a bracket without its pair, a port out of range). */
function splitNoProxyEntry(entry: string): { host: string; port?: string } | undefined {
  let host = entry;
  let port: string | undefined;
  const bracket = /^\[([^\]]+)\](?::([^:]*))?$/.exec(entry);
  if (bracket) {
    host = bracket[1]!;
    port = bracket[2];
    if (net.isIP(host) !== 6) return undefined;
  } else if (entry.includes("[") || entry.includes("]")) return undefined;
  else {
    const colons = entry.split(":").length - 1;
    if (colons === 1) [host, port] = entry.split(":") as [string, string];
    else if (colons > 1) return net.isIP(entry) === 6 && IP_CHARS.test(entry) ? { host: entry } : undefined;
  }
  if (port !== undefined && !(/^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) return undefined;
  return port === undefined ? { host } : { host, port };
}

/**
 * The lower case form of an entry that may stand in a `NO_PROXY` list, or undefined. Strict forms only: a DNS name, a `.suffix`
 * or an IP literal, each with an optional `:port`. Everything else (`*`, `*.suffix`, a CIDR, a comma, a space, a path) is not an entry:
 * Go reads `*` as "every host direct", and a loose entry can match a host that must stay behind the proxy.
 */
export function strictNoProxyEntry(raw: string): string | undefined {
  const entry = raw.trim().toLowerCase();
  const parts = entry ? splitNoProxyEntry(entry) : undefined;
  if (!parts) return undefined;
  const ip = net.isIP(parts.host) !== 0 && IP_CHARS.test(parts.host);
  if (!ip && !(parts.host.length <= 253 && DNS_NAME.test(parts.host))) return undefined;
  return entry;
}

/** True when Go (`httpproxy`) would send `host` direct for this `NO_PROXY` entry: `*`, the host itself, or a suffix on a label boundary. The port is ignored: the check is the safe side. */
export function noProxyEntryMatchesHost(entry: string, host: string): boolean {
  const e = entry.trim().toLowerCase();
  if (e === "*") return true;
  const parts = splitNoProxyEntry(e);
  let phrase = parts ? parts.host : e;
  if (phrase.startsWith("*.")) phrase = phrase.slice(1);
  if (!phrase) return false;
  const matchHost = !phrase.startsWith(".");
  if (matchHost) phrase = `.${phrase}`;
  const h = host.toLowerCase();
  return h.endsWith(phrase) || (matchHost && h === phrase.slice(1));
}

/** The `NO_PROXY` entries of a value that send a Google host of the CONNECT block list direct (`*` included), in the order they stand. Empty is safe. */
export function noProxyGoogleLeaks(value: string): string[] {
  return noProxyNames(value).filter((entry) => [...BLOCKED_CONNECT_HOSTS].some((host) => noProxyEntryMatchesHost(entry, host)));
}

/**
 * True when a whole list holds an `@` in any form: the plain one, a fullwidth or small form (NFKC maps them to `@`), or `%40` (also percent-encoded
 * again, as `%2540`). The list is then one that may hold `user:password@host`, so the text of its refused entries is never shown.
 */
export function listHoldsAt(list: string): boolean {
  return /@|\uFF20|\uFE6B|%(?:25)*40/i.test(list) || list.normalize("NFKC").includes("@");
}

/**
 * A `NO_PROXY` entry as a log or detail text. An operator may paste a URL, a token or `user:password@host` into the list, so the text is cut
 * at the first `/`, `?`, `#` or `\`, and after any `:` that digits alone do not follow, and `...` follows. At most 64 characters stay,
 * and every character outside printable ASCII is written as a `\uXXXX` escape. A list that holds an `@` shows no entry text (see `shownIn`),
 * because a comma split can cut a password in two and a token can stand with no scheme or colon.
 */
export function shown(s: string): string {
  let text = s;
  const cut = text.search(/[/?#\\]/);
  if (cut >= 0) text = `${text.slice(0, cut)}...`;
  text = text.replace(/:(?!\d*(\.\.\.)?$)[\s\S]*$/, ":...");
  if (text.length > 64) text = `${text.slice(0, 64)}...`;
  return JSON.stringify(text).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * The text of one refused entry of a list. When the whole raw list holds an `@` (any form), only the 1-based position of the entry shows,
 * never its text and never a hash of it (a short fragment can be brute forced). Else `shown` cuts the entry.
 */
export function shownIn(rawList: string, entry: string, position: number): string {
  return listHoldsAt(rawList) ? `entry ${position} (not shown: the list holds "@")` : shown(entry);
}

/** The entries of a `NO_PROXY` value that `strictNoProxyEntry` refuses and that are no Google leak (a leak is named on its own): `\u0085*`, `host:`, `[host]:443`, a fullwidth name. */
export function noProxyRefusedEntries(value: string): string[] {
  const leaks = new Set(noProxyGoogleLeaks(value));
  return noProxyNames(value).filter((entry) => !leaks.has(entry) && strictNoProxyEntry(entry) === undefined);
}

/**
 * The `NO_PROXY` value of an agy instance, comma separated, and the entries it dropped (each one named, for the sync detail).
 * agy's tools inherit the proxy variables, and the gateway CONNECT proxy answers 403 to every host that is not on the agy
 * allowlist, so any gateway or cluster name must go direct: the gateway app host (with and without its port), the host of the
 * gateway base URL (the public name), the Service names in short and full form (`<svc>.<ns>.svc` and `<svc>.<ns>.svc.cluster.local`),
 * `.svc`, `.cluster.local`, the loopback names, and the hosts of `AGY_NO_PROXY_EXTRA_ENV`.
 * Only strict entries stay (see `strictNoProxyEntry`). An entry that Go would match to a Google host of the block list is dropped too,
 * so a sync never writes a list that sends agy's token to Google. The namespace must be a DNS label, else the default stands.
 */
export function agyNoProxyEntries(url: string, opts: { gatewayRoot?: string; namespace?: string; extra?: string } = {}): { value: string; dropped: string[] } {
  const u = new URL(url);
  const hosts = [u.host, u.hostname];
  if (opts.gatewayRoot) {
    try {
      const root = new URL(opts.gatewayRoot);
      hosts.push(root.host, root.hostname);
    } catch {
      // A gateway base that is no URL adds nothing; the app host stays.
    }
  }
  const dropped: string[] = [];
  let namespace = GATEWAY_NAMESPACE_DEFAULT;
  const askedNamespace = opts.namespace?.trim().toLowerCase();
  if (askedNamespace) {
    if (DNS_LABEL.test(askedNamespace)) namespace = askedNamespace;
    else dropped.push(`namespace ${shownIn(opts.namespace ?? "", askedNamespace, 1)} (not a DNS label; ${GATEWAY_NAMESPACE_DEFAULT} used)`);
  }
  hosts.push(...GATEWAY_SERVICE_NAMES, ...CLUSTER_SUFFIXES, ...LOOPBACK_NAMES, ...serviceNamesWithNamespace(namespace));
  // The position of an extra entry is its place among the non-empty entries of the raw list (one number for the operator to find it).
  const extra = (opts.extra ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  const extraAt = new Map<string, number>();
  extra.forEach((h, i) => { if (!extraAt.has(h)) extraAt.set(h, i + 1); });
  hosts.push(...extra);
  const kept: string[] = [];
  for (const raw of hosts) {
    if (!raw.trim()) continue;
    const entry = strictNoProxyEntry(raw);
    // An extra entry that holds an `@` (anywhere in the list) shows its position only. The other hosts come from URLs, whose userinfo is gone.
    if (!entry) dropped.push(extraAt.has(raw.trim()) ? shownIn(opts.extra ?? "", raw.trim(), extraAt.get(raw.trim())!) : shown(raw.trim()));
    else if (noProxyGoogleLeaks(entry).length > 0) dropped.push(`${shown(entry)} (matches a Google host)`);
    else kept.push(entry);
  }
  return { value: [...new Set(kept)].join(","), dropped: [...new Set(dropped)] };
}

/** The `NO_PROXY` value of an agy instance (see `agyNoProxyEntries`). */
export function agyNoProxy(url: string, opts: { gatewayRoot?: string; namespace?: string; extra?: string } = {}): string {
  return agyNoProxyEntries(url, opts).value;
}

/** The names of a `NO_PROXY` value: split at commas, trimmed, lower case, empty parts dropped. */
export function noProxyNames(value: string): string[] {
  return value.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
}

/** The gate of the google form in a pod: with `AIS_GATEWAY_AGY_PASSTHROUGH=1` in the environment of the sync. The cluster chart sets it after the fixed image is live. */
export const AGY_PASSTHROUGH_GATE = "AIS_GATEWAY_AGY_PASSTHROUGH";

/**
 * The switch of the native form (T3's own `antigravity` driver), read from the environment of the sync and of the audit. Its value is
 * the absolute path of the adapter that T3 starts as `<path> --uid=`. Not set or empty: the entries of the `-acp` forms stay.
 */
export const AGY_NATIVE_BIN_ENV = "AIS_GATEWAY_AGY_NATIVE_BIN";
/** The variable of a native entry that names its gateway app. The adapter reads it. */
export const AGY_APP_ENV = "AIS_GATEWAY_AGY_APP";
/** The only `config.authMethod` of a native entry: agy answers it from the placeholder login of its own pod. */
export const AGY_NATIVE_AUTH_METHOD = "oauth-personal";
/** The login file T3's usage probe reads. With it, the T3 server calls Google with the token in it. */
export const AGY_T3_LOGIN_FILE = "acp_token.json";

/** The value of the native switch: undefined when not set or empty, else an absolute path. Anything else throws. */
export function agyNativeBin(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (!isAbsolute(value)) throw new Error(`${AGY_NATIVE_BIN_ENV} must be an absolute path (got a relative value); nothing is changed`);
  return value;
}

/** The folder where the T3 server keeps the profile of one `antigravity` instance: `<T3 base dir>/userdata/providers/antigravity/<sha256 hex of the id>/antigravity-acp`. */
export const t3AntigravityProfileDir = (t3Home: string, instanceId: string): string => join(t3Home, "userdata", "providers", "antigravity", createHash("sha256").update(instanceId).digest("hex"), "antigravity-acp");

/** The file that T3 0.1.7 needs in the folder of the REAL path of the adapter (it passes it as `ANTIGRAVITY_HARNESS_PATH`). */
export const AGY_HARNESS_FILE = "localharness_external";

/**
 * The check that T3 0.1.7 makes before it starts the adapter: the path resolves (`realpath`), the real file is a file with an
 * execute bit, and an executable file `localharness_external` sits in the folder of the REAL path. Returns undefined when it
 * passes, else one clear reason that names the path and the check that failed. Never throws.
 */
export async function agyNativeBinProblem(path: string): Promise<string | undefined> {
  let real: string;
  try {
    real = await realpath(path);
  } catch (e) {
    return `${AGY_NATIVE_BIN_ENV} ${path} does not resolve (${(e as NodeJS.ErrnoException).code ?? "error"})`;
  }
  const exec = async (file: string): Promise<"missing" | "not a file" | "not executable" | undefined> => {
    try {
      const info = await stat(file);
      if (!info.isFile()) return "not a file";
      return (info.mode & 0o111) === 0 ? "not executable" : undefined;
    } catch {
      return "missing";
    }
  };
  const bin = await exec(real);
  if (bin !== undefined) return `${AGY_NATIVE_BIN_ENV} ${path}: the real file ${real} is ${bin}`;
  const harness = join(dirname(real), AGY_HARNESS_FILE);
  const h = await exec(harness);
  if (h !== undefined) return `${AGY_NATIVE_BIN_ENV} ${path}: ${AGY_HARNESS_FILE} in the folder of the real file is ${h} (${harness})`;
  return undefined;
}
