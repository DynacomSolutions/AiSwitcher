import { access, chmod, constants as fsConstants, mkdir, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { appTokenKey, readSecretsKey } from "../../cli/gateway/secrets-file.ts";
import { deriveT3ConnectProxyUrl } from "../../cli/gateway/t3-proxy.ts";
import { GATEWAY_TOKEN_PREFIX } from "../../identities/claude-gateway-entry.ts";
import { buildCodexGatewayAuth, configureCodexGatewayHome, readCodexGatewayHomeApp } from "../../identities/codex-gateway-home.ts";
import { writeFileAtomic } from "../../identities/pool/fs.ts";
import { t3Paths } from "../../identities/t3-anthropic-proxy.ts";
import { acpRelayPaths, isGeneratedZcode } from "../../identities/t3-acp-relay.ts";
import { fetchGatewayModels, zcodeLauncherOriginal, zcodeHasModelRules, ZCODE_GATEWAY_PROVIDER_ID, type GatewayModel } from "../../identities/t3-gateway-models.ts";
import { applyT3Instance, flushSettingsBatch, keyOrderMoves, loadSettingsBatch, stable, type InstanceDriver, type SettingsBatch, type T3InstanceOptions } from "../../identities/t3-instance.ts";
import { syncT3UsageCredentials } from "../../identities/t3-usage-credentials.ts";
import { aisNpmDir } from "../../shared/ais-home.ts";
import { loadClaudeIdentities, noThirdPartyNames, t3ClaudeSource } from "../../shared/t3-claude-source.ts";
import { grokTwinNative, isGrokTwinEntry, isManagedInstanceId, isNativeGeminiId, orderInstanceIds, planT3Instances, type GatewayApp, type PlannedInstance } from "./plan.ts";
import { AGY_APP_ENV, AGY_BINARY, AGY_ENV, AGY_NATIVE_AUTH_METHOD, AGY_NATIVE_BIN_ENV, agyNativeBin, agyNativeBinProblem, AGY_GATEWAY_AUTH_TYPE, AGY_GATEWAY_COMMAND_ARGS, AGY_GATEWAY_ENV, AGY_PASSTHROUGH_GATE, type AgyForm, agyCommandArgs, agyLoginFilePath, AGY_NO_PROXY_EXTRA_ENV, agyNoProxyEntries, agyPlaceholderLoginText, agyProxyUrl, agySettingsPath, agySettingsText, legacyGeminiEnvPath } from "./agy.ts";
import { zcodeEnvironment, zcodeLauncherOf, zcodeLauncherText, zcodeProviderFileOf, zcodeProviderFileText } from "./zcode.ts";

/**
 * Makes T3 Code's provider instances match the live gateway app list (`GET /apps`). The caller reads the list each time: nothing here
 * keeps a list of pools or identities. Instances that the plan owns are created or updated with the existing writers
 * (`applyT3Instance`), the ones the app list no longer asks for are removed, and every other instance (the user's own, ZCode,
 * T3's defaults) is left alone. A settings backup is kept for every change.
 */

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);
const parseJson = (text: string): Json | undefined => {
  try {
    return obj(JSON.parse(text));
  } catch {
    return undefined;
  }
};

export interface SyncT3InstancesOptions {
  /** The app list, read live by the caller. Never reused between runs. */
  apps: readonly GatewayApp[];
  /** Gateway proxy base, e.g. https://<host>/gateway. The instance URL is `<root>/<app>`. */
  gatewayRoot: string;
  /** `host` (default): T3 on a machine with ~/.local/bin binaries. `pod`: T3 in a cluster pod, agent binaries under `binaryDir`. */
  flavour?: "host" | "pod";
  binaryDir?: string;
  home?: string;
  env?: Record<string, string | undefined>;
  /** Folder that holds one home folder per instance. Default `<T3 home>/gateway` (a pod: its mounted gateway homes). */
  gatewayDir?: string;
  secretsPath?: string;
  /** A folder that holds one token file per app (`<dir>/<app>`), as in a pod. Without it the secrets file is read. */
  tokenDir?: string;
  /** Gives the token of one app, read live from the gateway by the caller. Wins over `tokenDir` and the secrets file. Undefined: skip the app. */
  tokenFor?: (app: string) => Promise<string | undefined>;
  /** The gateway CONNECT proxy URL for agy (`HTTPS_PROXY` of a gemini instance). Default: the environment variable AIS_GATEWAY_CONNECT_PROXY_URL, else the gateway base on port 47132. */
  connectProxyUrl?: string;
  /** Reads the gateway model list (`GET <app>/models`) into the ZCode provider file of a Z.AI instance. Without it (or when it fails) an entry is made or moved only if the file already lists models; otherwise the item is `skipped` and the entry stays as it is. */
  fetch?: typeof fetch;
  /** Leave an instance that already exists exactly as it is. Only missing ones are made, and a Z.AI entry of the earlier `glm-acp-agent` form is still moved to ZCode. The pools-first key order still applies (it moves keys only). The pod run of the cluster does not set it. */
  onlyMissing?: boolean;
  check?: boolean;
  now?: () => number;
}

