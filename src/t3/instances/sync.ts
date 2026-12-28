import { access, chmod, constants as fsConstants, mkdir, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { appTokenKey, readSecretsKey } from "../../cli/gateway/secrets-file.ts";
import { GATEWAY_TOKEN_PREFIX } from "../../identities/claude-gateway-entry.ts";
import { buildCodexGatewayAuth, codexGatewayHomeProblem, configureCodexGatewayHome, isLoopbackUrl, readCodexGatewayHomeApp, stripUrlCredentials } from "../../identities/codex-gateway-home.ts";
import { writeFileAtomic } from "../../identities/pool/fs.ts";
import { t3Paths } from "../../identities/t3-anthropic-proxy.ts";
import { acpRelayPaths, isGeneratedZcode } from "../../identities/t3-acp-relay.ts";
import { fetchGatewayModels, zcodeLauncherOriginal, zcodeHasModelRules, ZCODE_GATEWAY_PROVIDER_ID, type GatewayModel } from "../../identities/t3-gateway-models.ts";
import { applyT3Instance, flushSettingsBatch, loadSettingsBatch, stable, type InstanceDriver, type SettingsBatch, type T3InstanceOptions } from "../../identities/t3-instance.ts";
import { syncT3UsageCredentials } from "../../identities/t3-usage-credentials.ts";
import { aisNpmDir } from "../../shared/ais-home.ts";
import { loadClaudeIdentities, noThirdPartyNames, t3ClaudeSource } from "../../shared/t3-claude-source.ts";
import { alternateFormTarget, isManagedInstanceId, isPodUsageCompanionId, legacyTwinTarget, planT3Instances, providerSpecOf, type GatewayApp, type InstanceKind, type PlannedInstance, heldInstanceIds } from "./plan.ts";
import { AGY_APP_ENV, AGY_ENV, AGY_GATEWAY_COMMAND_ARGS, AGY_GATEWAY_ENV, AGY_HOST_ACP_PROBLEM, AGY_NATIVE_AUTH_METHOD, AGY_NATIVE_BIN_ENV, AGY_NATIVE_DROP_CONFIG, agyAcpLaunch, agyAppToken, agyInstanceEnabled, agyNativeBin, agyNativeBinProblem, agyPassthroughIgnored, AGY_DISABLED_DETAIL, AGY_PASSTHROUGH_GATE, AGY_PASSTHROUGH_WARNING, isAgyOverrideVariable, isAgyProxyVariable } from "./agy.ts";
import { planAgyProfile, readAgyLegacyEnv, readAgyProfile } from "./agy-profile.ts";
import { instanceFileStat, stageInstanceFiles, type InstanceFileTransaction } from "./file-transaction.ts";
import { installOpencodeWebsearchPlugin } from "./opencode-websearch.ts";
import { withT3InstanceSyncLock } from "./sync-lock.ts";
import { auditGeminiEntry } from "./audit.ts";
import { GEMINI_QUOTA_MARKER, GEMINI_QUOTA_SOURCE_ID, planQuotaSource, planQuotaSourceRemoval, quotaKeyHash, type GeminiQuotaSource } from "./quota-source.ts";
import { SUBQ_TOKEN_FILE, subqOpencodeText } from "./subq.ts";
import { LOCALLLM_TOKEN_FILE, localllmOpencodeText } from "./localllm.ts";
import { localLlmContextLimit, localLlmOutputLimit } from "../../gateway/providers/localllm.ts";
import { BASALT_TOKEN_FILE, basaltOpencodeText } from "./basalt.ts";
import { fetchGeminiOpencodeModels, GEMINI_OPENCODE_TOKEN_FILE, geminiOpencodeModels, geminiOpencodeText } from "./gemini-opencode.ts";
import { basaltContextLimit, basaltOutputLimit } from "../../gateway/providers/basalt.ts";
import { zcodeEnvironment, zcodeLauncherOf, zcodeLauncherText, zcodeProviderFileOf, zcodeProviderFileText } from "./zcode.ts";

/**
 * Makes T3 Code's provider instances match the live gateway app list (`GET /apps`). The caller reads the list each time: nothing here
 * keeps a list of pools or identities. Instances that the plan owns are created or updated with the existing writers
 * (`applyT3Instance`), the ones the app list no longer asks for are removed, and every other instance (the user's own, ZCode,
 * T3's defaults) is left alone. A settings backup is kept for every change.
 */

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);
export interface SyncT3InstancesOptions {
  /** The app list, read live by the caller. Never reused between runs. */
  apps: readonly GatewayApp[];
  /** Gateway proxy base, e.g. https://<host>/gateway. The instance URL is `<root>/<app>`. */
  gatewayRoot: string;
  /** `host` (default): T3 on a machine with ~/.local/bin binaries. `pod`: T3 in a cluster pod, agent binaries under `binaryDir`. */
  flavour?: "host" | "pod";
  binaryDir?: string;
  /** Tests only, see `AgyLaunchOptions.googleForm`. Never set by the CLI or the live sync. */
  googleForm?: boolean;
  home?: string;
  env?: Record<string, string | undefined>;
  /** Folder that holds one home folder per instance. Default `<T3 home>/gateway` (a pod: its mounted gateway homes). */
  gatewayDir?: string;
  secretsPath?: string;
  /** A folder that holds one token file per app (`<dir>/<app>`), as in a pod. Without it the secrets file is read. */
  tokenDir?: string;
  /** Gives the token of one app, read live from the gateway by the caller. Wins over `tokenDir` and the secrets file. Undefined: skip the app. */
  tokenFor?: (app: string) => Promise<string | undefined>;
  /** Reads the gateway model list (`GET <app>/models`) into the ZCode provider file of a Z.AI instance. Without it (or when it fails) an entry is made or moved only if the file already lists models; otherwise the item is `skipped` and the entry stays as it is. */
  fetch?: typeof fetch;
  /** Where T3 reads the Gemini limits (the `http` usage limit source, quota-source.ts). Without it the sync leaves `usageLimitSources` alone. */
  quotaSource?: GeminiQuotaSource;
  /** Keep existing instances, except for managed Gemini launch repairs, the earlier Z.AI migration, and legacy registry SubQ entries. */
  onlyMissing?: boolean;
  check?: boolean;
  /** Scoped token writes share the rollback boundary of the settings publication. */
  stageTokens?: (apps: ReadonlySet<string>) => Promise<InstanceFileTransaction | undefined>;
  now?: () => number;
}

export interface SyncItem {
  id: string;
  status: "created" | "updated" | "current" | "removed" | "skipped" | "failed";
  detail?: string;
}

