import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, rename, rmdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ANTHROPIC_AUTHORIZE_URL,
  ANTHROPIC_CLIENT_ID,
  ANTHROPIC_REDIRECT_URI,
  ANTHROPIC_TOKEN_URL,
  CLAUDE_OAUTH_SCOPES,
  OPENAI_CODEX_AUTHORIZE_URL,
  OPENAI_CODEX_CLIENT_ID,
  OPENAI_CODEX_DEVICE_CALLBACK_URI,
  OPENAI_CODEX_DEVICE_TOKEN_URL,
  OPENAI_CODEX_DEVICE_USERCODE_URL,
  OPENAI_CODEX_DEVICE_VERIFICATION_URL,
  OPENAI_CODEX_OAUTH_SCOPES,
  OPENAI_CODEX_ORIGINATOR,
  OPENAI_CODEX_REDIRECT_URI,
  OPENAI_CODEX_TOKEN_URL,
} from "../identities/oauth-refresh.ts";
import { jwtAccountId } from "../identities/codex-auth.ts";
import { kimiDeviceRequest, kimiLoginContent, kimiVerificationUrl } from "./kimi-device.ts";
import { credentialPathsForTool } from "./auth.ts";
import { requireTool } from "./registries.ts";
import { CODEX_BROWSER_SPEC, LOGIN_FLOW_SPECS, type LoginFlowSpec } from "./login-specs.ts";
import { resolveRealBinary } from "../shared/resolve-binary.ts";
import { isRetired } from "../identities/retired.ts";
import { refusePool } from "./auth.ts";
import { findIdentityByNameOrAlias, loadIdentitiesFile } from "../identities/store.ts";
import type { ToolConfig } from "../identities/types.ts";
import { routeAllViaGateway, type RouteAllOptions } from "../cli/identities/route-all.ts";
import { isGatewayAccessToken } from "../identities/claude-gateway-entry.ts";
import { expandPath } from "../identities/match.ts";
import { appTokenKey } from "../cli/gateway/secrets-file.ts";
import { LOCAL_GATEWAY_ROUTES } from "../gateway/local-routes.ts";
import { pushFirstLogin, type OwnerPushOptions } from "../gateway/owner-store-push.ts";
import { hasMemberCopy, isMemberStoreTool, memberDir, memberLoginFile, memberStoreRoot } from "../identities/gateway-members.ts";
import { classifyLogin, isPureGatewayEntry, refreshOf } from "../identities/gateway-routed.ts";
import { gatewayAdoptLogin, gatewayAdoptLoginContent, gatewayResolveLoginIdentity } from "./gateway-login.ts";
import { gatewayModeActive, type GatewayRegistryDeps } from "./gateway-registry.ts";
import { HttpError, type LoginFlowDto, type LoginFlowStatus, type OAuthCallbackParams } from "./types.ts";

/**
 * Daemon-managed per-identity login flows.
 *
 * The daemon spawns the SAME standard login flow the CLI runs, but with
 * piped stdio so it works on a headless/SSH-hosted machine where the
 * user's browser is on a different device. Per-tool rationale lives with
 * LOGIN_FLOW_SPECS (login-specs.ts).
 *
 * Completion is detected from the process exit code, and credential-file
 * fingerprints (path + mtime + size, never contents) let the UI show the
 * transient "credentials received" step before the process exits.
 */

export interface SpawnedChild {
  stdin: {
    write(data: string | Uint8Array): Promise<number> | number;
    end(): unknown;
  };
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
  exited: Promise<number | null | undefined>;
  kill(signal?: number | string): boolean | void;
  pid?: number;
}

type SpawnFn = (cmd: string[], opts: { env: Record<string, string> }) => SpawnedChild;

/** URL extraction tolerates the OSC-8 hyperlink wrappers PTY output wraps
 * links in (ESC ]8;;URL ESC \): the match stops at any escape byte. */
const URL_PATTERN = /https?:\/\/[^\s"'`<>|\\^\x1b\x07)\]]+/g;
const DEVICE_CODE_PATTERN = /\b[A-Z0-9]{4,6}-[A-Z0-9]{4,6}\b/;
/** Anything token-shaped (long unbroken run) is redacted before an output
 * fragment is ever surfaced as an error message. */
const TOKENISH_PATTERN = /[A-Za-z0-9_-]{28,}/g;

export function firstAuthUrl(text: string): string | undefined {
  const matches = text.match(URL_PATTERN) ?? [];
  const relevant = matches.find((url) => /oauth|authoriz|device|\/login|\/code|auth\./i.test(url));
  return relevant ?? matches[0];
}

export function firstDeviceCode(text: string): string | undefined {
  return DEVICE_CODE_PATTERN.exec(text)?.[0];
}

const ANSI_CSI_PATTERN = /\x1b\[[0-9;?]*[a-zA-Z]/g;
const ANSI_OSC8_PATTERN = /\x1b\]8;[^\x07\x1b]*(\x07|\x1b\\)/g;
const ANSI_OSC_OTHER_PATTERN = /\x1b\](?!8;)[^\x07\x1b]*(\x07|\x1b\\)/g;

/** Parse the flow's rolling output tail after reducing ANSI control
 * sequences. OSC-8 hyperlink wrappers are UNWRAPPED (their URI field is the
 * auth URL itself); every other escape becomes a separator byte so e.g.
 * codex's colour-coded one-time code no longer merges with the escape text.
 * A match ending exactly at the tail boundary may still be mid-stream, so
 * it is held back until a terminator byte arrives after it. */
export function extractFlowSignals(tail: string): { url?: string; deviceCode?: string } {
  if (tail.length === 0) return {};
  const plain = tail
    .replace(ANSI_OSC8_PATTERN, (match) => ` ${match.replace(/^\x1b\]8;[^;]*;/, "").replace(/(\x07|\x1b\\)$/, "")} `)
    .replace(ANSI_OSC_OTHER_PATTERN, " ")
    .replace(ANSI_CSI_PATTERN, " ")
    .slice(0, -1);
  return { url: firstAuthUrl(plain), deviceCode: firstDeviceCode(plain) };
}

/** A user may paste either the bare code or the whole redirect URL; if it
 * is a URL carrying a code parameter, send just the code. */
export function extractPasteValue(raw: string): string {
  const trimmed = raw.trim();
  if (!/https?:\/\//i.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    const code = url.searchParams.get("code");
    return code ?? trimmed;
  } catch {
    return trimmed;
  }
}

/** Builds Anthropic's PKCE OAuth authorize URL for Claude sign-in, requesting
 * `user:voice` alongside the standard Claude Code scopes. */
export function buildClaudeAuthorizeUrl(params: {
  codeChallenge: string;
  state: string;
  scopes?: readonly string[];
}): string {
  const url = new URL(ANTHROPIC_AUTHORIZE_URL);
  url.searchParams.set("code", "true");
  url.searchParams.set("client_id", ANTHROPIC_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", ANTHROPIC_REDIRECT_URI);
  url.searchParams.set("scope", (params.scopes ?? CLAUDE_OAUTH_SCOPES).join(" "));
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  return url.toString();
}

/** Extracts `code` and validates optional `state` from a pasted Claude OAuth
 * response (`code#state`, plain `code`, or full callback URL). Error messages
 * never echo the pasted value. */
export function parseClaudeOAuthPaste(raw: string, expectedState: string): { code: string; state: string } {
  const trimmed = raw.trim();
  if (!trimmed) throw new HttpError(400, "pasted value must not be empty");
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new HttpError(400, "the pasted value is not a valid callback URL");
    }
    const code = url.searchParams.get("code")?.trim();
    const state = url.searchParams.get("state")?.trim();
    if (!code) throw new HttpError(400, "the pasted callback URL is missing its authorisation code");
    if (state && !safeEqual(state, expectedState)) {
      throw new HttpError(400, "the pasted callback URL belongs to a different sign-in attempt; start again from this flow's URL");
    }
    return { code, state: state || expectedState };
  }
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx >= 0) {
    const code = trimmed.slice(0, hashIdx).trim();
    const state = trimmed.slice(hashIdx + 1).trim();
    if (!code) throw new HttpError(400, "the pasted value is missing its authorisation code");
    if (state && !safeEqual(state, expectedState)) {
      throw new HttpError(400, "the pasted code belongs to a different sign-in attempt; start again from this flow's URL");
    }
    return { code, state: state || expectedState };
  }
  return { code: trimmed, state: expectedState };
}

/** Builds OpenAI Codex's PKCE OAuth authorize URL for browser sign-in. */
export function buildCodexAuthorizeUrl(params: {
  codeChallenge: string;
  state: string;
}): string {
  const url = new URL(OPENAI_CODEX_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", OPENAI_CODEX_CLIENT_ID);
  url.searchParams.set("redirect_uri", OPENAI_CODEX_REDIRECT_URI);
  url.searchParams.set("scope", OPENAI_CODEX_OAUTH_SCOPES);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("id_token_add_organizations", "true");
  url.searchParams.set("codex_cli_simplified_flow", "true");
  url.searchParams.set("state", params.state);
  url.searchParams.set("originator", OPENAI_CODEX_ORIGINATOR);
  return url.toString();
}

const CODEX_CALLBACK_PORT = Number(new URL(OPENAI_CODEX_REDIRECT_URI).port || 80);

/** Validates a pasted Codex localhost callback URL and extracts `code` and
 * `state` using constant-time state comparison. Error messages never echo the
 * pasted value. */
export function parseCodexOAuthCallback(raw: string, expectedState: string): { code: string; state: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new HttpError(400, "paste the full address from the browser's address bar (it starts with http://localhost)");
  }
  if (url.protocol !== "http:" || !isLocalHost(url.hostname)) {
    throw new HttpError(400, "the pasted address must start with http://localhost or http://127.0.0.1");
  }
  if (url.pathname !== "/auth/callback") {
    throw new HttpError(400, "the pasted address must have the path /auth/callback");
  }
  if (Number(url.port || 80) !== CODEX_CALLBACK_PORT) {
    throw new HttpError(400, `the pasted address must use port ${CODEX_CALLBACK_PORT}`);
  }
  const code = url.searchParams.get("code")?.trim();
  const state = url.searchParams.get("state")?.trim();
  if (!code || !state) {
    throw new HttpError(400, "the pasted address is missing its code or state; copy the whole address");
  }
  if (!safeEqual(state, expectedState)) {
    throw new HttpError(400, "the pasted address belongs to a different sign-in attempt; start again from this flow's URL");
  }
  return { code, state };
}

