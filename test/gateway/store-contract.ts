import { expect, test } from "bun:test";
import { AppRevokedError, type GatewayStore } from "../../src/gateway/store.ts";
import type { GatewayApp, UsageHistoryRow, UsageRow } from "../../src/gateway/types.ts";

const base: GatewayApp = {
  name: "a",
  owner: "o",
  namespace: "ns",
  provider: "codex",
  style: "openai",
  target: { kind: "pin", identity: "id1" },
  state: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
};

function row(app: string, ts: string, input: number, output: number): UsageRow {
  return {
    ts,
    app,
    provider: "codex",
    identity: "id1",
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    status: "ok",
    httpStatus: 200,
    latencyMs: 10,
    streamed: false,
  };
}

/** Behaviour every GatewayStore must share. makeStore must return an empty store. */
export function storeContract(makeStore: () => Promise<GatewayStore>): void {
  test("a stored consumer round trips and a row without one reads as absent", async () => {
    const s = await makeStore();
    expect(await s.createApp({ ...base, name: "grp-claude", consumer: "grp" })).toBe(true);
    expect((await s.getApp("grp-claude"))?.consumer).toBe("grp");
    expect((await s.listApps()).find((a) => a.name === "grp-claude")?.consumer).toBe("grp");
    await s.createApp({ ...base, name: "plain-claude" });
    expect((await s.getApp("plain-claude"))?.consumer).toBeUndefined();
  });

  test("apps put, get, list, overwrite and revoke", async () => {
    const s = await makeStore();
    expect(await s.getApp("a")).toBeUndefined();
    const full: GatewayApp = {
      ...base,
      target: { kind: "pool" },
      models: ["m1"],
      dailyTokens: 1000,
      reservePercent: 10,
      lastUsedAt: "2026-11-01T12:00:00.000Z",
    };
    await s.putApp(full);
    expect(await s.getApp("a")).toEqual(full);
    await s.putApp({ ...base, owner: "o2" });
    expect((await s.getApp("a"))?.owner).toBe("o2");
    expect(await s.listApps()).toHaveLength(1);
    await s.revokeApp("a");
    expect((await s.getApp("a"))?.state).toBe("revoked");
  });

  test("createApp inserts only when the name is free and never changes an existing app", async () => {
    const s = await makeStore();
    expect(await s.createApp(base)).toBe(true);
    // Two creators of one name: exactly one wins, the other changes nothing.
    expect(await s.createApp({ ...base, owner: "other", target: { kind: "pool" } })).toBe(false);
    expect(await s.getApp("a")).toEqual(base);
    // A revoked app keeps its name too.
    await s.revokeApp("a");
    expect(await s.createApp(base)).toBe(false);
    expect((await s.getApp("a"))?.state).toBe("revoked");
    const racers = await Promise.all([1, 2, 3].map((n) => s.createApp({ ...base, name: "b", owner: `o${n}` })));
    expect(racers.filter(Boolean)).toHaveLength(1);
  });

  test("tokens add and list per app", async () => {
    const s = await makeStore();
    await s.putApp(base);
    await s.putApp({ ...base, name: "b" });
    await s.addToken({ app: "a", prefix: "p1", hash: "h1", createdAt: "2026-11-01T00:00:00.000Z" });
    await s.addToken({ app: "b", prefix: "p2", hash: "h2", createdAt: "2026-11-01T00:00:00.000Z" });
    const toks = await s.tokensFor("a");
    expect(toks).toEqual([
      { app: "a", prefix: "p1", hash: "h1", createdAt: "2026-11-01T00:00:00.000Z" },
    ]);
  });

  test("expireTokens only touches the given app and unexpired tokens", async () => {
    const s = await makeStore();
    await s.putApp(base);
    await s.putApp({ ...base, name: "b" });
    await s.addToken({ app: "a", prefix: "p1", hash: "h1", createdAt: "2026-11-01T00:00:00.000Z" });
    await s.addToken({ app: "b", prefix: "p2", hash: "h2", createdAt: "2026-11-01T00:00:00.000Z" });
    await s.expireTokens("a", "2026-11-02T00:00:00.000Z");
    await s.expireTokens("a", "2026-12-01T00:00:00.000Z");
    expect((await s.tokensFor("a"))[0]?.expiresAt).toBe("2026-11-02T00:00:00.000Z");
    expect((await s.tokensFor("b"))[0]?.expiresAt).toBeUndefined();
  });

  test("capMarkedTokens and pruneMarkedTokens touch only marked tokens of the app", async () => {
    const s = await makeStore();
    await s.putApp(base);
    const at = "2026-11-02T00:00:00.000Z";
    await s.addToken({ app: "a", prefix: "zaaaaaaa", hash: "h1", createdAt: "2026-11-01T00:00:00.000Z" });
    await s.addToken({ app: "a", prefix: "zbbbbbbb", hash: "h2", createdAt: "2026-11-01T00:00:00.000Z", expiresAt: "2026-12-01T00:00:00.000Z" });
    await s.addToken({ app: "a", prefix: "zccccccc", hash: "h3", createdAt: "2026-11-01T00:00:00.000Z", expiresAt: "2026-11-01T12:00:00.000Z" });
    await s.addToken({ app: "a", prefix: "kddddddd", hash: "h4", createdAt: "2026-11-01T00:00:00.000Z" });
    await s.capMarkedTokens("a", "z", at);
    await s.pruneMarkedTokens("a", "z", at);
    const left = Object.fromEntries((await s.tokensFor("a")).map((t) => [t.prefix, t.expiresAt]));
    expect(left).toEqual({ zaaaaaaa: at, zbbbbbbb: at, kddddddd: undefined });
  });

  test("a revoked app is final: putApp and addToken throw and change nothing", async () => {
    const s = await makeStore();
    await s.putApp(base);
    await s.addToken({ app: "a", prefix: "p1", hash: "h1", createdAt: "2026-11-01T00:00:00.000Z" });
    await s.revokeApp("a");
    await expect(s.putApp({ ...base, owner: "o2", state: "active" })).rejects.toBeInstanceOf(AppRevokedError);
    expect((await s.getApp("a"))?.state).toBe("revoked");
    expect((await s.getApp("a"))?.owner).toBe("o");
    await expect(s.addToken({ app: "a", prefix: "p2", hash: "h2", createdAt: "2026-11-01T00:00:00.000Z" })).rejects.toBeInstanceOf(AppRevokedError);
    expect((await s.tokensFor("a")).map((t) => t.prefix)).toEqual(["p1"]);
  });

  test("addToken for an app that does not exist throws", async () => {
    const s = await makeStore();
    await expect(s.addToken({ app: "ghost", prefix: "p1", hash: "h1", createdAt: "2026-11-01T00:00:00.000Z" })).rejects.toBeInstanceOf(AppRevokedError);
    expect(await s.tokensFor("ghost")).toEqual([]);
  });

  test("revokeApp stops every token of that app now and leaves other apps alone", async () => {
    const s = await makeStore();
    await s.putApp(base);
    await s.putApp({ ...base, name: "b" });
    await s.addToken({ app: "a", prefix: "p1", hash: "h1", createdAt: "2026-11-01T00:00:00.000Z" });
    await s.addToken({ app: "a", prefix: "p2", hash: "h2", createdAt: "2026-11-01T00:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" });
    await s.addToken({ app: "a", prefix: "p3", hash: "h3", createdAt: "2026-11-01T00:00:00.000Z", expiresAt: "2026-11-02T00:00:00.000Z" });
    await s.addToken({ app: "b", prefix: "p4", hash: "h4", createdAt: "2026-11-01T00:00:00.000Z" });
    const before = Date.now();
    await s.revokeApp("a");
    const toks = await s.tokensFor("a");
    for (const t of toks.filter((x) => x.prefix !== "p3")) {
      expect(Date.parse(t.expiresAt!)).toBeGreaterThanOrEqual(before - 5000);
      expect(Date.parse(t.expiresAt!)).toBeLessThanOrEqual(Date.now() + 5000);
    }
    // A token that had already expired keeps its earlier expiry.
    expect(toks.find((t) => t.prefix === "p3")?.expiresAt).toBe("2026-11-02T00:00:00.000Z");
    expect((await s.tokensFor("b"))[0]?.expiresAt).toBeUndefined();
  });

  test("bumpSideCount counts per app and day and returns the running total", async () => {
    const s = await makeStore();
    expect(await s.bumpSideCount("a", "2026-11-02")).toBe(1);
    expect(await s.bumpSideCount("a", "2026-11-02")).toBe(2);
    expect(await s.bumpSideCount("b", "2026-11-02")).toBe(1);
    expect(await s.bumpSideCount("a", "2026-11-03")).toBe(1);
  });

  test("usageSince sums input, output and cache-write for the app since the cutoff", async () => {
    const s = await makeStore();
    await s.putApp(base);
    await s.putApp({ ...base, name: "b" });
    await s.appendUsage([
      row("a", "2026-11-01T00:00:00.000Z", 5, 5),
      row("a", "2026-11-02T01:00:00.000Z", 10, 20),
      row("b", "2026-11-02T01:00:00.000Z", 99, 99),
    ]);
    expect(await s.usageSince("a", new Date("2026-11-02T00:00:00.000Z"))).toBe(30);
    expect(await s.usageSince("a", new Date("2026-10-01T00:00:00.000Z"))).toBe(40);
    expect(await s.usageSince("nobody", new Date(0))).toBe(0);
    await s.appendUsage([{ ...row("a", "2026-11-02T02:00:00.000Z", 1, 1), cacheReadTokens: 100, cacheWriteTokens: 7 }]);
    expect(await s.usageSince("a", new Date("2026-11-02T00:00:00.000Z"))).toBe(39);
    const totals = await s.usageTotalsSince(new Date("2026-11-02T00:00:00.000Z"));
    expect(Object.fromEntries(totals)).toEqual({ a: 39, b: 198 });
    expect((await s.usageTotalsSince(new Date("2027-01-01T00:00:00.000Z"))).size).toBe(0);
    const lasts = await s.lastUsedSince(new Date("2026-11-02T00:00:00.000Z"));
    expect(lasts.get("a")).toBe("2026-11-02T02:00:00.000Z");
    expect(lasts.has("nobody")).toBe(false);
    expect((await s.lastUsedSince(new Date("2027-01-01T00:00:00.000Z"))).size).toBe(0);
  });

  test("usageByIdentity totals per provider and identity inside the window", async () => {
    const s = await makeStore();
    await s.appendUsage([
      { ...row("a", "2026-11-02T01:00:00.000Z", 10, 20), identity: "m1", cacheReadTokens: 5, estCostUsd: 0.5 },
      { ...row("b", "2026-11-02T02:00:00.000Z", 1, 1), identity: "m1" },
      { ...row("a", "2026-11-02T03:00:00.000Z", 3, 0), identity: "m2", estCostUsd: 0.1 },
      { ...row("a", "2026-10-01T00:00:00.000Z", 999, 0), identity: "m1" },
    ]);
    const got = await s.usageByIdentity(new Date("2026-11-02T00:00:00.000Z"));
    const sorted = [...got].sort((x, y) => `${x.identity}/${x.app}`.localeCompare(`${y.identity}/${y.app}`));
    expect(sorted).toEqual([
      { provider: "codex", identity: "m1", app: "a", inputTokens: 10, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 0, estCostUsd: 0.5, unpricedRequests: 0, requests: 1 },
      { provider: "codex", identity: "m1", app: "b", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 1, requests: 1 },
      { provider: "codex", identity: "m2", app: "a", inputTokens: 3, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.1, unpricedRequests: 0, requests: 1 },
    ]);
    expect(await s.usageByIdentity(new Date("2026-11-02T00:00:00.000Z"), new Date("2026-11-02T02:00:00.000Z"))).toHaveLength(1);
    expect(await s.usageByIdentity(new Date("2027-01-01T00:00:00.000Z"))).toEqual([]);
  });

  test("usageByModel totals per provider, identity, app and model inside the window", async () => {
    const s = await makeStore();
    await s.appendUsage([
      { ...row("a", "2026-11-02T01:00:00.000Z", 10, 20), identity: "m1", model: "ma", cacheReadTokens: 5, estCostUsd: 0.5 },
      { ...row("a", "2026-11-02T03:00:00.000Z", 3, 4), identity: "m1", model: "ma", estCostUsd: 0.2 },
      { ...row("b", "2026-11-02T02:00:00.000Z", 1, 1), identity: "m1", model: "ma", estCostUsd: 0.3 },
      { ...row("a", "2026-11-02T04:00:00.000Z", 7, 0), identity: "m1", model: "mb", estCostUsd: 0.1 },
      { ...row("a", "2026-11-02T05:00:00.000Z", 2, 2), identity: "m1" },
      { ...row("a", "2026-10-01T00:00:00.000Z", 999, 0), identity: "m1", model: "ma", estCostUsd: 9 },
    ]);
    const got = await s.usageByModel(new Date("2026-11-02T00:00:00.000Z"));
    const sorted = [...got].sort((x, y) => `${x.identity}/${x.app}/${x.model ?? ""}`.localeCompare(`${y.identity}/${y.app}/${y.model ?? ""}`));
    expect(sorted).toEqual([
      { provider: "codex", identity: "m1", app: "a", model: null, inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 1, requests: 1, firstTs: "2026-11-02T05:00:00.000Z", lastTs: "2026-11-02T05:00:00.000Z" },
      { provider: "codex", identity: "m1", app: "a", model: "ma", inputTokens: 13, outputTokens: 24, cacheReadTokens: 5, cacheWriteTokens: 0, estCostUsd: 0.7, unpricedRequests: 0, requests: 2, firstTs: "2026-11-02T01:00:00.000Z", lastTs: "2026-11-02T03:00:00.000Z" },
      { provider: "codex", identity: "m1", app: "a", model: "mb", inputTokens: 7, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.1, unpricedRequests: 0, requests: 1, firstTs: "2026-11-02T04:00:00.000Z", lastTs: "2026-11-02T04:00:00.000Z" },
      { provider: "codex", identity: "m1", app: "b", model: "ma", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.3, unpricedRequests: 0, requests: 1, firstTs: "2026-11-02T02:00:00.000Z", lastTs: "2026-11-02T02:00:00.000Z" },
    ]);
    const win = await s.usageByModel(new Date("2026-11-02T00:00:00.000Z"), new Date("2026-11-02T03:00:00.000Z"));
    expect(win.map((r) => `${r.app}/${r.model}`).sort()).toEqual(["a/ma", "b/ma"]);
    expect(await s.usageByModel(new Date("2027-01-01T00:00:00.000Z"))).toEqual([]);
  });

  test("usageByModel with byRouteKind splits rows by route_kind and keeps legacy null distinct", async () => {
    const s = await makeStore();
    await s.appendUsage([
      { ...row("a", "2026-11-02T01:00:00.000Z", 0, 0), identity: "m1", status: "rejected", httpStatus: 429, routeKind: "model" },
      { ...row("a", "2026-11-02T01:01:00.000Z", 0, 0), identity: "m1", routeKind: "side" },
      { ...row("a", "2026-11-02T01:02:00.000Z", 0, 0), identity: "m1", routeKind: "account" },
      { ...row("a", "2026-11-02T01:03:00.000Z", 0, 0), identity: "m1" },
    ]);
    const split = await s.usageByModel(new Date("2026-11-02T00:00:00.000Z"), undefined, { byRouteKind: true });
    expect(split.map((r) => r.routeKind).sort((a, b) => String(a).localeCompare(String(b)))).toEqual(["account", "model", null, "side"]);
    expect(split.every((r) => r.requests === 1 && r.model === null)).toBe(true);
  });

  test("usageBySession keeps the largest client name when one session uses two clients on two models", async () => {
    const s = await makeStore();
    const sid = "7dd18d34-5612-43dc-8fd7-4d25e975320f";
    await s.appendUsage([
      { ...row("a", "2026-11-02T01:00:00.000Z", 1, 1), identity: "m1", sessionKey: sid, client: "client-a", model: "mx" },
      { ...row("a", "2026-11-02T02:00:00.000Z", 1, 1), identity: "m1", sessionKey: sid, client: "client-b", model: "my" },
    ]);
    const got = await s.usageBySession(new Date("2026-11-02T00:00:00.000Z"));
    expect(got).toHaveLength(1);
    expect(got[0]!.client).toBe("client-b");
  });

  test("lastPromptTokens reads the newest served model row of one conversation (input plus cache read), and nothing else", async () => {
    const s = await makeStore();
    const since = new Date("2026-11-01T00:00:00.000Z");
    const mk = (ts: string, extra: Partial<UsageRow>): UsageRow => ({ ...row("a", ts, 100, 5), identity: "m1", sessionKey: "ses_synthetic_a", model: "mx", routeKind: "model", ...extra });
    await s.appendUsage([
      mk("2026-11-02T01:00:00.000Z", { inputTokens: 500, cacheReadTokens: 7 }),
      mk("2026-11-02T02:00:00.000Z", { inputTokens: 900, cacheReadTokens: 100 }),
      mk("2026-11-02T03:00:00.000Z", { inputTokens: 5000, status: "rejected", httpStatus: 400 }),
      mk("2026-11-02T03:30:00.000Z", { inputTokens: 6000, model: "my" }),
      mk("2026-11-02T03:40:00.000Z", { inputTokens: 7000, sessionKey: "ses_synthetic_b" }),
      mk("2026-11-02T03:50:00.000Z", { inputTokens: 8000, routeKind: "side" }),
      { ...mk("2026-11-02T03:55:00.000Z", { inputTokens: 9000 }), app: "other" },
    ]);
    expect(await s.lastPromptTokens("a", "ses_synthetic_a", "mx", since)).toBe(1000);
    expect(await s.lastPromptTokens("a", "ses_synthetic_a", "my", since)).toBe(6000);
    expect(await s.lastPromptTokens("a", "ses_synthetic_a", "mz", since)).toBeUndefined();
    expect(await s.lastPromptTokens("a", "ses_synthetic_c", "mx", since)).toBeUndefined();
    expect(await s.lastPromptTokens("a", "ses_synthetic_a", "mx", new Date("2026-11-03T00:00:00.000Z"))).toBeUndefined();
  });

  test("usageBySession splits a session over accounts, leaves out rows without a key and the '-' identity, and counts rejected rows in failedRequests", async () => {
    const s = await makeStore();
    const sid = "6cc07c23-4501-42cb-ba6e-3c14d864219e";
    await s.appendUsage([
      { ...row("a", "2026-11-02T01:00:00.000Z", 10, 20), identity: "m1", sessionKey: sid, client: "claude-cli", cacheReadTokens: 5, model: "ma", estCostUsd: 0.5, toolCalls: 2, toolErrors: 1 },
      { ...row("a", "2026-11-02T02:00:00.000Z", 3, 4), identity: "m1", sessionKey: sid, model: "mb", estCostUsd: 0.25, toolCalls: 1 },
      { ...row("a", "2026-11-02T02:30:00.000Z", 0, 0), identity: "m1", sessionKey: sid, status: "upstream_error", httpStatus: 502 },
      { ...row("a", "2026-11-02T03:00:00.000Z", 1, 1), identity: "m2", sessionKey: sid, cacheWriteTokens: 2 },
      { ...row("a", "2026-11-02T04:00:00.000Z", 9, 9), identity: "m2" },
      { ...row("a", "2026-11-02T05:00:00.000Z", 0, 0), identity: "-", sessionKey: sid, status: "rejected" },
      { ...row("a", "2026-11-02T06:00:00.000Z", 0, 0), identity: "m2", sessionKey: sid, status: "rejected" },
      // m3: stored without a cost. A known model is priced at read time (gpt-5, 1000 in and 1000 out = 0.01125 USD). A row with no
      // tokens adds no unpriced request. A row with tokens and an unknown model is unpriced.
      { ...row("a", "2026-11-02T07:00:00.000Z", 1000, 1000), identity: "m3", sessionKey: sid, model: "gpt-5" },
      { ...row("a", "2026-11-02T07:30:00.000Z", 0, 0), identity: "m3", sessionKey: sid, model: "unknown-model" },
      { ...row("a", "2026-11-02T08:00:00.000Z", 5, 5), identity: "m3", sessionKey: sid, model: "unknown-model" },
    ]);
    const got = await s.usageBySession(new Date("2026-11-02T00:00:00.000Z"));
    expect(got).toEqual([
      { sessionKey: sid, provider: "codex", app: "a", client: "claude-cli", identity: "m1", turns: 2, inputTokens: 13, outputTokens: 24, cacheReadTokens: 5, cacheWriteTokens: 0, estCostUsd: 0.75, unpricedRequests: 0, failedRequests: 1, toolCalls: 3, toolErrors: 1, models: ["ma", "mb"], firstTs: "2026-11-02T01:00:00.000Z", lastTs: "2026-11-02T02:00:00.000Z" },
      { sessionKey: sid, provider: "codex", app: "a", client: null, identity: "m2", turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 2, estCostUsd: 0, unpricedRequests: 1, failedRequests: 1, toolCalls: 0, toolErrors: 0, models: [], firstTs: "2026-11-02T03:00:00.000Z", lastTs: "2026-11-02T03:00:00.000Z" },
      { sessionKey: sid, provider: "codex", app: "a", client: null, identity: "m3", turns: 3, inputTokens: 1005, outputTokens: 1005, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.01125, unpricedRequests: 1, failedRequests: 0, toolCalls: 0, toolErrors: 0, models: ["gpt-5", "unknown-model"], firstTs: "2026-11-02T07:00:00.000Z", lastTs: "2026-11-02T08:00:00.000Z" },
    ]);
    expect(await s.usageBySession(new Date("2026-11-02T00:00:00.000Z"), new Date("2026-11-02T02:00:00.000Z"))).toHaveLength(1);
    expect(await s.usageBySession(new Date("2026-11-02T00:00:00.000Z"), undefined, { sessionKeys: ["other-session-id"] })).toEqual([]);
    expect(await s.usageBySession(new Date("2026-11-02T00:00:00.000Z"), undefined, { provider: "claude" })).toEqual([]);
    expect(await s.usageBySession(new Date("2026-11-02T00:00:00.000Z"), undefined, { sessionPrefix: sid.slice(0, 8) })).toHaveLength(3);
    expect(await s.usageBySession(new Date("2026-11-02T00:00:00.000Z"), undefined, { sessionPrefix: "%" })).toEqual([]);
    expect(await s.usageBySession(new Date("2026-11-02T00:00:00.000Z"), undefined, { sessionPrefix: `${sid.slice(0, 8)}x` })).toEqual([]);
    expect(await s.usageBySession(new Date("2026-11-02T00:00:00.000Z"), undefined, { app: "a", sessionKeys: [sid] })).toHaveLength(3);
  });

  test("usageBySession leaves out a group with failed requests only, and returns it with turns 0 and the failed times when asked", async () => {
    const s = await makeStore();
    const served = "6cc07c23-4501-42cb-ba6e-3c14d864219e";
    const failedOnly = "7dd18d34-5612-43dc-8b7f-4d25e975320f";
    await s.appendUsage([
      { ...row("a", "2026-11-02T01:00:00.000Z", 3, 4), identity: "m1", sessionKey: served },
      // The same session fails on a second account only.
      { ...row("a", "2026-11-02T02:00:00.000Z", 0, 0), identity: "m2", sessionKey: served, status: "upstream_error", httpStatus: 502 },
      // A session whose requests all failed, on one account, at two times.
      { ...row("a", "2026-11-02T03:00:00.000Z", 0, 0), identity: "m1", sessionKey: failedOnly, status: "rejected" },
      { ...row("a", "2026-11-02T05:00:00.000Z", 0, 0), identity: "m1", sessionKey: failedOnly, status: "upstream_error", httpStatus: 502 },
    ]);
    const since = new Date("2026-11-02T00:00:00.000Z");
    const plain = await s.usageBySession(since);
    expect(plain.map((r) => [r.sessionKey, r.identity, r.turns, r.failedRequests])).toEqual([[served, "m1", 1, 0]]);
    const all = await s.usageBySession(since, undefined, { includeFailedOnly: true });
    expect(all.map((r) => [r.sessionKey, r.identity, r.turns, r.failedRequests, r.firstTs, r.lastTs])).toEqual([
      [served, "m1", 1, 0, "2026-11-02T01:00:00.000Z", "2026-11-02T01:00:00.000Z"],
      [served, "m2", 0, 1, "2026-11-02T02:00:00.000Z", "2026-11-02T02:00:00.000Z"],
      [failedOnly, "m1", 0, 2, "2026-11-02T03:00:00.000Z", "2026-11-02T05:00:00.000Z"],
    ]);
    // The upper bound applies to the failed-only groups too.
    expect((await s.usageBySession(since, new Date("2026-11-02T04:00:00.000Z"), { includeFailedOnly: true })).map((r) => [r.identity, r.failedRequests, r.lastTs])).toEqual([["m1", 0, "2026-11-02T01:00:00.000Z"], ["m2", 1, "2026-11-02T02:00:00.000Z"], ["m1", 1, "2026-11-02T03:00:00.000Z"]]);
  });

  test("the daily tool rollup attributes a request with 3 names, keeps null tool columns under conversation and rolls up idempotently", async () => {
    const s = await makeStore();
    const zone = "Asia/Bangkok";
    const now = new Date("2026-11-04T05:00:00.000Z");
    await s.appendUsage([
      // 18:00 UTC is already 2026-11-03 in Bangkok. Prompt 100 + 20 + 5; output 10 splits 4 3 3 over three names.
      { ...row("a", "2026-11-02T18:00:00.000Z", 100, 10), identity: "m1", model: "ma", cacheReadTokens: 20, cacheWriteTokens: 5, estCostUsd: 1, toolCalls: 3, toolNames: ["Edit", "Bash", "mcp__srv__lookup"], toolErrors: 1 },
      // Before migration 0023: no tool columns, so conversation only.
      { ...row("a", "2026-11-02T05:00:00.000Z", 7, 8), identity: "m1", model: "ma", estCostUsd: 0.5 },
      // A tool-free request after 0023 (0 calls).
      { ...row("b", "2026-11-03T02:00:00.000Z", 3, 4), identity: "m1", model: "ma", estCostUsd: 0.25, toolCalls: 0 },
    ]);
    await s.rollupToolsDaily(zone, { now });
    await s.rollupToolsDaily(zone, { now });
    const view = (await s.usageToolsDaily({ byApp: true }, zone))!;
    expect(view.zone).toBe(zone);
    expect(view.toolDataFrom).toBe("2026-11-03");
    const text = (d: string) => view.rows.filter((r) => r.day === d).map((r) => `${r.app}/${r.kind}/${r.name}/in${r.inputTokens}/out${r.outputTokens}/calls${r.toolCalls}/err${r.toolErrors}`).sort();
    expect(text("2026-11-02")).toEqual(["a/conversation//in7/out8/calls0/err0"]);
    expect(text("2026-11-03")).toEqual([
      "a/conversation//in100/out0/calls0/err0",
      "a/edit/Edit/in0/out3/calls1/err0",
      "a/mcp/mcp__srv__lookup/in0/out3/calls1/err0",
      "a/tool/(unattributed)/in0/out0/calls0/err1",
      "a/tool/Bash/in0/out4/calls1/err0",
      "b/conversation//in3/out4/calls0/err0",
    ].sort());
    const sumOf = (k: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "toolCalls") => view.rows.reduce((n, r) => n + r[k], 0);
    expect([sumOf("inputTokens"), sumOf("outputTokens"), sumOf("cacheReadTokens"), sumOf("cacheWriteTokens"), sumOf("toolCalls")]).toEqual([110, 22, 20, 5, 3]);
    expect((await s.usageToolsDaily({ identity: "nobody" }, zone))!.rows).toEqual([]);
    expect((await s.usageToolsDaily({ from: "2026-11-03", app: "b", byApp: true }, zone))!.rows.map((r) => r.app)).toEqual(["b"]);
    // Apps are summed unless asked: the total of every figure stays the same, and no row names an app.
    const summed = (await s.usageToolsDaily({}, zone))!;
    expect(summed.rows.every((r) => r.app === "")).toBe(true);
    expect(summed.rows.reduce((n, r) => n + r.inputTokens, 0)).toBe(110);
    expect(summed.rows.find((r) => r.day === "2026-11-03" && r.kind === "conversation")).toMatchObject({ requests: 2, inputTokens: 103 });
    // The revision is the cheap part of the same answer.
    expect(await s.usageToolsRevision(zone)).toMatchObject({ zone, toolDataFrom: "2026-11-03", backfilled: true });
  });

  test("the daily tool rollup counts only served requests, keeps failed tokens and cost, and its cost equals the ledger", async () => {
    const s = await makeStore();
    const zone = "UTC";
    await s.appendUsage([
      { ...row("a", "2026-11-02T01:00:00.000Z", 10, 10), identity: "m1", model: "ma", estCostUsd: 0.5, toolCalls: 2, toolNames: ["Bash", "Read"] },
      // A failed request that carries tool columns: no request, no call, no error; its tokens and cost stay on conversation.
      { ...row("a", "2026-11-02T02:00:00.000Z", 4, 6), identity: "m1", model: "ma", estCostUsd: 0.25, status: "error", httpStatus: 500, toolCalls: 5, toolNames: ["Bash"], toolErrors: 3 },
    ]);
    await s.rollupToolsDaily(zone, { now: new Date("2026-11-02T12:00:00.000Z") });
    const rows = (await s.usageToolsDaily({}, zone))!.rows;
    const sum = (k: "requests" | "toolCalls" | "toolErrors" | "inputTokens" | "outputTokens" | "estCostUsd") => rows.reduce((n, r) => n + r[k], 0);
    expect(rows.filter((r) => r.kind === "conversation").reduce((n, r) => n + r.requests, 0)).toBe(1);
    expect(sum("toolCalls")).toBe(2);
    expect(sum("toolErrors")).toBe(0);
    expect(sum("inputTokens")).toBe(14);
    expect(sum("outputTokens")).toBe(16);
    expect(Math.abs(sum("estCostUsd") - 0.75)).toBeLessThan(1e-9);
  });

  test("usageByModelDaily buckets per day in the zone, sums apps, prices null costs and bounds the window", async () => {
    const s = await makeStore();
    await s.appendUsage([
      { ...row("a", "2026-11-02T01:00:00.000Z", 10, 20), identity: "m1", model: "ma", cacheReadTokens: 5, estCostUsd: 0.5 },
      { ...row("b", "2026-11-02T03:00:00.000Z", 3, 4), identity: "m1", model: "ma", estCostUsd: 0.25 },
      // 18:00 UTC is already the next day in Bangkok (UTC+7).
      { ...row("a", "2026-11-02T18:00:00.000Z", 7, 0), identity: "m1", model: "ma", estCostUsd: 0.125 },
      { ...row("a", "2026-11-02T05:00:00.000Z", 2, 2), identity: "m1" },
      { ...row("a", "2026-10-01T00:00:00.000Z", 999, 0), identity: "m1", model: "ma", estCostUsd: 9 },
    ]);
    const utc = await s.usageByModelDaily(new Date("2026-11-02T00:00:00.000Z"), undefined, "UTC");
    expect(utc).toEqual([
      { day: "2026-11-02", provider: "codex", identity: "m1", model: "ma", inputTokens: 20, outputTokens: 24, cacheReadTokens: 5, cacheWriteTokens: 0, estCostUsd: 0.875, unpricedRequests: 0, requests: 3 },
      { day: "2026-11-02", provider: "codex", identity: "m1", model: null, inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 1, requests: 1 },
    ]);
    const bkk = await s.usageByModelDaily(new Date("2026-11-02T00:00:00.000Z"), undefined, "Asia/Bangkok");
    expect(bkk.map((r) => `${r.day}/${r.model}/${r.inputTokens}`)).toEqual(["2026-11-02/ma/13", "2026-11-02/null/2", "2026-11-03/ma/7"]);
    const win = await s.usageByModelDaily(new Date("2026-11-02T00:00:00.000Z"), new Date("2026-11-02T04:00:00.000Z"), "UTC");
    expect(win.map((r) => r.requests)).toEqual([2]);
    expect(await s.usageByModelDaily(new Date("2027-01-01T00:00:00.000Z"), undefined, "UTC")).toEqual([]);
    // The days add up to the per-model totals over the same window.
    const total = (await s.usageByModel(new Date("2026-11-02T00:00:00.000Z"))).reduce((n, r) => n + r.inputTokens, 0);
    expect(utc.reduce((n, r) => n + r.inputTokens, 0)).toBe(total);
  });

  test("usageByModelDaily byApp keeps apps apart, sums to the default read and leaves the default rows without an app", async () => {
    const s = await makeStore();
    await s.appendUsage([
      { ...row("a", "2026-11-02T01:00:00.000Z", 10, 20), identity: "m1", model: "ma", estCostUsd: 0.5 },
      { ...row("b", "2026-11-02T03:00:00.000Z", 3, 4), identity: "m1", model: "ma", estCostUsd: 0.25 },
      { ...row("b", "2026-11-02T04:00:00.000Z", 1, 1), identity: "m1", estCostUsd: 0.1 },
    ]);
    const since = new Date("2026-11-02T00:00:00.000Z");
    const summed = await s.usageByModelDaily(since, undefined, "UTC");
    const byApp = await s.usageByModelDaily(since, undefined, "UTC", true);
    expect(summed.every((r) => r.app === undefined)).toBe(true);
    expect(byApp.map((r) => `${r.app}/${r.model}/${r.inputTokens}`)).toEqual(["a/ma/10", "b/ma/3", "b/null/1"]);
    const sumOf = (rows: typeof summed, k: "inputTokens" | "outputTokens" | "estCostUsd" | "requests") => rows.reduce((n, r) => n + r[k], 0);
    for (const k of ["inputTokens", "outputTokens", "estCostUsd", "requests"] as const) expect(sumOf(byApp, k)).toBeCloseTo(sumOf(summed, k), 9);
  });

  test("usage history: partial reimports keep the accepted row and new generations add rows", async () => {
    const s = await makeStore();
    const G1 = "2026-11-18T10:00:00.000Z";
    const G2 = "2026-11-19T20:19:38.328Z";
    const h = (over: Partial<UsageHistoryRow> = {}): UsageHistoryRow => ({ source: "host-snapshot-models", generation: G1, provider: "claude", identity: "m1", day: null, model: "opus", inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40, messages: 5, estCostUsd: 1.5, firstDay: "2026-04-01", lastDay: "2026-11-01", zone: "Asia/Bangkok", ...over });
    const daily = (over: Partial<UsageHistoryRow> = {}) => h({ day: "2026-10-01", model: null, source: "host-snapshot-daily", ...over });
    await s.upsertUsageHistory([]);
    await s.upsertUsageHistory([h(), h({ model: null }), daily()]);
    // The same generation again changes nothing.
    await s.upsertUsageHistory([h(), h({ model: null }), daily()]);
    const all = await s.usageHistory();
    expect(all).toHaveLength(3);
    expect(all.reduce((n, r) => n + r.estCostUsd, 0)).toBe(4.5);
    expect(all[0]).toMatchObject({ generation: G1, firstDay: "2026-04-01", lastDay: "2026-11-01", zone: "Asia/Bangkok" });
    // A smaller counter or a lost date bound holds the previous row.
    await s.upsertUsageHistory([h({ inputTokens: 1, estCostUsd: 0.1, messages: 99, firstDay: null, lastDay: null })]);
    const opus = (await s.usageHistory({ provider: "claude", identity: "m1", source: "host-snapshot-models" })).find((r) => r.model === "opus");
    expect(opus).toMatchObject({ inputTokens: 10, estCostUsd: 1.5, messages: 5, day: null, firstDay: "2026-04-01", lastDay: "2026-11-01" });
    expect(typeof opus?.importedAt).toBe("string");
    // A new generation adds rows and becomes the latest of its source; the old rows stay readable by generation.
    await s.upsertUsageHistory([h({ generation: G2, estCostUsd: 2 })]);
    const latest = await s.usageHistory({ source: "host-snapshot-models" });
    expect(latest.map((r) => `${r.generation}/${r.model}/${r.estCostUsd}`)).toEqual([`${G2}/opus/2`]);
    expect((await s.usageHistory({ source: "host-snapshot-models", generation: "latest" })).map((r) => r.generation)).toEqual([G2]);
    const old = await s.usageHistory({ source: "host-snapshot-models", generation: G1 });
    expect(old.map((r) => `${r.model}/${r.estCostUsd}`)).toEqual(["null/1.5", "opus/1.5"]);
    // Latest is per source: the daily source still reads its own generation.
    expect(await s.usageHistory({ source: "host-snapshot-daily" })).toMatchObject([{ generation: G1, day: "2026-10-01", model: null }]);
    expect(await s.usageHistory({ generation: "2026-01-01T00:00:00.000Z" })).toEqual([]);
    expect(await s.usageHistory({ provider: "codex" })).toEqual([]);
    expect(await s.usageHistory({ identity: "nobody" })).toEqual([]);
  });

  test("appendUsage accepts an empty batch", async () => {
    const s = await makeStore();
    await s.appendUsage([]);
  });
}
