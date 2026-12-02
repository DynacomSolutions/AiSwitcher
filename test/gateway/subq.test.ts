import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialCache, GatewayCredentialError, loadRegistryFor } from "../../src/gateway/credentials.ts";
import { adapterFor } from "../../src/gateway/providers/index.ts";
import { routeFor } from "../../src/gateway/routes.ts";
import { estimateCost, UsageTap } from "../../src/gateway/usage.ts";
import { readSubqKey, subqKeyContent, parseSubqKey, writeSubqKey } from "../../src/identities/subq-key.ts";
import { estimateChatModelTokenCost } from "../../src/identities/model-pricing.ts";
import { inferPricingProvider } from "../../src/server/pricing.ts";

/** SubQ gateway provider: adapter, key store, credential loader and pricing. Every key-shaped value carries SYNTHETIC_FIXTURE. */

const KEY = "SYNTHETIC_FIXTURE-subq-key-0002";
let root: string;
let registry: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "ais-subq-"));
  registry = join(root, "registry", "identities.json");
  await mkdir(join(root, "registry"), { recursive: true });
  await writeFile(
    registry,
    JSON.stringify({
      version: 1,
      identities: [
        { name: "live", label: "Live", configDir: "~/.ais/gateway-members/subq/live" },
        { name: "keyless", label: "Keyless", configDir: "~/.ais/gateway-members/subq/keyless" },
        { name: "old", label: "Old", configDir: "~/.ais/gateway-members/subq/old", retired: true },
      ],
    }),
  );
  await writeSubqKey("live", KEY, root);
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("subq adapter", () => {
  const adapter = adapterFor("subq");

  test("base URL, bearer header and the headers it strips", () => {
    expect(adapter.provider).toBe("subq");
    expect(adapter.upstreamBase("openai")).toBe("https://api.subq.ai/v1");
    expect(adapter.authHeaders({ identity: "live", accessToken: KEY }, new Headers())).toEqual({ authorization: `Bearer ${KEY}` });
    expect(adapter.refreshable).toBe(false);
    for (const h of ["authorization", "x-api-key", "api-key", "cookie"]) expect(adapter.stripRequestHeaders).toContain(h);
  });

  test("the model list is a plain GET of /v1/models", () => {
    const route = routeFor("subq", "openai", "GET", "/v1/models");
    expect(route).toMatchObject({ kind: "upstream", url: "https://api.subq.ai/v1/models", models: "list" });
  });

  test("usage is read from a Chat Completions body and from a Responses body", () => {
    const chat = new UsageTap(adapter.usageStyle("openai", "/chat/completions"), "application/json");
    chat.write(new TextEncoder().encode(JSON.stringify({ model: "subq-savant-1.4", usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 } } })));
    expect(chat.result()).toMatchObject({ model: "subq-savant-1.4", inputTokens: 600, cacheReadTokens: 400, outputTokens: 200 });
    const responses = new UsageTap(adapter.usageStyle("openai", "/v1/responses"), "application/json");
    responses.write(new TextEncoder().encode(JSON.stringify({ model: "subq-snap-1.2", usage: { input_tokens: 500, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } } })));
    expect(responses.result()).toMatchObject({ model: "subq-snap-1.2", inputTokens: 500, outputTokens: 10 });
  });
});

