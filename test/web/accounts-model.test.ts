import { describe, expect, test } from "bun:test";
import { buildAccountsModel, sectionState } from "../../apps/web/src/features/accounts/model.ts";
import { accountPath, legacyRedirect, parseAccountRoute, poolPath, viewBehindDetail } from "../../apps/web/src/features/accounts/paths.ts";
import { accountsSchema } from "../../apps/web/src/features/accounts/url.ts";
import { activeFilterCount, effectiveProviders, identityGroups, providerSections, poolSectionsFor, type AccountFilters } from "../../apps/web/src/features/accounts/view.ts";
import { parseUrlState, writeUrlState } from "../../apps/web/src/lib/url-state-core.ts";
import type { AuthEntry, AutoResetResponse, PoolsUsageResponse, RegistryDto, ToolLimitResult } from "../../apps/web/src/types/api.ts";

const id = (name: string, extra: Record<string, unknown> = {}) => ({ name, label: `Label ${name}`, configDir: `/x/${name}`, configDirExists: true, effectiveColour: "#112233", ...extra });
const registries = [
  { toolName: "claude", path: "p", identities: [id("alpha"), id("beta"), id("gone", { retired: true }), id("claude-pool", { swapPool: { accounts: ["alpha", "beta"] } })] },
  { toolName: "codex", path: "p", identities: [id("alpha"), id("delta")] },
  { toolName: "gemini", readOnly: true, path: "g", identities: [id("alpha", { excluded: "unknown" })] },
] as unknown as RegistryDto[];

const auth: AuthEntry[] = [
  { toolName: "claude", identity: "alpha", kind: "oauth", state: "ok", fixable: ["login"] },
  { toolName: "claude", identity: "beta", kind: "oauth", state: "expired", fixable: ["login"] },
  { toolName: "codex", identity: "delta", kind: "oauth", state: "missing", fixable: ["login"] },
  { toolName: "claude", identity: "claude-pool", kind: "none", state: "gateway", fixable: [] },
  { toolName: "zai", identity: "only-auth", kind: "apikey", state: "ok", fixable: ["zai-key"] },
];

const limit = (tool: string, provider: string, name: string, used: number, resetsAtMs?: number, extra: Record<string, unknown> = {}): ToolLimitResult => ({
  toolName: tool, provider, identity: { name, label: name, configDir: "x" }, status: "live",
  windows: [{ label: "Week", category: "week", usedPercent: used, ...(resetsAtMs ? { resetsAtMs } : {}) }], ...extra,
} as unknown as ToolLimitResult);
const limits: ToolLimitResult[] = [
  limit("claude", "anthropic", "alpha", 40, 2_000),
  limit("claude", "anthropic", "beta", 95, 1_000),
  limit("codex", "openai", "delta", 10),
  limit("codex", "aws-bedrock", "delta", 70, 500),
  limit("claude", "anthropic", "claude-pool", 0),
  limit("pi", "kimi", "pi-one", 20),
];
const pools: PoolsUsageResponse = {
  todayKey: "2026-12-01", weekStartKey: "2026-11-25",
  pools: [{ tool: "claude", name: "claude-pool", active: "alpha", members: [{ name: "alpha", allowed: true }, { name: "beta", allowed: true }, { name: "ghost", allowed: false }] }],
  gateway: { today: { configured: false, rows: [] }, week: { configured: false, rows: [] } },
};
const autoReset: AutoResetResponse = {
  configured: true,
  providers: [
    { provider: "claude", supported: true, memberClaims: { alpha: { pool: "claude-pool", identity: "alpha", startedAt: "2026-12-01T00:00:00.000Z", status: "reset" } }, pools: [{ name: "claude-pool", enabled: true, members: ["alpha", "beta"] }, { name: "usage-less", enabled: false, members: ["lonely"] }] },
    { provider: "kimi", supported: false, reason: "no API" },
  ],
};
const model = () => buildAccountsModel(registries, auth, limits, pools, autoReset);
const filters = (over: Partial<AccountFilters> = {}): AccountFilters => ({ provider: [], status: [], q: "", sort: "name", ...over });

