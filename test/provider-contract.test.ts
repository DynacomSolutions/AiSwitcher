import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { UPGRADE_SPECS } from "../src/cli/upgrade.ts";
import { BROWSER_CLIENTS, BROWSER_REGISTRIES, type BrowserClient } from "../src/browser/clients.ts";
import { RELAY_AGENTS, ZCODE_AGENT_ID } from "../src/identities/t3-acp-relay.ts";
import { geminiKeepAliveOnce } from "../src/gateway/gemini-renewal.ts";
import { LIMITS_PROVIDERS } from "../src/gateway/admin.ts";
import { PrometheusMetrics } from "../src/gateway/metrics.ts";
import { adapterFor } from "../src/gateway/providers/index.ts";
import { routeFor } from "../src/gateway/routes.ts";
import { GATEWAY_PROVIDERS, type ApiStyle, type GatewayProvider } from "../src/gateway/types.ts";
import { UsageTap } from "../src/gateway/usage.ts";
import { instanceIdsFor, planT3Instances, type InstanceKind } from "../src/t3/instances/plan.ts";
import { buildPins, providerCliGaps, PROVIDER_CLIS, type CliGapInputs, type CliPinsFile } from "../src/cli/provider-clis.ts";
import { TOOL_CONFIGS } from "../src/cli/identities/resolve-tool.ts";
import { LOGIN_FLOW_SPECS } from "../src/server/login-specs.ts";
import { GATEWAY_ONLY_READERS } from "../src/server/registries.ts";
import { adapterFor as poolAdapterFor } from "../src/identities/pool/registry.ts";
import { recordAdapterFor } from "../src/identities/pool/record-adapter.ts";
import { GEMINI_POOL_NAME } from "../src/identities/pool/gemini-pool.ts";
import { validPoolRoute } from "../src/gateway/pool-reset-view.ts";
import { reauthenticationMethod } from "../apps/web/src/features/accounts/model.ts";
import { MODELS_PROVIDERS } from "../apps/web/src/lib/models-check.ts";

/**
 * Provider contract (owner rule "provider complete", 29 Nov 2026). Every GatewayProvider must carry every capability below, or sit in
 * the dated ALLOWLIST with a reason. The provider list is GATEWAY_PROVIDERS in src/gateway/types.ts, so a new provider joins the
 * table with no edit here and fails until each cell passes. The table is printed to stdout.
 *
 * An allowlist entry that is no longer needed is printed as STALE and does not fail (remove it in the PR that closes the gap).
 * Keep the allowlist short: it is the list of known gaps, not a place for new ones.
 */

const ROOT = join(import.meta.dir, "..");
const read = (rel: string): string => (existsSync(join(ROOT, rel)) ? readFileSync(join(ROOT, rel), "utf8") : "");
const PROVIDERS = [...GATEWAY_PROVIDERS] as GatewayProvider[];

const CAPS = ["auth", "renewal", "apps-ensure", "models", "cli", "t3", "limits", "usage-tap", "metrics", "page-identities", "page-limits", "page-usage", "page-models", "agent-pool", "page-pools", "page-apps", "page-sessions", "page-auth", "browser"] as const;
type Cap = (typeof CAPS)[number];

/** The API style each provider's native clients use (what a gateway app of that provider serves by default). */
const NATIVE_STYLE: Record<GatewayProvider, ApiStyle> = { claude: "anthropic", codex: "openai", kimi: "anthropic", grok: "openai", zai: "anthropic", opencode: "openai", gemini: "gemini", subq: "openai", bedrock: "openai", grokbuild: "cursor", localllm: "openai", basalt: "openai" };

