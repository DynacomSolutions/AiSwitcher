// End-to-end: three skeleton-to-data shifts that the owner found live on 3 Dec 2026 (v0.5.186), in the built WebUI, real Chromium over CDP.
//
// Not picked up by plain `bun test` (the file name has no .test. part). Run from the repo root with:
//   (cd apps/web && pnpm install --frozen-lockfile && pnpm build) && bun test ./apps/web/test/skeleton-shift.e2e.ts
// Env: AIS_E2E_CHROMIUM (binary), AIS_E2E_EVIDENCE (dir for screenshots), AIS_WEB_E2E_SCRATCH (run folder), AIS_WEB_DIST (build folder).
//
// 1. /sessions: the gateway answers late (2.5 s) with 11 rows. The skeleton must not paint more rows than a table can lose.
//    A second visit paints the row count of the last answer, so the table bottom holds. A first visit paints a small default and only grows.
// 2. Usage Projects, Repos, Orgs: the skeleton row has the height of a loaded row, so the table bottom holds at the switch.
// 3. /identities: several providers, pools with members, and the reads (registry, pools, login, limits, reset setting, usage) arriving in
//    steps. What a reader reads (provider titles, pool boxes, cards) moves at most 4 px from the first frame it exists, and the layout-shift
//    score of the load stays under 0.005.
//
// No daemon runs here. A static server serves apps/web/dist and answers the API routes with synthetic data (each credential-shaped name
// carries SYNTHETIC_FIXTURE).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { Cdp, type Session } from "../../chrome-extension/test/e2e/cdp.ts";

const repoRoot = join(import.meta.dir, "../../..");
const distDir = process.env.AIS_WEB_DIST ?? join(repoRoot, "apps/web/dist");
const chromium = process.env.AIS_E2E_CHROMIUM
  ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/local/bin/chromium"].find(p => existsSync(p));
const evidence = process.env.AIS_E2E_EVIDENCE;
const scratchRoot = process.env.AIS_WEB_E2E_SCRATCH ?? join(repoRoot, "apps/web/node_modules/.cache/ais-web-e2e");

const NOW = Date.now();
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const dayKey = (back: number) => iso(-back * 86_400_000).slice(0, 10);
const H = 3_600_000;

/* ----------------------------------- fixtures ----------------------------------- */

const minutesAgo = (m: number) => iso(-m * 60_000);
const sessionRow = (n: number) => {
  const provider = ["claude", "codex", "grok"][n % 3]!;
  const identity = `SYNTHETIC_FIXTURE-id-${n % 4}`;
  return {
    sessionId: `11111111-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`, app: `synthetic-app-${n % 5}`, provider, identity,
    identities: [{ identity, requests: 4, firstSeen: minutesAgo(n * 10 + 30), lastSeen: minutesAgo(n * 10) }],
    client: null, startedAt: minutesAgo(n * 10 + 30), lastRequestAt: minutesAgo(n * 10), requests: 4 + n, failedRequests: 0, active: n < 3,
    transcript: { status: "not-served", node: null, note: "transcript on node unknown node: not served yet" },
  };
};
const SESSION_ROWS = Array.from({ length: 11 }, (_, i) => sessionRow(i));

const PROVIDERS = ["anthropic", "openai"];
const MODELS = ["synthetic-model-a"];
const APPS = ["synthetic-app-1"];
const USAGE_IDS = PROVIDERS.flatMap((p) => [1, 2].map((n) => ({ provider: p, name: `SYNTHETIC_FIXTURE-${p}-${n}` })));
const identityDto = (name: string) => ({ name, label: name, configDir: `/x/${name}`, configDirExists: true, effectiveColour: "#3366cc" });