describe("buildAccountsModel", () => {
  test("joins one account per (provider, identity) from every read", () => {
    const m = model();
    const keys = m.accounts.map((a) => a.key);
    expect(keys).toContain("claude/alpha");
    expect(keys).toContain("codex/alpha");
    expect(keys).toContain("zai/only-auth");
    expect(keys).toContain("pi/pi-one");
    expect(keys).toContain("claude/ghost");
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("a pool row is a pool, not an account", () => {
    const m = model();
    expect(m.accounts.some((a) => a.name === "claude-pool")).toBe(false);
    expect(m.pools.map((p) => p.key)).toEqual(["claude/claude-pool", "claude/usage-less"]);
    const pool = m.pools[0]!;
    expect(pool.members.map((x) => x.name)).toEqual(["alpha", "beta", "ghost"]);
    expect(pool.autoReset?.enabled).toBe(true);
    expect(pool.active).toBe("alpha");
    expect(m.pools[1]!.members.map((x) => x.name)).toEqual(["lonely"]);
    expect(m.pools[1]!.summary).toBeNull();
  });

  test("an account keeps the rows of other upstream providers and takes its own row as primary", () => {
    const delta = model().accounts.find((a) => a.key === "codex/delta")!;
    expect(delta.limits.map((r) => r.provider).sort()).toEqual(["aws-bedrock", "openai"]);
    expect(delta.primaryLimit?.provider).toBe("openai");
    expect(delta.worstPercent).toBe(70);
    expect(delta.worstResetsAtMs).toBe(500);
  });

  test("login state, attention, retirement filtering and the last claim come from the existing helpers", () => {
    const m = model();
    const by = (key: string) => m.accounts.find((a) => a.key === key)!;
    expect(by("claude/beta").attention).toBe(true);
    expect(by("claude/alpha").attention).toBe(false);
    expect(by("codex/delta").state).toBe("missing");
    expect(m.accounts.find((a) => a.key === "claude/gone")).toBeUndefined();
    expect(by("gemini/alpha").exclusion?.label).toBe("No registry");
    expect(by("gemini/alpha").readOnly).toBe(true);
    expect(by("claude/alpha").claim?.status).toBe("reset");
    expect(by("claude/alpha").autoResetSupported).toBe(true);
    expect(by("codex/alpha").autoResetSupported).toBe(false);
    expect(by("claude/alpha").colour).toBe("#112233");
    expect(by("zai/only-auth").label).toBe("only-auth");
    expect(by("zai/only-auth").wrapped).toBe(false);
  });

  test("excludes retired pools and retired or deleted members referenced by a registry pool", () => {
    const kimiRegistries = [
      {
        toolName: "kimi",
        path: "k",
        identities: [
          id("work"),
          id("personal", { retired: true }),
          id("kimi-pool", { swapPool: { accounts: ["work", "personal", "deleted-id"], active: "personal" } }),
          id("old-pool", { retired: true, swapPool: { accounts: ["work"], active: "work" } }),
        ],
      },
    ] as unknown as RegistryDto[];
    const m = buildAccountsModel(kimiRegistries, undefined, undefined, undefined, undefined);
    expect(m.accounts.map((a) => a.key)).toEqual(["kimi/work"]);
    expect(m.pools.map((p) => p.key)).toEqual(["kimi/kimi-pool"]);
    expect(m.pools[0]!.members.map((a) => a.name)).toEqual(["work"]);
    expect(m.pools[0]!.active).toBeUndefined();
  });

  test("every read may be missing while it loads", () => {
    const empty = buildAccountsModel(undefined, undefined, undefined, undefined, undefined);
    expect(empty).toEqual({ accounts: [], pools: [], providers: [] });
    const onlyAuth = buildAccountsModel(undefined, auth, undefined, undefined, undefined);
    // Without the pool reads a pool row cannot be told from an account: the page waits for them before it lists accounts.
    expect(onlyAuth.accounts.map((a) => a.key).sort()).toEqual(["claude/alpha", "claude/beta", "claude/claude-pool", "codex/delta", "zai/only-auth"]);
  });

  test("pool summaries need the limits and carry the summed figures; the tokens wait for the usage read on their own", () => {
    const withUsage = buildAccountsModel(registries, auth, limits, pools, autoReset, { usage: [] });
    expect(withUsage.pools[0]!.summary?.members.map((x) => x.name)).toEqual(["alpha", "beta", "ghost"]);
    expect(withUsage.pools[0]!.usageReady).toBe(true);
    // No usage read yet: the windows show, the token figures are marked as not final.
    expect(model().pools[0]!.summary?.windows.length).toBeGreaterThan(0);
    expect(model().pools[0]!.usageReady).toBe(false);
    // No limits read yet: no summary at all.
    expect(buildAccountsModel(registries, auth, undefined, pools, autoReset).pools[0]!.summary).toBeNull();
  });

  test("section state", () => {
    expect(sectionState({ isPending: true, isError: false, data: undefined })).toBe("loading");
    expect(sectionState({ isPending: false, isError: true, data: undefined })).toBe("error");
    expect(sectionState({ isPending: false, isError: true, data: {} })).toBe("ready");
  });
});

describe("views", () => {
  test("provider view: a pooled account shows only inside its pool", () => {
    const sections = providerSections(model(), filters());
    const claude = sections.find((s) => s.provider === "claude")!;
    expect(claude.pools.map((p) => p.pool.name)).toEqual(["claude-pool", "usage-less"]);
    expect(claude.pools[0]!.members.map((m) => m.name)).toEqual(["alpha", "beta", "ghost"]);
    expect(claude.direct.map((a) => a.name)).toEqual([]);
    expect(claude.retired.map((a) => a.name)).toEqual([]);
    expect(sections.find((s) => s.provider === "codex")!.direct.map((a) => a.name)).toEqual(["alpha", "delta"]);
  });

  test("provider filter keeps the named providers, drops unknown names, and an unknown only reads as all", () => {
    expect(providerSections(model(), filters({ provider: ["codex"] })).map((s) => s.provider)).toEqual(["codex"]);
    expect(providerSections(model(), filters({ provider: ["codex", "nope"] })).map((s) => s.provider)).toEqual(["codex"]);
    expect(providerSections(model(), filters({ provider: ["nope"] })).length).toBeGreaterThan(2);
    expect(effectiveProviders(["a"], [])).toEqual(["a"]);
  });

  test("status and text filters apply to the members of a pool", () => {
    const attention = providerSections(model(), filters({ status: ["attention"] }));
    // The codex login that is not signed in needs attention too.
    expect(attention.map((s) => s.provider)).toEqual(["claude", "codex"]);
    expect(attention[0]!.pools[0]!.members.map((m) => m.name)).toEqual(["beta"]);
    const text = providerSections(model(), filters({ q: "delta" }));
    expect(text.map((s) => s.provider)).toEqual(["codex"]);
    // A pool name that matches shows all its members.
    const byPool = providerSections(model(), filters({ q: "claude-pool" }));
    expect(byPool[0]!.pools[0]!.members).toHaveLength(3);
  });

  test("the text filter finds a renewal status label and an error", () => {
    const withRenewal = buildAccountsModel(registries, auth, limits, pools, autoReset, {
      renewals: [{ tool: "claude", identity: "beta", renewer: "gateway", note: "", host: null, gateway: { provider: "claude", identity: "beta", lastRefreshAt: null, lastRefreshReplica: null, lastError: { at: "2026-12-01T00:00:00.000Z", code: "refresh_token_invalidated", detail: "x" }, expiresAt: null, nextRefreshAt: null, revoked: true } }],
    });
    const hit = (q: string) => providerSections(withRenewal, filters({ q })).flatMap((s) => s.pools.flatMap((p) => p.members)).map((m) => m.name);
    expect(hit("sign-in needed")).toEqual(["beta"]);
    expect(hit("invalidated")).toEqual(["beta"]);
  });

  test("sorts: attention first, highest use first, soonest reset first (a missing value last)", () => {
    const names = (sort: AccountFilters["sort"]) => providerSections(model(), filters({ sort, provider: ["claude"] }))[0]!.pools[0]!.members.map((m) => m.name);
    expect(names("name")).toEqual(["alpha", "beta", "ghost"]);
    // Expired first, then the unknown state, then the healthy login.
    expect(names("attention")).toEqual(["beta", "ghost", "alpha"]);
    expect(names("usage")).toEqual(["beta", "alpha", "ghost"]);
    expect(names("reset")).toEqual(["beta", "alpha", "ghost"]);
  });

  test("identity view groups one name across providers", () => {
    const groups = identityGroups(model(), filters());
    const alpha = groups.find((g) => g.name === "alpha")!;
    expect(alpha.accounts.map((a) => a.provider)).toEqual(["claude", "codex", "gemini"]);
  });

  test("pools view lists pools and applies the provider filter", () => {
    expect(poolSectionsFor(model(), filters()).map((s) => s.pool.key)).toEqual(["claude/claude-pool", "claude/usage-less"]);
    expect(poolSectionsFor(model(), filters({ provider: ["codex"] }))).toEqual([]);
  });

  test("filter count", () => {
    expect(activeFilterCount(filters())).toBe(0);
    expect(activeFilterCount(filters({ provider: ["a"], q: " x " }))).toBe(2);
  });
});

describe("routes and URL state", () => {
  test("a pool address always shows the Pools view behind it, whatever view the query names", () => {
    const pool = parseAccountRoute("pools/claude/p");
    for (const chosen of ["provider", "identity", "pools"] as const) expect(viewBehindDetail(pool, chosen)).toBe("pools");
    expect(viewBehindDetail(parseAccountRoute("claude/a"), "identity")).toBe("identity");
    expect(viewBehindDetail(parseAccountRoute(undefined), "provider")).toBe("provider");
  });
  test("detail routes are path segments", () => {
    expect(accountPath("claude", "a b")).toBe("/identities/claude/a%20b");
    expect(poolPath("codex", "p")).toBe("/identities/pools/codex/p");
    expect(parseAccountRoute(undefined)).toEqual({ kind: "list" });
    expect(parseAccountRoute("claude/a%20b")).toEqual({ kind: "account", provider: "claude", name: "a b" });
    expect(parseAccountRoute("pools/codex/p")).toEqual({ kind: "pool", provider: "codex", pool: "p" });
    expect(parseAccountRoute("pools/codex")).toEqual({ kind: "list" });
    expect(parseAccountRoute("a/b/c")).toEqual({ kind: "list" });
    expect(parseAccountRoute("%E0%A4%A")).toEqual({ kind: "list" });
  });

  test("old links redirect, keeping the query that still means something", () => {
    expect(legacyRedirect("/limits", "")).toBe("/identities");
    expect(legacyRedirect("/auth", "")).toBe("/identities");
    expect(legacyRedirect("/limits/anthropic", "")).toBe("/identities?provider=claude");
    expect(legacyRedirect("/limits/openai", "?x=1")).toBe("/identities?provider=codex");
    expect(legacyRedirect("/limits/kimi", "")).toBe("/identities?provider=kimi");
    // Every provider tab the old Limits page could show: the upstream names map to tool names (Bedrock budgets sit on codex rows).
    expect(["anthropic", "openai", "xai", "google", "aws-bedrock", "zai"].map((t) => legacyRedirect(`/limits/${t}`, ""))).toEqual([
      "/identities?provider=claude", "/identities?provider=codex", "/identities?provider=grok", "/identities?provider=gemini", "/identities?provider=codex", "/identities?provider=zai",
    ]);
    expect(legacyRedirect("/limits/overview", "")).toBe("/identities");
    expect(legacyRedirect("/limits/pools/codex/p", "?reset=1")).toBe("/identities/pools/codex/p?reset=1");
    expect(legacyRedirect("/limits/pools/codex/p", "?junk=1")).toBe("/identities/pools/codex/p");
    expect(legacyRedirect("/auth", "?tool=codex&state=attention&sort=identity&dir=desc&q=x")).toBe("/identities?provider=codex&q=x&sort=name&status=attention");
    // `usage` is a valid sort of the Identities page (name, attention, usage, expires, reset), so the old address keeps it.
    expect(legacyRedirect("/limits", "?sort=usage")).toBe("/identities?sort=usage");
    expect(legacyRedirect("/auth", "?sort=usage")).toBe("/identities?sort=usage");
    expect(legacyRedirect("/limits/anthropic", "?sort=reset&q=x")).toBe("/identities?provider=claude&q=x&sort=reset");
    expect(legacyRedirect("/limits", "?sort=nonsense")).toBe("/identities");
    expect(legacyRedirect("/identities", "")).toBeNull();
    expect(legacyRedirect("/usage", "")).toBeNull();
  });

  test("the schema round-trips and drops defaults", () => {
    const state = { view: "pools" as const, provider: ["claude", "codex"], status: ["attention", "ok"], q: "a b", sort: "usage" as const };
    const text = writeUrlState(accountsSchema, state).toString();
    expect(parseUrlState(accountsSchema, new URLSearchParams(text))).toEqual(state);
    expect(writeUrlState(accountsSchema, parseUrlState(accountsSchema, new URLSearchParams())).toString()).toBe("");
    expect(parseUrlState(accountsSchema, new URLSearchParams("view=nope&status=bad,ok&sort=zzz")).status).toEqual(["ok"]);
    expect(parseUrlState(accountsSchema, new URLSearchParams("view=nope")).view).toBe("provider");
  });
});
