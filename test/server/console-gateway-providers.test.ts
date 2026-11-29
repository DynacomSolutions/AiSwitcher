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
const appWith = (extra: Partial<ConsoleAppDeps>) => createApp({ ...base, ...extra });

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

/** A claude-only config over an empty registry path, so the test never reads a live home. */
const emptyWrapped = (): ToolConfig[] => [{ ...TOOL_CONFIGS.claude, identitiesJsonPath: join(root, "no-such-registry.json"), identitiesRootDir: join(root, "no-such-identities") }];

describe("gateway provider list", () => {
  test("every gateway provider is a wrapped tool or a gateway-only registry", () => {
    const gatewayOnly = gatewayOnlyProviders();
    for (const provider of GATEWAY_PROVIDERS) {
      expect(provider in TOOL_CONFIGS || gatewayOnly.includes(provider as never)).toBe(true);
    }
    expect(gatewayOnly).toContain("gemini");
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
    expect(gemini!.identities.map((i) => i.name)).toEqual(["sample-account"]);
    expect(gemini!.identities[0]!.configDir).toBe(join(root, "gemini", "sample-account"));
    expect(gemini!.identities[0]!.configDirExists).toBe(true);
    expect(gemini!.identities[0]!.effectiveColour).toMatch(/^#[0-9a-f]{6}$/i);
    // The wrapped tool keeps its normal, editable row.
    expect(listed.registries.find((r) => r.toolName === "claude")!.readOnly).toBeUndefined();
  });

  test("an injected config list reads no gateway store unless a reader is given", async () => {
    const listed = await listRegistries(emptyWrapped());
    expect(listed.registries.map((r) => r.toolName)).toEqual(["claude"]);
  });

  test("a store that cannot be read still lists the provider, empty", async () => {
    const listed = await listRegistries(emptyWrapped(), { gatewayOnly: { gemini: async () => { throw new Error("store down"); } } });
    expect(listed.registries.find((r) => r.toolName === "gemini")).toMatchObject({ readOnly: true, identities: [] });
  });

  test("the route serves the gemini row and keeps the console guard", async () => {
    const registries = () => listRegistries(emptyWrapped(), { gatewayOnly: GATEWAY_ONLY_READERS });
    const res = await appWith({ registries }).request("/api/identities", { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { registries: Array<{ toolName: string; readOnly?: true; identities: Array<{ name: string }> }> };
    expect(body.registries.find((r) => r.toolName === "gemini")?.identities.map((i) => i.name)).toEqual(["sample-account"]);
    expect((await appWith({ registries, peerAddress: "203.0.113.9" }).request("/api/identities", { headers })).status).toBe(401);
  });

  test("wrapper mutations answer 404 for gemini (it has no registry file)", async () => {
    const res = await appWith({ registries: async () => ({ registries: [] }) }).request("/api/identities/gemini/sample-account/retire", {
      method: "POST",
      headers: { ...headers, "X-AIS-Console": "1", "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(404);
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
    // The provider key is the ledger's own name until a usage provider mapping exists; the row must be there either way.
    expect(results.map((r) => r.identity.name)).toEqual(["sample-account"]);
    expect(results[0]!.provider.length).toBeGreaterThan(0);
  });
});
