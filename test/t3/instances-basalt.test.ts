import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayModel } from "../../src/identities/t3-gateway-models.ts";
import { auditT3Instances } from "../../src/t3/instances/audit.ts";
import { basaltOpencodeText } from "../../src/t3/instances/basalt.ts";
import { instanceIdsFor, instanceIdsForApp, isManagedInstanceId, parseInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

const app = (name: string, provider: string, target: GatewayApp["target"], state = "active", style = "openai"): GatewayApp => ({ name, provider, target, state, style });
const pool = { kind: "pool" } as const;
const pin = (identity: string) => ({ kind: "pin", identity }) as const;
const BASALT_APPS: GatewayApp[] = [app("agents-basalt", "basalt", pool), app("t3-basalt-cluster", "basalt", pin("cluster"))];
const ROOT = "https://gw.example.test/gateway";
const TOKEN = ["aisg", "basalttoken1"].join("_");
const gwModel = (id: string, extra: Partial<GatewayModel> = {}): GatewayModel => ({ id, input: [], reasoning: true, alwaysThinking: false, dynamicTools: false, ...extra });
const LIVE_BASALT_DATA = [
  { id: "qwen4-35b-a3b-uncensored", display_name: "Uncensored Qwen4 35B", context_length: 65536, max_output_tokens: 8192, supports_image_in: true },
  { id: "qwen4-35b-a3b-abliterated", display_name: "Abliterated Qwen4 35B", context_length: 65536, max_output_tokens: 8192, supports_image_in: true },
];
const liveFetch = (data: readonly Record<string, unknown>[] = LIVE_BASALT_DATA): typeof fetch =>
  (async () => Response.json({ object: "list", data })) as unknown as typeof fetch;

describe("plan: Basalt", () => {
  test("a pool app gives t3-basalt-pool and a pin app gives t3-basalt-<identity> on opencode-basalt", () => {
    const plan = planT3Instances(BASALT_APPS);
    expect(plan.map((p) => [p.id, p.kind, p.app, p.who])).toEqual([
      ["t3-basalt-cluster", "opencode-basalt", "t3-basalt-cluster", "cluster"],
      ["t3-basalt-pool", "opencode-basalt", "agents-basalt", "pool"],
    ]);
  });

  test("ids map both ways and are managed", () => {
    expect(instanceIdsFor("basalt", "pool")).toEqual(["t3-basalt-pool"]);
    expect(instanceIdsFor("basalt", "cluster")).toEqual(["t3-basalt-cluster"]);
    expect(instanceIdsForApp(BASALT_APPS[0]!)).toEqual(["t3-basalt-pool"]);
    expect(parseInstanceId("t3-basalt-pool")).toEqual({ provider: "basalt", who: "pool" });
    expect(parseInstanceId("t3-basalt-cluster")).toEqual({ provider: "basalt", who: "cluster" });
    expect(isManagedInstanceId("t3-basalt-pool")).toBe(true);
    expect(isManagedInstanceId("t3-basalt-pool-usage")).toBe(false);
  });

  test("a revoked app, a foreign pool name and a pin named pool give no instance", () => {
    expect(
      planT3Instances([
        app("t3-basalt-gone", "basalt", pin("gone"), "revoked"),
        app("service-basalt", "basalt", pool),
        app("t3-basalt-pool-pin", "basalt", pin("pool")),
      ]),
    ).toEqual([]);
  });
});

describe("sync and audit: Basalt", () => {
  let home: string;
  let tokenFile: string;
  const settingsPath = () => join(home, ".t3", "userdata", "settings.json");
  const settings = async () => JSON.parse(await readFile(settingsPath(), "utf8"));
  const run = (extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
    syncT3Instances({ apps: BASALT_APPS, home, env: {}, secretsPath: tokenFile, gatewayRoot: ROOT, fetch: liveFetch(), now: () => 1_700_000_000_000, ...extra });
  const folder = (id: string) => join(home, ".t3", "gateway", id);

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "t3-basalt-"));
    tokenFile = join(home, "app-tokens");
    await writeFile(tokenFile, `AIS_GATEWAY_APP_AGENTS_BASALT_TOKEN=${TOKEN}\nAIS_GATEWAY_APP_T3_BASALT_CLUSTER_TOKEN=${TOKEN}\n`);
    await mkdir(join(home, ".t3", "userdata"), { recursive: true });
    await writeFile(settingsPath(), `${JSON.stringify({ providerInstances: { "my-own": { driver: "codex", enabled: true } } })}\n`, { mode: 0o600 });
  });
  afterEach(() => rm(home, { recursive: true, force: true }));

  test("creates local OpenCode ACP entries named ★ Pool (Basalt) and Cluster (Basalt)", async () => {
    const items = await run();
    expect(items.filter((i) => i.status === "failed" || i.status === "skipped")).toEqual([]);
    const s = await settings();
    expect(s.providerInstances["my-own"]).toBeDefined();
    const poolEntry = s.providerInstances["t3-basalt-pool"];
    expect(poolEntry).toMatchObject({
      driver: "acpRegistry",
      displayName: "★ Pool (Basalt)",
      enabled: true,
      config: { source: "local", commandPath: join(home, ".local", "bin", "opencode"), commandArgs: ["acp"] },
    });
    expect(poolEntry.config.agentId).toBeUndefined();
    expect(poolEntry.environment).toEqual([
      { name: "OPENCODE_CONFIG_DIR", value: folder("t3-basalt-pool"), sensitive: false },
      { name: "XDG_DATA_HOME", value: join(folder("t3-basalt-pool"), "data"), sensitive: false },
    ]);
    expect(s.providerInstances["t3-basalt-cluster"].displayName).toBe("Cluster (Basalt)");
    expect(s.providerInstances["t3-basalt-pool-usage"]).toBeUndefined();
    expect(JSON.stringify(s)).not.toContain(TOKEN);
  });

  test("writes folder opencode.json targeting the gateway app URL with live models, prunes removed models, and never injects static defaults", async () => {
    const requested: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requested.push(`${String(input)}|${new Headers(init?.headers).get("authorization")}`);
      return Response.json({ object: "list", data: LIVE_BASALT_DATA });
    }) as unknown as typeof fetch;
    await run({ fetch: mockFetch });
    expect(requested).toEqual([
      `${ROOT}/t3-basalt-cluster/models|Bearer ${TOKEN}`,
      `${ROOT}/agents-basalt/models|Bearer ${TOKEN}`,
    ]);
    const text = await readFile(join(folder("t3-basalt-pool"), "opencode.json"), "utf8");
    expect(text).not.toContain(TOKEN);
    const cfg = JSON.parse(text);
    expect(cfg.provider.basalt).toMatchObject({
      npm: "@ai-sdk/openai-compatible",
      name: "Basalt",
      options: { baseURL: `${ROOT}/agents-basalt`, apiKey: "{file:token}" },
      models: {
        "qwen4-35b-a3b-uncensored": {
          name: "Uncensored Qwen4 35B",
          tool_call: true,
          reasoning: true,
          attachment: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          limit: { context: 65536, output: 8192 },
        },
        "qwen4-35b-a3b-abliterated": {
          name: "Abliterated Qwen4 35B",
          tool_call: true,
          reasoning: true,
          attachment: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          limit: { context: 65536, output: 8192 },
        },
      },
    });
    expect(cfg.enabled_providers).toEqual(["basalt"]);
    expect(cfg.model).toBe("basalt/qwen4-35b-a3b-uncensored");
    expect((await readFile(join(folder("t3-basalt-pool"), "token"), "utf8")).trim()).toBe(TOKEN);
    expect((await stat(join(folder("t3-basalt-pool"), "token"))).mode & 0o777).toBe(0o600);

    // Live model list replaces old models cleanly (pruning removed ones) and uses configured fallback limits when upstream omits them.
    await run({
      env: {
        AIS_BASALT_CTX_SIZE: "131072",
        AIS_BASALT_OUTPUT_LIMIT: "12288",
      },
      fetch: liveFetch([{ id: "custom-b", display_name: "Custom B" }]),
    });
    const updated = JSON.parse(await readFile(join(folder("t3-basalt-pool"), "opencode.json"), "utf8"));
    expect(Object.keys(updated.provider.basalt.models)).toEqual(["custom-b"]);
    expect(updated.provider.basalt.models["custom-b"]).toEqual({
      name: "Custom B",
      tool_call: true,
      reasoning: true,
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
      limit: { context: 131072, output: 12288 },
    });
    expect(updated.model).toBe("basalt/custom-b");

    // When upstream fails, existing models stay and static defaults are not re-injected.
    const failFetch = (async () => new Response("error", { status: 502 })) as unknown as typeof fetch;
    await run({ fetch: failFetch });
    const kept = JSON.parse(await readFile(join(folder("t3-basalt-pool"), "opencode.json"), "utf8"));
    expect(Object.keys(kept.provider.basalt.models)).toEqual(["custom-b"]);
    expect(kept.model).toBe("basalt/custom-b");
  });

  test("when gateway is unreachable or returns empty on first sync, no static fallback models are injected", async () => {
    const emptyFetch = (async () => Response.json({ object: "list", data: [] })) as unknown as typeof fetch;
    await run({ fetch: emptyFetch });
    const cfg = JSON.parse(await readFile(join(folder("t3-basalt-pool"), "opencode.json"), "utf8"));
    expect(cfg.provider.basalt.models).toEqual({});
    expect(cfg.model).toBeUndefined();
  });

  test("audit passes synced instances and fails if baseURL bypasses the gateway", async () => {
    await run();
    const ok = await auditT3Instances({ apps: BASALT_APPS, home, env: {}, secretsPath: tokenFile, gatewayRoot: ROOT });
    expect(ok.map((r) => [r.id, r.verdict])).toEqual([
      ["t3-basalt-cluster", "pass"],
      ["t3-basalt-pool", "pass"],
    ]);

    const cfgPath = join(folder("t3-basalt-pool"), "opencode.json");
    await writeFile(cfgPath, (await readFile(cfgPath, "utf8")).replace(`${ROOT}/agents-basalt`, "http://basalt.example.invalid:8080/v1"));
    const bad = await auditT3Instances({ apps: BASALT_APPS, home, env: {}, secretsPath: tokenFile, gatewayRoot: ROOT });
    expect(bad.find((r) => r.id === "t3-basalt-pool")?.verdict).toBe("fail");
  });
});

