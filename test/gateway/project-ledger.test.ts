import { projectReportDates, validProjectReportDates } from "../../src/gateway/project-report-dates.ts";
import { describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { geminiBodyMetadata, geminiHeadMetadata, sessionKeyFromGeminiBody, systemProjectFromBody, systemProjectFromHead } from "../../src/gateway/session-key.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { buildLedgerProjects } from "../../src/server/gateway-projects.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { UsageRow } from "../../src/gateway/types.ts";

const ADMIN = "adm-test-value-0001-0123456789abcdef";

/** One request through the proxy with the given headers. Returns the store and the headers the fake provider saw. */
async function run(headers: Record<string, string>): Promise<{ store: MemoryGatewayStore; seen: Headers }> {
  let seen = new Headers();
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      seen = req.headers;
      await req.arrayBuffer();
      return new Response('{"model":"claude-x","usage":{"input_tokens":3,"output_tokens":2}}', { headers: { "content-type": "application/json" } });
    },
  });
  const store = new MemoryGatewayStore();
  const ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
  const t = generateToken();
  await store.putApp({ name: "a", owner: "o", namespace: "agents", consumer: "agents", provider: "claude", style: "anthropic", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" });
  await store.addToken({ app: "a", prefix: t.prefix, hash: t.hash, createdAt: new Date().toISOString() });
  const deps: GatewayDeps = {
    store,
    ledger,
    creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: "x" }), refreshAfter401: async () => ({ identity: "alice", accessToken: "y" }) } as unknown as GatewayDeps["creds"],
    usageFor: async () => undefined,
    poolMembers: async () => ["alice"],
    fetch: ((input: string | URL | Request, init?: RequestInit) => fetch(`http://127.0.0.1:${upstream.port}${new URL(String(input)).pathname}`, init)) as typeof fetch,
    now: () => new Date(),
    metrics: noopMetrics,
    log: () => {},
  };
  const res = await createGatewayApp(deps).fetch(new Request("http://gw/a/v1/messages", { method: "POST", headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.321", ...headers }, body: JSON.stringify({ model: "claude-x" }) }));
  await res.arrayBuffer();
  await ledger.flush();
  upstream.stop(true);
  await ledger.close();
  return { store, seen };
}

const projectsOf = async (store: MemoryGatewayStore): Promise<string[]> => ((await store.usageProjectsDaily({}, "UTC"))?.rows ?? []).map((r) => r.project);

describe("the proxy writes the project label to the ledger", () => {
  test("a valid X-AIS-Project reaches the ledger and never the provider", async () => {
    const { store, seen } = await run({ "x-ais-project": "acme/widget", "user-agent": "claude-cli/2.1.321 (external, sdk-cli)" });
    expect(await projectsOf(store)).toEqual(["acme/widget"]);
    expect(seen.has("x-ais-project")).toBe(false);
  });

  test("the label is stored in lower case and allows one subgroup, so one repository gives one row", async () => {
    expect(await projectsOf((await run({ "x-ais-project": "Acme/Widget" })).store)).toEqual(["acme/widget"]);
    expect(await projectsOf((await run({ "x-ais-project": "group/sub/widget" })).store)).toEqual(["group/sub/widget"]);
  });

  test("a request with no header, or a value that is not org/repo, has no project", async () => {
    expect(await projectsOf((await run({})).store)).toEqual([""]);
    for (const bad of ["widget", "/var/work/widget", "acme//widget", "../etc/passwd", "a b/c", ".hidden/repo", "acme/..", "acme/..hidden", `${"x".repeat(101)}/repo`, "a/b/c/d", "a/b/c/d/e"]) {
      const { store, seen } = await run({ "x-ais-project": bad });
      expect(await projectsOf(store)).toEqual([""]);
      expect(seen.has("x-ais-project")).toBe(false);
    }
  });
});

describe("the project daily view of the memory store and the admin route", () => {
  const base = { app: "a", provider: "claude" as const, cacheReadTokens: 0, cacheWriteTokens: 0, httpStatus: 200, latencyMs: 1, streamed: false, model: "m", client: "claude-cli" };
  const row = (ts: string, extra: Partial<UsageRow>): UsageRow => ({ ...base, ts, identity: "alice", status: "ok", inputTokens: 10, outputTokens: 5, estCostUsd: 1, ...extra });

  async function admin(rows: UsageRow[], toolsZone = "UTC", now = new Date("2026-11-22T04:00:00.000Z")) {
    const inner = new MemoryGatewayStore();
    const store = new CachedGatewayStore(inner);
    await store.warm();
    await inner.appendUsage(rows);
    const app = createAdminApp({ store, adminToken: ADMIN, toolsZone, now: () => now });
    return { inner, call: (path: string) => app.request(`http://admin.test${path}`, { headers: { authorization: `Bearer ${ADMIN}` } }) };
  }

  test("sums served requests per day and project, counts unpriced requests and keeps old rows under the empty project", async () => {
    const { call } = await admin([
      row("2026-11-20T10:00:00.000Z", {}),
      row("2026-11-21T10:00:00.000Z", { project: "acme/widget" }),
      row("2026-11-21T11:00:00.000Z", { project: "acme/widget", estCostUsd: undefined }),
      row("2026-11-21T12:00:00.000Z", { project: "acme/widget", status: "rejected", inputTokens: 0, outputTokens: 0, estCostUsd: 0 }),
      row("2026-11-21T13:00:00.000Z", { project: "acme/other", client: "codex_exec" }),
    ]);
    const body = (await (await call("/usage/projects/daily")).json()) as { rows: Array<Record<string, any>>; projectDataFrom: string; estimate: boolean; backfilled: boolean };
    expect(body.estimate).toBe(true);
    expect(body.projectDataFrom).toBe("2026-11-21");
    const find = (day: string, project: string) => body.rows.find((r) => r.day === day && r.project === project)!;
    expect(find("2026-11-20", "")).toMatchObject({ requests: 1, inputTokens: 10, estCostUsd: 1, unpricedRequests: 0, client: "" });
    expect(find("2026-11-21", "acme/widget")).toMatchObject({ requests: 2, inputTokens: 20, outputTokens: 10, estCostUsd: 1, unpricedRequests: 1 });
    expect(find("2026-11-21", "acme/other")).toMatchObject({ requests: 1, client: "" });
    const byClient = (await (await call("/usage/projects/daily?by=client")).json()) as { rows: Array<Record<string, any>>; by: string };
    expect(byClient.by).toBe("client");
    expect(byClient.rows.find((r) => r.project === "acme/other")!.client).toBe("codex_exec");
  });

  test("project session drilldown requires a bounded window, a zone and an explicit project", async () => {
    const { call } = await admin([]);
    const base = "/usage/projects/sessions?from=2026-11-20&to=2026-11-21&zone=UTC";
    expect((await call(base)).status).toBe(400);
    expect((await call(`${base}&project=&offset=-1`)).status).toBe(400);
    expect((await call(base.replace("2026-11-20", "2024-11-20") + "&project=")).status).toBe(400);
    expect((await call(base.replace("zone=UTC", "zone=fixture-zone") + "&project=")).status).toBe(400);
    expect((await call(`${base}&project=`)).status).toBe(503);
  });

  test("recent report and session bounds share the inclusive calendar window", async () => {
    const now = new Date("2026-12-12T18:00:00Z");
    const { call } = await admin([
      row("2025-12-11T16:59:59Z", {}),
      row("2025-12-11T17:00:00Z", {}),
      row(now.toISOString(), {}),
      row("2026-12-13T17:00:00Z", {}),
    ], "Asia/Bangkok", now);
    const bangkok = projectReportDates("Asia/Bangkok", now);
    expect(bangkok).toEqual({ from: "2025-12-12", to: "2026-12-13" });
    const report = await (await call("/usage/projects/daily?recent=1")).json() as { rows: Array<{ day: string }> };
    expect(report.rows.map(({ day }) => day)).toEqual([bangkok.from, bangkok.to]);
    const leap = projectReportDates("Asia/Bangkok", new Date("2024-02-29T18:00:00Z"));
    expect(leap).toEqual({ from: "2023-03-01", to: "2024-03-01" });
    for (const dates of [bangkok, leap, { from: "2024-02-29", to: "2024-02-29" }]) {
      expect(validProjectReportDates(dates.from, dates.to)).toBe(true);
      const query = new URLSearchParams({ ...dates, project: "", zone: "Asia/Bangkok" });
      expect((await call(`/usage/projects/sessions?${query}`)).status).toBe(503);
    }
    for (const [from, to] of [["2025-12-11", bangkok.to], ["2025-02-29", "2025-03-01"], ["2024-02-30", "2024-03-01"], ["2026-12-14", bangkok.to], ["0000-01-01", "0000-01-01"]]) {
      const query = new URLSearchParams({ from: from!, to: to!, project: "", zone: "Asia/Bangkok" });
      expect((await call(`/usage/projects/sessions?${query}`)).status).toBe(400);
    }
    expect((await call("/usage/projects/daily?recent=0")).status).toBe(400);
    expect((await call("/usage/projects/daily?recent=1&from=2026-12-12")).status).toBe(400);
  });

  test("filters, bad queries and the empty ledger", async () => {
    const { call } = await admin([row("2026-11-21T10:00:00.000Z", { project: "acme/widget" }), row("2026-11-21T10:00:00.000Z", { project: "acme/x", provider: "codex" })]);
    const only = (await (await call("/usage/projects/daily?provider=codex&from=2026-11-21&to=2026-11-21")).json()) as { rows: Array<Record<string, any>> };
    expect(only.rows.map((r) => r.project)).toEqual(["acme/x"]);
    expect((await call("/usage/projects/daily?from=nope")).status).toBe(400);
    expect((await call("/usage/projects/daily?provider=nope")).status).toBe(400);
    expect((await call("/usage/projects/daily?by=app")).status).toBe(400);
    expect((await (await admin([])).call("/usage/projects/daily")).status).toBe(503);
  });

  test("an empty ledger answers 503 with the machine-readable code the console reads", async () => {
    const res = await (await admin([])).call("/usage/projects/daily");
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code?: string }).code).toBe("rollup_not_run");
  });

  test("detail keeps model and app grain without transferring a project to another account", async () => {
    const ts = "2026-11-21T10:00:00Z";
    const { call } = await admin([
      row(ts, { app: "fixture", model: "one", project: "acme/one" }),
      row(ts, { app: "fixture", model: "two", identity: "other", estCostUsd: undefined }),
      row(ts, { app: "fixture", model: "two", project: "acme/two" }),
      row(ts, { app: "fixture", model: "one", project: "acme/one" }),
      row(ts, { app: "fixture", model: "three" }),
    ]);
    const result = await (await call("/usage/projects/daily?by=detail")).json() as { rows: Array<Record<string, any>> };
    expect(result.rows).toContainEqual(expect.objectContaining({ identity: "other", project: "", unpricedRequests: 1 }));
    expect(result.rows).toContainEqual(expect.objectContaining({ identity: "alice", model: "three", project: "" }));
    expect(result.rows).toContainEqual(expect.objectContaining({ app: "fixture", model: "one", project: "acme/one", requests: 2 }));
    expect(result.rows.reduce((n, r) => n + r.estCostUsd, 0)).toBe(4);
  });

  test("more than 200 projects of one account and day: all known labels survive", async () => {
    const many: UsageRow[] = [];
    for (let i = 0; i < 205; i += 1) many.push(row("2026-11-21T10:00:00.000Z", { project: `acme/repo-${String(i).padStart(3, "0")}`, inputTokens: 1 }));
    many.push(row("2026-11-21T11:00:00.000Z", { project: "acme/repo-204", inputTokens: 1 }));
    const { call } = await admin(many);
    const body = (await (await call("/usage/projects/daily")).json()) as { rows: Array<Record<string, any>> };
    const named = body.rows.filter((r) => r.project !== "");
    expect(named).toHaveLength(205);
    expect(named.some((r) => r.project === "acme/repo-204")).toBe(true);
    expect(body.rows.some((r) => r.project === "")).toBe(false);
    expect(body.rows.reduce((n, r) => n + r.requests, 0)).toBe(206);
  });

  test("401 without the admin token", async () => {
    const inner = new MemoryGatewayStore();
    const app = createAdminApp({ store: new CachedGatewayStore(inner), adminToken: ADMIN, now: () => new Date() });
    expect((await app.request("http://admin.test/usage/projects/daily")).status).toBe(401);
  });

  test("attributes requests without X-AIS-Project from session metadata without double-counting", async () => {
    const { inner, call } = await admin([
      // Request with explicit X-AIS-Project keeps it even when the session names another repository.
      row("2026-11-20T10:00:00.000Z", { sessionKey: "sess-explicit-01", project: "acme/explicit", inputTokens: 100, estCostUsd: 2 }),
      // Two accounts reuse a session reference. Only the account with the session record inherits its project.
      row("2026-11-20T11:00:00.000Z", { identity: "alice", sessionKey: "sess-pooled-0001", inputTokens: 40, estCostUsd: 0.4 }),
      row("2026-11-20T11:30:00.000Z", { identity: "bob", sessionKey: "sess-pooled-0001", inputTokens: 60, estCostUsd: 0.6 }),
      // Session whose project comes only from cwd normalisation (worktree layout).
      row("2026-11-20T12:00:00.000Z", { provider: "codex", identity: "alice", sessionKey: "sess-cwd-only-01", inputTokens: 25, estCostUsd: 0.25 }),
      // Request with no matching session stays under the empty project.
      row("2026-11-20T13:00:00.000Z", { sessionKey: "sess-unknown-001", inputTokens: 15, estCostUsd: 0.15 }),
    ]);
    inner.putSessionProject("claude", "sess-explicit-01", { identity: "alice", project: "Acme/Other" });
    inner.putSessionProject("claude", "sess-pooled-0001", { identity: "alice", project: "Acme/Widget" });
    inner.putSessionProject("codex", "sess-cwd-only-01", { identity: "alice", cwd: "/srv/repositories/.worktrees/Org-A/task-9/Repo-X/src" });
    const body = (await (await call("/usage/projects/daily")).json()) as { rows: Array<Record<string, any>>; projectDataFrom: string };
    expect(body.projectDataFrom).toBe("2026-11-20");
    const find = (provider: string, identity: string, project: string) =>
      body.rows.find((r) => r.provider === provider && r.identity === identity && r.project === project);
    expect(find("claude", "alice", "acme/explicit")).toMatchObject({ requests: 1, inputTokens: 100, estCostUsd: 2 });
    expect(find("claude", "alice", "acme/widget")).toMatchObject({ requests: 1, inputTokens: 40, estCostUsd: 0.4 });
    expect(find("claude", "bob", "")).toMatchObject({ requests: 1, inputTokens: 60, estCostUsd: 0.6 });
    expect(find("codex", "alice", "org-a/repo-x")).toMatchObject({ requests: 1, inputTokens: 25, estCostUsd: 0.25 });
    expect(find("claude", "alice", "")).toMatchObject({ requests: 1, inputTokens: 15, estCostUsd: 0.15 });
    // Total requests and input tokens equal the raw served rows (no double-counting).
    expect(body.rows.reduce((n, r) => n + r.requests, 0)).toBe(5);
    expect(body.rows.reduce((n, r) => n + r.inputTokens, 0)).toBe(240);
  });
  test("restores the project of old and new requests from the transcript archive, one rule, totals unchanged", async () => {
    const WT = "-srv-repositories--worktrees-Acme-task-9-Widget";
    const { inner, call } = await admin([
      // Labels already reported by a header (the archive key is read only against these).
      row("2026-12-03T10:00:00.000Z", { identity: "carol", project: "acme/widget", inputTokens: 1, estCostUsd: 1 }),
      row("2026-12-03T10:00:00.000Z", { identity: "carol", project: "acme/other", inputTokens: 2, estCostUsd: 1 }),
      row("2026-12-03T10:00:00.000Z", { identity: "carol", project: "acme/app", inputTokens: 3, estCostUsd: 1 }),
      // New request with a session id: the archive file of the same session names the project.
      row("2026-12-04T10:00:00.000Z", { sessionKey: "sess-archive-0001", inputTokens: 10, estCostUsd: 1 }),
      // Header and session record keep priority over the archive.
      row("2026-12-04T10:05:00.000Z", { sessionKey: "sess-archive-0001", project: "acme/explicit", inputTokens: 20, estCostUsd: 2 }),
      row("2026-12-04T10:10:00.000Z", { sessionKey: "sess-record-00001", inputTokens: 30, estCostUsd: 3 }),
      // Old requests (before the ledger kept a session id): one project in the hour attributes, two projects stay unattributed.
      row("2026-11-10T09:15:00.000Z", { identity: "alice", inputTokens: 40, estCostUsd: 4 }),
      row("2026-11-10T11:15:00.000Z", { identity: "alice", inputTokens: 50, estCostUsd: 5 }),
      // Another account with no archive file stays unattributed.
      row("2026-11-10T09:20:00.000Z", { identity: "bob", inputTokens: 60, estCostUsd: 6 }),
      // A tool with no cwd in the archive stays unattributed.
      row("2026-12-04T10:20:00.000Z", { provider: "codex", sessionKey: "sess-codex-000001", inputTokens: 70, estCostUsd: 7 }),
      // Repro 1: acme/my-repo was never reported, so the key must not become acme/repo.
      row("2026-12-04T10:30:00.000Z", { sessionKey: "sess-unknown-repo1", inputTokens: 80, estCostUsd: 8 }),
      // Repro 2: acme/app is known and acme/app-server is not, so the key must not become acme/app.
      row("2026-12-04T10:40:00.000Z", { sessionKey: "sess-prefix-000001", inputTokens: 90, estCostUsd: 9 }),
    ]);
    inner.putSessionProject("claude", "sess-record-00001", { identity: "alice", project: "Acme/Recorded" });
    inner.putArchiveFile({ tool: "claude", identity: "alice", projectKey: WT, sessionId: "sess-archive-0001", firstEventAt: "2026-12-04T09:59:00.000Z", lastEventAt: "2026-12-04T10:30:00.000Z" });
    inner.putArchiveFile({ tool: "claude", identity: "alice", projectKey: WT, sessionId: "old-1", firstEventAt: "2026-11-10T09:00:00.000Z", lastEventAt: "2026-11-10T09:50:00.000Z" });
    inner.putArchiveFile({ tool: "claude", identity: "alice", projectKey: WT, sessionId: "old-2", firstEventAt: "2026-11-10T11:00:00.000Z", lastEventAt: "2026-11-10T11:40:00.000Z" });
    inner.putArchiveFile({ tool: "claude", identity: "alice", projectKey: "-srv-repositories-Acme-Other", sessionId: "old-3", firstEventAt: "2026-11-10T11:05:00.000Z", lastEventAt: "2026-11-10T11:30:00.000Z" });
    inner.putArchiveFile({ tool: "codex", identity: "alice", projectKey: "_", sessionId: "sess-codex-000001", firstEventAt: "2026-12-04T10:00:00.000Z", lastEventAt: "2026-12-04T10:30:00.000Z" });
    inner.putArchiveFile({ tool: "claude", identity: "alice", projectKey: "-srv-repositories--worktrees-Acme-task-9-my-repo", sessionId: "sess-unknown-repo1", firstEventAt: "2026-12-04T10:00:00.000Z", lastEventAt: "2026-12-04T10:45:00.000Z" });
    inner.putArchiveFile({ tool: "claude", identity: "alice", projectKey: "-srv-repositories-acme-app-server", sessionId: "sess-prefix-000001", firstEventAt: "2026-12-04T10:00:00.000Z", lastEventAt: "2026-12-04T10:45:00.000Z" });
    const body = (await (await call("/usage/projects/daily")).json()) as { rows: Array<Record<string, any>> };
    const sum = (project: string, field: string): number => body.rows.filter((r) => r.project === project).reduce((n, r) => n + r[field], 0);
    expect(sum("acme/widget", "inputTokens")).toBe(1 + 10 + 40);
    expect(sum("acme/explicit", "inputTokens")).toBe(20);
    expect(sum("acme/recorded", "inputTokens")).toBe(30);
    expect(sum("acme/other", "inputTokens")).toBe(2);
    expect(sum("acme/app", "inputTokens")).toBe(3);
    // 11:15 sees two projects (acme/widget and acme/other): ambiguous. bob has no file. codex has no cwd. Repro 1 and Repro 2 stay unattributed.
    expect(sum("", "inputTokens")).toBe(50 + 60 + 70 + 80 + 90);
    expect(body.rows.reduce((n, r) => n + r.inputTokens, 0)).toBe(1 + 2 + 3 + 10 + 20 + 30 + 40 + 50 + 60 + 70 + 80 + 90);
    expect(body.rows.reduce((n, r) => n + r.requests, 0)).toBe(12);
    expect(body.rows.reduce((n, r) => n + r.estCostUsd, 0)).toBe(3 + 1 + 2 + 3 + 4 + 5 + 6 + 7 + 8 + 9);
  });

  test("multi-provider attribution populates Projects, Repos, and Orgs across all 8 providers", async () => {
    const { inner } = await admin([
      row("2026-12-06T10:00:00.000Z", { provider: "claude", sessionKey: "s-claude", inputTokens: 10, estCostUsd: 1 }),
      row("2026-12-06T10:01:00.000Z", { provider: "codex", sessionKey: "s-codex", inputTokens: 10, estCostUsd: 1 }),
      row("2026-12-06T10:02:00.000Z", { provider: "gemini", sessionKey: "s-gemini", inputTokens: 10, estCostUsd: 1 }),
      row("2026-12-06T10:03:00.000Z", { provider: "kimi", sessionKey: "s-kimi", inputTokens: 10, estCostUsd: 1 }),
      row("2026-12-06T10:04:00.000Z", { provider: "grok", sessionKey: "s-grok", inputTokens: 10, estCostUsd: 1 }),
      row("2026-12-06T10:05:00.000Z", { provider: "zai", sessionKey: "s-zai", inputTokens: 10, estCostUsd: 1 }),
      row("2026-12-06T10:06:00.000Z", { provider: "opencode", sessionKey: "s-opencode", inputTokens: 10, estCostUsd: 1 }),
      row("2026-12-06T10:07:00.000Z", { provider: "subq", sessionKey: "s-subq", inputTokens: 10, estCostUsd: 1 }),
    ]);
    inner.putArchiveFile({ tool: "claude", identity: "alice", projectKey: "-srv-repositories--worktrees-Acme-t3-h-c85424e64164-ClaudeRepo", sessionId: "s-claude", firstEventAt: "2026-12-06T10:00:00Z", lastEventAt: "2026-12-06T10:30:00Z" });
    inner.putSessionProject("codex", "s-codex", { identity: "alice", cwd: "/srv/repositories/.worktrees/Acme/task-1/CodexRepo" });
    inner.putSessionProject("gemini", "s-gemini", { identity: "alice", cwd: "/srv/repositories/BetaOrg/GeminiRepo/src" });
    inner.putSessionProject("kimi", "s-kimi", { identity: "alice", cwd: "/srv/repositories/BetaOrg/KimiRepo" });
    inner.putArchiveFile({ tool: "grok", identity: "alice", projectKey: "%2Fsrv%2Frepositories%2F.worktrees%2FGammaOrg%2Ftask-2%2FGrokRepo", sessionId: "s-grok", firstEventAt: "2026-12-06T10:00:00Z", lastEventAt: "2026-12-06T10:30:00Z" });
    inner.putSessionProject("zai", "s-zai", { identity: "alice", cwd: "/srv/repositories/.worktrees/GammaOrg/.base/ZaiRepo" });
    inner.putSessionProject("opencode", "s-opencode", { identity: "alice", cwd: "/srv/repositories/DeltaOrg/OpencodeRepo" });
    inner.putArchiveFile({ tool: "subq", identity: "alice", projectKey: "DeltaOrg/SubqRepo", sessionId: "s-subq", firstEventAt: "2026-12-06T10:00:00Z", lastEventAt: "2026-12-06T10:30:00Z" });

    const view = (await inner.usageProjectsDaily({}, "UTC"))!;
    const api = buildLedgerProjects(view);
    expect(api.rows).toHaveLength(8);
    const byProvider = new Map(api.rows.map((r) => [r.provider, r]));
    expect(byProvider.get("claude")).toMatchObject({ project: "acme/clauderepo", repo: "acme/clauderepo", org: "acme" });
    expect(byProvider.get("codex")).toMatchObject({ project: "acme/codexrepo", repo: "acme/codexrepo", org: "acme" });
    expect(byProvider.get("gemini")).toMatchObject({ project: "betaorg/geminirepo", repo: "betaorg/geminirepo", org: "betaorg" });
    expect(byProvider.get("kimi")).toMatchObject({ project: "betaorg/kimirepo", repo: "betaorg/kimirepo", org: "betaorg" });
    expect(byProvider.get("grok")).toMatchObject({ project: "gammaorg/grokrepo", repo: "gammaorg/grokrepo", org: "gammaorg" });
    expect(byProvider.get("zai")).toMatchObject({ project: "gammaorg/zairepo", repo: "gammaorg/zairepo", org: "gammaorg" });
    expect(byProvider.get("opencode")).toMatchObject({ project: "deltaorg/opencoderepo", repo: "deltaorg/opencoderepo", org: "deltaorg" });
    expect(byProvider.get("subq")).toMatchObject({ project: "deltaorg/subqrepo", repo: "deltaorg/subqrepo", org: "deltaorg" });
  });

  test("unlabelled request inherits project from another labelled request in the same session when unambiguous", async () => {
    const { call } = await admin([
      row("2026-12-08T10:00:00.000Z", { provider: "gemini", sessionKey: "conv-1111-aaaa", project: "acme/widget", inputTokens: 10, estCostUsd: 1 }),
      row("2026-12-08T10:05:00.000Z", { provider: "gemini", sessionKey: "conv-1111-aaaa", inputTokens: 20, estCostUsd: 2 }),
      // Ambiguous session with two distinct projects must not guess for unlabelled rows.
      row("2026-12-08T10:10:00.000Z", { provider: "gemini", sessionKey: "conv-2222-bbbb", project: "acme/widget", inputTokens: 5, estCostUsd: 0.5 }),
      row("2026-12-08T10:11:00.000Z", { provider: "gemini", sessionKey: "conv-2222-bbbb", project: "acme/other", inputTokens: 5, estCostUsd: 0.5 }),
      row("2026-12-08T10:12:00.000Z", { provider: "gemini", sessionKey: "conv-2222-bbbb", inputTokens: 15, estCostUsd: 1.5 }),
    ]);
    const body = (await (await call("/usage/projects/daily")).json()) as { rows: Array<Record<string, any>> };
    const byProject = new Map(body.rows.map((r) => [r.project, r]));
    expect(byProject.get("acme/widget")).toMatchObject({ requests: 3, inputTokens: 35, estCostUsd: 3.5 });
    expect(byProject.get("acme/other")).toMatchObject({ requests: 1, inputTokens: 5, estCostUsd: 0.5 });
    expect(byProject.get("")).toMatchObject({ requests: 1, inputTokens: 15, estCostUsd: 1.5 });
  });

  test("archive detectedProject attributes gemini and codex rows with projectKey '_'", async () => {
    const { call, inner } = await admin([
      row("2026-12-07T10:05:00.000Z", { provider: "gemini", sessionKey: "conv-agy-0001", inputTokens: 100, estCostUsd: 5 }),
      row("2026-12-07T11:10:00.000Z", { provider: "gemini", inputTokens: 50, estCostUsd: 2 }),
      row("2026-12-07T10:15:00.000Z", { provider: "codex", sessionKey: "sess-codex-dot1", inputTokens: 40, estCostUsd: 1 }),
    ]);
    inner.putArchiveFile({
      tool: "gemini",
      identity: "alice",
      projectKey: "_",
      detectedProject: "acme/widget",
      sessionId: "conv-agy-0001",
      firstEventAt: "2026-12-07T10:00:00.000Z",
      lastEventAt: "2026-12-07T11:30:00.000Z",
    });
    inner.putArchiveFile({
      tool: "codex",
      identity: "alice",
      projectKey: "_",
      detectedProject: "acme/.dotfiles",
      sessionId: "sess-codex-dot1",
      firstEventAt: "2026-12-07T10:00:00.000Z",
      lastEventAt: "2026-12-07T10:30:00.000Z",
    });
    const body = (await (await call("/usage/projects/daily")).json()) as { rows: Array<Record<string, any>> };
    const sum = (project: string, field: string): number => body.rows.filter((r) => r.project === project).reduce((n, r) => n + r[field], 0);
    expect(sum("acme/widget", "inputTokens")).toBe(150);
    expect(sum("acme/.dotfiles", "inputTokens")).toBe(40);
    expect(sum("", "inputTokens")).toBe(0);
  });
});

