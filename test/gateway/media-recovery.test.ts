import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { rejectedUpload } from "../../src/gateway/media-recovery.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";

const NOW = new Date("2026-11-18T05:00:00.000Z");
const enc = new TextEncoder();
const dec = new TextDecoder();

/** Bytes of an upload the stub provider stores but marks as failed, as Kimi does for some images. */
const REJECT_MARK = "SYNTHETIC_FIXTURE_REJECTED_IMAGE";
const INVALID = { error: { message: "Invalid request Error", type: "invalid_request_error" } };
const NOT_FOUND = { error: { message: "The requested resource was not found", type: "resource_not_found_error" } };

interface Seen {
  method: string;
  path: string;
  body: string;
}

class StubKimi {
  readonly files = new Map<string, "ready" | "error">();
  readonly seen: Seen[] = [];
  private n = 0;
  readonly server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => this.handle(req) });

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
  }

  private async handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const body = dec.decode(await req.arrayBuffer());
    this.seen.push({ method: req.method, path, body });
    if (req.method === "POST" && path === "/coding/v1/files") {
      const id = `file_synthetic${++this.n}`;
      const status = body.includes(REJECT_MARK) ? "error" : "ready";
      this.files.set(id, status);
      return this.json({ id, object: "file", purpose: "image", status, status_details: status === "error" ? "image moderation unavailable" : "" });
    }
    if (req.method === "POST" && path === "/coding/v1/chat/completions") {
      const named = [...body.matchAll(/ms:\/\/([A-Za-z0-9._-]+)/g)].map((m) => m[1] as string);
      if (named.some((id) => !this.files.has(id))) return this.json(NOT_FOUND, 404);
      if (named.some((id) => this.files.get(id) === "error")) return this.json(INVALID, 400);
      if (body.includes("SYNTHETIC_FIXTURE_OTHER_400")) return this.json({ error: { message: "role must be one of 'system', 'user', 'assistant', 'tool'", type: "invalid_request_error" } }, 400);
      return this.json({ id: "chatcmpl-synthetic", choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
    }
    return this.json(NOT_FOUND, 404);
  }

  chats(): Seen[] {
    return this.seen.filter((s) => s.path.endsWith("/chat/completions"));
  }
  lookups(): Seen[] {
    return this.seen.filter((s) => s.method === "GET");
  }
}

let kimi: StubKimi;
let store: MemoryGatewayStore;
let ledger: LedgerBuffer;
let written: UsageRow[];
let logs: string[];
let deps: GatewayDeps;
let token: string;
let gateway: ReturnType<typeof createGatewayApp>;

const app = (over: Partial<GatewayApp> = {}): GatewayApp => ({
  name: "k",
  owner: "o",
  namespace: "agents", consumer: "agents",
  provider: "kimi",
  style: "anthropic",
  target: { kind: "pin", identity: "id1" },
  state: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
  ...over,
});

async function addApp(a: GatewayApp): Promise<string> {
  await store.putApp(a);
  const t = generateToken();
  await store.addToken({ app: a.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  return t.token;
}

beforeEach(async () => {
  kimi = new StubKimi();
  written = [];
  logs = [];
  store = new (class extends MemoryGatewayStore {
    override async appendUsage(rows: UsageRow[]): Promise<void> {
      written.push(...rows);
      await super.appendUsage(rows);
    }
  })();
  ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
  deps = {
    sleep: async () => {},
    store,
    ledger,
    creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}` }), refreshAfter401: async () => ({ identity: "id1", accessToken: "fresh" }) } as unknown as GatewayDeps["creds"],
    usageFor: async () => undefined,
    poolMembers: async () => ["id1"],
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return fetch(`http://127.0.0.1:${kimi.server.port}${u.pathname}${u.search}`, init);
    }) as typeof fetch,
    now: () => NOW,
    metrics: noopMetrics,
    log: (line) => logs.push(line),
  };
  token = await addApp(app());
  gateway = createGatewayApp(deps);
});

afterEach(async () => {
  await kimi.server.stop(true);
  await ledger.close();
});

