// End-to-end: the Usage page and the Breakdown page keep header, filter bar and tab row still while data arrives.
//
// Not picked up by plain `bun test` (the file name has no .test. part). Run from the repo root with:
//   (cd apps/web && pnpm install --frozen-lockfile && pnpm build) && bun test ./apps/web/test/usage-layout.e2e.ts
// Env: AIS_E2E_CHROMIUM (binary), AIS_E2E_EVIDENCE (dir for screenshots), AIS_WEB_E2E_SCRATCH (run folder).
//
// No daemon runs here. A small static server serves apps/web/dist and answers the usage routes with synthetic data of the
// size of a live console (many sources, so the status box wraps on a phone), each answer late and at a different time.
// A frame recorder samples the top of the filter bar and of the tab row on every frame from the first paint on.
// Both must stay within 1 px from the first frame to the last, at 360, 390 and 1440 px, on every tab.
// A second block covers the four table pages (Projects, Repos, Orgs, Top consumers) in two data shapes (the live shape: one
// unlabelled row; and 20 labelled rows): the top of the card content, the top and the column left edges of the table header and the top of the first row
// move at most 1 px from the first frame they exist (third shape "long": long digits and a long note, the live fault of 3 Dec 2026), and the cumulative layout-shift score of the page load stays under 0.005.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import * as playwright from "playwright-core";
import { Cdp, type Session } from "../../chrome-extension/test/e2e/cdp.ts";
import { buildUsageSeries, sliceUsageSeries } from "../../../src/server/usage-series.ts";
import type { BreakdownSeriesIdentity, BreakdownSeriesResponse, UsageProjectRow, UsageResponse, UsageResult, UsageSeriesResponse } from "../src/types/api.ts";

const repoRoot = join(import.meta.dir, "../../..");
const distDir = process.env.AIS_WEB_DIST ?? join(repoRoot, "apps/web/dist");
const chromium = process.env.AIS_E2E_CHROMIUM
  ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/local/bin/chromium"].find(p => existsSync(p));
const evidence = process.env.AIS_E2E_EVIDENCE;
const scratchRoot = process.env.AIS_WEB_E2E_SCRATCH ?? join(repoRoot, "apps/web/node_modules/.cache/ais-web-e2e");

const NOW = Date.now();
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const dayKey = (back: number) => iso(-back * 86_400_000).slice(0, 10);

/* ----------------------------------- fixture: the size of a live console ----------------------------------- */

const PROVIDERS = ["anthropic", "openai", "xai", "moonshot", "zai", "bedrock", "gemini"];
const MODELS = ["synthetic-model-a", "synthetic-model-b", "synthetic-model-c"];
const APPS = ["synthetic-app-1", "synthetic-app-2", "synthetic-app-3"];
const IDENTITIES = PROVIDERS.flatMap((p) => [1, 2, 3].map((n) => ({ provider: p, name: `SYNTHETIC_FIXTURE-${p}-${n}` })));
const identityDto = (name: string) => ({ name, label: name, configDir: `/x/${name}`, configDirExists: true, effectiveColour: "#000000" });
const REGISTRIES = [
  { toolName: "claude", path: "p", identities: IDENTITIES.filter((i) => i.provider === "anthropic").map((i) => identityDto(i.name)) },
  { toolName: "codex", path: "p", identities: IDENTITIES.filter((i) => i.provider === "openai").map((i) => identityDto(i.name)) },
];

const DAYS = 45;
/** The cost of each cube row. The long shape uses a large value so the "Covers" line carries long digits, as live. */
let cubeCost = 1.25;
function cube(): UsageSeriesResponse {
  const rows: { day: number; provider: string; identity: string; app: string; model: string }[] = [];
  for (let d = 0; d < DAYS; d++) for (const id of IDENTITIES) for (const m of MODELS) rows.push({ day: d, provider: id.provider, identity: id.name, app: APPS[d % APPS.length]!, model: m });
  const dict = {
    day: Array.from({ length: DAYS }, (_, i) => dayKey(DAYS - 1 - i)), provider: PROVIDERS, identity: IDENTITIES.map((i) => i.name), pool: [] as string[],
    app: APPS, consumer: [] as string[], model: MODELS, source: ["gateway"] as Array<"gateway" | "host">, costKind: ["estimate"] as Array<"estimate" | "real">,
  };
  return {
    generatedAt: iso(0), zone: "UTC", dayRule: "synthetic", from: dayKey(DAYS - 1), to: dayKey(0), noModelLabel: "(no model reported)", modelRule: "synthetic", appRule: "synthetic", costRule: "synthetic",
    gatewayAppGrain: true, segments: [{ from: dayKey(DAYS - 1), to: dayKey(0), grain: "day" }], rows: rows.length, dict,
    columns: {
      day: rows.map((r) => r.day), provider: rows.map((r) => PROVIDERS.indexOf(r.provider)), identity: rows.map((r) => dict.identity.indexOf(r.identity)), pool: rows.map(() => -1),
      app: rows.map((r) => APPS.indexOf(r.app)), consumer: rows.map(() => -1), model: rows.map((r) => MODELS.indexOf(r.model)), source: rows.map(() => 0), costKind: rows.map(() => 0),
      input: rows.map(() => 1_000_000), output: rows.map(() => 200_000), cacheRead: rows.map(() => 5_000_000), cacheWrite: rows.map(() => 300_000), reasoning: rows.map(() => 0), messages: rows.map(() => 12), cost: rows.map(() => cubeCost),
    },
    errors: [],
  };
}

