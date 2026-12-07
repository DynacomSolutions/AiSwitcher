import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { CONSUMER_PROVIDER_NAMES, appConsumer, consumerOf } from "../../src/gateway/types.ts";

describe("consumerOf", () => {
  test("drops the first -<provider> part and all that follows", () => {
    expect(consumerOf("agents-claude")).toBe("agents");
    expect(consumerOf("agents-codex")).toBe("agents");
    expect(consumerOf("agents-gemini")).toBe("agents");
    expect(consumerOf("t3-claude-synthetic-id")).toBe("t3");
    expect(consumerOf("t3-codex-claude")).toBe("t3");
  });
  test("a name with no provider part is its own consumer", () => {
    expect(consumerOf("solo")).toBe("solo");
    expect(consumerOf("claude-pool")).toBe("claude-pool");
    expect(consumerOf("x-claudette")).toBe("x-claudette");
  });
  test("skips a lookalike part and finds the real one", () => {
    expect(consumerOf("x-claudette-claude")).toBe("x-claudette");
  });
  test("repeated provider, double hyphen and a leading part (parity with the SQL backfill)", () => {
    expect(consumerOf("a-claude-claude")).toBe("a");
    expect(consumerOf("a--claude")).toBe("a-");
    expect(consumerOf("-claude-claude")).toBe("-claude");
    expect(consumerOf("-claude")).toBe("-claude");
    expect(consumerOf("-claude-x")).toBe("-claude-x");
  });
  test("a provider part with digits ends the app part", () => {
    expect(consumerOf("e2e-claude2")).toBe("e2e");
    for (const p of ["codex2", "grok2", "kimi2", "opencode2", "ali2", "claude10", "zai3", "gemini2"]) expect(consumerOf(`headlamp-agent-${p}`)).toBe("headlamp-agent");
    expect(consumerOf("x-claude2-b")).toBe("x");
    expect(consumerOf("x-claude2b")).toBe("x-claude2b");
  });
  test("another provider name before the key's own ends the app part", () => {
    expect(consumerOf("t3-claude-kimi-synthetic-id")).toBe("t3");
    expect(consumerOf("t3-codex-opencode")).toBe("t3");
    expect(consumerOf("t3-opencode-synthetic-id")).toBe("t3");
    expect(consumerOf("t3-ali-synthetic-id")).toBe("t3");
  });
  test("never returns an empty string", () => {
    for (const n of ["-claude", "claude", "a", "a-claude"]) expect(consumerOf(n).length).toBeGreaterThan(0);
  });
  test("the newest consumer migration lists the same provider names as consumerOf", () => {
    // 0030 froze the list of its day; each later provider adds a migration that regroups with the full list. The newest one must match.
    const sqlText = readFileSync(new URL("../../src/gateway/migrations/0050_app_consumer_grokbuild.sql", import.meta.url), "utf8");
    const lists = [...sqlText.matchAll(/-\(\?:([a-z|]+)\)\[0-9\]\*/g)].map((m) => m[1]!.split("|").sort());
    // SET and IS DISTINCT use the new list; the WHERE equality uses the list that 0035 wrote.
    expect(lists.length).toBe(3);
    expect(lists[0]).toEqual([...CONSUMER_PROVIDER_NAMES].sort());
    expect(lists[2]).toEqual([...CONSUMER_PROVIDER_NAMES].sort());
    expect(lists[1]).toEqual([...CONSUMER_PROVIDER_NAMES].filter((n) => n !== "grokbuild").sort());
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
  test("GET /apps carries defaultConsumer and no pool name (the admin cannot know it)", async () => {
    await put("e2e-claude2");
    await put("t3-claude-kimi-synthetic-id", { provider: "kimi", style: "anthropic", target: { kind: "pin", identity: "synthetic-id" } });
    const list = (await (await call("/apps")).json()) as { apps: { name: string; defaultConsumer: string; pool?: string }[] };
    expect(list.apps.find((a) => a.name === "e2e-claude2")).toMatchObject({ defaultConsumer: "e2e" });
    const pin = list.apps.find((a) => a.name === "t3-claude-kimi-synthetic-id")!;
    expect(pin.defaultConsumer).toBe("t3");
    expect("pool" in pin).toBe(false);
    expect("pool" in list.apps[0]!).toBe(false);
  });
  test("defaultConsumer ignores a stored consumer", async () => {
    await put("agents-claude", { consumer: "team-a" });
    const list = (await (await call("/apps")).json()) as { apps: { consumer: string; defaultConsumer: string }[] };
    expect(list.apps[0]).toMatchObject({ consumer: "team-a", defaultConsumer: "agents" });
  });
  test("GET /usage rows carry the consumer", async () => {
    await put("agents-claude");
    const usage = (await (await call("/usage")).json()) as { usage: { app: string; consumer: string }[] };
    expect(usage.usage[0]).toMatchObject({ app: "agents-claude", consumer: "agents" });
  });
});