const TITLE = (s: string): string => s.split(/[-_]/).map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join(" ");
/** The star puts every pool first: T3 Code sorts each driver's list by display name (docs/agents/gateway.md, "Order in T3 Code"). */
const POOL_MARK = "★ ";
const labelName = (p: PlannedInstance, label: string): string => `${p.who === "pool" ? "Pool" : TITLE(p.who)} (${label})`;
/** The OpenCode form of Gemini (Google AI Ultra logins) is named apart from the Antigravity form, so the two pools are told apart. */
const kindLabel = (p: PlannedInstance, label: string): string => (p.kind === "opencode-gemini" ? `${label} OpenCode` : label);
const baseName = (p: PlannedInstance): string => labelName(p, kindLabel(p, providerSpecOf(p.provider)?.label ?? p.provider));
/** The name a new instance gets. A pool carries the star, a pin does not. */
const displayName = (p: PlannedInstance): string => `${p.who === "pool" ? POOL_MARK : ""}${baseName(p)}`;
/** The name this tool generated before the star. An existing pool entry with exactly this name is renamed. Pins never were renamed. */
const earlierName = (p: PlannedInstance, suffix = ""): string | undefined => (p.who === "pool" ? `${baseName(p)}${suffix}` : undefined);
/** Earlier names this tool generated (pre-star pool names and previous provider labels). */
function isEarlierName(existing: string, p: PlannedInstance, suffix = ""): boolean {
  if (existing === earlierName(p, suffix)) return true;
  for (const oldLabel of providerSpecOf(p.provider)?.earlierLabels ?? []) {
    const base = labelName(p, oldLabel);
    if (existing === `${p.who === "pool" ? POOL_MARK : ""}${base}${suffix}`) return true;
    if (p.who === "pool" && existing === `${base}${suffix}`) return true;
  }
  return false;
}
/** An existing name stays, unless it is an earlier generated name: that one becomes the current generated name. */
const keepName = (existing: string, p: PlannedInstance, suffix: string): string => (isEarlierName(existing, p, suffix) ? `${displayName(p)}${suffix}` : existing);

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
  files: InstanceFileTransaction[];
  /** Restore markers to delete once the settings write succeeded (never in a dry run). */
  markerClears: string[];
  /** Ids whose entry this run enables again after an earlier disable of the sync itself. */
  revived: Set<string>;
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

