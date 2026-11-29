import { userInfo } from "node:os";
import { Admin, deliverToken, mintedToken, proxyUrl, rotateApp, type GatewayCliDeps } from "../cli/gateway/apps.ts";
import { runKubectl } from "../cli/gateway/kube-secret.ts";
import { TOOL_CONFIGS } from "../cli/identities/resolve-tool.ts";
import { hasMemberCopy, memberStoreRoot } from "../identities/gateway-members.ts";
import { isGeminiIdentityExcluded } from "../identities/gemini-eligibility.ts";
import { geminiLoginStatus, listGeminiBlockedIdentities, listGeminiIdentities } from "../identities/gemini-grant.ts";
import { allowedAccounts, isSwapPool } from "../identities/pool/swap-pool.ts";
import { isRetired } from "../identities/retired.ts";
import { loadIdentitiesFile } from "../identities/store.ts";
import { gatewayAdminConfig, type GatewayAppsDeps } from "./gateway-apps.ts";
import { HttpError } from "./types.ts";

/**
 * Owner rule (29 Nov): adding an identity or a pool creates its gateway apps in the same step, automatically. `ensureGatewayApps`
 * makes sure one pinned app exists for each eligible identity with a gateway login, and one pool app for each provider that has
 * at least one eligible pool member. It runs on the console (which holds the gateway admin credential) after a sign-in, after a pool
 * member is added, at start-up, every 10 minutes, and on demand (POST /api/gateway/apps/ensure).
 *
 * Rules (docs/agents/gateway.md, "Automatic apps"):
 *  - An app is matched by its TARGET (provider plus pinned identity, or provider plus pool), never by name. An existing app under
 *    any name counts; an app is never duplicated, renamed, changed or revoked.
 *  - New names follow src/t3/instances/plan.ts: pool `agents-<provider>`, pin `t3-<provider>-<identity>`.
 *  - A new app gets its token the way `ais gateway app add` delivers it (kube Secret `ais-gateway-<app>`, ~/.secrets).
 *  - The result carries names, providers and targets only. No token reaches it, a log line or an error text.
 *  - Two console replicas cannot create a duplicate: the app list is read again just before each create, names are fixed, and only
 *    the replica whose PUT answers 201 mints the token.
 */

export interface EnsureTarget {
  kind: "pin" | "pool";
  identity?: string;
}

export interface EnsureEntry {
  name: string;
  provider: string;
  target: EnsureTarget;
}

export interface EnsureFailure {
  provider: string;
  target: EnsureTarget;
  /** Short reason, never a token. */
  reason: string;
}

export interface EnsureResult {
  /** ISO time the run ended. */
  at: string;
  created: EnsureEntry[];
  existing: EnsureEntry[];
  failed: EnsureFailure[];
}

export interface EnsureScope {
  provider?: string;
  identity?: string;
}

/** Providers that hold a gateway login, with the API style their apps use. */
export const ENSURE_PROVIDERS: Record<string, { style: string }> = {
  claude: { style: "anthropic" },
  codex: { style: "openai" },
  gemini: { style: "gemini" },
};

export interface ProviderCandidates {
  /** Eligible identities (live, not blocked, with a gateway login). */
  pins: string[];
  /** True when at least one eligible pool member exists. */
  pool: boolean;
}

export interface EnsureDeps extends Pick<GatewayAppsDeps, "admin" | "secretsPath" | "fetch" | "kubectl" | "codexHomesPath" | "now"> {
  /** Eligible identities and pool presence of one provider. Default: the registries and the member store. */
  candidates?: (provider: string) => Promise<ProviderCandidates>;
  /** Info and warning log (default console.error). Never gets a token. */
  log?: (line: string) => void;
  timeoutMs?: number;
}

/** Gemini eligibility: a stored login, a live identity in at least one registry, and no Google block. */
export async function geminiCandidates(root: string = memberStoreRoot(), registryPaths?: readonly string[]): Promise<ProviderCandidates> {
  const names = [...new Set(await listGeminiIdentities(root))].sort();
  const blocked = new Set(await listGeminiBlockedIdentities(root).catch(() => []));
  const pins: string[] = [];
  for (const name of names) {
    if (blocked.has(name)) continue;
    if (await isGeminiIdentityExcluded(name, registryPaths).catch(() => true)) continue;
    const status = await geminiLoginStatus(name, root).catch(() => undefined);
    if (!status || status.state === "blocked") continue;
    pins.push(name);
  }
  // Gemini has no swap pools: the pool app serves every eligible login.
  return { pins, pool: pins.length > 0 };
}

