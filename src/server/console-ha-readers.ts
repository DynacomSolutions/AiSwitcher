import { basename } from "node:path";
import type { HomeFileMeta } from "../gateway/home-store.ts";
import { loadGatewayAppRoutes, loadGatewayConcurrency, loadGatewayIdentityUsage, loadGatewayInflight, loadGatewayRecentUsage, loadGatewaySessions, loadGatewayUsage } from "../gateway/usage-view.ts";
import type { ConcurrencyGranularity, ConcurrencyRange } from "../gateway/concurrency.ts";
import { GATEWAY_PROVIDERS } from "../gateway/types.ts";
import { GEMINI_BLOCKED_FILE, GEMINI_REVOKED_FILE } from "../identities/gemini-grant.ts";
import { GEMINI_POOL_NAME, geminiPoolIdentity } from "../identities/pool/gemini-pool.ts";
import { isSwapPool } from "../identities/pool/swap-pool.ts";
import { isRetired } from "../identities/retired.ts";
import { findIdentityByNameOrAlias } from "../identities/store.ts";
import { accountKey, markSharedAccounts, accountInfoFromClaude, accountInfoFromCodex, type AccountWithShared } from "../identities/account-info.ts";
import { tombstoneCovers } from "../identities/tombstones.ts";
import { bedrockFingerprint, parseBedrockKey } from "../identities/bedrock-key.ts";
import { grokbuildFingerprint, isGrokbuildKeyExpired, parseGrokbuildKey } from "../identities/grokbuild-key.ts";
import { parseSubqKey, subqKeyFingerprint } from "../identities/subq-key.ts";
import type { Identity } from "../identities/types.ts";
import { createAgentPodsReader } from "./agent-pods.ts";
import { claudeScopeFields, extractClaudeScopes } from "./auth.ts";
import { loadBrowserBindings } from "./browser-bindings.ts";
import type { AuthorizeTargets } from "./browser-authorize.ts";
import { createGatewayAgentsSource } from "./gateway-agents.ts";
import { createGatewaySessionsSource } from "./gateway-sessions.ts";
import { geminiStoreLoginNames } from "./gemini-registry-migrate.ts";
import { loadGatewayLimits } from "./gateway-limits.ts";
import { ledgerModelUsage, loadGatewayProjectsDaily } from "./gateway-projects.ts";
import { readGatewayRegistries, registryStorePath, withGatewayStore, type GatewayRegistryDeps } from "./gateway-registry.ts";
import { loadGatewayRenewal } from "./gateway-renewal.ts";
import { mergeGatewayUsage } from "./gateway-usage.ts";
import { loadGatewayToolsDaily, loadGatewayToolsRevision, type GatewayToolsQuery } from "./gateway-tools.ts";
import { poolRefsFromFile, poolsByProvider, poolsUsage } from "./pools-usage.ts";
import { readSharedInputRate } from "./pricing-snapshot.ts";
import { registryDtoOf } from "./registries.ts";
import { HttpError, type AuthEntryDto } from "./types.ts";
import { SUBQ_COUNTER_ESTIMATE_MODEL } from "./usage-series.ts";
import type { ConsoleHa } from "./console-ha.ts";

export function sharedReadUnavailable(source: string): HttpError {
  return new HttpError(503, `the console ${source} is unavailable`);
}

function requireView<T extends { configured: boolean; error?: string }>(view: T, source: string): T {
  if (!view.configured || view.error) throw sharedReadUnavailable(source);
  return view;
}

function publicIdentity(identity: Identity): Identity {
  const { name, label, aliases, retired } = identity;
  return { name, label, configDir: "", ...(aliases ? { aliases } : {}), ...(retired ? { retired } : {}) };
}

export function consoleUsageZone(env: NodeJS.ProcessEnv): string {
  const zone = env.AIS_CONSOLE_USAGE_ZONE?.trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return zone;
  } catch {
    throw sharedReadUnavailable("usage timezone");
  }
}

