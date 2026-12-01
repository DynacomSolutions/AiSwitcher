import { describe, expect, test } from "bun:test";
import { grokTwinNative, instanceIdsForApp, isManagedInstanceId, parseInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";

const app = (name: string, provider: string, target: GatewayApp["target"], state = "active", style = "anthropic"): GatewayApp => ({ name, provider, target, state, style });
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
    expect(plan.map((p) => p.id).sort()).toEqual([POOL_CLAUDE, "codex-pool", "t3-grok-pool", "t3-kimi-pool-acp", "t3-opencode-pool", "t3-zai-pool-acp"]);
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
    expect(plan.map((p) => p.id).sort()).toEqual(["t3-grok-extra", "t3-grok-pool"]);
  });

  test("revoked apps, unrelated apps and unknown providers are skipped", () => {
    const plan = planT3Instances([
      app("t3-claude-gone", "claude", pin("gone"), "revoked"),
      app("service-claude", "claude", pool),
      app("agents-claude", "claude", pool),
    ]);
    expect(plan.map((p) => p.id)).toEqual([POOL_CLAUDE]);
  });

  test("two active apps for one instance id keep the app named after the instance", () => {
    const plan = planT3Instances([app("t3-zai-org-openai", "zai", pin("org")), app("t3-zai-org", "zai", pin("org"))]);
    expect(plan).toHaveLength(1);
    expect(plan[0]!.app).toBe("t3-zai-org");
  });

  test("a zai ACP instance takes the anthropic-style app when the list holds both styles", () => {
    const both = planT3Instances([app("t3-zai-pool", "zai", pool, "active", "openai"), app("agents-zai", "zai", pool, "active", "anthropic")]);
    expect(both.map((p) => [p.id, p.app, p.style])).toEqual([["t3-zai-pool-acp", "agents-zai", "anthropic"]]);
    // An app named after the instance loses to the anthropic-style app of the same identity.
    const pins = planT3Instances([app("t3-zai-org", "zai", pin("org"), "active", "openai"), app("t3-zai-org-anthropic", "zai", pin("org"), "active", "anthropic")]);
    expect(pins.map((p) => [p.id, p.app])).toEqual([["t3-zai-org-acp", "t3-zai-org-anthropic"]]);
    // Two anthropic-style apps: the app named after the instance wins, as for every provider.
    const anth = planT3Instances([app("t3-zai-org-b", "zai", pin("org"), "active", "anthropic"), app("t3-zai-org", "zai", pin("org"), "active", "anthropic")]);
    expect(anth.map((p) => p.app)).toEqual(["t3-zai-org"]);
  });

  test("a zai app list with only an OpenAI-style app still plans the instance, with its style", () => {
    expect(planT3Instances([app("t3-zai-pool", "zai", pool, "active", "openai")])).toEqual([{ id: "t3-zai-pool-acp", kind: "acp-zai", provider: "zai", app: "t3-zai-pool", who: "pool", style: "openai" }]);
  });

  test("the plan holds the app that owns each instance", () => {
    expect(planT3Instances([app("t3-codex-org", "codex", pin("org"))])[0]).toMatchObject({ id: "t3-codex-org", app: "t3-codex-org", provider: "codex" });
  });
});

describe("managed ids", () => {
  test("a leftover Grok ACP twin is managed (the sync removes it) and maps to its native instance", () => {
    expect(isManagedInstanceId("t3-grok-org-acp")).toBe(true);
    expect(grokTwinNative("t3-grok-org-acp")).toBe("t3-grok-org");
    expect(grokTwinNative("t3-grok-org")).toBeUndefined();
    expect(grokTwinNative("t3-kimi-org-acp")).toBeUndefined();
    expect(parseInstanceId("t3-grok-org-acp")).toEqual({ provider: "grok", who: "org" });
    expect(parseInstanceId("t3-grok-org")).toEqual({ provider: "grok", who: "org" });
  });
  test("gateway instance ids are recognised, other ids are not", () => {
    for (const id of [POOL_CLAUDE, "codex-pool", "t3-claude-org", "t3-grok-pool-acp", "t3-grok-x-acp", "t3-kimi-org-acp", "t3-opencode-pool", "t3-zai-org-acp"]) expect(isManagedInstanceId(id)).toBe(true);
    for (const id of ["codex", "claudeAgent", "my-own", "t3-zcode-org-acp", "t3-opencode-org-usage"]) expect(isManagedInstanceId(id)).toBe(false);
  });
  test("instanceIdsForApp lists the ids one app owns", () => {
    expect(instanceIdsForApp(app("t3-grok-org", "grok", pin("org"))).sort()).toEqual(["t3-grok-org"]);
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
    expect(plan.map((p) => p.id)).toEqual(["t3-grok-pool", "t3-grok-x", "t3-opencode-x"]);
    expect(plan.find((p) => p.id === "t3-grok-x")?.app).toBe("t3-grok-x");
    expect(plan.find((p) => p.id === "t3-grok-pool")?.app).toBe("t3-grok-pool");
  });
});