/** Builds the standard Codex `auth.json` payload from exchanged OAuth tokens,
 * extracting `account_id` from the JWT claims when present. */
export function buildCodexAuthPayload(
  tokens: { id_token?: string; access_token: string; refresh_token?: string },
  nowMs: number,
): string {
  const accountId = jwtAccountId(tokens.access_token) ?? jwtAccountId(tokens.id_token);
  const payload = {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: tokens.id_token ?? "",
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token ?? "",
      ...(accountId ? { account_id: accountId } : {}),
    },
    last_refresh: new Date(nowMs).toISOString(),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

async function writeFileAtomic(path: string, content: string, mode = 0o600): Promise<void> {
  const tmp = `${path}.tmp-${randomUUID()}`;
  try {
    await writeFile(tmp, content, { mode });
    await chmod(tmp, mode);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseOAuthError(parsed: Record<string, unknown>): { code?: string; description?: string } {
  const errField = parsed.error;
  const code =
    typeof errField === "string"
      ? errField
      : errField && typeof errField === "object" && typeof (errField as { code?: unknown }).code === "string"
        ? (errField as { code: string }).code
        : errField && typeof errField === "object" && typeof (errField as { type?: unknown }).type === "string"
          ? (errField as { type: string }).type
          : undefined;
  const description =
    typeof parsed.error_description === "string"
      ? parsed.error_description
      : errField && typeof errField === "object" && typeof (errField as { message?: unknown }).message === "string"
        ? (errField as { message: string }).message
        : undefined;
  return { ...(code ? { code } : {}), ...(description ? { description } : {}) };
}

export interface CodexCallbackTarget {
  port: number;
  state: string;
}

/** Reads the callback port and state out of codex's auth URL. */
export function codexCallbackTarget(authUrl: string): CodexCallbackTarget | undefined {
  try {
    const url = new URL(authUrl);
    const state = url.searchParams.get("state");
    const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
    if (!state || !isLocalHost(redirect.hostname) || !redirect.port) return undefined;
    return { port: Number(redirect.port), state };
  } catch {
    return undefined;
  }
}

function isLocalHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1";
}

/** Validates a pasted codex callback URL against the running flow and
 * returns the query string to replay. Error messages never echo the pasted
 * value (it carries a one-time authorisation code). */
export function validateCodexCallback(raw: string, target: CodexCallbackTarget): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new HttpError(400, "paste the full address from the browser's address bar (it starts with http://localhost)");
  }
  if (url.protocol !== "http:" || !isLocalHost(url.hostname)) {
    throw new HttpError(400, "the pasted address must start with http://localhost or http://127.0.0.1");
  }
  if (url.pathname !== "/auth/callback") {
    throw new HttpError(400, "the pasted address must have the path /auth/callback");
  }
  if (!url.searchParams.get("code") || !url.searchParams.get("state")) {
    throw new HttpError(400, "the pasted address is missing its code or state; copy the whole address");
  }
  if (url.searchParams.get("state") !== target.state) {
    throw new HttpError(400, "the pasted address belongs to a different sign-in attempt; start again from this flow's URL");
  }
  if (Number(url.port || 80) !== target.port) {
    throw new HttpError(400, `the pasted address must use port ${target.port}`);
  }
  return url.search;
}

/**
 * Resolves a redirect Location from codex's callback listener when it points
 * back at the same loopback port (and not `/auth/callback`). Codex responds to
 * `/auth/callback` with a 302 to `http://localhost:<port>/success?...` and
 * waits for `/success` before exiting; external redirects are never followed.
 */
export function localCodexRedirect(location: string | null | undefined, port: number): string | undefined {
  if (!location) return undefined;
  let next: URL;
  try {
    next = new URL(location, `http://127.0.0.1:${port}`);
  } catch {
    return undefined;
  }
  if (next.protocol !== "http:" || !isLocalHost(next.hostname) || Number(next.port || 80) !== port) {
    return undefined;
  }
  if (next.pathname === "/auth/callback") return undefined;
  return `http://127.0.0.1:${port}${next.pathname}${next.search}`;
}

function redact(text: string): string {
  return text.replace(TOKENISH_PATTERN, "<redacted>").slice(-400).trim();
}

async function readStream(stream: AsyncIterable<Uint8Array>, onChunk: (text: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) onChunk(decoder.decode(chunk, { stream: true }));
}

/**
 * The app key (aisg_) of the gateway entry the folder holds right now, or undefined when the folder holds no pure gateway
 * entry. Read before a sign-in overwrites the entry, so the hand-over can write it back where the host's secrets file is not
 * mounted (the console pod). Kept in memory only: never put in the flow DTO, a note or a log.
 */
export async function readFolderGatewayKey(toolName: string, configDir: string): Promise<string | undefined> {
  if (!isMemberStoreTool(toolName)) return undefined;
  const text = await Bun.file(`${configDir}/${memberLoginFile(toolName)}`).text().catch(() => undefined);
  if (!isPureGatewayEntry(toolName, text)) return undefined;
  try {
    const json = JSON.parse(text!) as { OPENAI_API_KEY?: unknown; claudeAiOauth?: { accessToken?: unknown } };
    // The same field route-all writes: codex OPENAI_API_KEY, claude claudeAiOauth.accessToken.
    const key = toolName === "claude" ? json.claudeAiOauth?.accessToken : json.OPENAI_API_KEY;
    return typeof key === "string" && isGatewayAccessToken(key) ? key : undefined;
  } catch {
    return undefined;
  }
}

export interface FingerprintFn {
  (paths: string[]): Promise<string | undefined>;
}

/** What handing an owner's sign-in to the gateway came to. There is no "refused" outcome: the owner's choice of account stands. */
export interface AdoptResult {
  /** "adopted": the gateway uses the new login. "attention": it does, but the owner must read the message (a running session). "error": a step could not run. */
  outcome: "adopted" | "attention" | "error";
  message: string;
  /** The account changed: who it was and who it is now (email, else account id). */
  accountChange?: { from?: string; to?: string };
}

export function accountChangeText(identity: string, { from, to }: { from?: string; to?: string }): string {
  return `${identity} now uses ${to ?? "the new account"}${from ? ` (was ${from})` : ""}`;
}

/** How the first-login hand-over reaches the store (tests inject an open store or a config; production uses the process env). */
export type AdoptStoreOptions = Pick<OwnerPushOptions, "store" | "config" | "env" | "secretsPath">;

const adoptError = (why: string): AdoptResult => ({ outcome: "error", message: `signed in, but the gateway could not take the new login: ${why}` });

/**
 * After an owner-started sign-in on a gateway-routed identity: the gateway reads the account's login from its member store,
 * not from the folder the tool just wrote the new login into (over the gateway entry). The sign-in is the owner's choice of
 * account, so it always replaces the store copy (the old one is backed up) and the gateway entry goes back into the folder
 * (route-all `afterLogin`). Running sessions are reported, never a reason to refuse. Undefined when there is nothing to hand
 * over (not a gateway identity, or the folder holds no new login). An "error" outcome means a step could not run.
 *
 * A first sign-in (no member copy yet, for example a new swap-pool member added in the console) takes adoptFirstLogin: the
 * login goes into the credential store first, then the same route-all step puts the gateway entry back into the folder.
 */
export async function adoptLoginIntoGateway(toolName: string, identityName: string, configDir: string, opts: RouteAllOptions = {}, gatewayKey?: string, store: AdoptStoreOptions = {}): Promise<AdoptResult | undefined> {
  if (!isMemberStoreTool(toolName)) return undefined;
  const root = opts.memberRoot ?? memberStoreRoot();
  const folder = await Bun.file(`${configDir}/${memberLoginFile(toolName)}`).text().catch(() => undefined);
  if (classifyLogin(toolName, folder) !== "login") return undefined;
  if (!hasMemberCopy(toolName, identityName, root)) return adoptFirstLogin(toolName, identityName, configDir, folder!, root, opts, gatewayKey, store);
  return routeAdopted(toolName, identityName, folder!, root, opts, gatewayKey);
}