interface Allowed {
  provider: string;
  cap: Cap;
  /** The day the gap was accepted. */
  date: string;
  reason: string;
}
const NO_ENSURE = "no gateway login, no automatic apps (row 21.434)";
export const ALLOWLIST: Allowed[] = [
  // PR #967 (ENSURE_PROVIDERS) covers claude, codex and gemini; the rest have no gateway login to make apps from.
  ...(["kimi", "grok", "zai", "opencode"] as const).map((provider) => ({ provider, cap: "apps-ensure" as const, date: "2026-11-29", reason: NO_ENSURE })),
  // Kimi CLI retired from cluster pod images (.cluster mo-gtpa6q); wrapper, auth, limits, usage and UI stay.
  { provider: "kimi", cap: "cli", date: "2026-12-23", reason: "Kimi CLI retired from cluster pod images (.cluster mo-gtpa6q)" },
  // SubQ (3 Dec 2026): an API-key provider with no CLI of its own, no limits or usage endpoint and no swap pools. It has automatic apps
  // (`t3-subq-<identity>`, `agents-subq`) and a T3 instance (`t3-subq-<x>`, the OpenCode ACP agent on the gateway app).
  { provider: "subq", cap: "limits", date: "2026-12-03", reason: "SubQ publishes no limits or usage endpoint" },
  { provider: "subq", cap: "page-limits", date: "2026-12-03", reason: "SubQ publishes no limits or usage endpoint" },
  { provider: "subq", cap: "agent-pool", date: "2026-12-03", reason: "no swap pools: a pool app uses every non-retired login, nothing is stored to list" },
  { provider: "subq", cap: "browser", date: "2026-12-03", reason: "no SubQ client runs a browser MCP session (the CLI is OpenCode)" },
  // AWS Bedrock (3 Dec 2026): the first slice is the gateway adapter, the store-held key and the Console key dialog. These gaps are the follow-ups.
  ...(["apps-ensure", "t3", "limits", "page-limits", "agent-pool", "browser"] as const).map((cap) => ({
    provider: "bedrock",
    cap,
    date: "2026-12-03",
    reason: {
      "apps-ensure": "no automatic apps yet: a Bedrock app is made by hand with ais gateway app",
      t3: "no T3 instance kind runs a Bedrock app yet (Claude Code with CLAUDE_CODE_USE_BEDROCK is the planned one)",
      limits: "Bedrock quotas are AWS service quotas: no per-key usage window to read",
      "page-limits": "Bedrock quotas are AWS service quotas: no per-key usage window to read",
      "agent-pool": "no pool adapter yet: a pool app uses every Bedrock account that holds a key",
      browser: "no browser MCP client of its own: Bedrock serves models, and the coding agents carry the browser endpoint",
    }[cap],
  })),
  // Grok Build (7 Dec 2026): DB-first gateway provider for T3's cursor driver (@cursor/sdk). Follow-up slices wire automatic apps, T3 sync, and limits.
  ...(["apps-ensure", "t3", "limits", "page-limits", "agent-pool", "browser"] as const).map((cap) => ({
    provider: "grokbuild",
    cap,
    date: "2026-12-07",
    reason: {
      "apps-ensure": "no automatic apps yet: a Grok Build app is registered via ais gateway app",
      t3: "T3 0.1.14 manages cursor driver instances in .cluster with CURSOR_BACKEND_URL",
      limits: "Grok Build usage is read by the T3 cursor driver or Cursor dashboard, not an AIS limits poller yet",
      "page-limits": "Grok Build usage is read by the T3 cursor driver or Cursor dashboard, not an AIS limits poller yet",
      "agent-pool": "no pool adapter yet: a pool app uses every Grok Build account that holds a key",
      browser: "Grok Build runs inside T3's bundled Cursor SDK driver with no standalone browser MCP client file",
    }[cap],
  })),
  // Local LLM (8 Dec 2026): env-configured cluster-internal llama.cpp service (AIS_LOCAL_LLM_URL) with no user login, limits or swap pools.
  { provider: "localllm", cap: "limits", date: "2026-12-08", reason: "Local LLM runs on cluster hardware with no vendor quota or limits endpoint" },
  { provider: "localllm", cap: "page-limits", date: "2026-12-08", reason: "Local LLM runs on cluster hardware with no vendor quota or limits endpoint" },
  { provider: "localllm", cap: "agent-pool", date: "2026-12-08", reason: "no swap pools: a pool app uses the synthetic cluster identity when AIS_LOCAL_LLM_URL is set" },
  { provider: "localllm", cap: "page-auth", date: "2026-12-08", reason: "cluster-internal service with no user login or API key; configured via AIS_LOCAL_LLM_URL" },
  { provider: "localllm", cap: "browser", date: "2026-12-08", reason: "no browser MCP client of its own (the CLI is OpenCode)" },
  // Basalt (9 Dec 2026): cluster-internal Basalt service (AIS_BASALT_UPSTREAM) with no user login, limits or swap pools.
  { provider: "basalt", cap: "limits", date: "2026-12-09", reason: "Basalt runs on cluster hardware with no vendor quota or limits endpoint" },
  { provider: "basalt", cap: "page-limits", date: "2026-12-09", reason: "Basalt runs on cluster hardware with no vendor quota or limits endpoint" },
  { provider: "basalt", cap: "agent-pool", date: "2026-12-09", reason: "no swap pools: a pool app uses the synthetic cluster identity when basalt is enabled" },
  { provider: "basalt", cap: "page-auth", date: "2026-12-09", reason: "cluster-internal service with no user login or API key; configured via AIS_BASALT_UPSTREAM" },
  { provider: "basalt", cap: "browser", date: "2026-12-09", reason: "no browser MCP client of its own (the CLI is OpenCode)" },
];