/** Share concurrent registry reads across request and widget loaders. Read again after each completed batch. */
function registryReader(deps: GatewayRegistryDeps) {
  async function read() {
    const { files, registries } = await readGatewayRegistries(deps);
    for (const { file } of registries) {
      const deleted = new Map(file.deleted?.map((row) => [row.name, row]));
      file.identities = file.identities.filter((identity) => !tombstoneCovers(deleted.get(identity.name), identity));
    }
    const gemini = registries.find(({ tool }) => tool === "gemini")!;
    const logins = new Set(geminiStoreLoginNames(files));
    if (!gemini.path && logins.size > 0) throw new HttpError(503, "the Gemini registry migration is pending", "registry_migration_pending");
    const blocked = new Set(files.filter((row) => row.kind === "marker" && (
      row.path.endsWith(`/${GEMINI_BLOCKED_FILE}`) || row.path.endsWith(`/${GEMINI_REVOKED_FILE}`)
    )).map((row) => row.account));
    const geminiMembers = gemini.file.identities.filter((identity) =>
      logins.has(identity.name) && !isRetired(identity) && !isSwapPool(identity) && !blocked.has(`gemini/${identity.name}`),
    ).map((identity) => identity.name);
    const pools = registries.flatMap(({ tool, file }) => poolRefsFromFile(tool, file));
    if (geminiMembers.length > 0) {
      pools.push({ tool: "gemini", name: GEMINI_POOL_NAME, members: geminiMembers.map((name) => ({ name, allowed: true })) });
    }
    const accounts = new Map<string, AccountWithShared>();
    for (const { tool, file } of registries) {
      for (const identity of file.identities) {
        if (!isRetired(identity) && !isSwapPool(identity) && identity.label !== identity.name) {
          accounts.set(accountKey(tool, identity.name), { source: "gateway-member", label: identity.label });
        }
      }
    }
    return { files, registries, pools, geminiMembers, accounts, blocked };
  }
  let pending: ReturnType<typeof read> | undefined;
  return () => pending ??= read().catch((error) => {
    if (error instanceof HttpError && error.code === "registry_migration_pending") throw error;
    throw sharedReadUnavailable("gateway registry");
  }).finally(() => { pending = undefined; });
}

type RegistrySnapshot = Awaited<ReturnType<ReturnType<typeof registryReader>>>;

function accountRows(snapshot: RegistrySnapshot, pick: (row: HomeFileMeta) => boolean | undefined): HomeFileMeta[] {
  const keys = new Set(snapshot.registries.flatMap(({ tool, file }) =>
    file.identities.filter((identity) => !isRetired(identity) && !isSwapPool(identity))
      .map((identity) => accountKey(tool, identity.name))));
  return snapshot.files.filter((row) => row.account !== null && keys.has(row.account) && pick(row));
}

async function accountMetadata(deps: GatewayRegistryDeps, snapshot: RegistrySnapshot) {
  const metas = accountRows(snapshot, (row) => row.kind === "login" && (
    row.account?.startsWith("claude/") && basename(row.path) === ".claude.json" ||
    row.account?.startsWith("codex/") && basename(row.path) === "auth.json"
  ));
  const rows = await checkedRows(deps, metas);
  const decoded = rows.flatMap((row) => {
    const [toolName, identity] = row.account!.split("/") as [string, string];
    const data = parseObject(row.content);
    const account = toolName === "claude" ? accountInfoFromClaude(data, "gateway-member") : accountInfoFromCodex(data, "gateway-member");
    return account ? [{ toolName, identity, account, member: row.path.includes("/gateway-members/"), version: row.version }] : [];
  }).sort((a, b) => Number(a.member) - Number(b.member) || a.version - b.version);
  const newest = new Map(decoded.map((row) => [accountKey(row.toolName, row.identity), row]));
  const result = new Map(snapshot.accounts);
  for (const row of markSharedAccounts([...newest.values()])) {
    if (row.account) result.set(accountKey(row.toolName, row.identity), row.account);
  }
  return result;
}

