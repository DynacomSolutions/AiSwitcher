import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createAdminApp } from "../../../src/gateway/admin.ts";
import { CachedGatewayStore } from "../../../src/gateway/cache-store.ts";
import { MemoryJobStore } from "../../../src/gateway/jobs/store.ts";
import { MemoryGatewayStore } from "../../../src/gateway/store.ts";

const ADMIN = "adm-test-value-0001-0123456789abcdef";
let store: CachedGatewayStore;
let jobs: MemoryJobStore;
let app: ReturnType<typeof createAdminApp>;
const call = (path: string, init: RequestInit & { token?: string | null } = {}) => {
  const { token = ADMIN, ...rest } = init;
  return app.request(`http://admin.test${path}`, { ...rest, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" } });
};
const registered = [{ name: "alpha", intervalMs: 60_000 }, { name: "beta", intervalMs: 600_000 }];

beforeEach(async () => {
  store = new CachedGatewayStore(new MemoryGatewayStore());
  await store.warm();
  jobs = new MemoryJobStore(() => 1_800_000_000_000);
  app = createAdminApp({ store, adminToken: ADMIN, now: () => new Date("2026-12-07T00:00:00.000Z"), jobs: () => ({ store: jobs, registered: () => registered }) });
});
afterEach(() => store.stop());

describe("GET /jobs and PUT /jobs/:name", () => {
  test("need the admin token; answer 404 when the gateway has no runner", async () => {
    expect((await call("/jobs", { token: null })).status).toBe(401);
    expect((await call("/jobs/alpha", { method: "PUT", token: "wrong", body: "{}" })).status).toBe(401);
    app = createAdminApp({ store, adminToken: ADMIN, now: () => new Date() });
    expect((await call("/jobs")).status).toBe(404);
    expect((await call("/jobs/alpha", { method: "PUT", body: JSON.stringify({ enabled: false }) })).status).toBe(404);
  });

  test("the list shows every registered job with the defaults (snapshot)", async () => {
    const res = await call("/jobs");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchInlineSnapshot(`
      {
        "jobs": [
          {
            "enabled": true,
            "intervalMs": 60000,
            "job": "alpha",
            "lastError": null,
            "lastOkAt": null,
            "lastStartAt": null,
            "mode": "on",
            "registered": true,
            "running": false,
            "state": {},
          },
          {
            "enabled": true,
            "intervalMs": 600000,
            "job": "beta",
            "lastError": null,
            "lastOkAt": null,
            "lastStartAt": null,
            "mode": "on",
            "registered": true,
            "running": false,
            "state": {},
          },
        ],
      }
    `);
  });

  test("PUT sets the switch and the list shows it (snapshot); an unregistered row is still listed", async () => {
    const res = await call("/jobs/beta", { method: "PUT", body: JSON.stringify({ enabled: false, mode: "observe" }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchInlineSnapshot(`
      {
        "enabled": false,
        "intervalMs": 600000,
        "job": "beta",
        "lastError": null,
        "lastOkAt": null,
        "lastStartAt": null,
        "mode": "observe",
        "registered": true,
        "running": false,
        "state": {},
      }
    `);
    await jobs.configure("gone", { enabled: false });
    const list = ((await (await call("/jobs")).json()) as { jobs: { job: string; registered: boolean; enabled: boolean }[] }).jobs;
    expect(list.map((j) => [j.job, j.registered, j.enabled])).toEqual([["alpha", true, true], ["beta", true, false], ["gone", false, false]]);
  });

  test("bad input answers 400 and an unknown job 404; nothing is written", async () => {
    const put = (name: string, body: string) => call(`/jobs/${name}`, { method: "PUT", body });
    expect((await put("alpha", "not json")).status).toBe(400);
    expect((await put("alpha", "[]")).status).toBe(400);
    expect((await put("alpha", "{}")).status).toBe(400);
    expect((await put("alpha", JSON.stringify({ mode: "fast" }))).status).toBe(400);
    expect((await put("alpha", JSON.stringify({ enabled: "no" }))).status).toBe(400);
    expect((await put("alpha", JSON.stringify({ enabled: true, state: {} }))).status).toBe(400);
    expect((await put("nope", JSON.stringify({ enabled: true }))).status).toBe(404);
    expect(await jobs.list()).toEqual([]);
  });
});
