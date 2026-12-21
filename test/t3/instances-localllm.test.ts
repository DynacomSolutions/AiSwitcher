import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayModel } from "../../src/identities/t3-gateway-models.ts";
import { auditT3Instances } from "../../src/t3/instances/audit.ts";
import { localllmOpencodeText } from "../../src/t3/instances/localllm.ts";
import { instanceIdsFor, instanceIdsForApp, isManagedInstanceId, parseInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

const app = (name: string, provider: string, target: GatewayApp["target"], state = "active", style = "openai"): GatewayApp => ({ name, provider, target, state, style });
const pool = { kind: "pool" } as const;
const pin = (identity: string) => ({ kind: "pin", identity }) as const;
const LOCALLLM_APPS: GatewayApp[] = [app("agents-localllm", "localllm", pool), app("t3-localllm-cluster", "localllm", pin("cluster"))];
const ROOT = "https://gw.example.test/gateway";
const TOKEN = ["aisg", "localllmtoken1"].join("_");
const gwModel = (id: string, extra: Partial<GatewayModel> = {}): GatewayModel => ({ id, input: [], reasoning: true, alwaysThinking: false, dynamicTools: false, ...extra });
const LIVE_LOCALLLM_DATA = [
  { id: "qwen3.5-9b-abliterated", display_name: "Abliterated Qwen3.5 9B", context_length: 49152, max_output_tokens: 8192, supports_image_in: true },
  { id: "qwen3-14b-abliterated", display_name: "Abliterated Qwen3 14B", context_length: 24576, max_output_tokens: 8192 },
];
const liveFetch = (data: readonly Record<string, unknown>[] = LIVE_LOCALLLM_DATA): typeof fetch =>
  (async () => Response.json({ object: "list", data })) as unknown as typeof fetch;

describe("plan: Local LLM", () => {
  test("a pool app gives t3-localllm-pool and a pin app gives t3-localllm-<identity> on opencode-localllm", () => {
    const plan = planT3Instances(LOCALLLM_APPS);
    expect(plan.map((p) => [p.id, p.kind, p.app, p.who])).toEqual([
      ["t3-localllm-cluster", "opencode-localllm", "t3-localllm-cluster", "cluster"],
      ["t3-localllm-pool", "opencode-localllm", "agents-localllm", "pool"],
    ]);
  });

  test("ids map both ways and are managed", () => {
    expect(instanceIdsFor("localllm", "pool")).toEqual(["t3-localllm-pool"]);
    expect(instanceIdsFor("localllm", "cluster")).toEqual(["t3-localllm-cluster"]);
    expect(instanceIdsForApp(LOCALLLM_APPS[0]!)).toEqual(["t3-localllm-pool"]);
    expect(parseInstanceId("t3-localllm-pool")).toEqual({ provider: "localllm", who: "pool" });
    expect(parseInstanceId("t3-localllm-cluster")).toEqual({ provider: "localllm", who: "cluster" });
    expect(isManagedInstanceId("t3-localllm-pool")).toBe(true);
    expect(isManagedInstanceId("t3-localllm-pool-usage")).toBe(false);
  });

  test("a revoked app, a foreign pool name and a pin named pool give no instance", () => {
    expect(
      planT3Instances([
        app("t3-localllm-gone", "localllm", pin("gone"), "revoked"),
        app("service-localllm", "localllm", pool),
        app("t3-localllm-pool-pin", "localllm", pin("pool")),
      ]),
    ).toEqual([]);
  });
});

describe("sync and audit: Local LLM", () => {
  let home: string;
  let tokenFile: string;
  const settingsPath = () => join(home, ".t3", "userdata", "settings.json");
  const settings = async () => JSON.parse(await readFile(settingsPath(), "utf8"));
  const run = (extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
    syncT3Instances({ apps: LOCALLLM_APPS, home, env: {}, secretsPath: tokenFile, gatewayRoot: ROOT, fetch: liveFetch(), now: () => 1_700_000_000_000, ...extra });
  const folder = (id: string) => join(home, ".t3", "gateway", id);

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "t3-localllm-"));
    tokenFile = join(home, "app-tokens");
    await writeFile(tokenFile, `AIS_GATEWAY_APP_AGENTS_LOCALLLM_TOKEN=${TOKEN}\nAIS_GATEWAY_APP_T3_LOCALLLM_CLUSTER_TOKEN=${TOKEN}\n`);
    await mkdir(join(home, ".t3", "userdata"), { recursive: true });
    await writeFile(settingsPath(), `${JSON.stringify({ providerInstances: { "my-own": { driver: "codex", enabled: true } } })}\n`, { mode: 0o600 });
  });
  afterEach(() => rm(home, { recursive: true, force: true }));

  test("creates local OpenCode ACP entries named ★ Pool (Llama) and Cluster (Llama)", async () => {
    const items = await run();
    expect(items.filter((i) => i.status === "failed" || i.status === "skipped")).toEqual([]);
    const s = await settings();
    expect(s.providerInstances["my-own"]).toBeDefined();
    const poolEntry = s.providerInstances["t3-localllm-pool"];
    expect(poolEntry).toMatchObject({
      driver: "acpRegistry",
      displayName: "★ Pool (Llama)",
      enabled: true,
      config: { source: "local", commandPath: join(home, ".local", "bin", "opencode"), commandArgs: ["acp"] },
    });
    expect(poolEntry.config.agentId).toBeUndefined();
    expect(poolEntry.environment).toEqual([
      { name: "OPENCODE_CONFIG_DIR", value: folder("t3-localllm-pool"), sensitive: false },
      { name: "XDG_DATA_HOME", value: join(folder("t3-localllm-pool"), "data"), sensitive: false },
    ]);
    expect(s.providerInstances["t3-localllm-cluster"].displayName).toBe("Cluster (Llama)");
    expect(s.providerInstances["t3-localllm-pool-usage"]).toBeUndefined();
    expect(JSON.stringify(s)).not.toContain(TOKEN);
  });

  test("upgrades earlier generated Local LLM display names to Llama while preserving custom names", async () => {
    await writeFile(
      settingsPath(),
      `${JSON.stringify({
        providerInstances: {
          "t3-localllm-pool": { driver: "acpRegistry", displayName: "★ Pool (Local LLM)", enabled: true },
          "t3-localllm-cluster": { driver: "acpRegistry", displayName: "My Custom Local", enabled: true },
        },
      })}\n`,
      { mode: 0o600 },
    );
    await run();
    const s = await settings();
    expect(s.providerInstances["t3-localllm-pool"].displayName).toBe("★ Pool (Llama)");
    expect(s.providerInstances["t3-localllm-cluster"].displayName).toBe("My Custom Local");
  });

  test("writes folder opencode.json targeting the gateway app URL with live models, prunes removed models, and never injects static defaults", async () => {
    const requested: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requested.push(`${String(input)}|${new Headers(init?.headers).get("authorization")}`);
      return Response.json({ object: "list", data: LIVE_LOCALLLM_DATA });
    }) as unknown as typeof fetch;
    await run({ fetch: mockFetch });
    expect(requested).toEqual([
      `${ROOT}/t3-localllm-cluster/models|Bearer ${TOKEN}`,
      `${ROOT}/agents-localllm/models|Bearer ${TOKEN}`,
    ]);
    const text = await readFile(join(folder("t3-localllm-pool"), "opencode.json"), "utf8");
    expect(text).not.toContain(TOKEN);
    const cfg = JSON.parse(text);
    expect(cfg.provider.localllm).toMatchObject({
      npm: "@ai-sdk/openai-compatible",
      name: "Llama",
      options: { baseURL: `${ROOT}/agents-localllm`, apiKey: "{file:token}" },
      models: {
        "qwen3.5-9b-abliterated": {
          name: "Abliterated Qwen3.5 9B",
          tool_call: true,
          reasoning: true,
          attachment: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          limit: { context: 49152, output: 8192 },
        },
        "qwen3-14b-abliterated": {
          name: "Abliterated Qwen3 14B",
          tool_call: true,
          reasoning: true,
          attachment: false,
          modalities: { input: ["text"], output: ["text"] },
          limit: { context: 24576, output: 8192 },
        },
      },
    });
    expect(cfg.enabled_providers).toEqual(["localllm"]);
    expect(cfg.model).toBe("localllm/qwen3.5-9b-abliterated");
    expect((await readFile(join(folder("t3-localllm-pool"), "token"), "utf8")).trim()).toBe(TOKEN);
    expect((await stat(join(folder("t3-localllm-pool"), "token"))).mode & 0o777).toBe(0o600);

    // Live model list replaces old models cleanly (pruning removed ones) and uses configured fallback limits when upstream omits them.
    await run({
      env: {
        AIS_LOCAL_LLM_CTX_SIZE: "65536",
        AIS_LOCAL_LLM_OUTPUT_LIMIT: "12288",
      },
      fetch: liveFetch([{ id: "llama-3-8b", display_name: "Llama 3 8B" }]),
    });
    const updated = JSON.parse(await readFile(join(folder("t3-localllm-pool"), "opencode.json"), "utf8"));
    expect(Object.keys(updated.provider.localllm.models)).toEqual(["llama-3-8b"]);
    expect(updated.provider.localllm.models["llama-3-8b"]).toEqual({
      name: "Llama 3 8B",
      tool_call: true,
      reasoning: true,
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
      limit: { context: 65536, output: 12288 },
    });
    expect(updated.model).toBe("localllm/llama-3-8b");

    // When upstream fails, existing models stay and static defaults are not re-injected.
    const failFetch = (async () => new Response("error", { status: 502 })) as unknown as typeof fetch;
    await run({ fetch: failFetch });
    const kept = JSON.parse(await readFile(join(folder("t3-localllm-pool"), "opencode.json"), "utf8"));
    expect(Object.keys(kept.provider.localllm.models)).toEqual(["llama-3-8b"]);
    expect(kept.model).toBe("localllm/llama-3-8b");
  });

  test("when gateway is unreachable or returns empty on first sync, no static fallback models are injected", async () => {
    const emptyFetch = (async () => Response.json({ object: "list", data: [] })) as unknown as typeof fetch;
    await run({ fetch: emptyFetch });
    const cfg = JSON.parse(await readFile(join(folder("t3-localllm-pool"), "opencode.json"), "utf8"));
    expect(cfg.provider.localllm.models).toEqual({});
    expect(cfg.model).toBeUndefined();
  });

  test("audit passes synced instances and fails if baseURL bypasses the gateway", async () => {
    await run();
    const ok = await auditT3Instances({ apps: LOCALLLM_APPS, home, env: {}, secretsPath: tokenFile, gatewayRoot: ROOT });
    expect(ok.map((r) => [r.id, r.verdict])).toEqual([
      ["t3-localllm-cluster", "pass"],
      ["t3-localllm-pool", "pass"],
    ]);

    const cfgPath = join(folder("t3-localllm-pool"), "opencode.json");
    await writeFile(cfgPath, (await readFile(cfgPath, "utf8")).replace(`${ROOT}/agents-localllm`, "http://local-llm.example.invalid:8080/v1"));
    const bad = await auditT3Instances({ apps: LOCALLLM_APPS, home, env: {}, secretsPath: tokenFile, gatewayRoot: ROOT });
    expect(bad.find((r) => r.id === "t3-localllm-pool")?.verdict).toBe("fail");
  });
});

