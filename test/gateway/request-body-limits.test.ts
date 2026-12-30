import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createGatewayApp, REPLAY_LIMIT_BYTES, UNLIMITED_REQUEST_BODY_BYTES } from "../../src/gateway/app.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";

describe("gateway HTTP request body and idle timeout limits (mo-n8am29)", () => {
  test("UNLIMITED_REQUEST_BODY_BYTES allows streaming bodies larger than Bun's 128 MiB default", async () => {
    expect(UNLIMITED_REQUEST_BODY_BYTES).toBe(Number.MAX_SAFE_INTEGER);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      maxRequestBodySize: UNLIMITED_REQUEST_BODY_BYTES,
      idleTimeout: 0,
      async fetch(req) {
        let total = 0;
        if (req.body) {
          for await (const chunk of req.body) total += chunk.byteLength;
        }
        return new Response(String(total));
      },
    });
    try {
      const target = 130 * 1024 * 1024;
      const chunk = new Uint8Array(1024 * 1024);
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= target) {
            controller.close();
            return;
          }
          sent += chunk.byteLength;
          controller.enqueue(chunk);
        },
      });
      const res = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit);
      expect(res.status).toBe(200);
      expect(Number(await res.text())).toBe(target);
    } finally {
      server.stop(true);
    }
  });

  test("gateway app streams a >REPLAY_LIMIT_BYTES Bedrock request straight through prepareStream without 413", async () => {
    const store = new MemoryGatewayStore();
    const { token, prefix, hash } = generateToken();
    await store.createApp({
      name: "bedrock-stream",
      owner: "test",
      namespace: "test",
      state: "active",
      provider: "bedrock",
      style: "openai",
      target: { kind: "pin", identity: "id1" },
      createdAt: new Date("2026-12-30T00:00:00Z").toISOString(),
    });
    await store.addToken({
      app: "bedrock-stream",
      prefix,
      hash,
      createdAt: new Date("2026-12-30T00:00:00Z").toISOString(),
    });
    let upstreamUrl = "";
    let upstreamBytes = 0;
    const app = createGatewayApp({
      store,
      now: () => new Date("2026-12-30T00:00:00Z"),
      creds: {
        get: async () => ({ identity: "id1", accessToken: "SYNTHETIC_FIXTURE-bedrock-key", region: "us-west-2" }),
        refreshAfter401: async () => {
          throw new Error("not refreshable");
        },
      },
      fetch: (async (url: string | Request | URL, init?: RequestInit) => {
        upstreamUrl = String(url);
        const b = init?.body;
        if (b instanceof ReadableStream) {
          for await (const chunk of b) upstreamBytes += (chunk as Uint8Array).byteLength;
        } else if (b instanceof Uint8Array) {
          upstreamBytes = b.byteLength;
        }
        return Response.json({ id: "resp_1", model: "openai.gpt-oss-120b", usage: { input_tokens: 1, output_tokens: 1 } });
      }) as typeof fetch,
      ledger: { push: () => {} } as never,
      usageFor: async () => undefined,
      poolMembers: async () => [],
      metrics: { request: () => {}, rejection: () => {}, failOpen: () => {}, bodyBudgetWait: () => {} } as never,
    });

    const target = REPLAY_LIMIT_BYTES + 1024 * 1024;
    const prefixChunk = new TextEncoder().encode('{"model":"openai.gpt-oss-120b","input":"');
    const padChunk = new Uint8Array(1024 * 1024).fill(97);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 0) {
          sent += prefixChunk.byteLength;
          controller.enqueue(prefixChunk);
          return;
        }
        const remaining = target - sent;
        if (remaining <= 0) {
          controller.close();
          return;
        }
        const next = remaining >= padChunk.byteLength ? padChunk : padChunk.subarray(0, remaining);
        sent += next.byteLength;
        controller.enqueue(next);
      },
    });
    const res = await app.request("http://gw.test/bedrock-stream/v1/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "content-length": String(target),
      },
      body,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(200);
    expect(upstreamUrl).toBe("https://bedrock-mantle.us-west-2.api.aws/v1/responses");
    expect(upstreamBytes).toBe(target);
  });

  test("all gateway inference listeners disable Bun's 128 MiB body cap and 255 s idle timeout", async () => {
    const root = join(import.meta.dir, "..", "..", "src", "gateway");
    for (const file of ["serve.ts", "local.ts", "usage-proxy.ts"]) {
      const src = await readFile(join(root, file), "utf8");
      expect(src).toContain("maxRequestBodySize: UNLIMITED_REQUEST_BODY_BYTES");
      expect(src).toContain("idleTimeout: 0");
      expect(src).not.toContain("idleTimeout: 255");
    }
  });
});