const BAD_SOURCE_DATES = [
  ["missing", undefined], ["null", null], ["empty", ""], ["zero", 0],
  ["malformed", "bad-date"], ["out-of-range", 1e20],
] as const;
let useBadSourceDates = false;
let useThrowingSource = false;

function usageWithBadSourceDates() {
  const report = { entries: [], totalInput: 123, totalOutput: 10, totalCacheRead: 0, totalCacheWrite: 0, totalMessages: 3, totalCost: 1 };
  return {
    generatedAt: iso(0),
    results: [
      ...BAD_SOURCE_DATES.map(([name, date]) => ({
        provider: "anthropic",
        identity: identityDto(`synthetic-${name}`),
        report,
        dateSpan: { firstMs: date, lastMs: date },
        dailyTotals: { [dayKey(0)]: [123, 10, 0, 0, 3, 1] },
      })),
      { provider: "anthropic", identity: identityDto("synthetic-pending"), pending: true },
      { provider: "anthropic", identity: identityDto("synthetic-error"), error: "synthetic failure" },
    ],
  };
}

/** 21 sources, some with an error or still pending: the status box then wraps to two lines on a phone, as live. */
function usageDoc(): UsageResponse {
  const results: UsageResult[] = IDENTITIES.map((id, i) => ({
    provider: id.provider, identity: { name: id.name, label: id.name, configDir: `/x/${id.name}` },
    ...(i % 7 === 3 ? { error: "synthetic failure" } : i % 7 === 5 ? { pending: true as const } : {
      report: { entries: [], totalInput: 10, totalOutput: 10, totalCacheRead: 10, totalCacheWrite: 10, totalMessages: 3, totalCost: 1 },
      dateSpan: { firstMs: NOW - 86_400_000, lastMs: NOW },
      dailyTotals: { [dayKey(0)]: [10, 10, 10, 10, 3, 1] },
    }),
  }));
  return { results, generatedAt: iso(0) };
}

const PROJECT_LABELS = Array.from({ length: 30 }, (_, i) => `synthetic-org-${i % 6}/synthetic-repo-${i}`);
/** legacy: 30 labelled rows (first block). live: the live console, one unlabelled row and no project data start. many: 20 labelled rows. */
type Shape = "legacy" | "live" | "many" | "long";
let shape: Shape = "legacy";
const SESSION_PROJECT = "synthetic-org/session-report";
let projectSessionsFixture = false;
const sessionQueries: URLSearchParams[] = [];

function fixtureAmounts(requests: number, estCostUsd: number, unpricedRequests = 0) {
  return { requests, estCostUsd, unpricedRequests, inputTokens: requests * 10, outputTokens: requests * 2, cacheReadTokens: requests * 3, cacheWriteTokens: requests };
}

function sessionFixture(params: URLSearchParams) {
  const unattributed = params.get("project") === "";
  const offset = Number(params.get("offset"));
  const slice = (sessionKey: string, identity: string, app: string | null, requests: number, cost: number, unpriced = 0) => ({
    provider: "claude", client: "claude", sessionKey, identity, app, projectVerified: true, accountCount: app ? 2 : 1,
    sessionTotal: app ? fixtureAmounts(3, 2, 1) : fixtureAmounts(requests, cost, unpriced),
    ...fixtureAmounts(requests, cost, unpriced),
  });
  return {
    slices: unattributed ? [] : offset > 0
      ? [slice("synthetic-session-next", "fixture-account-a", null, 1, 0.25)]
      : [
        slice("synthetic-session-independent", "fixture-account-a", null, 1, 1),
        slice("synthetic-session-swapped", "fixture-account-a", "fixture-gateway-app", 2, 2),
        slice("synthetic-session-swapped", "fixture-account-b", "fixture-gateway-app", 1, 0, 1),
        slice("synthetic-session-swapped", "fixture-account-c", null, 1, 1),
      ],
    nextOffset: unattributed || offset > 0 ? null : 50,
    totals: {
      sessions: unattributed ? fixtureAmounts(0, 0) : fixtureAmounts(6, 4.25, 1),
      withoutSession: unattributed ? fixtureAmounts(1, 3) : fixtureAmounts(1, 2),
      unverifiedProject: fixtureAmounts(0, 0), other: fixtureAmounts(0, 0),
    },
  };
}

