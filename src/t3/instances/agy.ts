import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { appTokenKey, readSecretsKey } from "../../cli/gateway/secrets-file.ts";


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
 *   carries the bearer. The runtime must confine that request before AIS provisions proxy-free Google-form ACP entries.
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
} as const;
/** `GEMINI_HOME` is the instance folder of the gateway form; agy reads and writes its ACP settings under `antigravity-acp`. */
export const agySettingsPath = (folder: string): string => join(folder, "antigravity-acp", "settings.json");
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
} as const;
/** Credentials and routing overrides that the Gemini runtime must get from the gateway. */
const AGY_OVERRIDE_ENV = new Set([
  "AGY_LLM_GATEWAY_URL", "AGY_LLM_GATEWAY_API_KEY", "AGY_ADC_AUTH", "CLOUD_CODE_URL", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_OAUTH_ACCESS_TOKEN",
  "GOOGLE_GEMINI_BASE_URL", "GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_AUTH_ACCESS_TOKEN", "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
  "GEMINI_CLI_HOME", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION",
]);

export function isAgyOverrideVariable(name: string): boolean {
  return AGY_OVERRIDE_ENV.has(name.toUpperCase());
}

/** Both cluster ACP adapter pins restrict the token to the app family in GEMINI_HOME. */
export function agyAcpAcceptsApp(who: string, app: string): boolean {
  const family = `t3-gemini-${who}`;
  return who === "pool" ? app === family || app === "agents-gemini"
    : app === family || app === `${family}-openai` || app === `${family}-anthropic`;
}

/** T3 0.1.7 gives either explicit false priority. Native defaults to disabled, registry to enabled. */
export function agyInstanceEnabled(entry: Record<string, unknown>): boolean {
  const raw = entry.config;
  const config = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  if (entry.enabled === false || config?.enabled === false) return false;
  return entry.enabled === true || config?.enabled === true || entry.driver === "acpRegistry";
}

/** The audit reason of a Gemini entry that the user disabled in T3. The sync reports such an entry as skipped, never failed. */
export const AGY_DISABLED_REASON = "Gemini instance is disabled in T3";
/** The detail of that skipped item. */
export const AGY_DISABLED_DETAIL = "disabled in T3; proxy variables and credentials removed, entry left disabled";

/** Names that route or trust traffic through a proxy CA. A Gemini entry never keeps them. */
const AGY_PROXY_TRUST_ENV = new Set(["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"]);

/** Match the keys themselves, including blank values and values that T3 redacts. */
export function isAgyProxyVariable(name: string): boolean {
  const key = name.toUpperCase();
  return key.endsWith("_PROXY") || AGY_PROXY_TRUST_ENV.has(key) || key === "AIS_GATEWAY_NO_PROXY_HOSTS" || key === "AIS_GATEWAY_CONNECT_PROXY_URL" || key === "AGY_LLM_GATEWAY_PROXY_URL";
}

/** The data folder of agy (`--gemini-dir`): agy keeps its login file and its settings there. */
export const agyDataDir = (folder: string): string => join(folder, "antigravity-cli");
export const agyLoginFilePath = (folder: string): string => join(agyDataDir(folder), "antigravity-oauth-token");
/** The Gemini CLI home of earlier syncs. */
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

export interface AgyTokenOptions {
  tokenFor?: (app: string) => Promise<string | undefined>;
  tokenDir?: string;
  secretsPath?: string;
}

/** The stage-2 runtime checks this exact app token format before authenticating. */
export const isAgyAppToken = (token: string): boolean => /^aisg_[A-Za-z0-9._-]+$/.test(token) && !/\s/.test(token);