export interface SyncItem {
  id: string;
  status: "created" | "updated" | "current" | "removed" | "skipped" | "failed";
  detail?: string;
}

const ACP_AGENT: Record<string, { agentId: string; label: string; binary: string }> = {
  "acp-kimi": { agentId: "kimi-code", label: "Kimi", binary: "kimi" },
  // Gemini runs the Antigravity CLI (`agy acp`) as a local ACP command, not a registry agent (see ./agy.ts). Its entry is built apart.
  "acp-gemini": { agentId: "agy", label: "Gemini", binary: AGY_BINARY },
};

const TITLE = (s: string): string => s.split(/[-_]/).map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join(" ");
const PROVIDER_LABEL: Record<string, string> = { claude: "Claude", codex: "Codex", grok: "Grok", kimi: "Kimi", zai: "Z.AI", opencode: "OpenCode Go", gemini: "Gemini" };
const displayName = (p: PlannedInstance): string => `${p.who === "pool" ? "Pool" : TITLE(p.who)} (${PROVIDER_LABEL[p.provider] ?? p.provider})`;

async function fileText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Writes a file only when its text differs. Returns true when it changed. */
async function putFile(path: string, content: string, mode: number, check: boolean): Promise<boolean> {
  const have = await fileText(path);
  const same = have === content && ((await stat(path)).mode & 0o777) === mode;
  if (same) return false;
  if (!check) {
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(path, content);
    await chmod(path, mode);
  }
  return true;
}

/** Deletes a file that should not exist. Returns true when it existed (and, outside check mode, was removed). */
async function removeFile(path: string, check: boolean): Promise<boolean> {
  if ((await fileText(path)) === undefined) return false;
  if (!check) await rm(path, { force: true });
  return true;
}

interface Ctx {
  o: SyncT3InstancesOptions;
  home: string;
  t3Home: string;
  settingsPath: string;
  /** The whole run works on this in-memory copy of settings.json and writes it once at the end. */
  batch: SettingsBatch;
  flavour: "host" | "pod";
  bin: (name: string) => string;
  check: boolean;
  now: () => number;
  /** The adapter path of the native Gemini form (`AIS_GATEWAY_AGY_NATIVE_BIN`), or undefined when the switch is off. */
  nativeBin: string | undefined;
}

const folderOf = (c: Ctx, id: string): string => join(c.o.gatewayDir ?? join(c.t3Home, "gateway"), id);

const instancesOf = (c: Ctx): Json => obj(c.batch.settings.providerInstances) ?? {};

/** Puts one entry into the in-memory settings (the run writes the file once). Returns whether it differs from the current one. */
async function putEntry(c: Ctx, id: string, build: (existing: Json | undefined) => Json): Promise<boolean> {
  const instances = instancesOf(c);
  const existing = obj(instances[id]);
  const entry = build(existing);
  if (stable(existing) === stable(entry)) return false;
  if (!c.check) {
    c.batch.settings.providerInstances = { ...instances, [id]: entry };
    c.batch.dirty.add(id);
  }
  return true;
}

async function hasInstance(c: Ctx, id: string): Promise<boolean> {
  return instancesOf(c)[id] !== undefined;
}

/** Display name and enabled flag: set on create only. An existing instance keeps what the user (or T3) has set. */
const lead = (existing: Json | undefined, p: PlannedInstance, suffix = ""): Json => ({
  displayName: typeof existing?.displayName === "string" ? existing.displayName : `${displayName(p)}${suffix}`,
  enabled: typeof existing?.enabled === "boolean" ? existing.enabled : true,
});

async function claudeSource(c: Ctx, id: string): Promise<T3InstanceOptions["source"]> {
  try {
    const registry = await loadClaudeIdentities(join(c.home, ".claude", "identities.json"));
    const restricted = noThirdPartyNames({ home: c.home, ...(c.o.env ? { env: c.o.env } : {}) });
    const target = t3ClaudeSource(registry, folderOf(c, id), c.t3Home, restricted);
    if (target) return { dir: target.dir, noThirdParty: target.noThirdParty, ...(target.modelHome ? { modelHome: true } : {}) };
  } catch {
    // no registry on this machine
  }
  return "none";
}

const POOL_ACCENT = "#c62d2d";
const PIN_ACCENT: Record<string, string> = { claude: "#df25eb", codex: "#c355c6" };

/** Gives a new instance the accent colour of its provider. */
async function putAccent(c: Ctx, p: PlannedInstance, item: SyncItem): Promise<SyncItem> {
  const colour = p.who === "pool" ? POOL_ACCENT : PIN_ACCENT[p.provider];
  // On create only: a colour (or the lack of one) on an existing instance is the user's.
  if (!colour || item.status !== "created" || c.check) return item;
  await putEntry(c, p.id, (existing) => (existing && typeof existing.accentColor !== "string" ? { ...existing, accentColor: colour } : (existing ?? {})));
  return item;
}

async function applyOne(c: Ctx, p: PlannedInstance): Promise<SyncItem> {
  return putAccent(c, p, await applyInstance(c, p));
}