function projectsDoc(): { rows: UsageProjectRow[]; generatedAt: string; source: "gateway-ledger"; complete: boolean; zone?: string; projectDataFrom?: string; truncatedBefore?: string } {
  if (projectSessionsFixture) {
    const row = (project: string, requests: number, cost: number, unpriced = 0): UsageProjectRow => ({
      path: "", source: "ledger", project, provider: "claude", identity: "fixture-account-a", tool: "", date: dayKey(0),
      cost, messages: requests, input: requests * 10, output: requests * 2, cacheRead: requests * 3, cacheWrite: requests, lastMs: NOW, unpriced,
    });
    return { rows: [row(SESSION_PROJECT, 7, 6.25, 1), row("", 1, 3), { ...row(SESSION_PROJECT, 0, 0), date: dayKey(366) }], generatedAt: iso(0), source: "gateway-ledger", complete: true, zone: "Asia/Bangkok" };
  }
  if (shape === "long") {
    // The live shape that broke the reserved height: one unlabelled row (the 573 ledger rows folded into it), a catching-up rollup, a cut-off date and unpriced requests, so the note and the "Covers" line wrap to the most lines on a phone.
    const row = { path: "", project: "", source: "ledger", provider: "anthropic", identity: IDENTITIES[0]!.name, tool: "claude", date: dayKey(0), cost: 123_456.78, input: 90_000, output: 4_000, cacheRead: 0, cacheWrite: 0, messages: 40, lastMs: NOW - 3_600_000, unpriced: 1_234_567 } as UsageProjectRow;
    return { rows: [row], generatedAt: iso(0), source: "gateway-ledger", complete: false, truncatedBefore: dayKey(40) };
  }
  if (shape === "live") {
    const row = { path: "", project: "", source: "ledger", provider: "anthropic", identity: IDENTITIES[0]!.name, tool: "claude", date: dayKey(0), cost: 12.5, input: 90_000, output: 4_000, cacheRead: 0, cacheWrite: 0, messages: 40, lastMs: NOW - 3_600_000 } as UsageProjectRow;
    return { rows: [row], generatedAt: iso(0), source: "gateway-ledger", complete: true };
  }
  const labels = shape === "many" ? PROJECT_LABELS.slice(0, 20) : PROJECT_LABELS;
  const rows: UsageProjectRow[] = labels.map((label, i) => ({
    path: "", project: label, source: "ledger", model: MODELS[0], app: APPS[i % 2], provider: "anthropic", identity: IDENTITIES[i % 3]!.name, tool: "claude", date: dayKey(i % 20),
    cost: 3 + i, input: 1000 * i, output: 500 * i, cacheRead: 0, cacheWrite: 0, messages: 5, lastMs: NOW - i * 3_600_000,
  } as UsageProjectRow));
  return { rows, generatedAt: iso(0), source: "gateway-ledger", complete: true, projectDataFrom: dayKey(30) };
}

function breakdownDoc(): BreakdownSeriesResponse {
  const nNames = shape === "many" ? 20 : shape === "live" ? 1 : 3;
  const identities: BreakdownSeriesIdentity[] = [{ id: "claude.alpha", tool: "claude", identity: "alpha", kind: "identity", state: "ready", filesRead: 3 }];
  const days = Array.from({ length: 30 }, (_, i) => dayKey(29 - i));
  const cols = { day: [] as number[], kind: [] as number[], name: [] as number[], calls: [] as number[], input: [] as number[], output: [] as number[], cacheRead: [] as number[], cacheWrite: [] as number[], costUsd: [] as number[] };
  days.forEach((_, d) => {
    Array.from({ length: nNames }, (_, i) => [i % 3, i]).forEach(([k, n]) => {
      cols.day.push(d); cols.kind.push(k!); cols.name.push(n!); cols.calls.push(4); cols.input.push(100); cols.output.push(10); cols.cacheRead.push(0); cols.cacheWrite.push(0); cols.costUsd.push(1);
    });
  });
  return {
    estimate: true, label: "ESTIMATES from local session logs.", attribution: "rule", generatedAt: iso(0), zone: "UTC", range: { from: null, to: null },
    identities, days, kinds: ["conversation", "mcp", "tool"], names: Array.from({ length: nNames }, (_, i) => (i === 0 ? "conversation" : `synthetic-consumer-${i}`)), models: [], columns: cols, rows: cols.day.length,
    totals: { calls: 360, input: 9000, output: 900, cacheRead: 0, cacheWrite: 0, costUsd: 90 }, grain: "day", truncated: false, complete: true, notes: [],
  };
}

/** Each route answers late, at its own time, as the live console does. */
let DELAYS: Record<string, number> = { "/api/usage": 900, "/api/usage/series": 300, "/api/usage/projects": 600, "/api/usage/breakdown/series": 450, "/api/identities": 80, "/api/pools/usage": 180 };
const answered = new Set<string>();

const BASE_DELAYS = { ...DELAYS };

/* ----------------------------------- harness ----------------------------------- */

let server: ReturnType<typeof Bun.serve> | undefined;
let runDir = "";
let shortTmp = "";
let chrome: ReturnType<typeof Bun.spawn> | undefined;
let cdp: Cdp | undefined;
let browser: playwright.Browser;
let page: Session;
let base = "";
let statusDelay = 0;
let seriesUnavailable = false;
let showCounterEvidence = false;

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function body(path: string): unknown {
  switch (path) {
    case "/api/usage": {
      if (useBadSourceDates) return usageWithBadSourceDates();
      const doc = usageDoc();
      if (useThrowingSource) {
        return {
          ...doc,
          results: [{ ...doc.results[0], extraCost: { label: { malformed: true }, active: false } }],
        };
      }
      return doc;
    }
    case "/api/usage/series": return showCounterEvidence
      ? { ...cube(), counterEvidence: sliceUsageSeries(buildUsageSeries({ payload: {}, zone: "UTC" })).counterEvidence }
      : cube();
    case "/api/usage/projects": return projectsDoc();
    case "/api/usage/breakdown/series": return breakdownDoc();
    case "/api/identities": return { registries: REGISTRIES };
    case "/api/pools/usage": return { todayKey: dayKey(0), weekStartKey: dayKey(6), pools: [], gateway: { today: { configured: false, rows: [] }, week: { configured: false, rows: [] } } };
    default: return undefined;
  }
}

