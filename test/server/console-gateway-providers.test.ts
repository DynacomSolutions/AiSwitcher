import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL_CONFIGS } from "../../src/cli/identities/resolve-tool.ts";
import { GATEWAY_PROVIDERS } from "../../src/gateway/types.ts";
import { poolLimitsPath, validPoolRoute } from "../../src/gateway/pool-reset-view.ts";
import { writeGeminiGrant } from "../../src/identities/gemini-grant.ts";
import { createApp, type ConsoleAppDeps } from "../../src/server/app.ts";
import { GATEWAY_ONLY_READERS, gatewayOnlyProviders, listRegistries } from "../../src/server/registries.ts";
import { MODELS_PROVIDERS } from "../../apps/web/src/lib/models-check.ts";
import type { ToolConfig } from "../../src/identities/types.ts";

/** Every console page and API lists every gateway provider. The provider list is GATEWAY_PROVIDERS; nothing here is a second list. */

const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
const headers = { Host: "127.0.0.1:47129" };
// `enabled: false`: these tests must never reach a gateway, whatever the machine's settings hold.
const appWith = (extra: Partial<ConsoleAppDeps>) => createApp({ ...base, gatewayRegistry: { enabled: false }, ...extra });

let root: string;
let previousRoot: string | undefined;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "ais-console-providers-"));
  previousRoot = process.env.AIS_GATEWAY_MEMBERS_DIR;
  process.env.AIS_GATEWAY_MEMBERS_DIR = root;
  const now = Date.now();
  await writeGeminiGrant("sample-account", { accessToken: "a-SYNTHETIC_FIXTURE", refreshToken: "r-SYNTHETIC_FIXTURE", expiresAt: now + 3_600_000, projectId: "p-SYNTHETIC_FIXTURE", mintedAt: now }, root);
});

afterAll(async () => {
  if (previousRoot === undefined) delete process.env.AIS_GATEWAY_MEMBERS_DIR;
  else process.env.AIS_GATEWAY_MEMBERS_DIR = previousRoot;
  await rm(root, { recursive: true, force: true });
});

/** A SubQ reader over an empty registry: the tests of the Gemini rows must not read a live home. */
const noBedrock = async () => ({ path: join(root, "bedrock"), file: { version: 1 as const, identities: [] } });
const noGrokbuild = async () => ({ path: join(root, "grokbuild"), file: { version: 1 as const, identities: [] } });
const noSubq = async () => ({ path: join(root, "subq"), file: { version: 1 as const, identities: [] } });
const noLocalllm = async () => ({ path: "", file: { version: 1 as const, identities: [] } });
const noBasalt = async () => ({ path: "", file: { version: 1 as const, identities: [] } });

/** A claude-only config over an empty registry path, so the test never reads a live home. */
const emptyWrapped = (): ToolConfig[] => [{ ...TOOL_CONFIGS.claude, identitiesJsonPath: join(root, "no-such-registry.json"), identitiesRootDir: join(root, "no-such-identities") }];

describe("gateway provider list", () => {
  test("every gateway provider is a wrapped tool or a gateway-only registry", () => {
    const gatewayOnly = gatewayOnlyProviders();
    for (const provider of GATEWAY_PROVIDERS) {
      expect(provider in TOOL_CONFIGS || gatewayOnly.includes(provider as never)).toBe(true);
    }
    expect(gatewayOnly).toContain("gemini");
    expect(gatewayOnly).toContain("bedrock");
    expect(gatewayOnly).toContain("grokbuild");
    expect(Object.keys(GATEWAY_ONLY_READERS).sort()).toEqual([...gatewayOnly].sort());
  });

  test("the web models filter lists every gateway provider", () => {
    expect([...MODELS_PROVIDERS].sort()).toEqual([...GATEWAY_PROVIDERS].sort());
  });

  test("pool limits routes accept every gateway provider", () => {
    for (const provider of GATEWAY_PROVIDERS) expect(validPoolRoute(provider, "sample-pool")).toBe(true);
    expect(poolLimitsPath("gemini", "sample-pool")).toBe("/limits/pools/gemini/sample-pool");
  });
});