interface Cell {
  ok: boolean;
  note: string;
}
const yes = (note: string): Cell => ({ ok: true, note });
const no = (note: string): Cell => ({ ok: false, note });
const has = (rel: string, text: string): boolean => read(rel).includes(text);
/** True when the file keeps no hard-coded provider list (it works over rows), or its list names the provider. */
const namedOrNoList = (rel: string, p: string): boolean => {
  // A missing file is a failed probe: `read` gives "" for it, which would look like "no list" and pass.
  if (!existsSync(join(ROOT, rel))) return false;
  const t = read(rel);
  return !(t.includes('"claude"') && t.includes('"codex"')) || t.includes(`"${p}"`);
};

/**
 * The browser capability: a provider reaches the gateway browser MCP endpoint through at least one client, each client renders with
 * synthetic input, and the provider's token has a source of its own (its own registry, or the pod token file for a provider with no registry).
 */
export function browserCell(p: string, clients: BrowserClient[] | undefined, hasRegistry: boolean): Cell {
  if (!clients || clients.length === 0) return no("no BROWSER_CLIENTS entry");
  const input = { gateway: "https://gw.example.test", ais: "ais", dir: "/f", tokenFile: "/t", tokenFileExplicit: true, token: "SYNTHETIC_FIXTURE_t" };
  for (const c of clients) {
    if (c.provider !== p) return no(`client ${c.id} is listed under ${p} but belongs to ${c.provider}`);
    if (c.kind === "file") {
      const e = c.render(input);
      const text = JSON.stringify(e);
      if (!text.includes("/browser/mcp")) return no(`client ${c.id} does not name /browser/mcp`);
      if (!c.needsToken && text.includes("SYNTHETIC_FIXTURE_t")) return no(`client ${c.id} writes the token text`);
      if (c.targets("/f", "/h", true).length === 0) return no(`client ${c.id} has no target file`);
    } else if (c.kind === "relay") {
      const known = c.agentIds.every((a) => a === ZCODE_AGENT_ID || (RELAY_AGENTS as readonly string[]).includes(a));
      if (!known) return no(`relay client ${c.id} names an agent the relay does not run`);
    }
  }
  if (!hasRegistry && !clients.some((c) => c.kind === "file" && c.needsToken)) return no("no identity registry and no pod token reader");
  return yes(clients.map((c) => `${c.id}:${c.kind}`).join(","));
}

/** The T3 kinds a provider's instances can have (the plan of a pool app, in both Gemini forms). */
const t3KindsOf = (provider: string): InstanceKind[] => {
  const app = { name: `t3-${provider}-pool`, provider, style: "anthropic", target: { kind: "pool" as const }, state: "active" };
  const kinds = [false, true].flatMap((geminiNative) => planT3Instances([app], { geminiNative }).map((i) => i.kind));
  return [...new Set(kinds)];
};
const cliInputs = (): CliGapInputs => ({
  specs: UPGRADE_SPECS,
  kindsOf: t3KindsOf,
  pinsFile: JSON.parse(readFileSync(join(ROOT, "src/cli/cli-pins.json"), "utf8")) as CliPinsFile,
});

