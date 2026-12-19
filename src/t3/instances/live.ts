import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Admin, connect, type GatewayCliDeps } from "../../cli/gateway/apps.ts";
import { appTokenKey, readSecretsKey } from "../../cli/gateway/secrets-file.ts";
import { AGY_DISABLED_DETAIL, AGY_DISABLED_REASON, AGY_PASSTHROUGH_GATE, AGY_NATIVE_BIN_ENV, agyAppToken, agyNativeBin, isAgyAppToken } from "./agy.ts";
import { auditT3Instances, type AuditRow } from "./audit.ts";
import { instanceFileStat, stageInstanceFiles, type InstanceFileEdit } from "./file-transaction.ts";
import { instancesToken } from "../../gateway/instances-token.ts";
import { appRoute, planT3Instances, type GatewayApp } from "./plan.ts";
import { withT3InstanceSyncLock } from "./sync-lock.ts";
import { syncLockedT3Instances, type SyncItem, type SyncT3InstancesOptions } from "./sync.ts";

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const appName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Reads the gateway app list now (`GET /apps`). Every call asks the gateway again: nothing is kept between calls. */
export async function fetchGatewayApps(admin: Admin): Promise<GatewayApp[]> {
  const { json } = await admin.call("GET", "/apps");
  if (!Array.isArray(json?.apps)) throw new Error("the gateway returned a malformed app list; nothing is changed");
  const list = json.apps as Record<string, unknown>[];
  const names = new Set<string>();
  return list.map((a) => {
    if (!a || !appName.test(str(a.name)) || names.has(str(a.name))
        || typeof a.provider !== "string" || (a.state !== "active" && a.state !== "revoked")) {
      throw new Error("the gateway returned a malformed app list; nothing is changed");
    }
    names.add(str(a.name));
    const t = a.target as { kind?: unknown; identity?: unknown; provider?: unknown } | undefined;
    if (!t || (t.kind !== "pool" && (t.kind !== "pin" || !str(t.identity)))) {
      throw new Error("the gateway returned a malformed app list; nothing is changed");
    }
    const models = Array.isArray(a.models)
      ? [...new Set(a.models.filter((m): m is string => typeof m === "string" && m.trim() !== ""))]
      : undefined;
    return {
      name: str(a.name),
      provider: str(a.provider),
      style: str(a.style),
      state: str(a.state),
      target: { kind: t.kind === "pin" ? "pin" : "pool", ...(typeof t.identity === "string" ? { identity: t.identity } : {}), ...(typeof t.provider === "string" ? { provider: t.provider } : {}) },
      ...(models?.length ? { models } : {}),
      ...(typeof a.route === "string" && a.route !== "" ? { route: a.route } : {}),
    } as GatewayApp;
  });
}

export type LiveSyncOptions = Omit<SyncT3InstancesOptions, "apps" | "gatewayRoot"> & {
  gatewayRoot?: string;
  /** Receives one audit row per planned instance after the run (owner rule 29 Nov: every T3 provider goes through the gateway). */
  onAudit?: (rows: AuditRow[]) => void;
};

/** The scoped credential of the t3-instances scope (`ais gateway instances-token`). It lists apps and hands out app tokens, nothing else. */
export const INSTANCES_TOKEN_KEY = "AIS_GATEWAY_INSTANCES_TOKEN";

/**
 * One secrets file for the whole run: the admin settings, the sync of app tokens and the audit all read the same one.
 * `opts.secretsPath` (an explicit choice of this call) wins over `deps.secretsPath`; with neither, the default file is used.
 */
function withSecrets(deps: GatewayCliDeps, opts: { secretsPath?: string }): GatewayCliDeps & { secretsPath?: string } {
  const secretsPath = opts.secretsPath ?? deps.secretsPath;
  return secretsPath === undefined ? deps : { ...deps, secretsPath };
}

async function setting(deps: GatewayCliDeps, key: string): Promise<string | undefined> {
  return (process.env[key]?.trim() || (await readSecretsKey(key, deps.secretsPath))?.trim()) || undefined;
}

/**
 * Reads the app list and the proxy base from the gateway and applies the difference to T3's settings.
 * With AIS_GATEWAY_INSTANCES_TOKEN set and no admin token (a pod) the list comes from the scoped credential and each
 * app token is read from the gateway now (POST /apps/<app>/instance-token); with `tokenDir` the tokens are also written there, one
 * file per app (mode 0600). Without it the admin token reads the list and the app tokens come from the token folder or ~/.secrets.
 */