async function applyInstance(c: Ctx, p: PlannedInstance): Promise<SyncItem> {
  // An entry of the earlier Z.AI form (the glm-acp-agent registry agent) is migrated also in this mode: it holds no ZCode folder.
  if (c.o.onlyMissing && (await hasInstance(c, p.id)) && !(p.kind === "acp-zai" && isGlmEntry(instancesOf(c)[p.id]))) return { id: p.id, status: "current" };
  const url = `${c.o.gatewayRoot.replace(/\/+$/, "")}/${p.app}`;
  const token = c.o.tokenFor ? (await c.o.tokenFor(p.app))?.trim() : c.o.tokenDir ? (await fileText(join(c.o.tokenDir, p.app)))?.trim() : await readSecretsKey(appTokenKey(p.app), c.o.secretsPath);
  if (!token || !token.startsWith(GATEWAY_TOKEN_PREFIX)) return { id: p.id, status: "skipped", detail: `no gateway token for app ${p.app}` };
  const base = { token, home: c.home, ...(c.o.gatewayDir ? { gatewayDir: c.o.gatewayDir } : {}), ...(c.o.env ? { env: c.o.env } : {}), ...(c.o.secretsPath ? { secretsPath: c.o.secretsPath } : {}), check: c.check, now: c.now };
  const viaWriter = async (driver: InstanceDriver, extra: Partial<T3InstanceOptions> = {}): Promise<SyncItem> => {
    const r = await applyT3Instance({ id: p.id, driver, app: p.app, gatewayUrl: url, name: displayName(p), binary: c.bin(driver === "claude" ? "claude" : driver), keepExisting: true, batch: c.batch, ...base, ...extra });
    return { id: p.id, status: r.status === "absent" ? "current" : r.status, ...(r.warnings?.length ? { detail: r.warnings.join("; ") } : {}) };
  };
  switch (p.kind) {
    case "claude":
      return viaWriter("claude", { source: await claudeSource(c, p.id) });
    case "grok":
      // A pod runs the real grok in the agent pod through the agent-run shim: the entry names the shim, no launcher and no token.
      return viaWriter("grok", c.flavour === "pod" ? { agentPod: true } : {});
    case "opencode":
      if (c.flavour === "host") return viaWriter("opencode");
      return applyOpencodePod(c, p);
    case "codex":
      return applyCodex(c, p, url, token);
    case "antigravity":
      return applyAntigravity(c, p);
    case "acp-zai":
      return applyZcode(c, p, url, token);
    default:
      return applyAcp(c, p, url, token);
  }
}

async function applyCodex(c: Ctx, p: PlannedInstance, url: string, token: string): Promise<SyncItem> {
  let existed = false;
  let home = folderOf(c, p.id);
  let changed = await putEntry(c, p.id, (existing) => {
    existed = existing !== undefined;
    const cfg = obj(existing?.config);
    // An existing home path is kept (the pool home may be an identity folder).
    if (typeof cfg?.homePath === "string" && cfg.homePath !== "") home = cfg.homePath;
    return { ...existing, driver: "codex", ...lead(existing, p), config: { ...cfg, binaryPath: c.bin("codex"), homePath: home } };
  });
  if (c.check) {
    // A dry run still reports a changed login: auth.json must hold the placeholder login of the current token.
    try {
      const have = await readCodexGatewayHomeApp(home);
      if ((await fileText(join(home, "auth.json"))) !== buildCodexGatewayAuth(have.app, token)) changed = true;
    } catch {
      changed = true;
    }
  } else {
    const cfgPath = join(home, "config.toml");
    if ((await fileText(cfgPath)) === undefined) {
      await mkdir(home, { recursive: true });
      await writeFileAtomic(cfgPath, `model_provider = "ais-gateway"\n\n[model_providers.ais-gateway]\nname = "AIS Gateway"\nbase_url = "${url}"\nwire_api = "responses"\nrequires_openai_auth = true\n`);
      await chmod(cfgPath, 0o600);
      changed = true;
    }
    const auth = join(home, "auth.json");
    // Rewrites config.toml and auth.json from the app token; both writes are idempotent.
    const before = await fileText(auth);
    await configureCodexGatewayHome(home, token);
    if ((await fileText(auth)) !== before) changed = true;
  }
  return { id: p.id, status: changed ? (existed ? "updated" : "created") : "current" };
}

/** Sets base_url and api_key inside [providers.gateway] of a Kimi config.toml; other tables and lines are kept. Adds a missing key. */
export function setGatewayKeys(text: string, baseUrl: string, token: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === "[providers.gateway]");
  if (start < 0) return `${text}${text.endsWith("\n") || text === "" ? "" : "\n"}[providers.gateway]\ntype = "kimi"\nbase_url = ${JSON.stringify(baseUrl)}\napi_key = ${JSON.stringify(token)}\n`;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^\s*\[/.test(lines[i]!)) { end = i; break; }
  const want: Record<string, string> = { base_url: JSON.stringify(baseUrl), api_key: JSON.stringify(token) };
  const seen = new Set<string>();
  for (let i = start + 1; i < end; i++) {
    const key = /^\s*(base_url|api_key)\s*=/.exec(lines[i]!)?.[1];
    if (key) {
      lines[i] = `${key} = ${want[key]}`;
      seen.add(key);
    }
  }
  const add = Object.keys(want).filter((k) => !seen.has(k)).map((k) => `${k} = ${want[k]}`);
  lines.splice(start + 1, 0, ...add);
  return lines.join("\n");
}