function probe(p: GatewayProvider, cap: Cap): Cell {
  const adapter = adapterFor(p);
  switch (cap) {
    case "auth": {
      if (p in LOGIN_FLOW_SPECS) return yes("console login spec");
      if (p === "gemini") return has("src/server/gemini-login.ts", "class") && has("src/server/app.ts", 'toolName === "gemini"') ? yes("console sign-in (gemini-login)") : no("no console sign-in");
      if (p === "subq") return has("src/identities/subq-key.ts", "writeSubqKey") && has("src/server/app.ts", "/api/auth/subq-key") ? yes("key setup (subq-key)") : no("no key setup");
      if (p === "bedrock") return has("src/server/gateway-registry.ts", "gatewayWriteBedrockKey") && has("src/server/app.ts", "/api/auth/bedrock-key") ? yes("key and region setup (bedrock-key)") : no("no key setup");
      if (p === "grokbuild") return has("src/server/gateway-registry.ts", "gatewayWriteGrokbuildKey") && has("src/server/app.ts", "/api/auth/grokbuild-key") ? yes("key setup (grokbuild-key)") : no("no key setup");
      if (p === "localllm") return has("src/gateway/providers/localllm.ts", "AIS_LOCAL_LLM_URL") ? yes("cluster-internal env (AIS_LOCAL_LLM_URL)") : no("no AIS_LOCAL_LLM_URL configuration");
      if (p === "basalt") return has("src/gateway/providers/basalt.ts", "AIS_BASALT_UPSTREAM") ? yes("cluster-internal env (AIS_BASALT_UPSTREAM)") : no("no AIS_BASALT_UPSTREAM configuration");
      if (p === "zai") return has("src/identities/zai-auth.ts", "writeZaiAuthFile") ? yes("key setup (zai-auth)") : no("no key setup");
      if (p === "opencode") return has("src/server/auth.ts", 'credentialPathsForTool("opencode"') && has("src/server/login-specs.ts", "opencode's login prompts") ? yes("terminal handoff, documented") : no("no documented setup");
      return no("no login spec and no key setup");
    }
    case "renewal": {
      if (typeof adapter.refreshable !== "boolean") return no("adapter does not declare refreshable");
      if (!adapter.refreshable) return yes("static key (refreshable: false)");
      const hint = /const REFRESH_HINTS[^{]*\{([^}]*)\}/.exec(read("src/identities/oauth-refresh.ts"))?.[1] ?? "";
      if (new RegExp(`\\b${p}:`).test(hint)) return yes("oauth refresh");
      if (p === "gemini" && typeof geminiKeepAliveOnce === "function") return yes("gemini keep-alive");
      if (p === "grokbuild" && has("src/identities/grokbuild-key.ts", "exchangeGrokbuildApiKey") && has("src/gateway/credentials.ts", "refreshGrokbuild")) return yes("cursor api-key exchange refresh");
      return no("refreshable but no renewer");
    }
    case "apps-ensure": {
      const file = ["src/server/gateway-ensure.ts", "src/gateway/apps-ensure.ts", "src/cli/gateway/apps-ensure.ts"].find((f) => has(f, "ensureGatewayApps"));
      if (!file) return no("ensureGatewayApps not found");
      // PR #967 exports ENSURE_PROVIDERS (the providers that hold a gateway login); a file without it names the provider in plain text.
      const list = /export const ENSURE_PROVIDERS[^=]*=\s*\{([\s\S]*?)\n\};/.exec(read(file))?.[1];
      const named = list !== undefined ? new RegExp(`\\b${p}\\s*:`).test(list) : has(file, `"${p}"`);
      return named ? yes(list !== undefined ? "ENSURE_PROVIDERS" : "ensureGatewayApps") : no(`ensureGatewayApps does not name ${p}`);
    }
    case "models": {
      const route = routeFor(p, NATIVE_STYLE[p], "GET", p === "gemini" ? "/v1beta/models" : "/v1/models");
      if (route?.kind === "serve") return yes("served list");
      return route?.kind === "upstream" && route.models === "list" ? yes("models route") : no("no model list route");
    }
    case "cli": {
      // Every provider ships its CLI (owner rule, 29 Nov 2026): the registry lists it, `ais upgrade` installs it, a source pin has its
      // checksum and a row in cli-pins.json, and every binary that a T3 kind of the provider starts is listed (Z.ai: crush AND zcode).
      const gaps = providerCliGaps([p], cliInputs());
      return gaps.length === 0 ? yes(PROVIDER_CLIS[p].map((c) => c.binary).join(",")) : no(gaps.join("; "));
    }
    case "t3": {
      const ids = instanceIdsFor(p, "pool");
      return ids.length > 0 ? yes(ids.join(",")) : no("no T3 kind in plan.ts");
    }
    case "limits":
      return LIMITS_PROVIDERS.includes(p) ? yes("LIMITS_PROVIDERS") : no("not in LIMITS_PROVIDERS");
    case "usage-tap": {
      const style = adapter.usageStyle(NATIVE_STYLE[p]);
      try {
        new UsageTap(style, "text/event-stream");
        return yes(style);
      } catch {
        return no(`UsageTap rejects ${style}`);
      }
    }
    case "page-identities":
      return p in TOOL_CONFIGS || p in GATEWAY_ONLY_READERS ? yes(p in TOOL_CONFIGS ? "listRegistries (TOOL_CONFIGS)" : "listRegistries (GATEWAY_ONLY_READERS)") : no("in neither TOOL_CONFIGS nor GATEWAY_ONLY_READERS, so listRegistries never lists it");
    case "page-limits": {
      const set = /const LIMIT_TOOLS = new Set<string>\(\[([^\]]*)\]/.exec(read("src/identities/gateway-limits-reader.ts"))?.[1] ?? "";
      if (!LIMITS_PROVIDERS.includes(p)) return no("not in LIMITS_PROVIDERS");
      return new RegExp(`"${p}"`).test(set) ? yes("LIMITS_PROVIDERS and the limits reader") : no("not in gateway-limits-reader LIMIT_TOOLS");
    }
    case "page-usage": {
      const iconSource = `${read("apps/web/src/components/provider-icon.tsx")}\n${read("apps/web/src/lib/provider-icon.ts")}`;
      const icon = new RegExp(`\\b${p}:\\s*[{"]`).test(iconSource);
      return icon && namedOrNoList("src/server/gateway-usage.ts", p) ? yes("ledger rows, icon and label") : no("no provider icon or label, or a provider list without it");
    }
    case "page-models":
      return has("src/server/gateway-models.ts", "GATEWAY_PROVIDERS") && (MODELS_PROVIDERS as readonly string[]).includes(p) ? yes("server and web lists") : no("not in the Models server or web provider list");
    case "agent-pool": {
      // A pool the surfaces can list: a pool adapter (claude, codex, kimi), a record-only adapter (grok, opencode, zai), or Gemini's derived pool.
      if (poolAdapterFor(p as never)) return yes("PoolAdapter");
      if (recordAdapterFor(p)) return yes("record-only pool adapter");
      return p === "gemini" && has("src/server/pools-usage.ts", "loadGatewayOnlyPoolRefs") && GEMINI_POOL_NAME === "agent-pool" ? yes("derived pool (gemini-pool.ts)") : no("no pool adapter, no record-only pool and no derived pool");
    }
    case "page-pools":
      return validPoolRoute(p, "synthetic-pool") ? yes("validPoolRoute") : no("validPoolRoute rejects it");
    case "page-apps":
      return namedOrNoList("src/server/gateway-apps.ts", p) ? yes("generic over the app list") : no("a provider list without it");
    case "page-sessions":
      return namedOrNoList("src/gateway/admin-sessions.ts", p) ? yes("generic over the session rows") : no("a provider list without it");
    case "page-auth": {
      const wrapped = new RegExp(`"${p}"`).test(/export type ToolName =([^;]+);/.exec(read("apps/web/src/types/api.ts"))?.[1] ?? "");
      const method = reauthenticationMethod(p);
      const keyRow =
        (p === "subq" && method === "subq" && has("src/server/subq-auth.ts", "subqAuthEntries")) ||
        (p === "bedrock" && method === "bedrock" && has("apps/web/src/features/accounts/account-actions.tsx", "BedrockKeyDialog") && has("src/server/gateway-registry.ts", "gatewayBedrockAuthEntries")) ||
        (p === "grokbuild" && method === "grokbuild" && has("src/server/gateway-registry.ts", "gatewayGrokbuildAuthEntries"));
      const geminiRow = p === "gemini" && method === "gemini" && has("src/server/gemini-login.ts", 'toolName: "gemini"');
      return (wrapped && method !== null) || keyRow || geminiRow ? yes("Auth page row") : no("no Auth page row");
    }
    case "browser":
      return browserCell(p, BROWSER_CLIENTS[p], p in BROWSER_REGISTRIES);
    case "metrics": {
      const m = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
      m.request({ app: `t3-${p}-synthetic`, provider: p, identity: "synthetic", status: "ok", httpStatus: 200, latencyMs: 1 });
      return m.render().includes(`provider="${p}"`) ? yes("requests counter") : no("provider missing from the requests counter");
    }
  }
}

