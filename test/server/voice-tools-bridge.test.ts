import { describe, expect, test } from "bun:test";
import { createApp } from "../../src/server/app.ts";
import { consoleHaRoute } from "../../src/server/console-ha.ts";
import type { VoiceAgentRecord, VoiceAgentsStore } from "../../src/server/voice-agents-store.ts";
import { invokeVoiceToolBridge } from "../../src/server/voice-tools-bridge.ts";

function makeFakeAgentsStore(agents: VoiceAgentRecord[]): VoiceAgentsStore {
  return {
    backend: "file",
    async listVoiceAgents() {
      return agents;
    },
    async upsertVoiceAgent(input) {
      return {
        ...input,
        paletteId: input.paletteId ?? "ember",
        customPrompt: input.customPrompt ?? "",
        systemPrompt: input.systemPrompt ?? "",
        tags: input.tags ?? [],
        textOptions: input.textOptions ?? {},
        toolboxes: input.toolboxes ?? [],
        metadata: input.metadata ?? {},
        sortOrder: input.sortOrder ?? 0,
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      };
    },
    async deleteVoiceAgent() {
      return false;
    },
  };
}

function makeAgentRecord(id: string, toolboxes: string[]): VoiceAgentRecord {
  return {
    id,
    name: `Agent ${id}`,
    provider: "grok",
    model: "grok-voice-realtime",
    voice: "Eve",
    paletteId: "ember",
    customPrompt: "",
    systemPrompt: "",
    tags: [],
    textOptions: {},
    toolboxes,
    metadata: {},
    sortOrder: 0,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  };
}

const TOKEN = "SYNTHETIC_FIXTURE_console_token_1234567890";

function makeConsoleApp(opts: {
  agents?: VoiceAgentRecord[];
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}) {
  return createApp({
    token: TOKEN,
    port: 4200,
    startedAt: Date.now(),
    voice: {
      agentsStore: makeFakeAgentsStore(opts.agents ?? []),
      env: opts.env ?? {},
      fetch: opts.fetch,
    },
  });
}

function authHeaders(includeCsrf = true): Record<string, string> {
  return {
    host: "127.0.0.1:4200",
    authorization: `Bearer ${TOKEN}`,
    "content-type": "application/json",
    ...(includeCsrf ? { "x-ais-console": "1" } : {}),
  };
}

