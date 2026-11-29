import { join } from "node:path";

/**
 * The Gemini CLI is deprecated (Google stopped serving consumer requests on 18 June 2026). The T3 Gemini entries run the Antigravity
 * CLI as an ACP server: `agy acp` (docs/agents/gateway.md, "T3 Code ACP agents").
 *
 * Proved with agy 1.5.20 against a local gateway: with `GEMINI_HOME=<folder>` and `{"auth":{"type":"gateway"}}` in
 * `<folder>/antigravity-acp/settings.json`, `agy acp` opens a session with no sign-in. It lists the gateway models with
 * `GET /v1beta/models?pageSize=1000`, streams with `POST /v1beta/models/<id>:streamGenerateContent?alt=sse`, and sends
 * `Authorization: Bearer <key>`. It refuses a remote `http://` gateway URL (only `https://` or localhost).
 */

/** The `auth.type` value that selects the gateway. */
export const AGY_AUTH_TYPE = "gateway";

/** The agent binary and its ACP argument. The tarball ships the executable as `antigravity`; the installer saves it as `agy`. */
export const AGY_BINARY = "agy";
export const AGY_COMMAND_ARGS: readonly string[] = ["acp"];

/** Environment of an agy instance. The URL variable is the base of the gateway app; the key variable is sensitive. */
export const AGY_ENV = {
  home: "GEMINI_HOME",
  url: "AGY_LLM_GATEWAY_URL",
  key: "AGY_LLM_GATEWAY_API_KEY",
  fileStorage: "AGY_ACP_FORCE_FILE_STORAGE",
} as const;

/** `GEMINI_HOME` is the instance folder; agy reads and writes its ACP settings under `antigravity-acp`. */
export const agySettingsDir = (folder: string): string => join(folder, "antigravity-acp");
export const agySettingsPath = (folder: string): string => join(agySettingsDir(folder), "settings.json");
/** Folders where a Google login of agy (file storage) would be written. The audit fails when one holds a login file. */
export const agyLoginDirs = (folder: string): string[] => [agySettingsDir(folder), join(folder, "antigravity-cli")];
/** The Gemini CLI home of earlier syncs. Only its stale `.env` (plaintext token) is removed; a login file there still fails the audit. */
export const legacyGeminiDir = (folder: string): string => join(folder, ".gemini");
export const legacyGeminiEnvPath = (folder: string): string => join(legacyGeminiDir(folder), ".env");
/** A file name that looks like a stored Google login. */
export const LOGIN_FILE = /oauth|cred|token|keyring/i;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The text of `antigravity-acp/settings.json`: `auth.type` is `gateway`, every other key stays (an existing text that is not a JSON
 * object is replaced). agy has no documented default-model key, so no model is written: it lists the gateway models itself.
 */
export function agySettingsText(existing: string | undefined): string {
  let cur: Json = {};
  try {
    const parsed: unknown = existing === undefined ? undefined : JSON.parse(existing);
    if (isObj(parsed)) cur = parsed;
  } catch {}
  const auth = isObj(cur.auth) ? cur.auth : {};
  return `${JSON.stringify({ ...cur, auth: { ...auth, type: AGY_AUTH_TYPE } }, null, 2)}\n`;
}
