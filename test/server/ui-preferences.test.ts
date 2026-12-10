import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type ConsoleAppDeps } from "../../src/server/app.ts";

const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
const headers = { Host: "127.0.0.1:47129" };
const mutate = { ...headers, "X-AIS-Console": "1", "content-type": "application/json" };
const appWith = (extra: Partial<ConsoleAppDeps>) => createApp({ ...base, ...extra });

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});
const localFile = async () => (dir = await mkdtemp(join(tmpdir(), "ais-prefs-")), join(dir, "config", "ui-preferences.json"));
const patch = (app: ReturnType<typeof appWith>, body: unknown, h: Record<string, string> = mutate) =>
  app.request("/api/preferences/filters", { method: "PATCH", headers: h, body: JSON.stringify(body) });

describe("console /api/preferences/filters, local mode", () => {
  test("GET answers empty pages without a file", async () => {
    const app = appWith({ uiPreferences: { file: await localFile(), adminConfig: async () => undefined } });
    const res = await app.request("/api/preferences/filters", { headers });
    expect(await res.json()).toEqual({ pages: {} });
  });

  test("PATCH needs X-AIS-Console and merges into the file", async () => {
    const file = await localFile();
    const app = appWith({ uiPreferences: { file, adminConfig: async () => undefined } });
    expect((await patch(app, { page: "usage", filters: { g: "month" } }, { ...headers, "content-type": "application/json" })).status).toBe(403);
    expect((await patch(app, { page: "usage", filters: { g: "month", metric: "cost" } })).status).toBe(200);
    const res = await patch(app, { page: "usage", filters: { metric: "tokens" } });
    expect(await res.json()).toEqual({ pages: { usage: { g: "month", metric: "tokens" } } });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ pages: { usage: { g: "month", metric: "tokens" } } });
    expect(await (await app.request("/api/preferences/filters", { headers })).json()).toEqual({ pages: { usage: { g: "month", metric: "tokens" } } });
  });

  test("PATCH rejects invalid bodies", async () => {
    const app = appWith({ uiPreferences: { file: await localFile(), adminConfig: async () => undefined } });
    expect((await patch(app, { page: "Bad Page", filters: {} })).status).toBe(400);
    expect((await patch(app, { page: "usage", filters: { k: [1] } })).status).toBe(400);
  });
});

describe("console /api/preferences/filters, gateway mode", () => {
  const admin = { url: "http://admin.example.com", token: "adm-SYNTHETIC_FIXTURE" };

  test("GET and PATCH proxy to /ui-preferences with the admin bearer", async () => {
    const calls: { url: string; method: string; auth: string | null; body: string | null }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? "GET", auth: new Headers(init.headers).get("authorization"), body: typeof init.body === "string" ? init.body : null });
      return Response.json({ pages: { usage: { g: "month" } } });
    }) as unknown as typeof fetch;
    const app = appWith({ uiPreferences: { adminConfig: async () => admin, fetch: f } });
    expect(await (await app.request("/api/preferences/filters", { headers })).json()).toEqual({ pages: { usage: { g: "month" } } });
    expect((await patch(app, { page: "usage", filters: { g: "month" } })).status).toBe(200);
    expect(calls.map((c) => [c.method, c.url, c.auth])).toEqual([
      ["GET", "http://admin.example.com/ui-preferences", "Bearer adm-SYNTHETIC_FIXTURE"],
      ["PATCH", "http://admin.example.com/ui-preferences", "Bearer adm-SYNTHETIC_FIXTURE"],
    ]);
    expect(JSON.parse(calls[1]?.body ?? "")).toEqual({ page: "usage", filters: { g: "month" } });
  });

  test("GET fails open to empty pages, PATCH reports a gateway failure", async () => {
    const down = (async () => { throw new TypeError("down"); }) as unknown as typeof fetch;
    const app = appWith({ uiPreferences: { adminConfig: async () => admin, fetch: down } });
    expect(await (await app.request("/api/preferences/filters", { headers })).json()).toEqual({ pages: {} });
    expect((await patch(app, { page: "usage", filters: { g: "month" } })).status).toBe(502);
  });
});