export async function syncT3InstancesLive(cliDeps: GatewayCliDeps, opts: LiveSyncOptions = {}): Promise<SyncItem[]> {
  // Read and check the native Gemini switch first: a relative value fails here, before any token file is written.
  agyNativeBin(opts.env?.[AGY_NATIVE_BIN_ENV] ?? process.env[AGY_NATIVE_BIN_ENV]);
  return withT3InstanceSyncLock(opts, () => syncLiveLocked(cliDeps, opts));
}

async function syncLiveLocked(cliDeps: GatewayCliDeps, opts: LiveSyncOptions): Promise<SyncItem[]> {
  const deps = withSecrets(cliDeps, opts);
  // The scoped credential is for a pod, which has no admin token. A host that has the admin token uses it (and its own app tokens).
  const scoped = (await setting(deps, "AIS_GATEWAY_ADMIN_TOKEN")) ? undefined : await setting(deps, INSTANCES_TOKEN_KEY);
  const url = scoped ? await setting(deps, "AIS_GATEWAY_ADMIN_URL") : undefined;
  const admin = scoped && url ? new Admin(url.replace(/\/+$/, ""), scoped, deps.fetch) : (await connect(deps)).admin;
  const root = opts.gatewayRoot ?? (await setting(deps, "AIS_GATEWAY_PROXY_URL"));
  if (!root) throw new Error("Proxy base URL unknown: set AIS_GATEWAY_PROXY_URL in ~/.secrets");
  const apps = await fetchGatewayApps(admin);
  const { onAudit, ...syncOpts } = opts;
  const secretsPath = deps.secretsPath;
  const out: Omit<LiveSyncOptions, "onAudit"> & { apps: GatewayApp[] } = { ...syncOpts, apps };
  const extra: SyncItem[] = [];
  if (apps.length === 0) throw new Error("the gateway returned no gateway apps; nothing is changed");
  if (scoped && url) {
    const tokens = new Map<string, string>();
    for (const name of new Set(planT3Instances(apps).map((p) => p.app))) {
      let reply: Awaited<ReturnType<Admin["call"]>>;
      try {
        reply = await admin.call("POST", `/apps/${encodeURIComponent(name)}/instance-token`, undefined, [403, 404]);
      } catch {
        extra.push({ id: name, status: "failed", detail: "instance token request failed" });
        continue;
      }
      if (reply.status === 403 || reply.status === 404) continue;
      const token = reply.json?.token;
      if (typeof token !== "string" || !isAgyAppToken(token)
          || (reply.json.app !== undefined && reply.json.app !== name)) {
        throw new Error(`the gateway returned a malformed instance token for ${name}; nothing is changed`);
      }
      tokens.set(name, token);
    }
    out.tokenFor = async (name) => tokens.get(name);
    const tokenDir = opts.tokenDir;
    if (tokenDir) out.stageTokens = async (ready) => {
      const edits: InstanceFileEdit[] = [];
      // `ready` holds every planned app, as before this change, except a Gemini app whose entry did not pass validation.
      for (const name of ready) {
        const token = tokens.get(name);
        if (!token) continue;
        const path = join(tokenDir, name);
        const stat = await instanceFileStat(path);
        if (stat && !stat.isFile()) throw new Error(`instance token path for ${name} is not a regular file`);
        if (stat && (stat.mode & 0o777) === 0o600 && await readFile(path, "utf8") === `${token}\n`) continue;
        edits.push({ file: { path, ...(stat ? { stat } : {}) }, text: `${token}\n` });
      }
      return edits.length ? stageInstanceFiles(edits, "Instance token") : undefined;
    };
  }
  if ((opts.check && opts.tokenDir) || (opts.flavour === "pod" && !opts.tokenDir)) {
    // Only agy (Antigravity) apps need the mounted token. A Google AI Ultra app runs OpenCode, which takes its token like Basalt.
    const geminiApps = new Set(apps.filter((app) => app.provider === "gemini" && appRoute(app) !== "google-ai-plan").map((app) => app.name));
    if (geminiApps.size) {
      // The pod adapter reads the mounted token. A fetched token alone cannot make a Gemini replacement launchable.
      const lookup = out.tokenFor ?? ((name: string) => readSecretsKey(appTokenKey(name), secretsPath));
      const mount = opts.tokenDir;
      out.tokenFor = async (name) => geminiApps.has(name)
        ? mount ? agyAppToken({ tokenDir: mount }, name) : undefined
        : lookup(name);
    }
  }
  // T3 reads the Gemini limits from the gateway with the scoped token (a pod's own, or the one derived from the admin token on a host).
  const adminBase = url ?? await setting(deps, "AIS_GATEWAY_ADMIN_URL");
  const adminToken = scoped ? undefined : await setting(deps, "AIS_GATEWAY_ADMIN_TOKEN");
  const quotaKey = scoped ?? (adminToken ? instancesToken(adminToken) : undefined);
  if (adminBase && quotaKey) out.quotaSource = { adminUrl: adminBase.replace(/\/+$/, ""), key: quotaKey };
  const items = await syncLockedT3Instances({ fetch: deps.fetch ?? fetch, ...out, gatewayRoot: root, ...(secretsPath ? { secretsPath } : {}) });
  const auditApps = onAudit ? apps : apps.filter((app) => app.provider === "gemini");
  const rows = !onAudit && auditApps.length === 0 ? [] : await auditT3Instances({ ...syncOpts, ...(out.tokenFor && (opts.check || !opts.tokenDir) ? { tokenFor: out.tokenFor } : {}), apps: auditApps, gatewayRoot: root, ...(secretsPath ? { secretsPath } : {}) });
  onAudit?.(rows);

  // The ticker consumes sync items, so a Gemini audit failure must replace any healthy status for that entry.
  for (const row of rows) {
    if ((!row.id.startsWith("t3-gemini-") && row.id !== AGY_NATIVE_BIN_ENV) || row.verdict === "pass") continue;
    const index = items.findIndex((i) => i.id === row.id);
    const item = items[index];
    // The sync already checked a disabled entry with every rule but the token mount. It gets no token file, so the audit finds no mount for it.
    if (item?.status === "skipped" && item.detail === AGY_DISABLED_DETAIL) continue;
    if (row.reason === AGY_DISABLED_REASON) {
      // A disabled Gemini entry is the user's choice: skipped, never failed (a failure count feeds an alert).
      if (index === -1) items.push({ id: row.id, status: "skipped", detail: AGY_DISABLED_DETAIL });
      else if (item?.status === "current") items[index] = { id: row.id, status: "skipped", detail: AGY_DISABLED_DETAIL };
      continue;
    }
    if (item?.status === "failed" || (opts.check && item && item.status !== "current" && item.status !== "skipped")) continue;
    const failure: SyncItem = { id: row.id, status: "failed", detail: row.reason ?? "Gemini audit failed" };
    if (index === -1) items.push(failure);
    else items[index] = failure;
  }
  if (scoped && url && opts.tokenDir && !opts.check && planT3Instances(apps).length > 0
      && [...items, ...extra].every((item) => (item.status !== "failed" && item.status !== "skipped") || item.id === AGY_PASSTHROUGH_GATE || item.detail === AGY_DISABLED_DETAIL)) {
    await pruneInstanceTokens(opts.tokenDir, new Set(apps.map((app) => app.name)));
  }
  return [...items, ...extra];
}