async function checkedRows(deps: GatewayRegistryDeps, metas: HomeFileMeta[]) {
  if (!metas.length) return [];
  return withGatewayStore(deps, async (store) => {
    const rows = await store.get(metas.map((row) => row.path));
    if (metas.some((meta) => !rows.some((row) => row.path === meta.path && row.account === meta.account && row.kind === meta.kind))) {
      throw sharedReadUnavailable("gateway account metadata");
    }
    return rows;
  }).catch(() => { throw sharedReadUnavailable("gateway account metadata"); });
}

function parseObject(content: Buffer): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(content.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

async function staticKeyStatus(deps: GatewayRegistryDeps, snapshot: RegistrySnapshot) {
  const metas = accountRows(snapshot, (row) => (
    row.kind === "login" && /^(bedrock|subq|grokbuild)\//.test(row.account!) && basename(row.path) === "api-key.json" ||
    row.kind === "hostfile" && row.account?.startsWith("zai/") && basename(row.path) === "crush.json"
  ));
  const keys = new Map<string, { state: "ok" | "expired"; detail: string }>();
  const nowMs = Date.now();
  for (const row of await checkedRows(deps, metas)) {
    if (row.account?.startsWith("bedrock/")) {
      const key = parseBedrockKey(row.content.toString("utf8"));
      if (key) keys.set(row.account, { state: "ok", detail: `Bedrock API key ${bedrockFingerprint(key.apiKey)}, region ${key.region}` });
    } else if (row.account?.startsWith("grokbuild/")) {
      const key = parseGrokbuildKey(row.content.toString("utf8"));
      if (key) {
        const expired = isGrokbuildKeyExpired(key, nowMs);
        keys.set(row.account, {
          state: expired ? "expired" : "ok",
          detail: expired ? `Grok Build API key ${grokbuildFingerprint(key.apiKey)} expired` : `Grok Build API key ${grokbuildFingerprint(key.apiKey)}`,
        });
      }
    } else if (row.account?.startsWith("subq/")) {
      const key = parseSubqKey(row.content.toString("utf8"));
      if (key) keys.set(row.account, { state: "ok", detail: `SubQ API key stored (${subqKeyFingerprint(key)})` });
    } else if (row.account) {
      const data = parseObject(row.content) as { providers?: { zai?: { api_key?: unknown } } } | undefined;
      const key = data?.providers?.zai?.api_key;
      if (typeof key === "string" && key.length > 0 && !key.startsWith("$")) keys.set(row.account, { state: "ok", detail: "Z.ai API key stored" });
    }
  }
  return keys;
}

async function claudeScopeMap(deps: GatewayRegistryDeps, snapshot: RegistrySnapshot): Promise<Map<string, string[] | undefined>> {
  const metas = accountRows(snapshot, (row) =>
    row.kind === "login" && row.account?.startsWith("claude/") && basename(row.path) === ".credentials.json",
  );
  const rows = await checkedRows(deps, metas);
  const ordered = rows
    .map((row) => ({
      account: row.account!,
      scopes: extractClaudeScopes(parseObject(row.content)),
      member: row.path.includes("/gateway-members/"),
      version: row.version,
    }))
    .sort((a, b) => Number(a.member) - Number(b.member) || a.version - b.version);
  const result = new Map<string, string[] | undefined>();
  for (const row of ordered) result.set(row.account, row.scopes);
  return result;
}

// The existing parsers accept missing arrays for old clients. Require the expected envelope on portable reads.
const collections: Record<string, string> = {
  "/apps": "apps",
  "/browser/bindings": "bindings",
  "/limits": "limits",
  "/usage": "usage",
  "/usage/history": "history",
  "/usage/identities": "identities",
  "/usage/models": "models",
  "/usage/models/daily": "days",
  "/usage/sessions": "sessions",
  "/usage/inflight": "inflight",
};

export function createConsoleHaReaders(ha: ConsoleHa, deps: GatewayRegistryDeps, zone: () => string, env: NodeJS.ProcessEnv) {
  const inner = deps.fetch ?? fetch;
  const fetchAdmin = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const response = await inner(input, { ...init, redirect: "error" });
    const url = new URL(String(input));
    const base = new URL(ha.storeSettings().url).pathname.replace(/\/$/, "");
    const field = collections[url.pathname.slice(base.length)];
    if (!response.ok || !field) return response;
    const body = await response.json() as Record<string, unknown> | null;
    if (!Array.isArray(body?.[field])) throw sharedReadUnavailable("gateway read");
    return Response.json(body, { status: response.status });
  }) as typeof fetch;
  const options = () => ({ admin: ha.storeSettings(), fetch: fetchAdmin });
  const adminConfig = async () => ha.storeSettings();
  const adminDeps = { adminConfig, fetch: fetchAdmin, strict: true };

  const store = { ...deps, storeSettings: ha.storeSettings, strictReads: true, fetch: fetchAdmin };
  const readRegistry = registryReader(store);
  const pools = async () => (await readRegistry()).pools;
  const usagePools = async () => poolsByProvider(await pools());
  const poolKeys = async () => new Set((await pools()).map(({ tool, name }) => accountKey(tool, name)));
  const gatewayUsage = async (days: number) => requireView(await loadGatewayUsage(days, options()), "gateway usage");
  const renewal = async () => {
    const view = await loadGatewayRenewal(options());
    if (view.state !== "ok") throw sharedReadUnavailable("gateway renewal status");
    return view;
  };
  const sessions = createGatewaySessionsSource({ sessions: (since) => loadGatewaySessions(since, [], options()) });
  const agents = createGatewayAgentsSource({
    pods: createAgentPodsReader({ env }),
    poolNames: usagePools,
    apps: () => loadGatewayAppRoutes(options()),
    sessions: (since, until) => loadGatewaySessions(since, [], { ...options(), until }),
    requests: (since, until) => loadGatewayRecentUsage(since, { ...options(), until, byRouteKind: true }),
    inflight: () => loadGatewayInflight(options()),
    strict: true,
  });

  return {
    adminConfig,
    adminDeps,
    pools,
    usagePools,
    breakdownAccounts: async () => (await readRegistry()).registries.flatMap(({ tool, file }) =>
      file.identities.filter((identity) => !isSwapPool(identity)).map((identity) => ({ tool, identity: identity.name, aliases: identity.aliases }))),
    poolKeys,
    renewal,
    gatewayUsage,
    usageCounterInputRate: () => withGatewayStore(store, (client) => readSharedInputRate(client, "subq", SUBQ_COUNTER_ESTIMATE_MODEL)),
    agents,
    concurrency: (params: { range: ConcurrencyRange; granularity: ConcurrencyGranularity; provider?: string }) =>
      loadGatewayConcurrency(params, options()),
    sessions: async (query: Parameters<typeof sessions>[0]) => {
      const view = await sessions(query);
      if (view.error || view.total === null) throw sharedReadUnavailable("gateway session ledger");
      return view;
    },
    browsers: async () => requireView(await loadBrowserBindings(options()), "gateway browser bindings"),
    projects: () => loadGatewayProjectsDaily(options()),
    breakdownRevision: () => loadGatewayToolsRevision(options()),
    breakdownDaily: (query: GatewayToolsQuery) => loadGatewayToolsDaily(query, options()),
    registries: async () => {
      const { registries, geminiMembers } = await readRegistry();
      return { registries: registries.map(({ tool, path, file }) => {
        const dto = registryDtoOf(tool, path ?? registryStorePath(tool), file);
        dto.identities.forEach((identity, index) => {
          const pool = file.identities[index]?.swapPool;
          if (pool) identity.swapPool = { accounts: pool.accounts, ...(pool.active ? { active: pool.active } : {}) };
        });
        if (tool === "gemini") {
          dto.readOnly = true;
          for (const identity of dto.identities) {
            if (identity.retired) identity.excluded = "retired";
          }
          if (geminiMembers.length) {
            const pool = geminiPoolIdentity(geminiMembers);
            dto.identities.push({ ...registryDtoOf(tool, "", { version: 1, identities: [pool] }).identities[0]!, swapPool: pool.swapPool });
          }
        }
        if (tool === "bedrock" || tool === "subq" || tool === "grokbuild") dto.readOnly = true;
        return dto;
      }) };
    },
    targets: async (): Promise<AuthorizeTargets> => {
      const snapshot = await readRegistry();
      const targets: AuthorizeTargets = { pools: [], identities: [], providers: Object.create(null) };
      const add = (kind: "pool" | "identity", name: string, provider: string) => {
        const names = kind === "pool" ? targets.pools : targets.identities;
        if (!names.includes(name)) names.push(name);
        (targets.providers![`${kind}:${name}`] ??= []).push(provider);
      };
      for (const { tool, file } of snapshot.registries) {
        if (!(GATEWAY_PROVIDERS as readonly string[]).includes(tool)) continue;
        for (const identity of file.identities) {
          if (!isRetired(identity) && !isSwapPool(identity)) add("identity", identity.name, tool);
        }
      }
      for (const pool of snapshot.pools) if ((GATEWAY_PROVIDERS as readonly string[]).includes(pool.tool)) add("pool", pool.name, pool.tool);
      return { ...targets, pools: targets.pools.sort(), identities: targets.identities.sort() };
    },
    limits: async (filters: { tool?: string; identity?: string }, freshCodexIdentity?: string, refresh = false, raw = false) => {
      const snapshot = await readRegistry();
      const tool = filters.tool ?? (freshCodexIdentity ? "codex" : undefined);
      const registry = snapshot.registries.find((reg) => reg.tool === tool)?.file;
      const filterName = filters.identity ?? freshCodexIdentity;
      const identity = filterName && registry ? findIdentityByNameOrAlias(registry.identities, filterName)?.name ?? filterName : filterName;
      const [loaded, accounts] = await Promise.all([loadGatewayLimits({
        ...options(), provider: tool, identity, raw, fresh: refresh || !!freshCodexIdentity,
        ...(refresh ? { timeoutMs: 40_000 } : {}),
        geminiPoolMembers: async () => snapshot.geminiMembers,
      }), accountMetadata(store, snapshot)]);
      const view = requireView(loaded, "gateway limits");
      const results = view.rows.flatMap((row) => {
        const file = snapshot.registries.find((reg) => reg.tool === row.toolName)?.file;
        const registered = file && findIdentityByNameOrAlias(file.identities, row.identity.name);
        if (registered && isRetired(registered)) return [];
        const account = accounts.get(accountKey(row.toolName, registered?.name ?? row.identity.name));
        return [{ ...row, identity: registered ? publicIdentity(registered) : row.identity, ...(account ? { account } : {}) }];
      });
      return { results, cached: false, fetchedAt: new Date().toISOString() };
    },
    usage: async (filters: { tool?: string; identity?: string }, byApp: boolean, projects = () => loadGatewayProjectsDaily(options())) => {
      const [report, snapshot] = await Promise.all([projects(), readRegistry()]);
      const { view } = requireView(report, "gateway usage");
      if (!view || view.truncated) throw sharedReadUnavailable("complete gateway usage");
      const gateway = ledgerModelUsage(view, byApp);
      const payload = await mergeGatewayUsage({ results: [], generatedAt: view.updatedAt, stale: !view.backfilled, pending: false }, gateway, filters,
        async () => snapshot.registries.map(({ tool, file }) => ({ cfg: { toolName: tool }, file: { ...file, identities: file.identities.map(publicIdentity) } })),
        async () => [], view.zone);
      return { payload, gateway };
    },
    poolsUsage: async () => {
      const snapshot = await readRegistry();
      const accounts = await accountMetadata(store, snapshot);
      return poolsUsage({
        pools: async () => snapshot.pools,
        accounts: async () => accounts,
        gateway: async (since) => requireView(await loadGatewayIdentityUsage(since, options()), "gateway pool usage"),
        zone: zone(),
      });
    },
    auth: async () => {
      const [snapshot, gateway] = await Promise.all([readRegistry(), renewal()]);
      const [accounts, keys, claudeScopes] = await Promise.all([
        accountMetadata(store, snapshot),
        staticKeyStatus(store, snapshot),
        claudeScopeMap(store, snapshot),
      ]);
      const stored = new Set(snapshot.files.filter((row) =>
        row.kind === "login" && basename(row.path) !== ".claude.json" ||
        row.kind === "hostfile" && row.account?.startsWith("opencode/") && basename(row.path) === "auth.json" ||
        row.kind === "derived" && row.account?.startsWith("opencode/") && basename(row.path) === "ais-gateway-key.json"
      ).map((row) => row.account));
      const revoked = new Set(snapshot.files.filter((row) => row.kind === "marker" &&
        [GEMINI_REVOKED_FILE, GEMINI_BLOCKED_FILE].some((file) => row.path.endsWith(`/${file}`))).map((row) => row.account));
      const entries = snapshot.registries.flatMap(({ tool, file }) => file.identities.map((identity): AuthEntryDto => {
        const base = { toolName: tool, identity: identity.name, fixable: [] };
        if (isRetired(identity)) return { ...base, kind: "none", state: "retired", detail: "Credentials removed" };
        if (isSwapPool(identity)) return { ...base, kind: "none", state: "gateway", detail: "Pools hold no account login" };
        const names = new Set([identity.name, ...(identity.aliases ?? [])]);
        const login = gateway.logins.find((row) => row.provider === tool && names.has(row.identity));
        const key = accountKey(tool, identity.name);
        const account = accounts.get(key);
        const hasLogin = [...names].some((name) => stored.has(accountKey(tool, name)));
        if (tool === "zai" || tool === "bedrock" || tool === "subq" || tool === "grokbuild") {
          const entry = keys.get(key);
          return { ...base, kind: "apikey", state: entry ? entry.state : "missing", detail: entry?.detail ?? "No gateway key stored", fixable: [`${tool}-key`], ...(account ? { account } : {}) };
        }
        const unavailable = login?.revoked || revoked.has(key);
        const hasClaudeLogin = tool === "claude" && (hasLogin || Boolean(login?.expiresAt || login?.lastRefreshAt));
        const liveScopes = login?.scopes && login.scopes.length > 0 ? login.scopes : claudeScopes.get(key);
        const scopeFields = hasClaudeLogin ? claudeScopeFields(liveScopes) : {};
        return {
          ...base,
          kind: "oauth",
          state: unavailable ? "expired" : login?.lastError ? "expiring" : login?.expiresAt || login?.lastRefreshAt || hasLogin ? "ok" : "unknown",
          detail: unavailable ? "Gateway login requires attention" : login?.lastError ? "Gateway renewal failed" :
            hasLogin || login?.expiresAt || login?.lastRefreshAt ? "Gateway login recorded" : "Host login status unavailable",
          ...(account ? { account } : {}),
          ...(login?.expiresAt ? { expiresAt: login.expiresAt } : {}),
          ...(login?.lastRefreshAt ? { lastRefreshAt: login.lastRefreshAt } : {}),
          ...scopeFields,
        };
      }));
      return { entries };
    },
  };
}