function cube() {
  const days = 10;
  const rows: { day: number; id: (typeof USAGE_IDS)[number] }[] = [];
  for (let d = 0; d < days; d++) for (const id of USAGE_IDS) rows.push({ day: d, id });
  const dict = {
    day: Array.from({ length: days }, (_, i) => dayKey(days - 1 - i)), provider: PROVIDERS, identity: USAGE_IDS.map((i) => i.name), pool: [] as string[],
    app: APPS, consumer: [] as string[], model: MODELS, source: ["gateway"], costKind: ["estimate"],
  };
  return {
    generatedAt: iso(0), zone: "UTC", dayRule: "synthetic", from: dayKey(days - 1), to: dayKey(0), noModelLabel: "(no model reported)", modelRule: "synthetic", appRule: "synthetic", costRule: "synthetic",
    gatewayAppGrain: true, segments: [{ from: dayKey(days - 1), to: dayKey(0), grain: "day" }], rows: rows.length, dict,
    columns: {
      day: rows.map((r) => r.day), provider: rows.map((r) => PROVIDERS.indexOf(r.id.provider)), identity: rows.map((r) => dict.identity.indexOf(r.id.name)), pool: rows.map(() => -1),
      app: rows.map(() => 0), consumer: rows.map(() => -1), model: rows.map(() => 0), source: rows.map(() => 0), costKind: rows.map(() => 0),
      input: rows.map(() => 1_000_000), output: rows.map(() => 200_000), cacheRead: rows.map(() => 5_000_000), cacheWrite: rows.map(() => 300_000), reasoning: rows.map(() => 0), messages: rows.map(() => 12), cost: rows.map(() => 1.25),
    },
    errors: [],
  };
}
const usageDoc = () => ({
  results: [
    // The members of the pools of the Identities fixture carry per-day figures, so a pooled total has no partial warning.
    ...[["claude", ...CLAUDE_IDS.slice(0, 3)], ["codex", ...CODEX_IDS.slice(0, 2)]].flatMap(([tool, ...names]) => names.map((name) => ({
      provider: tool === "claude" ? "anthropic" : "openai", identity: { name: name!, label: name!, configDir: `/x/${name}` },
      report: { entries: [], totalInput: 10, totalOutput: 10, totalCacheRead: 10, totalCacheWrite: 10, totalMessages: 3, totalCost: 1 },
      dateSpan: { firstMs: NOW - 86_400_000, lastMs: NOW },
      dailyTotals: { [dayKey(0)]: [1000, 200, 3000, 100, 5, 0.5] as [number, number, number, number, number, number] },
    }))),
    ...USAGE_IDS.map((id) => ({
    provider: id.provider, identity: { name: id.name, label: id.name, configDir: `/x/${id.name}` },
    report: { entries: [], totalInput: 10, totalOutput: 10, totalCacheRead: 10, totalCacheWrite: 10, totalMessages: 3, totalCost: 1 },
    dateSpan: { firstMs: NOW - 86_400_000, lastMs: NOW },
  }))],
  generatedAt: iso(0),
});
/** The live shape: one unlabelled ledger row. */
const projectsDoc = () => ({
  rows: [{ path: "", project: "", source: "ledger", provider: "anthropic", identity: USAGE_IDS[0]!.name, tool: "claude", date: dayKey(0), cost: 12.5, input: 90_000, output: 4_000, cacheRead: 0, cacheWrite: 0, messages: 40, lastMs: NOW - 3_600_000 }],
  generatedAt: iso(0), source: "gateway-ledger", complete: true,
});
/** Labelled ledger rows (repositories and organisations). */
const projectsManyDoc = () => ({
  rows: Array.from({ length: 6 }, (_, i) => ({ path: "", project: `synthetic-org-${i % 3}/synthetic-repo-${i}`, source: "ledger", provider: "anthropic", identity: USAGE_IDS[i % 2]!.name, tool: "claude", date: dayKey(i), cost: 3 + i, input: 1000 * (i + 1), output: 500 * (i + 1), cacheRead: 0, cacheWrite: 0, messages: 5, lastMs: NOW - i * 3_600_000 })),
  generatedAt: iso(0), source: "gateway-ledger", complete: true,
});