async function call(path: string, init: RequestInit = {}, on = gateway): Promise<{ status: number; headers: Headers; text: string }> {
  const res = await on.request(`http://gw.test${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "user-agent": "kimi-code-cli/0.26.0", ...(init.headers as Record<string, string>) } });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

const upload = (bytes: string) => {
  const form = new FormData();
  form.set("purpose", "image");
  form.set("file", new File([bytes], "synthetic.png", { type: "image/png" }));
  return call("/k/v1/files", { method: "POST", body: form, headers: { "x-session-id": "SYNTHETIC_FIXTURE-upload-session" } });
};

const image = (id: string) => ({ type: "image_url", image_url: { url: `ms://${id}`, id } });
const conversation = (ids: string[], extra = "") =>
  JSON.stringify({
    model: "k3",
    stream: false,
    messages: [
      { role: "user", content: `look at these${extra}` },
      { role: "assistant", content: "", tool_calls: ids.map((_, i) => ({ id: `call_${i}`, type: "function", function: { name: "ReadMediaFile", arguments: "{}" } })) },
      ...ids.map((id, i) => ({ role: "tool", tool_call_id: `call_${i}`, content: [{ type: "text", text: "<image>" }, image(id), { type: "text", text: "</image>" }] })),
      { role: "user", content: [{ type: "text", text: "and now?" }] },
    ],
  });
const chat = (body: string, on = gateway) => call("/k/v1/chat/completions", { method: "POST", body, headers: { "content-type": "application/json" } }, on);
const events = (event: string): Array<Record<string, unknown>> => logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === event);
const rows = async (): Promise<UsageRow[]> => {
  await ledger.flush();
  return written;
};

describe("upload rejection", () => {
  test("rejectedUpload reads only a failed file object", () => {
    expect(rejectedUpload(enc.encode(JSON.stringify({ id: "file_1", status: "error", status_details: "parsing failed" })))).toEqual({ id: "file_1", details: "parsing failed" });
    expect(rejectedUpload(enc.encode(JSON.stringify({ id: "file_1", status: "error", status_details: "" })))).toEqual({ id: "file_1", details: "file processing failed" });
    expect(rejectedUpload(enc.encode(JSON.stringify({ id: "file_1", status: "ready" })))).toBeUndefined();
    expect(rejectedUpload(enc.encode("<html>"))).toBeUndefined();
  });

  test("an upload the provider marked as failed is answered as an error, so the client keeps no file id", async () => {
    const res = await upload(REJECT_MARK);
    expect(res.status).toBe(422);
    expect(JSON.parse(res.text)).toMatchObject({ error: { type: "invalid_request_error", message: "AIS gateway: upload rejected by provider: image moderation unavailable" } });
    expect(res.text).not.toContain("file_synthetic");
    expect(await rows()).toEqual([]);
    expect(events("request")[0]).toMatchObject({ kind: "meta", status: "upstream_error", http: 422, reason: "upload_rejected", upstream: { type: "file_status_error", message: "image moderation unavailable" } });
  });

  test("a usable upload passes through unchanged", async () => {
    const res = await upload("SYNTHETIC_FIXTURE fine image bytes");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toMatchObject({ id: "file_synthetic1", status: "ready" });
    expect(await rows()).toEqual([]);
    expect(events("request")[0]).toMatchObject({ kind: "meta", status: "ok", http: 200 });
  });
});

describe("Kimi chat requests with ms:// media pass through without body rewrite", () => {
  test("upstream 400 on a failed ms:// file passes through unchanged with no lookup or retry", async () => {
    kimi.files.set("file_bad", "error");
    kimi.files.set("file_good", "ready");
    const body = conversation(["file_good", "file_bad"]);
    const res = await chat(body);
    expect(res.status).toBe(400);
    expect(JSON.parse(res.text)).toEqual(INVALID);
    expect(res.headers.get("x-ais-gateway-media-removed")).toBeNull();
    expect(kimi.chats().length).toBe(1);
    expect(kimi.chats()[0]!.body).toBe(body);
    expect(kimi.lookups()).toEqual([]);
    expect(events("media_removed")).toEqual([]);
    expect(events("request")[0]).toMatchObject({ status: "upstream_error", http: 400, upstream: { type: "invalid_request_error", message: "Invalid request Error" } });
  });

  test("upstream 404 on a missing ms:// file passes through unchanged for pinned and pool apps", async () => {
    const body = conversation(["file_gone"]);
    const pinned = await chat(body);
    expect(pinned.status).toBe(404);
    expect(JSON.parse(pinned.text)).toEqual(NOT_FOUND);
    expect(kimi.chats().length).toBe(1);
    expect(kimi.chats()[0]!.body).toBe(body);
    expect(kimi.lookups()).toEqual([]);

    kimi.seen.length = 0;
    token = await addApp(app({ name: "kp", target: { kind: "pool" } }));
    const pooled = await call("/kp/v1/chat/completions", { method: "POST", body });
    expect(pooled.status).toBe(404);
    expect(JSON.parse(pooled.text)).toEqual(NOT_FOUND);
    expect(kimi.chats().length).toBe(1);
    expect(kimi.chats()[0]!.body).toBe(body);
    expect(kimi.lookups()).toEqual([]);
  });

  test("a failed upload does not rewrite later chat turns that name its ms:// id", async () => {
    await upload(REJECT_MARK);
    kimi.seen.length = 0;
    const body = conversation(["file_synthetic1"]);
    const res = await chat(body);
    expect(res.status).toBe(400);
    expect(JSON.parse(res.text)).toEqual(INVALID);
    expect(kimi.chats().length).toBe(1);
    expect(kimi.chats()[0]!.body).toBe(body);
  });
});