/** Prune only recognised token files after a complete, successful sync. Keep every listed app. */
async function pruneInstanceTokens(dir: string, listed: ReadonlySet<string>): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const edits: InstanceFileEdit[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !appName.test(entry.name) || listed.has(entry.name)) continue;
    const path = join(dir, entry.name);
    const stat = await instanceFileStat(path);
    if (!stat?.isFile() || !isAgyAppToken((await readFile(path, "utf8")).trim())) continue;
    edits.push({ file: { path, stat } });
  }
  if (edits.length) await (await stageInstanceFiles(edits, "Stale instance token")).finish();
}

/** `ais gateway t3-instances --audit`: reads the app list now and audits the instances it plans. Writes nothing. */
export async function auditT3InstancesLive(cliDeps: GatewayCliDeps, opts: Omit<LiveSyncOptions, "onAudit"> = {}): Promise<AuditRow[]> {
  const deps = withSecrets(cliDeps, opts);
  const scoped = (await setting(deps, "AIS_GATEWAY_ADMIN_TOKEN")) ? undefined : await setting(deps, INSTANCES_TOKEN_KEY);
  const url = scoped ? await setting(deps, "AIS_GATEWAY_ADMIN_URL") : undefined;
  const admin = scoped && url ? new Admin(url.replace(/\/+$/, ""), scoped, deps.fetch) : (await connect(deps)).admin;
  const root = opts.gatewayRoot ?? (await setting(deps, "AIS_GATEWAY_PROXY_URL"));
  if (!root) throw new Error("Proxy base URL unknown: set AIS_GATEWAY_PROXY_URL in ~/.secrets");
  const apps = await fetchGatewayApps(admin);
  const secretsPath = deps.secretsPath;
  return auditT3Instances({
    ...opts, apps, gatewayRoot: root, ...(secretsPath ? { secretsPath } : {}),
    ...(opts.flavour === "pod" && !opts.tokenDir ? { tokenFor: async () => undefined } : {}),
  });
}