async function serve(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (seriesUnavailable && url.pathname === "/api/usage/series") return json({ error: "synthetic failure" }, 503);
  if (projectSessionsFixture && url.pathname === "/api/usage/projects/sessions") {
    sessionQueries.push(url.searchParams);
    return json(sessionFixture(url.searchParams));
  }
  const doc = body(url.pathname);
  if (doc !== undefined) {
    await sleep(DELAYS[url.pathname] ?? 0);
    answered.add(url.pathname);
    return json(doc);
  }
  if (url.pathname === "/api/gateway/usage") return json({ configured: false, rows: [] });
  if (url.pathname === "/api/status") {
    await sleep(statusDelay);
    return json({ ok: true, version: "0.0.0-synthetic", ...(statusDelay > 0 ? { aisHome: "/synthetic/ais-home" } : {}) });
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

// The recorder samples on every frame from the first paint: the top of the filter bar, of the tab row and of the title.
const RECORDER = `(() => { window.__rec = []; const top = (e) => (e ? Math.round(e.getBoundingClientRect().top * 10) / 10 : null);
  const f = () => { const m = document.querySelector('main'); if (m) { const t = top(m.querySelector('h1')); const b = top(m.querySelector('[role=group][aria-label=Filters]')); const n = top(m.querySelector('nav[aria-label="Page sections"]')); if (t !== null || b !== null || n !== null) window.__rec.push({ t, b, n }); } requestAnimationFrame(f); };
  requestAnimationFrame(f); })();`;
// Second recorder (table pages): the top and the left edges of the table header cells, the top of the ledger note, and the
// cumulative layout-shift score of the page load (shifts after user input excluded; there is none here).
const TABLE_RECORDER = `(() => { window.__tab = []; window.__ls = 0;
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__ls += e.value; }).observe({ type: 'layout-shift', buffered: true }); } catch (e) {}
  const r = (v) => Math.round(v * 10) / 10;
  const f = () => { const m = document.querySelector('main'); if (m) { const th = [...m.querySelectorAll('table thead th')]; const note = m.querySelector('[data-testid=projects-ledger-note]');
    if (th.length > 0 || note || m.querySelector('[data-slot=card-content]')) window.__tab.push({ c: (() => { const c = m.querySelectorAll('[data-slot=card-content]'); return c.length ? r(c[c.length - 1].getBoundingClientRect().top) : null; })(), h: th.length ? r(th[0].getBoundingClientRect().top) : null, w: (() => { const tr = m.querySelector('table tbody tr'); return tr ? r(tr.getBoundingClientRect().top) : null; })(), x: th.map((e) => r(e.getBoundingClientRect().left)), n: note ? r(note.getBoundingClientRect().top) : null }); }
    requestAnimationFrame(f); };
  requestAnimationFrame(f); })();`;

// Third recorder (live fault of 3 Dec 2026): the top of the status box ("Estimate updated ...") and of the notes under the table, the top
// of the sidebar footer, and whether any frame showed a "Covers ... of $0.00" line (a total that is not known yet).
const STATUS_RECORDER = `(() => { window.__st = []; window.__zero = false; const r = (v) => Math.round(v * 10) / 10;
  const f = () => { const m = document.querySelector('main'); if (m) { const box = [...m.querySelectorAll('[role=status]')].find((e) => /Estimate updated/.test(e.textContent)); const foot = m.querySelector('[data-testid=projects-footer]'); const side = document.querySelector('aside [class*=border-t] p'); const th = m.querySelector('table thead th');
    if (/of \\$0\\.00/.test(m.innerText)) window.__zero = true;
    window.__st.push({ s: box ? r(box.getBoundingClientRect().top) : null, n: foot ? r(foot.getBoundingClientRect().top) : null, f: side ? r(side.getBoundingClientRect().top) : null, h: th ? r(th.getBoundingClientRect().top) : null }); }
    requestAnimationFrame(f); };
  requestAnimationFrame(f); })();`;

beforeAll(async () => {
  if (!chromium) throw new Error("no Chromium found; set AIS_E2E_CHROMIUM");
  if (!existsSync(join(distDir, "index.html"))) throw new Error(`apps/web is not built (${distDir}/index.html missing); run pnpm build in apps/web`);
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: serve });
  base = `http://127.0.0.1:${server.port}`;
  await mkdir(scratchRoot, { recursive: true });
  runDir = await mkdtemp(join(scratchRoot, "ais-web-usage-layout-e2e-"));
  shortTmp = await mkdtemp(join(existsSync("/dev/shm") ? "/dev/shm" : scratchRoot, "ais-ul-"));
  chrome = Bun.spawn([
    chromium, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--user-data-dir=${join(runDir, "profile")}`, "--remote-debugging-port=0", "about:blank",
  ], { stdout: "ignore", stderr: Bun.file(join(runDir, "chromium.log")), env: { ...process.env, TMPDIR: shortTmp } });
  const browserEndpoint = await waitFor("DevToolsActivePort", 45_000, async () => {
    const f = Bun.file(join(runDir, "profile", "DevToolsActivePort"));
    if (!(await f.exists())) return undefined;
    const [p, path] = (await f.text()).trim().split("\n");
    return p && path ? `ws://127.0.0.1:${p}${path}` : undefined;
  });
  browser = await playwright.chromium.connectOverCDP(browserEndpoint);
  cdp = await Cdp.connect(browserEndpoint);
  const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string }[] }>("Target.getTargets");
  const tab = targetInfos.find(t => t.type === "page");
  if (!tab) throw new Error("no page target");
  page = await cdp.attach(tab.targetId);
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: RECORDER });
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: TABLE_RECORDER });
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: STATUS_RECORDER });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  try { cdp?.close(); } catch { /* gone */ }
  if (chrome) { chrome.kill(); await chrome.exited; }
  if (server) await server.stop(true);
  if (shortTmp) await rm(shortTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  if (runDir) await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}, 60_000);

