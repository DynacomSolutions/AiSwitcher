import { describe, expect, test } from "bun:test";
import { instanceIdsForApp, planT3Instances, planT3Issues, isManagedInstanceId, type GatewayApp } from "../../src/t3/instances/plan.ts";

const app = (name: string, provider: string, target: GatewayApp["target"], state = "active", style = provider === "zai" || provider === "grok" ? "openai" : "anthropic"): GatewayApp => ({ name, provider, style, target, state });
const pool = { kind: "pool" } as const;
const pin = (identity: string) => ({ kind: "pin", identity }) as const;

const POOL_CLAUDE = ["claude", "pool"].join("-");

describe("planT3Instances", () => {
  test("pool apps give one pool instance per provider, named by pattern", () => {
    const plan = planT3Instances([
      app("agents-claude", "claude", pool),
      app("agents-codex", "codex", pool),
      app("t3-grok-pool", "grok", pool),
      app("t3-kimi-pool", "kimi", pool),
      app("t3-opencode-pool", "opencode", pool),
      app("t3-zai-pool", "zai", pool),
    ]);
    expect(plan.map((p) => p.id).sort()).toEqual([POOL_CLAUDE, "codex-pool", "t3-grok-pool", "t3-grok-pool-acp", "t3-kimi-pool-acp", "t3-opencode-pool", "t3-zai-pool-acp"]);
  });

  test("pins give t3-<provider>-<identity>; ACP drivers add -acp", () => {
    const plan = planT3Instances([
      app("t3-claude-org", "claude", pin("org")),
      app("t3-codex-org", "codex", pin("org")),
      app("t3-kimi-org", "kimi", pin("org")),
      app("t3-zai-org-openai", "zai", pin("org")),
      app("t3-opencode-org", "opencode", pin("org")),
    ]);
    expect(plan.map((p) => [p.id, p.kind]).sort()).toEqual([
      ["t3-claude-org", "claude"],
      ["t3-codex-org", "codex"],
      ["t3-kimi-org-acp", "acp-kimi"],
      ["t3-opencode-org", "opencode"],
      ["t3-zai-org-acp", "acp-zai"],
    ]);
  });

  test("a new provider app appears without a code change", () => {
    const plan = planT3Instances([app("t3-grok-pool", "grok", pool), app("t3-grok-extra", "grok", pin("extra"))]);
    expect(plan.map((p) => p.id).sort()).toEqual(["t3-grok-extra", "t3-grok-extra-acp", "t3-grok-pool", "t3-grok-pool-acp"]);
  });

  test("revoked apps, unrelated apps and unknown providers are skipped", () => {
    const plan = planT3Instances([
      app("t3-claude-gone", "claude", pin("gone"), "revoked"),
      app("service-claude", "claude", pool),
      app("t3-ali-pool", "ali", pool),
      app("agents-claude", "claude", pool),
    ]);
    expect(plan.map((p) => p.id)).toEqual([POOL_CLAUDE]);
  });

  test("two active apps for one instance id keep the app named after the instance", () => {
    const plan = planT3Instances([app("t3-zai-org-openai", "zai", pin("org")), app("t3-zai-org", "zai", pin("org"))]);
    expect(plan).toHaveLength(1);
    expect(plan[0]!.app).toBe("t3-zai-org");
  });

  test("the plan holds the app that owns each instance", () => {
    expect(planT3Instances([app("t3-codex-org", "codex", pin("org"))])[0]).toMatchObject({ id: "t3-codex-org", app: "t3-codex-org", provider: "codex" });
  });
});