describe("GET /api/identities", () => {
  test("lists gemini as a read-only registry with its member store logins", async () => {
    const listed = await listRegistries(emptyWrapped(), { gatewayOnly: GATEWAY_ONLY_READERS });
    const gemini = listed.registries.find((r) => r.toolName === "gemini");
    expect(gemini).toBeDefined();
    expect(gemini!.readOnly).toBe(true);
    expect(gemini!.identities.filter((i) => !i.swapPool).map((i) => i.name)).toEqual(["sample-account"]);
    expect(gemini!.identities[0]!.configDir).toBe(join(root, "gemini", "sample-account"));
    expect(gemini!.identities[0]!.configDirExists).toBe(true);
    expect(gemini!.identities[0]!.effectiveColour).toMatch(/^#[0-9a-f]{6}$/i);
    // The wrapped tool keeps its normal, editable row.
    expect(listed.registries.find((r) => r.toolName === "claude")!.readOnly).toBeUndefined();
  });

  test("lists the derived agent-pool after the logins, with the members the gateway pool app offers and no folder of its own", async () => {
    const gatewayOnly = { subq: noSubq, bedrock: noBedrock, grokbuild: noGrokbuild, localllm: noLocalllm, basalt: noBasalt, gemini: async () => ({ path: join(root, "gemini"), file: await GATEWAY_ONLY_READERS.gemini().then((r) => r.file), poolMembers: ["sample-account"] }) };
    const gemini = (await listRegistries(emptyWrapped(), { gatewayOnly })).registries.find((r) => r.toolName === "gemini")!;
    const pool = gemini.identities.at(-1)!;
    expect(pool).toMatchObject({ name: "agent-pool", label: "agent-pool", swapPool: { accounts: ["sample-account"] }, configDir: join(root, "gemini"), configDirExists: true });
    expect(pool.description).toContain("sample-account");
    expect(gemini.identities.filter((i) => i.swapPool)).toHaveLength(1);
    // No pool member (an empty store or a reader with no pool list): no pool row.
    const none = await listRegistries(emptyWrapped(), { gatewayOnly: { subq: noSubq, bedrock: noBedrock, grokbuild: noGrokbuild, localllm: noLocalllm, basalt: noBasalt, gemini: async () => ({ path: join(root, "gemini"), file: { version: 1, identities: [] }, poolMembers: [] }) } });
    expect(none.registries.find((r) => r.toolName === "gemini")!.identities).toEqual([]);
  });

  test("an injected config list reads no gateway store unless a reader is given", async () => {
    const listed = await listRegistries(emptyWrapped());
    expect(listed.registries.map((r) => r.toolName)).toEqual(["claude"]);
  });

  test("a store that cannot be read still lists the provider, empty", async () => {
    const listed = await listRegistries(emptyWrapped(), { gatewayOnly: { subq: noSubq, bedrock: noBedrock, grokbuild: noGrokbuild, localllm: noLocalllm, basalt: noBasalt, gemini: async () => { throw new Error("store down"); } } });
    expect(listed.registries.find((r) => r.toolName === "gemini")).toMatchObject({ readOnly: true, identities: [] });
  });

  test("the route serves the gemini row and keeps the console guard", async () => {
    const registries = () => listRegistries(emptyWrapped(), { gatewayOnly: GATEWAY_ONLY_READERS });
    const res = await appWith({ registries }).request("/api/identities", { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { registries: Array<{ toolName: string; readOnly?: true; identities: Array<{ name: string }> }> };
    expect(body.registries.find((r) => r.toolName === "gemini")?.identities.filter((i) => !(i as { swapPool?: unknown }).swapPool).map((i) => i.name)).toEqual(["sample-account"]);
    expect((await appWith({ registries, peerAddress: "203.0.113.9" }).request("/api/identities", { headers })).status).toBe(401);
  });

  test("every wrapper mutation route answers 404 for gemini (it has no registry file)", async () => {
    const mutations: Array<[string, string, string]> = [
      ["POST", "/api/identities/gemini", JSON.stringify({ name: "sample-account", label: "Sample" })],
      ["PATCH", "/api/identities/gemini/sample-account", JSON.stringify({ label: "Other" })],
      ["DELETE", "/api/identities/gemini/sample-account", ""],
      ["POST", "/api/identities/gemini/sample-account/retire", "{}"],
      ["POST", "/api/identities/gemini/sample-account/unretire", "{}"],
      ["POST", "/api/identities/gemini/sample-account/directories", JSON.stringify({ pattern: "/srv/sample" })],
      ["DELETE", "/api/identities/gemini/sample-account/directories", JSON.stringify({ pattern: "/srv/sample" })],
      ["POST", "/api/identities/gemini/sample-account/aliases", JSON.stringify({ alias: "sample-alias" })],
      ["DELETE", "/api/identities/gemini/sample-account/aliases", JSON.stringify({ alias: "sample-alias" })],
    ];
    const app = appWith({ registries: async () => ({ registries: [] }) });
    for (const [method, path, body] of mutations) {
      const res = await app.request(path, { method, headers: { ...headers, "X-AIS-Console": "1", "content-type": "application/json" }, ...(body ? { body } : {}) });
      expect([method, path, res.status]).toEqual([method, path, 404]);
    }
  });

  test("an excluded gemini login says why: retired, pool, unknown or unreadable (only a real retirement sets retired)", async () => {
    const identity = (name: string) => ({ name, label: name, configDir: join(root, "gemini", name), retired: true as const });
    const reasons: Record<string, "retired" | "pool" | "unknown" | "unreadable"> = { "a-retired": "retired", "a-pool": "pool", "a-unknown": "unknown", "a-unreadable": "unreadable" };
    const listed = await listRegistries(emptyWrapped(), {
      gatewayOnly: { subq: noSubq, bedrock: noBedrock, grokbuild: noGrokbuild, localllm: noLocalllm, basalt: noBasalt, gemini: async () => ({ path: join(root, "gemini"), file: { version: 1, identities: [...Object.keys(reasons).map(identity), { name: "a-live", label: "a-live", configDir: join(root, "gemini", "a-live") }] } }) },
      exclusionReason: async (_provider, name) => reasons[name]!,
    });
    const by = Object.fromEntries(listed.registries.find((r) => r.toolName === "gemini")!.identities.map((i) => [i.name, i]));
    expect(by["a-retired"]).toMatchObject({ retired: true, excluded: "retired" });
    for (const name of ["a-pool", "a-unknown", "a-unreadable"]) {
      expect(by[name]!.retired).toBeUndefined();
      expect(by[name]!.excluded).toBe(reasons[name]!);
    }
    expect(by["a-live"]!.excluded).toBeUndefined();
    expect(by["a-live"]!.retired).toBeUndefined();
  });

  test("the reason reader maps a registry verdict, and a failed or contradicting read is unreadable, never retired", async () => {
    const { exclusionReaderOver } = await import("../../src/server/registries.ts");
    const reader = (verdict: "live" | "retired" | "pool" | "unknown" | "throw") =>
      exclusionReaderOver(async () => {
        if (verdict === "throw") throw new Error("registry unreadable");
        return verdict === "live" ? { verdict, name: "sample-account" } : { verdict };
      });
    const got = await Promise.all((["retired", "pool", "unknown", "live", "throw"] as const).map((v) => reader(v)("gemini", "sample-account")));
    expect(got).toEqual(["retired", "pool", "unknown", "unreadable", "unreadable"]);
  });
});

describe("GET /api/models", () => {
  test("accepts and lists every gateway provider", async () => {
    const entry = (provider: string) => ({
      id: `${provider}.sample-account`, provider, kind: "identity", name: "sample-account",
      upstream: { ok: true, stages: [], models: ["sample-model"] }, apps: [], mismatches: 0,
    });
    const asked: string[] = [];
    const app = appWith({
      gatewayModels: {
        adminConfig: async () => ({ url: "http://admin.test", token: "admin-SYNTHETIC_FIXTURE" }),
        fetch: (async (url: string) => {
          const provider = new URL(url).searchParams.get("provider") ?? "";
          asked.push(provider);
          return Response.json({ generatedAt: "2026-11-29T10:00:00.000Z", entries: [entry(provider)] });
        }) as unknown as typeof fetch,
      },
    });
    for (const provider of GATEWAY_PROVIDERS) {
      const res = await app.request(`/api/models?provider=${provider}`, { headers });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { rows: Array<{ id: string; provider: string }> };
      expect(body.rows.map((r) => r.provider)).toEqual([provider]);
    }
    expect(asked).toEqual([...GATEWAY_PROVIDERS]);
    expect((await app.request("/api/models?provider=unknown", { headers })).status).toBe(400);
  });
});

describe("gateway usage", () => {
  test("a gemini ledger row becomes a gemini usage row", async () => {
    const { gatewayUsageResults } = await import("../../src/server/gateway-usage.ts");
    const results = gatewayUsageResults({
      configured: true,
      rows: [{
        provider: "gemini", identity: "sample-account", app: "sample-app", model: "sample-model", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0,
        cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 1,
      }],
    });
    // The provider key is the ledger's own name until a usage provider mapping exists.
    expect(results.map((r) => r.identity.name)).toEqual(["sample-account"]);
    expect(results[0]!.provider).toBe("gemini");
  });
});