type Frame = { t: number | null; b: number | null; n: number | null };
const range = (frames: Frame[], key: keyof Frame) => {
  const v = frames.map((f) => f[key]).filter((x): x is number => x !== null);
  return v.length === 0 ? { min: NaN, max: NaN, spread: NaN } : { min: Math.min(...v), max: Math.max(...v), spread: Math.max(...v) - Math.min(...v) };
};

const ROUTES: { path: string; needs: string[] }[] = [
  { path: "/usage", needs: ["/api/usage", "/api/usage/series"] },
  { path: "/usage/models", needs: ["/api/usage", "/api/usage/series"] },
  { path: "/usage/sources", needs: ["/api/usage", "/api/usage/series"] },
  { path: "/usage/projects", needs: ["/api/usage", "/api/usage/series", "/api/usage/projects"] },
  { path: "/usage/repos", needs: ["/api/usage", "/api/usage/series", "/api/usage/projects"] },
  { path: "/usage/orgs", needs: ["/api/usage", "/api/usage/series", "/api/usage/projects"] },
  { path: "/breakdown", needs: ["/api/usage/breakdown/series"] },
];

describe("Usage comparisons", () => {
  test("Projects opens imported session and account pages on demand at desktop and phone widths", async () => {
    projectSessionsFixture = true;
    try {
      for (const width of [1440, 390]) {
        const mobile = width === 390;
        const context = await browser.newContext({ viewport: { width, height: mobile ? 844 : 1080 }, isMobile: mobile, hasTouch: mobile });
        try {
          sessionQueries.length = 0;
          const projects = await context.newPage();
          await projects.goto(`${base}/usage/projects?provider=anthropic&since=30`);
          const overview = await context.newPage();
          await overview.goto(`${base}/usage?provider=anthropic&since=30`);
          const coverage = overview.getByTestId("ledger-coverage");
          await coverage.getByText(/Gateway ledger/).waitFor({ timeout: 10000 });
          expect(await coverage.innerText()).toContain("$3.00 unattributed");
          expect(await coverage.innerText()).toContain("1 request without a price");
          expect(await overview.locator("main").innerText()).toContain("$9.25");
          await projects.getByTestId("projects-totals").getByText(/Project tabs/).first().waitFor();
          expect(await projects.getByTestId("projects-totals").innerText()).toContain("$9.25");
          if (evidence) await overview.screenshot({ path: join(evidence, `ledger-overview-${width}.png`), fullPage: true });
          await overview.close();
          const trigger = projects.getByRole("button", { name: SESSION_PROJECT });
          await trigger.waitFor();
          expect(sessionQueries).toHaveLength(0);
          await trigger.click();
          const panel = projects.getByRole("dialog", { name: SESSION_PROJECT });
          await panel.getByText("fixture-account-b", { exact: true }).waitFor();
          expect(await panel.getByText("synthetic-session-swapped", { exact: true }).count()).toBe(2);
          expect(await panel.getByText("fixture-account-a", { exact: true }).count()).toBe(2);
          expect(await panel.innerText()).toContain("Imported without a session ID");
          expect(await panel.innerText()).toContain("Session total · 2 accounts");
          expect(await panel.innerText()).toContain("$6.25 est.");
          expect(await panel.innerText()).not.toContain("Project report minus current ledger");
          expect(Object.fromEntries(sessionQueries[0]!)).toMatchObject({
            project: SESSION_PROJECT, provider: "claude", offset: "0", zone: "Asia/Bangkok", from: dayKey(0), to: dayKey(0),
          });
          expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
          if (evidence) {
            await projects.screenshot({ path: join(evidence, `project-sessions-${width}.png`) });
            if (mobile) {
              await panel.getByText("fixture-account-c", { exact: true }).scrollIntoViewIfNeeded();
              await projects.screenshot({ path: join(evidence, "project-sessions-390-accounts.png") });
            }
          }
          await panel.getByRole("button", { name: "Next accounts" }).click();
          await panel.getByText("synthetic-session-next", { exact: true }).waitFor();
          expect(sessionQueries.at(-1)?.get("offset")).toBe("50");
          await panel.getByRole("button", { name: "Close" }).click();
          await projects.getByRole("button", { name: "(no project reported)" }).click();
          const blank = projects.getByRole("dialog", { name: "(no project reported)" });
          await blank.getByText("No imported session slices in this range.").waitFor();
          expect(await blank.innerText()).toContain("$3.00 est.");
          expect(sessionQueries.at(-1)?.get("project")).toBe("");
          if (evidence && mobile) await projects.screenshot({ path: join(evidence, "project-sessions-unattributed-390.png") });
          await projects.goto(`${base}/usage/projects`);
          await projects.getByRole("button", { name: SESSION_PROJECT }).click();
          await projects.getByRole("dialog", { name: SESSION_PROJECT }).getByText("fixture-account-b", { exact: true }).waitFor();
          expect(Object.fromEntries(sessionQueries.at(-1)!)).toMatchObject({
            project: SESSION_PROJECT, from: dayKey(366), to: dayKey(0), zone: "Asia/Bangkok",
          });
        } finally {
          await context.close();
        }
      }
    } finally {
      projectSessionsFixture = false;
    }
  }, 45_000);

  test("Overview fits the SubQ counter note on mobile and desktop", async () => {
    showCounterEvidence = true;
    try {
      for (const width of [390, 1440]) {
        const mobile = width === 390;
        const context = await browser.newContext({ viewport: { width, height: mobile ? 844 : 1440 }, isMobile: mobile, hasTouch: mobile });
        try {
          const overview = await context.newPage();
          await overview.goto(`${base}/usage`);
          const table = overview.getByRole("table", { name: "SubQ daily counter evidence" });
          await table.waitFor({ timeout: 10_000 });
          const card = overview.locator('[data-slot="card"]').filter({ has: table });
          const rows = await table.innerText();
          for (const value of ["Asia/Bangkok", "No counter data", "No usable input data", "677,937", "161,321", "0.0677937", "0.0161321"]) {
            expect(rows).toContain(value);
          }
          const footer = await card.locator('[data-slot="card-footer"]').innerText();
          expect(footer).toContain("745 outcomes with missing usage");
          expect(footer).toContain("Source: daily metric counters, read on 6 Dec 2026");
          if (mobile) {
            const layout = await table.evaluate((element) => {
              const scroller = element.parentElement!;
              const card = element.closest('[data-slot="card"]')!.getBoundingClientRect();
              const area = scroller.getBoundingClientRect();
              const root = document.documentElement;
              scroller.scrollLeft = scroller.scrollWidth;
              const canScroll = scroller.scrollLeft > 0;
              scroller.scrollLeft = 0;
              return {
                viewport: root.clientWidth,
                pageWidth: Math.max(root.scrollWidth, document.body.scrollWidth),
                tableStaysInside: area.left >= card.left && area.right <= card.right,
                canScroll,
              };
            });
            expect(layout).toEqual({ viewport: 390, pageWidth: 390, tableStaysInside: true, canScroll: true });
          }
          if (evidence) {
            await mkdir(evidence, { recursive: true });
            await card.scrollIntoViewIfNeeded();
            for (const theme of ["dark", "light"]) {
              await overview.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
              await overview.screenshot({ path: join(evidence, `subq-counter-evidence-${width}-${theme}.png`), animations: "disabled" });
            }
          }
          if (!mobile) {
            await overview.goto(`${base}/usage/models`);
            const totals = overview.getByText(/\d tokens · [\d,]+ requests \/ messages · .* estimated/);
            const withEvidence = await totals.innerText({ timeout: 10_000 });
            showCounterEvidence = false;
            await overview.reload();
            expect(await totals.innerText({ timeout: 10_000 })).toBe(withEvidence);
          }
        } finally {
          await context.close();
        }
      }
    } finally {
      showCounterEvidence = false;
    }
  }, 30_000);

  test("project totals use the selected ledger model and app", async () => {
    await setViewport(1440, 900, false);
    await page.send("Page.navigate", { url: `${base}/usage/projects?model=${MODELS[0]}&app=${APPS[0]}` });
    const text = await waitFor("the project comparison", 10_000, async () => {
      const totals = await page.eval<string>('document.querySelector("[data-testid=projects-totals]")?.innerText ?? ""');
      return totals.includes("Project tabs") ? totals : undefined;
    });
    expect(text).not.toContain("Source estimate");
    expect(text).toContain("75 requests");
  }, 15_000);

  test("Sources shows usage with the labelled console zone fallback", async () => {
    seriesUnavailable = true;
    try {
      await page.send("Page.navigate", { url: `${base}/usage/sources?since=7` });
      await waitFor("the labelled fallback", 10_000, async () => page.eval<boolean>(
        'document.querySelector("main")?.innerText.includes("Asia/Bangkok fallback while Usage series is unavailable")',
      ));
      await waitFor("the usage rows", 10_000, async () => page.eval<boolean>(
        'document.querySelector("main table")?.innerText.includes("SYNTHETIC_FIXTURE-anthropic-1")',
      ));
    } finally {
      seriesUnavailable = false;
    }
  }, 15_000);
});

