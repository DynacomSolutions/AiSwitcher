import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { UPGRADE_SPECS } from "../src/cli/upgrade.ts";
import { geminiKeepAliveOnce } from "../src/gateway/gemini-renewal.ts";
import { LIMITS_PROVIDERS } from "../src/gateway/admin.ts";
import { PrometheusMetrics } from "../src/gateway/metrics.ts";
import { adapterFor } from "../src/gateway/providers/index.ts";
import { routeFor } from "../src/gateway/routes.ts";
import type { ApiStyle, GatewayProvider } from "../src/gateway/types.ts";
import { UsageTap } from "../src/gateway/usage.ts";
import { instanceIdsFor } from "../src/t3/instances/plan.ts";
import { TOOL_CONFIGS } from "../src/cli/identities/resolve-tool.ts";
import { LOGIN_FLOW_SPECS } from "../src/server/login-specs.ts";

/**
 * Provider contract (owner rule "provider complete", 29 Nov 2026). Every GatewayProvider must carry every capability below, or sit in
 * the dated ALLOWLIST with a reason. The provider list is read from the union in src/gateway/types.ts, so a new provider joins the
 * table with no edit here and fails until each cell passes. The table is printed to stdout.
 *
 * An allowlist entry that is no longer needed is printed as STALE and does not fail (remove it in the PR that closes the gap).
 * Keep the allowlist short: it is the list of known gaps, not a place for new ones.
 */

const ROOT = join(import.meta.dir, "..");
const read = (rel: string): string => (existsSync(join(ROOT, rel)) ? readFileSync(join(ROOT, rel), "utf8") : "");
const PROVIDERS = [...(/export type GatewayProvider = ([^;]+);/.exec(read("src/gateway/types.ts"))?.[1] ?? "").matchAll(/"([a-z]+)"/g)].map((m) => m[1]!) as GatewayProvider[];

const CAPS = ["auth", "renewal", "apps-ensure", "models", "cli", "t3", "limits", "usage-tap", "metrics", "page-identities", "page-limits", "page-usage", "page-models", "page-pools", "page-apps", "page-sessions", "page-auth"] as const;
type Cap = (typeof CAPS)[number];

/** The API style each provider's native clients use (what a gateway app of that provider serves by default). */
const NATIVE_STYLE: Record<GatewayProvider, ApiStyle> = { claude: "anthropic", codex: "openai", kimi: "anthropic", grok: "openai", zai: "anthropic", ali: "anthropic", opencode: "openai", gemini: "gemini" };

interface Allowed {
  provider: string;
  cap: Cap;
  /** The day the gap was accepted. */
  date: string;
  reason: string;
}
const PENDING_ENSURE = "gateway apps are not made automatically yet: PR gateway-apps-ensure (ensureGatewayApps) is not on main and no branch exists (pending marker)";
export const ALLOWLIST: Allowed[] = [
  ...(["claude", "codex", "kimi", "grok", "zai", "ali", "opencode", "gemini"] as const).map((provider) => ({ provider, cap: "apps-ensure" as const, date: "2026-11-29", reason: PENDING_ENSURE })),
  { provider: "ali", cap: "t3", date: "2026-11-29", reason: "no T3 kind: Alibaba Token plan runs only through the crush wrapper (`ali`); no ACP agent is wired" },
  { provider: "gemini", cap: "limits", date: "2026-11-29", reason: "closed by PR #963 (gateway-gemini-limits): quota windows in LIMITS_PROVIDERS" },
  // Console pages: a separate worker fixes them, row 25.437 (PR #963 also adds gemini to the limits lists).
  { provider: "gemini", cap: "page-identities", date: "2026-11-29", reason: "closes in row 25.437: TOOL_CONFIGS has no gemini, so listRegistries never lists the Identities page rows" },
  { provider: "gemini", cap: "page-limits", date: "2026-11-29", reason: "closes in row 25.437 (the lists also close in PR #963): LIMITS_PROVIDERS and the limits reader miss gemini" },
  { provider: "gemini", cap: "page-pools", date: "2026-11-29", reason: "closes in row 25.437: pool-reset-view gatewayProviders misses gemini" },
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
  const t = read(rel);
  return !(t.includes('"claude"') && t.includes('"codex"')) || t.includes(`"${p}"`);
};

