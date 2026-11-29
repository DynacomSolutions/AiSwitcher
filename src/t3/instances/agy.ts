import { join } from "node:path";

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
} as const;
/** The variables of the google form that the gateway form must not hold: an entry with both forms fails the audit. */
export const AGY_GOOGLE_ENV_VARS: readonly string[] = [AGY_ENV.fileStorage, AGY_ENV.proxy, AGY_ENV.noProxy];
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

/** The `NO_PROXY` value of an agy instance: the host of the gateway app URL, so the Code Assist calls go direct. */
export const agyNoProxy = (url: string): string => new URL(url).host;

/** The gate of the google form in a pod: with `AIS_GATEWAY_AGY_PASSTHROUGH=1` in the environment of the sync. The cluster chart sets it after the fixed image is live. */
export const AGY_PASSTHROUGH_GATE = "AIS_GATEWAY_AGY_PASSTHROUGH";