/** The config of an agy entry: a local command with the arguments of its form (`agyCommandArgs` for the google form). A registry `agentId` of an earlier (Gemini CLI) entry is dropped. */
function agyConfig(existing: Json | undefined, commandPath: string, url: string, folder: string, form: AgyForm): Json {
  const { agentId: _agentId, ...rest } = obj(existing?.config) ?? {};
  return { ...rest, source: "local", commandPath, commandArgs: form === "google" ? agyCommandArgs(url, folder) : [...AGY_GATEWAY_COMMAND_ARGS] };
}

/**
 * The form of a gemini entry. A host always gets the google form. A pod gets it only with `AGY_PASSTHROUGH_GATE=1` in the
 * environment of the sync: the cluster chart sets it after the image with the guards for the google form is live. Without the
 * gate a pod gets the gateway form of v0.5.144.
 */
function agyForm(c: Ctx): AgyForm {
  if (c.flavour === "host") return "google";
  return (c.o.env?.[AGY_PASSTHROUGH_GATE] ?? process.env[AGY_PASSTHROUGH_GATE]) === "1" ? "google" : "gateway";
}

/** The gateway CONNECT proxy URL for agy: the option, then the environment, then the gateway base (same host, port 47132). Undefined when none is known. */
function connectProxy(c: Ctx): string | undefined {
  if (c.o.connectProxyUrl) return c.o.connectProxyUrl;
  const known = c.o.env?.AIS_GATEWAY_CONNECT_PROXY_URL ?? process.env.AIS_GATEWAY_CONNECT_PROXY_URL;
  if (known?.trim()) return known.trim();
  try {
    return deriveT3ConnectProxyUrl(c.o.gatewayRoot);
  } catch {
    return undefined;
  }
}

async function applyAcp(c: Ctx, p: PlannedInstance, url: string, token: string): Promise<SyncItem> {
  const agent = ACP_AGENT[p.kind]!;
  const folder = folderOf(c, p.id);
  const host = c.flavour === "host";
  const env = (name: string, value: string) => ({ name, value, sensitive: false });
  const environment: Json[] = [];
  const details: string[] = [];
  let agy: AgyForm | undefined;
  if (p.kind === "acp-kimi") environment.push(env("KIMI_CODE_HOME", folder));
  else if (p.kind === "acp-gemini") {
    agy = agyForm(c);
    details.push(agy === "google" ? "agy form: google" : `agy form: gateway (${AGY_PASSTHROUGH_GATE} is not set)`);
    if (agy === "gateway") {
      // The gateway form of v0.5.144: agy in its gateway mode, the public Gemini API through the gateway app. A pod gets no key
      // here: the adapter reads the app from the URL variable and puts the mounted token in the process environment as
      // AGY_LLM_GATEWAY_API_KEY.
      environment.push(env(AGY_GATEWAY_ENV.home, folder), env(AGY_GATEWAY_ENV.url, url), env(AGY_GATEWAY_ENV.fileStorage, "1"));
    } else {
      // agy ignores GEMINI_HOME for its login file: `--gemini-dir` names the folder (see ./agy.ts). GEMINI_HOME stays for the cluster
      // adapter, which writes the placeholder login file of a pod there. The entry holds no AGY_LLM_GATEWAY_* variable: with them agy
      // uses its gateway mode (the public Gemini API), also with the endpoint flag. agy's own Google call (userinfo, with the bearer)
      // goes to the gateway CONNECT proxy as the user `agy`, which answers 502; NO_PROXY keeps the gateway app itself direct.
      environment.push(env(AGY_ENV.home, folder), env(AGY_ENV.fileStorage, "1"));
      const proxy = connectProxy(c);
      if (proxy) {
        // The tools agy starts inherit these variables, and the CONNECT proxy refuses every host off the agy allowlist (403): the
        // gateway and cluster names go direct. Both spellings carry the same value.
        const { value: noProxy, dropped } = agyNoProxyEntries(url, { gatewayRoot: c.o.gatewayRoot, namespace: c.o.env?.AIS_GATEWAY_NAMESPACE ?? process.env.AIS_GATEWAY_NAMESPACE, extra: c.o.env?.[AGY_NO_PROXY_EXTRA_ENV] ?? process.env[AGY_NO_PROXY_EXTRA_ENV] });
        if (dropped.length > 0) details.push(`NO_PROXY dropped: ${dropped.join(", ")}`);
        environment.push(env(AGY_ENV.proxy, agyProxyUrl(proxy)), env(AGY_ENV.noProxy, noProxy), env(AGY_ENV.noProxyLower, noProxy));
      }
      else details.push("no connect proxy URL known: set AIS_GATEWAY_CONNECT_PROXY_URL, or agy's call to Google is not blocked");
    }
  }
  const commandPath = p.kind === "acp-gemini" ? (host ? join(aisNpmDir(c.home), "bin", agent.binary) : c.bin(agent.binary)) : host ? join(c.home, ".ais", "t3", "acp", agent.agentId) : c.bin(agent.binary);
  // No ACP entry holds a secret: the token is only in a folder file (kimi `config.toml`, the Gemini login), so T3 has nothing to redact.
  let existed = false;
  let changed = await putEntry(c, p.id, (existing) => {
    existed = existing !== undefined;
    // The Gemini entry is a local command: it has no registry agent id, and T3 starts `agy acp` itself.
    const config = p.kind === "acp-gemini" ? agyConfig(existing, commandPath, url, folder, agy ?? "google") : { ...obj(existing?.config), source: "registry", agentId: agent.agentId, commandPath };
    return { ...existing, driver: "acpRegistry", ...lead(existing, p), config, environment };
  });
  if (p.kind === "acp-kimi") {
    // The folder config.toml names the gateway provider and holds the app token. Only base_url and api_key of [providers.gateway] follow
    // the gateway; every other line (the model lists of `ais gateway t3-models`) stays.
    const cfgPath = join(folder, "config.toml");
    const fresh = `[providers.gateway]\ntype = "kimi"\nbase_url = ${JSON.stringify(`${url}/v1`)}\napi_key = ${JSON.stringify(token)}\n`;
    const have = await fileText(cfgPath);
    changed = (await putFile(cfgPath, have === undefined ? fresh : setGatewayKeys(have, `${url}/v1`, token), 0o600, c.check)) || changed;
  }
  // The google form: a host knows the app token and writes the placeholder login file. A pod writes none: the cluster pod shim
  // writes it into the folder.
  if (p.kind === "acp-gemini" && agy !== undefined) changed = (await applyGeminiFolder(c, folder, agy, host ? token : undefined)) || changed;
  return { id: p.id, status: changed ? (existed ? "updated" : "created") : "current", ...(details.length > 0 ? { detail: details.join("; ") } : {}) };
}

