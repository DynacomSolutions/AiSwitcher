import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditT3Instances } from "../../src/t3/instances/audit.ts";
import { fetchGeminiOpencodeModels, geminiOpencodeModels, geminiOpencodeText } from "../../src/t3/instances/gemini-opencode.ts";
import { heldInstanceIds, instanceIdsForApp, isManagedInstanceId, isNativeGeminiId, isPoolInstanceId, parseInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

// Owner decision 13 Dec 2026: the Gemini pool holds Antigravity logins and Google AI Ultra (OpenCode) logins. Each login runs on the
// client of its route, so there is one pool per route and each pin takes the driver of its own login.
const app = (name: string, target: GatewayApp["target"], route?: string): GatewayApp => ({ name, provider: "gemini", target, state: "active", style: "gemini", ...(route ? { route } : {}) });
const pool = { kind: "pool" } as const;
const pin = (identity: string) => ({ kind: "pin", identity }) as const;
const AGY_POOL = app("agents-gemini", pool, "antigravity");
const ULTRA_POOL = app("agents-gemini-opencode", pool, "google-ai-plan");
const AGY_PIN = app("t3-gemini-agyone", pin("agyone"), "antigravity");
const ULTRA_PIN = app("t3-gemini-ultraone", pin("ultraone"), "google-ai-plan");
const ROOT = "https://gw.example.test/gateway";
const TOKEN = ["aisg", "geminiopencode1"].join("_");

describe("plan: Gemini by login route", () => {
  test("each route gets its own pool and each pin takes the form of its own login", () => {
    const plan = planT3Instances([AGY_POOL, ULTRA_POOL, AGY_PIN, ULTRA_PIN], { geminiNative: true });
    expect(plan.map((p) => [p.id, p.kind, p.app, p.who])).toEqual([
      ["t3-gemini-agyone", "antigravity", "t3-gemini-agyone", "agyone"],
      ["t3-gemini-pool", "antigravity", "agents-gemini", "pool"],
      ["t3-gemini-pool-opencode", "opencode-gemini", "agents-gemini-opencode", "pool"],
      ["t3-gemini-ultraone-opencode", "opencode-gemini", "t3-gemini-ultraone", "ultraone"],
    ]);
    // Without the native switch the Antigravity form stays ACP; the Ultra form is OpenCode either way.
    expect(planT3Instances([AGY_POOL, ULTRA_POOL]).map((p) => [p.id, p.kind])).toEqual([
      ["t3-gemini-pool-acp", "acp-gemini"],
      ["t3-gemini-pool-opencode", "opencode-gemini"],
    ]);
  });

  test("ids parse to the pool or the identity and are managed", () => {
    expect(instanceIdsForApp(ULTRA_POOL)).toEqual(["t3-gemini-pool-opencode"]);
    expect(parseInstanceId("t3-gemini-pool-opencode")).toEqual({ provider: "gemini", who: "pool" });
    expect(parseInstanceId("t3-gemini-ultraone-opencode")).toEqual({ provider: "gemini", who: "ultraone" });
    expect(isPoolInstanceId("t3-gemini-pool-opencode")).toBe(true);
    expect(isManagedInstanceId("t3-gemini-ultraone-opencode")).toBe(true);
    expect(isNativeGeminiId("t3-gemini-ultraone-opencode")).toBe(false);
  });

  test("the stored app shape (route only in target.route) plans like the listed shape", () => {
    const stored: GatewayApp = { name: "agents-gemini-opencode", provider: "gemini", target: { kind: "pool", route: "google-ai-plan" }, state: "active", style: "gemini" };
    expect(instanceIdsForApp(stored)).toEqual(["t3-gemini-pool-opencode"]);
  });

  test("a pin whose login route is unknown plans nothing and holds every form of its entry", () => {
    const unknown = app("t3-gemini-ultraone", pin("ultraone"), "unknown");
    expect(planT3Instances([unknown], { geminiNative: true })).toEqual([]);
    expect(heldInstanceIds([unknown])).toEqual(["t3-gemini-ultraone-acp", "t3-gemini-ultraone-opencode", "t3-gemini-ultraone"]);
    expect(heldInstanceIds([ULTRA_PIN, AGY_POOL])).toEqual([]);
  });

  test("the Ultra pool name without the Ultra route, and a pin named *-opencode, give no instance", () => {
    expect(planT3Instances([app("agents-gemini-opencode", pool), app("t3-gemini-x-opencode", pin("x-opencode"), "google-ai-plan")])).toEqual([]);
  });
});

describe("opencode.json of a Gemini OpenCode instance", () => {
  test("the built-in google provider on <app>/v1beta, a file token reference, and enumerated models", () => {
    const enumerated = ["gemini-4-hydrogen", "gemini-5-future"];
    const cfg = JSON.parse(geminiOpencodeText(undefined, `${ROOT}/agents-gemini-opencode/`, enumerated));
    expect(cfg.enabled_providers).toEqual(["google"]);
    expect(cfg.provider.google.options).toEqual({ baseURL: `${ROOT}/agents-gemini-opencode/v1beta`, apiKey: "{file:token}" });
    expect(Object.keys(cfg.provider.google.models)).toEqual(enumerated);
    expect(cfg.model).toBe("google/gemini-4-hydrogen");
  });

  test("writes one effort variant per level the model list names, and none for a model that lists none", () => {
    const cfg = JSON.parse(geminiOpencodeText(undefined, ROOT, ["gemini-4-neon", "gemini-4-plain"], [{ id: "gemini-4-neon", thinkingLevels: ["low", "high"] }, { id: "gemini-4-plain" }]));
    expect(cfg.provider.google.models["gemini-4-neon"].variants).toEqual({
      low: { thinkingConfig: { includeThoughts: true, thinkingLevel: "low" } },
      high: { thinkingConfig: { includeThoughts: true, thinkingLevel: "high" } },
    });
    expect(cfg.provider.google.models["gemini-4-plain"].variants).toBeUndefined();
    expect(cfg.provider.google.models["gemini-4-neon"].reasoning).toBe(true);
  });

  test("fetchGeminiOpencodeModels reads aisThinkingLevels and displayName from the gateway model list", async () => {
    const mockFetch = (async () =>
      Response.json({
        models: [
          { name: "models/gemini-4-neon", displayName: "Gemini 4 Neon", aisThinkingLevels: ["low", "high"] },
          { name: "models/gemini-4-plain", displayName: "gemini-4-plain" },
        ],
      })) as unknown as typeof fetch;
    expect(await fetchGeminiOpencodeModels(ROOT, TOKEN, mockFetch)).toEqual([
      { id: "gemini-4-neon", displayName: "Gemini 4 Neon", thinkingLevels: ["low", "high"] },
      { id: "gemini-4-plain" },
    ]);
    const cfg = JSON.parse(
      geminiOpencodeText(
        undefined,
        ROOT,
        ["gemini-4-neon", "gemini-4-plain"],
        [{ id: "gemini-4-neon", displayName: "Gemini 4 Neon" }, { id: "gemini-4-plain" }],
      ),
    );
    expect(cfg.provider.google.models["gemini-4-neon"].name).toBe("Gemini 4 Neon");
    expect(cfg.provider.google.models["gemini-4-plain"].name).toBe("Gemini 4 Plain");
  });

  test("keeps the user's keys and model choice, preserves existing models when empty, and refuses a file that is not a JSON object", () => {
    const own = JSON.stringify({ theme: "dark", model: "google/gemini-4-neon", provider: { other: { name: "Other" }, google: { models: { "gemini-4-neon": { name: "gemini-4-neon" } } } } });
    const cfg = JSON.parse(geminiOpencodeText(own, ROOT, ["gemini-4-neon"]));
    expect(cfg.theme).toBe("dark");
    expect(cfg.model).toBe("google/gemini-4-neon");
    expect(cfg.provider.other).toEqual({ name: "Other" });
    const offline = JSON.parse(geminiOpencodeText(own, ROOT, []));
    expect(Object.keys(offline.provider.google.models)).toEqual(["gemini-4-neon"]);
    expect(offline.model).toBe("google/gemini-4-neon");
    expect(() => geminiOpencodeText("[]", ROOT, ["gemini-4-neon"])).toThrow(/not a JSON object/);
  });

  test("prunes removed models cleanly when listed is provided", () => {
    const own = JSON.stringify({
      model: "google/gemini-old",
      provider: {
        google: {
          models: {
            "gemini-old": { name: "gemini-old" },
            "gemini-4-neon": { name: "gemini-4-neon", customFlag: true },
          },
        },
      },
    });
    const cfg = JSON.parse(geminiOpencodeText(own, ROOT, ["gemini-4-neon", "gemini-5-new"], [{ id: "gemini-4-neon" }, { id: "gemini-5-new" }]));
    expect(Object.keys(cfg.provider.google.models)).toEqual(["gemini-4-neon", "gemini-5-new"]);
    expect(cfg.provider.google.models["gemini-old"]).toBeUndefined();
    expect(cfg.provider.google.models["gemini-4-neon"].customFlag).toBe(true);
    expect(cfg.model).toBe("google/gemini-4-neon");
  });

  test("geminiOpencodeModels normalises model IDs with no hardcoded fallback", () => {
    expect(geminiOpencodeModels(["models/gemini-4-neon", " gemini-4-neon ", ""])).toEqual(["gemini-4-neon"]);
    expect(geminiOpencodeModels(undefined)).toEqual([]);
    expect(geminiOpencodeModels([])).toEqual([]);
  });

  test("fetchGeminiOpencodeModels enumerates models from GET <url>/v1beta/models", async () => {
    const seen: Array<{ url: string; key: string | null }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), key: new Headers(init?.headers).get("x-goog-api-key") });
      return Response.json({ models: [{ name: "models/gemini-4-hydrogen" }, { name: "models/gemini-5-next" }] });
    }) as unknown as typeof fetch;
    const listed = await fetchGeminiOpencodeModels(`${ROOT}/agents-gemini-opencode/`, TOKEN, mockFetch);
    expect(listed).toEqual([{ id: "gemini-4-hydrogen" }, { id: "gemini-5-next" }]);
    expect(seen).toEqual([{ url: `${ROOT}/agents-gemini-opencode/v1beta/models`, key: TOKEN }]);
  });
});