/** The route-all step shared by both paths: store copy in place, gateway entry back into the folder, store row pushed. */
async function routeAdopted(toolName: "claude" | "codex", identityName: string, folder: string, root: string, opts: RouteAllOptions, gatewayKey: string | undefined, first = false): Promise<AdoptResult | undefined> {
  let line;
  try {
    const report = await routeAllViaGateway({ ...opts, memberRoot: root, only: { tool: toolName, identity: identityName }, afterLogin: true, ...(gatewayKey ? { fallbackToken: gatewayKey } : {}) });
    line = report.lines[0];
    if (!line) return adoptError(report.unroutedTools[0]?.reason ?? "the identity could not be routed");
  } catch (err) {
    return adoptError(`routing failed (${err instanceof Error ? err.name : "error"})`);
  }
  if (line.status === "refused") return adoptError(line.detail ?? line.status);
  if (line.status !== "routed") return first ? adoptError(`the gateway entry was not written (${line.status})`) : undefined;
  if (!first) {
    const store = await Bun.file(`${memberDir(toolName, identityName, root)}/${memberLoginFile(toolName)}`).text().catch(() => undefined);
    if (refreshOf(toolName, store) !== refreshOf(toolName, folder)) return adoptError("the member store does not hold the new login after the write");
  }
  const change = line.accountChange;
  const head = change ? accountChangeText(identityName, change) : undefined;
  if (line.attention) return { outcome: "attention", message: [head, line.detail].filter(Boolean).join(". "), ...(change ? { accountChange: change } : {}) };
  if (change) return { outcome: "adopted", message: [head, line.storeNote].filter(Boolean).join(". "), accountChange: change };
  if (first) return { outcome: "adopted", message: `${identityName} signed in; the gateway store holds the login and the folder holds the gateway entry` };
  return undefined;
}

/** True when the gateway should hold this identity's login: it is a member of a swap pool, or its folder held a gateway entry before the sign-in. */
async function gatewayManaged(toolName: "claude" | "codex", identityName: string, opts: RouteAllOptions, gatewayKey: string | undefined): Promise<{ managed: boolean; key?: string }> {
  const registry = opts.registries?.[toolName] ?? requireTool(toolName).identitiesJsonPath;
  const identities = (await loadIdentitiesFile(registry).catch(() => undefined))?.identities ?? [];
  const self = identities.find((i) => i.name === identityName);
  const names = new Set([identityName, ...(self?.aliases ?? [])]);
  const poolMember = identities.some((i) => !isRetired(i) && (i.swapPool?.accounts ?? []).some((n) => names.has(n)));
  if (!poolMember && !gatewayKey) return { managed: false };
  // The app key a new folder needs for its gateway entry: the folder's old entry, else the process env, else a sibling folder's entry
  // (the console pod has no secrets file). It is only handed to route-all in memory; never logged.
  const env = process.env[appTokenKey(LOCAL_GATEWAY_ROUTES[toolName]!.app)]?.trim();
  let key = gatewayKey ?? (env && isGatewayAccessToken(env) ? env : undefined);
  if (!key) {
    for (const other of identities) {
      if (other.name === identityName || other.swapPool || isRetired(other)) continue;
      key = await readFolderGatewayKey(toolName, expandPath(other.configDir));
      if (key) break;
    }
  }
  return { managed: true, ...(key ? { key } : {}) };
}

/**
 * First sign-in of a gateway-managed identity: the gateway has no login for it yet. The login goes into the credential store
 * first (compare-and-swap, new rows), and a failed push is an "error": the folder is left as signed in and nothing else
 * changes. Then route-all (afterLogin) puts the gateway entry into the folder like for an existing member, from a member-store
 * copy equal to the pushed rows. That copy stays in place (see the comment in the body: it is the host sync mirror of the rows).
 */
async function adoptFirstLogin(toolName: "claude" | "codex", identityName: string, configDir: string, folder: string, root: string, opts: RouteAllOptions, gatewayKey: string | undefined, store: AdoptStoreOptions): Promise<AdoptResult | undefined> {
  const { managed, key } = await gatewayManaged(toolName, identityName, opts, gatewayKey);
  if (!managed) return undefined;
  const push = await pushFirstLogin(toolName, identityName, configDir, { root, ...(opts.home ? { home: opts.home } : {}), ...(opts.secretsPath ? { secretsPath: opts.secretsPath } : {}), ...store });
  if (!push.ok) return adoptError(`the login could not be saved to the gateway store (${push.note})`);
  // The member copy holds exactly the files just pushed; route-all needs it to find the account (hasMemberCopy). It stays after
  // the push: it equals the store rows, and on a host the member root is the sync mirror of those rows (the console pod mounts
  // the real ~/.ais), so deleting it removed the host's own copy and the mirror, which only writes on a row change, never
  // restored the account record (.claude.json, the email). Only a copy that could not be written in full is removed again.
  const dir = memberDir(toolName, identityName, root);
  const files = toolName === "claude" ? [".claude.json", memberLoginFile(toolName)] : [memberLoginFile(toolName)];
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (const file of files) {
      const content = await Bun.file(`${configDir}/${file}`).text().catch(() => undefined);
      if (content === undefined) continue;
      await writeFile(`${dir}/${file}`, content, { mode: 0o600 });
      await chmod(`${dir}/${file}`, 0o600);
    }
  } catch (err) {
    for (const file of files) await rm(`${dir}/${file}`, { force: true }).catch(() => undefined);
    await rmdir(dir).catch(() => undefined);
    return adoptError(`the gateway entry could not be written (${err instanceof Error ? err.name : "error"}); the gateway store already holds the login`);
  }
  try {
    const result = await routeAdopted(toolName, identityName, folder, root, { ...opts, storePush: opts.storePush ?? (async () => "the login was already saved to the PostgreSQL store") }, key, true);
    return result?.outcome === "error" ? { ...result, message: `${result.message} (the gateway store already holds the login; the folder still holds it too)` } : result;
  } catch (err) {
    return adoptError(`the gateway entry could not be written (${err instanceof Error ? err.name : "error"}); the gateway store already holds the login`);
  }
}

export interface LoginFlowManagerDeps {
  /**
   * Gateway mode (src/server/gateway-registry.ts): the identity comes from the store registry and the finished sign-in goes into the
   * PostgreSQL store (src/server/gateway-login.ts), never to a host file. Absent: the process settings decide (the gateway admin address,
   * token and store key). `adoptLogin` and `resolveIdentity`, when given, win.
   */
  gatewayStore?: GatewayRegistryDeps;
  /** Hands a finished sign-in on a routed identity to the gateway (injectable; default adoptLoginIntoGateway). Resolves to the outcome, or undefined when there was nothing to hand over. */
  adoptLogin?: (toolName: ToolConfig["toolName"], identityName: string, configDir: string, gatewayKey?: string) => Promise<AdoptResult | undefined>;
  /** Direct-to-store adoption for pure HTTP OAuth flows in gateway mode (injectable; defaults to gatewayAdoptLoginContent when gateway mode is active and adoptLogin was not explicitly overridden). */
  adoptLoginContent?: (toolName: ToolConfig["toolName"], identityName: string, files: Record<string, string>) => Promise<AdoptResult | undefined>;
  /** Called after a sign-in finished and the gateway took the login (the gateway apps trigger). Must not throw; the flow does not wait for it. */
  onSignedIn?: (provider: string, identity: string) => void;
  /** Ensures the identity configDir exists before spawning a login CLI (injectable). */
  ensureDir?: (dir: string) => Promise<void>;
  spawn?: SpawnFn;
  /** util-linux script binary for PTY mode; discovery is injectable so
   * tests never depend on the host. */
  scriptBin?: string;
  now?: () => number;
  /** Credential-file fingerprint probe (injectable). */
  fingerprint?: FingerprintFn;
  /** Which files count as "credentials appeared" per tool (injectable). */
  credentialPaths?: (toolName: ToolConfig["toolName"], configDir: string) => string[];
  /** Registry resolution (injectable so tests never touch a real home). */
  resolveIdentity?: typeof defaultResolveIdentity;
  /** REAL binary resolution. Deliberately not Bun.which(cfg.realBinaryName):
   * that finds this project's own shim first, and spawning the shim from the
   * daemon adds an unneeded layer with its own resolution — the exec.ts
   * convention is "resolve via resolveRealBinary, spawn the real binary". */
  resolveBin?: (name: string) => string | undefined;
  /** HTTP client for the codex callback replay (injectable). */
  fetch?: (
    url: string,
    init: { redirect: "manual"; signal: AbortSignal },
  ) => Promise<{
    status: number;
    headers?: { get(name: string): string | null };
    body?: { cancel?: () => Promise<unknown> | unknown } | null;
  }>;
  /** HTTP client for direct OAuth flows (claude PKCE, codex device & PKCE, injectable). */
  oauthFetch?: typeof fetch;
  /** Override minimum/default polling interval (ms) for HTTP device-code flows (tests). */
  devicePollIntervalMs?: number;
  flowTimeoutMs?: number;
  pollIntervalMs?: number;
  keepEndedMs?: number;
  maxEndedFlows?: number;
}

/** Default registry resolution: the real one. */
async function defaultResolveIdentity(
  toolName: ToolConfig["toolName"],
  identityName: string,
): Promise<{ cfg: ToolConfig; configDir: string; identityName: string; codexLoginMethod?: "device" | "browser" }> {
  const cfg = requireTool(toolName);
  const file = await loadIdentitiesFile(cfg.identitiesJsonPath);
  const identity = findIdentityByNameOrAlias(file.identities, identityName);
  if (!identity) throw new HttpError(404, `identity "${identityName}" not found in ${toolName}'s registry`);
  if (isRetired(identity)) throw new HttpError(409, `identity "${identityName}" is retired; unretire it first`);
  refusePool(identity);
  return {
    cfg,
    configDir: identity.configDir,
    identityName: identity.name,
    ...(identity.codexLoginMethod ? { codexLoginMethod: identity.codexLoginMethod } : {}),
  };
}