// Identities: three providers, two pools with members, direct and retired accounts.
const POOL_CLAUDE = "SYNTHETIC_FIXTURE-claude-pool";
const POOL_CODEX = "SYNTHETIC_FIXTURE-codex-pool";
const CLAUDE_IDS = ["a", "b", "c", "d", "e"].map((s) => `SYNTHETIC_FIXTURE-claude-${s}`);
const CODEX_IDS = ["a", "b", "c", "d"].map((s) => `SYNTHETIC_FIXTURE-codex-${s}`);
const KIMI_IDS = ["a", "b"].map((s) => `SYNTHETIC_FIXTURE-kimi-${s}`);
const REGISTRIES = [
  { toolName: "claude", path: "p", identities: CLAUDE_IDS.map(identityDto) },
  { toolName: "codex", path: "p", identities: CODEX_IDS.map(identityDto) },
  { toolName: "kimi", path: "p", identities: KIMI_IDS.map(identityDto) },
];
/** plain: two windows on every card and no reset credit. live: Codex cards carry reset credits and the pools carry the automatic reset setting. */
let idShape: "plain" | "live" = "plain";
const limitRow = (toolName: string, provider: string, name: string, i: number) => ({
  toolName, provider, identity: { name, label: name, configDir: "synthetic" }, status: "live", capturedAt: iso(-60_000), plan: i % 2 ? "Max" : "Plus",
  windows: [
    { label: "Session", category: "session", usedPercent: 10 + i * 7, resetsAtMs: NOW + 2 * H },
    { label: "Week", category: "week", usedPercent: 20 + i * 5, resetsAtMs: NOW + 70 * H },
  ],
  ...(idShape === "live" && toolName === "codex" && i % 2 === 0 ? { manualReset: { availableCount: 2, label: "Full reset", creditExpiries: [{ id: `RateLimitResetCredit_SYNTHETIC_FIXTURE_${i}`, label: "Full reset", endsAt: iso(5 * 86_400_000) }] } } : {}),
});
const limitsDoc = () => ({
  cached: false, fetchedAt: iso(0),
  results: [
    ...CLAUDE_IDS.map((n, i) => limitRow("claude", "anthropic", n, i)),
    ...CODEX_IDS.map((n, i) => limitRow("codex", "openai", n, i)),
    ...KIMI_IDS.map((n, i) => limitRow("kimi", "kimi", n, i)),
  ],
});
const autoResetDoc = () => idShape === "plain" ? { configured: false } : {
  configured: true,
  providers: [
    { provider: "claude", supported: true, memberClaims: {}, pools: [{ name: POOL_CLAUDE, enabled: true, members: CLAUDE_IDS.slice(0, 3) }] },
    { provider: "codex", supported: true, memberClaims: {}, pools: [{ name: POOL_CODEX, enabled: false, members: CODEX_IDS.slice(0, 2) }] },
  ],
};
const POOLS = {
  todayKey: dayKey(0), weekStartKey: dayKey(6),
  pools: [
    { tool: "claude", name: POOL_CLAUDE, active: CLAUDE_IDS[0], members: CLAUDE_IDS.slice(0, 3).map((name) => ({ name, allowed: true })) },
    { tool: "codex", name: POOL_CODEX, active: CODEX_IDS[0], members: CODEX_IDS.slice(0, 2).map((name) => ({ name, allowed: true })) },
  ],
  gateway: { today: { configured: true, rows: [] }, week: { configured: true, rows: [] } },
};
const AUTH = {
  entries: [
    ...CLAUDE_IDS.map((identity) => ({ toolName: "claude", identity, kind: "oauth", state: "ok", fixable: [] })),
    ...CODEX_IDS.map((identity) => ({ toolName: "codex", identity, kind: "oauth", state: "ok", fixable: [] })),
    ...KIMI_IDS.map((identity) => ({ toolName: "kimi", identity, kind: "oauth", state: "ok", fixable: [] })),
  ],
};

/* ----------------------------------- stub server ----------------------------------- */