describe("subq pricing", () => {
  test("Savant: $0.10 in, $0.01 cached, $0.50 out per million tokens, and the latest alias", () => {
    const counts = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0 };
    expect(estimateChatModelTokenCost("subq-savant-1.4", counts.inputTokens, counts.outputTokens, counts.cacheReadTokens, 0)).toBeCloseTo(0.1 + 0.5 + 0.01, 10);
    expect(estimateChatModelTokenCost("subq-savant-latest", counts.inputTokens, counts.outputTokens, counts.cacheReadTokens, 0)).toBeCloseTo(0.61, 10);
    expect(estimateCost("subq", { model: "subq-savant-1.4", ...counts })).toBeCloseTo(0.61, 10);
  });

  test("Snap: $0.04 in, nothing for output, and the latest alias", () => {
    expect(estimateChatModelTokenCost("subq-snap-1.2", 1_000_000, 5_000_000, 0, 0)).toBeCloseTo(0.04, 10);
    expect(estimateChatModelTokenCost("subq-snap-latest", 2_000_000, 0, 0, 0)).toBeCloseTo(0.08, 10);
    expect(estimateCost("subq", { model: "subq-snap-1.2", inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeCloseTo(0.04, 10);
  });

  test("an unknown SubQ model is unpriced, never a made-up price", () => {
    expect(estimateChatModelTokenCost("subq-unknown-9", 1, 1, 0, 0)).toBeUndefined();
    expect(inferPricingProvider("subq-savant-1.4")).toBe("subq");
  });
});

describe("subq key store", () => {
  test("the key file holds only the key and reads back; a tombstone reads as no key", async () => {
    expect(parseSubqKey(subqKeyContent(`  ${KEY}  `))).toBe(KEY);
    expect(() => subqKeyContent("   ")).toThrow();
    expect(parseSubqKey("{}\n")).toBeUndefined();
    expect(parseSubqKey("not json")).toBeUndefined();
    expect(await readSubqKey("live", root)).toBe(KEY);
    expect(await readSubqKey("keyless", root)).toBeUndefined();
  });
});

describe("subq credentials", () => {
  test("the registry lists every entry with its member-store key folder, and retired ones stay listed", async () => {
    const file = await loadRegistryFor("subq", root, [registry]);
    expect(file.identities.map((i) => [i.name, i.configDir, i.retired === true])).toEqual([
      ["live", join(root, "subq", "live"), false],
      ["keyless", join(root, "subq", "keyless"), false],
      ["old", join(root, "subq", "old"), true],
    ]);
  });

  test("a missing registry lists none", async () => {
    expect((await loadRegistryFor("subq", root, [join(root, "no-such.json")])).identities).toEqual([]);
  });

  test("the cache serves the stored key, knows a keyless account is logged out and refuses a retired one", async () => {
    const cache = new CredentialCache({ resolveIdentity: async (provider, name) => (await loadRegistryFor(provider, root, [registry])).identities.find((i) => i.name === name) });
    expect(await cache.get("subq", "live")).toEqual({ identity: "live", accessToken: KEY });
    expect(await cache.loggedOut("subq", "live")).toBe(false);
    expect(await cache.loggedOut("subq", "keyless")).toBe(true);
    await expect(cache.get("subq", "keyless")).rejects.toMatchObject({ code: "login-dead" });
    await expect(cache.get("subq", "old")).rejects.toBeInstanceOf(GatewayCredentialError);
    await expect(cache.refreshAfter401("subq", "live", KEY)).rejects.toMatchObject({ name: "NotRefreshableError" });
  });

  test("a rewritten key is picked up on the next read", async () => {
    const cache = new CredentialCache({ resolveIdentity: async (provider, name) => (await loadRegistryFor(provider, root, [registry])).identities.find((i) => i.name === name) });
    expect((await cache.get("subq", "live")).accessToken).toBe(KEY);
    await new Promise((r) => setTimeout(r, 20));
    await writeSubqKey("live", "SYNTHETIC_FIXTURE-subq-key-0003", root);
    expect((await cache.get("subq", "live")).accessToken).toBe("SYNTHETIC_FIXTURE-subq-key-0003");
    await writeSubqKey("live", KEY, root);
  });
});

describe("subq pool management", () => {
  test("a pool offers a SubQ login only while the gateway holds its key", async () => {
    const { poolManagementCheck } = await import("../../src/gateway/serve.ts");
    const cache = new CredentialCache({ resolveIdentity: async (provider, name) => (await loadRegistryFor(provider, root, [registry])).identities.find((i) => i.name === name) });
    const check = poolManagementCheck(cache);
    expect(await check("subq", "live")).toBe(true);
    expect(await check("subq", "keyless")).toBe(false);
  });
});