describe("model limits of a Gemini OpenCode instance come from the model list", () => {
  const LIST = [
    { id: "gemini-4-neon", inputTokenLimit: 777_001, outputTokenLimit: 12_345 },
    { id: "gemini-4-carbon", inputTokenLimit: 500_000 },
    { id: "gemini-4-none" },
  ];

  test("fetchGeminiOpencodeModels reads inputTokenLimit and outputTokenLimit and drops values that are not positive integers", async () => {
    const mockFetch = (async () =>
      Response.json({ models: [{ name: "models/gemini-4-neon", inputTokenLimit: 777_001, outputTokenLimit: 12_345 }, { name: "models/gemini-4-odd", inputTokenLimit: -1, outputTokenLimit: "big" }] })) as unknown as typeof fetch;
    expect(await fetchGeminiOpencodeModels(ROOT, TOKEN, mockFetch)).toEqual([{ id: "gemini-4-neon", inputTokenLimit: 777_001, outputTokenLimit: 12_345 }, { id: "gemini-4-odd" }]);
  });

  test("context and output are written from the list, and a limit the list does not give is left out", () => {
    const cfg = JSON.parse(geminiOpencodeText(undefined, ROOT, LIST.map((m) => m.id), LIST));
    const models = cfg.provider.google.models;
    expect(models["gemini-4-neon"].limit).toEqual({ context: 777_001, output: 12_345 });
    expect(models["gemini-4-carbon"].limit).toEqual({ context: 500_000 });
    expect(models["gemini-4-none"].limit).toBeUndefined();
  });

  test("a stale hardcoded limit is replaced by the list, and removed when the list gives none", () => {
    const stale = JSON.stringify({ provider: { google: { models: { "gemini-4-neon": { limit: { context: 1, output: 2, other: 3 } }, "gemini-4-none": { limit: { context: 1, output: 2 } } } } } });
    const cfg = JSON.parse(geminiOpencodeText(stale, ROOT, LIST.map((m) => m.id), LIST));
    expect(cfg.provider.google.models["gemini-4-neon"].limit).toEqual({ context: 777_001, output: 12_345, other: 3 });
    expect(cfg.provider.google.models["gemini-4-none"].limit).toBeUndefined();
  });

  test("with no list (gateway unreachable) the limits already in the file stay and none is invented", () => {
    const own = JSON.stringify({ provider: { google: { models: { "gemini-4-neon": { limit: { context: 5, output: 6 } } } } } });
    const cfg = JSON.parse(geminiOpencodeText(own, ROOT, ["gemini-4-neon", "gemini-4-new"]));
    expect(cfg.provider.google.models["gemini-4-neon"].limit).toEqual({ context: 5, output: 6 });
    expect(cfg.provider.google.models["gemini-4-new"].limit).toBeUndefined();
  });

  test("the source holds no constant for the limits", async () => {
    const src = await readFile(join(import.meta.dir, "../../src/t3/instances/gemini-opencode.ts"), "utf8");
    expect(src).not.toContain("1_048_576");
    expect(src).not.toContain("GEMINI_OPENCODE_LIMITS");
  });
});