let DELAYS: Record<string, number> = {};
let statusDelay = 0;
let gatewayRows = SESSION_ROWS;
let projectsShape: "live" | "many" = "live";
const answered = new Set<string>();
const DOCS: Record<string, () => unknown> = {
  "/api/usage": usageDoc,
  "/api/usage/series": cube,
  "/api/usage/projects": () => (projectsShape === "live" ? projectsDoc() : projectsManyDoc()),
  "/api/sessions/gateway": () => ({
    sessions: gatewayRows, total: gatewayRows.length, activeCount: gatewayRows.filter((r) => r.active).length, truncated: false, days: 30,
    rule: "gateway sessions active in the last 10 min", error: null, asOf: iso(0),
  }),
  "/api/sessions/tree": () => ({ tools: [], generatedAt: iso(0), days: 30, cached: false, stale: false }),
  "/api/transcripts/sessions": () => ({ enabled: true, days: 30, sessions: [], nodes: [], generatedAt: iso(0) }),
  "/api/identities": () => ({ registries: REGISTRIES }),
  "/api/pools/usage": () => POOLS,
  "/api/auth": () => AUTH,
  "/api/auth/refresh": () => ({ results: [], rows: [], gateway: { state: "ok" } }),
  "/api/limits": limitsDoc,
  "/api/limits/auto-reset": autoResetDoc,
};

let server: ReturnType<typeof Bun.serve> | undefined;
let runDir = "";
let shortTmp = "";
let chrome: ReturnType<typeof Bun.spawn> | undefined;
let cdp: Cdp | undefined;
let page: Session;
let base = "";

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function serve(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const doc = DOCS[url.pathname];
  if (doc) {
    await sleep(DELAYS[url.pathname] ?? 0);
    answered.add(url.pathname);
    return json(doc());
  }
  if (url.pathname === "/api/gateway/usage") return json({ configured: false, rows: [] });
  if (url.pathname === "/api/status") {
    await sleep(statusDelay);
    return json({ ok: true, version: "0.0.0-synthetic", sessionsSource: "store", ...(statusDelay > 0 ? { aisHome: "/synthetic/ais-home" } : {}) });
  }
  if (url.pathname.startsWith("/api/")) return json({ error: "not part of this test" }, 404);
  const file = normalize(join(distDir, url.pathname));
  if (file.startsWith(distDir) && extname(file) && (await Bun.file(file).exists())) {
    return new Response(Bun.file(file), { headers: { "content-type": MIME[extname(file)] ?? "application/octet-stream" } });
  }
  return new Response(Bun.file(join(distDir, "index.html")), { headers: { "content-type": MIME[".html"]! } });
}

async function waitFor<T>(what: string, ms: number, fn: () => Promise<T | undefined | false>): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

async function setViewport(width: number, height: number, mobile: boolean): Promise<void> {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  await page.send("Emulation.setTouchEmulationEnabled", { enabled: mobile });
}

async function shot(name: string): Promise<void> {
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  const r = await page.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
  await writeFile(join(evidence, name), Buffer.from(r.data, "base64"));
}

/**
 * The recorder samples on every frame from the first paint. Per frame it keeps the bottom and the row count of the main table,
 * the height of its first body row, and the top of every named block: the title, the filter bar, the tab row, each provider section,
 * each pool box and each account card. It also sums the layout-shift score of the load (input shifts excluded; there is none here).
 */