test("a throwing Sources child shows the tab error banner and logs the exception", async () => {
  const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const original = console.error;
      console.error = (...args) => {
        if (args[0] === "Usage tab failed to render") {
          window.__usageError = { caught: args[1] instanceof Error, stack: args[2] };
        }
        original.apply(console, args);
      };
    })();`,
  });
  useThrowingSource = true;
  try {
    await page.send("Page.navigate", { url: `${base}/usage/sources` });
    await waitFor("the Usage tab error banner", 5_000, () => page.eval<boolean>(
      `document.querySelector("main")?.innerText.includes("This Usage tab could not be displayed.")`,
    ));
    const log = await waitFor("the Usage tab error log", 5_000, () =>
      page.eval<{ caught: boolean; stack: string } | undefined>("window.__usageError"),
    );
    expect(log.caught).toBe(true);
    expect(log.stack).toMatch(/\bat\s+\S/);
  } finally {
    useThrowingSource = false;
    await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }
}, 25_000);

test("Sources retains rows with unavailable dates on direct load and tab navigation", async () => {
  useBadSourceDates = true;
  try {
    await setViewport(1440, 900, false);
    await page.send("Page.navigate", { url: `${base}/usage/sources?since=7` });
    const checkRows = async () => {
      const rows = await waitFor("source rows with invalid or absent spans", 5_000, async () => {
        const cells = await page.eval<string[][]>(`[...document.querySelectorAll("main tbody tr")]
          .slice(0, -1).map(row => [...row.cells].map(cell => cell.textContent.trim()))`);
        return cells.length === BAD_SOURCE_DATES.length + 2 && cells;
      });
      expect(rows.map((cells) => cells.slice(1, 4))).toEqual([
        ...BAD_SOURCE_DATES.map(([name]) => [`synthetic-${name}`, "Unavailable", "123"]),
        ["synthetic-pending", "-", "-"],
        ["synthetic-error", "-", "-"],
      ]);
    };

    await checkRows();
    await page.eval(`document.querySelector('main nav a[href^="/usage/models"]').click()`);
    await waitFor("the Models tab", 5_000, () => page.eval<boolean>(`location.pathname === "/usage/models"`));
    await page.eval(`document.querySelector('main nav a[href^="/usage/sources"]').click()`);
    await checkRows();
    await shot("sources-unavailable-dates.png");
  } finally {
    useBadSourceDates = false;
  }
}, 25_000);

describe("Usage and Breakdown hold the title, the filter bar and the tab row while data arrives", () => {
  for (const [width, height, mobile] of [[360, 800, true], [390, 844, true], [1440, 900, false]] as const) {
    for (const route of ROUTES) {
      test(`${width} px ${route.path}: filter bar and tab row move at most 1 px from the first frame to the loaded page`, async () => {
        await setViewport(width, height, mobile);
        answered.clear();
        await page.send("Page.navigate", { url: `${base}${route.path}` });
        await waitFor("the tab row", 20_000, async () => page.eval<boolean>("!!document.querySelector('main nav[aria-label=\"Page sections\"]')"));
        await waitFor("every answer", 30_000, async () => route.needs.every((p) => answered.has(p)));
        await sleep(250);
        const frames = await page.eval<Frame[]>("window.__rec");
        const filter = range(frames, "b");
        const tabs = range(frames, "n");
        const title = range(frames, "t");
        console.log(`${width}px ${route.path}: frames ${frames.length}, title ${title.min}..${title.max}, filter bar ${filter.min}..${filter.max}, tab row ${tabs.min}..${tabs.max}`);
        await shot(`usage-layout-${route.path.replaceAll("/", "-").slice(1)}-${width}.png`);
        expect(frames.length).toBeGreaterThan(10);
        expect(filter.spread, "filter bar top").toBeLessThanOrEqual(1);
        expect(tabs.spread, "tab row top").toBeLessThanOrEqual(1);
      }, 90_000);
    }
  }
});

type TabFrame = { c: number | null; h: number | null; w: number | null; x: number[]; n: number | null };

const TABLE_ROUTES: { path: string; needs: string[]; note: boolean }[] = [
  { path: "/usage/projects", needs: ["/api/usage", "/api/usage/series", "/api/usage/projects"], note: true },
  { path: "/usage/repos", needs: ["/api/usage", "/api/usage/series", "/api/usage/projects"], note: true },
  { path: "/usage/orgs", needs: ["/api/usage", "/api/usage/series", "/api/usage/projects"], note: true },
  { path: "/breakdown/consumers", needs: ["/api/usage/breakdown/series"], note: false },
];

describe("the table pages hold the table header, its columns and the note while data arrives", () => {
  for (const kind of ["live", "many", "long"] as const) {
    for (const [width, height, mobile] of [[360, 800, true], [390, 844, true], [1440, 900, false]] as const) {
      for (const route of TABLE_ROUTES) {
        test(`${kind} shape, ${width} px ${route.path}: header and note move at most 1 px, layout shift under 0.005`, async () => {
          shape = kind;
          cubeCost = kind === "long" ? 1_234.56 : 1.25;
          await setViewport(width, height, mobile);
          answered.clear();
          await page.send("Page.navigate", { url: `${base}${route.path}` });
          await waitFor("every answer", 40_000, async () => route.needs.every((p) => answered.has(p)));
          await waitFor("the loaded table", 10_000, async () => page.eval<boolean>("document.querySelectorAll('main table tbody tr:not([aria-hidden])').length > 0"));
          await sleep(250);
          const frames = await page.eval<TabFrame[]>("window.__tab");
          const shift = await page.eval<number>("window.__ls");
          const tops = frames.map((f) => f.h).filter((v): v is number => v !== null);
          const heads = frames.filter((f) => f.h !== null);
          const cols = heads[0]?.x.length ?? 0;
          const colSpread = Array.from({ length: cols }, (_, c) => {
            const v = heads.map((f) => f.x[c]).filter((e): e is number => typeof e === "number");
            return Math.max(...v) - Math.min(...v);
          });
          const content = frames.map((f) => f.c).filter((v): v is number => v !== null);
          const firstRows = frames.map((f) => f.w).filter((v): v is number => v !== null);
          const notes = frames.map((f) => f.n).filter((v): v is number => v !== null);
          const spread = (v: number[]) => (v.length === 0 ? NaN : Math.max(...v) - Math.min(...v));
          console.log(`${kind} ${width}px ${route.path}: card content ${Math.min(...content)}..${Math.max(...content)}, header top ${Math.min(...tops)}..${Math.max(...tops)}, columns spread ${Math.max(...colSpread).toFixed(1)}, note ${notes.length ? `${Math.min(...notes)}..${Math.max(...notes)}` : "none"}, layout shift ${shift.toFixed(4)}`);
          await shot(`usage-tables-${kind}-${route.path.replaceAll("/", "-").slice(1)}-${width}.png`);
          expect(tops.length).toBeGreaterThan(5);
          expect(spread(content), "top of the table card content (skeleton or table)").toBeLessThanOrEqual(1);
          expect(spread(tops), "table header top").toBeLessThanOrEqual(1);
          expect(Math.max(...colSpread), "table header column left edges").toBeLessThanOrEqual(1);
          expect(spread(firstRows), "first row top").toBeLessThanOrEqual(1);
          if (route.note) expect(notes.length, "the note shows once the answer is in").toBeGreaterThan(0);
          expect(shift, "cumulative layout shift").toBeLessThan(0.005);
        }, 90_000);
      }
    }
  }
});

describe("late total and late notes do not move what the reader sees (live fault of 3 Dec 2026)", () => {
  // The live order: the status box (/api/usage) answers first, the ledger after it, and the Usage total (the series) last.
  // Before the fix the "Covers ... of $0.00" line showed for the gap, and the notes pushed the status box down when they came in.
  const spread = (v: number[]) => (v.length === 0 ? NaN : Math.max(...v) - Math.min(...v));
  type St = { s: number | null; n: number | null; f: number | null; h: number | null };
  for (const visit of ["first", "second"] as const) {
    for (const [width, height, mobile] of [[360, 800, true], [390, 844, true], [1440, 900, false]] as const) {
      for (const path of ["/usage/projects", "/usage/repos", "/usage/orgs"]) {
        test(`${visit} visit, ${width} px ${path}: no "of $0.00", status box moves at most 4 px, sidebar footer at most 1 px`, async () => {
          shape = "long";
          cubeCost = 1_234.56;
          DELAYS = { ...BASE_DELAYS, "/api/usage/projects": 500, "/api/usage/series": 750, "/api/usage": 180 };
          statusDelay = 340;
          await setViewport(width, height, mobile);
          await page.send("Page.navigate", { url: `${base}/api/status` });
          await waitFor("the status page", 10_000, async () => page.eval<boolean>("location.pathname === '/api/status'"));
          if (visit === "first") await page.eval("sessionStorage.clear()");
          answered.clear();
          try {
            await page.send("Page.navigate", { url: `${base}${path}` });
            await waitFor("every answer", 40_000, async () => ["/api/usage", "/api/usage/series", "/api/usage/projects"].every((p) => answered.has(p)));
            await waitFor("the status box", 10_000, async () => page.eval<boolean>("[...document.querySelectorAll('main [role=status]')].some((e) => /Estimate updated/.test(e.textContent))"));
            await sleep(300);
            const frames = await page.eval<St[]>("window.__st");
            const zero = await page.eval<boolean>("window.__zero");
            const col = (k: keyof St) => frames.map((f) => f[k]).filter((v): v is number => v !== null);
            const status = col("s"); const foot = col("f"); const notes = col("n"); const heads = col("h");
            console.log(`${visit} ${width}px ${path}: head ${Math.min(...heads)}..${Math.max(...heads)}, notes ${notes.length ? `${Math.min(...notes)}..${Math.max(...notes)}` : "none"}, status box ${status.length ? `${Math.min(...status)}..${Math.max(...status)}` : "none"}, footer ${foot.length ? `${Math.min(...foot)}..${Math.max(...foot)}` : "none"}, of-zero seen ${zero}`);
            await shot(`usage-late-${visit}-${path.replaceAll("/", "-").slice(1)}-${width}.png`);
            expect(zero, "a frame showed 'of $0.00'").toBe(false);
            expect(status.length, "the status box shows").toBeGreaterThan(0);
            expect(spread(status), "status box top, after it shows").toBeLessThanOrEqual(4);
            expect(spread(notes), "notes top, after they show").toBeLessThanOrEqual(4);
            if (width >= 768) expect(spread(foot), "sidebar footer top").toBeLessThanOrEqual(1);
          } finally {
            DELAYS = { ...BASE_DELAYS }; statusDelay = 0;
          }
        }, 90_000);
      }
    }
  }
});
