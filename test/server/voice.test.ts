import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createApp } from "../../src/server/app.ts";
import { extractT3RpcErrorMessage } from "../../src/server/t3-client.ts";
import { HttpError } from "../../src/server/types.ts";
import { registerVoiceRoutes, type VoiceAgentRecord, type VoiceAgentsStore, type VoiceRoutesDeps } from "../../src/server/voice.ts";

const CONSOLE_TOKEN = "console-SYNTHETIC_FIXTURE-token";
const ADMIN_TOKEN = "admin-SYNTHETIC_FIXTURE-secret";
const INSTANCE_TOKEN = "inst-SYNTHETIC_FIXTURE-short";
const T3_TOKEN = "t3-SYNTHETIC_FIXTURE-token";

function makeApp(voice?: VoiceRoutesDeps, allowedHosts?: ReadonlySet<string>) {
  return createApp({
    token: CONSOLE_TOKEN,
    port: 47291,
    startedAt: Date.now(),
    peerAddress: "127.0.0.1",
    peerPort: 50000,
    peerUid: () => process.getuid?.(),
    allowedHosts,
    voice,
  });
}

function authedHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    Host: "127.0.0.1:47291",
    Authorization: `Bearer ${CONSOLE_TOKEN}`,
    ...extra,
  };
}