/** Default eligibility: the same rules each provider already uses elsewhere. */
export async function defaultCandidates(provider: string): Promise<ProviderCandidates> {
  const root = memberStoreRoot();
  if (provider === "gemini") return geminiCandidates(root);
  const cfg = (TOOL_CONFIGS as Record<string, { identitiesJsonPath: string } | undefined>)[provider];
  if (!cfg) return { pins: [], pool: false };
  const file = await loadIdentitiesFile(cfg.identitiesJsonPath);
  const pins = file.identities.filter((i) => !isRetired(i) && !isSwapPool(i) && hasMemberCopy(provider, i.name, root)).map((i) => i.name);
  const live = new Set(pins);
  const pool = file.identities.some((i) => !isRetired(i) && isSwapPool(i) && allowedAccounts(i).some((m) => live.has(m)));
  return { pins: pins.sort(), pool };
}

interface StoredApp {
  name: string;
  provider: string;
  state: string;
  namespace: string;
  owner: string;
  target: EnsureTarget;
}

const mostCommon = (values: string[]): string | undefined => {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
};

function parseApps(json: Record<string, unknown>): StoredApp[] {
  const list = Array.isArray(json.apps) ? (json.apps as Array<Record<string, unknown>>) : [];
  return list.flatMap((a) => {
    const t = a.target as Record<string, unknown> | undefined;
    if (typeof a.name !== "string" || typeof a.provider !== "string" || !t) return [];
    const target: EnsureTarget | undefined = t.kind === "pool" ? { kind: "pool" } : t.kind === "pin" && typeof t.identity === "string" ? { kind: "pin", identity: t.identity } : undefined;
    if (!target) return [];
    return [{ name: a.name, provider: a.provider, state: a.state === "revoked" ? "revoked" : "active", namespace: typeof a.namespace === "string" ? a.namespace : "", owner: typeof a.owner === "string" ? a.owner : "", target }];
  });
}

const sameTarget = (a: EnsureTarget, b: EnsureTarget): boolean => a.kind === b.kind && (a.kind === "pool" || a.identity?.toLowerCase() === b.identity?.toLowerCase());

/** The pool app name and the pin app name patterns of src/t3/instances/plan.ts. */
export const poolAppName = (provider: string): string => `agents-${provider}`;
export const pinAppName = (provider: string, identity: string): string => `t3-${provider}-${identity}`;

const APP_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The text of an error with any token removed. */
const clean = (e: unknown, secrets: string[] = []): string => secrets.reduce((m, s) => (s ? m.split(s).join("[redacted]") : m), (e instanceof Error ? e.message : String(e)).replace(/\bais_[A-Za-z0-9_-]{8,}\b/g, "[redacted]"));