const allowedFor = (p: string, cap: Cap): Allowed | undefined => ALLOWLIST.find((a) => a.provider === p && a.cap === cap);

describe("provider contract", () => {
  const results = PROVIDERS.map((p) => ({ p, cells: CAPS.map((cap) => ({ cap, ...probe(p, cap) })) }));

  test("lists the gateway providers", () => {
    expect(PROVIDERS.length).toBeGreaterThanOrEqual(7);
    expect(PROVIDERS).toContain("gemini");
  });

  test("every provider has every capability, or a dated allowlist entry", () => {
    const widths = CAPS.map((c) => c.length);
    const rows = [["provider", ...CAPS], ...results.map((r) => [r.p, ...r.cells.map((c) => (c.ok ? (allowedFor(r.p, c.cap) ? "STALE" : "pass") : allowedFor(r.p, c.cap) ? "allowed" : "FAIL"))])];
    const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length), widths[i - 1] ?? 0));
    console.log(`\nProvider contract (${PROVIDERS.length} providers x ${CAPS.length} capabilities)\n${rows.map((r) => r.map((c, i) => c.padEnd(w[i]!)).join("  ").trimEnd()).join("\n")}`);
    const gaps = results.flatMap((r) => r.cells.filter((c) => !c.ok && !allowedFor(r.p, c.cap)).map((c) => `${r.p}/${c.cap}: ${c.note}`));
    const allowed = results.flatMap((r) => r.cells.filter((c) => !c.ok && allowedFor(r.p, c.cap)).map((c) => `${r.p}/${c.cap}: ${c.note} [${allowedFor(r.p, c.cap)!.date}: ${allowedFor(r.p, c.cap)!.reason}]`));
    const stale = ALLOWLIST.filter((a) => results.find((r) => r.p === a.provider)?.cells.find((c) => c.cap === a.cap)?.ok === true).map((a) => `${a.provider}/${a.cap}`);
    console.log(`\nAllowed gaps:\n${allowed.map((a) => `  ${a}`).join("\n") || "  none"}\n${stale.length > 0 ? `Stale allowlist entries (remove them): ${stale.join(", ")}\n` : ""}`);
    expect(gaps).toEqual([]);
  });

  test("every allowlist entry names a real provider, a real capability and a reason", () => {
    for (const a of ALLOWLIST) {
      expect(PROVIDERS).toContain(a.provider as GatewayProvider);
      expect(CAPS).toContain(a.cap);
      expect(a.reason.length).toBeGreaterThan(10);
      expect(a.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  test("gemini has no allowlisted gap", () => {
    expect(ALLOWLIST.filter((a) => a.provider === "gemini")).toEqual([]);
  });

  test("a missing source file fails the list probes instead of passing", () => {
    expect(namedOrNoList("src/does-not-exist.ts", "gemini")).toBe(false);
    expect(namedOrNoList("src/server/gateway-apps.ts", "gemini")).toBe(true);
  });

  test("a provider with no browser client fails the browser capability", () => {
    expect(browserCell("newprov", undefined, true).ok).toBe(false);
    expect(browserCell("newprov", [], true).ok).toBe(false);
    // A client listed under the wrong provider, or a relay client for an agent the relay does not run, fails too.
    expect(browserCell("kimi", [{ kind: "plugin", id: "x", provider: "claude" }], true).ok).toBe(false);
    expect(browserCell("kimi", [{ kind: "relay", id: "x", provider: "kimi", agentIds: ["unknown-agent"] }], true).ok).toBe(false);
    expect(browserCell("kimi", BROWSER_CLIENTS.kimi, true).ok).toBe(true);
  });

  test("Kimi and Z.ai have a browser client: no provider is blocked", () => {
    for (const p of ["kimi", "zai"] as const) expect(browserCell(p, BROWSER_CLIENTS[p], p in BROWSER_REGISTRIES).ok).toBe(true);
  });

  test("no provider has a T3 gap", () => {
    // A gap is a failure unless the provider carries a dated allowlist entry for it .
    expect(results.flatMap((r) => r.cells.filter((c) => c.cap === "t3" && !c.ok && !allowedFor(r.p, "t3")).map(() => r.p))).toEqual([]);
  });

  test("a provider with no CLI support fails the cli capability", () => {
    const base = cliInputs();
    expect(providerCliGaps(["newprov"], base).join("\n")).toMatch(/newprov: no CLI in PROVIDER_CLIS/);
    expect(providerCliGaps(["newprov"], { ...base, registry: { newprov: [] } })).toHaveLength(1);
  });

  test("a CLI with no installer, no pin or no cli-pins row fails the cli capability", () => {
    const base = cliInputs();
    const one = PROVIDER_CLIS.gemini[0]!;
    const noInstaller = providerCliGaps(["gemini"], { ...base, specs: base.specs.filter((s) => s.cfg.toolName !== "agy") });
    expect(noInstaller.join("\n")).toMatch(/gemini\/agy: no UPGRADE_SPECS entry/);
    const noChecksum = providerCliGaps(["gemini"], { ...base, registry: { gemini: [{ ...one, pin: { kind: "source", version: "1.5.20", probeVersion: "1.5.20" } }] } });
    expect(noChecksum.join("\n")).toMatch(/no checksum/);
    const noRow = providerCliGaps(["gemini"], { ...base, pinsFile: { schema: 1, providers: {} } });
    expect(noRow.join("\n")).toMatch(/cli-pins.json does not carry this pin/);
    const noArg = providerCliGaps(["gemini"], { ...base, registry: { gemini: [{ ...one, podArgs: {} }] } });
    expect(noArg.join("\n")).toMatch(/must name its pod ARG/);
  });

  test("Z.ai passes only with the CLI that T3 runs, not with crush alone", () => {
    const base = cliInputs();
    expect(providerCliGaps(["zai"], base)).toEqual([]);
    const crushOnly = PROVIDER_CLIS.zai.filter((c) => c.binary === "crush");
    const gaps = providerCliGaps(["zai"], { ...base, registry: { zai: crushOnly } });
    expect(gaps.join("\n")).toMatch(/T3 kind acp-zai runs zcode, which PROVIDER_CLIS does not list with role t3/);
    expect(gaps.join("\n")).toMatch(/acp-zai runs zcode-acp/);
  });

  test("every T3 kind of every provider is covered, and Gemini lists both kinds", () => {
    expect(t3KindsOf("gemini").sort()).toEqual(["acp-gemini", "antigravity"]);
    for (const p of PROVIDERS) if (!allowedFor(p, "t3")) expect(t3KindsOf(p).length).toBeGreaterThan(0);
  });

  test("cli-pins.json equals the pins of the registry", () => {
    const committed = JSON.parse(readFileSync(join(ROOT, "src/cli/cli-pins.json"), "utf8")) as CliPinsFile;
    expect(committed).toEqual(buildPins());
  });

  test("every t3 CLI in PROVIDER_CLIS defines a non-empty podArgs.version", () => {
    for (const [provider, clis] of Object.entries(PROVIDER_CLIS)) {
      for (const cli of clis) {
        if (!cli.roles.includes("t3")) continue;
        expect(typeof cli.podArgs.version, `${provider}/${cli.binary} podArgs.version`).toBe("string");
        expect(cli.podArgs.version!.trim().length, `${provider}/${cli.binary} podArgs.version`).toBeGreaterThan(0);
      }
    }
  });
});