const RECORDER = `(() => { window.__f = []; window.__ls = 0;
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) { window.__ls += e.value; (window.__lsrc = window.__lsrc || []).push(e.value.toFixed(4) + ' ' + (e.sources || []).map((x) => (x.node && x.node.nodeType === 1 ? x.node.tagName + '.' + String(x.node.className).slice(0, 30) + ' [' + x.node.textContent.slice(0, 40) + ']' : '?') + ' ' + Math.round(x.previousRect.y) + '>' + Math.round(x.currentRect.y) + ' h' + Math.round(x.previousRect.height) + '>' + Math.round(x.currentRect.height)).join(' | ')); } }).observe({ type: 'layout-shift', buffered: true }); } catch (e) {}
  const r = (v) => Math.round(v * 10) / 10;
  const f = () => { const m = document.querySelector('main'); if (m) {
    const t = m.querySelector('main table'); const body = t ? [...t.querySelectorAll('tbody tr')] : [];
    const k = {};
    const put = (key, el) => { if (el) k[key] = r(el.getBoundingClientRect().top); };
    put('title', m.querySelector('h1')); put('filters', m.querySelector('[role=group][aria-label=Filters]')); put('tabs', m.querySelector('nav[aria-label="Page sections"]'));
    put('views', m.querySelector('[role=group][aria-label=View], [role=tablist]'));
    for (const e of m.querySelectorAll('[data-slot=provider-section]')) put('section:' + e.getAttribute('aria-label'), e);
    for (const e of m.querySelectorAll('[data-slot=pool-group]')) put('pool:' + e.getAttribute('aria-label'), e);
    for (const e of m.querySelectorAll('[data-slot=account-row][data-key], [data-slot=card][data-key]')) put('card:' + e.getAttribute('data-key'), e);
    const hh = {}; for (const sel of ['pool-summary-loading', 'pool-summary', 'pool-usage-loading', 'limits-section', 'login-section', 'auto-reset', 'pool-members-loading']) { const e = m.querySelector('[data-slot=' + sel + ']'); if (e) hh[sel] = r(e.getBoundingClientRect().height); }
    const pg = m.querySelector('[data-slot=pool-group]'); if (pg) hh.poolGroup = r(pg.getBoundingClientRect().height);
    const cd = m.querySelector('[data-slot=pool-group] [data-key]'); if (cd) hh.card = r(cd.getBoundingClientRect().height);
    const ps = m.querySelector('[data-slot=pool-group]'); if (ps) hh.poolKids = [...ps.children].map((c) => Math.round(c.getBoundingClientRect().height)).join(',');
    window.__f.push({ hh,  t: performance.now(), bottom: t ? r(t.getBoundingClientRect().bottom) : null, rows: body.length, rowH: body[0] ? r(body[0].getBoundingClientRect().height) : null, skel: m.querySelectorAll('[data-slot=skeleton], .animate-pulse').length, doc: r(document.documentElement.scrollHeight), k });
  } requestAnimationFrame(f); };
  requestAnimationFrame(f); })();`;

type Frame = { hh: Record<string, number | string>; t: number; bottom: number | null; rows: number; rowH: number | null; skel: number; doc: number; k: Record<string, number> };

beforeAll(async () => {
  if (!chromium) throw new Error("no Chromium found; set AIS_E2E_CHROMIUM");
  if (!existsSync(join(distDir, "index.html"))) throw new Error(`apps/web is not built (${distDir}/index.html missing); run pnpm build in apps/web`);
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: serve });
  base = `http://127.0.0.1:${server.port}`;
  await mkdir(scratchRoot, { recursive: true });
  runDir = await mkdtemp(join(scratchRoot, "ais-web-skeleton-shift-e2e-"));
  shortTmp = await mkdtemp(join(existsSync("/dev/shm") ? "/dev/shm" : scratchRoot, "ais-ss-"));
  chrome = Bun.spawn([
    chromium, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--user-data-dir=${join(runDir, "profile")}`, "--remote-debugging-port=0", "about:blank",
  ], { stdout: "ignore", stderr: Bun.file(join(runDir, "chromium.log")), env: { ...process.env, TMPDIR: shortTmp } });
  const wsUrl = await waitFor("DevToolsActivePort", 45_000, async () => {
    const f = Bun.file(join(runDir, "profile", "DevToolsActivePort"));
    if (!(await f.exists())) return undefined;
    const [p, path] = (await f.text()).trim().split("\n");
    return p && path ? `ws://127.0.0.1:${p}${path}` : undefined;
  });
  cdp = await Cdp.connect(wsUrl);
  const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string }[] }>("Target.getTargets");
  const tab = targetInfos.find(t => t.type === "page");
  if (!tab) throw new Error("no page target");
  page = await cdp.attach(tab.targetId);
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: RECORDER });
}, 120_000);

