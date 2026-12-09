import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { CLAUDE_CONFIG, CODEX_CONFIG, GROK_CONFIG, KIMI_CONFIG, PI_CONFIG } from "../../src/identities/tool-configs.ts";
import { join } from "node:path";
import { CredentialCache } from "../../src/gateway/credentials.ts";
import { adapterFor } from "../../src/gateway/providers/index.ts";
import type { GatewayProvider } from "../../src/gateway/types.ts";

const FIXTURES = join(import.meta.dir, "..", "fixtures", "gateway");
const cache = new CredentialCache({ resolveConfigDir: async (provider, identity) => (provider === "gemini" ? join(FIXTURES, "gemini", "gemini", identity) : provider === "subq" ? join(FIXTURES, "subq", "subq", identity) : provider === "bedrock" ? join(FIXTURES, "bedrock", "bedrock", identity) : provider === "grokbuild" ? join(FIXTURES, "grokbuild", "grokbuild", identity) : join(FIXTURES, provider)) });
// Gemini members live at <root>/gemini/<identity>/antigravity.json (the console sign-in's store), so its fixture root is fixtures/gateway/gemini.

// Registries point at empty temp files so the cache never reads the real home directory.
const CONFIGS = [CLAUDE_CONFIG, CODEX_CONFIG, GROK_CONFIG, KIMI_CONFIG, PI_CONFIG];
const saved = CONFIGS.map((c) => c.identitiesJsonPath);
let savedLocalLlmUrl: string | undefined;
let isolation = "";
beforeAll(async () => {
  savedLocalLlmUrl = process.env.AIS_LOCAL_LLM_URL;
  process.env.AIS_LOCAL_LLM_URL = "http://localllm.example.invalid:8080/v1";
  isolation = await mkdtemp(join(tmpdir(), "gw-providers-"));
  for (const [i, c] of CONFIGS.entries()) {
    (c as { identitiesJsonPath: string }).identitiesJsonPath = join(isolation, `${i}.json`);
    await writeFile(c.identitiesJsonPath, JSON.stringify({ version: 1, identities: [] }));
  }
});
afterAll(async () => {
  if (savedLocalLlmUrl === undefined) delete process.env.AIS_LOCAL_LLM_URL;
  else process.env.AIS_LOCAL_LLM_URL = savedLocalLlmUrl;
  CONFIGS.forEach((c, i) => { (c as { identitiesJsonPath: string }).identitiesJsonPath = saved[i]!; });
  await rm(isolation, { recursive: true, force: true });
});