/** Display name and enabled flag: set on create only. An existing instance keeps what the user (or T3) has set, except the earlier generated name of a pool, which gets the star. */
const lead = (existing: Json | undefined, p: PlannedInstance, suffix = ""): Json => ({
  displayName: typeof existing?.displayName === "string" ? keepName(existing.displayName, p, suffix) : `${displayName(p)}${suffix}`,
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

/** Gives a new instance the accent colour of its provider. */
async function putAccent(c: Ctx, p: PlannedInstance, item: SyncItem): Promise<SyncItem> {
  const colour = p.who === "pool" ? POOL_ACCENT : providerSpecOf(p.provider)?.pinAccent;
  // On create only: a colour (or the lack of one) on an existing instance is the user's.
  if (!colour || item.status !== "created" || c.check) return item;
  await putEntry(c, p.id, (existing) => (existing && typeof existing.accentColor !== "string" ? { ...existing, accentColor: colour } : (existing ?? {})));
  return item;
}

interface ProtocolDriverHandler {
  /** Uses Gemini's token and failure lifecycle. */
  readonly geminiLifecycle?: boolean;
  /** Legacy entry detector: when true, `onlyMissing` still migrates the entry. */
  readonly isLegacyEntry?: (entry: unknown) => boolean;
  /** When true, skipping a legacy entry for a fixed reason becomes a `failed` item. */
  readonly failOnLegacySkip?: boolean;
  /** Required gateway API style (e.g. ZCode requires `anthropic`). */
  readonly requiredStyle?: string;
  readonly wrongStyleDetail?: (p: PlannedInstance) => string;
  /** Optional flavour rejection (e.g. Gemini ACP on `host`). */
  readonly rejectFlavour?: (c: Ctx, p: PlannedInstance) => Promise<SyncItem | undefined>;
  /** Retains an existing profile credential under `onlyMissing` instead of staging a new token. */
  readonly retainCredentialOnOnlyMissing?: boolean;
  /** Creates and retains a pod `<id>-usage` companion instance. */
  readonly podUsageCompanion?: boolean;
  /** Applies the planned instance to settings.json and its instance folder. */
  readonly apply: (c: Ctx, p: PlannedInstance, url: string, token: string) => Promise<SyncItem>;
}

async function viaWriter(c: Ctx, p: PlannedInstance, url: string, token: string, driver: InstanceDriver, extra: Partial<T3InstanceOptions> = {}): Promise<SyncItem> {
  const base = {
    token,
    home: c.home,
    ...(c.o.gatewayDir ? { gatewayDir: c.o.gatewayDir } : {}),
    ...(c.o.env ? { env: c.o.env } : {}),
    ...(c.o.secretsPath ? { secretsPath: c.o.secretsPath } : {}),
    ...(p.models?.length ? { models: [...p.models] } : {}),
    check: c.check,
    now: c.now,
  };
  const r = await applyT3Instance({
    id: p.id,
    driver,
    app: p.app,
    gatewayUrl: url,
    name: displayName(p),
    ...(earlierName(p) ? { renameFrom: earlierName(p) } : {}),
    binary: c.bin(driver === "claude" ? "claude" : driver),
    keepExisting: true,
    batch: c.batch,
    ...base,
    ...extra,
  });
  return { id: p.id, status: r.status === "absent" ? "current" : r.status, ...(r.warnings?.length ? { detail: r.warnings.join("; ") } : {}) };
}

/** Declarative protocol-driver dispatch table indexed by `InstanceKind`. */
const PROTOCOL_DRIVERS: Readonly<Record<InstanceKind, ProtocolDriverHandler>> = {
  claude: {
    apply: async (c, p, url, token) => viaWriter(c, p, url, token, "claude", { source: await claudeSource(c, p.id) }),
  },
  grok: {
    // A native `grok` entry (T3 before 0.1.14) migrates in place to the `acpRegistry` entry, also under `onlyMissing`.
    isLegacyEntry: (entry) => obj(entry)?.driver === "grok",
    // A pod runs the real grok in the agent pod through the agent-run shim: the entry names the shim, no launcher and no token.
    apply: (c, p, url, token) => viaWriter(c, p, url, token, "grok", c.flavour === "pod" ? { agentPod: true } : {}),
  },
  opencode: {
    podUsageCompanion: true,
    apply: (c, p, url, token) => (c.flavour === "host" ? viaWriter(c, p, url, token, "opencode") : applyOpencodePod(c, p, url)),
  },
  codex: {
    apply: applyCodex,
  },
  antigravity: {
    geminiLifecycle: true,
    apply: (c, p, _url, token) => applyAntigravity(c, p, token),
  },
  "acp-zai": {
    isLegacyEntry: (entry) => isGlmEntry(entry),
    failOnLegacySkip: true,
    requiredStyle: "anthropic",
    wrongStyleDetail: (p) => `app ${p.app} is ${p.style} style; the Z.AI ACP instance needs an anthropic-style app, so the instance is unchanged`,
    apply: applyZcode,
  },
  "acp-gemini": {
    geminiLifecycle: true,
    rejectFlavour: async (c, p) => {
      if (c.flavour !== "host") return undefined;
      await cleanRetainedGemini(c, p.id, true);
      return { id: p.id, status: "failed", detail: AGY_HOST_ACP_PROBLEM };
    },
    apply: applyGeminiAcp,
  },
  "acp-kimi": {
    retainCredentialOnOnlyMissing: true,
    apply: applyKimiAcp,
  },
  "opencode-subq": {
    isLegacyEntry: (entry) => isLegacySubqEntry(entry),
    apply: applyOpencodeSubq,
  },
  "opencode-localllm": {
    isLegacyEntry: (entry) => isLegacySubqEntry(entry),
    apply: applyOpencodeLocalllm,
  },
  "opencode-basalt": {
    isLegacyEntry: (entry) => isLegacySubqEntry(entry),
    apply: applyOpencodeBasalt,
  },
  "opencode-gemini": {
    apply: applyOpencodeGemini,
  },
};

/** Every OpenCode ACP instance on a host gets the AIS web search plugin, so its `websearch` tool uses DonSeTch and shows no provider form. */
const OPENCODE_KINDS: ReadonlySet<InstanceKind> = new Set(["opencode", "opencode-gemini", "opencode-subq", "opencode-localllm", "opencode-basalt"]);

async function applyOne(c: Ctx, p: PlannedInstance): Promise<SyncItem> {
  const item = await putAccent(c, p, legacyNotMigrated(c, p, await applyInstance(c, p)));
  if (!OPENCODE_KINDS.has(p.kind) || item.status === "failed" || item.status === "skipped") return item;
  try {
    if (await installOpencodeWebsearchPlugin(folderOf(c, p.id), c.check) && item.status === "current") item.status = "updated";
  } catch (e) {
    return { ...item, status: "failed", detail: `web search plugin: ${e instanceof Error ? e.message : String(e)}` };
  }
  return item;
}

/**
 * An entry of the earlier form that a skip leaves unchanged is a broken entry (the `glm-acp-agent` form posts Chat Completions to the app).
 * A skip for a fixed reason (no token, wrong app style) is a failure then, so the run is loud. A skip that ends by itself stays a skip:
 * no model list (the gateway is down) and no `zcode-acp` (`ais upgrade` installs it), so a run in those states must not fail.
 */
function legacyNotMigrated(c: Ctx, p: PlannedInstance, item: SyncItem): SyncItem {
  if (item.status !== "skipped" || !(item.detail?.startsWith("no gateway token") === true || item.detail?.includes(" style; ") === true)) return item;
  if (!PROTOCOL_DRIVERS[p.kind].failOnLegacySkip) return item;
  const existing = instancesOf(c)[p.id];
  if (existing === undefined || !PROTOCOL_DRIVERS[p.kind].isLegacyEntry?.(existing)) return item;
  return { ...item, status: "failed", detail: `the entry of the earlier form is not migrated: ${item.detail ?? "skipped"}` };
}

async function applyInstance(c: Ctx, p: PlannedInstance): Promise<SyncItem> {
  const handler = PROTOCOL_DRIVERS[p.kind];
  const gemini = handler.geminiLifecycle === true;
  const existing = instancesOf(c)[p.id];
  if (!gemini && c.o.onlyMissing && existing !== undefined && !handler.isLegacyEntry?.(existing)) {
    return { id: p.id, status: "current" };
  }
  if (handler.requiredStyle && p.style !== handler.requiredStyle) {
    return {
      id: p.id,
      status: "skipped",
      detail: handler.wrongStyleDetail?.(p) ?? `app ${p.app} is ${p.style} style; ${p.id} needs a ${handler.requiredStyle}-style app`,
    };
  }
  const rejected = await handler.rejectFlavour?.(c, p);
  if (rejected) return rejected;
  const url = `${c.o.gatewayRoot.replace(/\/+$/, "")}/${p.app}`;
  const token = gemini
    ? await agyAppToken(c.o, p.app)
    : c.o.tokenFor
      ? (await c.o.tokenFor(p.app))?.trim()
      : c.o.tokenDir
        ? (await fileText(join(c.o.tokenDir, p.app)))?.trim()
        : await readSecretsKey(appTokenKey(p.app), c.o.secretsPath);
  if (!token || !token.startsWith(GATEWAY_TOKEN_PREFIX)) {
    const detail = `no gateway token for app ${p.app}`;
    return gemini ? failGemini(c, p.id, detail) : { id: p.id, status: "skipped", detail };
  }
  return handler.apply(c, p, url, token);
}

const DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT = 200000;

/** Ensures top-level `model_auto_compact_token_limit` is present in a Codex config.toml without overwriting an existing value. */
function ensureCodexAutoCompactLimit(text: string): string {
  const lines = text.split("\n");
  for (const line of lines) {
    if (/^\s*\[/.test(line)) break;
    if (/^\s*model_auto_compact_token_limit\s*=/.test(line)) return text;
  }
  const firstTable = lines.findIndex((line) => /^\s*\[/.test(line));
  const setting = `model_auto_compact_token_limit = ${DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT}`;
  if (firstTable < 0) return `${text}${text.endsWith("\n") || text === "" ? "" : "\n"}${setting}\n`;
  let insertAt = firstTable;
  while (insertAt > 0 && lines[insertAt - 1]!.trim() === "") insertAt--;
  lines.splice(insertAt, 0, setting);
  return lines.join("\n");
}

/**
 * Resolves the credential-free HTTPS gateway root used for `chatgpt_base_url` (`<root>/<app>/backend-api`).
 *
 * - When `T3_CODEX_GATEWAY_URL` is set, it is treated as a gateway root (e.g. `https://gw.example/gateway`),
 *   validated as a credential-free HTTPS URL (or loopback) with no query/fragment; invalid overrides fail before
 *   any file is written.
 * - Otherwise, if `c.o.gatewayRoot` is a valid HTTPS URL (without query/fragment), its credential-free root is used.
 * - `[model_providers.ais-gateway].base_url` is preserved in-cluster so agent traffic stays in-cluster while
 *   Codex 0.180.0's `chatgpt_base_url` probe always sees a credential-free HTTPS origin.
 */
function resolveCodexChatgptBase(c: Ctx): { chatgptBase?: string; error?: string } {
  const rawOverride = (c.o.env?.T3_CODEX_GATEWAY_URL ?? (c.o.env === undefined ? process.env.T3_CODEX_GATEWAY_URL : undefined))?.trim();
  if (rawOverride !== undefined && rawOverride !== "") {
    let parsed: URL;
    try {
      parsed = new URL(rawOverride);
    } catch {
      return { error: "T3_CODEX_GATEWAY_URL is not a valid URL" };
    }
    if (parsed.search !== "" || parsed.hash !== "") {
      return { error: "T3_CODEX_GATEWAY_URL must not contain a query or fragment" };
    }
    if (parsed.protocol !== "https:" && !isLoopbackUrl(rawOverride)) {
      return { error: "T3_CODEX_GATEWAY_URL must use https:// (or a loopback URL)" };
    }
    return { chatgptBase: stripUrlCredentials(rawOverride).replace(/\/+$/, "") };
  }
  const root = c.o.gatewayRoot.trim();
  try {
    const parsed = new URL(root);
    if (parsed.protocol === "https:" && parsed.search === "" && parsed.hash === "") {
      return { chatgptBase: stripUrlCredentials(root).replace(/\/+$/, "") };
    }
  } catch {
    // Non-URL gatewayRoot falls through to the existing config.toml base_url.
  }
  return {};
}

async function applyCodex(c: Ctx, p: PlannedInstance, url: string, token: string): Promise<SyncItem> {
  const resolved = resolveCodexChatgptBase(c);
  if (resolved.error) return { id: p.id, status: "failed", detail: resolved.error };
  const { chatgptBase } = resolved;
  let existed = false;
  let home = folderOf(c, p.id);
  let changed = await putEntry(c, p.id, (existing) => {
    existed = existing !== undefined;
    const cfg = obj(existing?.config);
    // An existing home path is kept (the pool home may be an identity folder).
    if (typeof cfg?.homePath === "string" && cfg.homePath !== "") home = cfg.homePath;
    return { ...existing, driver: "codex", ...lead(existing, p), config: { ...cfg, binaryPath: c.bin("codex"), homePath: home, ...(p.models?.length ? { customModels: [...p.models] } : {}) } };
  });
  if (c.check) {
    try {
      const have = await readCodexGatewayHomeApp(home);
      if (
        await codexGatewayHomeProblem(home, { chatgptBase }) ||
        ensureCodexAutoCompactLimit(have.text) !== have.text ||
        (await fileText(join(home, "auth.json"))) !== buildCodexGatewayAuth(have.app, token)
      ) changed = true;
    } catch {
      changed = true;
    }
  } else {
    const cfgPath = join(home, "config.toml");
    const existingCfg = await fileText(cfgPath);
    if (existingCfg === undefined) {
      await mkdir(home, { recursive: true });
      const cleanBaseUrl = stripUrlCredentials(url).replace(/\/+$/, "");
      await writeFileAtomic(cfgPath, `model_provider = "ais-gateway"\nmodel_auto_compact_token_limit = ${DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT}\n\n[model_providers.ais-gateway]\nname = "AIS Gateway"\nbase_url = ${JSON.stringify(cleanBaseUrl)}\nwire_api = "responses"\nrequires_openai_auth = true\n`);
      await chmod(cfgPath, 0o600);
      changed = true;
    } else {
      const withLimit = ensureCodexAutoCompactLimit(existingCfg);
      if (withLimit !== existingCfg) {
        const mode = (await stat(cfgPath)).mode & 0o777;
        await writeFileAtomic(cfgPath, withLimit);
        await chmod(cfgPath, mode);
        changed = true;
      }
    }
    const auth = join(home, "auth.json");
    // Rewrites config.toml and auth.json from the app token; both writes are idempotent.
    const before = await fileText(auth);
    const { configChanged } = await configureCodexGatewayHome(home, token, { chatgptBase });
    if (configChanged || (await fileText(auth)) !== before) changed = true;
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

function keepAgyEnvironment(entry: Json | undefined, keep: (name: string) => boolean): unknown[] {
  return (Array.isArray(entry?.environment) ? entry.environment : []).filter((item) => {
    const name = obj(item)?.name;
    return typeof name === "string" && !isAgyProxyVariable(name) && keep(name);
  });
}

/**
 * Marker of a disable that this sync made (not the user): `<instance folder>/.ais-sync-disabled`, mode 0600, no secret. A later run
 * that succeeds for the id reads it, enables the entry again in the gateway form and deletes it. A disable by the user has no marker.
 */
const SYNC_DISABLED_MARKER = ".ais-sync-disabled";
const markerOf = (c: Ctx, id: string): string => join(folderOf(c, id), SYNC_DISABLED_MARKER);
const MARKER_FAILED = "the restore marker could not be written: enable the entry again in T3 after the cause is fixed";
async function hasMarker(c: Ctx, id: string): Promise<boolean> {
  return (await stat(markerOf(c, id)).catch(() => undefined))?.isFile() === true;
}

async function cleanRetainedGemini(c: Ctx, id: string, disable: boolean): Promise<{ markerFailed: boolean }> {
  const entry = obj(instancesOf(c)[id]);
  if (!entry) return { markerFailed: false };
  const config = obj(entry.config);
  const gatewayMode = entry.driver === "acpRegistry" && JSON.stringify(config?.commandArgs) === JSON.stringify(AGY_GATEWAY_COMMAND_ARGS);
  // An ACP entry that is not in gateway mode (an earlier Google form) must not stay enabled without its proxy. Native and gateway-form entries keep their state.
  const googleForm = entry.driver === "acpRegistry" && !gatewayMode;
  // The sync's own disable is reversible: it leaves a marker. An entry that is already disabled is the user's choice and gets none.
  const ownDisable = googleForm && !disable && agyInstanceEnabled(entry);
  await putEntry(c, id, () => {
    const environment = keepAgyEnvironment(entry, (name) => !isAgyOverrideVariable(name) || (gatewayMode && name === AGY_GATEWAY_ENV.url && !disable));
    const { apiKey: _apiKey, ...configWithoutKey } = config ?? {};
    return { ...entry, ...(disable || googleForm ? { enabled: false } : {}), ...(config ? { config: configWithoutKey } : {}), ...(Array.isArray(entry.environment) ? { environment } : {}) };
  });
  if (!ownDisable || c.check) return { markerFailed: false };
  try {
    await mkdir(folderOf(c, id), { recursive: true });
    await writeFileAtomic(markerOf(c, id), "disabled by the AIS instance sync after a failed run; the next successful run enables the entry again\n");
    await chmod(markerOf(c, id), 0o600);
    return { markerFailed: false };
  } catch {
    return { markerFailed: true };
  }
}

/** The failed item of a Gemini entry: the retained entry is cleaned first, and a marker failure is said in the detail. */
async function failGemini(c: Ctx, id: string, detail: string): Promise<SyncItem> {
  const { markerFailed } = await cleanRetainedGemini(c, id, false);
  return { id, status: "failed", detail: markerFailed ? `${detail}; ${MARKER_FAILED}` : detail };
}

const agyEnv = (name: string, value: string): Json => ({ name, value, sensitive: false });

async function applyGeminiAcp(c: Ctx, p: PlannedInstance, url: string, token: string): Promise<SyncItem> {
  const folder = folderOf(c, p.id);
  const launch = agyAcpLaunch(c.o, url, folder);
  const form = launch.form === "google" ? AGY_ENV : AGY_GATEWAY_ENV;
  const environment = [agyEnv(form.home, folder)];
  if (launch.form === "gateway") environment.push(agyEnv(AGY_GATEWAY_ENV.url, url));
  else environment.push(agyEnv(AGY_ENV.fileStorage, "1"));
  const managed = new Set<string>([...Object.values(AGY_ENV), ...Object.values(AGY_GATEWAY_ENV), "AGY_ACP_FORCE_FILE_STORAGE", "AGY_CLI_FORCE_FILE_STORAGE"]);

  const existing = obj(instancesOf(c)[p.id]);
  const { agentId: _agentId, command: _command, apiKey: _apiKey, ...config } = obj(existing?.config) ?? {};
  const kept = keepAgyEnvironment(existing, (name) => !managed.has(name.toUpperCase()) && !isAgyOverrideVariable(name));
  // An earlier failed run disabled this entry and left a marker: this run enables it again (a disable without a marker is the user's).
  const marked = existing !== undefined && await hasMarker(c, p.id);
  const revive = marked && !agyInstanceEnabled(existing);
  const candidate = {
    ...existing, driver: "acpRegistry", ...lead(existing, p),
    config: { ...config, source: "local", commandPath: launch.commandPath, commandArgs: launch.commandArgs },
    environment: [...environment, ...kept],
    ...(revive ? { enabled: true } : {}),
  };

  const { profile, edits } = planAgyProfile(await readAgyProfile(folder, url, launch.form), launch.form);
  const context = { folder, t3Home: c.t3Home, gatewayRoot: c.o.gatewayRoot, options: c.o, token, allowDisabled: true };
  const before = await auditGeminiEntry(p, candidate, { ...context, profile });
  if (before.verdict !== "pass") return failGemini(c, p.id, before.reason ?? "Gemini profile validation failed");

  if (!c.check && edits.length > 0) {
    const transaction = await stageInstanceFiles(edits, "Gemini profile");
    const after = await auditGeminiEntry(p, candidate, context);
    if (after.verdict !== "pass") {
      await transaction.rollback();
      return failGemini(c, p.id, after.reason ?? "Gemini profile validation failed");
    }
    c.files.push(transaction);
  }
  const entryChanged = await putEntry(c, p.id, () => candidate);
  if (marked) {
    // The marker goes after the settings write succeeded, and never in a dry run.
    if (revive) c.revived.add(p.id);
    if (!c.check) c.markerClears.push(p.id);
  }
  return { id: p.id, status: entryChanged || edits.length > 0 ? (existing ? "updated" : "created") : "current", detail: `agy form: ${launch.form}` };
}

async function applyKimiAcp(c: Ctx, p: PlannedInstance, url: string, token: string): Promise<SyncItem> {
  const folder = folderOf(c, p.id);
  const commandPath = c.flavour === "host" ? join(c.home, ".ais", "t3", "acp", "kimi-code") : c.bin("kimi");
  const existed = await hasInstance(c, p.id);
  const cfgPath = join(folder, "config.toml");
  const snapshot = await instanceFileStat(cfgPath);
  if (snapshot && !snapshot.isFile()) throw new Error("Kimi profile config.toml must be a regular file");
  const have = snapshot ? await readFile(cfgPath, "utf8") : undefined;
  const fresh = `[providers.gateway]\ntype = "kimi"\nbase_url = ${JSON.stringify(`${url}/v1`)}\napi_key = ${JSON.stringify(token)}\n`;
  const next = have === undefined ? fresh : setGatewayKeys(have, `${url}/v1`, token);
  const profileChanged = !snapshot || next !== have || (snapshot.mode & 0o777) !== 0o600;
  if (profileChanged && !c.check) {
    c.files.push(await stageInstanceFiles([{ file: { path: cfgPath, ...(snapshot ? { stat: snapshot } : {}) }, text: next }], "Kimi profile"));
  }
  const changed = await putEntry(c, p.id, (existing) => ({
    ...existing, driver: "acpRegistry", ...lead(existing, p),
    config: { ...obj(existing?.config), source: "registry", agentId: "kimi-code", commandPath },
    environment: [{ name: "KIMI_CODE_HOME", value: folder, sensitive: false }],
  }));
  return { id: p.id, status: changed || profileChanged ? (existed ? "updated" : "created") : "current" };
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
  let zcodePath: string | undefined;
  if (host) {
    acpPath = await findZcodeBinary(c, "zcode-acp");
    if (acpPath === undefined) return { id: p.id, status: "skipped", detail: "zcode-acp is not installed (npm package zcode-acp-server): the entry stays as it is" };
    // The ACP server finds the CLI through ZCODE_BIN or the PATH that T3 gives, which lacks the managed folder: name it in the launcher.
    zcodePath = await findZcodeBinary(c, "zcode");
  }
  let changed = await putFile(file, zcodeProviderFileText(fileBefore, url, token, models), 0o600, c.check);
  let commandPath = c.bin("zcode");
  if (host) {
    const launcher = zcodeLauncherOf(folder);
    changed = (await putFile(launcher, zcodeLauncherText(folder, acpPath!, zcodePath), 0o755, c.check)) || changed;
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

/** The absolute path of a ZCode binary (`zcode-acp`, `zcode`): the managed npm folder of AIS first, then each `PATH` folder. Undefined when it is not installed. */
async function findZcodeBinary(c: Ctx, name: "zcode-acp" | "zcode"): Promise<string | undefined> {
  const dirs = [join(aisNpmDir(c.home), "bin"), ...(c.o.env?.PATH ?? process.env.PATH ?? "").split(delimiter).filter((d) => d !== "" && isAbsolute(d))];
  for (const dir of dirs) {
    const path = join(dir, name);
    try {
      await access(path, fsConstants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch {}
  }
  return undefined;
}

/** True for a SubQ entry of the earlier form: the shared `opencode` registry agent. */
const isLegacySubqEntry = (entry: unknown): boolean => {
  const cfg = obj(obj(entry)?.config);
  return cfg?.source === "registry" || cfg?.agentId !== undefined;
};

/** Fetches live OpenAI-compatible models from `GET <url>/models` when `c.o.fetch` is provided. */
async function fetchOpenAiGatewayModels(c: Ctx, url: string, token: string): Promise<{ listed?: GatewayModel[]; note?: string }> {
  if (!c.o.fetch) return {};
  try {
    const listed = await fetchGatewayModels(url, token, {}, { fetch: c.o.fetch, timeoutMs: 8000 });
    return { listed };
  } catch {
    return { note: "model list unavailable from gateway (kept existing)" };
  }
}

/** Resolves the model list for an OpenCode-backed OpenAI-compatible instance: explicit app allowlist if set, else the live gateway list. */
function resolveOpencodeModels(appModels: readonly string[] | undefined, listed: readonly GatewayModel[] | undefined): readonly GatewayModel[] | undefined {
  if (!appModels || appModels.length === 0) return listed;
  const byId = new Map((listed ?? []).map((m) => [m.id, m]));
  return appModels.map((id) => byId.get(id) ?? { id, input: [], reasoning: false, alwaysThinking: false, dynamicTools: false });
}

/**
 * SubQ (host and pod alike): a local OpenCode ACP entry (`source: "local"`, `commandArgs: ["acp"]`, no `agentId`) with a folder that holds
 * `opencode.json` (one `subq` provider on the gateway app URL) and the app token file. Using `source: "local"` prevents T3 Code from sharing
 * the `opencode` registry model cache between `t3-subq-*` and `t3-opencode-*`. The usage driver is not used: SubQ publishes no limits, and the
 * usage writer would add an OpenCode Go login. The token comes from `tokenFor` (a pod: the gateway instance-token route) or the host token
 * source, and goes to the 0600 file only.
 */
async function applyOpencodeSubq(c: Ctx, p: PlannedInstance, url: string, token: string): Promise<SyncItem> {
  const folder = folderOf(c, p.id);
  const env = (name: string, value: string) => ({ name, value, sensitive: false });
  let existed = false;
  let changed = await putEntry(c, p.id, (existing) => {
    existed = existing !== undefined;
    const { agentId: _agentId, ...rest } = obj(existing?.config) ?? {};
    return { ...existing, driver: "acpRegistry", ...lead(existing, p), config: { ...rest, source: "local", commandPath: c.bin("opencode"), commandArgs: ["acp"] }, environment: [env("OPENCODE_CONFIG_DIR", folder), env("XDG_DATA_HOME", join(folder, "data"))] };
  });
  const cfgPath = join(folder, "opencode.json");
  const { listed, note } = await fetchOpenAiGatewayModels(c, url, token);
  const models = resolveOpencodeModels(p.models, listed);
  const text = subqOpencodeText(await fileText(cfgPath), url, models);
  if (!c.check) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await chmod(folder, 0o700);
  }
  if (await putFile(cfgPath, text, 0o600, c.check)) changed = true;
  if (await putFile(join(folder, SUBQ_TOKEN_FILE), `${token}\n`, 0o600, c.check)) changed = true;
  return { id: p.id, status: changed ? (existed ? "updated" : "created") : "current", ...(note && !p.models?.length ? { detail: note } : {}) };
}

/**
 * Local LLM (host and pod alike): a local OpenCode ACP entry (`source: "local"`, `commandArgs: ["acp"]`, no `agentId`) with a folder
 * holding `opencode.json` (one `localllm` provider on the gateway app URL) and the app token file. Isolated as `source: "local"` so
 * T3 Code does not share the `opencode` registry model cache between `t3-localllm-*` and `t3-opencode-*`.
 */
async function applyOpencodeLocalllm(c: Ctx, p: PlannedInstance, url: string, token: string): Promise<SyncItem> {
  const folder = folderOf(c, p.id);
  const env = (name: string, value: string) => ({ name, value, sensitive: false });
  let existed = false;
  let changed = await putEntry(c, p.id, (existing) => {
    existed = existing !== undefined;
    const { agentId: _agentId, ...rest } = obj(existing?.config) ?? {};
    return { ...existing, driver: "acpRegistry", ...lead(existing, p), config: { ...rest, source: "local", commandPath: c.bin("opencode"), commandArgs: ["acp"] }, environment: [env("OPENCODE_CONFIG_DIR", folder), env("XDG_DATA_HOME", join(folder, "data"))] };
  });
  const cfgPath = join(folder, "opencode.json");
  const syncEnv = c.o.env ?? process.env;
  const { listed, note } = await fetchOpenAiGatewayModels(c, url, token);
  const models = resolveOpencodeModels(p.models, listed);
  const text = localllmOpencodeText(await fileText(cfgPath), url, models, {
    context: localLlmContextLimit(syncEnv),
    output: localLlmOutputLimit(syncEnv),
  });
  if (!c.check) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await chmod(folder, 0o700);
  }
  if (await putFile(cfgPath, text, 0o600, c.check)) changed = true;
  if (await putFile(join(folder, LOCALLLM_TOKEN_FILE), `${token}\n`, 0o600, c.check)) changed = true;
  return { id: p.id, status: changed ? (existed ? "updated" : "created") : "current", ...(note && !p.models?.length ? { detail: note } : {}) };
}

/**
 * Basalt (host and pod alike): a local OpenCode ACP entry (`source: "local"`, `commandArgs: ["acp"]`, no `agentId`) with a folder
 * holding `opencode.json` (one `basalt` provider on the gateway app URL) and the app token file. Isolated as `source: "local"` so
 * T3 Code does not share the `opencode` registry model cache between `t3-basalt-*` and `t3-opencode-*`.
 */
async function applyOpencodeBasalt(c: Ctx, p: PlannedInstance, url: string, token: string): Promise<SyncItem> {
  const folder = folderOf(c, p.id);
  const env = (name: string, value: string) => ({ name, value, sensitive: false });
  let existed = false;
  let changed = await putEntry(c, p.id, (existing) => {
    existed = existing !== undefined;
    const { agentId: _agentId, ...rest } = obj(existing?.config) ?? {};
    return { ...existing, driver: "acpRegistry", ...lead(existing, p), config: { ...rest, source: "local", commandPath: c.bin("opencode"), commandArgs: ["acp"] }, environment: [env("OPENCODE_CONFIG_DIR", folder), env("XDG_DATA_HOME", join(folder, "data"))] };
  });
  const cfgPath = join(folder, "opencode.json");
  const syncEnv = c.o.env ?? process.env;
  const { listed, note } = await fetchOpenAiGatewayModels(c, url, token);
  const models = resolveOpencodeModels(p.models, listed);
  const text = basaltOpencodeText(await fileText(cfgPath), url, models, {
    context: basaltContextLimit(syncEnv),
    output: basaltOutputLimit(syncEnv),
  });
  if (!c.check) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await chmod(folder, 0o700);
  }
  if (await putFile(cfgPath, text, 0o600, c.check)) changed = true;
  if (await putFile(join(folder, BASALT_TOKEN_FILE), `${token}\n`, 0o600, c.check)) changed = true;
  return { id: p.id, status: changed ? (existed ? "updated" : "created") : "current", ...(note && !p.models?.length ? { detail: note } : {}) };
}

/**
 * Gemini on a Google AI Ultra login or the Ultra pool (host and pod alike): a local OpenCode ACP entry (`source: "local"`,
 * `commandArgs: ["acp"]`, no `agentId`) with a folder holding `opencode.json` (the `google` provider on `<app>/v1beta`) and the app
 * token file (`./gemini-opencode.ts`). The entry is built new each time: no key of an Antigravity entry stays on it.
 */
async function applyOpencodeGemini(c: Ctx, p: PlannedInstance, url: string, token: string): Promise<SyncItem> {
  const folder = folderOf(c, p.id);
  const env = (name: string, value: string) => ({ name, value, sensitive: false });
  let existed = false;
  let changed = await putEntry(c, p.id, (existing) => {
    existed = existing !== undefined;
    const keep = typeof existing?.accentColor === "string" ? { accentColor: existing.accentColor } : {};
    return {
      ...keep,
      driver: "acpRegistry",
      ...lead(existing, p),
      config: { source: "local", commandPath: c.bin("opencode"), commandArgs: ["acp"] },
      environment: [env("OPENCODE_CONFIG_DIR", folder), env("XDG_DATA_HOME", join(folder, "data"))],
    };
  });
  const cfgPath = join(folder, "opencode.json");
  const existingText = await fileText(cfgPath);
  let models = geminiOpencodeModels(p.models);
  let modelNote = "";
  // The gateway list gives the model IDs (when the plan names none) and the token limits (`inputTokenLimit`, `outputTokenLimit`) and thinking levels (`aisThinkingLevels`) of every model.
  const listed = c.o.fetch ? await fetchGeminiOpencodeModels(url, token, c.o.fetch) : undefined;
  if (models.length === 0 && c.o.fetch) {
    if (listed) models = listed.map((m) => m.id);
    else modelNote = "; model list unavailable from gateway (kept existing)";
  }
  const text = geminiOpencodeText(existingText, url, models, listed);
  if (!c.check) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await chmod(folder, 0o700);
  }
  if (await putFile(cfgPath, text, 0o600, c.check)) changed = true;
  if (await putFile(join(folder, GEMINI_OPENCODE_TOKEN_FILE), `${token}\n`, 0o600, c.check)) changed = true;
  return { id: p.id, status: changed ? (existed ? "updated" : "created") : "current", detail: `gemini form: OpenCode (Google AI Ultra login)${modelNote}` };
}

/**
 * The native Gemini entry: T3's own `antigravity` driver (`<binaryPath> --uid=`). The adapter at `binaryPath` starts agy in an agent
 * pod, which holds the gateway URL and the placeholder login. So the entry carries the app name only: no login file, no token, no
 * proxy variable, and nothing is written in the instance folder (an old folder stays; the audit reads the T3 profile folder for login files).
 */
async function applyAntigravity(c: Ctx, p: PlannedInstance, token: string): Promise<SyncItem> {
  const binaryPath = c.nativeBin!;
  const existing = obj(instancesOf(c)[p.id]);
  const { command: _c, commandPath: _p, commandArgs: _a, source: _s, agentId: _i, ...top } = existing ?? {};
  const config = { ...obj(existing?.config) };
  for (const key of AGY_NATIVE_DROP_CONFIG) delete config[key];
  const kept = c.o.onlyMissing ? keepAgyEnvironment(existing, (name) => name.toUpperCase() !== AGY_APP_ENV && !isAgyOverrideVariable(name)) : [];
  const candidate = {
    ...top, driver: "antigravity", ...lead(existing, p), config: { ...config, authMethod: AGY_NATIVE_AUTH_METHOD, binaryPath },
    environment: [agyEnv(AGY_APP_ENV, p.app), ...kept],
  };
  const audit = await auditGeminiEntry(p, candidate, {
    folder: folderOf(c, p.id), t3Home: c.t3Home, gatewayRoot: c.o.gatewayRoot, options: c.o, nativeBin: binaryPath, token, allowDisabled: true,
  });
  if (audit.verdict !== "pass") return failGemini(c, p.id, audit.reason ?? "Gemini profile validation failed");
  const changed = await putEntry(c, p.id, () => candidate);
  return { id: p.id, status: changed ? (existing ? "updated" : "created") : "current", detail: "gemini form: native antigravity driver" };
}

/** Pod: OpenCode chat runs as the ACP agent `opencode`, usage as the built-in driver (two instances, one app). */
async function applyOpencodePod(c: Ctx, p: PlannedInstance, url: string): Promise<SyncItem> {
  const folder = folderOf(c, p.id);
  const usageId = `${p.id}-usage`;
  const usageFolder = folderOf(c, usageId);
  const env = (name: string, value: string) => ({ name, value, sensitive: false });
  let existed = false;
  const a = await putEntry(c, p.id, (existing) => {
    existed = existing !== undefined;
    return { ...existing, driver: "acpRegistry", ...lead(existing, p, " chat"), config: { ...obj(existing?.config), source: "registry", agentId: "opencode", commandPath: c.bin("opencode"), ...(p.models?.length ? { customModels: [...p.models] } : {}) }, environment: [env("OPENCODE_CONFIG_DIR", folder), env("XDG_DATA_HOME", join(folder, "data"))] };
  });
  const b = await putEntry(c, usageId, (existing) => ({ ...existing, driver: "opencode", ...lead(existing, p), config: { ...obj(existing?.config), binaryPath: c.bin("opencode"), ...(p.models?.length ? { customModels: [...p.models] } : {}) }, environment: [env("OPENCODE_CONFIG_DIR", usageFolder), env("XDG_DATA_HOME", usageFolder)] }));
  // Keep the usage companion's opencode.json pointing at the current gateway app URL (without storing a token) so
  // syncT3UsageCredentials always resolves the live app name and refreshes opencode/auth.json.
  const usageCfgPath = join(usageFolder, "opencode.json");
  const existingUsageCfg = await fileText(usageCfgPath);
  let own: Json = { $schema: "https://opencode.ai/config.json", permission: { "*": "allow", external_directory: "allow" } };
  if (existingUsageCfg !== undefined) {
    try {
      const parsed = obj(JSON.parse(existingUsageCfg));
      if (parsed) own = parsed;
    } catch {}
  }
  const providers = obj(own.provider) ?? {};
  const gw = obj(providers.gateway) ?? {};
  const existingOpts = obj(gw.options) ?? {};
  const { apiKey: existingApiKey, ...restOpts } = existingOpts;
  const safeApiKey =
    typeof existingApiKey === "string" &&
    !existingApiKey.startsWith(GATEWAY_TOKEN_PREFIX) &&
    !/^\{file:token\}$/i.test(existingApiKey.trim())
      ? existingApiKey
      : "{env:AIS_GATEWAY_TOKEN}";
  const options: Json = { ...restOpts, baseURL: url, apiKey: safeApiKey };
  const gwOut: Json = { npm: "@ai-sdk/openai-compatible", name: "OpenCode Go (gateway)", ...gw, options };
  if (p.models?.length) gwOut.models = Object.fromEntries(p.models.map((m) => [m, { name: m }]));
  own.provider = { ...providers, gateway: gwOut };
  const disabled = Array.isArray(own.disabled_providers) ? own.disabled_providers : [];
  if (!disabled.includes("opencode-go")) own.disabled_providers = [...disabled, "opencode-go"];
  const cfgChanged = await putFile(usageCfgPath, `${JSON.stringify(own, null, 2)}\n`, 0o600, c.check);
  return { id: p.id, status: a || b || cfgChanged ? (existed ? "updated" : "created") : "current" };
}

/** Compares the live app list with settings.json and applies the difference. Never reads a cached list. */
export async function syncT3Instances(o: SyncT3InstancesOptions): Promise<SyncItem[]> {
  agyNativeBin(o.env?.[AGY_NATIVE_BIN_ENV] ?? process.env[AGY_NATIVE_BIN_ENV]);
  return withT3InstanceSyncLock(o, () => syncLockedT3Instances(o));
}

/** The live caller holds the same lock through fetch, audit and pruning. */
export async function syncLockedT3Instances(o: SyncT3InstancesOptions): Promise<SyncItem[]> {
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
    files: [],
    markerClears: [],
    revived: new Set(),
  };
  const plan = planT3Instances(o.apps, { geminiNative: nativeBin !== undefined });
  const out: SyncItem[] = [];
  const readyApps = new Set<string>();
  const missingBefore = new Set(plan.map((p) => p.id).filter((id) => instancesOf(c)[id] === undefined));
  if (binProblem !== undefined) out.push({ id: AGY_NATIVE_BIN_ENV, status: "failed", detail: `${binProblem}; the switch is ignored in this run: the -acp Gemini entries stay, and an existing native entry is rolled back to -acp in this run when its -acp twin is made or current` });
  for (const p of plan) {
    try {
      const item = await applyOne(c, p);
      out.push(item);
      const handler = PROTOCOL_DRIVERS[p.kind];
      // Only-missing retains an existing profile credential when the protocol driver declares it (e.g. Kimi).
      const retainedCredential = handler.retainCredentialOnOnlyMissing === true && o.onlyMissing && !missingBefore.has(p.id);
      // Every app of the plan gets its token file, whatever its item status, as before. A Gemini entry that did not pass validation never does.
      const unusable = handler.geminiLifecycle === true && (item.status === "skipped" || item.status === "failed");
      if (!unusable && !retainedCredential) readyApps.add(p.app);
    } catch (e) {
      // A failed Gemini entry must not keep proxy variables, whatever made the run fail.
      const detail = e instanceof Error ? e.message : String(e);
      out.push(PROTOCOL_DRIVERS[p.kind].geminiLifecycle === true ? await failGemini(c, p.id, detail).catch(() => ({ id: p.id, status: "failed" as const, detail })) : { id: p.id, status: "failed", detail });
    }
  }
  // Remove what the app list no longer asks for. An app that is planned but skipped or failed keeps its instance.
  const keep = new Set([...plan.map((p) => p.id), ...heldInstanceIds(o.apps)]);
  if (flavour === "pod") for (const p of plan) if (PROTOCOL_DRIVERS[p.kind].podUsageCompanion) keep.add(`${p.id}-usage`);
  const managed = (id: string): boolean => isManagedInstanceId(id, { planned: keep.has(id), entry: instancesOf(c)[id] }) || (flavour === "pod" && isPodUsageCompanionId(id));
  // Two forms of one instance never stay together. A legacy ACP twin (e.g. Grok `grok-build`) goes once its native instance is ready.
  // A multi-form provider (Gemini `-acp` vs native) drops the inactive form once the active form is made or current.
  // The twin replaces it, so these ids are outside the "more than half" guard below. A twin that was skipped or failed keeps the old entry.
  const legacyTargetOf = (id: string): string | undefined => legacyTwinTarget(id, instancesOf(c)[id]);
  const twinOf = (id: string): string | undefined => {
    const legacy = legacyTargetOf(id);
    // A planned id is an instance in its own right (an identity named `*-acp`), never a legacy twin.
    if (legacy !== undefined) return !keep.has(id) && keep.has(legacy) ? legacy : undefined;
    return alternateFormTarget(id, keep);
  };
  // With onlyMissing, retain both existing IDs even when Gemini repairs the selected entry.
  const twinOk = (twin: string): boolean => {
    const item = out.find((i) => i.id === twin);
    return item !== undefined && item.status !== "skipped" && item.status !== "failed" && (!c.o.onlyMissing || missingBefore.has(twin));
  };
  const managedIds = Object.keys(instancesOf(c)).filter((id) => managed(id) && twinOf(id) === undefined);
  const stale = managedIds.filter((id) => !keep.has(id));
  // A short or wrong app list must not wipe the instances: no removal when the plan holds no T3 app, or when it would remove more than half.
  const refuse = stale.length > 0 && (plan.length === 0 || (stale.length >= 2 && stale.length > managedIds.length / 2));
  const disabledReplacement = (id: string, twin: string): boolean => {
    const previous = obj(instancesOf(c)[id]);
    const next = obj(instancesOf(c)[twin]);
    return id.startsWith("t3-gemini-") && previous !== undefined && agyInstanceEnabled(previous)
      && next !== undefined && !agyInstanceEnabled(next);
  };
  const replaced = Object.keys(instancesOf(c)).filter((id) => {
    const twin = twinOf(id);
    return managed(id) && twin !== undefined && twinOk(twin) && !disabledReplacement(id, twin);
  });
  // A twin whose native instance is planned but not ready (skipped, failed, or left as it was by `onlyMissing`) stays, and the run says so.
  for (const id of Object.keys(instancesOf(c))) {
    if (legacyTargetOf(id) !== undefined && twinOf(id) !== undefined && !replaced.includes(id)) out.push({ id, status: "skipped", detail: `kept: the native instance ${twinOf(id)} is not ready` });
  }
  for (const id of Object.keys(instancesOf(c))) {
    if (!id.startsWith("t3-gemini-") || !managed(id) || keep.has(id) || replaced.includes(id) || (!refuse && stale.includes(id))) continue;
    const disable = c.flavour === "host" && id.endsWith("-acp");
    await cleanRetainedGemini(c, id, disable);
    const twin = twinOf(id);
    if (twin && disabledReplacement(id, twin)) {
      const app = plan.find((entry) => entry.id === twin)?.app;
      if (app) readyApps.delete(app);
    }
    const detail = disable ? AGY_HOST_ACP_PROBLEM
      : twin && disabledReplacement(id, twin) ? "kept enabled Gemini instance because its replacement is disabled"
      : "retained Gemini entry is outside the active plan";
    out.push({ id, status: "failed", detail });
  }
  for (const id of [...replaced, ...stale]) {
    if (refuse && !replaced.includes(id)) {
      out.push({ id, status: "skipped", detail: plan.length === 0 ? "removal refused: the app list holds no T3 app" : "removal refused: it would remove more than half of the gateway instances" });
      continue;
    }
    try {
      // A user who ran a provider through a legacy twin keeps running it: the native instance then becomes enabled. A twin that was disabled changes nothing.
      const legacyNative = replaced.includes(id) ? legacyTargetOf(id) : undefined;
      const twinEnabled = legacyNative !== undefined && obj(instancesOf(c)[id])?.enabled === true;
      if (id.startsWith("t3-gemini-") && id.endsWith("-acp") && replaced.includes(id)) {
        const target = plan.find((p) => p.id === twinOf(id));
        // Disable the old host executable before touching its profile, even if cleanup fails.
        if (flavour === "host") await cleanRetainedGemini(c, id, true);
        if (target) {
          const edit = await readAgyLegacyEnv(folderOf(c, id), `${o.gatewayRoot.replace(/\/+$/, "")}/${target.app}`);
          if (edit && !c.check) c.files.push(await stageInstanceFiles([edit], "Gemini profile"));
        }
      }
      const r = await applyT3Instance({ id, driver: "claude", app: "", gatewayUrl: "", home, ...(o.env ? { env: o.env } : {}), check: c.check, remove: true, now: c.now, batch: c.batch });
      const item: SyncItem = { id, status: r.status === "removed" ? "removed" : "current" };
      if (twinEnabled && r.status === "removed" && (c.check || obj(instancesOf(c)[legacyNative!]) !== undefined)) {
        if (!c.check && obj(instancesOf(c)[legacyNative!]) !== undefined) await putEntry(c, legacyNative!, (existing) => ({ ...existing, enabled: true }));
        item.detail = `${legacyNative} becomes enabled (the twin was enabled)`;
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
  // A Gemini entry that the user disabled keeps its state. The run cleaned it above and reports it as skipped, not failed.
  for (const p of plan) {
    const entry = obj(instancesOf(c)[p.id]);
    const item = out.find((i) => i.id === p.id);
    if (p.provider === "gemini" && !c.revived.has(p.id) && entry && item && (item.status === "current" || item.status === "updated" || item.status === "created") && !agyInstanceEnabled(entry)) {
      item.status = "skipped";
      item.detail = AGY_DISABLED_DETAIL;
      // A disabled entry is never launched: it gets no token file.
      readyApps.delete(p.app);
    }
  }
  // The T3 Limits tab for Gemini: one `http` usage limit source, set when the plan holds a Gemini instance that did not fail or get skipped.
  let quotaMarker: string | undefined;
  let removeQuotaMarker: string | undefined;
  // A run whose Gemini entries all failed or were skipped writes nothing about Gemini: the old entries stay as they are.
  const geminiUsable = plan.some((p) => p.provider === "gemini" && readyApps.has(p.app));
  if (o.quotaSource && geminiUsable) {
    const markerPath = join(o.gatewayDir ?? join(t3Home, "gateway"), GEMINI_QUOTA_MARKER);
    const quota = planQuotaSource(c.batch.settings, o.quotaSource, (await fileText(markerPath))?.trim());
    if (quota.change) {
      if (!c.check) {
        c.batch.topLevel = { ...c.batch.topLevel, usageLimitSources: quota.next };
        quotaMarker = markerPath;
      }
      out.push({ id: GEMINI_QUOTA_SOURCE_ID, status: "updated", detail: `T3 Limits tab source for Gemini: ${quota.detail}` });
    } else out.push({ id: GEMINI_QUOTA_SOURCE_ID, status: "current" });
  } else if (!plan.some((p) => p.provider === "gemini")) {
    // No Gemini app is left: our source goes too, so T3 stops reading a gateway that serves no Gemini account.
    const rest = planQuotaSourceRemoval(c.batch.settings);
    if (rest) {
      if (!c.check) {
        c.batch.topLevel = { ...c.batch.topLevel, usageLimitSources: rest };
        removeQuotaMarker = join(o.gatewayDir ?? join(t3Home, "gateway"), GEMINI_QUOTA_MARKER);
      }
      out.push({ id: GEMINI_QUOTA_SOURCE_ID, status: "removed", detail: "no Gemini app is left" });
    }
  }
  if (!c.check) {
    // One write for the whole run: the file is read again here and only the instances this run touched are merged in.
    try {
      const tokens = await o.stageTokens?.(readyApps);
      if (tokens) c.files.push(tokens);
      const geminiIds = plan.filter((p) => p.provider === "gemini").flatMap((p) =>
        p.kind === "opencode-gemini" ? [p.id] : [p.id, p.kind === "antigravity" ? `${p.id}-acp` : p.id.slice(0, -"-acp".length)]);
      await flushSettingsBatch(settingsPath, c.batch, join(t3Home, "backups"), c.now(),
        geminiIds.length > 0 ? geminiIds : undefined);
    } catch (error) {
      const rolledBack = await Promise.allSettled(c.files.map((transaction) => transaction.rollback()));
      if (rolledBack.some((result) => result.status === "rejected")) throw new Error("Instance file rollback needs attention after a T3 settings write failure");
      throw error;
    }
    for (const profile of c.files) await profile.finish();
    for (const id of c.markerClears) await rm(markerOf(c, id), { force: true });
    if (removeQuotaMarker) await rm(removeQuotaMarker, { force: true });
    if (quotaMarker && o.quotaSource) await putFile(quotaMarker, `${quotaKeyHash(o.quotaSource.key)}\n`, 0o600, false);
  }
  // The usage logins (grok, opencode) read the instances from settings.json, so they run after it is written (or in check mode against existing settings.json).
  try {
    const usage = await syncT3UsageCredentials({ home, ...(o.env ? { env: o.env } : {}), ...(o.secretsPath ? { secretsPath: o.secretsPath } : {}), ...(o.tokenFor ? { tokenFor: o.tokenFor } : {}), ...(o.tokenDir ? { tokenDir: o.tokenDir } : {}), ...(flavour === "pod" ? { agentPod: true } : {}), ...(c.check ? { check: true } : {}) });
    for (const r of usage) {
      const item = out.find((i) => i.id === r.id || (flavour === "pod" && `${i.id}-usage` === r.id));
      if (item && r.status === "updated" && item.status === "current") item.status = "updated";
      if (r.status === "failed" && item && (c.check ? item.status === "current" : item.status !== "failed" && item.status !== "skipped")) {
        item.status = "failed";
        item.detail = `usage credential: ${r.detail ?? r.file}`;
      }
    }
  } catch (e) {
    out.push({ id: "usage-credentials", status: "failed", detail: e instanceof Error ? e.message : String(e) });
  }
  // The retired gate of the Google form is ignored in a pod: one warning line that names the variable only.
  if (agyPassthroughIgnored({ flavour, ...(o.env ? { env: o.env } : {}) })) out.push({ id: AGY_PASSTHROUGH_GATE, status: "skipped", detail: AGY_PASSTHROUGH_WARNING });
  return out;
}