describe("voice console API", () => {
  test("GET /api/voice/config degrades gracefully when gateway and T3 are unconfigured", async () => {
    const app = makeApp({
      adminConfig: async () => undefined,
      proxyUrl: async () => undefined,
      t3Config: async () => undefined,
    });

    const res = await app.request("/api/voice/config", { headers: authedHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      providers: Array<{ id: string; voices: string[]; models: string[] }>;
      gatewayConfigured: boolean;
      gatewayProxyUrl: string | null;
      apps: unknown[];
      t3: { configured: boolean; note?: string };
    };
    expect(body.gatewayConfigured).toBe(false);
    expect(body.gatewayProxyUrl).toBeNull();
    expect(body.apps).toEqual([]);
    expect(body.t3.configured).toBe(false);
    expect(body.t3.note).toContain("AIS_T3_API_URL");
    expect(body.providers.map((p) => p.id)).toEqual(["grok", "gemini", "codex", "claude", "personaplex"]);
    expect(body.providers.find((p) => p.id === "grok")?.voices).toEqual(["Eve", "Ara", "Rex", "Sal", "Leo"]);
    expect(body.providers.find((p) => p.id === "gemini")?.models).toEqual([
      "models/antigravity-voice",
    ]);
    expect(body.providers.find((p) => p.id === "codex")?.models).toEqual(["gpt-realtime-1.5"]);
    expect(body.providers.find((p) => p.id === "claude")).toMatchObject({
      id: "claude",
      label: "Claude Voice",
      transport: "claude-stream",
      defaultModel: "claude-voice",
      models: ["claude-voice", "claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
      defaultVoice: "buttery",
      voices: ["buttery", "airy", "mellow", "glassy", "rounded"],
      pathSuffix: "/api/ws/speech_to_text/voice_stream",
    });
    expect(body.providers.find((p) => p.id === "personaplex")).toMatchObject({
      id: "personaplex",
      label: "PersonaPlex (Local)",
      transport: "personaplex-ws",
      defaultModel: "nvidia/personaplex-7b-v1",
      models: ["nvidia/personaplex-7b-v1"],
      defaultVoice: "NATF2",
      pathSuffix: "/personaplex/api/chat",
    });
    expect(body.providers.find((p) => p.id === "personaplex")?.voices).toHaveLength(18);
  });

  test("POST /api/voice/session enforces X-AIS-Console: 1 and issues short-lived tokens for all 3 providers", async () => {
    const mintedFor: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [
            { name: "ais-voice-grok", provider: "grok", target: { kind: "pool" }, state: "active" },
            { name: "ais-voice-gemini", provider: "gemini", target: { kind: "pool" }, state: "active" },
            { name: "ais-voice-codex", provider: "codex", target: { kind: "pool" }, state: "active" },
            { name: "agents-grok", provider: "grok", target: { kind: "pool" }, state: "active" },
            { name: "revoked-grok", provider: "grok", target: { kind: "pool" }, state: "revoked" },
          ],
        });
      }
      const mintMatch = /^https:\/\/admin\.example\.com\/apps\/([^/]+)\/instance-token$/.exec(url);
      if (mintMatch && init?.method === "POST") {
        mintedFor.push(decodeURIComponent(mintMatch[1]));
        return Response.json({
          token: `${INSTANCE_TOKEN}-${mintMatch[1]}`,
          expiresAt: "2026-12-08T12:00:00.000Z",
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
      proxyUrl: async () => "https://gw.example.com/gateway",
      t3Config: async () => undefined,
      fetch: mockFetch,
    });

    // Missing CSRF header must be rejected with 403
    const csrfRes = await app.request("/api/voice/session", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ provider: "grok" }),
    });
    expect(csrfRes.status).toBe(403);

    // Grok Realtime WebSocket session
    const grokRes = await app.request("/api/voice/session", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ provider: "grok", voice: "Rex" }),
    });
    expect(grokRes.status).toBe(200);
    const grokBody = (await grokRes.json()) as { session: Record<string, string> };
    expect(grokBody.session.transport).toBe("websocket");
    expect(grokBody.session.url).toBe("wss://gw.example.com/gateway/ais-voice-grok/xai/v1/realtime");
    expect(grokBody.session.voice).toBe("Rex");
    expect(grokBody.session.token).toBe(`${INSTANCE_TOKEN}-ais-voice-grok`);
    expect(grokBody.session.token).not.toBe(ADMIN_TOKEN);

    // Gemini Live WebSocket session (defaults to models/antigravity-voice)
    const geminiRes = await app.request("/api/voice/session", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ provider: "gemini" }),
    });
    expect(geminiRes.status).toBe(200);
    const geminiBody = (await geminiRes.json()) as { session: Record<string, string> };
    expect(geminiBody.session.transport).toBe("websocket");
    expect(geminiBody.session.url).toBe("wss://gw.example.com/gateway/ais-voice-gemini/v1beta/live");
    expect(geminiBody.session.model).toBe("models/antigravity-voice");

    // Codex Realtime WebRTC session (no token minted; /api/voice/codex/offer authenticates server-side)
    const codexRes = await app.request("/api/voice/session", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ provider: "codex", model: "gpt-realtime-1.5", voice: "coral" }),
    });
    expect(codexRes.status).toBe(200);
    const codexBody = (await codexRes.json()) as { session: Record<string, string | undefined> };
    expect(codexBody.session.transport).toBe("webrtc");
    expect(codexBody.session.url).toBe("https://gw.example.com/gateway/ais-voice-codex/realtime/calls");
    expect(codexBody.session.voicesUrl).toBe("https://gw.example.com/gateway/ais-voice-codex/settings/voices");
    expect(codexBody.session.voice).toBe("coral");
    expect(codexBody.session.token).toBeUndefined();
    expect(mintedFor).toEqual(["ais-voice-grok", "ais-voice-gemini"]);
  });

  test("T3 environment, thread list, thread detail, and thread send endpoints sync cleanly", async () => {
    const sentPayloads: Array<{ url: string; body: unknown }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://t3.example.com/api/environments") {
        return Response.json({
          environments: [{ id: "env-1", name: "SYNTHETIC_FIXTURE-node-1", kind: "linux", status: "online" }],
        });
      }
      if (url.startsWith("https://t3.example.com/api/threads?")) {
        return Response.json({
          threads: [
            {
              id: "thr-1",
              title: "Build voice console",
              environmentId: "env-1",
              updatedAt: "2026-12-08T04:00:00Z",
            },
          ],
        });
      }
      if (url.startsWith("https://t3.example.com/api/threads/thr-1?")) {
        return Response.json({
          thread: { id: "thr-1", title: "Build voice console", environmentId: "env-1" },
          messages: [
            { id: "m1", role: "user", text: "Build the voice page" },
            { id: "m2", role: "assistant", text: "Starting implementation now." },
          ],
        });
      }
      if (url === "https://t3.example.com/api/threads/thr-1/send" && init?.method === "POST") {
        sentPayloads.push({ url, body: JSON.parse(String(init.body ?? "{}")) });
        return Response.json({ ok: true, messageId: "m3" });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => undefined,
      proxyUrl: async () => undefined,
      t3Config: async () => ({
        apiUrl: "https://t3.example.com",
        token: T3_TOKEN,
        webUrl: "https://t3.example.com",
      }),
      fetch: mockFetch,
    });

    const envsRes = await app.request("/api/voice/t3/environments", { headers: authedHeaders() });
    expect(envsRes.status).toBe(200);
    const envsBody = (await envsRes.json()) as {
      configured: boolean;
      environments: Array<{ id: string; name: string; kind?: string; status?: string; webUrl?: string }>;
    };
    expect(envsBody.configured).toBe(true);
    expect(envsBody.environments).toEqual([
      { id: "env-1", name: "SYNTHETIC_FIXTURE-node-1", kind: "linux", status: "online", webUrl: "https://t3.example.com" },
    ]);

    const threadsRes = await app.request("/api/voice/t3/threads?environmentId=env-1", { headers: authedHeaders() });
    expect(threadsRes.status).toBe(200);
    const threadsBody = (await threadsRes.json()) as { threads: Array<{ id: string; webUrl: string }> };
    expect(threadsBody.threads).toHaveLength(1);
    expect(threadsBody.threads[0].webUrl).toBe("https://t3.example.com/threads/thr-1?environmentId=env-1");

    const detailRes = await app.request("/api/voice/t3/threads/thr-1?environmentId=env-1", { headers: authedHeaders() });
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      messages: Array<{ id: string; role: string; text: string }>;
      cursor: string;
    };
    expect(detailBody.messages).toHaveLength(2);
    expect(detailBody.cursor).toBe("m2");

    // Mutating send without X-AIS-Console fails with 403
    const noCsrf = await app.request("/api/voice/t3/threads/thr-1/send", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ text: "Run tests" }),
    });
    expect(noCsrf.status).toBe(403);

    // Mutating send with X-AIS-Console succeeds
    const sendRes = await app.request("/api/voice/t3/threads/thr-1/send", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ text: "Run tests", environmentId: "env-1", agentName: "Grok Eve" }),
    });
    expect(sendRes.status).toBe(200);
    const sendBody = (await sendRes.json()) as { ok: boolean; messageId: string };
    expect(sendBody.ok).toBe(true);
    expect(sendBody.messageId).toBe("m3");
    expect(sentPayloads).toEqual([
      {
        url: "https://t3.example.com/api/threads/thr-1/send",
        body: { text: "Run tests", environmentId: "env-1", source: "ais-voice:Grok Eve" },
      },
    ]);
  });

  test("T3 projects list and thread creation validate input and enforce X-AIS-Console: 1", async () => {
    const createdPayloads: Array<{ url: string; body: unknown }> = [];
    const threadListUrls: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://t3.example.com/api/projects?environmentId=env-1") {
        return Response.json({
          projects: [
            {
              id: "proj-1",
              name: "AiSwitcher",
              environmentId: "env-1",
              repo: "DynacomSolutions/AiSwitcher",
              webUrl: "https://t3.example.com/projects/proj-1",
            },
          ],
        });
      }
      if (url.startsWith("https://t3.example.com/api/threads?")) {
        threadListUrls.push(url);
        return Response.json({ threads: [] });
      }
      if (url === "https://t3.example.com/api/threads" && init?.method === "POST") {
        createdPayloads.push({ url, body: JSON.parse(String(init.body ?? "{}")) });
        return Response.json({
          thread: {
            id: "thr-new",
            title: "Plan voice tools",
            projectId: "proj-1",
            environmentId: "env-1",
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => undefined,
      proxyUrl: async () => undefined,
      t3Config: async () => ({
        apiUrl: "https://t3.example.com",
        token: T3_TOKEN,
        webUrl: "https://t3.example.com",
      }),
      fetch: mockFetch,
    });

    const projectsRes = await app.request("/api/voice/t3/projects?environmentId=env-1", { headers: authedHeaders() });
    expect(projectsRes.status).toBe(200);
    const projectsBody = (await projectsRes.json()) as {
      configured: boolean;
      projects: Array<{ id: string; name: string; repo?: string }>;
    };
    expect(projectsBody.configured).toBe(true);
    expect(projectsBody.projects).toHaveLength(1);
    expect(projectsBody.projects[0].id).toBe("proj-1");
    expect(projectsBody.projects[0].name).toBe("AiSwitcher");

    // projectId filter forwards to T3 threads API
    const filteredThreadsRes = await app.request("/api/voice/t3/threads?environmentId=env-1&projectId=proj-1", {
      headers: authedHeaders(),
    });
    expect(filteredThreadsRes.status).toBe(200);
    expect(threadListUrls[0]).toContain("projectId=proj-1");

    // Invalid identifiers fail with 400
    expect((await app.request("/api/voice/t3/projects?environmentId=..%2Fetc", { headers: authedHeaders() })).status).toBe(400);
    expect((await app.request("/api/voice/t3/threads?projectId=..%2Fbad", { headers: authedHeaders() })).status).toBe(400);

    // Missing CSRF header rejected with 403
    const noCsrf = await app.request("/api/voice/t3/threads", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ projectId: "proj-1", title: "Plan voice tools" }),
    });
    expect(noCsrf.status).toBe(403);

    // Missing required fields rejected with 400
    const missingTitle = await app.request("/api/voice/t3/threads", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ projectId: "proj-1", title: "   " }),
    });
    expect(missingTitle.status).toBe(400);

    // Valid thread creation succeeds with 201
    const createRes = await app.request("/api/voice/t3/threads", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        projectId: "proj-1",
        title: "Plan voice tools",
        prompt: "Outline the voice room plan",
        environmentId: "env-1",
        agentName: "Codex Voice",
      }),
    });
    expect(createRes.status).toBe(201);
    const createBody = (await createRes.json()) as { ok: boolean; thread: { id: string; webUrl: string } };
    expect(createBody.ok).toBe(true);
    expect(createBody.thread.id).toBe("thr-new");
    expect(createBody.thread.webUrl).toBe("https://t3.example.com/threads/thr-new?environmentId=env-1");
    expect(createdPayloads).toEqual([
      {
        url: "https://t3.example.com/api/threads",
        body: {
          projectId: "proj-1",
          title: "Plan voice tools",
          prompt: "Outline the voice room plan",
          environmentId: "env-1",
          source: "ais-voice:Codex Voice",
        },
      },
    ]);
  });

  test("Codex voices and WebRTC offer endpoints proxy through gateway with JSON call payload", async () => {
    let offerRequest: { url: string; contentType: string | null; body: unknown } | undefined;
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [{ name: "ais-voice-codex", provider: "codex", target: { kind: "pool" }, state: "active" }],
        });
      }
      if (url === "https://admin.example.com/apps/ais-voice-codex/instance-token" && init?.method === "POST") {
        return Response.json({ token: INSTANCE_TOKEN });
      }
      if (url === "https://gw.example.com/gateway/ais-voice-codex/settings/voices") {
        return Response.json({ voices: [{ id: "marin" }, { id: "cedar" }] });
      }
      if (url === "https://gw.example.com/gateway/ais-voice-codex/realtime/calls" && init?.method === "POST") {
        const headers = new Headers(init.headers);
        offerRequest = {
          url,
          contentType: headers.get("content-type"),
          body: JSON.parse(String(init.body ?? "{}")),
        };
        return new Response("v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n", {
          status: 201,
          headers: { "content-type": "application/sdp" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
      proxyUrl: async () => "https://gw.example.com/gateway",
      t3Config: async () => undefined,
      fetch: mockFetch,
    });

    const voicesRes = await app.request("/api/voice/codex/voices", { headers: authedHeaders() });
    expect(voicesRes.status).toBe(200);
    const voicesBody = (await voicesRes.json()) as { voices: string[]; source: string };
    expect(voicesBody).toEqual({ voices: ["marin", "cedar"], source: "gateway" });

    const offerRes = await app.request("/api/voice/codex/offer", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ sdp: "v=0\r\n", model: "gpt-realtime-1.5", voice: "marin" }),
    });
    expect(offerRes.status).toBe(200);
    const offerBody = (await offerRes.json()) as { sdp: string; app: string; voice: string };
    expect(offerBody.sdp).toContain("v=0");
    expect(offerBody.app).toBe("ais-voice-codex");
    expect(offerBody.voice).toBe("marin");
    expect(offerRequest).toEqual({
      url: "https://gw.example.com/gateway/ais-voice-codex/realtime/calls",
      contentType: "application/json",
      body: {
        sdp: "v=0\r\n",
        session: { type: "realtime", model: "gpt-realtime-1.5" },
      },
    });
  });

  test("validates voice identifiers and sanitizes configured and upstream URLs", async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://t3.example.com/api/environments") {
        return Response.json({
          environments: [{ id: "env-1", name: "SYNTHETIC_FIXTURE-node-1", webUrl: "javascript:alert(1)" }],
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
      proxyUrl: async () => "https://user:pass@gw.example.com/gateway?foo=bar",
      t3Config: async () => ({
        apiUrl: "https://t3.example.com",
        token: T3_TOKEN,
        webUrl: "javascript:alert(1)",
      }),
      fetch: mockFetch,
    });

    const cfgRes = await app.request("/api/voice/config", { headers: authedHeaders() });
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as { gatewayConfigured: boolean; gatewayProxyUrl: string | null; t3: { webUrl?: string } };
    expect(cfg.gatewayConfigured).toBe(false);
    expect(cfg.gatewayProxyUrl).toBeNull();
    expect(cfg.t3.webUrl).toBeUndefined();

    const envsRes = await app.request("/api/voice/t3/environments", { headers: authedHeaders() });
    expect(envsRes.status).toBe(200);
    const envs = (await envsRes.json()) as { environments: Array<{ webUrl?: string }> };
    expect(envs.environments[0].webUrl).toBeUndefined();

    expect((await app.request("/api/voice/t3/threads?environmentId=..%2Fetc", { headers: authedHeaders() })).status).toBe(400);
    expect((await app.request("/api/voice/t3/threads/thr-1?after=..%5Cbad", { headers: authedHeaders() })).status).toBe(400);
    expect(
      (
        await app.request("/api/voice/session", {
          method: "POST",
          headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
          body: JSON.stringify({ provider: "grok", voice: "Eve\nX-Bad: 1" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request("/api/voice/session", {
          method: "POST",
          headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
          body: JSON.stringify({ provider: "gemini", model: "models/../evil" }),
        })
      ).status,
    ).toBe(400);
  });

  test("POST /api/voice/session derives public /gateway URL for cluster-internal proxy while server calls keep proxy URL", async () => {
    const serverFetchUrls: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      serverFetchUrls.push(url);
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [
            { name: "ais-voice-grok", provider: "grok", target: { kind: "pool" }, state: "active" },
            { name: "ais-voice-gemini", provider: "gemini", target: { kind: "pool" }, state: "active" },
            { name: "ais-voice-codex", provider: "codex", target: { kind: "pool" }, state: "active" },
          ],
        });
      }
      const mintMatch = /^https:\/\/admin\.example\.com\/apps\/([^/]+)\/instance-token$/.exec(url);
      if (mintMatch && init?.method === "POST") {
        return Response.json({ token: `${INSTANCE_TOKEN}-${mintMatch[1]}` });
      }
      if (url === "http://ais-gateway.dev.svc.cluster.local:47130/ais-voice-codex/settings/voices") {
        return Response.json({ voices: ["marin"] });
      }
      if (url === "http://ais-gateway.dev.svc.cluster.local:47130/ais-voice-codex/realtime/calls" && init?.method === "POST") {
        return new Response("v=0\r\n", { status: 201, headers: { "content-type": "application/sdp" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp(
      {
        adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
        proxyUrl: async () => "http://ais-gateway.dev.svc.cluster.local:47130",
        t3Config: async () => undefined,
        fetch: mockFetch,
      },
      new Set(["console.example.com"]),
    );

    const grokRes = await app.request("https://console.example.com/api/voice/session", {
      method: "POST",
      headers: {
        Host: "console.example.com",
        Authorization: `Bearer ${CONSOLE_TOKEN}`,
        "Content-Type": "application/json",
        "X-AIS-Console": "1",
      },
      body: JSON.stringify({ provider: "grok" }),
    });
    expect(grokRes.status).toBe(200);
    const grokBody = (await grokRes.json()) as { session: { url: string } };
    expect(grokBody.session.url).toBe("wss://console.example.com/gateway/ais-voice-grok/xai/v1/realtime");
    expect(grokBody.session.url).not.toContain("svc.cluster.local");

    // Reverse proxy terminating TLS and forwarding plain HTTP with X-Forwarded-Proto: https
    const geminiRes = await app.request("http://console.example.com/api/voice/session", {
      method: "POST",
      headers: {
        Host: "console.example.com",
        "X-Forwarded-Proto": "https",
        Authorization: `Bearer ${CONSOLE_TOKEN}`,
        "Content-Type": "application/json",
        "X-AIS-Console": "1",
      },
      body: JSON.stringify({ provider: "gemini" }),
    });
    expect(geminiRes.status).toBe(200);
    const geminiBody = (await geminiRes.json()) as { session: { url: string } };
    expect(geminiBody.session.url).toBe("wss://console.example.com/gateway/ais-voice-gemini/v1beta/live");

    // WebRTC metadata also uses the browser-reachable HTTPS origin
    const codexRes = await app.request("https://console.example.com/api/voice/session", {
      method: "POST",
      headers: {
        Host: "console.example.com",
        Authorization: `Bearer ${CONSOLE_TOKEN}`,
        "Content-Type": "application/json",
        "X-AIS-Console": "1",
      },
      body: JSON.stringify({ provider: "codex" }),
    });
    expect(codexRes.status).toBe(200);
    const codexBody = (await codexRes.json()) as { session: { url: string; voicesUrl?: string } };
    expect(codexBody.session.url).toBe("https://console.example.com/gateway/ais-voice-codex/realtime/calls");
    expect(codexBody.session.voicesUrl).toBe("https://console.example.com/gateway/ais-voice-codex/settings/voices");

    // Server-to-gateway HTTP calls still use the internal proxy URL
    const voicesRes = await app.request("https://console.example.com/api/voice/codex/voices", {
      headers: {
        Host: "console.example.com",
        Authorization: `Bearer ${CONSOLE_TOKEN}`,
      },
    });
    expect(voicesRes.status).toBe(200);
    const offerRes = await app.request("https://console.example.com/api/voice/codex/offer", {
      method: "POST",
      headers: {
        Host: "console.example.com",
        Authorization: `Bearer ${CONSOLE_TOKEN}`,
        "Content-Type": "application/json",
        "X-AIS-Console": "1",
      },
      body: JSON.stringify({ sdp: "v=0\r\n" }),
    });
    expect(offerRes.status).toBe(200);
    expect(serverFetchUrls).toContain("http://ais-gateway.dev.svc.cluster.local:47130/ais-voice-codex/settings/voices");
    expect(serverFetchUrls).toContain("http://ais-gateway.dev.svc.cluster.local:47130/ais-voice-codex/realtime/calls");
  });

  test("POST /api/voice/session prefers AIS_GATEWAY_PUBLIC_URL over proxy URL and request host", async () => {
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [
            { name: "ais-voice-grok", provider: "grok", target: { kind: "pool" }, state: "active" },
            { name: "ais-voice-codex", provider: "codex", target: { kind: "pool" }, state: "active" },
          ],
        });
      }
      if (url === "https://admin.example.com/apps/ais-voice-grok/instance-token" && init?.method === "POST") {
        return Response.json({ token: INSTANCE_TOKEN });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp(
      {
        adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
        proxyUrl: async () => "http://ais-gateway.dev.svc.cluster.local:47130",
        env: { AIS_GATEWAY_PUBLIC_URL: "https://public-gw.example.com/gateway/" },
        t3Config: async () => undefined,
        fetch: mockFetch,
      },
      new Set(["console.example.com"]),
    );

    const grokRes = await app.request("https://console.example.com/api/voice/session", {
      method: "POST",
      headers: {
        Host: "console.example.com",
        Authorization: `Bearer ${CONSOLE_TOKEN}`,
        "Content-Type": "application/json",
        "X-AIS-Console": "1",
      },
      body: JSON.stringify({ provider: "grok" }),
    });
    expect(grokRes.status).toBe(200);
    const grokBody = (await grokRes.json()) as { session: { url: string } };
    expect(grokBody.session.url).toBe("wss://public-gw.example.com/gateway/ais-voice-grok/xai/v1/realtime");

    const codexRes = await app.request("https://console.example.com/api/voice/session", {
      method: "POST",
      headers: {
        Host: "console.example.com",
        Authorization: `Bearer ${CONSOLE_TOKEN}`,
        "Content-Type": "application/json",
        "X-AIS-Console": "1",
      },
      body: JSON.stringify({ provider: "codex" }),
    });
    expect(codexRes.status).toBe(200);
    const codexBody = (await codexRes.json()) as { session: { url: string; voicesUrl?: string } };
    expect(codexBody.session.url).toBe("https://public-gw.example.com/gateway/ais-voice-codex/realtime/calls");
    expect(codexBody.session.voicesUrl).toBe("https://public-gw.example.com/gateway/ais-voice-codex/settings/voices");
  });

  test("POST /api/voice/session preserves direct localhost proxy URLs in local dev", async () => {
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [{ name: "ais-voice-grok", provider: "grok", target: { kind: "pool" }, state: "active" }],
        });
      }
      if (url === "https://admin.example.com/apps/ais-voice-grok/instance-token" && init?.method === "POST") {
        return Response.json({ token: INSTANCE_TOKEN });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
      proxyUrl: async () => "http://127.0.0.1:47130",
      t3Config: async () => undefined,
      fetch: mockFetch,
    });

    const res = await app.request("http://127.0.0.1:47291/api/voice/session", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ provider: "grok" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session: { url: string } };
    expect(body.session.url).toBe("ws://127.0.0.1:47130/ais-voice-grok/xai/v1/realtime");
  });

  test("POST /api/voice/session ignores invalid X-Forwarded-Proto values", async () => {
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [{ name: "ais-voice-grok", provider: "grok", target: { kind: "pool" }, state: "active" }],
        });
      }
      if (url === "https://admin.example.com/apps/ais-voice-grok/instance-token" && init?.method === "POST") {
        return Response.json({ token: INSTANCE_TOKEN });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp(
      {
        adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
        proxyUrl: async () => "http://ais-gateway.dev.svc.cluster.local:47130",
        t3Config: async () => undefined,
        fetch: mockFetch,
      },
      new Set(["console.example.com"]),
    );

    for (const badProto of ["javascript", "ws", "https, http"]) {
      const res = await app.request("http://console.example.com/api/voice/session", {
        method: "POST",
        headers: {
          Host: "console.example.com",
          "X-Forwarded-Proto": badProto,
          Authorization: `Bearer ${CONSOLE_TOKEN}`,
          "Content-Type": "application/json",
          "X-AIS-Console": "1",
        },
        body: JSON.stringify({ provider: "grok" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { session: { url: string } };
      expect(body.session.url).toBe("ws://console.example.com/gateway/ais-voice-grok/xai/v1/realtime");
    }
  });

  test("POST /api/voice/session rejects invalid and cluster-internal AIS_GATEWAY_PUBLIC_URL values", async () => {
    let mintCalls = 0;
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [{ name: "ais-voice-grok", provider: "grok", target: { kind: "pool" }, state: "active" }],
        });
      }
      if (url === "https://admin.example.com/apps/ais-voice-grok/instance-token" && init?.method === "POST") {
        mintCalls++;
        return Response.json({ token: INSTANCE_TOKEN });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const invalidPublicUrls = [
      "javascript:alert(1)",
      "ws://public-gw.example.com/gateway",
      "https://user:pass@public-gw.example.com/gateway",
      "https://public-gw.example.com/gateway?foo=bar",
      "https://public-gw.example.com/gateway#frag",
      "https://public-gw.example.com/gateway?",
      "https://public-gw.example.com/gateway#",
    ];

    for (const badPublicUrl of invalidPublicUrls) {
      // With a cluster-internal proxy URL, invalid AIS_GATEWAY_PUBLIC_URL is ignored in favour of the request origin.
      const appWithProxy = makeApp(
        {
          adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
          proxyUrl: async () => "http://ais-gateway.dev.svc.cluster.local:47130",
          env: { AIS_GATEWAY_PUBLIC_URL: badPublicUrl },
          t3Config: async () => undefined,
          fetch: mockFetch,
        },
        new Set(["console.example.com"]),
      );
      const fallbackRes = await appWithProxy.request("https://console.example.com/api/voice/session", {
        method: "POST",
        headers: {
          Host: "console.example.com",
          Authorization: `Bearer ${CONSOLE_TOKEN}`,
          "Content-Type": "application/json",
          "X-AIS-Console": "1",
        },
        body: JSON.stringify({ provider: "grok" }),
      });
      expect(fallbackRes.status).toBe(200);
      const fallbackBody = (await fallbackRes.json()) as { session: { url: string } };
      expect(fallbackBody.session.url).toBe("wss://console.example.com/gateway/ais-voice-grok/xai/v1/realtime");

      // Without a proxy URL, invalid AIS_GATEWAY_PUBLIC_URL leaves no gateway base and fails closed with 503.
      const appNoProxy = makeApp(
        {
          adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
          proxyUrl: async () => undefined,
          env: { AIS_GATEWAY_PUBLIC_URL: badPublicUrl },
          t3Config: async () => undefined,
          fetch: mockFetch,
        },
        new Set(["console.example.com"]),
      );
      const noProxyRes = await appNoProxy.request("https://console.example.com/api/voice/session", {
        method: "POST",
        headers: {
          Host: "console.example.com",
          Authorization: `Bearer ${CONSOLE_TOKEN}`,
          "Content-Type": "application/json",
          "X-AIS-Console": "1",
        },
        body: JSON.stringify({ provider: "grok" }),
      });
      expect(noProxyRes.status).toBe(503);
    }

    // Cluster-internal AIS_GATEWAY_PUBLIC_URL fails closed with 503 without minting a token.
    const mintCallsBeforeInternal = mintCalls;
    for (const internalPublicUrl of [
      "http://ais-gateway.dev.svc.cluster.local:47130",
      "https://ais-gateway.local/gateway",
    ]) {
      const appInternalPublic = makeApp(
        {
          adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
          proxyUrl: async () => "http://ais-gateway.dev.svc.cluster.local:47130",
          env: { AIS_GATEWAY_PUBLIC_URL: internalPublicUrl },
          t3Config: async () => undefined,
          fetch: mockFetch,
        },
        new Set(["console.example.com"]),
      );
      const res = await appInternalPublic.request("https://console.example.com/api/voice/session", {
        method: "POST",
        headers: {
          Host: "console.example.com",
          Authorization: `Bearer ${CONSOLE_TOKEN}`,
          "Content-Type": "application/json",
          "X-AIS-Console": "1",
        },
        body: JSON.stringify({ provider: "grok" }),
      });
      expect(res.status).toBe(503);
    }
    expect(mintCalls).toBe(mintCallsBeforeInternal);
  });

  test("POST /api/voice/session rejects Host injection and fails closed on cluster-internal proxy without valid browser origin", async () => {
    let mintCalls = 0;
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [{ name: "ais-voice-grok", provider: "grok", target: { kind: "pool" }, state: "active" }],
        });
      }
      if (url === "https://admin.example.com/apps/ais-voice-grok/instance-token" && init?.method === "POST") {
        mintCalls++;
        return Response.json({ token: INSTANCE_TOKEN });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const makeStandaloneVoiceApp = (proxyUrl: string) => {
      const app = new Hono();
      app.onError((err, c) => {
        if (err instanceof HttpError) return c.json({ error: err.message }, err.status as 400);
        return c.json({ error: "internal error" }, 500);
      });
      registerVoiceRoutes(app, {
        adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
        proxyUrl: async () => proxyUrl,
        t3Config: async () => undefined,
        fetch: mockFetch,
      });
      return app;
    };

    const internalProxyApp = makeStandaloneVoiceApp("http://ais-gateway.dev.svc.cluster.local:47130");
    for (const badHost of [
      "@evil.example.com",
      ":@evil.example.com",
      "console.example.com/evil",
      "console.example.com?foo=bar",
      "console.example.com#frag",
      "console.example.com evil.example.com",
      "",
      "console.dev.svc.cluster.local",
      "console.local",
    ]) {
      const res = await internalProxyApp.request("https://console.example.com/api/voice/session", {
        method: "POST",
        headers: {
          Host: badHost,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ provider: "grok" }),
      });
      expect(res.status).toBe(503);
    }
    expect(mintCalls).toBe(0);

    // Through createApp as well, a cluster-internal Host fails closed with 503.
    const guardedApp = makeApp(
      {
        adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
        proxyUrl: async () => "http://ais-gateway.dev.svc.cluster.local:47130",
        t3Config: async () => undefined,
        fetch: mockFetch,
      },
      new Set(["console.dev.svc.cluster.local"]),
    );
    const guardedRes = await guardedApp.request("https://console.dev.svc.cluster.local/api/voice/session", {
      method: "POST",
      headers: {
        Host: "console.dev.svc.cluster.local",
        Authorization: `Bearer ${CONSOLE_TOKEN}`,
        "Content-Type": "application/json",
        "X-AIS-Console": "1",
      },
      body: JSON.stringify({ provider: "grok" }),
    });
    expect(guardedRes.status).toBe(503);
    expect(mintCalls).toBe(0);

    // With a non-internal proxyUrl, rejected Host headers never redirect the session URL to the attacker host.
    const publicProxyApp = makeStandaloneVoiceApp("https://gw.example.com/gateway");
    for (const injectedHost of ["@evil.example.com", ":@evil.example.com"]) {
      const res = await publicProxyApp.request("https://console.example.com/api/voice/session", {
        method: "POST",
        headers: {
          Host: injectedHost,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ provider: "grok" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { session: { url: string } };
      expect(body.session.url).toBe("wss://gw.example.com/gateway/ais-voice-grok/xai/v1/realtime");
      expect(body.session.url).not.toContain("evil.example.com");
    }
  });

  test("native multi-environment T3 discovery, cross-env threads/projects, partial outage handling, and routed detail/send/create", async () => {
    const rpcCalls: Array<{ nodeId: string; apiUrl: string; tag: string; payload: unknown }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);

      // Node A: healthy native T3 server
      if (url === "http://t3-node-a.t3-cluster.svc.cluster.local:3773/.well-known/t3/environment") {
        return Response.json({
          environmentId: "env-node-a",
          label: "node-a",
          platform: "linux",
        });
      }
      if (url === "http://t3-node-a.t3-cluster.svc.cluster.local:3773/api/projects") {
        return Response.json({
          projects: [
            { id: "proj-a1", title: "AlphaRepo", workspaceRoot: "/workspace/alpha" },
          ],
        });
      }
      if (url === "http://t3-node-a.t3-cluster.svc.cluster.local:3773/api/orchestration/shell") {
        expect(headers.get("x-t3-orchestration-protocol")).toBe("2");
        expect(headers.get("authorization")).toBe(`Bearer ${T3_TOKEN}-a`);
        return Response.json({
          projects: [{ id: "proj-a1", title: "AlphaRepo" }],
          threads: [
            {
              id: "thr-a1",
              projectId: "proj-a1",
              title: "Alpha older thread",
              status: "idle",
              latestRunCompletedAt: "2026-12-08T08:00:00.000Z",
            },
          ],
        });
      }
      if (url === "http://t3-node-a.t3-cluster.svc.cluster.local:3773/api/orchestration/threads/thr-a1") {
        expect(headers.get("x-t3-orchestration-protocol")).toBe("2");
        return Response.json({
          snapshotSequence: 10,
          projection: {
            thread: { id: "thr-a1", title: "Alpha older thread", projectId: "proj-a1" },
            messages: [
              { id: "ma-1", role: "user", text: "Hello node-a", createdAt: "2026-12-08T08:00:00.000Z" },
              { id: "ma-2", role: "assistant", text: "Ready on node-a", createdAt: "2026-12-08T08:01:00.000Z" },
            ],
            updatedAt: "2026-12-08T08:01:00.000Z",
          },
        });
      }

      // Node B: healthy native T3 server with newer thread
      if (url === "http://t3-node-b.t3-cluster.svc.cluster.local:3773/.well-known/t3/environment") {
        return Response.json({
          environmentId: "env-node-b",
          label: "node-b",
          platform: "linux",
        });
      }
      if (url === "http://t3-node-b.t3-cluster.svc.cluster.local:3773/api/projects") {
        return Response.json({
          projects: [
            { id: "proj-b1", title: "BetaRepo", workspaceRoot: "/workspace/beta" },
          ],
        });
      }
      if (url === "http://t3-node-b.t3-cluster.svc.cluster.local:3773/api/orchestration/shell") {
        expect(headers.get("x-t3-orchestration-protocol")).toBe("2");
        expect(headers.get("authorization")).toBe(`Bearer ${T3_TOKEN}-b`);
        return Response.json({
          projects: [
            {
              id: "proj-b1",
              title: "BetaRepo",
              workspaceRoot: "/workspace/beta",
              repositoryIdentity: { owner: "ExampleOrg", name: "BetaRepo", canonicalKey: "ExampleOrg/BetaRepo" },
              defaultModelSelection: { instanceId: "claude-pool", model: "claude-sonnet-4-6" },
            },
          ],
          threads: [
            {
              id: "thr-b1",
              projectId: "proj-b1",
              title: "Beta newest thread",
              status: "running",
              latestRunStartedAt: "2026-12-08T10:30:00.000Z",
              modelSelection: { instanceId: "claude-pool", model: "claude-sonnet-4-6" },
            },
          ],
        });
      }
      if (url === "http://t3-node-b.t3-cluster.svc.cluster.local:3773/api/orchestration/threads/thr-b1") {
        expect(headers.get("x-t3-orchestration-protocol")).toBe("2");
        return Response.json({
          snapshotSequence: 22,
          projection: {
            thread: { id: "thr-b1", title: "Beta newest thread", projectId: "proj-b1" },
            messages: [
              { id: "mb-1", role: "user", text: "Check beta", createdAt: "2026-12-08T10:30:00.000Z" },
            ],
            updatedAt: "2026-12-08T10:30:00.000Z",
          },
        });
      }

      // Node C: unreachable cluster node
      if (url.startsWith("http://t3-node-c.t3-cluster.svc.cluster.local:3773")) {
        throw new Error("ECONNREFUSED");
      }

      return new Response("<html><body>T3 SPA</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => undefined,
      proxyUrl: async () => undefined,
      env: {
        AIS_T3_ENVIRONMENTS: JSON.stringify([
          {
            id: "node-a",
            name: "node-a",
            apiUrl: "http://t3-node-a.t3-cluster.svc.cluster.local:3773",
            webUrl: "https://t3-a.example.com",
            token: `${T3_TOKEN}-a`,
          },
          {
            id: "node-b",
            name: "node-b",
            apiUrl: "http://t3-node-b.t3-cluster.svc.cluster.local:3773",
            webUrl: "https://t3-b.example.com",
            token: `${T3_TOKEN}-b`,
          },
          {
            id: "node-c",
            name: "node-c",
            apiUrl: "http://t3-node-c.t3-cluster.svc.cluster.local:3773",
            token: `${T3_TOKEN}-c`,
          },
        ]),
      },
      fetch: mockFetch,
      t3WsRpcCall: async (node, tag, payload) => {
        rpcCalls.push({ nodeId: node.id, apiUrl: node.apiUrl, tag, payload });
        if (tag === "orchestration.launchThread") {
          return { threadId: "thr-b-new" };
        }
        return { ok: true };
      },
    });

    // 1. Environments list returns all 3 nodes with honest status and never drops unreachable nodes
    const envsRes = await app.request("/api/voice/t3/environments", { headers: authedHeaders() });
    expect(envsRes.status).toBe(200);
    const envsBody = (await envsRes.json()) as {
      configured: boolean;
      environments: Array<{ id: string; name: string; kind?: string; status?: string; webUrl?: string; error?: string }>;
      environmentErrors?: Array<{ environmentId: string; environmentName: string; error: string }>;
      error?: string;
    };
    expect(envsBody.configured).toBe(true);
    expect(envsBody.error).toBeUndefined();
    expect(envsBody.environments).toEqual([
      { id: "env-node-a", name: "node-a", kind: "linux", status: "online", webUrl: "https://t3-a.example.com" },
      { id: "env-node-b", name: "node-b", kind: "linux", status: "online", webUrl: "https://t3-b.example.com" },
      { id: "node-c", name: "node-c", status: "unreachable", error: "T3 Code API is unreachable" },
    ]);
    // Cluster-internal URL for node-c must never leak into webUrl
    expect(envsBody.environments[2].webUrl).toBeUndefined();
    expect(envsBody.environmentErrors).toEqual([
      { environmentId: "node-c", environmentName: "node-c", error: "T3 Code API is unreachable" },
    ]);

    // 2. Projects across all environments include both healthy nodes and report node-c error honestly
    const allProjectsRes = await app.request("/api/voice/t3/projects", { headers: authedHeaders() });
    expect(allProjectsRes.status).toBe(200);
    const allProjects = (await allProjectsRes.json()) as {
      projects: Array<{ id: string; name: string; environmentId?: string; environmentName?: string; path?: string }>;
      environmentErrors?: Array<{ environmentName: string }>;
    };
    expect(allProjects.projects).toHaveLength(2);
    expect(allProjects.projects.map((p) => `${p.environmentName}:${p.name}:${p.path}`).sort()).toEqual([
      "node-a:AlphaRepo:/workspace/alpha",
      "node-b:BetaRepo:/workspace/beta",
    ]);
    expect(allProjects.environmentErrors?.map((e) => e.environmentName)).toEqual(["node-c"]);

    // 3. Threads across all environments merge and sort newest-first while preserving node-c warning
    const allThreadsRes = await app.request("/api/voice/t3/threads", { headers: authedHeaders() });
    expect(allThreadsRes.status).toBe(200);
    const allThreads = (await allThreadsRes.json()) as {
      threads: Array<{
        id: string;
        title: string;
        environmentId?: string;
        environmentName?: string;
        projectName?: string;
        webUrl?: string;
      }>;
      environmentErrors?: Array<{ environmentName: string }>;
    };
    expect(allThreads.threads.map((t) => t.id)).toEqual(["thr-b1", "thr-a1"]);
    expect(allThreads.threads[0].environmentId).toBe("env-node-b");
    expect(allThreads.threads[0].environmentName).toBe("node-b");
    expect(allThreads.threads[0].projectName).toBe("BetaRepo");
    expect(allThreads.threads[0].webUrl).toBe("https://t3-b.example.com/threads/thr-b1?environmentId=env-node-b");
    expect(allThreads.threads[1].environmentId).toBe("env-node-a");
    expect(allThreads.threads[1].environmentName).toBe("node-a");
    expect(allThreads.environmentErrors?.map((e) => e.environmentName)).toEqual(["node-c"]);

    // 4. Per-environment filter routes only to node-a
    const nodeAThreadsRes = await app.request("/api/voice/t3/threads?environmentId=env-node-a", {
      headers: authedHeaders(),
    });
    expect(nodeAThreadsRes.status).toBe(200);
    const nodeAThreads = (await nodeAThreadsRes.json()) as {
      threads: Array<{ id: string }>;
      environmentErrors?: unknown[];
    };
    expect(nodeAThreads.threads.map((t) => t.id)).toEqual(["thr-a1"]);
    expect(nodeAThreads.environmentErrors).toBeUndefined();

    // 5. Thread detail routes to the right node by environmentId and parses projection messages
    const detailRes = await app.request("/api/voice/t3/threads/thr-b1?environmentId=env-node-b", {
      headers: authedHeaders(),
    });
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      thread: { id: string; environmentId: string; environmentName: string };
      messages: Array<{ id: string; role: string; text: string; createdAt?: string }>;
      cursor: string;
    };
    expect(detailBody.thread.id).toBe("thr-b1");
    expect(detailBody.thread.environmentId).toBe("env-node-b");
    expect(detailBody.thread.environmentName).toBe("node-b");
    expect(detailBody.messages).toEqual([
      { id: "mb-1", role: "user", text: "Check beta", createdAt: "2026-12-08T10:30:00.000Z" },
    ]);
    expect(detailBody.cursor).toBe("mb-1");

    // 6. Send routes to node-b via native WS RPC orchestration.dispatchCommand
    const sendRes = await app.request("/api/voice/t3/threads/thr-b1/send", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ text: "Ship the fix", environmentId: "env-node-b", agentName: "Grok Eve" }),
    });
    expect(sendRes.status).toBe(200);
    const sendBody = (await sendRes.json()) as { ok: boolean; messageId?: string };
    expect(sendBody.ok).toBe(true);
    expect(sendBody.messageId).toBeTruthy();
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0].nodeId).toBe("node-b");
    expect(rpcCalls[0].tag).toBe("orchestration.dispatchCommand");
    expect((rpcCalls[0].payload as Record<string, unknown>).type).toBe("message.dispatch");
    expect((rpcCalls[0].payload as Record<string, unknown>).createdBy).toBe("user");
    expect((rpcCalls[0].payload as Record<string, unknown>).creationSource).toBe("web");
    expect((rpcCalls[0].payload as Record<string, unknown>).threadId).toBe("thr-b1");
    expect((rpcCalls[0].payload as Record<string, unknown>).text).toBe("Ship the fix");

    // 7. Create thread routes to node-b via native WS RPC orchestration.launchThread
    const createRes = await app.request("/api/voice/t3/threads", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        projectId: "proj-b1",
        title: "New cluster thread",
        prompt: "Inspect logs",
        environmentId: "env-node-b",
      }),
    });
    expect(createRes.status).toBe(201);
    const createBody = (await createRes.json()) as {
      ok: boolean;
      thread: { id: string; environmentId: string; environmentName: string; projectName?: string; webUrl?: string };
    };
    expect(createBody.ok).toBe(true);
    expect(createBody.thread.id).toBe("thr-b-new");
    expect(createBody.thread.environmentId).toBe("env-node-b");
    expect(createBody.thread.environmentName).toBe("node-b");
    expect(createBody.thread.projectName).toBe("BetaRepo");
    expect(createBody.thread.webUrl).toBe("https://t3-b.example.com/threads/thr-b-new?environmentId=env-node-b");
    expect(rpcCalls).toHaveLength(2);
    expect(rpcCalls[1].tag).toBe("orchestration.launchThread");
    const launchPayload = rpcCalls[1].payload as Record<string, unknown>;
    expect(launchPayload.creationSource).toBe("web");
    expect(launchPayload.projectId).toBe("proj-b1");
    expect(launchPayload.modelSelection).toEqual({ instanceId: "claude-pool", model: "claude-sonnet-4-6" });
    expect(launchPayload.workspaceStrategy).toEqual({ type: "root" });
    expect((launchPayload.initialMessage as Record<string, unknown>)?.text).toBe("Inspect logs");
  });

  test("resolves project by name or org/repo across environments, falls back to server.getConfig, and returns 400 with available projects when missing", async () => {
    const rpcCalls: Array<{ nodeId: string; tag: string; payload: unknown }> = [];

    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url === "http://t3-node-a.t3-cluster.svc.cluster.local:3773/.well-known/t3/environment") {
        return Response.json({ environmentId: "env-node-a", label: "node-a", platform: "linux" });
      }
      if (url === "http://t3-node-a.t3-cluster.svc.cluster.local:3773/api/orchestration/shell") {
        return Response.json({
          projects: [
            {
              id: "proj-a1",
              title: "AlphaRepo",
              workspaceRoot: "/workspace/alpha",
              repositoryIdentity: { owner: "ExampleOrg", name: "AlphaRepo", canonicalKey: "ExampleOrg/AlphaRepo" },
              defaultModelSelection: null,
            },
            {
              id: "proj-shared-a",
              title: "SharedName",
              workspaceRoot: "/workspace/shared",
              defaultModelSelection: { instanceId: "codex-pool", model: "gpt-5" },
            },
          ],
          threads: [],
        });
      }
      if (url === "http://t3-node-b.t3-cluster.svc.cluster.local:3773/.well-known/t3/environment") {
        return Response.json({ environmentId: "env-node-b", label: "node-b", platform: "linux" });
      }
      if (url === "http://t3-node-b.t3-cluster.svc.cluster.local:3773/api/orchestration/shell") {
        return Response.json({
          projects: [
            {
              id: "proj-b1",
              title: "AiSwitcher",
              workspaceRoot: "/workspace/AiSwitcher",
              repositoryIdentity: { owner: "ExampleOrg", name: "AiSwitcher", canonicalKey: "ExampleOrg/AiSwitcher" },
              defaultModelSelection: { instanceId: "claude-pool", model: "claude-sonnet-4-6" },
            },
            {
              id: "proj-shared-b",
              title: "SharedName",
              workspaceRoot: "/workspace/shared",
              defaultModelSelection: { instanceId: "claude-pool", model: "claude-sonnet-4-6" },
            },
          ],
          threads: [],
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => undefined,
      proxyUrl: async () => undefined,
      env: {
        AIS_T3_ENVIRONMENTS: JSON.stringify([
          {
            id: "node-a",
            name: "node-a",
            apiUrl: "http://t3-node-a.t3-cluster.svc.cluster.local:3773",
            webUrl: "https://t3-a.example.com",
            token: `${T3_TOKEN}-a`,
          },
          {
            id: "node-b",
            name: "node-b",
            apiUrl: "http://t3-node-b.t3-cluster.svc.cluster.local:3773",
            webUrl: "https://t3-b.example.com",
            token: `${T3_TOKEN}-b`,
          },
        ]),
      },
      fetch: mockFetch,
      t3WsRpcCall: async (node, tag, payload) => {
        rpcCalls.push({ nodeId: node.id, tag, payload });
        if (tag === "server.getConfig") {
          return {
            providers: [
              {
                instanceId: "codex-pool",
                enabled: true,
                installed: true,
                status: "ready",
                models: [
                  { slug: "gpt-5-mini", name: "GPT-5 Mini", isCustom: false },
                  { slug: "gpt-5", name: "GPT-5", isCustom: false, isDefault: true },
                ],
              },
            ],
          };
        }
        if (tag === "orchestration.launchThread") {
          return { threadId: `thr-${node.id}-new` };
        }
        return { ok: true };
      },
    });

    // 1. Resolve by org/repo name across environments WITHOUT passing environmentId -> auto-routes to node-b
    const byRepoRes = await app.request("/api/voice/t3/threads", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        projectId: "ExampleOrg/AiSwitcher",
        title: "Fix voice thread launch",
      }),
    });
    expect(byRepoRes.status).toBe(201);
    const byRepoBody = (await byRepoRes.json()) as {
      ok: boolean;
      thread: { id: string; projectId: string; projectName: string; environmentId: string };
    };
    expect(byRepoBody.thread.id).toBe("thr-node-b-new");
    expect(byRepoBody.thread.projectId).toBe("proj-b1");
    expect(byRepoBody.thread.projectName).toBe("AiSwitcher");
    expect(byRepoBody.thread.environmentId).toBe("env-node-b");

    // 2. Resolve by project name where defaultModelSelection is null -> falls back to server.getConfig default model
    const byNameRes = await app.request("/api/voice/t3/threads", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        project: "AlphaRepo",
        title: "Investigate alpha",
      }),
    });
    expect(byNameRes.status).toBe(201);
    const alphaLaunch = rpcCalls.find((c) => c.nodeId === "node-a" && c.tag === "orchestration.launchThread");
    expect(alphaLaunch).toBeDefined();
    expect((alphaLaunch?.payload as Record<string, unknown>).projectId).toBe("proj-a1");
    expect((alphaLaunch?.payload as Record<string, unknown>).modelSelection).toEqual({
      instanceId: "codex-pool",
      model: "gpt-5",
    });

    // 3. Unknown project fails with clear 400 listing available projects
    const unknownRes = await app.request("/api/voice/t3/threads", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        projectId: "DoesNotExist",
        title: "Missing project",
      }),
    });
    expect(unknownRes.status).toBe(400);
    const unknownBody = (await unknownRes.json()) as { error: string };
    expect(unknownBody.error).toContain("DoesNotExist");
    expect(unknownBody.error).toContain("Available projects:");
    expect(unknownBody.error).toContain("AiSwitcher (proj-b1, node-b)");

    // 4. Ambiguous project name across environments fails with 400 listing both matches
    const ambiguousRes = await app.request("/api/voice/t3/threads", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        projectId: "SharedName",
        title: "Ambiguous project",
      }),
    });
    expect(ambiguousRes.status).toBe(400);
    const ambiguousBody = (await ambiguousRes.json()) as { error: string };
    expect(ambiguousBody.error).toContain("matched multiple projects");
    expect(ambiguousBody.error).toContain("proj-shared-a");
    expect(ambiguousBody.error).toContain("proj-shared-b");
  });

  test("supports fuzzy project matching (spaces/hyphens/underscores/case) and creating a T3 thread with no projectId", async () => {
    const rpcCalls: Array<{ nodeId: string; tag: string; payload: unknown }> = [];
    let rejectOmittedProject = false;

    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url === "http://t3-node-a.t3-cluster.svc.cluster.local:3773/.well-known/t3/environment") {
        return Response.json({ environmentId: "env-node-a", label: "node-a", platform: "linux" });
      }
      if (url === "http://t3-node-a.t3-cluster.svc.cluster.local:3773/api/orchestration/shell") {
        return Response.json({
          projects: [
            {
              id: "proj-sample-zone",
              title: "SampleZone",
              workspaceRoot: "/workspace/SampleZone",
              repositoryIdentity: { owner: "ExampleOrg", name: "SampleZone", canonicalKey: "ExampleOrg/SampleZone" },
              defaultModelSelection: { instanceId: "claude-pool", model: "claude-sonnet-4-6" },
            },
            {
              id: "proj-aiswitcher",
              title: "AiSwitcher",
              workspaceRoot: "/workspace/AiSwitcher",
              repositoryIdentity: { owner: "ExampleOrg", name: "AiSwitcher", canonicalKey: "ExampleOrg/AiSwitcher" },
              defaultModelSelection: { instanceId: "claude-pool", model: "claude-sonnet-4-6" },
            },
            {
              id: "proj-scratch",
              title: "Scratch",
              workspaceRoot: "/workspace/Scratch",
              defaultModelSelection: { instanceId: "claude-pool", model: "claude-sonnet-4-6" },
            },
          ],
          threads: [
            {
              id: "thr-existing",
              title: "Recent thread",
              projectId: "proj-aiswitcher",
              updatedAt: "2026-12-09T10:00:00Z",
              modelSelection: { instanceId: "claude-pool", model: "claude-sonnet-4-6" },
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => undefined,
      proxyUrl: async () => undefined,
      env: {
        AIS_T3_ENVIRONMENTS: JSON.stringify([
          {
            id: "node-a",
            name: "node-a",
            apiUrl: "http://t3-node-a.t3-cluster.svc.cluster.local:3773",
            webUrl: "https://t3-a.example.com",
            token: `${T3_TOKEN}-a`,
          },
        ]),
      },
      fetch: mockFetch,
      t3WsRpcCall: async (node, tag, payload) => {
        rpcCalls.push({ nodeId: node.id, tag, payload });
        if (tag === "orchestration.launchThread") {
          const rec = payload as Record<string, unknown>;
          if (rejectOmittedProject && !rec.projectId) {
            throw new HttpError(502, 'T3 RPC orchestration.launchThread failed: "projectId" is required');
          }
          return { threadId: `thr-created-${rpcCalls.length}` };
        }
        return { ok: true };
      },
    });

    // 1. Fuzzy match "Sample Zone" -> "SampleZone"
    const fuzzySpaceRes = await app.request("/api/voice/t3/threads", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        projectId: "Sample Zone",
        title: "Fuzzy space match",
      }),
    });
    expect(fuzzySpaceRes.status).toBe(201);
    const fuzzySpaceBody = (await fuzzySpaceRes.json()) as {
      ok: boolean;
      thread: { projectId?: string; projectName?: string };
    };
    expect(fuzzySpaceBody.thread.projectId).toBe("proj-sample-zone");
    expect(fuzzySpaceBody.thread.projectName).toBe("SampleZone");

    // 2. Fuzzy match "ai-switcher" / "ai_switcher" -> "AiSwitcher"
    const fuzzyHyphenRes = await app.request("/api/voice/t3/threads", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        projectId: "ai-switcher",
        title: "Fuzzy hyphen match",
      }),
    });
    expect(fuzzyHyphenRes.status).toBe(201);
    const fuzzyHyphenBody = (await fuzzyHyphenRes.json()) as {
      ok: boolean;
      thread: { projectId?: string; projectName?: string };
    };
    expect(fuzzyHyphenBody.thread.projectId).toBe("proj-aiswitcher");
    expect(fuzzyHyphenBody.thread.projectName).toBe("AiSwitcher");

    // 3. Create thread with NO projectId -> omits projectId and workspaceStrategy on launchThread
    const noProjectRes = await app.request("/api/voice/t3/threads", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        title: "Quick standalone brainstorm",
        prompt: "Outline release checklist",
      }),
    });
    expect(noProjectRes.status).toBe(201);
    const noProjectBody = (await noProjectRes.json()) as {
      ok: boolean;
      thread: { id: string; title: string; projectId?: string; projectName?: string };
    };
    expect(noProjectBody.thread.title).toBe("Quick standalone brainstorm");
    expect(noProjectBody.thread.projectId).toBeUndefined();
    expect(noProjectBody.thread.projectName).toBeUndefined();
    const noProjectRpc = rpcCalls[rpcCalls.length - 1]!.payload as Record<string, unknown>;
    expect(noProjectRpc.projectId).toBeUndefined();
    expect(noProjectRpc.workspaceStrategy).toBeUndefined();
    expect(noProjectRpc.modelSelection).toEqual({ instanceId: "claude-pool", model: "claude-sonnet-4-6" });

    // 4. If T3 rejects omitted projectId, falls back cleanly to Scratch project when present
    rejectOmittedProject = true;
    const scratchFallbackRes = await app.request("/api/voice/t3/threads", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        title: "Scratch fallback thread",
      }),
    });
    expect(scratchFallbackRes.status).toBe(201);
    const scratchFallbackBody = (await scratchFallbackRes.json()) as {
      ok: boolean;
      thread: { projectId?: string; projectName?: string };
    };
    expect(scratchFallbackBody.thread.projectId).toBe("proj-scratch");
    expect(scratchFallbackBody.thread.projectName).toBe("Scratch");
  });

  test("extractT3RpcErrorMessage surfaces nested Effect-TS Exit.Failure/Defect causes and redacts secrets", () => {
    // Effect v4 Cause with failures array
    const v4Frame = {
      _tag: "Exit",
      requestId: "1",
      exit: {
        _tag: "Failure",
        cause: {
          failures: [
            {
              _tag: "Fail",
              error: {
                _tag: "ParseError",
                message: 'Expected "root", got "project_root" for workspaceStrategy.type',
              },
            },
          ],
        },
      },
    };
    expect(extractT3RpcErrorMessage(v4Frame, "orchestration.launchThread")).toBe(
      'T3 RPC orchestration.launchThread failed: Expected "root", got "project_root" for workspaceStrategy.type',
    );

    // Effect Die defect with bearer token and wsTicket that must be redacted
    const dieFrame = {
      _tag: "Exit",
      requestId: "1",
      exit: {
        _tag: "Failure",
        cause: {
          _tag: "Die",
          defect: {
            message:
              "Upstream rejected Bearer SYNTHETIC_FIXTURE_secret_token and wsTicket=SYNTHETIC_FIXTURE_ticket_123",
          },
        },
      },
    };
    const dieMsg = extractT3RpcErrorMessage(dieFrame, "orchestration.dispatchCommand");
    expect(dieMsg).toContain("T3 RPC orchestration.dispatchCommand failed:");
    expect(dieMsg).toContain("Bearer [redacted]");
    expect(dieMsg).toContain("wsTicket=[redacted]");
    expect(dieMsg).not.toContain("SYNTHETIC_FIXTURE_secret_token");
    expect(dieMsg).not.toContain("SYNTHETIC_FIXTURE_ticket_123");

    // Top-level Defect frame
    const defectFrame = {
      _tag: "Defect",
      defect: "missing required field createdBy",
    };
    expect(extractT3RpcErrorMessage(defectFrame, "orchestration.dispatchCommand")).toBe(
      "T3 RPC orchestration.dispatchCommand failed: missing required field createdBy",
    );

    // Quoted JSON secrets, quoted key="value" / key='value', and raw JWTs without Bearer prefix
    const rawJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTWU5USEVUSUNfRklYVFVSRSJ9.SYNTHETIC_FIXTURE_jwt_sig";
    const quotedFrame = {
      _tag: "Defect",
      defect: `Rejected {"token": "SYNTHETIC_FIXTURE_json_tok", "wsTicket": "SYNTHETIC_FIXTURE_json_ticket"} wsTicket="SYNTHETIC_FIXTURE_dq" token='SYNTHETIC_FIXTURE_sq' jwt=${rawJwt}`,
    };
    const quotedMsg = extractT3RpcErrorMessage(quotedFrame, "orchestration.dispatchCommand");
    expect(quotedMsg).not.toContain("SYNTHETIC_FIXTURE_json_tok");
    expect(quotedMsg).not.toContain("SYNTHETIC_FIXTURE_json_ticket");
    expect(quotedMsg).not.toContain("SYNTHETIC_FIXTURE_dq");
    expect(quotedMsg).not.toContain("SYNTHETIC_FIXTURE_sq");
    expect(quotedMsg).not.toContain("SYNTHETIC_FIXTURE_jwt_sig");
    expect(quotedMsg).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(quotedMsg).toContain('"token":[redacted]');
    expect(quotedMsg).toContain('"wsTicket":[redacted]');
    expect(quotedMsg).toContain("wsTicket=[redacted]");
    expect(quotedMsg).toContain("token=[redacted]");
    expect(quotedMsg).toContain("jwt=[redacted]");
  });

  test("sendT3ThreadMessage returns 404 when every node reports not_found, and thread launch skips disabled providers", async () => {
    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/.well-known/t3/environment")) {
        const isA = url.includes("t3-node-a");
        return Response.json({
          environmentId: isA ? "env-a" : "env-b",
          label: isA ? "node-a" : "node-b",
          platform: "linux",
        });
      }
      if (url.includes("/api/orchestration/threads/")) {
        return Response.json({ reason: "thread_not_found" }, { status: 404 });
      }
      if (url.includes("/api/orchestration/shell")) {
        return Response.json({
          projects: [
            {
              id: "proj-only-disabled",
              title: "DisabledProvProject",
              workspaceRoot: "/workspace/disabled",
            },
          ],
          threads: [],
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => undefined,
      proxyUrl: async () => undefined,
      env: {
        AIS_T3_ENVIRONMENTS: JSON.stringify([
          {
            id: "node-a",
            name: "node-a",
            apiUrl: "http://t3-node-a.t3-cluster.svc.cluster.local:3773",
            token: `${T3_TOKEN}-a`,
          },
          {
            id: "node-b",
            name: "node-b",
            apiUrl: "http://t3-node-b.t3-cluster.svc.cluster.local:3773",
            token: `${T3_TOKEN}-b`,
          },
        ]),
      },
      fetch: mockFetch,
      t3WsRpcCall: async (_node, tag) => {
        if (tag === "server.getConfig") {
          return {
            providers: [
              {
                instanceId: "disabled-provider",
                enabled: false,
                installed: true,
                status: "ready",
                models: [{ slug: "disabled-model", isDefault: true }],
              },
            ],
          };
        }
        throw new Error(`unexpected rpc ${tag}`);
      },
    });

    // All nodes return thread_not_found -> HTTP 404 instead of 502 fallback
    const sendRes = await app.request("/api/voice/t3/threads/thr-missing/messages", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ text: "hello" }),
    });
    expect(sendRes.status).toBe(404);

    // Only provider in server.getConfig has enabled: false -> skipped, returns 400 no default model configured
    const createRes = await app.request("/api/voice/t3/threads", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        environmentId: "node-a",
        projectId: "proj-only-disabled",
        title: "Disabled provider test",
      }),
    });
    expect(createRes.status).toBe(400);
    const createBody = (await createRes.json()) as { error: string };
    expect(createBody.error).toContain("no default model configured");
  });

  test("rejects HTML SPA responses instead of silently returning empty environment/thread lists", async () => {
    const mockFetch = (async () =>
      new Response("<!doctype html><html><body>T3 SPA</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as unknown as typeof fetch;

    const app = makeApp({
      adminConfig: async () => undefined,
      proxyUrl: async () => undefined,
      t3Config: async () => ({
        apiUrl: "http://t3-node-x.t3-cluster.svc.cluster.local:3773",
        token: T3_TOKEN,
      }),
      fetch: mockFetch,
    });

    const envsRes = await app.request("/api/voice/t3/environments", { headers: authedHeaders() });
    expect(envsRes.status).toBe(200);
    const envsBody = (await envsRes.json()) as { environments: unknown[]; error?: string };
    expect(envsBody.environments).toEqual([]);
    expect(envsBody.error).toContain("non-JSON");

    const threadsRes = await app.request("/api/voice/t3/threads", { headers: authedHeaders() });
    expect(threadsRes.status).toBe(200);
    const threadsBody = (await threadsRes.json()) as { threads: unknown[]; error?: string };
    expect(threadsBody.threads).toEqual([]);
    expect(threadsBody.error).toContain("non-JSON");
  });

  test("GET/POST/PUT/DELETE /api/voice/agents enforces X-AIS-Console: 1 and persists all fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-voice-api-agents-"));
    try {
      const app = makeApp({
        agentsFilePath: join(dir, "agents.json"),
      });

      // Initially empty and unseeded
      const initialRes = await app.request("/api/voice/agents", { headers: authedHeaders() });
      expect(initialRes.status).toBe(200);
      const initialBody = (await initialRes.json()) as {
        agents: VoiceAgentRecord[];
        seeded: boolean;
        backend: string;
      };
      expect(initialBody.agents).toEqual([]);
      expect(initialBody.seeded).toBe(false);
      expect(initialBody.backend).toBe("file");

      // Missing CSRF header on POST -> 403
      const csrfPost = await app.request("/api/voice/agents", {
        method: "POST",
        headers: authedHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          name: "Grok Reviewer",
          provider: "grok",
          model: "grok-voice-realtime",
          voice: "Eve",
        }),
      });
      expect(csrfPost.status).toBe(403);

      // Valid POST creates agent with customPrompt and optional fields
      const createRes = await app.request("/api/voice/agents", {
        method: "POST",
        headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
        body: JSON.stringify({
          id: "agent-grok-reviewer",
          name: "Grok Reviewer",
          provider: "grok",
          model: "grok-voice-realtime",
          voice: "Eve",
          app: "agents-grok",
          paletteId: "ember",
          customPrompt: "Keep answers crisp and technical.",
          systemPrompt: "Prioritize safety.",
          color: "#f97316",
          t3EnvironmentId: "env-1",
          t3ThreadId: "thr-1",
          sortOrder: 3,
        }),
      });
      expect(createRes.status).toBe(201);
      const created = ((await createRes.json()) as { agent: VoiceAgentRecord }).agent;
      expect(created.id).toBe("agent-grok-reviewer");
      expect(created.customPrompt).toBe("Keep answers crisp and technical.");
      expect(created.systemPrompt).toBe("Prioritize safety.");
      expect(created.app).toBeUndefined();
      expect(created.t3ThreadId).toBe("thr-1");
      expect(created.sortOrder).toBe(3);

      // Missing CSRF header on PUT -> 403
      const csrfPut = await app.request("/api/voice/agents/agent-grok-reviewer", {
        method: "PUT",
        headers: authedHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          name: "Renamed",
          provider: "grok",
          model: "grok-voice-realtime",
          voice: "Ara",
        }),
      });
      expect(csrfPut.status).toBe(403);

      // Valid PUT updates agent using path id
      const updateRes = await app.request("/api/voice/agents/agent-grok-reviewer", {
        method: "PUT",
        headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
        body: JSON.stringify({
          name: "Grok Reviewer v2",
          provider: "grok",
          model: "grok-voice-realtime",
          voice: "Ara",
          paletteId: "ember",
          customPrompt: "Updated custom instructions.",
          sortOrder: 1,
        }),
      });
      expect(updateRes.status).toBe(200);
      const updated = ((await updateRes.json()) as { agent: VoiceAgentRecord }).agent;
      expect(updated.id).toBe("agent-grok-reviewer");
      expect(updated.name).toBe("Grok Reviewer v2");
      expect(updated.voice).toBe("Ara");
      expect(updated.customPrompt).toBe("Updated custom instructions.");

      // GET reflects updated agent
      const listRes = await app.request("/api/voice/agents", { headers: authedHeaders() });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { agents: VoiceAgentRecord[] };
      expect(listBody.agents).toHaveLength(1);
      expect(listBody.agents[0].name).toBe("Grok Reviewer v2");

      // Missing CSRF header on DELETE -> 403
      const csrfDel = await app.request("/api/voice/agents/agent-grok-reviewer", {
        method: "DELETE",
        headers: authedHeaders(),
      });
      expect(csrfDel.status).toBe(403);

      // Valid DELETE removes agent
      const delRes = await app.request("/api/voice/agents/agent-grok-reviewer", {
        method: "DELETE",
        headers: authedHeaders({ "X-AIS-Console": "1" }),
      });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ ok: true, deleted: true });

      const afterDelRes = await app.request("/api/voice/agents", { headers: authedHeaders() });
      const afterDelBody = (await afterDelRes.json()) as { agents: VoiceAgentRecord[]; seeded: boolean };
      expect(afterDelBody.agents).toEqual([]);
      expect(afterDelBody.seeded).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("POST and PUT /api/voice/agents reject invalid payloads and boundary inputs with HTTP 400", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-voice-api-validation-"));
    try {
      const app = makeApp({
        agentsFilePath: join(dir, "agents.json"),
      });
      const valid = {
        id: "agent-valid",
        name: "Valid Agent",
        provider: "grok",
        model: "grok-voice-realtime",
        voice: "Eve",
      };
      const post = (payload: unknown) =>
        app.request("/api/voice/agents", {
          method: "POST",
          headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
          body: JSON.stringify(payload),
        });

      // Prompt > 16,000 chars
      expect((await post({ ...valid, customPrompt: "x".repeat(16_001) })).status).toBe(400);
      expect((await post({ ...valid, systemPrompt: "y".repeat(16_001) })).status).toBe(400);

      // Invalid id in body and in PUT path
      expect((await post({ ...valid, id: "../bad" })).status).toBe(400);
      const badPut = await app.request("/api/voice/agents/..%2Fbad", {
        method: "PUT",
        headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
        body: JSON.stringify(valid),
      });
      expect(badPut.status).toBe(400);

      // NUL bytes in name, customPrompt, systemPrompt
      expect((await post({ ...valid, name: "Bad\x00Name" })).status).toBe(400);
      expect((await post({ ...valid, customPrompt: "Bad\x00Prompt" })).status).toBe(400);
      expect((await post({ ...valid, systemPrompt: "Bad\x00System" })).status).toBe(400);

      // Invalid provider
      expect((await post({ ...valid, provider: "anthropic" })).status).toBe(400);
      expect((await post({ ...valid, provider: 123 })).status).toBe(400);

      // Non-string / non-number optional fields must fail with 400 instead of being silently dropped
      expect((await post({ ...valid, paletteId: ["ember"] })).status).toBe(400);
      expect((await post({ ...valid, customPrompt: { text: "nope" } })).status).toBe(400);
      expect((await post({ ...valid, systemPrompt: 42 })).status).toBe(400);
      expect((await post({ ...valid, color: 999 })).status).toBe(400);
      expect((await post({ ...valid, t3EnvironmentId: true })).status).toBe(400);
      expect((await post({ ...valid, t3ThreadId: [] })).status).toBe(400);
      expect((await post({ ...valid, sortOrder: "first" })).status).toBe(400);

      // NUL bytes in textOptions and metadata return HTTP 400; literal "\\u0000" is allowed
      expect((await post({ ...valid, textOptions: { a: "foo\u0000bar" } })).status).toBe(400);
      expect((await post({ ...valid, metadata: { nested: "\u0000" } })).status).toBe(400);
      expect((await post({ ...valid, textOptions: { escaped: "\\u0000" }, metadata: { escaped: "\\u0000" } })).status).toBe(201);

      // Invalid non-object metadata is rejected with 400 even when role is also provided
      expect((await post({ ...valid, id: "agent-bad-meta-1", metadata: "not-an-object", role: "Designer" })).status).toBe(400);
      expect((await post({ ...valid, id: "agent-bad-meta-2", metadata: ["bad"], role: "Designer" })).status).toBe(400);

      // Reserved agent ID "export" (case-insensitive) is rejected with 400 on POST and PUT
      expect((await post({ ...valid, id: "export" })).status).toBe(400);
      expect((await post({ ...valid, id: "Export" })).status).toBe(400);
      const putExport = await app.request("/api/agents/EXPORT", {
        method: "PUT",
        headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
        body: JSON.stringify(valid),
      });
      expect(putExport.status).toBe(400);

      // Oversized raw tags/toolboxes arrays are rejected with 400
      expect((await post({ ...valid, id: "agent-many-tags", tags: Array(257).fill("") })).status).toBe(400);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("GET/POST /api/voice/agents returns 503 without leaking connection details when Postgres fails", async () => {
    const failingStore: VoiceAgentsStore = {
      backend: "postgres",
      listVoiceAgents: async () => {
        throw new Error("postgres://user:SYNTHETIC_FIXTURE@localhost:5432/db connection refused");
      },
      upsertVoiceAgent: async () => {
        throw new Error("postgres://user:SYNTHETIC_FIXTURE@localhost:5432/db timeout");
      },
      deleteVoiceAgent: async () => {
        throw new Error("postgres://user:SYNTHETIC_FIXTURE@localhost:5432/db timeout");
      },
    };
    const app = makeApp({ agentsStore: failingStore });

    const getRes = await app.request("/api/voice/agents", { headers: authedHeaders() });
    expect(getRes.status).toBe(503);
    const getBody = (await getRes.json()) as { error: string };
    expect(getBody.error).toBe("voice agents store unavailable");
    expect(getBody.error).not.toContain("SYNTHETIC_FIXTURE");

    const postRes = await app.request("/api/voice/agents", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        name: "Will Fail",
        provider: "codex",
        model: "gpt-realtime-1.5",
        voice: "alloy",
      }),
    });
    expect(postRes.status).toBe(503);
    const postBody = (await postRes.json()) as { error: string };
    expect(postBody.error).toBe("voice agents store unavailable");
  });

  test("portable /api/agents routes support CRUD, filters (?team=, ?tag=, ?q=), lookup by idOrName, and /api/agents/export", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-agents-api-"));
    try {
      const app = makeApp({ agentsFilePath: join(dir, "agents.json") });

      const createAra = await app.request("/api/agents", {
        method: "POST",
        headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
        body: JSON.stringify({
          id: "agent-ara",
          name: "Ara",
          provider: "grok",
          voice: "Ara",
          team: "game-designers",
          role: "Systems Designer",
          tags: ["combat", "balance"],
          textModel: "claude-sonnet-5-5",
          textProviderInstanceId: "claude-pool",
          textOptions: { thought_level: "medium" },
          toolboxes: ["web", "t3_read"],
        }),
      });
      expect(createAra.status).toBe(201);
      const araCreated = (await createAra.json()) as { agent: Record<string, unknown> };
      expect(araCreated.agent.team).toBe("game-designers");
      expect(araCreated.agent.tags).toEqual(["combat", "balance"]);
      expect(araCreated.agent.toolboxes).toEqual(["web", "t3_read"]);
      expect(araCreated.agent.metadata).toEqual({ role: "Systems Designer" });

      const createEve = await app.request("/api/voice/agents", {
        method: "POST",
        headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
        body: JSON.stringify({
          id: "agent-eve",
          name: "Eve",
          provider: "grok",
          voice: "Eve",
          team: "game-designers",
          role: "Narrative Lead",
          tags: ["story"],
          toolboxes: ["web"],
        }),
      });
      expect(createEve.status).toBe(201);

      const createOther = await app.request("/api/agents", {
        method: "POST",
        headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
        body: JSON.stringify({
          id: "agent-ops",
          name: "Ops Bot",
          provider: "codex",
          voice: "alloy",
          team: "platform",
          tags: ["infra", "balance"],
        }),
      });
      expect(createOther.status).toBe(201);

      // Filter by team
      const byTeamRes = await app.request("/api/agents?team=game-designers", { headers: authedHeaders() });
      expect(byTeamRes.status).toBe(200);
      const byTeam = (await byTeamRes.json()) as { agents: Array<{ id: string }> };
      expect(byTeam.agents.map((a) => a.id)).toEqual(["agent-ara", "agent-eve"]);

      // Filter by tag
      const byTagRes = await app.request("/api/agents?tag=balance", { headers: authedHeaders() });
      expect(byTagRes.status).toBe(200);
      const byTag = (await byTagRes.json()) as { agents: Array<{ id: string }> };
      expect(byTag.agents.map((a) => a.id)).toEqual(["agent-ara", "agent-ops"]);

      // Search by q (matches role, name, or team case-insensitively)
      const byRoleRes = await app.request("/api/agents?q=narrative", { headers: authedHeaders() });
      expect(byRoleRes.status).toBe(200);
      const byRole = (await byRoleRes.json()) as { agents: Array<{ id: string }> };
      expect(byRole.agents.map((a) => a.id)).toEqual(["agent-eve"]);

      // Lookup by case-insensitive name and exact ID
      const byNameRes = await app.request("/api/agents/ara", { headers: authedHeaders() });
      expect(byNameRes.status).toBe(200);
      const byName = (await byNameRes.json()) as { agent: { id: string; name: string } };
      expect(byName.agent.id).toBe("agent-ara");

      const byIdRes = await app.request("/api/agents/agent-eve", { headers: authedHeaders() });
      expect(byIdRes.status).toBe(200);
      const byId = (await byIdRes.json()) as { agent: { id: string; name: string } };
      expect(byId.agent.name).toBe("Eve");

      // Missing agent -> 404
      const missingRes = await app.request("/api/agents/does-not-exist", { headers: authedHeaders() });
      expect(missingRes.status).toBe(404);

      // Export bundle
      const exportRes = await app.request("/api/agents/export?team=game-designers", { headers: authedHeaders() });
      expect(exportRes.status).toBe(200);
      const exported = (await exportRes.json()) as {
        schemaVersion: number;
        exportedAt: string;
        agents: Array<{ id: string }>;
      };
      expect(exported.schemaVersion).toBe(1);
      expect(typeof exported.exportedAt).toBe("string");
      expect(exported.agents.map((a) => a.id)).toEqual(["agent-ara", "agent-eve"]);

      // Ambiguous name -> 409
      await app.request("/api/agents", {
        method: "POST",
        headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
        body: JSON.stringify({
          id: "agent-ara-2",
          name: "Ara",
          provider: "gemini",
          voice: "Zephyr",
        }),
      });
      const ambiguousRes = await app.request("/api/agents/Ara", { headers: authedHeaders() });
      expect(ambiguousRes.status).toBe(409);

      // Backward compat on /api/voice/agents returns all new fields too
      const legacyListRes = await app.request("/api/voice/agents", { headers: authedHeaders() });
      expect(legacyListRes.status).toBe(200);
      const legacyList = (await legacyListRes.json()) as { agents: Array<{ id: string; team?: string; toolboxes?: string[] }> };
      const araLegacy = legacyList.agents.find((a) => a.id === "agent-ara");
      expect(araLegacy?.team).toBe("game-designers");
      expect(araLegacy?.toolboxes).toEqual(["web", "t3_read"]);

      // Delete via /api/agents/:id
      const delRes = await app.request("/api/agents/agent-ara-2", {
        method: "DELETE",
        headers: authedHeaders({ "X-AIS-Console": "1" }),
      });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ ok: true, deleted: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Claude voice provider supports session minting, server-side WAV preview/cache, and agent creation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-voice-claude-"));
    try {
      const mintedFor: string[] = [];
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://admin.example.com/apps") {
          return Response.json({
            apps: [
              { name: "ais-voice-claude", provider: "claude", target: { kind: "pool" }, state: "active" },
              { name: "agents-claude", provider: "claude", target: { kind: "pool" }, state: "active" },
              { name: "claude-personal", provider: "claude", target: { kind: "pin", identity: "personal" }, state: "active" },
            ],
          });
        }
        const mintMatch = /^https:\/\/admin\.example\.com\/apps\/([^/]+)\/instance-token$/.exec(url);
        if (mintMatch && init?.method === "POST") {
          mintedFor.push(decodeURIComponent(mintMatch[1]));
          return Response.json({
            token: `${INSTANCE_TOKEN}-${mintMatch[1]}`,
            expiresAt: "2026-12-17T12:00:00.000Z",
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const previewCalls: Array<{ provider: string; voice: string }> = [];
      const app = makeApp({
        adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
        proxyUrl: async () => "https://gw.example.com/gateway",
        t3Config: async () => undefined,
        fetch: mockFetch,
        agentsFilePath: join(dir, "agents.json"),
        preview: {
          cacheDir: join(dir, "previews"),
          synthesize: async (req) => {
            previewCalls.push({ provider: req.provider, voice: req.voice });
            return new Uint8Array([
              0x52, 0x49, 0x46, 0x46, 0x28, 0x00, 0x00, 0x00,
              0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20,
              0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
              0x80, 0x3e, 0x00, 0x00, 0x00, 0x7d, 0x00, 0x00,
              0x02, 0x00, 0x10, 0x00, 0x64, 0x61, 0x74, 0x61,
              0x04, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04,
            ]);
          },
        },
      });

      // Session minting for Claude (pool default)
      const sessionRes = await app.request("/api/voice/session", {
        method: "POST",
        headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
        body: JSON.stringify({ provider: "claude" }),
      });
      expect(sessionRes.status).toBe(200);
      const sessionBody = (await sessionRes.json()) as {
        session: {
          provider: string;
          transport: string;
          model: string;
          voice: string;
          app: string;
          url: string;
          ttsUrl?: string;
          turnUrl?: string;
          token?: string;
        };
      };
      expect(sessionBody.session.provider).toBe("claude");
      expect(sessionBody.session.transport).toBe("claude-stream");
      expect(sessionBody.session.model).toBe("claude-voice");
      expect(sessionBody.session.voice).toBe("buttery");
      expect(sessionBody.session.app).toBe("ais-voice-claude");
      expect(sessionBody.session.url).toBe("wss://gw.example.com/gateway/ais-voice-claude/api/ws/speech_to_text/voice_stream");
      expect(sessionBody.session.ttsUrl).toBe("wss://gw.example.com/gateway/ais-voice-claude/api/ws/text_to_speech/text_stream");
      expect(sessionBody.session.turnUrl).toBe("/api/voice/claude/turn");
      expect(sessionBody.session.token).toBe(`${INSTANCE_TOKEN}-ais-voice-claude`);

      // Legacy caller-supplied app override is ignored and locked to ais-voice-claude
      const pinnedRes = await app.request("/api/voice/session", {
        method: "POST",
        headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
        body: JSON.stringify({ provider: "claude", app: "claude-personal", model: "claude-sonnet-5-5" }),
      });
      expect(pinnedRes.status).toBe(200);
      const pinnedBody = (await pinnedRes.json()) as {
        session: { app: string; model: string; url: string; ttsUrl?: string; turnUrl?: string };
      };
      expect(pinnedBody.session.app).toBe("ais-voice-claude");
      expect(pinnedBody.session.model).toBe("claude-sonnet-5-5");
      expect(pinnedBody.session.url).toBe("wss://gw.example.com/gateway/ais-voice-claude/api/ws/speech_to_text/voice_stream");
      expect(pinnedBody.session.ttsUrl).toBe("wss://gw.example.com/gateway/ais-voice-claude/api/ws/text_to_speech/text_stream");
      expect(pinnedBody.session.turnUrl).toBe("/api/voice/claude/turn");
      expect(mintedFor).toEqual(["ais-voice-claude", "ais-voice-claude"]);

      // Preview returns audio/wav with disk caching (legacy "default" normalises to "buttery")
      const previewRes = await app.request("/api/voice/preview?provider=claude&voice=default", {
        headers: authedHeaders(),
      });
      expect(previewRes.status).toBe(200);
      expect(previewRes.headers.get("content-type")).toBe("audio/wav");
      expect(previewRes.headers.get("x-voice-preview-cache")).toBe("miss");
      expect(previewCalls).toEqual([{ provider: "claude", voice: "buttery" }]);

      const cachedPreviewRes = await app.request("/api/voice/preview?provider=claude&voice=buttery", {
        headers: authedHeaders(),
      });
      expect(cachedPreviewRes.status).toBe(200);
      expect(cachedPreviewRes.headers.get("content-type")).toBe("audio/wav");
      expect(cachedPreviewRes.headers.get("x-voice-preview-cache")).toBe("hit");
      expect(previewCalls).toHaveLength(1);

      // Agent CRUD accepts provider: "claude"
      const createRes = await app.request("/api/voice/agents", {
        method: "POST",
        headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
        body: JSON.stringify({
          id: "agent-claude-1",
          name: "Claude Voice",
          provider: "claude",
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        agent: { id: string; provider: string; model: string; voice: string; paletteId: string };
      };
      expect(created.agent).toMatchObject({
        id: "agent-claude-1",
        provider: "claude",
        model: "claude-voice",
        voice: "buttery",
        paletteId: "gold",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("PersonaPlex voice provider maps basalt apps, mints personaplex-ws sessions, returns preview fallback, and supports agent CRUD", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-voice-personaplex-"));
    try {
      const mintedFor: string[] = [];
      const mockFetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://admin.example.com/apps") {
          return Response.json({
            apps: [
              { name: "ais-voice-personaplex", provider: "basalt", target: { kind: "pool" }, state: "active" },
              { name: "agents-basalt", provider: "basalt", target: { kind: "pool" }, state: "active" },
              { name: "basalt-revoked", provider: "basalt", target: { kind: "pool" }, state: "revoked" },
            ],
          });
        }
        const mintMatch = /^https:\/\/admin\.example\.com\/apps\/([^/]+)\/instance-token$/.exec(url);
        if (mintMatch) {
          const appName = decodeURIComponent(mintMatch[1]!);
          mintedFor.push(appName);
          return Response.json({ token: `${INSTANCE_TOKEN}-${appName}`, expiresAt: "2026-12-31T00:00:00Z" });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const app = makeApp(
        {
          adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
          proxyUrl: async () => "http://ais-gateway.ai.svc.cluster.local:47200",
          publicGatewayUrl: async () => "https://gw.example.com/gateway",
          fetch: mockFetch,
          agentsFilePath: join(dir, "agents.json"),
          preview: {
            cacheDir: join(dir, "previews"),
            synthesize: async () => {
              // Minimal valid 44-byte WAV header + 4 bytes of PCM16 data.
              const wav = new Uint8Array(48);
              wav.set([0x52, 0x49, 0x46, 0x46, 40, 0, 0, 0, 0x57, 0x41, 0x56, 0x45], 0);
              return wav;
            },
          },
        },
        new Set(["console.example.com", "127.0.0.1:47291"]),
      );

      const cfgRes = await app.request("/api/voice/config", { headers: authedHeaders() });
      expect(cfgRes.status).toBe(200);
      const cfg = (await cfgRes.json()) as {
        apps: Array<{ name: string; provider: string; target?: { kind: string }; state: string }>;
      };
      expect(cfg.apps).toEqual([
        { name: "ais-voice-personaplex", provider: "personaplex", target: { kind: "pool" }, state: "active" },
      ]);

      const sessionRes = await app.request("/api/voice/session", {
        method: "POST",
        headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
        body: JSON.stringify({ provider: "personaplex", voice: "VARM2" }),
      });
      expect(sessionRes.status).toBe(200);
      const sessionBody = (await sessionRes.json()) as {
        session: {
          provider: string;
          transport: string;
          model: string;
          voice: string;
          app: string;
          url: string;
          token?: string;
        };
      };
      expect(sessionBody.session).toMatchObject({
        provider: "personaplex",
        transport: "personaplex-ws",
        model: "nvidia/personaplex-7b-v1",
        voice: "VARM2",
        app: "ais-voice-personaplex",
        url: "wss://gw.example.com/gateway/ais-voice-personaplex/personaplex/api/chat",
        token: `${INSTANCE_TOKEN}-ais-voice-personaplex`,
      });
      expect(mintedFor).toEqual(["ais-voice-personaplex"]);

      const previewRes = await app.request("/api/voice/preview?provider=personaplex&voice=NATF2", {
        headers: authedHeaders(),
      });
      expect(previewRes.status).toBe(200);
      expect(previewRes.headers.get("content-type")).toBe("audio/wav");
      expect(previewRes.headers.get("x-voice-preview-cache")).toBe("miss");

      const cachedPreviewRes = await app.request("/api/voice/preview?provider=personaplex&voice=NATF2", {
        headers: authedHeaders(),
      });
      expect(cachedPreviewRes.status).toBe(200);
      expect(cachedPreviewRes.headers.get("content-type")).toBe("audio/wav");
      expect(cachedPreviewRes.headers.get("x-voice-preview-cache")).toBe("hit");

      const createRes = await app.request("/api/voice/agents", {
        method: "POST",
        headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
        body: JSON.stringify({
          id: "agent-personaplex-1",
          name: "PersonaPlex Local",
          provider: "personaplex",
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        agent: { id: string; provider: string; model: string; voice: string; paletteId: string };
      };
      expect(created.agent).toMatchObject({
        id: "agent-personaplex-1",
        provider: "personaplex",
        model: "nvidia/personaplex-7b-v1",
        voice: "NATF2",
        paletteId: "violet",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("GET /api/voice/config only exposes dedicated ais-voice-<provider> apps", async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [
            { name: "ais-voice-grok", provider: "grok", target: { kind: "pool" }, state: "active" },
            { name: "ais-voice-claude", provider: "claude", target: { kind: "pool" }, state: "active" },
            { name: "ais-voice-personaplex", provider: "basalt", target: { kind: "pool" }, state: "active" },
            { name: "agents-grok", provider: "grok", target: { kind: "pool" }, state: "active" },
            { name: "agents-claude", provider: "claude", target: { kind: "pool" }, state: "active" },
            { name: "t3-claude-alice", provider: "claude", target: { kind: "pin", identity: "alice" }, state: "active" },
            { name: "custom-product-gemini", provider: "gemini", target: { kind: "pool" }, state: "active" },
            { name: "ais-voice-codex", provider: "codex", target: { kind: "pool" }, state: "revoked" },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
      proxyUrl: async () => "https://gw.example.com/gateway",
      t3Config: async () => undefined,
      fetch: mockFetch,
    });

    const res = await app.request("/api/voice/config", { headers: authedHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { apps: Array<{ name: string; provider: string; target: { kind: string }; state: string }> };
    expect(body.apps).toEqual([
      { name: "ais-voice-grok", provider: "grok", target: { kind: "pool" }, state: "active" },
      { name: "ais-voice-claude", provider: "claude", target: { kind: "pool" }, state: "active" },
      { name: "ais-voice-personaplex", provider: "personaplex", target: { kind: "pool" }, state: "active" },
    ]);
  });

  test("POST /api/voice/session auto-creates missing dedicated voice apps via PUT If-None-Match: *, ignores legacy app overrides, and rejects revoked apps", async () => {
    const putCalls: Array<{ url: string; ifNoneMatch: string | null; body: Record<string, unknown> }> = [];
    const mintedFor: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        // Dedicated apps are absent; only unrelated apps exist.
        return Response.json({
          apps: [
            { name: "agents-grok", provider: "grok", target: { kind: "pool" }, state: "active" },
            { name: "agents-basalt", provider: "basalt", target: { kind: "pool" }, state: "active" },
          ],
        });
      }
      const putMatch = /^https:\/\/admin\.example\.com\/apps\/([^/]+)$/.exec(url);
      if (putMatch && init?.method === "PUT") {
        const appName = decodeURIComponent(putMatch[1]!);
        const headers = new Headers(init.headers);
        putCalls.push({
          url,
          ifNoneMatch: headers.get("if-none-match"),
          body: JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>,
        });
        if (appName === "ais-voice-grok") {
          return Response.json({ name: appName, state: "active" }, { status: 201 });
        }
        if (appName === "ais-voice-personaplex") {
          return Response.json({ error: `app "${appName}" already exists` }, { status: 409 });
        }
        if (appName === "ais-voice-gemini") {
          return Response.json({ error: `app "${appName}" is revoked` }, { status: 409 });
        }
      }
      const mintMatch = /^https:\/\/admin\.example\.com\/apps\/([^/]+)\/instance-token$/.exec(url);
      if (mintMatch && init?.method === "POST") {
        const appName = decodeURIComponent(mintMatch[1]!);
        mintedFor.push(appName);
        return Response.json({ token: `${INSTANCE_TOKEN}-${appName}` });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
      proxyUrl: async () => "https://gw.example.com/gateway",
      t3Config: async () => undefined,
      fetch: mockFetch,
    });

    // 1. Auto-creates ais-voice-grok (201) and ignores legacy app override "agents-grok"
    const grokRes = await app.request("/api/voice/session", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ provider: "grok", app: "agents-grok" }),
    });
    expect(grokRes.status).toBe(200);
    const grokBody = (await grokRes.json()) as { session: { app: string; url: string; token: string } };
    expect(grokBody.session.app).toBe("ais-voice-grok");
    expect(grokBody.session.url).toBe("wss://gw.example.com/gateway/ais-voice-grok/xai/v1/realtime");
    expect(grokBody.session.token).toBe(`${INSTANCE_TOKEN}-ais-voice-grok`);
    expect(putCalls[0]).toEqual({
      url: "https://admin.example.com/apps/ais-voice-grok",
      ifNoneMatch: "*",
      body: {
        owner: "ais-voice",
        namespace: "agents",
        provider: "grok",
        style: "openai",
        target: { kind: "pool" },
        consumer: "ais-voice",
      },
    });

    // 2. Treats 409 "already exists" on ais-voice-personaplex (basalt) as success
    const ppRes = await app.request("/api/voice/session", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ provider: "personaplex", app: "agents-basalt" }),
    });
    expect(ppRes.status).toBe(200);
    const ppBody = (await ppRes.json()) as { session: { app: string; url: string } };
    expect(ppBody.session.app).toBe("ais-voice-personaplex");
    expect(ppBody.session.url).toBe("wss://gw.example.com/gateway/ais-voice-personaplex/personaplex/api/chat");
    expect(putCalls[1]?.body.provider).toBe("basalt");

    // 3. Rejects revoked dedicated app with 409
    const geminiRes = await app.request("/api/voice/session", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ provider: "gemini" }),
    });
    expect(geminiRes.status).toBe(409);
    expect(mintedFor).toEqual(["ais-voice-grok", "ais-voice-personaplex"]);
  });

  test("POST /api/voice/claude/turn streams Anthropic SSE text deltas, maps claude-voice, validates payloads, and handles upstream errors", async () => {
    const upstreamRequests: Array<{
      url: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];
    let nextUpstreamMode: "stream" | "error-500" = "stream";

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [
            { name: "ais-voice-claude", provider: "claude", target: { kind: "pool" }, state: "active" },
          ],
        });
      }
      if (url === "https://admin.example.com/apps/ais-voice-claude/instance-token" && init?.method === "POST") {
        return Response.json({ token: `${INSTANCE_TOKEN}-ais-voice-claude`, expiresAt: "2026-12-31T00:00:00Z" });
      }
      if (url === "https://gw.example.com/gateway/ais-voice-claude/v1/messages?beta=true" && init?.method === "POST") {
        const headers: Record<string, string> = {};
        if (init.headers) {
          for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
            headers[k.toLowerCase()] = v;
          }
        }
        const parsedBody = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        upstreamRequests.push({ url, headers, body: parsedBody });

        if (nextUpstreamMode === "error-500") {
          return new Response(
            JSON.stringify({
              error: {
                type: "api_error",
                message: `Upstream failed while authenticating Bearer ${INSTANCE_TOKEN}-ais-voice-claude`,
              },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }

        const ssePayload = [
          `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1"}}\n\n`,
          `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello "}}\n\n`,
          `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n`,
          `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"from Claude!"}}\n\n`,
          `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
        ];
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of ssePayload) {
              controller.enqueue(encoder.encode(chunk));
            }
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
      proxyUrl: async () => "https://gw.example.com/gateway",
      t3Config: async () => undefined,
      fetch: mockFetch,
    });

    // 1. Streams normalized SSE deltas + done, mapping "claude-voice" -> "claude-sonnet-5-5"
    const okRes = await app.request("/api/voice/claude/turn", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        model: "claude-voice",
        system: "Be concise.",
        messages: [{ role: "user", content: "Say hello" }],
      }),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("content-type")).toContain("text/event-stream");
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    const sseText = await okRes.text();
    expect(sseText).toContain(`event: delta\ndata: {"text":"Hello "}\n\n`);
    expect(sseText).toContain(`event: delta\ndata: {"text":"from Claude!"}\n\n`);
    expect(sseText).toContain(`event: done\ndata: {}\n\n`);
    expect(sseText).not.toContain("input_json_delta");

    expect(upstreamRequests).toHaveLength(1);
    expect(upstreamRequests[0]?.url.endsWith("/v1/messages?beta=true")).toBe(true);
    expect(upstreamRequests[0]?.headers.authorization).toBe(`Bearer ${INSTANCE_TOKEN}-ais-voice-claude`);
    expect(upstreamRequests[0]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(upstreamRequests[0]?.headers["anthropic-beta"]).toBe("claude-code-20250219,oauth-2025-04-20");
    expect(upstreamRequests[0]?.headers["user-agent"]).toBe("claude-cli/2.1.100 (external, cli)");
    expect(upstreamRequests[0]?.headers["x-app"]).toBe("cli");
    expect(upstreamRequests[0]?.body).toEqual({
      model: "claude-sonnet-5-5",
      max_tokens: 1024,
      stream: true,
      system: [
        { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
        { type: "text", text: "Be concise." },
      ],
      messages: [{ role: "user", content: "Say hello" }],
    });

    // 2. Empty model also defaults to "claude-sonnet-5-5"; explicit model passes through
    const explicitRes = await app.request("/api/voice/claude/turn", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        model: "claude-opus-5-5",
        messages: [{ role: "user", content: "Hi" }],
      }),
    });
    expect(explicitRes.status).toBe(200);
    await explicitRes.text();
    expect(upstreamRequests[1]?.url.endsWith("/v1/messages?beta=true")).toBe(true);
    expect(upstreamRequests[1]?.body.model).toBe("claude-opus-5-5");
    expect(upstreamRequests[1]?.body.system).toEqual([
      { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
    ]);

    // 3. Rejects invalid payloads with 400
    const emptyMsgsRes = await app.request("/api/voice/claude/turn", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ messages: [] }),
    });
    expect(emptyMsgsRes.status).toBe(400);

    const badRoleRes = await app.request("/api/voice/claude/turn", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ messages: [{ role: "system", content: "nope" }] }),
    });
    expect(badRoleRes.status).toBe(400);

    const emptyContentRes = await app.request("/api/voice/claude/turn", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ messages: [{ role: "user", content: "   " }] }),
    });
    expect(emptyContentRes.status).toBe(400);

    // 4. Returns 502 on upstream non-2xx without leaking bearer tokens
    nextUpstreamMode = "error-500";
    const errRes = await app.request("/api/voice/claude/turn", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({
        messages: [{ role: "user", content: "Trigger upstream failure" }],
      }),
    });
    expect(errRes.status).toBe(502);
    const errBody = await errRes.text();
    expect(errBody).toContain("500");
    expect(errBody).not.toContain(INSTANCE_TOKEN);
  });
});