interface FlowRecord {
  dto: LoginFlowDto;
  configDir: string;
  /** The folder's gateway app key from before the sign-in (memory only, see readFolderGatewayKey). */
  gatewayKey?: string;
  /** True once the finished sign-in is being handed to the gateway: the flow can no longer time out or be cancelled. */
  adopting?: boolean;
  child?: SpawnedChild;
  credentialPaths: string[];
  /** True for a codex browser sign-in (holds the host's one callback port). */
  localCallback?: boolean;
  /** PKCE state for a direct OAuth sign-in (claude). Kept in memory only; never in DTOs or logs. */
  claudeOAuth?: { codeVerifier: string; state: string };
  /** PKCE state for a direct Codex browser OAuth sign-in. Kept in memory only; never in DTOs or logs. */
  codexOAuth?: { codeVerifier: string; state: string };
  /** Abort controller for a background HTTP device-code polling loop (codex device flow). */
  deviceAbort?: AbortController;
  /** True while a direct OAuth code exchange is in flight. */
  submitting?: boolean;
  /** True once GET /auth/callback has claimed this flow. */
  callbackClaimed?: boolean;
  initialFingerprint?: string;
  fingerprint?: string;
  /** Rolling tail of the child's output, for failure messages only; it is
   * redacted before it ever leaves the process. */
  outputTail: string;
  timer?: ReturnType<typeof setInterval>;
  timeout?: ReturnType<typeof setTimeout>;
  killTimer?: ReturnType<typeof setTimeout>;
  done: boolean;
}

export const DEFAULT_FLOW_TIMEOUT_MS = 15 * 60_000;