/** True for a Z.AI entry of the earlier form: the `glm-acp-agent` registry agent. */
const isGlmEntry = (entry: unknown): boolean => obj(obj(entry)?.config)?.agentId === "glm-acp-agent";

/**
 * The Z.AI entry: the real ZCode CLI behind the ZCode ACP server, with the gateway app as its only provider (`./zcode.ts`).
 * - Folder: `<folder>/.zcode/v2/provider_config.json` (mode 0600) holds the app URL, the app token and the models. The models are the
 *   gateway's `GET <app>/models` when `fetch` is given and answers. Without a list from the gateway, the file must already have a `providerModelRules` entry of the gateway provider:
 *   otherwise nothing is made or moved (`skipped`, the old entry stays), because the bridge lists a provider's models from its `providerModelRules` and falls back to a vendor
 *   default model when it finds none. `v2/config.json` is never written.
 * - Host: needs `zcode-acp` at an absolute path (the managed npm folder, then `PATH`), else `skipped`. `commandPath` is the launcher `<folder>/zcode-launch`. After `ais gateway t3-acp` has put the relay in front of it,
 *   `commandPath` is the relay's launcher for it, and that stays.
 * - Pod: `commandPath` is the binary `zcode` of the agent shim directory. The cluster adapter starts the agent pod, which holds the
 *   token; the folder file is for the T3 pod's own model list.
 * - The entry is the same instance id as before (`t3-zai-<x>-acp`): the registry agent and its environment (`ACP_GLM_*`,
 *   `Z_AI_API_KEY`) are replaced, the `sessions` folder of the old agent is left on disk.
 */