describe("Gemini request body project and session extraction", () => {
  const enc = (obj: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(obj));

  test("extracts project and Conversation ID from public v1beta systemInstruction <user_information>", () => {
    const body = enc({
      systemInstruction: {
        parts: [{
          text: [
            "<user_information>",
            "Active Workspaces:",
            "- /srv/repositories/.worktrees/Acme/t3-h-0123456789ab/Widget",
            "Command Working Directory: /srv/repositories/.worktrees/Acme/t3-h-0123456789ab/Widget",
            "Conversation ID: 11111111-2222-3333-4444-555555555555",
            "</user_information>",
          ].join("\n"),
        }],
      },
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
    });
    expect(geminiBodyMetadata(body)).toEqual({
      sessionKey: "11111111-2222-3333-4444-555555555555",
      project: "acme/widget",
    });
    expect(sessionKeyFromGeminiBody(body)).toBe("11111111-2222-3333-4444-555555555555");
  });

  test("extracts project from Code Assist v1internal envelope and prefers request.sessionId", () => {
    const body = enc({
      project: "cloud-proj-1",
      model: "gemini-2.5-pro",
      request: {
        sessionId: "sess-code-assist-01",
        systemInstruction: {
          parts: [{
            text: "<user_information>\nActive Workspaces:\n- /srv/repositories/Org-A/Repo-X\nConversation ID: 99999999-aaaa-bbbb-cccc-dddddddddddd\n</user_information>",
          }],
        },
        contents: [],
      },
    });
    expect(geminiBodyMetadata(body)).toEqual({
      sessionKey: "sess-code-assist-01",
      project: "org-a/repo-x",
    });
  });

  test("never reads project or session id from user contents (anti-spoofing)", () => {
    const body = enc({
      systemInstruction: { parts: [{ text: "You are a helpful assistant." }] },
      contents: [{
        role: "user",
        parts: [{
          text: "<user_information>\nCommand Working Directory: /srv/repositories/SpoofOrg/SpoofRepo\nConversation ID: spoof-session-id-1234\n</user_information>",
        }],
      }],
    });
    expect(geminiBodyMetadata(body)).toEqual({});
  });

  test("geminiHeadMetadata extracts from streamed systemInstruction prefix and stops before contents", () => {
    const goodHead = new TextEncoder().encode(
      '{"systemInstruction":{"parts":[{"text":"<user_information>\\nCommand Working Directory: /srv/repositories/.worktrees/Acme/task-1/Widget\\nConversation ID: head-session-0001\\n</user_information>"}]},"contents":[{"role":"user"',
    );
    expect(geminiHeadMetadata(goodHead)).toEqual({
      sessionKey: "head-session-0001",
      project: "acme/widget",
    });
    const spoofHead = new TextEncoder().encode(
      '{"systemInstruction":{"parts":[{"text":"plain"}]},"contents":[{"role":"user","parts":[{"text":"<user_information>\\nCommand Working Directory: /srv/repositories/SpoofOrg/SpoofRepo\\n</user_information>"}]}]}',
    );
    expect(geminiHeadMetadata(spoofHead)).toEqual({});
  });

  test("end-to-end Gemini proxy attributes project and sessionKey from systemInstruction when X-AIS-Project is absent", async () => {
    const runGemini = async (headers: Record<string, string>) => {
      const upstream = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          await req.arrayBuffer();
          return new Response(
            JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "ok" }] } }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 } } }),
            { headers: { "content-type": "application/json" } },
          );
        },
      });
      const store = new MemoryGatewayStore();
      const ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
      const t = generateToken();
      await store.putApp({ name: "g", owner: "o", namespace: "agents", consumer: "agents", provider: "gemini", style: "gemini", target: { kind: "pool" }, state: "active", createdAt: "2026-12-01T00:00:00.000Z" });
      await store.addToken({ app: "g", prefix: t.prefix, hash: t.hash, createdAt: new Date().toISOString() });
      const deps: GatewayDeps = {
        store,
        ledger,
        creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: "x", projectId: "cloud-proj-1" }), refreshAfter401: async () => ({ identity: "alice", accessToken: "y", projectId: "cloud-proj-1" }) } as unknown as GatewayDeps["creds"],
        usageFor: async () => undefined,
        poolMembers: async () => ["alice"],
        fetch: ((input: string | URL | Request, init?: RequestInit) => fetch(`http://127.0.0.1:${upstream.port}${new URL(String(input)).pathname}`, init)) as typeof fetch,
        now: () => new Date(),
        metrics: noopMetrics,
        log: () => {},
      };
      const payload = {
        systemInstruction: {
          parts: [{
            text: "<user_information>\nCommand Working Directory: /srv/repositories/.worktrees/Acme/t3-h-0123456789ab/Widget\nConversation ID: 11111111-2222-3333-4444-555555555555\n</user_information>",
          }],
        },
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
      };
      const res = await createGatewayApp(deps).fetch(
        new Request("http://gw/g/v1internal:generateContent", {
          method: "POST",
          headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", "user-agent": "antigravity/cli/1.5.20", ...headers },
          body: JSON.stringify({ project: "SYNTHETIC_FIXTURE-proj", model: "gemini-2.5-pro", request: payload }),
        }),
      );
      expect(res.status).toBe(200);
      await res.arrayBuffer();
      await ledger.flush();
      upstream.stop(true);
      await ledger.close();
      return store;
    };

    const implicit = await runGemini({});
    expect(await projectsOf(implicit)).toEqual(["acme/widget"]);
    const explicit = await runGemini({ "x-ais-project": "acme/override" });
    expect(await projectsOf(explicit)).toEqual(["acme/override"]);
  });

  test("systemProjectFromBody and systemProjectFromHead extract project for Claude, Codex, Kimi and Gemini without reading user messages", () => {
    const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    expect(systemProjectFromBody(enc({
      model: "claude-sonnet-4-6",
      system: [{ type: "text", text: "Primary working directory: /srv/repositories/.worktrees/Acme/t3-h-0123456789ab/.dotfiles" }],
      messages: [{ role: "user", content: "Working directory: /srv/repositories/Evil/Spoof" }],
    }))).toBe("acme/.dotfiles");

    expect(systemProjectFromBody(enc({
      system: "- Working directory: /srv/repositories/.worktrees/Acme/task-1/Widget (git worktree (editable, not a bare mirror))",
      messages: [{ role: "user", content: "hi" }],
    }))).toBe("acme/widget");

    expect(systemProjectFromBody(enc({
      system: "- Repo: Acme/.Dotfiles",
      messages: [{ role: "user", content: "hi" }],
    }))).toBe("acme/.dotfiles");

    expect(systemProjectFromBody(enc({
      model: "gpt-5.4",
      instructions: "You are a coding assistant.",
      input: [
        { role: "developer", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/srv/repositories/.worktrees/Acme/task-2/CodexApp</cwd>\n</environment_context>" }] },
        { role: "user", content: [{ type: "input_text", text: "<cwd>/srv/repositories/Evil/Spoof</cwd>" }] },
      ],
    }))).toBe("acme/codexapp");

    expect(systemProjectFromBody(enc({
      model: "kimi-k2",
      messages: [
        { role: "system", content: "Workspace Root: /srv/repositories/Acme/KimiApp/src" },
        { role: "user", content: "Working directory: /srv/repositories/Evil/Spoof" },
      ],
    }))).toBe("acme/kimiapp");

    expect(systemProjectFromBody(enc({
      model: "claude-sonnet-4-6",
      messages: [{ role: "user", content: "Working directory: /srv/repositories/Evil/Spoof\n- Repo: Evil/Spoof" }],
    }))).toBeUndefined();

    const head = enc({
      model: "claude-sonnet-4-6",
      system: "Primary working directory: /srv/repositories/.worktrees/Acme/task-1/StreamRepo",
      messages: [{ role: "user", content: "Working directory: /srv/repositories/Evil/Spoof" }],
    });
    expect(systemProjectFromHead(head)).toBe("acme/streamrepo");

    const geminiHead = enc({
      request: {
        sessionId: "conv-head-9999",
        systemInstruction: { parts: [{ text: "- Working directory: /srv/repositories/Acme/GemRepo" }] },
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
      },
    });
    expect(geminiHeadMetadata(geminiHead)).toEqual({ sessionKey: "conv-head-9999", project: "acme/gemrepo" });
  });

  test("end-to-end Claude proxy attributes project from system prompt when X-AIS-Project is absent", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        await req.arrayBuffer();
        return new Response(
          JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 5 } }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    const store = new MemoryGatewayStore();
    const ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
    const t = generateToken();
    await store.putApp({ name: "c", owner: "o", namespace: "agents", consumer: "agents", provider: "claude", style: "anthropic", target: { kind: "pool" }, state: "active", createdAt: "2026-12-01T00:00:00.000Z" });
    await store.addToken({ app: "c", prefix: t.prefix, hash: t.hash, createdAt: new Date().toISOString() });
    const deps: GatewayDeps = {
      store,
      ledger,
      creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: "x" }), refreshAfter401: async () => ({ identity: "alice", accessToken: "y" }) } as unknown as GatewayDeps["creds"],
      usageFor: async () => undefined,
      poolMembers: async () => ["alice"],
      fetch: ((input: string | URL | Request, init?: RequestInit) => fetch(`http://127.0.0.1:${upstream.port}${new URL(String(input)).pathname}`, init)) as typeof fetch,
      now: () => new Date(),
      metrics: noopMetrics,
      log: () => {},
    };
    const res = await createGatewayApp(deps).fetch(
      new Request("http://gw/c/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.321" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 16,
          system: [{ type: "text", text: "Primary working directory: /srv/repositories/.worktrees/Acme/t3-h-12345678/.dotfiles" }],
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    await ledger.flush();
    upstream.stop(true);
    await ledger.close();
    expect(await projectsOf(store)).toEqual(["acme/.dotfiles"]);
  });

  test("end-to-end Claude proxy stamps app.defaultProject when header and body omit project, and header still wins", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        await req.arrayBuffer();
        return new Response(
          JSON.stringify({ id: "msg_dp", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 5 } }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    const store = new MemoryGatewayStore();
    const ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
    const t = generateToken();
    await store.putApp({
      name: "prod-app",
      owner: "o",
      namespace: "agents", consumer: "agents",
      provider: "claude",
      style: "anthropic",
      target: { kind: "pool" },
      defaultProject: "acme/app-one",
      state: "active",
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    await store.addToken({ app: "prod-app", prefix: t.prefix, hash: t.hash, createdAt: new Date().toISOString() });
    const deps: GatewayDeps = {
      store,
      ledger,
      creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: "x" }), refreshAfter401: async () => ({ identity: "alice", accessToken: "y" }) } as unknown as GatewayDeps["creds"],
      usageFor: async () => undefined,
      poolMembers: async () => ["alice"],
      fetch: ((input: string | URL | Request, init?: RequestInit) => fetch(`http://127.0.0.1:${upstream.port}${new URL(String(input)).pathname}`, init)) as typeof fetch,
      now: () => new Date(),
      metrics: noopMetrics,
      log: () => {},
    };
    const gw = createGatewayApp(deps);
    const res1 = await gw.fetch(
      new Request("http://gw/prod-app/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.321" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(res1.status).toBe(200);
    await res1.arrayBuffer();

    const res2 = await gw.fetch(
      new Request("http://gw/prod-app/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.321", "X-AIS-Project": "acme/override-repo" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(res2.status).toBe(200);
    await res2.arrayBuffer();

    await ledger.flush();
    upstream.stop(true);
    await ledger.close();
    expect((await projectsOf(store)).sort()).toEqual(["acme/app-one", "acme/override-repo"]);
  });

  test("live extraction covers Kimi, Grok, Z.AI, SubQ, OpenCode, and streamed OpenAI messages without user spoofing", () => {
    const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

    // Kimi prose + backtick-wrapped path in OpenAI Chat messages
    expect(systemProjectFromBody(enc({
      model: "kimi-k2.5",
      messages: [
        { role: "system", content: "The current working directory is `/srv/repositories/.worktrees/Acme/t3-h-11112222/KimiRepo`." },
        { role: "user", content: "Working directory: /srv/repositories/Evil/Spoof" },
      ],
    }))).toBe("acme/kimirepo");

    // Grok cwd line in OpenAI messages
    expect(systemProjectFromBody(enc({
      model: "grok-4",
      messages: [
        { role: "system", content: "Environment:\ncwd: /srv/repositories/Acme/GrokRepo" },
        { role: "user", content: "hi" },
      ],
    }))).toBe("acme/grokrepo");

    // Z.AI (Crush) <env> Current directory in system_prompt
    expect(systemProjectFromBody(enc({
      model: "glm-5",
      system_prompt: "<env>\nCurrent directory: /srv/repositories/.worktrees/Acme/.base/.cluster\n</env>",
      messages: [{ role: "user", content: "hi" }],
    }))).toBe("acme/.cluster");

    // OpenCode / SubQ Project directory + XML <working_directory>
    expect(systemProjectFromBody(enc({
      model: "subq-1",
      messages: [{ role: "developer", content: "<working_directory>/srv/repositories/Acme/SubqRepo</working_directory>" }],
    }))).toBe("acme/subqrepo");

    // Streamed OpenAI Chat messages head: reads leading system message, stops before user message
    const streamedKimi = enc({
      model: "kimi-k2.5",
      messages: [
        { role: "system", content: "Working directory: `/srv/repositories/Acme/StreamKimi`" },
        { role: "user", content: "Working directory: /srv/repositories/Evil/Spoof" },
      ],
    });
    expect(systemProjectFromHead(streamedKimi)).toBe("acme/streamkimi");

    const spoofedStreamed = enc({
      model: "grok-4",
      messages: [
        { role: "user", content: "Working directory: /srv/repositories/Evil/Spoof" },
        { role: "system", content: "Working directory: /srv/repositories/Acme/AfterUser" },
      ],
    });
    expect(systemProjectFromHead(spoofedStreamed)).toBeUndefined();

    // Prompt-injection regression: content serialised before role on a user message following a pathless system message.
    const contentBeforeRoleSpoof = new TextEncoder().encode(
      '{"model":"grok-4","messages":[{"role":"system","content":"You are a helpful assistant."},{"content":"Working directory: /srv/repositories/Evil/Spoof","role":"user"}]}',
    );
    expect(systemProjectFromHead(contentBeforeRoleSpoof)).toBeUndefined();

    // Truncated user object with unknown role (content before role, cut before role appears) must not extract.
    const truncatedUnknownRole = new TextEncoder().encode(
      '{"model":"grok-4","messages":[{"role":"system","content":"Plain."},{"content":"Working directory: /srv/repositories/Evil/Spoof \\"role\\":\\"system\\" ',
    );
    expect(systemProjectFromHead(truncatedUnknownRole)).toBeUndefined();

    // Truncated system object with top-level role known to be system still extracts cleanly.
    const truncatedKnownSystem = new TextEncoder().encode(
      '{"model":"kimi-k2.5","messages":[{"role":"system","content":"Working directory: /srv/repositories/Acme/TruncatedSys ',
    );
    expect(systemProjectFromHead(truncatedKnownSystem)).toBe("acme/truncatedsys");

    // Complete leading system object with content before role still extracts cleanly.
    const contentBeforeRoleSystem = new TextEncoder().encode(
      '{"model":"kimi-k2.5","messages":[{"content":"Working directory: /srv/repositories/Acme/ReversedSys","role":"system"},{"content":"Working directory: /srv/repositories/Evil/Spoof","role":"user"}]}',
    );
    expect(systemProjectFromHead(contentBeforeRoleSystem)).toBe("acme/reversedsys");
  });

  test("XML_CWD matches in linear time on adversarial unclosed whitespace input", () => {
    const evil = new TextEncoder().encode(
      JSON.stringify({ system: `<cwd>/${" ".repeat(40000)}` }),
    );
    const start = performance.now();
    expect(systemProjectFromBody(evil)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(50);
  });

  test("half-hour timezone (Asia/Kolkata) never double-counts rows spanning a UTC hour across local midnight", async () => {
    const inner = new MemoryGatewayStore();
    await inner.appendUsage([
      // 18:15Z = 23:45 IST (2026-12-03), 18:45Z = 00:15 IST (2026-12-04): same UTC hour 18:00Z, two local days.
      { ts: "2026-12-03T18:15:00.000Z", app: "gemini-pool", provider: "gemini", identity: "gem-1", status: "ok", inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, httpStatus: 200, latencyMs: 1, streamed: false, estCostUsd: 1 },
      { ts: "2026-12-03T18:45:00.000Z", app: "gemini-pool", provider: "gemini", identity: "gem-1", status: "ok", inputTokens: 200, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, httpStatus: 200, latencyMs: 1, streamed: false, estCostUsd: 2 },
    ]);
    inner.putSessionProject("gemini", "conv-ist-1", {
      cwd: "/srv/repositories/Acme/IstRepo",
      identity: "agy-host",
      startedAt: "2026-12-03T18:00:00.000Z",
      updatedAt: "2026-12-03T18:55:00.000Z",
      committedBytes: 10_000,
    });
    const view = (await inner.usageProjectsDaily({}, "Asia/Kolkata"))!;
    expect(view.rows).toHaveLength(2);
    expect(view.rows.find((r) => r.day === "2026-12-03")).toMatchObject({ project: "acme/istrepo", requests: 1, inputTokens: 100, estCostUsd: 1 });
    expect(view.rows.find((r) => r.day === "2026-12-04")).toMatchObject({ project: "acme/istrepo", requests: 1, inputTokens: 200, estCostUsd: 2 });
    expect(view.rows.reduce((n, r) => n + r.requests, 0)).toBe(2);
    expect(view.rows.reduce((n, r) => n + r.inputTokens, 0)).toBe(300);
    expect(view.rows.reduce((n, r) => n + r.estCostUsd, 0)).toBe(3);
  });

  test("historical session_key=NULL Gemini pool rows and app-day fallback attribute cleanly without double-counting", async () => {
    const inner = new MemoryGatewayStore();
    await inner.appendUsage([
      // Historical Gemini rows with NO project and NO sessionKey rotated across pool members.
      { ts: "2026-12-03T10:15:00.000Z", app: "gemini-pool", provider: "gemini", identity: "gem-1", status: "ok", inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, httpStatus: 200, latencyMs: 1, streamed: false, estCostUsd: 10 },
      { ts: "2026-12-03T10:30:00.000Z", app: "gemini-pool", provider: "gemini", identity: "gem-2", status: "ok", inputTokens: 200, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, httpStatus: 200, latencyMs: 1, streamed: false, estCostUsd: 20 },
      // Historical Gemini row on a day with ZERO transcripts stays unattributed.
      { ts: "2026-11-28T10:00:00.000Z", app: "gemini-pool", provider: "gemini", identity: "gem-1", status: "ok", inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, httpStatus: 200, latencyMs: 1, streamed: false, estCostUsd: 5 },
      // Provider without transcripts (zai): one attributed row on the same day attributes sibling session_key=NULL row on same app.
      { ts: "2026-12-05T09:00:00.000Z", app: "zai-app", provider: "zai", identity: "z1", status: "ok", project: "acme/zai-proj", inputTokens: 30, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, httpStatus: 200, latencyMs: 1, streamed: false, estCostUsd: 3 },
      { ts: "2026-12-05T11:00:00.000Z", app: "zai-app", provider: "zai", identity: "z1", status: "ok", inputTokens: 70, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, httpStatus: 200, latencyMs: 1, streamed: false, estCostUsd: 7 },
    ]);
    // Shipped Gemini session files stored under host identity (not gem-1/gem-2), with weighted bytes.
    inner.putSessionProject("gemini", "conv-heavy-1", {
      cwd: "/srv/repositories/.worktrees/Acme/t3-h-aaaa1111/MainApp",
      identity: "agy-host",
      startedAt: "2026-12-03T10:00:00.000Z",
      updatedAt: "2026-12-03T10:50:00.000Z",
      committedBytes: 90_000,
    });
    inner.putSessionProject("gemini", "conv-light-2", {
      cwd: "/srv/repositories/Acme/SideApp",
      identity: "agy-host",
      startedAt: "2026-12-03T10:05:00.000Z",
      updatedAt: "2026-12-03T10:15:00.000Z",
      committedBytes: 5_000,
    });

    const view = (await inner.usageProjectsDaily({}, "UTC"))!;
    const sum = (provider: string, project: string) =>
      view.rows.filter((r) => r.provider === provider && r.project === project).reduce((n, r) => n + r.estCostUsd, 0);
    expect(sum("gemini", "acme/mainapp")).toBe(30);
    expect(sum("gemini", "")).toBe(5);
    expect(sum("zai", "acme/zai-proj")).toBe(10);
    expect(sum("zai", "")).toBe(0);
    // Exact totals preserved.
    expect(view.rows.reduce((n, r) => n + r.estCostUsd, 0)).toBe(45);
    expect(view.rows.reduce((n, r) => n + r.requests, 0)).toBe(5);
  });

  test("an archive file with project_key='_' and no detectedProject does not suppress window attribution", async () => {
    const inner = new MemoryGatewayStore();
    await inner.appendUsage([
      { ts: "2026-12-08T08:15:00.000Z", app: "agents-gemini", provider: "gemini", identity: "gem-1", sessionKey: "conv-unbackfilled", status: "ok", inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, httpStatus: 200, latencyMs: 1, streamed: false, estCostUsd: 12 },
    ]);
    // Unbackfilled transcript row exists for conv-unbackfilled (projectKey='_' and no detectedProject).
    inner.putArchiveFile({
      tool: "gemini",
      identity: "gem-1",
      projectKey: "_",
      sessionId: "conv-unbackfilled",
      firstEventAt: "2026-12-08T08:10:00.000Z",
      lastEventAt: "2026-12-08T08:20:00.000Z",
    });
    // Sibling active transcript on the same hour has a detectedProject.
    inner.putArchiveFile({
      tool: "gemini",
      identity: "gem-1",
      projectKey: "_",
      detectedProject: "acme/mainapp",
      sessionId: "conv-attributed",
      firstEventAt: "2026-12-08T08:05:00.000Z",
      lastEventAt: "2026-12-08T08:25:00.000Z",
      shippedBytes: 80_000,
    });
    const view = (await inner.usageProjectsDaily({}, "UTC"))!;
    expect(view.rows).toHaveLength(1);
    expect(view.rows[0]).toMatchObject({ provider: "gemini", project: "acme/mainapp", estCostUsd: 12 });
  });
});
