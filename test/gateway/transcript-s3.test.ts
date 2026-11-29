import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { S3ObjectStore } from "../../src/gateway/transcripts/object-store.ts";

/** A minimal in-memory S3 over HTTP (path style): PUT, GET and HEAD of one object. It checks that a SigV4 header is sent. */
const objects = new Map<string, Uint8Array>();
const seen: { method: string; path: string; signed: boolean }[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      seen.push({ method: req.method, path, signed: (req.headers.get("authorization") ?? "").startsWith("AWS4-HMAC-SHA256") });
      if (req.method === "PUT") {
        objects.set(path, new Uint8Array(await req.arrayBuffer()));
        return new Response(null, { status: 200, headers: { etag: '"x"' } });
      }
      const o = objects.get(path);
      if (!o) return new Response('<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>', { status: 404, headers: { "content-type": "application/xml" } });
      if (req.method === "HEAD") return new Response(null, { status: 200, headers: { "content-length": String(o.byteLength) } });
      return new Response(o, { status: 200 });
    },
  });
});

afterAll(() => server.stop(true));

describe("S3ObjectStore", () => {
  const make = () =>
    new S3ObjectStore({ endpoint: `http://127.0.0.1:${server.port}`, bucket: "ais-agent-transcripts", region: "auto", accessKeyId: "SYNTHETIC_FIXTURE_id", secretAccessKey: "SYNTHETIC_FIXTURE_key" }, 5000);

  test("writes, checks and reads an object with a signed request", async () => {
    const store = make();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    expect(await store.exists("claude/a/p/s/0-4.jsonl.gz")).toBe(false);
    await store.put("claude/a/p/s/0-4.jsonl.gz", bytes);
    expect(await store.exists("claude/a/p/s/0-4.jsonl.gz")).toBe(true);
    expect([...(await store.get("claude/a/p/s/0-4.jsonl.gz"))!]).toEqual([1, 2, 3, 4]);
    expect(objects.has("/ais-agent-transcripts/claude/a/p/s/0-4.jsonl.gz")).toBe(true);
    expect(seen.every((r) => r.signed)).toBe(true);
  });

  test("a missing object reads as undefined", async () => {
    expect(await make().get("nothing/here")).toBeUndefined();
  });

  test("a store that does not answer is an error that names no endpoint", async () => {
    const dead = new S3ObjectStore({ endpoint: "http://127.0.0.1:1", bucket: "b", region: "auto", accessKeyId: "SYNTHETIC_FIXTURE_id", secretAccessKey: "SYNTHETIC_FIXTURE_key" }, 2000);
    const err = await dead.exists("k").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).not.toContain("127.0.0.1");
    expect((err as Error).name).toBe("ObjectStoreError");
  });
});
