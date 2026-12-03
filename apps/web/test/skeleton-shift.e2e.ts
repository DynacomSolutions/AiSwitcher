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
// 4. /identities, round 4 (4 Dec 2026): review points of PR 1249. (a) A pool page visit must not set the height of the list skeleton
//    (each place has its own stored height). (b) A console with no gateway registry never shows "Add identity" and its header does not
//    move. (c) Only a settled part stores its height (not a partial block, an error line or a resize drag frame by frame).
//    (d) The push toggle card is no taller than its own content in a settled state, at 360 and 390 px.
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
/** A fourth member of the Claude pool that has no usage record: the pooled figures carry a partial warning with a line per member, which wraps by width. */
let partialPool = false;
const poolsDoc = () => ({
  todayKey: dayKey(0), weekStartKey: dayKey(6),
  pools: [
    { tool: "claude", name: POOL_CLAUDE, active: CLAUDE_IDS[0], members: CLAUDE_IDS.slice(0, partialPool ? 4 : 3).map((name) => ({ name, allowed: true })) },
    { tool: "codex", name: POOL_CODEX, active: CODEX_IDS[0], members: CODEX_IDS.slice(0, 2).map((name) => ({ name, allowed: true })) },
  ],
  gateway: { today: { configured: true, rows: [] }, week: { configured: true, rows: [] } },
});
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
/** A console with no gateway registry (and no identities at all). */
let registryEmpty = false;
/** Includes a Bedrock provider (alphabetically first, zero limit windows, wrapped API key action at 360/390 px). */
let bedrockFirst = false;
const BEDROCK_IDS = ["SYNTHETIC_FIXTURE-bedrock-a"];
const breakdownConsumersDoc = (count = 120) => {
  const days = [dayKey(0)];
  const kinds = ["conversation", "mcp", "tool"];
  const names = Array.from({ length: count }, (_, i) => (i === 0 ? "conversation" : `synthetic-consumer-${String(i).padStart(3, "0")}`));
  const columns = {
    day: names.map(() => 0),
    kind: names.map((_, i) => i % 3),
    name: names.map((_, i) => i),
    calls: names.map((_, i) => count - i),
    input: names.map((_, i) => (count - i) * 1000),
    output: names.map((_, i) => (count - i) * 200),
    cacheRead: names.map(() => 0),
    cacheWrite: names.map(() => 0),
    costUsd: names.map((_, i) => (count - i) * 0.25),
  };
  return {
    estimate: true, label: "ESTIMATES from the gateway ledger.", attribution: "rule", generatedAt: iso(0), zone: "UTC",
    source: "gateway-ledger", toolDataFrom: dayKey(30), complete: true, range: { from: null, to: null },
    identities: [{ id: ["claude", "alpha"].join("."), tool: "claude", identity: "alpha", kind: "identity", state: "ready", filesRead: 1 }],
    days, kinds, names, models: [], columns, rows: count,
    totals: { calls: count * 10, input: count * 10_000, output: count * 2_000, cacheRead: 0, cacheWrite: 0, costUsd: count * 2 },
    grain: "day", truncated: false, notes: [],
  };
};
/** API paths that answer 500. */
const FAIL = new Set<string>();
const answered = new Set<string>();
const DOCS: Record<string, () => unknown> = {
  "/api/usage": usageDoc,
  "/api/usage/series": cube,
  "/api/usage/projects": () => (projectsShape === "live" ? projectsDoc() : projectsManyDoc()),
  "/api/usage/breakdown/series": () => breakdownConsumersDoc(120),
  "/api/sessions/gateway": () => ({
    sessions: gatewayRows, total: gatewayRows.length, activeCount: gatewayRows.filter((r) => r.active).length, truncated: false, days: 30,
    rule: "gateway sessions active in the last 10 min", error: null, asOf: iso(0),
  }),
  "/api/sessions/tree": () => ({ tools: [], generatedAt: iso(0), days: 30, cached: false, stale: false }),
  "/api/transcripts/sessions": () => ({ enabled: true, days: 30, sessions: [], nodes: [], generatedAt: iso(0) }),
  "/api/identities": () => ({
    registries: registryEmpty ? [] : [
      ...(bedrockFirst ? [{ toolName: "bedrock", path: "p", readOnly: true, identities: BEDROCK_IDS.map(identityDto) }] : []),
      ...REGISTRIES,
    ],
  }),
  "/api/pools/usage": () => (registryEmpty ? { ...poolsDoc(), pools: [] } : poolsDoc()),
  "/api/auth": () => ({
    entries: registryEmpty ? [] : [
      ...(bedrockFirst ? BEDROCK_IDS.map((identity) => ({ toolName: "bedrock", identity, kind: "apikey", state: "ok", fixable: ["bedrock-key"] })) : []),
      ...AUTH.entries,
    ],
  }),
  "/api/auth/refresh": () => ({ results: [], rows: [], gateway: { state: "ok" } }),
  "/api/limits": () => (registryEmpty ? { cached: false, fetchedAt: iso(0), results: [] } : limitsDoc()),
  "/api/limits/auto-reset": () => (registryEmpty ? { configured: false } : autoResetDoc()),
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
    if (FAIL.has(url.pathname)) return json({ error: "synthetic failure" }, 500);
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
    const fg = m.querySelector('[data-slot=provider-section]'); if (fg) hh.firstGroup = r(fg.getBoundingClientRect().height);
    const cd = m.querySelector('[data-slot=pool-group] [data-key]'); if (cd) hh.card = r(cd.getBoundingClientRect().height);
    const ps = m.querySelector('[data-slot=pool-group]'); if (ps) hh.poolKids = [...ps.children].map((c) => Math.round(c.getBoundingClientRect().height)).join(',');
    window.__f.push({ hh,  t: performance.now(), bottom: t ? r(t.getBoundingClientRect().bottom) : null, rows: body.length, rowH: body[0] ? r(body[0].getBoundingClientRect().height) : null, skel: m.querySelectorAll('[data-slot=skeleton], .animate-pulse').length, doc: r(document.documentElement.scrollHeight), k });
  } requestAnimationFrame(f); };
  requestAnimationFrame(f); })();`;


/**
 * The second recorder (round 4). Per frame: how many "Add identity" buttons a reader or a screen reader can reach, the "New identity"
 * button (top and background), the title and filter bar tops, and the push toggle card (top, height, and the bottom of its visible
 * content). It also counts every write of a stored skeleton height.
 */
const RECORDER2 = `(() => { window.__g = []; window.__writes = 0; window.__wk = {};
  const set = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k, v) { if (String(k).startsWith('ais.skeleton-height.')) { window.__writes++; window.__wk[k] = (window.__wk[k] || 0) + 1; } return set.call(this, k, v); };
  const r = (v) => Math.round(v * 10) / 10;
  const visible = (el) => { for (let n = el; n; n = n.parentElement) if (n.getAttribute('aria-hidden') === 'true') return false; return getComputedStyle(el).visibility !== 'hidden' && el.getClientRects().length > 0; };
  const f = () => { const m = document.querySelector('main'); if (m) {
    const buttons = [...m.querySelectorAll('button')];
    const add = buttons.filter((b) => b.textContent.includes('Add identity'));
    const nb = buttons.find((b) => b.textContent.trim() === 'New identity');
    const top = (el) => (el ? r(el.getBoundingClientRect().top) : null);
    const card = [...m.querySelectorAll('[data-slot=card]')].find((c) => c.textContent.includes('Reset and pool notifications'));
    let push = null;
    if (card) {
      const box = () => card.getBoundingClientRect(); let bottom = box().top;
      for (const e of card.querySelectorAll('*')) {
        if (!visible(e)) continue;
        const own = [...e.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim());
        if (!own && e.tagName !== 'BUTTON') continue;
        bottom = Math.max(bottom, e.getBoundingClientRect().bottom);
      }
      const desc = card.querySelector('.text-xs');
      push = { top: r(box().top), h: r(box().height), content: r(bottom - box().top), descH: desc ? r(desc.getBoundingClientRect().height) : 0, busy: card.getAttribute('aria-busy') === 'true' };
    }
    window.__g.push({ t: performance.now(), add: add.filter(visible).length, addAny: add.length, nb: nb ? { top: top(nb), bg: getComputedStyle(nb).backgroundColor } : null, h1: top(m.querySelector('h1')), fl: top(m.querySelector('[role=group][aria-label=Filters]')), push });
  } requestAnimationFrame(f); };
  requestAnimationFrame(f); })();`;

type Frame2 = { t: number; add: number; addAny: number; nb: { top: number; bg: string } | null; h1: number | null; fl: number | null; push: { top: number; h: number; content: number; descH: number; busy: boolean } | null };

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
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: RECORDER2 });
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

/* ----------------------------------- 4. Identities, round 4 ----------------------------------- */

const STEPS_LIVE = { "/api/identities": 300, "/api/pools/usage": 600, "/api/limits": 1_300, "/api/auth": 1_900, "/api/auth/refresh": 2_000, "/api/limits/auto-reset": 2_600, "/api/usage": 2_700 };

/** Opens the stub status page (clears nothing), so the next navigation is a full load of the app in the same tab and the same session storage. */
async function leaveApp(): Promise<void> {
  await page.send("Page.navigate", { url: `${base}/api/status` });
  await waitFor("the status page", 10_000, async () => page.eval<boolean>("location.pathname === '/api/status'"));
}
async function freshTab(): Promise<void> {
  await leaveApp();
  await page.eval("sessionStorage.clear()");
}
const storedKeys = () => page.eval<string[]>("Object.keys(sessionStorage).filter((k) => k.startsWith('ais.skeleton-height.'))");
function resetFlags(): void {
  registryEmpty = false;
  bedrockFirst = false;
  FAIL.clear();
  partialPool = false;
  idShape = "plain";
  DELAYS = {};
}

/** Opens a path with no delay and waits until a condition holds and the 250 ms write batch of the stored heights has passed. */
async function openSettled(path: string, condition: string): Promise<void> {
  DELAYS = {};
  await page.send("Page.navigate", { url: `${base}${path}` });
  await waitFor(`the settled page ${path}`, 20_000, async () => page.eval<boolean>(`document.querySelectorAll('main [data-slot=provider-section]').length === 3 || ${condition}`).then(() => page.eval<boolean>(`(${condition})`)));
  await sleep(600);
}

describe("Identities: a pool page visit does not set the height of the list skeleton (review point 1)", () => {
  for (const [width, height, mobile] of VIEWPORTS) {
    test(`${width} px: pool page, then the Provider view; the list skeleton holds the list height`, async () => {
      resetFlags();
      idShape = "live";
      partialPool = true;
      await setViewport(width, height, mobile);
      await freshTab();
      // Warm the Provider view first (its pool boxes store their height), then draw the same pools in the other places: the Pools
      // view and the pool page. Before the fix each place overwrote the key of the Provider view at the same window width.
      const loaded = "!document.querySelector('[aria-busy=true]') && document.querySelectorAll('[data-slot=pool-summary]').length >= 1";
      await openSettled("/identities", `${loaded} && document.querySelectorAll('main [data-slot=pool-group] [data-slot=pool-summary]').length === 2`);
      await openSettled("/identities?view=pools", `${loaded} && document.querySelectorAll('main [data-key] [data-slot=pool-summary]').length === 2`);
      await openSettled(`/identities/pools/claude/${encodeURIComponent(POOL_CLAUDE)}`, `${loaded} && !!document.querySelector('[data-slot=pool-detail] [data-slot=pool-summary]')`);
      const wrote = await storedKeys();
      console.log(`${width}px stored heights of pools: ${wrote.map((k) => k.replace("ais.skeleton-height.", "").replace(/SYNTHETIC_FIXTURE-/g, "")).filter((k) => k.startsWith("pool-summary") || k.startsWith("auto-reset")).join(" | ")}`);

      DELAYS = STEPS_LIVE;
      answered.clear();
      await page.send("Page.navigate", { url: `${base}/identities` });
      await waitFor("every answer", 40_000, async () => Object.keys(STEPS_LIVE).every((p) => answered.has(p)));
      await waitFor("the cards", 10_000, async () => page.eval<boolean>("document.querySelectorAll('main [data-slot=provider-section]').length === 3 && !document.querySelector('main [data-slot=pool-summary-loading], main [data-slot=pool-usage-loading]')"));
      const frames = await page.eval<Frame[]>("window.__f");
      const shift = await page.eval<number>("window.__ls");
      const keys = new Set(frames.flatMap((f) => Object.keys(f.k)));
      const moves: string[] = [];
      let worst = 0;
      for (const key of keys) {
        const v = frames.map((f) => f.k[key]).filter((e): e is number => e !== undefined);
        worst = Math.max(worst, spread(v));
        if (spread(v) > 4) moves.push(`${key} ${Math.min(...v)}..${Math.max(...v)}`);
      }
      const poolH = frames.map((f) => f.hh.poolGroup).filter((h): h is number => typeof h === "number");
      console.log(`${width}px list after the pool page: worst move ${worst.toFixed(1)} px, pool box height ${poolH[0]} -> ${poolH[poolH.length - 1]}, layout shift ${shift.toFixed(4)}${moves.length ? `, moved: ${moves.slice(0, 6).join("; ")}` : ""}`);
      await shot(`identities-after-pool-page-${width}.png`);
      expect(keys.size).toBeGreaterThan(8);
      expect(moves, "blocks that moved more than 4 px").toEqual([]);
      expect(shift, "cumulative layout shift").toBeLessThan(0.005);
    }, 120_000);
  }
});

describe("Identities: a console with no gateway registry (review point 2)", () => {
  for (const [width, height, mobile] of VIEWPORTS) {
    test(`${width} px: no visible "Add identity" at any time, the header row moves 0 px, "New identity" keeps its style`, async () => {
      resetFlags();
      registryEmpty = true;
      await setViewport(width, height, mobile);
      await freshTab();
      DELAYS = { ...STEPS_LIVE, "/api/identities": 1_200 };
      answered.clear();
      await page.send("Page.navigate", { url: `${base}/identities` });
      await waitFor("the empty state", 20_000, async () => page.eval<boolean>("document.body.innerText.includes('No identities')"));
      const at = (await page.eval<Frame2[]>("window.__g")).length;
      await waitFor("frames after the answer", 10_000, async () => (await page.eval<Frame2[]>("window.__g")).length > at + 15);
      const frames = await page.eval<Frame2[]>("window.__g");
      const withBar = frames.filter((f) => f.nb && f.h1 !== null && f.fl !== null);
      const shift = await page.eval<number>("window.__ls");
      const style = new Set(withBar.map((f) => f.nb!.bg));
      console.log(`${width}px no registry: ${withBar.length} frames, visible Add identity max ${Math.max(...frames.map((f) => f.add))}, title ${spread(withBar.map((f) => f.h1!))} px, buttons ${spread(withBar.map((f) => f.nb!.top))} px, filters ${spread(withBar.map((f) => f.fl!))} px, styles ${[...style].join(" | ")}, shift ${shift.toFixed(4)}`);
      await shot(`identities-no-registry-${width}.png`);
      expect(withBar.length).toBeGreaterThan(30);
      expect(Math.max(...frames.map((f) => f.add)), "visible Add identity buttons in any frame").toBe(0);
      expect(spread(withBar.map((f) => f.h1!)), "title top").toBeLessThanOrEqual(0.5);
      expect(spread(withBar.map((f) => f.nb!.top)), "header buttons top").toBeLessThanOrEqual(0.5);
      expect(spread(withBar.map((f) => f.fl!)), "filter bar top").toBeLessThanOrEqual(0.5);
      expect([...style], "background of New identity").toHaveLength(1);
      expect(shift, "cumulative layout shift").toBeLessThan(0.005);
    }, 90_000);
  }
});

describe("Identities: only a settled part stores its height (review point 3)", () => {
  /** Leaves the page by its own sidebar link (the parts unmount, as when a reader changes page). */
  async function toSessions(): Promise<void> {
    await page.eval("document.querySelector('a[href=\"/sessions\"]').click()");
    await waitFor("the Sessions page", 10_000, async () => page.eval<boolean>("location.pathname === '/sessions'"));
  }

  test("leave before the usage arrives: the partly loaded pool block stores nothing, the settled limit bars do", async () => {
    resetFlags();
    idShape = "live";
    await setViewport(1440, 900, false);
    await freshTab();
    DELAYS = { "/api/usage": 8_000 };
    answered.clear();
    await page.send("Page.navigate", { url: `${base}/identities` });
    await waitFor("a pool block with its usage pending", 20_000, async () => page.eval<boolean>("!!document.querySelector('[data-slot=pool-usage-loading]') && !!document.querySelector('[data-slot=limits-section]:not([aria-busy])') && Object.keys(sessionStorage).some((k) => k.startsWith('ais.skeleton-height.limits:'))"));
    await toSessions();
    const keys = (await storedKeys()).map((k) => k.replace("ais.skeleton-height.", ""));
    console.log(`stored after leaving early: ${keys.map((k) => k.replace("SYNTHETIC_FIXTURE-", "")).join(" | ")}`);
    expect(keys.filter((k) => k.startsWith("pool-summary:") || k.startsWith("pool-usage:")), "pool block keys of the partial state").toEqual([]);
    expect(keys.some((k) => k.startsWith("limits:")), "the settled limit bars are stored").toBe(true);
  }, 60_000);

  test("leave after the limits failed: the error line stores nothing", async () => {
    resetFlags();
    FAIL.add("/api/limits");
    await setViewport(1440, 900, false);
    await freshTab();
    await page.send("Page.navigate", { url: `${base}/identities` });
    await waitFor("the error line on a card", 20_000, async () => page.eval<boolean>("document.body.innerText.includes('Limits could not be loaded.')"));
    await toSessions();
    const keys = (await storedKeys()).map((k) => k.replace("ais.skeleton-height.", ""));
    console.log(`stored after the limits failed: ${keys.join(" | ") || "(none)"}`);
    expect(keys.filter((k) => k.startsWith("limits:")), "limit keys of the error state").toEqual([]);
  }, 60_000);

  test("a resize drag writes each height a few times, not once per frame", async () => {
    resetFlags();
    await setViewport(1200, 900, false);
    await freshTab();
    await page.send("Page.navigate", { url: `${base}/identities` });
    await waitFor("loaded cards", 20_000, async () => page.eval<boolean>("document.querySelectorAll('main [data-slot=provider-section]').length === 3 && !document.querySelector('main [aria-busy=true]') && Object.keys(sessionStorage).some((k) => k.startsWith('ais.skeleton-height.limits:'))"));
    await page.eval("window.__wk = {}; window.__writes = 0");
    for (let i = 0; i < 24; i++) await setViewport(1000 + i * 8, 900, false);
    // The writes of a drag are batched in a window; wait until the last batch has been written, then count.
    await waitFor("the batched writes", 5_000, async () => page.eval<boolean>("window.__writes > 0"));
    await sleep(700);
    const wk = await page.eval<Record<string, number>>("window.__wk");
    const names = new Set(Object.keys(wk).map((k) => k.replace(/@\d+$/, "")));
    const total = Object.values(wk).reduce((a, b) => a + b, 0);
    console.log(`24 resize steps: ${total} writes for ${names.size} stored heights`);
    expect(names.size).toBeGreaterThan(5);
    expect(total, "writes of stored heights during a 24 step resize").toBeLessThanOrEqual(names.size * 4);
  }, 60_000);
});

describe("Identities: the push toggle card is as tall as its own content once settled (review point 4)", () => {
  const STUBS: Record<string, string> = {
    // No push API at all: known before the browser answers.
    unsupported: "delete window.PushManager;",
    // The permission is blocked: also known at once.
    denied: "Object.defineProperty(Notification, 'permission', { get: () => 'denied' });",
    // A service worker without a subscription: the answer comes late, as in a real browser.
    off: "Object.defineProperty(Notification, 'permission', { get: () => 'default' }); window.PushManager = window.PushManager || function () {}; Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { getRegistration: () => new Promise((r) => setTimeout(() => r({ pushManager: { getSubscription: async () => null } }), 700)) } });",
    // The service worker is not registered (a build without a PWA): answered late as "unsupported".
    "unsupported-late": "Object.defineProperty(Notification, 'permission', { get: () => 'default' }); window.PushManager = window.PushManager || function () {}; Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { getRegistration: () => new Promise((r) => setTimeout(() => r(undefined), 700)) } });",
  };
  for (const state of Object.keys(STUBS)) {
    for (const [width, height, mobile] of [[360, 800, true], [390, 844, true]] as const) {
      test(`${state}, ${width} px: no empty row, no taller than its content, no move on a second visit`, async () => {
        resetFlags();
        await setViewport(width, height, mobile);
        const stub = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", { source: STUBS[state]! });
        try {
          for (const visitNo of ["first", "second"] as const) {
            if (visitNo === "first") await freshTab(); else await leaveApp();
            await page.send("Page.navigate", { url: `${base}/identities` });
            await waitFor("the settled card", 20_000, async () => page.eval<boolean>("(() => { const c = [...document.querySelectorAll('main [data-slot=card]')].find((x) => x.textContent.includes('Reset and pool notifications')); return !!c && c.getAttribute('aria-busy') !== 'true' && document.querySelectorAll('main [data-slot=provider-section]').length === 3; })()"));
            const frames = (await page.eval<Frame2[]>("window.__g")).filter((f) => f.push);
            const last = frames[frames.length - 1]!.push!;
            const tops = frames.map((f) => f.push!.top);
            const hs = frames.map((f) => f.push!.h);
            console.log(`${state} ${width}px ${visitNo} visit: card height ${last.h} px (content ${last.content} px + 12 px padding), text height ${last.descH} px, height over frames ${Math.min(...hs)}..${Math.max(...hs)}`);
            if (visitNo === "first") await shot(`push-card-${state}-${width}.png`);
            // Settled: the card ends 12 px (py-3) below the last visible content. An empty second row of controls would make it taller.
            expect(last.h, "card height against its visible content").toBeLessThanOrEqual(last.content + 12 + 1);
            if (visitNo === "second") {
              expect(spread(hs), "card height over the load").toBeLessThanOrEqual(1);
              expect(spread(tops), "card top over the load").toBeLessThanOrEqual(1);
            }
          }
        } finally {
          await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: stub.identifier });
        }
      }, 90_000);
    }
  }
});

describe("Identities: first provider group holds its height at 360 and 390 px (zero-window card and wrapped action button)", () => {
  for (const [width, height, mobile] of VIEWPORTS) {
    test(`second visit, ${width} px: first provider group height moves at most 4 px`, async () => {
      resetFlags();
      bedrockFirst = true;
      idShape = "live";
      await setViewport(width, height, mobile);
      const needs = Object.keys(STEPS_LIVE);
      await visit("/identities", "second", needs, STEPS_LIVE);
      await waitFor("the provider groups", 10_000, async () => page.eval<boolean>("document.querySelectorAll('main [data-slot=provider-section]').length === 4"));
      await sleep(1_200);
      const frames = await page.eval<Frame[]>("window.__f");
      const shift = await page.eval<number>("window.__ls");
      const groupHs = frames.map((f) => f.hh.firstGroup).filter((h): h is number => typeof h === "number");
      console.log(`${width}px bedrock-first identities: first group height ${groupHs[0]} -> ${groupHs[groupHs.length - 1]}, spread ${spread(groupHs).toFixed(1)} px, layout shift ${shift.toFixed(4)}`);
      await shot(`identities-first-group-${width}.png`);
      expect(groupHs.length).toBeGreaterThan(5);
      expect(spread(groupHs), "first provider group height").toBeLessThanOrEqual(4);
      expect(shift, "cumulative layout shift").toBeLessThan(0.005);
    }, 90_000);
  }
});

describe("Breakdown Top consumers: table height holds with 120 consumers", () => {
  for (const which of ["first", "second"] as const) {
    for (const [width, height, mobile] of VIEWPORTS) {
      test(`${which} visit, ${width} px: initial 25 rows with expand toggle and stable table bottom`, async () => {
        resetFlags();
        await setViewport(width, height, mobile);
        const needs = ["/api/usage/breakdown/series"];
        await visit("/breakdown/consumers", which, needs, { "/api/usage/breakdown/series": 1_800 });
        await waitFor("the loaded consumers table", 10_000, async () => page.eval<boolean>("document.querySelectorAll('main table tbody tr:not([aria-hidden])').length === 25"));
        await sleep(1_000);
        const frames = await page.eval<Frame[]>("window.__f");
        const shift = await page.eval<number>("window.__ls");
        const bottoms = frames.filter((f) => f.bottom !== null).map((f) => f.bottom as number);
        const rowHs = frames.filter((f) => f.rowH !== null).map((f) => f.rowH as number);
        const expandText = await page.eval<string>("[...document.querySelectorAll('main button')].find((b) => /Show top 100/.test(b.textContent || ''))?.textContent?.trim() || ''");
        console.log(`${which} ${width}px breakdown consumers: bottom ${bottoms[0]} -> ${bottoms[bottoms.length - 1]}, spread ${spread(bottoms).toFixed(1)} px, rowH ${rowHs[0]} -> ${rowHs[rowHs.length - 1]}, shift ${shift.toFixed(4)}`);
        await shot(`breakdown-consumers-${which}-${width}.png`);
        expect(expandText).toBe("Show top 100");
        expect(spread(rowHs), "first row height").toBeLessThanOrEqual(1);
        expect(shift, "cumulative layout shift").toBeLessThan(0.005);
        if (which === "second") {
          expect(spread(bottoms), "table bottom on second visit").toBeLessThanOrEqual(4);
        } else {
          expect(bottoms[bottoms.length - 1]! - bottoms[0]!, "first visit growth bounded under 1000 px").toBeLessThan(1000);
          expect(Math.min(...bottoms), "table never shrinks").toBeGreaterThanOrEqual(bottoms[0]! - 4);
        }
      }, 90_000);
    }
  }
});