async function applyZcode(c: Ctx, p: PlannedInstance, url: string, token: string): Promise<SyncItem> {
  const folder = folderOf(c, p.id);
  const host = c.flavour === "host";
  const details: string[] = [];
  const file = zcodeProviderFileOf(folder);
  const fileBefore = await fileText(file);
  // A model list first. ZCode has no model list of its own for a custom provider, and the bridge falls back to a vendor default
  // (the coding plan) when the file lists none, so an entry is made or moved only when the gateway list was read now or the file has one.
  let models: GatewayModel[] | undefined;
  let why = "the sync has no fetch";
  if (c.o.fetch) {
    try {
      models = await fetchGatewayModels(url, token, {}, { fetch: c.o.fetch, timeoutMs: 8000 });
    } catch (e) {
      why = e instanceof Error ? e.message : String(e);
    }
  }
  if (models === undefined) {
    const known = (() => {
      try {
        const parsed: unknown = fileBefore === undefined ? undefined : JSON.parse(fileBefore);
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? zcodeHasModelRules(parsed as Json, ZCODE_GATEWAY_PROVIDER_ID) : false;
      } catch {
        return true; // not valid JSON: the writer below fails with its own message and leaves the file as it is
      }
    })();
    if (!known) return { id: p.id, status: "skipped", detail: `no model list for the ZCode instance (${why}); the entry and the folder stay as they are` };
    details.push(`model list not read, the file keeps its own: ${why}`);
  }
  // A host needs the ZCode ACP server at an absolute path: T3 starts the launcher with its own PATH, and a bare name would break a working entry.
  let acpPath: string | undefined;
  if (host) {
    acpPath = await findZcodeAcp(c);
    if (acpPath === undefined) return { id: p.id, status: "skipped", detail: "zcode-acp is not installed (npm package zcode-acp-server): the entry stays as it is" };
  }
  let changed = await putFile(file, zcodeProviderFileText(fileBefore, url, token, models), 0o600, c.check);
  let commandPath = c.bin("zcode");
  if (host) {
    const launcher = zcodeLauncherOf(folder);
    changed = (await putFile(launcher, zcodeLauncherText(folder, acpPath!), 0o755, c.check)) || changed;
    commandPath = launcher;
    const have = obj(obj(instancesOf(c)[p.id])?.config)?.commandPath;
    if (typeof have === "string" && isGeneratedZcode(have, acpRelayPaths({ home: c.home, ...(c.o.env ? { env: c.o.env } : {}) }).launchers)) {
      const text = await fileText(have);
      if (text !== undefined && zcodeLauncherOriginal(text) === launcher) commandPath = have;
    }
  }
  let existed = false;
  changed = (await putEntry(c, p.id, (existing) => {
    existed = existing !== undefined;
    const { agentId: _agentId, ...rest } = obj(existing?.config) ?? {};
    return { ...existing, driver: "acpRegistry", ...lead(existing, p), config: { ...rest, source: "local", commandPath, commandArgs: [] }, environment: zcodeEnvironment(folder, url) };
  })) || changed;
  return { id: p.id, status: changed ? (existed ? "updated" : "created") : "current", ...(details.length > 0 ? { detail: details.join("; ") } : {}) };
}