describe("sync and audit: Gemini OpenCode", () => {
  let home: string;
  let tokenFile: string;
  const settingsPath = () => join(home, ".t3", "userdata", "settings.json");
  const settings = async () => JSON.parse(await readFile(settingsPath(), "utf8"));
  const APPS = [ULTRA_POOL, ULTRA_PIN];
  const run = (apps: GatewayApp[] = APPS, customFetch?: typeof fetch) =>
    syncT3Instances({ apps, home, env: {}, secretsPath: tokenFile, gatewayRoot: ROOT, ...(customFetch ? { fetch: customFetch } : {}), now: () => 1_700_000_000_000 });
  const folder = (id: string) => join(home, ".t3", "gateway", id);

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "t3-gemini-opencode-"));
    tokenFile = join(home, "app-tokens");
    await writeFile(tokenFile, `AIS_GATEWAY_APP_AGENTS_GEMINI_OPENCODE_TOKEN=${TOKEN}\nAIS_GATEWAY_APP_T3_GEMINI_ULTRAONE_TOKEN=${TOKEN}\n`);
    await mkdir(join(home, ".t3", "userdata"), { recursive: true });
    await writeFile(settingsPath(), `${JSON.stringify({ providerInstances: { "my-own": { driver: "codex", enabled: true } } })}\n`, { mode: 0o600 });
  });
  afterEach(() => rm(home, { recursive: true, force: true }));

  test("creates local OpenCode ACP entries with their own names, folder config and token", async () => {
    const items = await run();
    expect(items.filter((i) => i.status === "failed" || i.status === "skipped")).toEqual([]);
    const s = await settings();
    expect(s.providerInstances["my-own"]).toBeDefined();
    expect(s.providerInstances["t3-gemini-pool-opencode"]).toMatchObject({
      driver: "acpRegistry",
      displayName: "★ Pool (Gemini OpenCode)",
      enabled: true,
      config: { source: "local", commandPath: join(home, ".local", "bin", "opencode"), commandArgs: ["acp"] },
      environment: [
        { name: "OPENCODE_CONFIG_DIR", value: folder("t3-gemini-pool-opencode"), sensitive: false },
        { name: "XDG_DATA_HOME", value: join(folder("t3-gemini-pool-opencode"), "data"), sensitive: false },
      ],
    });
    expect(s.providerInstances["t3-gemini-ultraone-opencode"].displayName).toBe("Ultraone (Gemini OpenCode)");
    expect(JSON.stringify(s)).not.toContain(TOKEN);
    const cfg = JSON.parse(await readFile(join(folder("t3-gemini-pool-opencode"), "opencode.json"), "utf8"));
    expect(cfg.provider.google.options.baseURL).toBe(`${ROOT}/agents-gemini-opencode/v1beta`);
    expect((await readFile(join(folder("t3-gemini-pool-opencode"), "token"), "utf8")).trim()).toBe(TOKEN);
    expect((await stat(join(folder("t3-gemini-pool-opencode"), "token"))).mode & 0o777).toBe(0o600);
    // A second run changes nothing.
    expect((await run()).filter((i) => i.id.endsWith("-opencode")).map((i) => i.status)).toEqual(["current", "current"]);
  });

  test("an Ultra login that had the Antigravity entry moves to the OpenCode entry, and the old entry goes", async () => {
    const old = { driver: "antigravity", displayName: "Ultraone (Gemini)", enabled: true, config: { binaryPath: "/x/agy" }, environment: [{ name: "AIS_GATEWAY_AGY_APP", value: "t3-gemini-ultraone" }] };
    await writeFile(settingsPath(), `${JSON.stringify({ providerInstances: { "t3-gemini-ultraone": old } })}\n`, { mode: 0o600 });
    const items = await run([ULTRA_PIN]);
    expect(items.find((i) => i.id === "t3-gemini-ultraone")?.status).toBe("removed");
    const s = await settings();
    expect(s.providerInstances["t3-gemini-ultraone"]).toBeUndefined();
    expect(s.providerInstances["t3-gemini-ultraone-opencode"]).toMatchObject({ driver: "acpRegistry", config: { commandArgs: ["acp"] } });
    expect(JSON.stringify(s.providerInstances["t3-gemini-ultraone-opencode"])).not.toContain("AIS_GATEWAY_AGY_APP");
  });

  test("an unreadable route keeps the existing OpenCode entry as it is (no flip to agy)", async () => {
    await run([ULTRA_PIN]);
    const before = (await settings()).providerInstances["t3-gemini-ultraone-opencode"];
    const items = await run([AGY_PIN, app("t3-gemini-ultraone", pin("ultraone"), "unknown")]);
    expect(items.find((i) => i.id.startsWith("t3-gemini-ultraone"))).toBeUndefined();
    const s = await settings();
    expect(s.providerInstances["t3-gemini-ultraone-opencode"]).toEqual(before);
    expect(s.providerInstances["t3-gemini-ultraone"]).toBeUndefined();
  });

  test("audit passes the synced instances and fails one whose baseURL bypasses the gateway", async () => {
    await run();
    const ok = await auditT3Instances({ apps: APPS, home, env: {}, secretsPath: tokenFile, gatewayRoot: ROOT });
    expect(ok.map((r) => [r.id, r.verdict])).toEqual([
      ["t3-gemini-pool-opencode", "pass"],
      ["t3-gemini-ultraone-opencode", "pass"],
    ]);
    const path = join(folder("t3-gemini-pool-opencode"), "opencode.json");
    const cfg = JSON.parse(await readFile(path, "utf8"));
    cfg.provider.google.options.baseURL = "https://generativelanguage.googleapis.com/v1beta";
    await writeFile(path, JSON.stringify(cfg));
    const bad = await auditT3Instances({ apps: APPS, home, env: {}, secretsPath: tokenFile, gatewayRoot: ROOT });
    expect(bad.find((r) => r.id === "t3-gemini-pool-opencode")?.verdict).toBe("fail");
  });

  test("dynamically enumerates models from gateway GET <url>/v1beta/models and preserves existing models on failure", async () => {
    const requested: string[] = [];
    const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requested.push(`${String(input)}|${new Headers(init?.headers).get("x-goog-api-key")}`);
      return Response.json({ models: [{ name: "models/gemini-4-neon" }, { name: "models/gemini-5-live" }] });
    }) as unknown as typeof fetch;
    await run([ULTRA_POOL], okFetch);
    expect(requested).toEqual([`${ROOT}/agents-gemini-opencode/v1beta/models|${TOKEN}`]);
    const cfg1 = JSON.parse(await readFile(join(folder("t3-gemini-pool-opencode"), "opencode.json"), "utf8"));
    expect(Object.keys(cfg1.provider.google.models)).toEqual(["gemini-4-neon", "gemini-5-live"]);
    expect(cfg1.model).toBe("google/gemini-4-neon");

    // When the gateway list fails on a later sync, existing models are preserved without injecting a hardcoded fallback.
    const failFetch = (async () => new Response("error", { status: 502 })) as unknown as typeof fetch;
    await run([ULTRA_POOL], failFetch);
    const cfg2 = JSON.parse(await readFile(join(folder("t3-gemini-pool-opencode"), "opencode.json"), "utf8"));
    expect(Object.keys(cfg2.provider.google.models)).toEqual(["gemini-4-neon", "gemini-5-live"]);
    expect(cfg2.model).toBe("google/gemini-4-neon");

    // When a later live list drops a model, the removed model is pruned cleanly and stale default model updates.
    const nextFetch = (async () => Response.json({ models: [{ name: "models/gemini-5-live" }] })) as unknown as typeof fetch;
    await run([ULTRA_POOL], nextFetch);
    const cfg3 = JSON.parse(await readFile(join(folder("t3-gemini-pool-opencode"), "opencode.json"), "utf8"));
    expect(Object.keys(cfg3.provider.google.models)).toEqual(["gemini-5-live"]);
    expect(cfg3.model).toBe("google/gemini-5-live");
  });
  test("sync writes each model's context and output limits from the gateway list, and omits what the list does not give", async () => {
    const listFetch = (async () =>
      Response.json({ models: [{ name: "models/gemini-4-neon", inputTokenLimit: 777_001, outputTokenLimit: 12_345 }, { name: "models/gemini-5-live" }] })) as unknown as typeof fetch;
    await run([ULTRA_POOL], listFetch);
    const cfg = JSON.parse(await readFile(join(folder("t3-gemini-pool-opencode"), "opencode.json"), "utf8"));
    expect(cfg.provider.google.models["gemini-4-neon"].limit).toEqual({ context: 777_001, output: 12_345 });
    expect(cfg.provider.google.models["gemini-5-live"].limit).toBeUndefined();
  });
  test("sync writes effort variants from the levels in the gateway model list", async () => {
    const levelFetch = (async () =>
      Response.json({ models: [{ name: "models/gemini-4-neon", aisThinkingLevels: ["low", "medium"] }, { name: "models/gemini-4-plain" }] })) as unknown as typeof fetch;
    await run([ULTRA_POOL], levelFetch);
    const cfg = JSON.parse(await readFile(join(folder("t3-gemini-pool-opencode"), "opencode.json"), "utf8"));
    expect(Object.keys(cfg.provider.google.models["gemini-4-neon"].variants)).toEqual(["low", "medium"]);
    expect(cfg.provider.google.models["gemini-4-plain"].variants).toBeUndefined();
  });
});