describe("basaltOpencodeText", () => {
  const LIVE_MODELS: readonly GatewayModel[] = [
    gwModel("qwen4-35b-a3b-uncensored", { displayName: "Uncensored Qwen4 35B", contextLength: 65536, maxOutput: 8192, input: ["image"] }),
    gwModel("qwen4-35b-a3b-abliterated", { displayName: "Abliterated Qwen4 35B", contextLength: 65536, maxOutput: 8192, input: ["image"] }),
  ];

  test("preserves other providers and chosen model, injects no static models when listed is undefined, and refuses non-object JSON", () => {
    const empty = JSON.parse(basaltOpencodeText(undefined, `${ROOT}/agents-basalt`));
    expect(empty.provider.basalt.models).toEqual({});
    expect(empty.model).toBeUndefined();

    const text = basaltOpencodeText(JSON.stringify({ model: "other/x", provider: { other: { name: "O" } } }), `${ROOT}/agents-basalt`, LIVE_MODELS);
    const cfg = JSON.parse(text);
    expect(cfg.model).toBe("other/x");
    expect(cfg.provider.other).toEqual({ name: "O" });
    expect(cfg.provider.basalt.options.baseURL).toBe(`${ROOT}/agents-basalt`);
    expect(cfg.provider.basalt.models["qwen4-35b-a3b-uncensored"]).toEqual({
      name: "Uncensored Qwen4 35B",
      tool_call: true,
      reasoning: true,
      attachment: true,
      modalities: { input: ["text", "image"], output: ["text"] },
      limit: { context: 65536, output: 8192 },
    });
    expect(cfg.provider.basalt.models["qwen4-35b-a3b-abliterated"]).toEqual({
      name: "Abliterated Qwen4 35B",
      tool_call: true,
      reasoning: true,
      attachment: true,
      modalities: { input: ["text", "image"], output: ["text"] },
      limit: { context: 65536, output: 8192 },
    });
    expect(() => basaltOpencodeText("[]", ROOT)).toThrow(/not a JSON object/);
    expect(() => basaltOpencodeText("{bad", ROOT)).toThrow(/not valid JSON/);
  });

  test("prunes removed models, preserves existing fields on kept models, and replaces stale basalt default model", () => {
    const existing = JSON.stringify({
      model: "basalt/old-removed-model",
      provider: {
        basalt: {
          models: {
            "old-removed-model": { name: "Removed" },
            "qwen4-35b-a3b-uncensored": {
              name: "Old Name",
              customFlag: true,
              limit: { context: 32768, output: 4096, input: 28672 },
            },
          },
        },
      },
    });
    const cfg = JSON.parse(basaltOpencodeText(existing, `${ROOT}/agents-basalt`, LIVE_MODELS));
    expect(Object.keys(cfg.provider.basalt.models)).toEqual(["qwen4-35b-a3b-uncensored", "qwen4-35b-a3b-abliterated"]);
    expect(cfg.model).toBe("basalt/qwen4-35b-a3b-uncensored");
    expect(cfg.provider.basalt.models["qwen4-35b-a3b-uncensored"]).toEqual({
      name: "Uncensored Qwen4 35B",
      customFlag: true,
      tool_call: true,
      reasoning: true,
      attachment: true,
      modalities: { input: ["text", "image"], output: ["text"] },
      limit: { context: 65536, output: 8192, input: 28672 },
    });
  });

  test("keeps chosen basalt model when it is still present in listed", () => {
    const existing = JSON.stringify({ model: "basalt/qwen4-35b-a3b-abliterated" });
    const cfg = JSON.parse(basaltOpencodeText(existing, `${ROOT}/agents-basalt`, LIVE_MODELS));
    expect(cfg.model).toBe("basalt/qwen4-35b-a3b-abliterated");
  });
});