function probe(p: GatewayProvider, cap: Cap): Cell {
  const adapter = adapterFor(p);
  switch (cap) {
    case "auth": {
      if (p in LOGIN_FLOW_SPECS) return yes("console login spec");
      if (p === "gemini") return has("src/server/gemini-login.ts", "class") && has("src/server/app.ts", 'toolName === "gemini"') ? yes("console sign-in (gemini-login)") : no("no console sign-in");
      if (p === "zai") return has("src/identities/zai-auth.ts", "writeZaiAuthFile") ? yes("key setup (zai-auth)") : no("no key setup");
      if (p === "ali") return has("src/identities/ali-auth.ts", "writeAliAuthFile") ? yes("key setup (ali-auth)") : no("no key setup");
      if (p === "opencode") return has("src/server/auth.ts", 'credentialPathsForTool("opencode"') && has("src/server/login-specs.ts", "opencode's login prompts") ? yes("terminal handoff, documented") : no("no documented setup");
      return no("no login spec and no key setup");
    }
    case "renewal": {
      if (typeof adapter.refreshable !== "boolean") return no("adapter does not declare refreshable");
      if (!adapter.refreshable) return yes("static key (refreshable: false)");
      const hint = /const REFRESH_HINTS[^{]*\{([^}]*)\}/.exec(read("src/identities/oauth-refresh.ts"))?.[1] ?? "";
      if (new RegExp(`\\b${p}:`).test(hint)) return yes("oauth refresh");
      if (p === "gemini" && typeof geminiKeepAliveOnce === "function") return yes("gemini keep-alive");
      return no("refreshable but no renewer");
    }
    case "apps-ensure": {
      const file = ["src/gateway/apps-ensure.ts", "src/cli/gateway/apps-ensure.ts"].find((f) => has(f, "ensureGatewayApps"));
      if (!file) return no("ensureGatewayApps not found");
      return has(file, `"${p}"`) ? yes("ensureGatewayApps") : no(`ensureGatewayApps does not name ${p}`);
    }
    case "models": {
      const route = routeFor(p, NATIVE_STYLE[p], "GET", p === "gemini" ? "/v1beta/models" : "/v1/models");
      if (route?.kind === "serve") return yes("served list");
      return route?.kind === "upstream" && route.models === "list" ? yes("models route") : no("no model list route");
    }
    case "cli": {
      const spec = UPGRADE_SPECS.find((s) => s.cfg.toolName === p || s.cfg.realBinaryName === p);
      return spec ? yes(`UPGRADE_SPECS ${spec.cfg.toolName}`) : no("no UPGRADE_SPECS entry");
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
      return p in TOOL_CONFIGS ? yes("listRegistries (TOOL_CONFIGS)") : no("not in TOOL_CONFIGS, so listRegistries never lists it");
    case "page-limits": {
      const set = /const LIMIT_TOOLS = new Set<string>\(\[([^\]]*)\]/.exec(read("src/identities/gateway-limits-reader.ts"))?.[1] ?? "";
      if (!LIMITS_PROVIDERS.includes(p)) return no("not in LIMITS_PROVIDERS");
      return new RegExp(`"${p}"`).test(set) ? yes("LIMITS_PROVIDERS and the limits reader") : no("not in gateway-limits-reader LIMIT_TOOLS");
    }
    case "page-usage": {
      const icon = new RegExp(`\\b${p}:\\s*[{"]`).test(read("apps/web/src/components/provider-icon.tsx"));
      return icon && namedOrNoList("src/server/gateway-usage.ts", p) ? yes("ledger rows, icon and label") : no("no provider icon or label, or a provider list without it");
    }
    case "page-models":
      return new RegExp(`const PROVIDERS = \\[[^\\]]*"${p}"`).test(read("src/server/gateway-models.ts")) && new RegExp(`MODELS_PROVIDERS = \\[[^\\]]*"${p}"`).test(read("apps/web/src/lib/models-check.ts")) ? yes("server and web lists") : no("not in the Models server or web provider list");
    case "page-pools":
      return new RegExp(`gatewayProviders[^=]*= \\[[^\\]]*"${p}"`).test(read("src/gateway/pool-reset-view.ts")) ? yes("pool-reset-view") : no("not in pool-reset-view gatewayProviders");
    case "page-apps":
      return namedOrNoList("src/server/gateway-apps.ts", p) ? yes("generic over the app list") : no("a provider list without it");
    case "page-sessions":
      return namedOrNoList("src/gateway/admin-sessions.ts", p) ? yes("generic over the session rows") : no("a provider list without it");
    case "page-auth": {
      const wrapped = new RegExp(`"${p}"`).test(/export type ToolName =([^;]+);/.exec(read("apps/web/src/types/api.ts"))?.[1] ?? "");
      return wrapped || has("apps/web/src/pages/auth.tsx", `api.startLogin("${p}"`) ? yes("Auth page row") : no("no Auth page row");
    }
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
    expect(PROVIDERS.length).toBeGreaterThanOrEqual(8);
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

  test("gemini has no allowlisted gap except apps-ensure, PR #963 (limits) and the console pages of row 25.437", () => {
    const allowed = ALLOWLIST.filter((a) => a.provider === "gemini").map((a) => a.cap).sort();
    expect(allowed).toEqual(["apps-ensure", "limits", "page-identities", "page-limits", "page-pools"]);
  });

  test("the ali T3 gap is the only T3 gap", () => {
    expect(results.flatMap((r) => r.cells.filter((c) => c.cap === "t3" && !c.ok).map(() => r.p))).toEqual(["ali"]);
  });
});
