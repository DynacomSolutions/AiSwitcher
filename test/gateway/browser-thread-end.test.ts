import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { stableChatId } from "../../src/browser/chat-id.ts";
import type { CallRequest, CallResult } from "../../src/browser/protocol.ts";
import type { BrowserBinding } from "../../src/browser/types.ts";
import { createCallRoutes, type CallHub } from "../../src/gateway/browser/routing.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";

function setupRoutes(opts: {
  bindings: BrowserBinding[];
  poolMembers?: Record<string, string[]>;
  reply?: (browser: string, req: CallRequest) => CallResult;
}) {
  const store = new MemoryGatewayStore();
  const calls: Array<{ browser: string; req: CallRequest }> = [];
  const metricCalls: Array<{ tool: string; outcome: string }> = [];
  const hub: CallHub = {
    connected: () => opts.bindings,
    call: async (browser, req) => {
      calls.push({ browser, req });
      return (
        opts.reply?.(browser, req) ?? {
          id: req.id,
          ok: true,
          content: [{ type: "text", text: JSON.stringify({ sessionsEnded: 2 }) }],
        }
      );
    },
    abort: () => {},
    revoke: () => {},
    extensionVersion: () => "1.0.0",
  };
  const app = new Hono();
  app.route(
    "/browser",
    createCallRoutes({
      store,
      hub,
      now: () => new Date(),
      browserPoolMembers: async (pool) => opts.poolMembers?.[pool] ?? [],
      metrics: {
        request() {},
        authFailure() {},
        rejection() {},
        failover() {},
        failOpen() {},
        browserCall(tool, outcome) {
          metricCalls.push({ tool, outcome });
        },
        browserMcpRequest() {},
        browserPairing() {},
        chatSession() {},
        chatTurn() {},
        chatError() {},
        chatPodStart() {},
      },
    }),
  );
  const mintAgent = async (identity: string, provider?: string) => {
    const tok = generateToken();
    await store.addAgentToken({
      ...(provider !== undefined ? { provider } : {}),
      identity,
      prefix: tok.prefix,
      hash: tok.hash,
      createdAt: "2026-12-08T00:00:00.000Z",
    });
    return tok.token;
  };
  return { app, calls, metricCalls, mintAgent };
}

const idBinding = (name: string, identity: string): BrowserBinding => ({
  name,
  target: { kind: "identity", identity },
  profileLabel: name,
  state: "active",
  createdAt: "2026-12-08T00:00:00.000Z",
});

const poolBinding = (name: string, pool: string): BrowserBinding => ({
  name,
  target: { kind: "pool", pool },
  profileLabel: name,
  state: "active",
  createdAt: "2026-12-08T00:00:00.000Z",
});

describe("DELETE /browser/threads/:thread", () => {
  test("returns 401 when unauthorised", async () => {
    const { app } = setupRoutes({ bindings: [idBinding("chrome-a", "alice")] });
    const res = await app.request("/browser/threads/thread-1", { method: "DELETE" });
    expect(res.status).toBe(401);
  });

  test("returns 400 for invalid scope", async () => {
    const { app, mintAgent } = setupRoutes({ bindings: [idBinding("chrome-a", "alice")] });
    const tok = await mintAgent("alice");
    const res = await app.request("/browser/threads/thread-1?scope=invalid", {
      method: "DELETE",
      headers: { authorization: `Bearer ${tok}` },
    });
    expect(res.status).toBe(400);
  });

  test("returns 403 when targeting a connected browser owned by another identity", async () => {
    const { app, calls, mintAgent } = setupRoutes({
      bindings: [idBinding("chrome-a", "alice"), idBinding("chrome-b", "bob")],
    });
    const tok = await mintAgent("alice");
    const res = await app.request("/browser/threads/thread-1?browser=chrome-b", {
      method: "DELETE",
      headers: { authorization: `Bearer ${tok}` },
    });
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  test("hashes long %-encoded thread ids via stableChatId and sums sessionsEnded across browsers", async () => {
    const rawThread =
      "thread:delegated-task:command%3Amcp%3A1297b160-1012-4b41-a5e6-554bbe1be9c0%3Adelegate-task%3A6830f3ac-406f-4a9e-aa6a-6a4a1c4e89a4";
    const expectedHash = stableChatId({ T3CODE_THREAD_ID: rawThread })!;
    expect(expectedHash.startsWith("t3h:")).toBe(true);

    const { app, calls, metricCalls, mintAgent } = setupRoutes({
      bindings: [idBinding("chrome-a", "alice"), idBinding("chrome-b", "alice")],
      reply: (browser, req) => ({
        id: req.id,
        ok: true,
        content: [{ type: "text", text: JSON.stringify({ sessionsEnded: browser === "chrome-a" ? 2 : 3 }) }],
      }),
    });
    const tok = await mintAgent("alice");
    const res = await app.request(`/browser/threads/${encodeURIComponent(rawThread)}?scope=root`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${tok}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      thread: expectedHash,
      scope: "root",
      browsers: 2,
      sessionsEnded: 5,
    });
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.req.tool).toBe("thread_end");
      expect(c.req.args).toEqual({ thread: expectedHash, scope: "root" });
      expect(c.req.session.identity).toBe("alice");
    }
    expect(metricCalls).toEqual([
      { tool: "thread_end", outcome: "ok" },
      { tool: "thread_end", outcome: "ok" },
    ]);
  });

  test("forwards pool:<name> identity for pool bindings", async () => {
    const { app, calls, mintAgent } = setupRoutes({
      bindings: [poolBinding("chrome-pool", "main-pool")],
      poolMembers: { "main-pool": ["alice"] },
    });
    const tok = await mintAgent("alice");
    const res = await app.request("/browser/threads/t-42", {
      method: "DELETE",
      headers: { authorization: `Bearer ${tok}` },
    });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.req.session.identity).toBe("pool:main-pool");
    expect(calls[0]!.req.args).toEqual({ thread: "t-42", scope: "thread" });
  });

  test("returns 502 and records failure metrics when a browser rejects or times out", async () => {
    const { app, metricCalls, mintAgent } = setupRoutes({
      bindings: [idBinding("chrome-ok", "alice"), idBinding("chrome-old", "alice"), idBinding("chrome-down", "alice")],
      reply: (browser, req) => {
        if (browser === "chrome-old") return { id: req.id, ok: false, error: "bad_args", message: "Unknown tool thread_end" };
        if (browser === "chrome-down") throw new Error("timeout");
        return { id: req.id, ok: true, content: [{ type: "text", text: JSON.stringify({ sessionsEnded: 1 }) }] };
      },
    });
    const tok = await mintAgent("alice");
    const res = await app.request("/browser/threads/t-99", {
      method: "DELETE",
      headers: { authorization: `Bearer ${tok}` },
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as {
      ok: boolean;
      sessionsEnded: number;
      failed: Array<{ browser: string; error: string }>;
    };
    expect(body.ok).toBe(false);
    expect(body.sessionsEnded).toBe(1);
    expect(body.failed.map((f) => `${f.browser}:${f.error}`)).toEqual(["chrome-old:bad_args", "chrome-down:timeout"]);
    expect(metricCalls).toEqual([
      { tool: "thread_end", outcome: "ok" },
      { tool: "thread_end", outcome: "bad_args" },
      { tool: "thread_end", outcome: "timeout" },
    ]);
  });
});