describe("provider adapters", () => {
  test("each adapter builds headers from its fixture credential", async () => {
    const expected: Record<GatewayProvider, Record<string, string>> = {
      claude: { authorization: "Bearer SYNTHETIC_FIXTURE-claude-access-0001", "anthropic-beta": "oauth-2025-04-20" },
      codex: { authorization: "Bearer SYNTHETIC_FIXTURE-codex-access-0001", "chatgpt-account-id": "SYNTHETIC_FIXTURE-account-0001" },
      kimi: { authorization: "Bearer SYNTHETIC_FIXTURE-kimi-access-0001" },
      grok: { authorization: "Bearer SYNTHETIC_FIXTURE-grok-access-0001" },
      zai: { authorization: "Bearer SYNTHETIC_FIXTURE-zai-key-0001" },
      opencode: { authorization: "Bearer SYNTHETIC_FIXTURE-opencode-key-0001" },
      // Gemini is a pass-through: the adapter sets the member's token and nothing else (the client's own headers go on).
      gemini: { authorization: "Bearer SYNTHETIC_FIXTURE-gemini-access-0001" },
      subq: { authorization: "Bearer SYNTHETIC_FIXTURE-subq-key-0001" },
      // Bedrock: the API key as a bearer token (the region only picks the host, in prepare()).
      bedrock: { authorization: "Bearer SYNTHETIC_FIXTURE-bedrock-key-0001" },
      // Grok Build: ConnectRPC uses the exchanged JWT access token; REST catalog uses the stored API key.
      grokbuild: { authorization: "Bearer SYNTHETIC_FIXTURE-grokbuild-access-0001" },
      // Local LLM: cluster-internal llama.cpp protected by NetworkPolicy, no upstream auth header.
      localllm: {},
      // Basalt: cluster-internal Basalt server protected by NetworkPolicy, no upstream auth header.
      basalt: {},
    };
    for (const provider of Object.keys(expected) as GatewayProvider[]) {
      const cred = await cache.get(provider, "id1");
      expect(adapterFor(provider).authHeaders(cred, new Headers())).toEqual(expected[provider]);
    }
  });

  test("gateway token headers are stripped", () => {
    for (const provider of ["claude", "codex", "kimi", "grok", "zai", "opencode", "gemini", "subq", "bedrock", "grokbuild", "localllm", "basalt"] as const) {
      const strip = adapterFor(provider).stripRequestHeaders;
      expect(strip).toContain("authorization");
      expect(strip).toContain("x-api-key");
      expect(strip.every((h) => h === h.toLowerCase())).toBe(true);
    }
    expect(adapterFor("codex").stripRequestHeaders).toContain("chatgpt-account-id");
  });

  test("claude merges client betas with the oauth beta, each once", async () => {
    const cred = await cache.get("claude", "id1");
    const merged = adapterFor("claude").authHeaders(cred, new Headers({ "Anthropic-Beta": "interleaved-thinking-2025-05-14, oauth-2025-04-20" }));
    const betas = (merged["anthropic-beta"] ?? "").split(",").map((b) => b.trim());
    expect(betas.sort()).toEqual(["interleaved-thinking-2025-05-14", "oauth-2025-04-20"]);
  });

  test("strip list removes mixed-case credential headers from a real Headers object", () => {
    const headers = new Headers({
      Authorization: "x", "X-Api-Key": "x", "API-Key": "x", "X-Goog-Api-Key": "x", Cookie: "x", "Proxy-Authorization": "x", "Content-Type": "application/json",
    });
    for (const provider of ["claude", "codex", "kimi", "grok", "zai", "opencode", "gemini", "subq", "bedrock", "grokbuild", "localllm", "basalt"] as const) {
      const copy = new Headers(headers);
      for (const name of adapterFor(provider).stripRequestHeaders) copy.delete(name);
      expect([...copy.keys()]).toEqual(["content-type"]);
    }
  });

  test("upstream bases come from the AIS tool configs", () => {
    expect(adapterFor("claude").upstreamBase("anthropic")).toBe("https://api.anthropic.com");
    expect(adapterFor("zai").upstreamBase("openai")).toBe("https://api.z.ai/api/coding/paas/v4");
    expect(adapterFor("zai").upstreamBase("anthropic")).toBe("https://api.z.ai/api/anthropic");
    expect(adapterFor("codex").upstreamBase("openai")).toBe("https://chatgpt.com/backend-api/codex");
    expect(adapterFor("kimi").upstreamBase("anthropic")).toBe("https://api.kimi.com/coding");
    expect(adapterFor("kimi").upstreamBase("openai")).toBe("https://api.kimi.com/coding/v1");
    expect(adapterFor("opencode").upstreamBase("openai")).toBe("https://opencode.ai/zen/go/v1");
    expect(adapterFor("gemini").upstreamBase("gemini")).toBe("https://daily-cloudcode-pa.googleapis.com");
    expect(adapterFor("subq").upstreamBase("openai")).toBe("https://api.subq.ai/v1");
    expect(adapterFor("grokbuild").upstreamBase("cursor")).toBe("https://api2.cursor.sh");
    expect(adapterFor("localllm").upstreamBase("openai")).toBe("http://localllm.example.invalid:8080/v1");
    expect(adapterFor("basalt").upstreamBase("openai")).toBe("http://local-llm-basalt.local-llm.svc.cluster.local:8080/v1");
  });

  test("unsupported provider and style pairs throw a clear error", () => {
    expect(() => adapterFor("opencode").upstreamBase("anthropic")).toThrow(/opencode.*anthropic/);
    expect(() => adapterFor("gemini").upstreamBase("openai")).toThrow(/gemini.*openai/);
  });

  test("refreshable flag and usage style", () => {
    // Gemini refreshes through the console sign-in's ensureFreshGeminiGrant (credentials.ts), so the 401 retry path applies to it.
    expect(["claude", "codex", "kimi", "grok", "gemini"].map((p) => adapterFor(p as GatewayProvider).refreshable)).toEqual([true, true, true, true, true]);
    expect(["zai", "opencode"].map((p) => adapterFor(p as GatewayProvider).refreshable)).toEqual([false, false]);
    expect(adapterFor("gemini").usageStyle("gemini")).toBe("gemini");
    expect(adapterFor("claude").usageStyle("anthropic")).toBe("anthropic");
    expect(adapterFor("codex").usageStyle("openai")).toBe("openai-responses");
    expect(adapterFor("zai").usageStyle("anthropic")).toBe("anthropic");
    expect(adapterFor("zai").usageStyle("openai")).toBe("openai-chat");
    // SubQ uses a static key and reads Responses usage counters on `/responses` and `/systemone`.
    expect(adapterFor("subq").refreshable).toBe(false);
    expect(adapterFor("subq").usageStyle("openai", "/v1/responses")).toBe("openai-responses");
    expect(adapterFor("subq").usageStyle("openai", "/chat/completions")).toBe("openai-chat");
    expect(adapterFor("subq").usageStyle("openai", "/systemone")).toBe("openai-responses");
    expect(adapterFor("subq").usageStyle("openai")).toBe("openai-chat");
    expect(adapterFor("localllm").refreshable).toBe(false);
    expect(adapterFor("localllm").usageStyle("openai")).toBe("openai-chat");
    expect(adapterFor("localllm").usageStyle("openai", "/chat/completions")).toBe("openai-chat");
    expect(adapterFor("localllm").usageStyle("openai", "/v1/responses")).toBe("openai-responses");
    expect(adapterFor("basalt").refreshable).toBe(false);
    expect(adapterFor("basalt").usageStyle("openai")).toBe("openai-chat");
    expect(adapterFor("basalt").usageStyle("openai", "/chat/completions")).toBe("openai-chat");
    expect(adapterFor("basalt").usageStyle("openai", "/v1/responses")).toBe("openai-responses");
  });
});