afterAll(async () => {
  try { cdp?.close(); } catch { /* gone */ }
  if (chrome) { chrome.kill(); await chrome.exited; }
  if (server) await server.stop(true);
  if (shortTmp) await rm(shortTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  if (runDir) await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}, 60_000);

const VIEWPORTS = [[360, 800, true], [390, 844, true], [1440, 900, false]] as const;

/** Opens a path as a first visit (empty session storage) or as a second visit (the storage of a first visit stays). */
async function visit(path: string, which: "first" | "second", needs: string[], delays: Record<string, number>): Promise<void> {
  DELAYS = delays;
  answered.clear();
  // One visit warms the session storage the way a reader's first visit does; the measured visit is the second one.
  if (which === "first") {
    await page.send("Page.navigate", { url: `${base}/api/status` });
    await sleep(100);
    await page.eval("sessionStorage.clear()");
  } else {
    await page.send("Page.navigate", { url: `${base}${path}` });
    await waitFor("the warm-up answers", 40_000, async () => needs.every((p) => answered.has(p)));
    await sleep(1_500);
    answered.clear();
    await page.send("Page.navigate", { url: `${base}/api/status` });
    await sleep(100);
  }
  await page.send("Page.navigate", { url: `${base}${path}` });
  await waitFor("every answer", 40_000, async () => needs.every((p) => answered.has(p)));
}

const spread = (v: number[]) => (v.length === 0 ? NaN : Math.max(...v) - Math.min(...v));

/* ----------------------------------- 1. Sessions ----------------------------------- */

describe("Sessions: the table bottom holds while the gateway answers late (live fault of 3 Dec 2026)", () => {
  for (const which of ["first", "second"] as const) {
    for (const [width, height, mobile] of VIEWPORTS) {
      test(`${which} visit, ${width} px: 11 rows after 2.5 s`, async () => {
        gatewayRows = SESSION_ROWS;
        await setViewport(width, height, mobile);
        const needs = ["/api/sessions/gateway", "/api/transcripts/sessions"];
        await visit("/sessions", which, needs, { "/api/sessions/gateway": 2_500, "/api/transcripts/sessions": 900 });
        await waitFor("the loaded table", 10_000, async () => page.eval<boolean>("document.querySelectorAll('main table tbody tr:not([aria-hidden])').length === 11"));
        await sleep(1_200);
        const frames = await page.eval<Frame[]>("window.__f");
        const shift = await page.eval<number>("window.__ls");
        const bottoms = frames.filter((f) => f.bottom !== null).map((f) => f.bottom as number);
        const rowCounts = frames.filter((f) => f.rows > 0).map((f) => f.rows);
        console.log(`${which} ${width}px sessions: skeleton rows ${rowCounts[0]}, bottom ${bottoms[0]} -> ${bottoms[bottoms.length - 1]}, spread ${spread(bottoms).toFixed(1)}, layout shift ${shift.toFixed(4)}`);
        await shot(`sessions-${which}-${width}.png`);
        expect(bottoms.length).toBeGreaterThan(10);
        expect(shift, "cumulative layout shift").toBeLessThan(0.005);
        if (which === "second") {
          expect(spread(bottoms), "table bottom, skeleton to rows").toBeLessThanOrEqual(4);
        } else {
          // A first visit cannot know the row count. Growth below the table is allowed; a collapse is not, and the skeleton stays small.
          expect(bottoms[0]!, "the skeleton bottom is never below the final bottom").toBeLessThanOrEqual(bottoms[bottoms.length - 1]! + 4);
          expect(Math.min(...bottoms), "the table never shrinks").toBeGreaterThanOrEqual(bottoms[0]! - 4);
        }
      }, 90_000);
    }
  }
});

/* ----------------------------------- 2. Usage tables ----------------------------------- */

describe("Usage Projects, Repos and Orgs: the skeleton row has the height of a loaded row", () => {
  for (const shape of ["live", "many"] as const) {
    for (const [width, height, mobile] of VIEWPORTS) {
      for (const path of ["/usage/projects", "/usage/repos", "/usage/orgs"]) {
        test(`${shape} shape, ${width} px ${path}: table bottom moves at most 4 px at the switch`, async () => {
          projectsShape = shape;
          await setViewport(width, height, mobile);
          const needs = ["/api/usage", "/api/usage/series", "/api/usage/projects"];
          await visit(path, "second", needs, { "/api/usage": 700, "/api/usage/series": 2_600, "/api/usage/projects": 1_800 });
          await waitFor("the loaded table", 10_000, async () => page.eval<boolean>("document.querySelectorAll('main table tbody tr:not([aria-hidden])').length > 0 && !document.querySelector('main table[aria-hidden]')"));
          await sleep(1_200);
          const frames = await page.eval<Frame[]>("window.__f");
          const shift = await page.eval<number>("window.__ls");
          const bottoms = frames.filter((f) => f.bottom !== null).map((f) => f.bottom as number);
          const rowHs = frames.filter((f) => f.rowH !== null).map((f) => f.rowH as number);
          console.log(`${shape} ${width}px ${path}: table bottom ${bottoms[0]} -> ${bottoms[bottoms.length - 1]}, first row height ${rowHs[0]} -> ${rowHs[rowHs.length - 1]}, layout shift ${shift.toFixed(4)}`);
          await shot(`usage-row-${shape}-${path.replaceAll("/", "-").slice(1)}-${width}.png`);
          expect(bottoms.length).toBeGreaterThan(5);
          expect(spread(bottoms), "table bottom").toBeLessThanOrEqual(1);
          expect(spread(rowHs), "first row height").toBeLessThanOrEqual(1);
          expect(shift, "cumulative layout shift").toBeLessThan(0.005);
        }, 90_000);
      }
    }
  }
});

/* ----------------------------------- 3. Identities ----------------------------------- */

describe("Identities: provider groups, pool boxes and cards hold their place while the reads arrive", () => {
  // Three steps, as live: the registry and the pools first, the limits next, the login state, the renewals and the reset setting last.
  const STEPS = { "/api/identities": 300, "/api/pools/usage": 600, "/api/limits": 1_300, "/api/auth": 1_900, "/api/auth/refresh": 2_000, "/api/limits/auto-reset": 2_600, "/api/usage": 2_700 };
  for (const [shapeName, which] of [["plain", "first"], ["plain", "second"], ["live", "second"]] as const) {
    for (const [width, height, mobile] of VIEWPORTS) {
      test(`${shapeName} shape, ${which} visit, ${width} px: what a reader reads moves at most 4 px, layout shift under 0.005`, async () => {
        idShape = shapeName;
        await setViewport(width, height, mobile);
        const needs = Object.keys(STEPS);
        await visit("/identities", which, needs, STEPS);
        await waitFor("the cards", 10_000, async () => page.eval<boolean>("document.querySelectorAll('main [data-slot=provider-section]').length === 3"));
        await sleep(1_500);
        const frames = await page.eval<Frame[]>("window.__f");
        const shift = await page.eval<number>("window.__ls");
        const keys = new Set(frames.flatMap((f) => Object.keys(f.k)));
        const moves: string[] = [];
        let worst = 0;
        for (const key of keys) {
          const v = frames.map((f) => f.k[key]).filter((e): e is number => e !== undefined);
          // The first frame of a key is its first appearance. Later frames must stay near it, so a reader sees it move at most 4 px.
          const s = spread(v);
          worst = Math.max(worst, s);
          if (s > 4) moves.push(`${key} ${Math.min(...v)}..${Math.max(...v)}`);
        }
        console.log(`${shapeName} ${which} ${width}px identities: ${keys.size} blocks, worst move ${worst.toFixed(1)} px, layout shift ${shift.toFixed(4)}${moves.length ? `, moved: ${moves.slice(0, 8).join("; ")}` : ""}`);
        if (process.env.AIS_E2E_TRACE) {
          console.log(JSON.stringify(await page.eval<string[]>("window.__lsrc || []"), null, 1));
          let prev = "";
          for (const f of frames) {
            const line = ["title", "filters", "views"].map((n) => `${n}=${f.k[n] ?? "-"}`).join(" ") + " " + Object.entries(f.k).filter(([n]) => /section|pool|-a$/.test(n)).map(([n, v]) => `${n.replace("SYNTHETIC_FIXTURE-", "")}=${v}`).join(" ") + ` skel=${f.skel} doc=${f.doc} ${JSON.stringify(f.hh)}`;
            if (line !== prev) console.log(`  t=${Math.round(f.t)} ${line}`);
            prev = line;
          }
        }
        await shot(`identities-${shapeName}-${which}-${width}.png`);
        expect(keys.size).toBeGreaterThan(8);
        expect(moves, "blocks that moved more than 4 px").toEqual([]);
        expect(shift, "cumulative layout shift").toBeLessThan(0.005);
      }, 90_000);
    }
  }
});