describe("localllmOpencodeText", () => {
  const LIVE_MODELS: readonly GatewayModel[] = [
    gwModel("qwen3.5-9b-abliterated", { displayName: "Abliterated Qwen3.5 9B", contextLength: 49152, maxOutput: 8192, input: ["image"] }),
    gwModel("qwen3-14b-abliterated", { displayName: "Abliterated Qwen3 14B", contextLength: 24576, maxOutput: 8192 }),
  ];

  test("preserves other providers and chosen model, injects no static models when listed is undefined, and refuses non-object JSON", () => {
    const empty = JSON.parse(localllmOpencodeText(undefined, `${ROOT}/agents-localllm`));
    expect(empty.provider.localllm.models).toEqual({});
    expect(empty.model).toBeUndefined();

    const text = localllmOpencodeText(JSON.stringify({ model: "other/x", provider: { other: { name: "O" } } }), `${ROOT}/agents-localllm`, LIVE_MODELS);
    const cfg = JSON.parse(text);
    expect(cfg.model).toBe("other/x");
    expect(cfg.provider.other).toEqual({ name: "O" });
    expect(cfg.provider.localllm.options.baseURL).toBe(`${ROOT}/agents-localllm`);
    expect(cfg.provider.localllm.models["qwen3.5-9b-abliterated"]).toEqual({
      name: "Abliterated Qwen3.5 9B",
      tool_call: true,
      reasoning: true,
      attachment: true,
      modalities: { input: ["text", "image"], output: ["text"] },
      limit: { context: 49152, output: 8192 },
    });
    expect(cfg.provider.localllm.models["qwen3-14b-abliterated"]).toEqual({
      name: "Abliterated Qwen3 14B",
      tool_call: true,
      reasoning: true,
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
      limit: { context: 24576, output: 8192 },
    });
    expect(() => localllmOpencodeText("[]", ROOT)).toThrow(/not a JSON object/);
    expect(() => localllmOpencodeText("{bad", ROOT)).toThrow(/not valid JSON/);
  });

  test("prunes removed models, preserves existing fields on kept models, and replaces stale localllm default model", () => {
    const existing = JSON.stringify({
      model: "localllm/old-removed-model",
      provider: {
        localllm: {
          models: {
            "old-removed-model": { name: "Removed" },
            "qwen3-14b-abliterated": {
              name: "Old Name",
              customFlag: true,
              limit: { context: 32768, output: 4096, input: 28672 },
            },
          },
        },
      },
    });
    const cfg = JSON.parse(localllmOpencodeText(existing, `${ROOT}/agents-localllm`, LIVE_MODELS));
    expect(Object.keys(cfg.provider.localllm.models)).toEqual(["qwen3.5-9b-abliterated", "qwen3-14b-abliterated"]);
    expect(cfg.model).toBe("localllm/qwen3.5-9b-abliterated");
    expect(cfg.provider.localllm.models["qwen3-14b-abliterated"]).toEqual({
      name: "Abliterated Qwen3 14B",
      customFlag: true,
      tool_call: true,
      reasoning: true,
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
      limit: { context: 24576, output: 8192, input: 28672 },
    });
  });

  test("keeps chosen localllm model when it is still present in listed", () => {
    const existing = JSON.stringify({ model: "localllm/llama-3-8b" });
    const models = [
      gwModel("qwen3-14b-abliterated", { displayName: "Abliterated Qwen3 14B" }),
      gwModel("llama-3-8b", { displayName: "Llama 3 8B" }),
    ];
    const cfg = JSON.parse(localllmOpencodeText(existing, `${ROOT}/agents-localllm`, models));
    expect(cfg.model).toBe("localllm/llama-3-8b");
  });
});