/** Use the same app token source and format as the runtime. */
export async function agyAppToken(o: AgyTokenOptions, app: string): Promise<string | undefined> {
  try {
    const token = o.tokenFor ? await o.tokenFor(app) : o.tokenDir ? await readFile(join(o.tokenDir, app), "utf8")
      : await readSecretsKey(appTokenKey(app), o.secretsPath);
    const trimmed = token?.trim();
    return trimmed && isAgyAppToken(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Retired gate of the Google form in a pod (`AIS_GATEWAY_AGY_PASSTHROUGH=1`). The Google form needs a proxy that confines the userinfo
 * call, and the sync never writes a proxy variable. So a pod always gets the gateway form, and the value 1 is ignored with a warning.
 */
export const AGY_PASSTHROUGH_GATE = "AIS_GATEWAY_AGY_PASSTHROUGH";

export interface AgyLaunchOptions {
  flavour?: "host" | "pod";
  binaryDir?: string;
  env?: Record<string, string | undefined>;
  /**
   * Tests only: lets the unit tests exercise the Google-form profile and audit code in a pod. No environment variable, flag or
   * CLI path sets it, so no sync run on a cluster can write a Google-form entry.
   */
  googleForm?: boolean;
}

/** True when the retired gate asks for the Google form in a pod. The sync ignores it and says so. */
export function agyPassthroughIgnored(o: AgyLaunchOptions): boolean {
  return o.flavour === "pod" && (o.env?.[AGY_PASSTHROUGH_GATE] ?? process.env[AGY_PASSTHROUGH_GATE]) === "1";
}

/** The plain warning line of an ignored gate. It names the variable only. */
export const AGY_PASSTHROUGH_WARNING = `${AGY_PASSTHROUGH_GATE}=1 is ignored in a pod: Gemini ACP entries use the gateway form (base URL override to the gateway); remove the variable from the deployment`;

/** Only the cluster adapter is supported for Gemini ACP. A direct host executable cannot confine userinfo. */
export const AGY_HOST_ACP_PROBLEM = "direct host agy requires a launcher verified to confine userinfo and remove inherited proxy variables";

export function agyAcpLaunch(o: AgyLaunchOptions, url: string, folder: string) {
  const pod = o.flavour === "pod";
  // A pod never gets the Google form unless a test asks for it. The host form is never written either: host sync reports AGY_HOST_ACP_PROBLEM.
  const form: AgyForm = pod && o.googleForm !== true ? "gateway" : "google";
  return {
    form,
    commandPath: join(o.binaryDir ?? "/opt/t3-agents/default", AGY_BINARY),
    commandArgs: form === "google" ? agyCommandArgs(url, folder) : [...AGY_GATEWAY_COMMAND_ARGS],
    problem: pod ? undefined : AGY_HOST_ACP_PROBLEM,
  };
}

/** Locate the exact three-line block written by legacy AIS. Track quotes and continuations in user values. */
export function cleanLegacyAgyEnv(text: string, url: string): { text: string; incomplete: boolean } {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const plain = lines.map((line) => line.replace(/\r?\n$/, ""));
  const bom = plain[0]?.startsWith("\uFEFF") === true;
  if (bom) plain[0] = plain[0]!.slice(1);
  const base = `GOOGLE_GEMINI_BASE_URL=${url}`;
  const tokenLine = /^GEMINI_API_KEY=aisg_[A-Za-z0-9._-]+$/;
  const possibleToken = /^\s*(?:export\s+)?GEMINI_API_KEY\s*=\s*['"`]?aisg_/i;
  const kept: string[] = [];
  let quote = "";
  let continuation = false;
  let hiddenToken = false;
  let incomplete = false;

  for (let i = 0; i < lines.length; i++) {
    const line = plain[i]!;
    if (!quote && !continuation && line === base && tokenLine.test(plain[i + 1] ?? "") && plain[i + 2] === "GOOGLE_GENAI_USE_VERTEXAI=false") {
      if (i === 0 && bom) kept.push("\uFEFF");
      i += 2;
      continue;
    }
    kept.push(lines[i]!);
    if (!quote && !continuation) {
      if (possibleToken.test(line)) incomplete = true;
      const value = /^\s*(?:export\s+)?[\w.-]+\s*=\s*(.*)$/.exec(line)?.[1];
      if (value === undefined) continue;
      const delimiter = value[0] ?? "";
      if (delimiter === "'" || delimiter === '"' || delimiter === "`") {
        quote = delimiter;
        if (quoteCloses(value.slice(1), quote)) quote = "";
      } else {
        continuation = hasLineContinuation(value.split("#", 1)[0] ?? "");
      }
      continue;
    }
    hiddenToken ||= possibleToken.test(line);
    if (quote && quoteCloses(line, quote)) quote = "";
    if (continuation) continuation = hasLineContinuation(line);
    if (!quote && !continuation) hiddenToken = false;
  }
  return { text: kept.join(""), incomplete: incomplete || hiddenToken };
}

function quoteCloses(value: string, quote: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (quote !== "'" && value[i] === "\\") i++;
    else if (value[i] === quote) return true;
  }
  return false;
}

function hasLineContinuation(value: string): boolean {
  return (value.match(/\\+$/)?.[0].length ?? 0) % 2 === 1;
}

/**
 * The switch of the native form (T3's own `antigravity` driver), read from the environment of the sync and of the audit. Its value is
 * the absolute path of the adapter that T3 starts as `<path> --uid=`. Not set or empty: the entries of the `-acp` forms stay.
 */
export const AGY_NATIVE_BIN_ENV = "AIS_GATEWAY_AGY_NATIVE_BIN";
/** The variable of a native entry that names its gateway app. The adapter reads it. */
export const AGY_APP_ENV = "AIS_GATEWAY_AGY_APP";
/** T3 0.1.7 requires this native setting. The stage-2 runtime acknowledges its eager request after private gateway auth. */
export const AGY_NATIVE_AUTH_METHOD = "oauth-personal";
export const AGY_NATIVE_DROP_CONFIG = ["apiKey", "gcpProject", "gcpLocation", "customModels", "command", "commandPath", "commandArgs", "source", "agentId", "authMethodId", "distribution"] as const;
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
