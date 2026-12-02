import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { appConsumer, consumerOf } from "../../src/gateway/types.ts";

describe("consumerOf", () => {
  test("drops the first -<provider> part and all that follows", () => {
    expect(consumerOf("agents-claude", "claude")).toBe("agents");
    expect(consumerOf("agents-codex", "codex")).toBe("agents");
    expect(consumerOf("agents-gemini", "gemini")).toBe("agents");
    expect(consumerOf("t3-claude-synthetic-id", "claude")).toBe("t3");
    expect(consumerOf("t3-codex-claude", "codex")).toBe("t3");
  });
  test("a name with no provider part is its own consumer", () => {
    expect(consumerOf("solo", "claude")).toBe("solo");
    expect(consumerOf("claude-pool", "claude")).toBe("claude-pool");
    expect(consumerOf("x-claudette", "claude")).toBe("x-claudette");
  });
  test("skips a lookalike part and finds the real one", () => {
    expect(consumerOf("x-claudette-claude", "claude")).toBe("x-claudette");
  });
  test("repeated provider, double hyphen and a leading part (parity with the SQL backfill)", () => {
    expect(consumerOf("a-claude-claude", "claude")).toBe("a");
    expect(consumerOf("a--claude", "claude")).toBe("a-");
    expect(consumerOf("-claude-claude", "claude")).toBe("-claude");
    expect(consumerOf("-claude", "claude")).toBe("-claude");
    expect(consumerOf("-claude-x", "claude")).toBe("-claude-x");
  });
  test("never returns an empty string", () => {
    for (const n of ["-claude", "claude", "a", "a-claude"]) expect(consumerOf(n, "claude").length).toBeGreaterThan(0);
  });
  test("appConsumer prefers the stored value and falls back to the derived one", () => {
    expect(appConsumer({ name: "agents-claude", provider: "claude" })).toBe("agents");
    expect(appConsumer({ name: "agents-claude", provider: "claude", consumer: "team" })).toBe("team");
    expect(appConsumer({ name: "agents-claude", provider: "claude", consumer: "" })).toBe("agents");
  });
});

describe("ais_gateway_app_info", () => {
  test("renders one series per active app and drops removed or revoked ones", () => {
    const m = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    m.setApps([
      { name: "agents-claude", consumer: "agents", provider: "claude", state: "active", target: { kind: "pool" } },
      { name: "t3-codex-synthetic-id", consumer: "t3", provider: "codex", state: "active", target: { kind: "pin" } },
      { name: "old-claude", consumer: "old", provider: "claude", state: "revoked", target: { kind: "pool" } },
    ]);
    const out = m.render();
    expect(out).toContain("# TYPE ais_gateway_app_info gauge");
    expect(out).toContain('ais_gateway_app_info{app="agents-claude",consumer="agents",provider="claude",target="pool"} 1');
    expect(out).toContain('ais_gateway_app_info{app="t3-codex-synthetic-id",consumer="t3",provider="codex",target="pin"} 1');
    expect(out).not.toContain('app="old-claude"');
    expect(out).not.toContain("synthetic-id\",consumer=\"t3\",provider=\"codex\",target=\"synthetic");
    m.setApps([{ name: "agents-claude", consumer: "agents", provider: "claude", state: "active", target: { kind: "pool" } }]);
    expect(m.render()).not.toContain('app="t3-codex-synthetic-id"');
  });
});

const ADMIN = "adm-test-value-0001-0123456789abcdef";
let store: CachedGatewayStore;
let app: ReturnType<typeof createAdminApp>;
const body = { owner: "o", namespace: "ns", provider: "claude", style: "anthropic", target: { kind: "pool" } };
const call = (path: string, init: RequestInit = {}) =>
  app.request(`http://admin.test${path}`, { ...init, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json", ...(init.headers as Record<string, string>) } });
const put = (name: string, over: object = {}, headers: Record<string, string> = {}) => call(`/apps/${name}`, { method: "PUT", headers, body: JSON.stringify({ ...body, ...over }) });

beforeEach(async () => {
  store = new CachedGatewayStore(new MemoryGatewayStore());
  await store.warm();
  app = createAdminApp({ store, adminToken: ADMIN, now: () => new Date("2026-11-02T10:00:00.000Z") });
});
afterEach(() => store.stop());

describe("admin consumer field", () => {
  test("GET /apps returns the derived consumer for a row with none", async () => {
    expect((await put("agents-claude")).status).toBe(201);
    const list = (await (await call("/apps")).json()) as { apps: { name: string; consumer: string }[] };
    expect(list.apps.find((a) => a.name === "agents-claude")?.consumer).toBe("agents");
  });
  test("PUT stores a valid consumer, also on the create-only path", async () => {
    const res = await put("zz-claude", { consumer: "team-a" }, { "if-none-match": "*" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { consumer: string }).consumer).toBe("team-a");
    expect((await store.getApp("zz-claude"))?.consumer).toBe("team-a");
  });
  test("a later PUT without consumer keeps the stored one", async () => {
    await put("zz-claude", { consumer: "team-a" });
    await put("zz-claude", { dailyTokens: 5 });
    expect((await store.getApp("zz-claude"))?.consumer).toBe("team-a");
  });
  test("refuses an invalid consumer", async () => {
    for (const bad of ["", "UPPER", "-lead", "a".repeat(65), "has space", 5]) expect((await put("zz-claude", { consumer: bad })).status).toBe(400);
    expect((await put("zz-claude", { consumer: "a".repeat(64) })).status).toBe(201);
  });
  test("GET /usage rows carry the consumer", async () => {
    await put("agents-claude");
    const usage = (await (await call("/usage")).json()) as { usage: { app: string; consumer: string }[] };
    expect(usage.usage[0]).toMatchObject({ app: "agents-claude", consumer: "agents" });
  });
});