/** The absolute path of `zcode-acp`: the managed npm folder of AIS first, then each `PATH` folder. Undefined when it is not installed. */
async function findZcodeAcp(c: Ctx): Promise<string | undefined> {
  const dirs = [join(aisNpmDir(c.home), "bin"), ...(c.o.env?.PATH ?? process.env.PATH ?? "").split(delimiter).filter((d) => d !== "" && isAbsolute(d))];
  for (const dir of dirs) {
    const path = join(dir, "zcode-acp");
    try {
      await access(path, fsConstants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch {}
  }
  return undefined;
}

/**
 * The folder of a Gemini instance. Gateway form: `antigravity-acp/settings.json` selects the `gateway` auth type (every other key
 * stays) and no login file is written. Google form: a host writes the placeholder login file (`agyPlaceholderLoginText`, mode
 * 0600) with the app token, a pod writes none. agy reads no settings file in that form, so the file of the gateway form is
 * removed. Both forms remove the `.gemini/.env` of the Gemini CLI era (a plaintext token). Nothing under the home folder of the
 * user is read or written.
 */
async function applyGeminiFolder(c: Ctx, folder: string, form: AgyForm, token: string | undefined): Promise<boolean> {
  let changed = await removeFile(legacyGeminiEnvPath(folder), c.check);
  const settings = agySettingsPath(folder);
  if (form === "gateway") return (await putFile(settings, agySettingsText(await fileText(settings)), 0o600, c.check)) || changed;
  const text = await fileText(settings);
  if (text !== undefined && obj(parseJson(text)?.auth)?.type === AGY_GATEWAY_AUTH_TYPE) changed = (await removeFile(settings, c.check)) || changed;
  if (token === undefined) return changed;
  return (await putFile(agyLoginFilePath(folder), agyPlaceholderLoginText(token), 0o600, c.check)) || changed;
}

/** The keys of an old ACP entry (and of an `antigravity` config that holds a login or a model list) that a native entry must not keep. */
const NATIVE_DROP_CONFIG = ["apiKey", "gcpProject", "gcpLocation", "customModels", "command", "commandPath", "commandArgs", "source", "agentId", "authMethodId", "distribution"] as const;

/**
 * The native Gemini entry: T3's own `antigravity` driver (`<binaryPath> --uid=`). The adapter at `binaryPath` starts agy in an agent
 * pod, which holds the gateway URL and the placeholder login. So the entry carries the app name only: no login file, no token, no
 * proxy variable, and nothing is written in the instance folder (an old folder stays; the audit reads the T3 profile folder for login files).
 */
async function applyAntigravity(c: Ctx, p: PlannedInstance): Promise<SyncItem> {
  const binaryPath = c.nativeBin!;
  let existed = false;
  const changed = await putEntry(c, p.id, (existing) => {
    existed = existing !== undefined;
    const { command: _c, commandPath: _p, commandArgs: _a, source: _s, agentId: _i, ...top } = existing ?? {};
    const config = { ...obj(existing?.config) };
    for (const key of NATIVE_DROP_CONFIG) delete config[key];
    return { ...top, driver: "antigravity", ...lead(existing, p), config: { ...config, authMethod: AGY_NATIVE_AUTH_METHOD, binaryPath }, environment: [{ name: AGY_APP_ENV, value: p.app, sensitive: false }] };
  });
  return { id: p.id, status: changed ? (existed ? "updated" : "created") : "current", detail: "gemini form: native antigravity driver" };
}

/** Pod: OpenCode chat runs as the ACP agent `opencode`, usage as the built-in driver (two instances, one app). */
async function applyOpencodePod(c: Ctx, p: PlannedInstance): Promise<SyncItem> {
  const folder = folderOf(c, p.id);
  const usageId = `${p.id}-usage`;
  const usageFolder = folderOf(c, usageId);
  const env = (name: string, value: string) => ({ name, value, sensitive: false });
  let existed = false;
  const a = await putEntry(c, p.id, (existing) => {
    existed = existing !== undefined;
    return { ...existing, driver: "acpRegistry", ...lead(existing, p, " chat"), config: { ...obj(existing?.config), source: "registry", agentId: "opencode", commandPath: c.bin("opencode") }, environment: [env("OPENCODE_CONFIG_DIR", folder), env("XDG_DATA_HOME", join(folder, "data"))] };
  });
  const b = await putEntry(c, usageId, (existing) => ({ ...existing, driver: "opencode", ...lead(existing, p), config: { ...obj(existing?.config), binaryPath: c.bin("opencode") }, environment: [env("OPENCODE_CONFIG_DIR", usageFolder), env("XDG_DATA_HOME", usageFolder)] }));
  return { id: p.id, status: a || b ? (existed ? "updated" : "created") : "current" };
}

/** Compares the live app list with settings.json and applies the difference. Never reads a cached list. */
export async function syncT3Instances(o: SyncT3InstancesOptions): Promise<SyncItem[]> {
  if (o.apps.length === 0) throw new Error("the gateway returned no gateway apps; nothing is changed");
  // The native Gemini switch. A relative value throws here, before anything is read or written.
  const requestedBin = agyNativeBin(o.env?.[AGY_NATIVE_BIN_ENV] ?? process.env[AGY_NATIVE_BIN_ENV]);
  // The adapter check T3 0.1.7 makes (see `agyNativeBinProblem`). A failed check never throws: the run goes on as if the switch were
  // not set, so a node keeps its working `-acp` entries, and one failed item says why.
  const binProblem = requestedBin === undefined ? undefined : await agyNativeBinProblem(requestedBin);
  const nativeBin = binProblem === undefined ? requestedBin : undefined;
  const home = o.home ?? homedir();
  const t3Home = t3Paths({ home, ...(o.env ? { env: o.env } : {}) }).t3Home;
  const flavour = o.flavour ?? "host";
  const binaryDir = o.binaryDir ?? "/opt/t3-agents/default";
  const settingsPath = join(t3Home, "userdata", "settings.json");
  const c: Ctx = {
    o,
    home,
    t3Home,
    settingsPath,
    batch: await loadSettingsBatch(settingsPath),
    flavour,
    bin: (name) => (flavour === "pod" ? join(binaryDir, name) : join(home, ".local", "bin", name)),
    check: o.check === true,
    now: o.now ?? Date.now,
    nativeBin,
  };
  const plan = planT3Instances(o.apps, { geminiNative: nativeBin !== undefined });
  const out: SyncItem[] = [];
  const missingBefore = new Set(plan.map((p) => p.id).filter((id) => instancesOf(c)[id] === undefined));
  if (binProblem !== undefined) out.push({ id: AGY_NATIVE_BIN_ENV, status: "failed", detail: `${binProblem}; the switch is ignored in this run: the -acp Gemini entries stay, and an existing native entry is rolled back to -acp in this run when its -acp twin is made or current` });
  for (const p of plan) {
    try {
      out.push(await applyOne(c, p));
    } catch (e) {
      out.push({ id: p.id, status: "failed", detail: e instanceof Error ? e.message : String(e) });
    }
  }
  // Remove what the app list no longer asks for. An app that is planned but skipped or failed keeps its instance.
  const keep = new Set(plan.map((p) => p.id));
  if (flavour === "pod") for (const p of plan) if (p.kind === "opencode") keep.add(`${p.id}-usage`);
  const managed = (id: string): boolean => isManagedInstanceId(id, { planned: keep.has(id), entry: instancesOf(c)[id] }) || (flavour === "pod" && /^t3-opencode-.+-usage$/.test(id));
  // Two Gemini forms of one instance never stay together. The `-acp` entry goes once its native twin was made or is current (switch
  // on). A native-shaped entry goes once its `-acp` twin was made or is current (switch off, or a failed adapter check: the rollback).
  // The twin replaces it, so these ids are outside the "more than half" guard below. A twin that was skipped or failed keeps the old entry.
  // Grok has one direction only: the `-acp` twin of an earlier release goes once its native instance `t3-grok-<x>` is in place.
  const grokNativeOf = (id: string): string | undefined => (isGrokTwinEntry(instancesOf(c)[id]) ? grokTwinNative(id) : undefined);
  const twinOf = (id: string): string | undefined => {
    const grokNative = grokNativeOf(id);
    if (grokNative !== undefined) return keep.has(grokNative) ? grokNative : undefined;
    if (/^t3-gemini-.+-acp$/.test(id)) {
      const native = id.slice(0, -"-acp".length);
      return nativeBin !== undefined && keep.has(native) ? native : undefined;
    }
    return isNativeGeminiId(id) && !keep.has(id) && keep.has(`${id}-acp`) ? `${id}-acp` : undefined;
  };
  // With `onlyMissing` an existing entry is left as it is ("current" without a repair), so it is not a replacement: only an entry made in this run is.
  const twinOk = (twin: string): boolean => {
    const item = out.find((i) => i.id === twin);
    return item !== undefined && item.status !== "skipped" && item.status !== "failed" && (!c.o.onlyMissing || missingBefore.has(twin));
  };
  const managedIds = Object.keys(instancesOf(c)).filter((id) => managed(id) && twinOf(id) === undefined);
  const stale = managedIds.filter((id) => !keep.has(id));
  // A short or wrong app list must not wipe the instances: no removal when the plan holds no T3 app, or when it would remove more than half.
  const refuse = stale.length > 0 && (plan.length === 0 || (stale.length >= 2 && stale.length > managedIds.length / 2));
  const replaced = Object.keys(instancesOf(c)).filter((id) => managed(id) && twinOf(id) !== undefined && twinOk(twinOf(id)!));
  // A twin whose native instance is planned but not ready (skipped, failed, or left as it was by `onlyMissing`) stays, and the run says so.
  for (const id of Object.keys(instancesOf(c))) {
    if (grokNativeOf(id) !== undefined && twinOf(id) !== undefined && !replaced.includes(id)) out.push({ id, status: "skipped", detail: `kept: the native instance ${twinOf(id)} is not ready` });
  }
  for (const id of [...replaced, ...stale]) {
    if (refuse && !replaced.includes(id)) {
      out.push({ id, status: "skipped", detail: plan.length === 0 ? "removal refused: the app list holds no T3 app" : "removal refused: it would remove more than half of the gateway instances" });
      continue;
    }
    try {
      // A user who ran Grok through the twin keeps running it: the native instance then becomes enabled. A twin that was disabled changes nothing.
      const grokNative = replaced.includes(id) ? grokNativeOf(id) : undefined;
      const twinEnabled = grokNative !== undefined && obj(instancesOf(c)[id])?.enabled === true;
      const r = await applyT3Instance({ id, driver: "claude", app: "", gatewayUrl: "", home, ...(o.env ? { env: o.env } : {}), check: c.check, remove: true, now: c.now, batch: c.batch });
      const item: SyncItem = { id, status: r.status === "removed" ? "removed" : "current" };
      if (twinEnabled && r.status === "removed" && (c.check || obj(instancesOf(c)[grokNative!]) !== undefined)) {
        if (!c.check && obj(instancesOf(c)[grokNative!]) !== undefined) await putEntry(c, grokNative!, (existing) => ({ ...existing, enabled: true }));
        item.detail = `${grokNative} becomes enabled (the twin was enabled)`;
      }
      out.push(item);
    } catch (e) {
      out.push({ id, status: "failed", detail: e instanceof Error ? e.message : String(e) });
    }
  }
  if (nativeBin !== undefined) {
    // T3 then makes no hourly model-manifest fetch (a call to a third-party host). Other top-level keys stay.
    const have = c.batch.settings.enableProviderUpdateChecks === false;
    if (!have && !c.check) c.batch.topLevel = { ...c.batch.topLevel, enableProviderUpdateChecks: false };
    out.push({ id: "enableProviderUpdateChecks", status: have ? "current" : "updated" });
  }
  // T3 Code lists the instances in key order: the pools go first. This moves keys only, so it also runs with `onlyMissing`
  // (a hand-started run; pods run without it): that mode adds no instance and changes no field, and the order is the one part its owner needs to see.
  const keys = Object.keys(instancesOf(c));
  // An extra item shows only when the order changes, so a run on a settled file reports what it did before.
  if (keyOrderMoves(keys, orderInstanceIds)) out.push({ id: "instance-order", status: "updated", detail: "pools first" });
  if (!c.check) {
    // One write for the whole run: the file is read again here and only the instances this run touched are merged in.
    await flushSettingsBatch(settingsPath, c.batch, join(t3Home, "backups"), c.now(), orderInstanceIds);
    // The usage logins (grok, opencode) read the instances from the file, so they run after it is written.
    try {
      const usage = await syncT3UsageCredentials({ home, ...(o.env ? { env: o.env } : {}), ...(o.secretsPath ? { secretsPath: o.secretsPath } : {}), ...(o.tokenFor ? { tokenFor: o.tokenFor } : {}), ...(o.tokenDir ? { tokenDir: o.tokenDir } : {}), ...(flavour === "pod" ? { agentPod: true } : {}) });
      for (const r of usage) {
        const item = out.find((i) => i.id === r.id);
        if (item && r.status === "updated" && item.status === "current") item.status = "updated";
      }
    } catch (e) {
      out.push({ id: "usage-credentials", status: "failed", detail: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}