/** Real spawnFn used in production. */
export function defaultSpawn(cmd: string[], opts: { env: Record<string, string> }): SpawnedChild {
  const proc = Bun.spawn(cmd, {
    env: opts.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdin: proc.stdin,
    stdout: proc.stdout,
    stderr: proc.stderr,
    exited: proc.exited,
    kill: (signal) => proc.kill(signal as number | undefined),
    pid: proc.pid,
  };
}

export class LoginFlowManager {
  private readonly flows = new Map<string, FlowRecord>();
  private readonly ensureDir: (dir: string) => Promise<void>;
  private readonly spawn: SpawnFn;
  private readonly scriptBin?: string;
  private readonly now: () => number;
  private readonly fingerprint: FingerprintFn;
  private readonly credentialPaths: (toolName: ToolConfig["toolName"], configDir: string) => string[];
  private readonly resolveIdentity: typeof defaultResolveIdentity;
  private readonly resolveBin: (name: string) => string | undefined;
  private readonly adoptLogin: NonNullable<LoginFlowManagerDeps["adoptLogin"]>;
  private readonly adoptLoginContent?: LoginFlowManagerDeps["adoptLoginContent"];
  private readonly hasCustomAdoptLogin: boolean;
  private readonly gatewayStoreDeps: GatewayRegistryDeps;
  private readonly onSignedIn: LoginFlowManagerDeps["onSignedIn"];
  private readonly httpFetch: NonNullable<LoginFlowManagerDeps["fetch"]>;
  private readonly oauthFetch: typeof fetch;
  private readonly devicePollIntervalMs?: number;
  private readonly flowTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly keepEndedMs: number;
  private readonly maxEndedFlows: number;

  constructor(deps: LoginFlowManagerDeps = {}) {
    this.ensureDir = deps.ensureDir ?? (async (dir) => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    });
    this.spawn = deps.spawn ?? defaultSpawn;
    this.onSignedIn = deps.onSignedIn;
    this.scriptBin = deps.scriptBin ?? Bun.which("script") ?? undefined;
    this.now = deps.now ?? Date.now;
    const gw = deps.gatewayStore ?? {};
    this.gatewayStoreDeps = gw;
    this.hasCustomAdoptLogin = deps.adoptLogin !== undefined;
    this.adoptLoginContent = deps.adoptLoginContent;
    this.devicePollIntervalMs = deps.devicePollIntervalMs;
    this.resolveIdentity =
      deps.resolveIdentity ??
      (async (toolName, identityName) => {
        if (!(await gatewayModeActive(gw))) return defaultResolveIdentity(toolName, identityName);
        const found = await gatewayResolveLoginIdentity(toolName, identityName, gw);
        return { cfg: requireTool(toolName), ...found };
      });
    this.fingerprint =
      deps.fingerprint ??
      (async (paths) => {
        const parts: string[] = [];
        for (const path of paths) {
          try {
            const info = await Bun.file(path).stat();
            if (!info) continue;
            parts.push(`${path}:${info.mtime ?? 0}:${info.size ?? 0}`);
          } catch {
            // Absent or unreadable: contributes nothing to the fingerprint.
          }
        }
        return parts.length > 0 ? parts.join("|") : undefined;
      });
    this.credentialPaths = deps.credentialPaths ?? credentialPathsForTool;
    this.resolveBin =
      deps.resolveBin ??
      ((name) => {
        try {
          return resolveRealBinary(name as Parameters<typeof resolveRealBinary>[0]);
        } catch {
          return undefined;
        }
      });
    this.adoptLogin =
      deps.adoptLogin ??
      (async (tool, name, dir, key) => ((await gatewayModeActive(gw)) ? gatewayAdoptLogin(tool, name, dir, gw) : adoptLoginIntoGateway(tool, name, dir, {}, key)));
    this.httpFetch = deps.fetch ?? ((url, init) => fetch(url, init));
    this.oauthFetch = deps.oauthFetch ?? fetch;
    this.flowTimeoutMs = deps.flowTimeoutMs ?? DEFAULT_FLOW_TIMEOUT_MS;
    this.pollIntervalMs = deps.pollIntervalMs ?? 1_500;
    this.keepEndedMs = deps.keepEndedMs ?? 30 * 60_000;
    this.maxEndedFlows = deps.maxEndedFlows ?? 20;
  }

  list(): LoginFlowDto[] {
    this.prune();
    const records = [...this.flows.values()];
    const rank = (record: FlowRecord): number => (record.done ? 1 : 0);
    return records
      .sort((a, b) => rank(a) - rank(b) || a.dto.startedAt.localeCompare(b.dto.startedAt))
      .map((record) => ({ ...record.dto }));
  }

  get(flowId: string): LoginFlowDto {
    const record = this.flows.get(flowId);
    if (!record) throw new HttpError(404, `unknown login flow "${flowId}"`);
    return { ...record.dto };
  }

  /** Starts the managed login for (tool, identity). Throws 409 if a flow
   * for the same pair is already active. */
  async start(toolName: ToolConfig["toolName"], identityName: string): Promise<LoginFlowDto> {
    const baseSpec = LOGIN_FLOW_SPECS[toolName];
    if (!baseSpec) throw new HttpError(400, `tool "${toolName}" has no managed login flow`);
    const { cfg, configDir, identityName: canonicalName, codexLoginMethod } = await this.resolveIdentity(
      toolName,
      identityName,
    );
    const spec: LoginFlowSpec = toolName === "codex" && codexLoginMethod === "browser" ? CODEX_BROWSER_SPEC : baseSpec;
    // Resolve store ownership before checking the active flow. No await between that check and reserving the flow.
    const kimiGateway = toolName === "kimi" && await this.isDirectGatewayStore();

    for (const record of this.flows.values()) {
      if (!record.done && record.dto.toolName === toolName && record.dto.identity === canonicalName) {
        throw new HttpError(409, `a login flow for ${toolName}/${canonicalName} is already running`, undefined, { flowId: record.dto.flowId });
      }
    }

    if (spec.localCallback) {
      for (const record of this.flows.values()) {
        if (!record.done && record.localCallback) {
          throw new HttpError(
            409,
            `codex identity "${record.dto.identity}" is already signing in with the browser flow; the callback port is fixed per host, so finish or cancel it first`,
          );
        }
      }
    }

    if (spec.mode === "oauth" && toolName === "claude") {
      const directStore = await this.isDirectGatewayStore();
      const gatewayKey = directStore ? undefined : await readFolderGatewayKey(toolName, configDir);
      const codeVerifier = randomBytes(32).toString("base64url");
      const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
      const state = randomBytes(32).toString("base64url");
      const authUrl = buildClaudeAuthorizeUrl({ codeChallenge, state });
      const nowIso = new Date(this.now()).toISOString();
      const dto: LoginFlowDto = {
        flowId: randomUUID(),
        toolName,
        identity: canonicalName,
        status: "waiting",
        mode: "oauth",
        authUrl,
        acceptsPaste: true,
        ...(spec.instruction ? { instruction: spec.instruction } : {}),
        startedAt: nowIso,
        updatedAt: nowIso,
      };
      const record: FlowRecord = {
        dto,
        configDir,
        credentialPaths: this.credentialPaths(toolName, configDir),
        ...(gatewayKey ? { gatewayKey } : {}),
        claudeOAuth: { codeVerifier, state },
        outputTail: "",
        done: false,
      };
      this.flows.set(dto.flowId, record);
      record.timeout = setTimeout(() => {
        if (record.done || record.adopting) return;
        this.finish(record, "failed", `login flow timed out after ${Math.round(this.flowTimeoutMs / 60_000)} minutes`);
      }, this.flowTimeoutMs);
      record.timeout.unref?.();
      this.prune();
      return { ...record.dto };
    }

    if (spec.mode === "oauth" && toolName === "codex") {
      if (codexLoginMethod === "browser") {
        return this.startCodexBrowserOAuth(canonicalName, configDir, spec);
      }
      return this.startCodexDeviceOAuth(canonicalName, configDir, spec);
    }

    if (kimiGateway) return this.startKimiDeviceOAuth(canonicalName, configDir, spec);
    const realBin = this.resolveBin(cfg.realBinaryName);
    if (!realBin) {
      // startLogin downgrades 503 to the terminal handoff, which has its own
      // (user-attended) resolution path.
      throw new HttpError(503, `could not locate the real ${cfg.realBinaryName} binary for a managed login`);
    }
    const childEnv = this.childEnv(cfg, configDir);
    // Before the tool overwrites the folder's gateway entry (memory only).
    const gatewayKey = await readFolderGatewayKey(toolName, configDir);
    if (spec.localCallback) {
      // No browser may open on the server host: the user signs in elsewhere.
      // `true` is a no-op launcher for the webbrowser crate and xdg-open alike.
      childEnv.BROWSER = "true";
      delete childEnv.DISPLAY;
      delete childEnv.WAYLAND_DISPLAY;
    }
    const commandLine =
      spec.mode === "pty"
        ? this.ptyCommandLine(realBin, spec.args)
        : [realBin, ...spec.args];
    if (spec.mode === "pty" && !this.scriptBin) {
      throw new HttpError(503, "no `script` binary available for a PTY login; run the login in a terminal instead");
    }

    const nowIso = new Date(this.now()).toISOString();
    const dto: LoginFlowDto = {
      flowId: randomUUID(),
      toolName,
      identity: canonicalName,
      status: "starting",
      mode: spec.mode,
      acceptsPaste: spec.acceptsPaste,
      ...(spec.instruction ? { instruction: spec.instruction } : {}),
      startedAt: nowIso,
      updatedAt: nowIso,
    };
    const record: FlowRecord = {
      dto,
      configDir,
      credentialPaths: this.credentialPaths(toolName, configDir),
      ...(gatewayKey ? { gatewayKey } : {}),
      ...(spec.localCallback ? { localCallback: true } : {}),
      outputTail: "",
      done: false,
    };
    this.flows.set(dto.flowId, record);

    try {
      await this.ensureDir(configDir);
      record.child = this.spawn(commandLine, { env: childEnv });
    } catch (err) {
      this.finish(record, "failed", err instanceof Error ? err.message : "failed to spawn login process");
      return { ...record.dto };
    }

    record.initialFingerprint = await this.fingerprint(record.credentialPaths);
    record.fingerprint = record.initialFingerprint;

    const child = record.child as SpawnedChild;
    const appendOutput = (text: string) => this.onOutput(record, text);
    void readStream(child.stdout, appendOutput).catch(() => {});
    void readStream(child.stderr, appendOutput).catch(() => {});

    void child.exited.then(
      (code: number | null | undefined) => this.onExit(record, code),
      () => this.onExit(record, undefined),
    );

    record.timer = setInterval(() => void this.poll(record), this.pollIntervalMs);
    record.timer.unref?.();
    record.timeout = setTimeout(() => {
      if (record.done) return;
      this.killChild(record);
      this.finish(record, "failed", `login flow timed out after ${Math.round(this.flowTimeoutMs / 60_000)} minutes`);
    }, this.flowTimeoutMs);
    record.timeout.unref?.();

    this.prune();
    return { ...record.dto };
  }

  /** Injects a pasted code (or full redirect URL; the code parameter is
   * extracted) into the flow's stdin. */
  submit(flowId: string, code: string): LoginFlowDto | Promise<LoginFlowDto> {
    const record = this.requireActive(flowId);
    if (!record.dto.acceptsPaste) {
      throw new HttpError(400, `${record.dto.toolName}'s login flow does not accept a pasted code`);
    }
    if (record.localCallback) return this.replayCodexCallback(record, code);
    if (record.claudeOAuth) return this.completeClaudeOAuth(record, code);
    if (record.codexOAuth) return this.completeCodexBrowserOAuth(record, code);
    const child = record.child;
    if (!child) throw new HttpError(409, "login process is gone");
    const value = extractPasteValue(code);
    if (!value) throw new HttpError(400, "pasted value must not be empty");
    try {
      void child.stdin.write(`${value}\n`);
    } catch (err) {
      throw new HttpError(409, err instanceof Error ? `login process is gone: ${err.message}` : "login process is gone");
    }
    this.touch(record);
    return { ...record.dto };
  }

  /** Exchanges a pasted Claude OAuth authorisation code via PKCE, writes
   * `.credentials.json` (preserving any non-OAuth keys) with granted scopes,
   * and hands the login to `adoptLogin` so the gateway store receives it. */
  private async completeClaudeOAuth(record: FlowRecord, rawInput: string): Promise<LoginFlowDto> {
    const oauth = record.claudeOAuth!;
    const { code, state } = parseClaudeOAuthPaste(rawInput, oauth.state);
    if (record.submitting) {
      throw new HttpError(409, "token exchange is already in progress");
    }
    record.submitting = true;
    try {
      let response: Response;
      try {
        response = await this.oauthFetch(ANTHROPIC_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            grant_type: "authorization_code",
            code,
            state,
            client_id: ANTHROPIC_CLIENT_ID,
            redirect_uri: ANTHROPIC_REDIRECT_URI,
            code_verifier: oauth.codeVerifier,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        this.finish(record, "failed", `Claude token exchange failed: ${err instanceof Error ? err.message : String(err)}`);
        return { ...record.dto };
      }

      let parsed: Record<string, unknown> = {};
      try {
        const raw = (await response.json()) as unknown;
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          parsed = raw as Record<string, unknown>;
        }
      } catch {
        // Non-JSON body handled below.
      }

      if (!response.ok) {
        const errField = parsed.error;
        const errorCode =
          typeof errField === "string"
            ? errField
            : errField && typeof errField === "object" && typeof (errField as { type?: unknown; code?: unknown }).code === "string"
              ? ((errField as { code: string }).code)
              : errField && typeof errField === "object" && typeof (errField as { type?: unknown }).type === "string"
                ? ((errField as { type: string }).type)
                : undefined;
        const errorDescription =
          typeof parsed.error_description === "string"
            ? parsed.error_description
            : errField && typeof errField === "object" && typeof (errField as { message?: unknown }).message === "string"
              ? ((errField as { message: string }).message)
              : undefined;
        if (errorCode) record.dto.errorCode = errorCode;
        const detail = [errorCode, errorDescription].filter(Boolean).join(": ");
        this.finish(
          record,
          "failed",
          detail ? `Claude token exchange rejected (HTTP ${response.status}): ${detail}` : `Claude token exchange rejected (HTTP ${response.status})`,
        );
        return { ...record.dto };
      }

      const accessToken = typeof parsed.access_token === "string" && parsed.access_token.trim() ? parsed.access_token.trim() : undefined;
      if (!accessToken) {
        this.finish(record, "failed", "Claude token exchange returned no access_token");
        return { ...record.dto };
      }
      const refreshToken = typeof parsed.refresh_token === "string" && parsed.refresh_token.trim() ? parsed.refresh_token.trim() : undefined;
      const expiresIn = typeof parsed.expires_in === "number" && Number.isFinite(parsed.expires_in) ? parsed.expires_in : undefined;
      const expiresAt = expiresIn !== undefined ? this.now() + expiresIn * 1000 : undefined;
      const parsedScopes =
        typeof parsed.scope === "string"
          ? parsed.scope.split(/\s+/).map((s) => s.trim()).filter(Boolean)
          : [];
      // RFC 6749 Section 5.1: an omitted scope means the granted scope matches the requested scope.
      const scopes = parsedScopes.length > 0 ? parsedScopes : [...CLAUDE_OAUTH_SCOPES];

      const acct = parsed.account && typeof parsed.account === "object" && !Array.isArray(parsed.account)
        ? (parsed.account as Record<string, unknown>)
        : undefined;
      const org = parsed.organization && typeof parsed.organization === "object" && !Array.isArray(parsed.organization)
        ? (parsed.organization as Record<string, unknown>)
        : undefined;

      if (await this.isDirectGatewayStore()) {
        const credsContent = `${JSON.stringify({
          claudeAiOauth: {
            accessToken,
            ...(refreshToken ? { refreshToken } : {}),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
            scopes,
          },
        }, null, 2)}\n`;
        const files: Record<string, string> = { ".credentials.json": credsContent };
        if (acct || org) {
          const oauthAccount: Record<string, unknown> = {
            ...(typeof acct?.uuid === "string" ? { accountUuid: acct.uuid } : {}),
            ...(typeof acct?.email_address === "string" ? { emailAddress: acct.email_address } : {}),
            ...(typeof org?.uuid === "string" ? { organizationUuid: org.uuid } : {}),
            ...(typeof org?.name === "string" ? { organizationName: org.name } : {}),
          };
          if (Object.keys(oauthAccount).length > 0) {
            files[".claude.json"] = `${JSON.stringify({ oauthAccount }, null, 2)}\n`;
          }
        }
        this.bumpStatus(record, "callback");
        await this.completeWithContent(record, files);
        return { ...record.dto };
      }

      try {
        await this.ensureDir(record.configDir);
        const credPath = join(record.configDir, ".credentials.json");
        let existing: Record<string, unknown> = {};
        try {
          const text = await Bun.file(credPath).text();
          const obj = JSON.parse(text) as unknown;
          if (obj && typeof obj === "object" && !Array.isArray(obj)) existing = obj as Record<string, unknown>;
        } catch {
          // Absent or unreadable existing file: start fresh.
        }
        const existingOauth =
          existing.claudeAiOauth && typeof existing.claudeAiOauth === "object" && !Array.isArray(existing.claudeAiOauth)
            ? (existing.claudeAiOauth as Record<string, unknown>)
            : {};
        const nextCreds: Record<string, unknown> = {
          ...existing,
          claudeAiOauth: {
            ...existingOauth,
            accessToken,
            ...(refreshToken ? { refreshToken } : {}),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
            scopes,
          },
        };
        await writeFileAtomic(credPath, `${JSON.stringify(nextCreds, null, 2)}\n`, 0o600);

        // Preserve account/organization metadata in .claude.json when returned by the token endpoint.
        if (acct || org) {
          const claudeJsonPath = join(record.configDir, ".claude.json");
          let existingClaude: Record<string, unknown> = {};
          try {
            const text = await Bun.file(claudeJsonPath).text();
            const obj = JSON.parse(text) as unknown;
            if (obj && typeof obj === "object" && !Array.isArray(obj)) existingClaude = obj as Record<string, unknown>;
          } catch {
            // Absent or unreadable .claude.json: start fresh.
          }
          const existingAccount =
            existingClaude.oauthAccount && typeof existingClaude.oauthAccount === "object" && !Array.isArray(existingClaude.oauthAccount)
              ? (existingClaude.oauthAccount as Record<string, unknown>)
              : {};
          const oauthAccount: Record<string, unknown> = {
            ...existingAccount,
            ...(typeof acct?.uuid === "string" ? { accountUuid: acct.uuid } : {}),
            ...(typeof acct?.email_address === "string" ? { emailAddress: acct.email_address } : {}),
            ...(typeof org?.uuid === "string" ? { organizationUuid: org.uuid } : {}),
            ...(typeof org?.name === "string" ? { organizationName: org.name } : {}),
          };
          if (Object.keys(oauthAccount).length > 0) {
            await writeFileAtomic(claudeJsonPath, `${JSON.stringify({ ...existingClaude, oauthAccount }, null, 2)}\n`, 0o600);
          }
        }
      } catch (err) {
        this.finish(record, "failed", `failed to write Claude credentials: ${err instanceof Error ? err.message : String(err)}`);
        return { ...record.dto };
      }

      this.bumpStatus(record, "callback");
      await this.complete(record);
      return { ...record.dto };
    } finally {
      record.submitting = false;
    }
  }

  /** Starts a pure HTTP PKCE browser OAuth flow for Codex (no local HTTP
   * listener and no codex binary). */
  private async startCodexBrowserOAuth(
    canonicalName: string,
    configDir: string,
    spec: LoginFlowSpec,
  ): Promise<LoginFlowDto> {
    const directStore = await this.isDirectGatewayStore();
    const gatewayKey = directStore ? undefined : await readFolderGatewayKey("codex", configDir);
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const state = randomBytes(32).toString("base64url");
    const authUrl = buildCodexAuthorizeUrl({ codeChallenge, state });
    const nowIso = new Date(this.now()).toISOString();
    const dto: LoginFlowDto = {
      flowId: randomUUID(),
      toolName: "codex",
      identity: canonicalName,
      status: "waiting",
      mode: "oauth",
      authUrl,
      acceptsPaste: true,
      ...(spec.instruction ? { instruction: spec.instruction } : {}),
      startedAt: nowIso,
      updatedAt: nowIso,
    };
    const record: FlowRecord = {
      dto,
      configDir,
      credentialPaths: this.credentialPaths("codex", configDir),
      ...(gatewayKey ? { gatewayKey } : {}),
      codexOAuth: { codeVerifier, state },
      outputTail: "",
      done: false,
    };
    this.flows.set(dto.flowId, record);
    record.timeout = setTimeout(() => {
      if (record.done || record.adopting) return;
      this.finish(record, "failed", `login flow timed out after ${Math.round(this.flowTimeoutMs / 60_000)} minutes`);
    }, this.flowTimeoutMs);
    record.timeout.unref?.();
    this.prune();
    return { ...record.dto };
  }

  /** The gateway console has no Kimi CLI. Keep device authorisation and the new login in memory. */
  private async startKimiDeviceOAuth(identity: string, configDir: string, spec: LoginFlowSpec): Promise<LoginFlowDto> {
    const startedAt = new Date(this.now()).toISOString();
    const deviceAbort = new AbortController();
    const record: FlowRecord = {
      dto: {
        flowId: randomUUID(), toolName: "kimi", identity, status: "starting", mode: "oauth",
        acceptsPaste: false, startedAt, updatedAt: startedAt,
        ...(spec.instruction ? { instruction: spec.instruction } : {}),
      },
      configDir, credentialPaths: [], deviceAbort, outputTail: "", done: false,
    };
    this.flows.set(record.dto.flowId, record);
    this.prune();
    const expire = () => {
      if (record.adopting || record.done) return;
      deviceAbort.abort();
      this.finish(record, "failed", "Kimi sign-in expired. Select Reauthenticate to start again.");
    };
    record.timeout = setTimeout(expire, this.flowTimeoutMs);
    record.timeout.unref?.();
    try {
      const { status, data } = await kimiDeviceRequest(this.oauthFetch, deviceAbort.signal);
      if (record.done) return { ...record.dto };
      const url = kimiVerificationUrl(data.verification_uri_complete) ?? kimiVerificationUrl(data.verification_uri);
      const code = data.device_code;
      const userCode = data.user_code;
      if (status !== 200 || !url || typeof code !== "string" || !code.trim() || typeof userCode !== "string" || !userCode.trim()) {
        this.finish(record, "failed", `Kimi did not issue a valid device code (HTTP ${status}).`);
        return { ...record.dto };
      }
      const expires = Number(data.expires_in) * 1000;
      const remaining = this.flowTimeoutMs - (this.now() - Date.parse(startedAt));
      if (Number.isFinite(expires) && expires > 0 && expires < remaining) {
        clearTimeout(record.timeout);
        record.timeout = setTimeout(expire, expires);
        record.timeout.unref?.();
      }
      record.dto.authUrl = url;
      record.dto.deviceCode = userCode;
      this.bumpStatus(record, "waiting");
      // RFC 8628 specifies five seconds if the device endpoint omits the polling interval.
      const seconds = Number(data.interval);
      const interval = this.devicePollIntervalMs ?? (Number.isFinite(seconds) && seconds > 0 ? seconds : 5) * 1000;
      void this.pollKimiDevice(record, code, interval, deviceAbort.signal);
    } catch {
      this.finish(record, "failed", "Could not obtain a sign-in code from Kimi. Try again.");
    }
    return { ...record.dto };
  }

  private async pollKimiDevice(record: FlowRecord, code: string, interval: number, signal: AbortSignal): Promise<void> {
    try {
      while (await sleepAbortable(interval, signal)) {
        if (record.done || signal.aborted) return;
        const { status, data } = await kimiDeviceRequest(this.oauthFetch, signal, code);
        if (record.done || signal.aborted) return;
        if (status === 200) {
          const content = kimiLoginContent(data, this.now());
          if (!content) return this.finish(record, "failed", "Kimi returned an incomplete login. Sign in again.");
          await this.completeWithContent(record, { "kimi-code.json": content });
          return;
        }
        if (data.error === "authorization_pending") continue;
        if (data.error === "slow_down") {
          interval += 5_000; // RFC 8628 section 3.5
          continue;
        }
        const reason = data.error === "expired_token" ? "expired" : data.error === "access_denied" ? "was denied" : `failed (HTTP ${status})`;
        return this.finish(record, "failed", `Kimi sign-in ${reason}. Select Reauthenticate to start again.`);
      }
    } catch {
      this.finish(record, "failed", "Could not complete Kimi sign-in. Try again.");
    }
  }

  /** Starts a pure HTTP device-code OAuth flow for Codex: requests a user code
   * from OpenAI, surfaces the verification URL and one-time code, and polls in
   * the background until approved, expired, or cancelled. */
  private async startCodexDeviceOAuth(
    canonicalName: string,
    configDir: string,
    spec: LoginFlowSpec,
  ): Promise<LoginFlowDto> {
    const directStore = await this.isDirectGatewayStore();
    const gatewayKey = directStore ? undefined : await readFolderGatewayKey("codex", configDir);
    const nowIso = new Date(this.now()).toISOString();
    const dto: LoginFlowDto = {
      flowId: randomUUID(),
      toolName: "codex",
      identity: canonicalName,
      status: "starting",
      mode: "oauth",
      acceptsPaste: false,
      ...(spec.instruction ? { instruction: spec.instruction } : {}),
      startedAt: nowIso,
      updatedAt: nowIso,
    };
    const deviceAbort = new AbortController();
    const record: FlowRecord = {
      dto,
      configDir,
      credentialPaths: this.credentialPaths("codex", configDir),
      ...(gatewayKey ? { gatewayKey } : {}),
      deviceAbort,
      outputTail: "",
      done: false,
    };
    this.flows.set(dto.flowId, record);

    let response: Response;
    try {
      response = await this.oauthFetch(OPENAI_CODEX_DEVICE_USERCODE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ client_id: OPENAI_CODEX_CLIENT_ID }),
        redirect: "error",
        signal: AbortSignal.any([deviceAbort.signal, AbortSignal.timeout(15_000)]),
      });
    } catch (err) {
      this.finish(record, "failed", `Codex device code request failed: ${err instanceof Error ? err.message : String(err)}`);
      this.prune();
      return { ...record.dto };
    }

    let parsed: Record<string, unknown> = {};
    try {
      const raw = (await response.json()) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      // Non-JSON body handled below.
    }

    if (!response.ok) {
      const { code, description } = parseOAuthError(parsed);
      if (code) record.dto.errorCode = code;
      const detail = [code, description].filter(Boolean).join(": ");
      this.finish(
        record,
        "failed",
        detail ? `Codex device code request rejected (HTTP ${response.status}): ${detail}` : `Codex device code request rejected (HTTP ${response.status})`,
      );
      this.prune();
      return { ...record.dto };
    }

    const deviceAuthId = typeof parsed.device_auth_id === "string" && parsed.device_auth_id.trim() ? parsed.device_auth_id.trim() : undefined;
    const rawUserCode = typeof parsed.user_code === "string" ? parsed.user_code : typeof parsed.usercode === "string" ? parsed.usercode : undefined;
    const userCode = rawUserCode?.trim() || undefined;
    if (!deviceAuthId || !userCode) {
      this.finish(record, "failed", "Codex device code response was missing device_auth_id or user_code");
      this.prune();
      return { ...record.dto };
    }

    const rawInterval = typeof parsed.interval === "number" ? parsed.interval : typeof parsed.interval === "string" ? Number.parseInt(parsed.interval, 10) : NaN;
    const intervalMs = this.devicePollIntervalMs ?? Math.max(1_000, (Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : 5) * 1_000);

    record.dto.authUrl = OPENAI_CODEX_DEVICE_VERIFICATION_URL;
    record.dto.deviceCode = userCode;
    this.bumpStatus(record, "waiting");

    record.timeout = setTimeout(() => {
      if (record.done || record.adopting) return;
      deviceAbort.abort();
      this.finish(record, "failed", `login flow timed out after ${Math.round(this.flowTimeoutMs / 60_000)} minutes`);
    }, this.flowTimeoutMs);
    record.timeout.unref?.();

    void this.pollCodexDeviceCode(record, deviceAuthId, userCode, intervalMs, deviceAbort.signal);

    this.prune();
    return { ...record.dto };
  }

  /** Background polling loop for Codex HTTP device-code flow. */
  private async pollCodexDeviceCode(
    record: FlowRecord,
    deviceAuthId: string,
    userCode: string,
    intervalMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    let waitMs = intervalMs;
    while (!record.done && !signal.aborted) {
      const waited = await sleepAbortable(waitMs, signal);
      if (!waited || record.done || signal.aborted) return;

      let response: Response;
      try {
        response = await this.oauthFetch(OPENAI_CODEX_DEVICE_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ device_auth_id: deviceAuthId, user_code: userCode }),
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        });
      } catch (err) {
        if (signal.aborted || record.done) return;
        this.finish(record, "failed", `Codex device polling failed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }

      if (signal.aborted || record.done) return;

      // 403 / 404 means the user has not completed authorisation yet; 429 slows down.
      if (response.status === 403 || response.status === 404) {
        await response.body?.cancel?.().catch(() => undefined);
        continue;
      }
      if (response.status === 429) {
        await response.body?.cancel?.().catch(() => undefined);
        waitMs = Math.min(waitMs * 2, 30_000);
        continue;
      }

      let parsed: Record<string, unknown> = {};
      try {
        const raw = (await response.json()) as unknown;
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          parsed = raw as Record<string, unknown>;
        }
      } catch {
        // Non-JSON body handled below.
      }

      if (!response.ok) {
        const { code, description } = parseOAuthError(parsed);
        if (code) record.dto.errorCode = code;
        const detail = [code, description].filter(Boolean).join(": ");
        this.finish(
          record,
          "failed",
          detail ? `Codex device authorisation failed (HTTP ${response.status}): ${detail}` : `Codex device authorisation failed (HTTP ${response.status})`,
        );
        return;
      }

      const authorizationCode = typeof parsed.authorization_code === "string" && parsed.authorization_code.trim() ? parsed.authorization_code.trim() : undefined;
      const codeVerifier = typeof parsed.code_verifier === "string" && parsed.code_verifier.trim() ? parsed.code_verifier.trim() : undefined;
      if (!authorizationCode || !codeVerifier) {
        this.finish(record, "failed", "Codex device token response was missing authorization_code or code_verifier");
        return;
      }

      await this.exchangeAndPersistCodexTokens(record, {
        code: authorizationCode,
        codeVerifier,
        redirectUri: OPENAI_CODEX_DEVICE_CALLBACK_URI,
      });
      return;
    }
  }

  /** Exchanges a pasted Codex localhost callback URL via PKCE and persists the
   * resulting `auth.json` either directly to the gateway store or atomically to
   * disk in local mode. */
  private async completeCodexBrowserOAuth(record: FlowRecord, rawInput: string): Promise<LoginFlowDto> {
    const oauth = record.codexOAuth!;
    const { code } = parseCodexOAuthCallback(rawInput, oauth.state);
    if (record.submitting) {
      throw new HttpError(409, "token exchange is already in progress");
    }
    record.submitting = true;
    try {
      await this.exchangeAndPersistCodexTokens(record, {
        code,
        codeVerifier: oauth.codeVerifier,
        redirectUri: OPENAI_CODEX_REDIRECT_URI,
      });
      return { ...record.dto };
    } finally {
      record.submitting = false;
    }
  }

  /** Shared Codex OAuth authorization_code -> tokens exchange and persistence. */
  private async exchangeAndPersistCodexTokens(
    record: FlowRecord,
    params: { code: string; codeVerifier: string; redirectUri: string },
  ): Promise<void> {
    let response: Response;
    try {
      response = await this.oauthFetch(OPENAI_CODEX_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: params.code,
          redirect_uri: params.redirectUri,
          client_id: OPENAI_CODEX_CLIENT_ID,
          code_verifier: params.codeVerifier,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      this.finish(record, "failed", `Codex token exchange failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    let parsed: Record<string, unknown> = {};
    try {
      const raw = (await response.json()) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      // Non-JSON body handled below.
    }

    if (!response.ok) {
      const { code, description } = parseOAuthError(parsed);
      if (code) record.dto.errorCode = code;
      const detail = [code, description].filter(Boolean).join(": ");
      this.finish(
        record,
        "failed",
        detail ? `Codex token exchange rejected (HTTP ${response.status}): ${detail}` : `Codex token exchange rejected (HTTP ${response.status})`,
      );
      return;
    }

    const accessToken = typeof parsed.access_token === "string" && parsed.access_token.trim() ? parsed.access_token.trim() : undefined;
    if (!accessToken) {
      this.finish(record, "failed", "Codex token exchange returned no access_token");
      return;
    }
    const idToken = typeof parsed.id_token === "string" && parsed.id_token.trim() ? parsed.id_token.trim() : undefined;
    const refreshToken = typeof parsed.refresh_token === "string" && parsed.refresh_token.trim() ? parsed.refresh_token.trim() : undefined;

    const authContent = buildCodexAuthPayload(
      {
        ...(idToken ? { id_token: idToken } : {}),
        access_token: accessToken,
        ...(refreshToken ? { refresh_token: refreshToken } : {}),
      },
      this.now(),
    );

    if (await this.isDirectGatewayStore()) {
      this.bumpStatus(record, "callback");
      await this.completeWithContent(record, { "auth.json": authContent });
      return;
    }

    try {
      await this.ensureDir(record.configDir);
      await writeFileAtomic(join(record.configDir, "auth.json"), authContent, 0o600);
    } catch (err) {
      this.finish(record, "failed", `failed to write Codex credentials: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    this.bumpStatus(record, "callback");
    await this.complete(record);
  }

  /** True when pure HTTP OAuth flows should persist credentials straight into
   * the PostgreSQL gateway store with zero pod disk writes. */
  private async isDirectGatewayStore(): Promise<boolean> {
    if (this.adoptLoginContent) return true;
    if (this.hasCustomAdoptLogin) return false;
    return gatewayModeActive(this.gatewayStoreDeps);
  }

  /** Validates the pasted localhost callback URL and replays it against
   * codex's listener on this host. Follows same-port loopback redirects
   * (codex redirects `/auth/callback` to `/success` and only exits after
   * `/success` is fetched), while never following external redirects. */
  private async replayCodexCallback(record: FlowRecord, pasted: string): Promise<LoginFlowDto> {
    const target = record.dto.authUrl ? codexCallbackTarget(record.dto.authUrl) : undefined;
    if (!target) throw new HttpError(409, "codex has not printed its sign-in URL yet; wait for it to appear");
    const query = validateCodexCallback(pasted, target);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let url: string | undefined = `http://127.0.0.1:${target.port}/auth/callback${query}`;
    try {
      for (let hop = 0; hop < 3 && url; hop++) {
        let res: {
          status: number;
          headers?: { get(name: string): string | null };
          body?: { cancel?: () => Promise<unknown> | unknown } | null;
        };
        try {
          res = await this.httpFetch(url, {
            redirect: "manual",
            signal: controller.signal,
          });
        } catch (err) {
          // A follow-up hop failing after `/auth/callback` already succeeded means
          // the listener already shut down and exited.
          if (hop > 0) break;
          throw err;
        }
        try {
          await res.body?.cancel?.();
        } catch {
          // Ignore body cancel errors when the local listener closes immediately.
        }
        if (res.status >= 400) {
          throw new HttpError(502, `codex's callback listener rejected the address (HTTP ${res.status}); start the sign-in again`);
        }
        url =
          res.status >= 300 && res.status < 400
            ? localCodexRedirect(res.headers?.get("location"), target.port)
            : undefined;
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(409, "could not reach codex's callback listener on this host; the login process may have ended");
    } finally {
      clearTimeout(timer);
    }
    await this.poll(record);
    if (!record.done) this.touch(record);
    return { ...record.dto };
  }

  /** Matches an active flow by OAuth `state` from GET /auth/callback and
   * completes it without manual copy/paste. Returns undefined when no flow
   * holds this state. */
  async handleCallback(params: OAuthCallbackParams): Promise<LoginFlowDto | undefined> {
    if (!params.state) return undefined;
    let matched: FlowRecord | undefined;
    for (const record of this.flows.values()) {
      const state = flowState(record.dto.authUrl);
      if (state && safeEqual(state, params.state)) {
        matched = record;
        break;
      }
    }
    if (!matched) return undefined;
    if (matched.done) throw new HttpError(409, `login flow already ${matched.dto.status}`);
    if (matched.callbackClaimed) {
      throw new HttpError(409, "this sign-in already received its callback; start again if it failed");
    }
    if (params.error) {
      throw new HttpError(400, "the provider reported that the sign-in was refused or cancelled; start again");
    }
    if (!params.code) {
      throw new HttpError(400, "the callback has no authorisation code; start again");
    }
    if (!matched.dto.acceptsPaste) {
      throw new HttpError(400, `${matched.dto.toolName}'s login flow does not accept an OAuth callback`);
    }
    if (matched.codexOAuth) {
      matched.callbackClaimed = true;
      const callbackUrl = `${OPENAI_CODEX_REDIRECT_URI}?code=${encodeURIComponent(params.code)}&state=${encodeURIComponent(params.state)}`;
      return this.completeCodexBrowserOAuth(matched, callbackUrl);
    }
    if (matched.localCallback) {
      const target = matched.dto.authUrl ? codexCallbackTarget(matched.dto.authUrl) : undefined;
      if (!target) throw new HttpError(409, "codex has not printed its sign-in URL yet; wait for it to appear");
      matched.callbackClaimed = true;
      const callbackUrl = `http://127.0.0.1:${target.port}/auth/callback?code=${encodeURIComponent(params.code)}&state=${encodeURIComponent(params.state)}`;
      return this.replayCodexCallback(matched, callbackUrl);
    }
    matched.callbackClaimed = true;
    return this.submit(matched.dto.flowId, params.code);
  }

  cancel(flowId: string): LoginFlowDto {
    const record = this.flows.get(flowId);
    if (!record) throw new HttpError(404, `unknown login flow "${flowId}"`);
    if (record.done) return { ...record.dto };
    if (record.adopting) throw new HttpError(409, "the sign-in is already finished and is being handed to the gateway; it cannot be cancelled now");
    record.deviceAbort?.abort();
    this.killChild(record);
    this.finish(record, "cancelled");
    return { ...record.dto };
  }

  stop(): void {
    for (const record of this.flows.values()) {
      this.clearTimers(record);
      if (!record.done && !record.adopting) {
        record.deviceAbort?.abort();
        this.killChild(record);
        this.finish(record, "cancelled");
      }
    }
  }

  private requireActive(flowId: string): FlowRecord {
    const record = this.flows.get(flowId);
    if (!record) throw new HttpError(404, `unknown login flow "${flowId}"`);
    if (record.done) throw new HttpError(409, `login flow already ${record.dto.status}`);
    return record;
  }

  /** Session-marker vars are stripped for the same reason exec.ts strips
   * them for wrappers: a daemon running inside a coding-agent session must
   * never look like a nested launch to the real binary (the documented
   * nested-session hang). The identity's own config vars are applied last
   * and always win. TERM is forced for PTY mode so Ink renders. */
  private childEnv(cfg: ToolConfig, configDir: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (/^(CLAUDE|CODEX|GROK|AI_AGENT|CRUSH|OPENCODE_(?:SERVER_PASSWORD|SERVER_USERNAME|CLIENT))/i.test(key)) continue;
      if (key === "AI_PROFILE_SWITCHER_SESSION" || key === "GROK_MEMORY") continue;
      env[key] = value;
    }
    for (const extra of cfg.extraEnvVarNames ?? []) {
      env[extra.name] = extra.subdir ? `${configDir}/${extra.subdir}` : configDir;
    }
    env[cfg.envVarName] = configDir;
    if (env.TERM === undefined || env.TERM === "" || env.TERM === "dumb") env.TERM = "xterm-256color";
    return env;
  }

  private ptyCommandLine(realBin: string, args: string[]): string[] {
    const quoted = [realBin, ...args].map(shellQuote).join(" ");
    return [this.scriptBin as string, "-qfec", quoted, "/dev/null"];
  }

  private onOutput(record: FlowRecord, text: string): void {
    if (record.done) return;
    record.outputTail = `${record.outputTail}${text}`.slice(-2_000);
    const signals = extractFlowSignals(record.outputTail);
    const { url } = signals;
    // The browser flow's URL carries a long state value that can look like a
    // device code; that flow has none.
    const deviceCode = record.localCallback ? undefined : signals.deviceCode;
    let changed = false;
    if (url && url !== record.dto.authUrl) {
      record.dto.authUrl = url;
      changed = true;
    }
    if (deviceCode && deviceCode !== record.dto.deviceCode) {
      record.dto.deviceCode = deviceCode;
      changed = true;
    }
    if (changed) this.bumpStatus(record, "waiting");
    this.touch(record);
  }

  private async poll(record: FlowRecord): Promise<void> {
    if (record.done) return;
    try {
      const fingerprint = await this.fingerprint(record.credentialPaths);
      if (
        fingerprint !== undefined &&
        fingerprint !== record.fingerprint &&
        (record.dto.status === "starting" || record.dto.status === "waiting")
      ) {
        record.fingerprint = fingerprint;
        this.bumpStatus(record, "callback");
      } else if (fingerprint !== undefined) {
        record.fingerprint = fingerprint;
      }
    } catch {
      // Probe failures never break the flow.
    }
  }

  private onExit(record: FlowRecord, code: number | null | undefined): void {
    if (record.done) return;
    if (code === 0) {
      void this.complete(record);
      return;
    }
    // A credential write already observed means the login itself worked;
    // a non-zero exit after that is cleanup noise, not a failed login.
    if (record.dto.status === "callback" && record.fingerprint !== record.initialFingerprint) {
      void this.complete(record);
      return;
    }
    const tail = record.outputTail
      .split(/\r?\n/)
      .map((line) => line.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, ""))
      .filter((line) => line.trim().length > 0)
      .slice(-2)
      .join(" | ");
    this.finish(
      record,
      "failed",
      tail ? tail : `login process exited with code ${code ?? "unknown"}`,
    );
  }

  /** A sign-in finished: on a gateway-routed identity the new login is handed to the gateway before the flow reads completed. */
  private async complete(record: FlowRecord): Promise<void> {
    await this.finishAdoption(record, () =>
      this.adoptLogin(record.dto.toolName as ToolConfig["toolName"], record.dto.identity, record.configDir, record.gatewayKey),
    );
  }

  /** Direct-to-store completion for pure HTTP OAuth flows in gateway mode: writes
   * credential contents directly to PostgreSQL with zero pod disk writes. */
  private async completeWithContent(record: FlowRecord, files: Record<string, string>): Promise<void> {
    await this.finishAdoption(record, () =>
      this.adoptLoginContent
        ? this.adoptLoginContent(record.dto.toolName as ToolConfig["toolName"], record.dto.identity, files)
        : gatewayAdoptLoginContent(record.dto.toolName as ToolConfig["toolName"], record.dto.identity, files, this.gatewayStoreDeps),
    );
  }

  private async finishAdoption(record: FlowRecord, adopt: () => Promise<AdoptResult | undefined>): Promise<void> {
    // The switch runs to the end whatever the clock or the user says: the flow must not read "timed out" or "cancelled" meanwhile.
    record.adopting = true;
    this.clearTimers(record);
    let result: AdoptResult | undefined;
    try {
      result = await adopt();
    } catch {
      result = { outcome: "error", message: "signed in, but handing the new login to the gateway failed" };
    }
    if (result) {
      record.dto.gateway = { outcome: result.outcome, message: result.message, ...(result.accountChange ? { accountChange: result.accountChange } : {}) };
      // Kept for older readers: only a message the owner must act on.
      if (result.outcome !== "adopted") record.dto.note = result.message;
    }
    this.finish(record, "completed");
    if (!result || result.outcome === "adopted") {
      try {
        this.onSignedIn?.(record.dto.toolName, record.dto.identity);
      } catch {
        // A trigger failure never changes the sign-in result.
      }
    }
  }

  private bumpStatus(record: FlowRecord, status: LoginFlowStatus): void {
    if (record.done || record.dto.status === status) return;
    record.dto.status = status;
    this.touch(record);
  }

  private finish(record: FlowRecord, status: LoginFlowStatus, error?: string): void {
    if (record.done) return;
    record.done = true;
    this.clearTimers(record);
    record.dto.status = status;
    if (error) record.dto.error = redact(error);
    record.dto.updatedAt = new Date(this.now()).toISOString();
    record.dto.endedAt = record.dto.updatedAt;
    if (!error && status === "failed") {
      record.dto.error = "login process exited with an error";
    }
  }

  private touch(record: FlowRecord): void {
    record.dto.updatedAt = new Date(this.now()).toISOString();
  }

  private killChild(record: FlowRecord): void {
    const child = record.child;
    if (!child || record.killTimer) return;
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
    record.killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }, 3_000);
    record.killTimer.unref?.();
  }

  private clearTimers(record: FlowRecord): void {
    if (record.timer) clearInterval(record.timer);
    if (record.timeout) clearTimeout(record.timeout);
    if (record.killTimer) clearTimeout(record.killTimer);
    record.timer = undefined;
    record.timeout = undefined;
    record.killTimer = undefined;
  }

  private prune(): void {
    const nowMs = this.now();
    const cutoff = new Date(nowMs - this.keepEndedMs).toISOString();
    for (const [flowId, record] of this.flows) {
      if (record.done && (record.dto.endedAt ?? "") < cutoff) this.flows.delete(flowId);
    }
    const ended = [...this.flows.values()].filter((record) => record.done).sort((a, b) =>
      (a.dto.endedAt ?? "").localeCompare(b.dto.endedAt ?? ""),
    );
    for (const record of ended.slice(0, Math.max(0, ended.length - this.maxEndedFlows))) {
      this.flows.delete(record.dto.flowId);
    }
  }
}

function flowState(authUrl: string | undefined): string | undefined {
  if (!authUrl) return undefined;
  try {
    return new URL(authUrl).searchParams.get("state") ?? undefined;
  } catch {
    return undefined;
  }
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