export class GatewayAppsEnsurer {
  private chain: Promise<unknown> = Promise.resolve();
  private last: EnsureResult | undefined;
  private lastError: string | undefined;
  /** Apps whose token was minted but not delivered: the next run rotates and delivers again. */
  private readonly pending = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: EnsureDeps = {}) {}

  /** What the last run did, and why it failed when it did. Names only. */
  status(): { last?: EnsureResult; error?: string; pendingDelivery: string[] } {
    return { ...(this.last ? { last: this.last } : {}), ...(this.lastError ? { error: this.lastError } : {}), pendingDelivery: [...this.pending].sort() };
  }

  /** One run at a time in this process; a second call waits for the first, then runs again with its own scope. */
  run(scope: EnsureScope = {}): Promise<EnsureResult> {
    const next = this.chain.then(() => this.once(scope));
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Fire and forget for the sign-in and pool triggers. A failure is logged and kept in `status()`; the request never fails. */
  trigger(scope: EnsureScope = {}): void {
    void this.run(scope).catch(() => undefined);
  }

  /** First run now (one retry after a minute when it fails, for a gateway that is not up yet), then every 10 minutes. */
  start(intervalMs = 10 * 60_000): void {
    this.stop();
    const first = () => this.run().then((r) => r, () => undefined).then((r) => {
      if (!r) {
        this.retry = setTimeout(() => this.trigger(), 60_000);
        this.retry.unref?.();
      }
    });
    void first();
    this.timer = setInterval(() => this.trigger(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.retry) clearTimeout(this.retry);
    this.timer = undefined;
    this.retry = undefined;
  }

  private log(line: string): void {
    (this.deps.log ?? ((l: string) => console.error(l)))(line);
  }

  private async once(scope: EnsureScope): Promise<EnsureResult> {
    try {
      const result = await this.ensure(scope);
      this.last = result;
      this.lastError = result.failed.length > 0 ? `${result.failed.length} gateway app(s) could not be ensured: ${result.failed.map((f) => `${f.provider}/${f.target.kind === "pin" ? f.target.identity : "pool"}: ${f.reason}`).join("; ")}` : undefined;
      if (this.lastError) this.log(`[ais] gateway apps ensure: ${this.lastError}`);
      return result;
    } catch (e) {
      this.lastError = clean(e);
      this.log(`[ais] gateway apps ensure failed: ${this.lastError}`);
      throw e;
    }
  }

  private async ensure(scope: EnsureScope): Promise<EnsureResult> {
    const cfg = await gatewayAdminConfig(this.deps);
    if (!cfg) throw new HttpError(503, "gateway admin is not configured on this console");
    const inner = this.deps.fetch ?? fetch;
    const ms = this.deps.timeoutMs ?? 15_000;
    const doFetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => inner(input, { ...init, signal: AbortSignal.timeout(ms) })) as typeof fetch;
    const admin = new Admin(cfg.url, cfg.token, doFetch);
    const cli: GatewayCliDeps = {
      fetch: doFetch,
      kubectl: this.deps.kubectl ?? runKubectl,
      ...(this.deps.secretsPath ? { secretsPath: this.deps.secretsPath } : {}),
      ...(this.deps.codexHomesPath ? { codexHomesPath: this.deps.codexHomesPath } : {}),
      // The delivery lines carry the token once; they are dropped here and never logged.
      out: () => {},
      now: this.deps.now ?? Date.now,
    };
    const result: EnsureResult = { at: new Date().toISOString(), created: [], existing: [], failed: [] };

    // An earlier run minted a token but could not deliver it: mint again and deliver.
    for (const name of [...this.pending]) {
      try {
        await rotateApp(admin, cli, {}, name);
        this.pending.delete(name);
        this.log(`[ais] gateway apps ensure: delivered the token of ${name}`);
      } catch (e) {
        result.failed.push({ provider: "", target: { kind: "pool" }, reason: `token of ${name} not delivered: ${clean(e)}` });
      }
    }

    for (const provider of Object.keys(ENSURE_PROVIDERS)) {
      if (scope.provider !== undefined && scope.provider !== provider) continue;
      let cand: ProviderCandidates;
      try {
        cand = await (this.deps.candidates ?? defaultCandidates)(provider);
      } catch (e) {
        result.failed.push({ provider, target: { kind: "pool" }, reason: `eligibility unreadable: ${clean(e)}` });
        continue;
      }
      const wanted: EnsureTarget[] = [];
      if (cand.pool) wanted.push({ kind: "pool" });
      for (const identity of cand.pins) if (scope.identity === undefined || scope.identity === identity) wanted.push({ kind: "pin", identity });
      for (const target of wanted) await this.ensureOne(admin, cli, provider, target, result);
    }
    return result;
  }

  private async ensureOne(admin: Admin, cli: GatewayCliDeps, provider: string, target: EnsureTarget, result: EnsureResult): Promise<void> {
    const fail = (reason: string): void => {
      result.failed.push({ provider, target, reason });
    };
    try {
      // A fresh read before every create, so a replica that created the app a moment ago is seen.
      const apps = parseApps((await admin.call("GET", "/apps")).json);
      const found = apps.find((a) => a.state === "active" && a.provider === provider && sameTarget(a.target, target));
      if (found) {
        result.existing.push({ name: found.name, provider, target });
        return;
      }
      const name = target.kind === "pool" ? poolAppName(provider) : pinAppName(provider, target.identity!.toLowerCase());
      if (!APP_NAME.test(name)) return fail(`"${name}" is not a valid app name`);
      const taken = apps.find((a) => a.name === name);
      if (taken) return fail(`the name ${name} is already used by a ${taken.state} app with another target`);
      const same = apps.filter((a) => a.provider === provider && a.state === "active");
      const namespace = process.env.AIS_GATEWAY_APPS_NAMESPACE || mostCommon(same.map((a) => a.namespace).filter(Boolean)) || mostCommon(apps.filter((a) => a.state === "active").map((a) => a.namespace).filter(Boolean));
      if (!namespace) return fail("no namespace known: set AIS_GATEWAY_APPS_NAMESPACE or create one app by hand");
      const owner = process.env.AIS_GATEWAY_APPS_OWNER || mostCommon(same.map((a) => a.owner).filter(Boolean)) || mostCommon(apps.map((a) => a.owner).filter(Boolean)) || userInfo().username;
      const url = await proxyUrl(cli, {}, name);
      const put = await admin.call("PUT", `/apps/${name}`, { owner, namespace, provider, style: ENSURE_PROVIDERS[provider]!.style, target });
      if (put.status !== 201) {
        // Another replica created it between the read and the write: it also mints the token.
        result.existing.push({ name, provider, target });
        return;
      }
      const entry: EnsureEntry = { name, provider, target };
      result.created.push(entry);
      this.log(`[ais] gateway apps ensure: created ${name} (${provider}, ${target.kind === "pin" ? `pin ${target.identity}` : "pool"})`);
      let token = "";
      try {
        token = mintedToken((await admin.call("POST", `/apps/${name}/tokens`, {})).json);
        await deliverToken(cli, name, namespace, url, token);
      } catch (e) {
        this.pending.add(name);
        fail(`app ${name} created, token not delivered: ${clean(e, [token])}`);
      }
    } catch (e) {
      fail(clean(e));
    }
  }
}

export type GatewayEnsureLike = Pick<GatewayAppsEnsurer, "run" | "trigger" | "status">;
