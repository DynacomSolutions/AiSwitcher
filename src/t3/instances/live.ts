import { chmod, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Admin, connect, type GatewayCliDeps } from "../../cli/gateway/apps.ts";
import { appTokenKey, readSecretsKey } from "../../cli/gateway/secrets-file.ts";
import { writeFileAtomic } from "../../identities/pool/fs.ts";
import { AGY_NATIVE_BIN_ENV, agyNativeBin } from "./agy.ts";
import { auditT3Instances, type AuditRow } from "./audit.ts";
import { planT3Instances, type GatewayApp } from "./plan.ts";
import { syncT3Instances, type SyncItem, type SyncT3InstancesOptions } from "./sync.ts";

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Reads the gateway app list now (`GET /apps`). Every call asks the gateway again: nothing is kept between calls. */
export async function fetchGatewayApps(admin: Admin): Promise<GatewayApp[]> {
  const { json } = await admin.call("GET", "/apps");
  const list = Array.isArray(json.apps) ? (json.apps as Record<string, unknown>[]) : [];
  return list.map((a) => {
    const t = (a.target ?? {}) as { kind?: unknown; identity?: unknown; provider?: unknown };
    return {
      name: str(a.name),
      provider: str(a.provider),
      state: str(a.state),
      target: { kind: t.kind === "pin" ? "pin" : "pool", ...(typeof t.identity === "string" ? { identity: t.identity } : {}), ...(typeof t.provider === "string" ? { provider: t.provider } : {}) },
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
  let extra: SyncItem[] = [];
  if (scoped && url) {
    // The apps the plan uses, asked one by one, now. A refused or unknown app has no token: the sync skips it and keeps its instance.
    const tokens = new Map<string, string | undefined>();
    const keep = new Set<string>();
    const failed: SyncItem[] = [];
    for (const name of new Set(planT3Instances(apps).map((p) => p.app))) {
      try {
        const { status, json } = await admin.call("POST", `/apps/${encodeURIComponent(name)}/instance-token`, undefined, [403, 404]);
        tokens.set(name, status < 300 && typeof json.token === "string" ? json.token : undefined);
      } catch (e) {
        // A gateway error on one app does not stop the run: that app keeps its instance and its token file, and the run reports it.
        failed.push({ id: name, status: "failed", detail: `instance token: ${e instanceof Error ? e.message : String(e)}` });
        tokens.set(name, undefined);
        keep.add(name);
      }
    }
    out.tokenFor = async (name) => tokens.get(name);
    if (opts.tokenDir && !opts.check) {
      await mkdir(opts.tokenDir, { recursive: true });
      for (const [name, token] of tokens) {
        if (!token) continue;
        const file = join(opts.tokenDir, name);
        await writeFileAtomic(file, `${token}\n`);
        await chmod(file, 0o600);
      }
      // A token file of an app that is gone (or has no token now) is deleted. An app whose call failed keeps its file.
      for (const f of await readdir(opts.tokenDir).catch(() => [] as string[])) {
        if (!tokens.get(f) && !keep.has(f) && !f.startsWith(".")) await rm(join(opts.tokenDir, f), { force: true });
      }
    }
    extra = failed;
  }
  if (opts.flavour === "pod" && !opts.tokenDir) {
    const geminiApps = new Set(apps.filter((app) => app.provider === "gemini").map((app) => app.name));
    if (geminiApps.size) {
      // The pod adapter reads the mounted token. A fetched token alone cannot make a Gemini replacement launchable.
      const lookup = out.tokenFor ?? ((name: string) => readSecretsKey(appTokenKey(name), secretsPath));
      out.tokenFor = async (name) => geminiApps.has(name) ? undefined : lookup(name);
    }
  }
  const items = await syncT3Instances({ fetch: deps.fetch, ...out, gatewayRoot: root, ...(secretsPath ? { secretsPath } : {}) });
  const auditApps = onAudit ? apps : apps.filter((app) => app.provider === "gemini");
  if (!onAudit && auditApps.length === 0) return [...items, ...extra];
  const rows = await auditT3Instances({ ...syncOpts, ...(out.tokenFor && (opts.check || !opts.tokenDir) ? { tokenFor: out.tokenFor } : {}), apps: auditApps, gatewayRoot: root, ...(secretsPath ? { secretsPath } : {}) });
  onAudit?.(rows);

  // The ticker consumes sync items, so a Gemini audit failure must replace any healthy status for that entry.
  for (const row of rows) {
    if ((!row.id.startsWith("t3-gemini-") && row.id !== AGY_NATIVE_BIN_ENV) || row.verdict === "pass") continue;
    const index = items.findIndex((i) => i.id === row.id);
    const item = items[index];
    if (item?.status === "failed" || (opts.check && item && item.status !== "current" && item.status !== "skipped")) continue;
    const failure: SyncItem = { id: row.id, status: "failed", detail: row.reason ?? "Gemini audit failed" };
    if (index === -1) items.push(failure);
    else items[index] = failure;
  }
  return [...items, ...extra];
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