describe("zai API style", () => {
  const zaiPool = (name: string, style: string): GatewayApp => app(name, "zai", pool, "active", style);

  test("an openai-style zai app, named agents-zai or t3-zai-pool, gives the ACP instance", () => {
    for (const name of ["agents-zai", "t3-zai-pool"]) {
      expect(planT3Instances([zaiPool(name, "openai")]).map((p) => [p.id, p.app])).toEqual([["t3-zai-pool-acp", name]]);
      expect(planT3Issues([zaiPool(name, "openai")])).toEqual([]);
    }
  });

  test("an anthropic-only zai pool app gives no instance and a reported reason", () => {
    const apps = [zaiPool("t3-zai-pool", "anthropic")];
    expect(planT3Instances(apps)).toEqual([]);
    expect(instanceIdsForApp(apps[0]!)).toEqual([]);
    const issues = planT3Issues(apps);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ id: "t3-zai-pool-acp", app: "t3-zai-pool" });
    expect(issues[0]!.reason).toContain("anthropic style");
  });

  test("a zai app that gave no style is not trusted", () => {
    const apps = [zaiPool("t3-zai-pool", "")];
    expect(planT3Instances(apps)).toEqual([]);
    expect(planT3Issues(apps)[0]!.reason).toContain("no API style");
  });

  test("with both styles the openai app wins, in either list order", () => {
    const a = zaiPool("agents-zai", "anthropic");
    const o = zaiPool("t3-zai-pool", "openai");
    for (const apps of [[a, o], [o, a]]) {
      expect(planT3Instances(apps).map((p) => [p.id, p.app])).toEqual([["t3-zai-pool-acp", "t3-zai-pool"]]);
      expect(planT3Issues(apps)).toEqual([]);
    }
  });

  test("a pinned anthropic zai app is also left out, an openai one is kept", () => {
    expect(planT3Instances([app("t3-zai-org", "zai", pin("org"), "active", "anthropic")])).toEqual([]);
    expect(planT3Issues([app("t3-zai-org", "zai", pin("org"), "active", "anthropic")]).map((i) => i.id)).toEqual(["t3-zai-org-acp"]);
    expect(planT3Instances([app("t3-zai-org", "zai", pin("org"), "active", "openai")]).map((p) => p.id)).toEqual(["t3-zai-org-acp"]);
  });

  test("the style rule does not touch other providers, and revoked or foreign apps raise no issue", () => {
    expect(planT3Instances([app("agents-claude", "claude", pool, "active", "anthropic"), app("t3-kimi-pool", "kimi", pool, "active", "anthropic")]).map((p) => p.id).sort()).toEqual([POOL_CLAUDE, "t3-kimi-pool-acp"]);
    expect(planT3Issues([zaiPool("t3-zai-gone", "anthropic"), { ...zaiPool("t3-zai-pool", "anthropic"), state: "revoked" }, zaiPool("service-zai", "anthropic")])).toEqual([]);
  });
});

describe("managed ids", () => {
  test("gateway instance ids are recognised, other ids are not", () => {
    for (const id of [POOL_CLAUDE, "codex-pool", "t3-claude-org", "t3-grok-pool-acp", "t3-kimi-org-acp", "t3-opencode-pool", "t3-zai-org-acp"]) expect(isManagedInstanceId(id)).toBe(true);
    for (const id of ["codex", "claudeAgent", "my-own", "t3-zcode-org-acp", "t3-opencode-org-usage"]) expect(isManagedInstanceId(id)).toBe(false);
  });
  test("instanceIdsForApp lists the ids one app owns", () => {
    expect(instanceIdsForApp(app("t3-grok-org", "grok", pin("org"))).sort()).toEqual(["t3-grok-org", "t3-grok-org-acp"]);
  });
});

describe("collision-free ids", () => {
  test("a pin named pool, or ending in -acp or -usage, is skipped so it cannot take the id of another instance", () => {
    const plan = planT3Instances([
      app("t3-grok-pool", "grok", pool),
      app("t3-grok-x", "grok", pin("x")),
      app("t3-grok-pool-pin", "grok", pin("pool")),
      app("t3-grok-x-acp", "grok", pin("x-acp")),
      app("t3-opencode-x", "opencode", pin("x")),
      app("t3-opencode-x-usage", "opencode", pin("x-usage")),
    ]);
    expect(plan.map((p) => p.id)).toEqual(["t3-grok-pool", "t3-grok-pool-acp", "t3-grok-x", "t3-grok-x-acp", "t3-opencode-x"]);
    expect(plan.find((p) => p.id === "t3-grok-x-acp")?.app).toBe("t3-grok-x");
    expect(plan.find((p) => p.id === "t3-grok-pool")?.app).toBe("t3-grok-pool");
  });
});
