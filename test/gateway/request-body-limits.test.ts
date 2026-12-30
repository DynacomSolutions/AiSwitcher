import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { UNLIMITED_REQUEST_BODY_BYTES } from "../../src/gateway/app.ts";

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