describe("POST /api/voice/tools/invoke", () => {
  test("is allowlisted in consoleHaRoute for POST only", () => {
    expect(consoleHaRoute("POST", "/api/voice/tools/invoke")).toBe(true);
    expect(consoleHaRoute("GET", "/api/voice/tools/invoke")).toBe(false);
    expect(consoleHaRoute("PUT", "/api/voice/tools/invoke")).toBe(false);
    expect(consoleHaRoute("DELETE", "/api/voice/tools/invoke")).toBe(false);
  });

  test("enforces X-AIS-Console CSRF header and validates inputs", async () => {
    const app = makeConsoleApp({ agents: [makeAgentRecord("agent-1", ["higgsfield"])] });

    const missingCsrf = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(false),
      body: JSON.stringify({ agentId: "agent-1", toolbox: "higgsfield", action: "generate" }),
    });
    expect(missingCsrf.status).toBe(403);

    const badToolbox = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ agentId: "agent-1", toolbox: "web", action: "search" }),
    });
    expect(badToolbox.status).toBe(400);

    const badAction = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ agentId: "agent-1", toolbox: "higgsfield", action: "  " }),
    });
    expect(badAction.status).toBe(400);

    const badParamsArray = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ agentId: "agent-1", toolbox: "higgsfield", action: "gen", params: ["nope"] }),
    });
    expect(badParamsArray.status).toBe(400);

    const badParamsNul = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ agentId: "agent-1", toolbox: "higgsfield", action: "gen", params: { text: "hi\u0000" } }),
    });
    expect(badParamsNul.status).toBe(400);

    const badScope = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ agentId: "agent-1", toolbox: "higgsfield", action: "gen", grantScope: "root" }),
    });
    expect(badScope.status).toBe(400);
  });

  test("enforces persisted toolbox grant (403 when missing, allowed when granted or session/once)", async () => {
    const app = makeConsoleApp({
      agents: [makeAgentRecord("agent-1", ["web", "t3_read"])],
      env: {},
    });

    const deniedDefault = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ agentId: "agent-1", toolbox: "higgsfield", action: "generate" }),
    });
    expect(deniedDefault.status).toBe(403);

    const deniedPersisted = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        agentId: "agent-1",
        toolbox: "higgsfield",
        action: "generate",
        grantScope: "persisted",
      }),
    });
    expect(deniedPersisted.status).toBe(403);

    const allowedSession = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        agentId: "agent-1",
        toolbox: "higgsfield",
        action: "generate",
        grantScope: "session",
      }),
    });
    expect(allowedSession.status).toBe(200);
    const body = (await allowedSession.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(body.configured).toBe(false);
    expect(body.toolbox).toBe("higgsfield");
  });

  test("returns clean structured unconfigured responses for all three toolboxes", async () => {
    const app = makeConsoleApp({
      agents: [makeAgentRecord("agent-1", ["higgsfield", "local_llm", "cluster_mcp"])],
      env: {},
    });

    for (const toolbox of ["higgsfield", "local_llm", "cluster_mcp"] as const) {
      const res = await app.request("/api/voice/tools/invoke", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ agentId: "agent-1", toolbox, action: "ping" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.ok).toBe(false);
      expect(body.configured).toBe(false);
      expect(body.toolbox).toBe(toolbox);
      expect(typeof body.message).toBe("string");
    }
  });

  test("dispatches higgsfield JSON-RPC 2.0 call with optional bearer token", async () => {
    const seen: Array<{ url: string; auth: string | null; body: unknown }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({
        url: String(input),
        auth: headers.get("authorization"),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "ais-voice-1",
          result: { content: [{ type: "text", text: "Generated image ok" }] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const app = makeConsoleApp({
      agents: [makeAgentRecord("agent-1", ["higgsfield"])],
      env: {
        AIS_HIGGSFIELD_MCP_URL: "http://higgsfield.example.test/mcp",
        AIS_HIGGSFIELD_MCP_TOKEN: "SYNTHETIC_FIXTURE_hf_token",
      },
      fetch: fakeFetch,
    });

    const res = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        agentId: "agent-1",
        toolbox: "higgsfield",
        action: "generate_image",
        params: { prompt: "sunset over mountains" },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.configured).toBe(true);
    expect(body.toolbox).toBe("higgsfield");
    expect(body.action).toBe("generate_image");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("http://higgsfield.example.test/mcp");
    expect(seen[0]!.auth).toBe("Bearer SYNTHETIC_FIXTURE_hf_token");
    expect(seen[0]!.body).toEqual({
      jsonrpc: "2.0",
      id: "ais-voice-1",
      method: "tools/call",
      params: { name: "generate_image", arguments: { prompt: "sunset over mountains" } },
    });
  });

  test("dispatches local_llm OpenAI-compatible chat completion", async () => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          model: "qwen-local",
          choices: [{ message: { role: "assistant", content: "Summary ready." } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const app = makeConsoleApp({
      agents: [makeAgentRecord("agent-1", ["local_llm"])],
      env: {
        AIS_LOCAL_LLM_URL: "http://127.0.0.1:11434",
      },
      fetch: fakeFetch,
    });

    const res = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        agentId: "agent-1",
        toolbox: "local_llm",
        action: "summarize",
        params: { prompt: "Summarize this diff", model: "qwen-local" },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; result: { content: string; model: string } };
    expect(body.ok).toBe(true);
    expect(body.result.content).toBe("Summary ready.");
    expect(seen[0]!.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(seen[0]!.body.model).toBe("qwen-local");
  });

  test("enforces cluster_mcp server allowlist (400 for unknown server, JSON-RPC dispatch for allowed)", async () => {
    const seen: Array<{ url: string; body: unknown }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "ais-voice-1",
          result: { rows: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const app = makeConsoleApp({
      agents: [makeAgentRecord("agent-1", ["cluster_mcp"])],
      env: {
        AIS_CLUSTER_MCP_ALLOWLIST: JSON.stringify({
          metrics: "http://metrics-mcp.example.test/rpc",
        }),
      },
      fetch: fakeFetch,
    });

    const unknownServer = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        agentId: "agent-1",
        toolbox: "cluster_mcp",
        action: "query",
        params: { server: "evil-host", arguments: {} },
      }),
    });
    expect(unknownServer.status).toBe(400);
    expect(seen).toHaveLength(0);

    const allowedServer = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        agentId: "agent-1",
        toolbox: "cluster_mcp",
        action: "query_range",
        params: { server: "metrics", arguments: { expr: "up" } },
      }),
    });
    expect(allowedServer.status).toBe(200);
    const body = (await allowedServer.json()) as { ok: boolean; server: string; result: { rows: number } };
    expect(body.ok).toBe(true);
    expect(body.server).toBe("metrics");
    expect(body.result.rows).toBe(3);
    expect(seen[0]!.url).toBe("http://metrics-mcp.example.test/rpc");
    expect(seen[0]!.body).toEqual({
      jsonrpc: "2.0",
      id: "ais-voice-1",
      method: "tools/call",
      params: { name: "query_range", arguments: { expr: "up" } },
    });
  });

  test("surfaces response size-limit errors explicitly instead of invalid JSON", async () => {
    const oversizedPayload = JSON.stringify({ result: "x".repeat(512) });
    const fakeFetch = (async () =>
      new Response(oversizedPayload, {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const mcpRes = await invokeVoiceToolBridge(
      {
        agentId: "agent-1",
        toolbox: "higgsfield",
        action: "generate_image",
        params: { prompt: "cat" },
      },
      {
        getAgentsStore: () => makeFakeAgentsStore([makeAgentRecord("agent-1", ["higgsfield", "local_llm"])]),
        env: { AIS_HIGGSFIELD_MCP_URL: "http://higgsfield.example.test/mcp" },
        fetch: fakeFetch,
        maxResponseBytes: 64,
      },
    );
    expect(mcpRes.ok).toBe(false);
    expect(mcpRes.configured).toBe(true);
    expect(mcpRes.error).toContain("exceeded size limit");
    expect(mcpRes.error).not.toContain("invalid JSON");

    const llmRes = await invokeVoiceToolBridge(
      {
        agentId: "agent-1",
        toolbox: "local_llm",
        action: "summarize",
        params: { prompt: "hello" },
      },
      {
        getAgentsStore: () => makeFakeAgentsStore([makeAgentRecord("agent-1", ["higgsfield", "local_llm"])]),
        env: { AIS_LOCAL_LLM_URL: "http://127.0.0.1:11434" },
        fetch: fakeFetch,
        maxResponseBytes: 64,
      },
    );
    expect(llmRes.ok).toBe(false);
    expect(llmRes.configured).toBe(true);
    expect(llmRes.error).toContain("exceeded size limit");
    expect(llmRes.error).not.toContain("invalid JSON");
  });

  test("rejects empty or invalid params.messages on local_llm with HTTP 400", async () => {
    const seen: unknown[] = [];
    const fakeFetch = (async () => {
      seen.push(true);
      return new Response(
        JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const app = makeConsoleApp({
      agents: [makeAgentRecord("agent-1", ["local_llm"])],
      env: { AIS_LOCAL_LLM_URL: "http://127.0.0.1:11434" },
      fetch: fakeFetch,
    });

    for (const invalidMessages of [[], [123], [{}], [{ role: "", content: "hi" }], "not-an-array"]) {
      const res = await app.request("/api/voice/tools/invoke", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          agentId: "agent-1",
          toolbox: "local_llm",
          action: "chat",
          params: { messages: invalidMessages },
        }),
      });
      expect(res.status).toBe(400);
    }
    expect(seen).toHaveLength(0);

    const validRes = await app.request("/api/voice/tools/invoke", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        agentId: "agent-1",
        toolbox: "local_llm",
        action: "chat",
        params: { messages: [{ role: "user", content: "Hello" }] },
      }),
    });
    expect(validRes.status).toBe(200);
    expect(seen).toHaveLength(1);
  });
});
