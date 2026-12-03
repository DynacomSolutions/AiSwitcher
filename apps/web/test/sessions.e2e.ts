// End-to-end: the Sessions page in the built WebUI, driven in real Chromium over CDP.
//
// Not picked up by plain `bun test` (the file name has no .test. part). Run from the repo root with:
//   (cd apps/web && pnpm install --frozen-lockfile && pnpm build) && bun test ./apps/web/test/sessions.e2e.ts
// Env: AIS_E2E_CHROMIUM (binary), AIS_E2E_EVIDENCE (dir for screenshots), AIS_WEB_E2E_SCRATCH (run folder).
//
// No daemon runs here. A small static server serves apps/web/dist and answers the sessions routes with synthetic data.
// The host tree read is slow on purpose (a cold host scan takes minutes). The page must show the gateway table first, keep
// its frame (layout shift under 0.1), count each source on its own, say why the Window filter is off, keep every filter
// in the URL, and link a row to its archived transcript.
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

const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const session = (id: string, provider: string, identity: string, minutesAgo: number, active: boolean) => ({
  sessionId: id, app: `agents-${provider}`, provider, identity, identities: [{ identity, requests: 4, firstSeen: iso(minutesAgo + 30), lastSeen: iso(minutesAgo) }],
  client: null, startedAt: iso(minutesAgo + 30), lastRequestAt: iso(minutesAgo), requests: 4, failedRequests: 0, active,
  transcript: { status: "not-served", node: null, note: "transcript on node unknown node: not served yet" },
});
const SESSIONS = [
  session("11111111-aaaa-4aaa-8aaa-000000000001", "claude", "alpha", 2, true),
  session("11111111-aaaa-4aaa-8aaa-000000000002", "claude", "alpha", 90, false),
  session("11111111-aaaa-4aaa-8aaa-000000000003", "codex", "beta", 4, true),
];
const gatewayDoc = (rows: typeof SESSIONS, over: Record<string, unknown> = {}) => ({
  sessions: rows, total: rows.length, activeCount: rows.filter(r => r.active).length, truncated: false, days: 30,
  rule: "gateway sessions active in the last 10 min", error: null, asOf: new Date().toISOString(), ...over,
});
const emptyTree = () => ({ tools: [{ tool: "claude", identity: "alpha", nodes: [] }, { tool: "codex", identity: "beta", nodes: [] }], generatedAt: new Date().toISOString(), days: 30, cached: false, stale: false });

let treeDelayMs = 0;
// The other slow sources. The live console answers the gateway list, the archive and the identities at different times.
let gatewayDelayMs = 0;
let archiveDelayMs = 0;
let registryDelayMs = 0;
let archiveSessions: Record<string, unknown>[] = [];
// A cluster console says `store` in /api/status: no host tree, the archive is the transcript source.
let sessionsSource: "store" | undefined;
let statusDelayMs = 0;
let statusAisHome: string | undefined;
let archiveNodes: Record<string, unknown>[] = [];
let archiveMissing = false;
let treeRequests = 0;
let gatewayOver: Record<string, unknown> = {};
let gatewayRowsOut: typeof SESSIONS | undefined;
const gatewayRequests: string[] = [];

let server: ReturnType<typeof Bun.serve> | undefined;
let runDir = "";
let shortTmp = "";
let chrome: ReturnType<typeof Bun.spawn> | undefined;
let cdp: Cdp | undefined;
let page: Session;
let base = "";

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const identity = (name: string) => ({ name, label: name, configDir: `/x/${name}`, configDirExists: true, effectiveColour: "#000000" });

async function serve(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/api/sessions/gateway") {
    gatewayRequests.push(url.search);
    if (gatewayDelayMs > 0) await new Promise((r) => setTimeout(r, gatewayDelayMs));
    return json(gatewayDoc(gatewayRowsOut ?? SESSIONS, gatewayOver));
  }
  if (url.pathname === "/api/sessions/tree") {
    treeRequests += 1;
    if (treeDelayMs > 0) await new Promise((r) => setTimeout(r, treeDelayMs));
    return json(emptyTree());
  }
  if (url.pathname === "/api/transcripts/sessions") {
    if (archiveDelayMs > 0) await new Promise((r) => setTimeout(r, archiveDelayMs));
  }
  if (url.pathname === "/api/transcripts/sessions" && archiveMissing) return json({ error: "the transcript archive is not configured (set AIS_TRANSCRIPT_STORE_URL)" }, 503);
  if (url.pathname === "/api/transcripts/sessions") return json({ enabled: true, days: 30, sessions: archiveSessions, nodes: archiveNodes, generatedAt: new Date().toISOString() });
  if (url.pathname === "/api/identities" && registryDelayMs > 0) await new Promise((r) => setTimeout(r, registryDelayMs));
  if (url.pathname === "/api/identities") return json({ registries: [{ toolName: "claude", path: "p", identities: [identity("alpha"), identity("gamma")] }, { toolName: "codex", path: "p", identities: [identity("beta")] }] });
  if (url.pathname === "/api/pools/usage") return json({ todayKey: "2026-11-25", weekStartKey: "2026-11-19", pools: [{ tool: "claude", name: "team", members: [{ name: "alpha" }, { name: "gamma" }] }], gateway: { today: { configured: false, rows: [] }, week: { configured: false, rows: [] } } });
  if (url.pathname === "/api/status") {
    if (statusDelayMs > 0) await new Promise((r) => setTimeout(r, statusDelayMs));
    return json({ ok: true, version: "0.0.0-synthetic", ...(statusAisHome ? { aisHome: statusAisHome } : {}), ...(sessionsSource ? { sessionsSource } : {}) });
  }
  if (url.pathname.startsWith("/api/")) return json({ error: "not part of this test" }, 404);
  const file = normalize(join(distDir, url.pathname));
  if (file.startsWith(distDir) && extname(file) && (await Bun.file(file).exists())) {
    return new Response(Bun.file(file), { headers: { "content-type": MIME[extname(file)] ?? "application/octet-stream" } });
  }
  return new Response(Bun.file(join(distDir, "index.html")), { headers: { "content-type": MIME[".html"]! } });
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function waitFor<T>(what: string, ms: number, fn: () => Promise<T | undefined | false>): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

const search = () => page.eval<string>("location.search");
const pathname = () => page.eval<string>("location.pathname");
const historyLength = () => page.eval<number>("history.length");
const mainText = () => page.eval<string>("document.querySelector('main').innerText");

async function setViewport(width: number, height: number, mobile: boolean): Promise<void> {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
}

async function open(path: string, ready: () => Promise<unknown>): Promise<void> {
  gatewayRequests.length = 0;
  await page.send("Page.navigate", { url: `${base}${path}` });
  await waitFor(`${path} to render`, 20_000, async () => ready());
  await sleep(150);
}

async function clickAt(expression: string): Promise<void> {
  const point = await page.eval<{ x: number; y: number } | null>(`(() => { const el = (${expression}); if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!point) throw new Error(`nothing to click for ${expression}`);
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
}

/** Opens a multiselect by its trigger label and ticks one option by its text. */
async function pick(label: string, option: string): Promise<void> {
  await clickAt(`[...document.querySelectorAll('main [role=group][aria-label=Filters] button')].find(b => b.textContent.trim().startsWith(${JSON.stringify(label)}))`);
  await waitFor(`the ${label} list`, 5_000, async () => page.eval<boolean>(`!!document.querySelector('[role=option]')`));
  await clickAt(`[...document.querySelectorAll('[role=option]')].find(o => o.textContent.trim() === ${JSON.stringify(option)})`);
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" });
}

async function shot(name: string): Promise<void> {
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  const r = await page.send<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  await writeFile(join(evidence, name), Buffer.from(r.data, "base64"));
}

beforeAll(async () => {
  if (!chromium) throw new Error("no Chromium found; set AIS_E2E_CHROMIUM");
  if (!existsSync(join(distDir, "index.html"))) throw new Error(`apps/web is not built (${distDir}/index.html missing); run pnpm build in apps/web`);
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: serve });
  base = `http://127.0.0.1:${server.port}`;
  await mkdir(scratchRoot, { recursive: true });
  runDir = await mkdtemp(join(scratchRoot, "ais-web-sessions-e2e-"));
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
  // Layout shift, summed as the browser reports it, from the first paint on.
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__cls = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) { window.__cls += e.value; (window.__shifts ??= []).push([Math.round(e.startTime), e.value, (e.sources ?? []).map((x) => (x.node?.nodeName ?? '?') + '.' + String(x.node?.className ?? '').slice(0, 40) + '#' + (x.node?.getAttribute?.('data-slot') ?? ''))]); } }).observe({ type: 'layout-shift', buffered: true });` });
  // Top of the table head and of its first row, on every frame from the first paint (the gateway table is the first table).
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__tbl = []; (() => { const r = (v) => Math.round(v * 10) / 10; const f = () => { const m = document.querySelector('main'); const th = m?.querySelector('table thead th'); if (th) { const tr = m.querySelector('table tbody tr'); window.__tbl.push({ h: r(th.getBoundingClientRect().top), w: tr ? r(tr.getBoundingClientRect().top) : null, t: r(m.querySelector('h1')?.getBoundingClientRect().top ?? 0) }); } requestAnimationFrame(f); }; requestAnimationFrame(f); })();` });
  // Layout recorder, every frame from the first paint: left edges of the gateway table head, its width, its bottom, the top of the
  // transcript note, the top of the archive heading and the top of the sidebar footer.
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__lay = []; (() => { const r = (v) => Math.round(v * 10) / 10; const f = () => { const m = document.querySelector('main'); const t = m?.querySelector('table'); const th = t ? [...t.querySelectorAll('thead th')] : []; if (th.length) { const note = m.querySelector('[data-slot=transcript-note]'); const arch = [...m.querySelectorAll('h2, h3, [data-slot=card-title]')].find((e) => e.textContent.trim().startsWith('Archive')); const foot = document.querySelector('aside [class*=border-t] p'); window.__lay.push({ x: th.map((e) => r(e.getBoundingClientRect().left)), w: r(t.getBoundingClientRect().width), b: r(t.getBoundingClientRect().bottom), n: note ? r(note.getBoundingClientRect().top) : null, a: arch && arch.offsetParent !== null ? r(arch.getBoundingClientRect().top) : null, f: foot ? r(foot.getBoundingClientRect().top) : null }); } requestAnimationFrame(f); }; requestAnimationFrame(f); })();` });
  await setViewport(1440, 900, false);
}, 120_000);

afterAll(async () => {
  try { cdp?.close(); } catch { /* gone */ }
  if (chrome) { chrome.kill(); await chrome.exited; }
  if (server) await server.stop(true);
  if (shortTmp) await rm(shortTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  if (runDir) await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}, 60_000);

const cls = () => page.eval<number>("window.__cls ?? 0");
const countText = () => page.eval<string>("document.querySelector('main [data-slot=source-count]')?.textContent ?? ''");
const gatewayRows = () => page.eval<number>("[...document.querySelectorAll('main table tbody tr')].filter((r) => !r.closest('[aria-busy=true]')).length");
/** The skeleton reserves the row count of the last answer in this tab. A test sets it to the size of its fixture. */
async function seedRows(n: number): Promise<void> {
  await page.send("Page.navigate", { url: `${base}/api/status` });
  await sleep(200);
  await page.eval(`sessionStorage.setItem('ais.sessions.gateway-rows', '${n}')`);
}
const windowButton = () => page.eval<{ disabled: boolean; title: string; text: string }>(`(() => { const b = [...document.querySelectorAll('main [role=group][aria-label=Filters] button')].find(x => x.textContent.trim().startsWith('Window')); return { disabled: b.disabled || b.getAttribute('aria-disabled') === 'true', title: b.closest('[data-window-reason]').getAttribute('title') ?? '', text: b.textContent.trim() }; })()`);

describe("Sessions page at 390 px", () => {
  // Eight active sessions. The skeleton reserves the row count the tab saw last (eight here), so the list swaps in place.
  const EIGHT = Array.from({ length: 8 }, (_, i) => session(`22222222-aaaa-4aaa-8aaa-00000000000${i}`, i % 2 ? "codex" : "claude", i % 2 ? "beta" : "alpha", i + 1, true));
  test("slow sources do not shift the page: under 0.05 from navigation start to 8 s after load", async () => {
    await setViewport(390, 800, true);
    gatewayDelayMs = 700; archiveDelayMs = 1_800; registryDelayMs = 1_200; treeDelayMs = 3_000;
    archiveSessions = [];
    gatewayRowsOut = EIGHT;
    await seedRows(8);
    try {
      await page.send("Page.navigate", { url: `${base}/sessions` });
      await waitFor("the table", 20_000, async () => (await gatewayRows()) >= 8);
      await waitFor("the host read", 15_000, async () => (await countText()).includes("This node"));
      await sleep(8_000);
      const shifts = await page.eval<unknown>("window.__shifts ?? []");
      expect(await cls(), JSON.stringify(shifts)).toBeLessThan(0.05);
      await shot("d11-sessions-390.png");
    } finally {
      gatewayDelayMs = 0; archiveDelayMs = 0; registryDelayMs = 0; treeDelayMs = 0; gatewayRowsOut = undefined;
    }
  }, 90_000);

  test("the count line says 'at least' only for a list that the gateway cut", async () => {
    await setViewport(1440, 900, false);
    gatewayRowsOut = EIGHT;
    try {
      await open("/sessions", async () => (await gatewayRows()) >= 8);
      expect(await countText()).toContain("Gateway: 8 sessions, 8 active");
      expect(await countText()).not.toContain("at least");
      gatewayOver = { truncated: true };
      await open("/sessions", async () => (await gatewayRows()) >= 8);
      expect(await countText()).toContain("Gateway: at least 8 sessions, 8 active");
    } finally {
      gatewayRowsOut = undefined; gatewayOver = {};
    }
  }, 60_000);

  test("the filter row scrolls sideways with a visible sign, and the last control can be reached", async () => {
    await setViewport(390, 800, true);
    await open("/sessions", async () => (await gatewayRows()) >= 3);
    const row = `document.querySelector('main [data-slot=filter-row]')`;
    await waitFor("the end sign", 5_000, async () => page.eval<boolean>(`${row}.getAttribute('data-more-end') === 'true'`));
    // The sign is a fade on the cut edge: the row carries a mask.
    expect(await page.eval<string>(`getComputedStyle(${row}).maskImage || getComputedStyle(${row}).webkitMaskImage`)).toContain("gradient");
    await shot("d11-sessions-filters-390.png");
    await page.eval(`${row}.scrollLeft = ${row}.scrollWidth`);
    await waitFor("the end sign to go", 5_000, async () => page.eval<boolean>(`${row}.getAttribute('data-more-end') !== 'true'`));
    expect(await page.eval<boolean>(`${row}.getAttribute('data-more-start') === 'true'`)).toBe(true);
    const edge = await page.eval<{ right: number; vw: number }>(`(() => { const b = [...${row}.querySelectorAll('button')].filter((x) => x.textContent.trim().startsWith('Window')).at(-1); return { right: b.getBoundingClientRect().right, vw: document.documentElement.clientWidth }; })()`);
    expect(edge.right).toBeLessThanOrEqual(edge.vw);
  }, 60_000);
});

describe("Sessions table on a phone", () => {
  for (const width of [360, 390]) {
    test(`the table scrolls sideways with a fade on the cut edge (${width}px)`, async () => {
      await setViewport(width, 800, true);
      gatewayRowsOut = Array.from({ length: 5 }, (_, i) => session(`55555555-aaaa-4aaa-8aaa-00000000000${i}`, "claude", "alpha", i + 1, true));
      try {
        await open("/sessions", async () => (await gatewayRows()) >= 5);
        const box = `document.querySelector('main [data-slot=table-container]')`;
        await waitFor("the end fade", 5_000, async () => page.eval<boolean>(`${box}.getAttribute('data-more-end') === 'true'`));
        expect(await page.eval<number>(`${box}.scrollWidth - ${box}.clientWidth`)).toBeGreaterThan(100);
        expect(await page.eval<string>(`getComputedStyle(${box}).maskImage || getComputedStyle(${box}).webkitMaskImage`)).toContain("gradient");
        await shot(`d14-table-fade-${width}.png`);
        await page.eval(`${box}.scrollLeft = ${box}.scrollWidth`);
        await waitFor("the end fade to go", 5_000, async () => page.eval<boolean>(`${box}.getAttribute('data-more-end') !== 'true'`));
        expect(await page.eval<boolean>(`${box}.getAttribute('data-more-start') === 'true'`)).toBe(true);
      } finally {
        gatewayRowsOut = undefined;
      }
    }, 60_000);
  }
});

describe("Sessions page layout shift in the live order", () => {
  // The live console: about 22 gateway rows, answers 2 to 6 s after load, and a count line that wraps to two lines at 390 px.
  const LIVE = Array.from({ length: 22 }, (_, i) => session(`33333333-aaaa-4aaa-8aaa-0000000000${String(i).padStart(2, "0")}`, i % 3 ? "claude" : "codex", i % 3 ? "alpha" : "beta", i + 1, true));
  const ARCHIVED = Array.from({ length: 6 }, (_, i) => ({ node: "node-synthetic-1", tool: "claude", identity: "alpha", projectKey: "p", sessionId: `44444444-aaaa-4aaa-8aaa-00000000000${i}`, generation: 0, bytes: 10, parts: 1, firstEventAt: null, lastEventAt: iso(i + 2), lastShippedAt: iso(i + 2), divergedGenerations: 0, ledger: null }));
  for (const [width, height, mobile, limit] of [[390, 844, true, 0.02], [1440, 900, false, 0.02]] as const) {
    test(`at ${width} px the late answers (gateway 2.5 s, identities 3.5 s, archive 4.5 s, host 6 s) shift the page under ${limit}`, async () => {
      await setViewport(width, height, mobile);
      gatewayDelayMs = 2_500; registryDelayMs = 3_500; archiveDelayMs = 4_500; treeDelayMs = 6_000;
      archiveSessions = ARCHIVED;
      gatewayRowsOut = LIVE;
      await page.send("Page.navigate", { url: `${base}/api/status` });
      await sleep(200);
      await page.eval("sessionStorage.clear()");
      try {
        await page.send("Page.navigate", { url: `${base}/sessions` });
        await waitFor("the table", 20_000, async () => (await gatewayRows()) >= 22);
        await waitFor("the host read", 15_000, async () => (await countText()).includes("This node"));
        await sleep(4_000);
        const shifts = await page.eval<unknown>("window.__shifts ?? []");
        const value = await cls();
        console.log(`CLS ${width}px = ${value.toFixed(4)} ${JSON.stringify(shifts)}`);
        await shot(`d14-sessions-cls-${width}.png`);
        expect(value, JSON.stringify(shifts)).toBeLessThan(limit);
      } finally {
        gatewayDelayMs = 0; archiveDelayMs = 0; registryDelayMs = 0; treeDelayMs = 0; gatewayRowsOut = undefined; archiveSessions = [];
      }
    }, 90_000);
  }
});

describe("Sessions page", () => {
  for (const [width, mobile] of [[1440, false], [390, true]] as const) {
    test(`at ${width} px the gateway table shows before the slow host read, with no layout shift`, async () => {
      await setViewport(width, mobile ? 800 : 900, mobile);
      treeDelayMs = 3_000;
      archiveSessions = [];
      await seedRows(3);
      await open("/sessions", async () => (await gatewayRows()) >= 3);
      // The host read has not answered: its count is absent, the gateway count is there.
      expect(await countText()).toBe("Gateway: 3 sessions, 2 active");
      await waitFor("the host read", 15_000, async () => (await countText()).includes("This node"));
      expect(await countText()).toBe("Gateway: 3 sessions, 2 active \u00b7 This node: no local transcripts");
      await sleep(500);
      const box = await page.eval<{ left: number; right: number; vw: number; sw: number; cw: number }>(`(() => { const el = document.querySelector('main [data-slot=source-count]'); const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, vw: document.documentElement.clientWidth, sw: el.scrollWidth, cw: el.clientWidth }; })()`);
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(box.vw);
      expect(box.sw).toBeLessThanOrEqual(box.cw);
      expect(await cls()).toBeLessThan(0.1);
      // The table says once what the Transcript column cannot show.
      expect(await mainText()).toContain("The gateway ledger does not say which node");
      expect(await mainText()).not.toContain("transcript on node unknown");
      await shot(`d9-sessions-${width}.png`);
    }, 60_000);
  }

  test("the Window filter is off with Active only, says why, and works with all sessions", async () => {
    treeDelayMs = 0;
    await setViewport(1440, 900, false);
    await open("/sessions", async () => (await gatewayRows()) >= 3);
    const off = await windowButton();
    expect(off.disabled).toBe(true);
    expect(off.title).toContain("Turn off Active only");
    expect(off.text).not.toContain("Last 30 days");
    await open("/sessions?view=all", async () => (await gatewayRows()) >= 3);
    const on = await windowButton();
    expect(on.disabled).toBe(false);
    expect(on.text).toContain("Last 30 days");
  }, 60_000);

  test("provider and identity are multiselects in the URL, the gateway read takes the lists", async () => {
    await open("/sessions", async () => (await gatewayRows()) >= 3);
    const before = await historyLength();
    await pick("Provider", "claude");
    await waitFor("the first provider", 5_000, async () => decodeURIComponent(await search()) === "?provider=claude");
    await sleep(300);
    await pick("Provider", "codex");
    await waitFor(`the provider URL (now ${await search()})`, 5_000, async () => decodeURIComponent(await search()) === "?provider=claude,codex");
    await waitFor("the list read", 5_000, async () => gatewayRequests.some(r => r.includes("provider=claude%2Ccodex")));
    expect(await historyLength()).toBe(before);
    // A pool address selects its members and reads them as a list.
    await open(`/sessions?pool=claude${"."}team`, async () => (await gatewayRows()) >= 1);
    await waitFor("the pool read", 5_000, async () => gatewayRequests.some(r => r.includes("identity=claude.alpha%2Cclaude.gamma")));
    expect(await gatewayRows()).toBe(2);
    // Old addresses still work and are rewritten in place.
    await open("/sessions?tool=claude&show=all", async () => (await search()).includes("provider=claude"));
    expect(await search()).toBe("?provider=claude&view=all");
  }, 60_000);

  test("a row links to its archived transcript when the archive holds it", async () => {
    archiveSessions = [{ node: "node-synthetic-1", tool: "claude", identity: "alpha", projectKey: "p", sessionId: "11111111-aaaa-4aaa-8aaa-000000000001", generation: 0, bytes: 10, parts: 1, firstEventAt: null, lastEventAt: iso(2), lastShippedAt: iso(2), divergedGenerations: 0, ledger: null }];
    await open("/sessions", async () => (await mainText()).includes("Read \u00b7 node-synthetic-1"));
    expect(await mainText()).toContain("1 of 3 sessions are in the transcript archive");
    await clickAt(`[...document.querySelectorAll('main table button')].find(b => b.textContent.includes('Read'))`);
    await waitFor("the archive address", 5_000, async () => (await search()).includes("archive="));
    expect(decodeURIComponent(await search())).toContain('["node-synthetic-1","claude","alpha","p","11111111-aaaa-4aaa-8aaa-000000000001",0]');
  }, 60_000);
});

describe("Sessions table holds its place when the archive answers late (live fault of 3 Dec 2026)", () => {
  // Live shape: 22 gateway rows, the archive answers 2 s after the list, 6 of them are archived, and one node has not finished its import.
  const ROWS = Array.from({ length: 22 }, (_, i) => session(`88888888-aaaa-4aaa-8aaa-0000000000${String(i).padStart(2, "0")}`, i % 3 ? "claude" : "codex", i % 3 ? "alpha" : "beta", i + 1, true));
  const ARCH = Array.from({ length: 6 }, (_, i) => ({ node: "node-synthetic-1", tool: "claude", identity: "alpha", projectKey: "p", sessionId: `88888888-aaaa-4aaa-8aaa-0000000000${String(i * 3 + 1).padStart(2, "0")}`, generation: 0, bytes: 10, parts: 1, firstEventAt: null, lastEventAt: iso(i + 2), lastShippedAt: iso(i + 2), divergedGenerations: 0, ledger: null }));
  const NODES = [
    { node: "node-synthetic-1", filesTotal: 24916, filesShipped: 2995, bytesTotal: 600000, bytesShipped: 70000, filesDiverged: 0, failures: 0, lastShipAt: iso(1), lastScanAt: iso(1), lastError: null, importComplete: false, importLabel: "import 2995 of 24916 files" },
    { node: "node-synthetic-2", filesTotal: 6, filesShipped: 6, bytesTotal: 60, bytesShipped: 60, filesDiverged: 0, failures: 0, lastShipAt: iso(1), lastScanAt: iso(1), lastError: null, importComplete: true, importLabel: null },
  ];
  for (const [width, height, mobile] of [[360, 800, true], [390, 844, true], [1440, 900, false]] as const) {
    test(`at ${width} px the table head and the first row move at most 1 px from the first paint`, async () => {
      await setViewport(width, height, mobile);
      sessionsSource = "store"; gatewayDelayMs = 500; archiveDelayMs = 2_500;
      archiveSessions = ARCH; archiveNodes = NODES; gatewayRowsOut = ROWS;
      await page.send("Page.navigate", { url: `${base}/api/status` });
      await sleep(200);
      await page.eval("sessionStorage.clear()");
      try {
        await page.send("Page.navigate", { url: `${base}/sessions` });
        await waitFor("the table", 20_000, async () => (await gatewayRows()) >= 22);
        await waitFor("the archive note", 15_000, async () => (await mainText()).includes("sessions are in the transcript archive"));
        await sleep(1_000);
        const frames = await page.eval<{ h: number; w: number | null; t: number }[]>("window.__tbl");
        const spread = (v: number[]) => (v.length ? Math.max(...v) - Math.min(...v) : NaN);
        const head = frames.map((f) => f.h);
        const first = frames.map((f) => f.w).filter((v): v is number => v !== null);
        console.log(`sessions ${width}px: frames ${frames.length}, title ${spread(frames.map((f) => f.t))}, head ${Math.min(...head)}..${Math.max(...head)}, first row ${Math.min(...first)}..${Math.max(...first)}`);
        await shot(`sessions-late-archive-${width}.png`);
        expect(frames.length).toBeGreaterThan(10);
        expect(spread(head), "table head top").toBeLessThanOrEqual(1);
        expect(spread(first), "first row top").toBeLessThanOrEqual(1);
      } finally {
        sessionsSource = undefined; gatewayDelayMs = 0; archiveDelayMs = 0; archiveNodes = []; archiveSessions = []; gatewayRowsOut = undefined;
      }
    }, 90_000);
  }
});

describe("Sessions page in a cluster console (the archive is the only transcript source)", () => {
  const LIVE = Array.from({ length: 22 }, (_, i) => session(`66666666-aaaa-4aaa-8aaa-0000000000${String(i).padStart(2, "0")}`, i % 3 ? "claude" : "codex", i % 3 ? "alpha" : "beta", i + 1, true));
  const ARCHIVED = Array.from({ length: 6 }, (_, i) => ({ node: "node-synthetic-1", tool: "claude", identity: "alpha", projectKey: "p", sessionId: `77777777-aaaa-4aaa-8aaa-00000000000${i}`, generation: 0, bytes: 10, parts: 1, firstEventAt: null, lastEventAt: iso(i + 2), lastShippedAt: iso(i + 2), divergedGenerations: 0, ledger: null }));
  const NODE = { node: "node-synthetic-1", filesTotal: 6, filesShipped: 6, bytesTotal: 60, bytesShipped: 60, filesDiverged: 0, failures: 0, lastShipAt: iso(1), lastScanAt: iso(1), lastError: null, importComplete: true, importLabel: null };
  const reset = () => { sessionsSource = undefined; statusDelayMs = 0; archiveNodes = []; archiveMissing = false; archiveSessions = []; gatewayDelayMs = 0; archiveDelayMs = 0; registryDelayMs = 0; treeDelayMs = 0; gatewayRowsOut = undefined; };

  for (const [width, height, mobile, limit] of [[390, 844, true, 0.02], [1440, 900, false, 0.02]] as const) {
    test(`at ${width} px it shows the gateway table then the archive, reads no host tree, and shifts under ${limit}`, async () => {
      await setViewport(width, height, mobile);
      sessionsSource = "store"; statusDelayMs = 1_000; gatewayDelayMs = 2_500; registryDelayMs = 3_500; archiveDelayMs = 4_500;
      archiveSessions = ARCHIVED; archiveNodes = [NODE]; gatewayRowsOut = LIVE;
      await page.send("Page.navigate", { url: `${base}/api/status` });
      await sleep(1_200);
      await page.eval("sessionStorage.clear()");
      treeRequests = 0;
      try {
        await page.send("Page.navigate", { url: `${base}/sessions` });
        await waitFor("the table", 20_000, async () => (await gatewayRows()) >= 22);
        await waitFor("the archive rows", 15_000, async () => (await mainText()).includes("node-synthetic-1"));
        await sleep(4_000);
        const shifts = await page.eval<unknown>("window.__shifts ?? []");
        const value = await cls();
        console.log(`CLS cluster ${width}px = ${value.toFixed(4)} ${JSON.stringify(shifts)}`);
        const text = await mainText();
        expect(text).not.toContain("local transcripts");
        expect(text).not.toContain("This node");
        expect(text).toContain("Archive: all nodes");
        expect(await countText()).toBe("Gateway: 22 sessions, 22 active");
        expect(treeRequests).toBe(0);
        await shot(`d15-sessions-cluster-${width}.png`);
        expect(value, JSON.stringify(shifts)).toBeLessThan(limit);
      } finally {
        reset();
      }
    }, 90_000);
  }

  test("a store with no shipper says so, and a console without archive settings says what is missing", async () => {
    await setViewport(1440, 900, false);
    sessionsSource = "store";
    try {
      archiveSessions = []; archiveNodes = [];
      await open("/sessions", async () => (await mainText()).includes("No agent node has shipped transcripts yet"));
      archiveMissing = true;
      await open("/sessions", async () => (await mainText()).includes("This console has no transcript archive yet"));
      expect(await mainText()).toContain("AIS_TRANSCRIPT_STORE_URL");
      expect(treeRequests).toBe(0);
    } finally {
      reset();
    }
  }, 60_000);

  test("a host install still reads its tree", async () => {
    await setViewport(1440, 900, false);
    treeRequests = 0;
    await open("/sessions", async () => (await countText()).includes("This node"));
    expect(treeRequests).toBeGreaterThan(0);
    expect(await mainText()).toContain("Session trees on this node");
  }, 60_000);
});

describe("Sessions table keeps its columns and its place when the list arrives (live fault of 3 Dec 2026)", () => {
  // The live shape: the ledger holds 16 rows with long app and identity names, the skeleton reserves 20 (first visit) or 16 (later
  // visit), the archive answers after the list, and the status answer (with the path in the sidebar footer) comes late.
  const LONG = Array.from({ length: 16 }, (_, i) => {
    const row = session(`66666666-aaaa-4aaa-8aaa-0000000000${String(i).padStart(2, "0")}`, i % 2 ? "codex" : "claude", `SYNTHETIC_FIXTURE-identity-with-a-long-name-${i}`, i + 3, i < 12);
    return { ...row, app: `synthetic-application-with-a-very-long-name-${i}`, requests: 1_234_567 + i, failedRequests: i % 3, transcript: { status: "not-served", node: `synthetic-node-with-a-long-name-${i % 4}`, note: "n" } };
  });
  const ARCHIVED = LONG.slice(0, 10).map((row, i) => ({ node: "node-synthetic-1", tool: row.provider, identity: row.identity, projectKey: "p", sessionId: row.sessionId, generation: 0, bytes: 10, parts: 1, firstEventAt: null, lastEventAt: iso(i + 2), lastShippedAt: iso(i + 2), divergedGenerations: 0, ledger: null }));
  const spread = (v: number[]) => (v.length === 0 ? NaN : Math.max(...v) - Math.min(...v));
  type Lay = { x: number[]; w: number; b: number; n: number | null; a: number | null; f: number | null };
  for (const visit of ["first", "second"] as const) {
    for (const [width, height, mobile] of [[360, 800, true], [390, 844, true], [1440, 900, false]] as const) {
      test(`${visit} visit at ${width} px: head columns, table width, note and sidebar footer hold from the first frame`, async () => {
        await setViewport(width, height, mobile);
        gatewayDelayMs = 1_000; archiveDelayMs = 2_000; statusDelayMs = 1_300; treeDelayMs = 2_500;
        statusAisHome = "/synthetic/ais-home";
        archiveSessions = ARCHIVED;
        gatewayRowsOut = LONG;
        await page.send("Page.navigate", { url: `${base}/api/status` });
        await sleep(200);
        await page.eval("sessionStorage.clear()");
        if (visit === "second") await page.eval("sessionStorage.setItem('ais.sessions.gateway-rows', '16')");
        try {
          await page.send("Page.navigate", { url: `${base}/sessions` });
          await waitFor("the loaded rows", 20_000, async () => (await gatewayRows()) >= 16);
          await waitFor("the archive note", 20_000, async () => page.eval<boolean>("!!document.querySelector('[data-slot=transcript-note]')"));
          await waitFor("the host read", 15_000, async () => (await countText()).includes("This node"));
          await waitFor("the footer path", 10_000, async () => page.eval<boolean>("(document.querySelector('aside')?.textContent ?? '').includes('/synthetic/ais-home')"));
          await sleep(1_200);
          const frames = await page.eval<Lay[]>("window.__lay");
          expect(frames.length).toBeGreaterThan(10);
          const cols = frames[0]!.x.length;
          const colSpread = Array.from({ length: cols }, (_, c) => spread(frames.map((f) => f.x[c]!)));
          const widths = spread(frames.map((f) => f.w));
          const notes = frames.map((f) => f.n).filter((v): v is number => v !== null);
          const foot = frames.map((f) => f.f).filter((v): v is number => v !== null);
          // Only the desktop layout has a sidebar (hidden below md).
          console.log(`${visit} ${width}px: columns spread ${Math.max(...colSpread)}, table width spread ${widths}, bottom ${Math.min(...frames.map((f) => f.b))}..${Math.max(...frames.map((f) => f.b))}, note ${notes.length ? `${Math.min(...notes)}..${Math.max(...notes)}` : "none"}, footer ${foot.length ? `${Math.min(...foot)}..${Math.max(...foot)}` : "none"}`);
          await shot(`sessions-reflow-${visit}-${width}.png`);
          expect(Math.max(...colSpread), "head column left edges").toBeLessThanOrEqual(1);
          expect(widths, "table width").toBeLessThanOrEqual(1);
          expect(notes.length, "the note shows").toBeGreaterThan(0);
          expect(spread(notes), "transcript note top").toBeLessThanOrEqual(4);
          // The table bottom may move once, when the skeleton is replaced, but only by rows the skeleton did not hold: with 16 reserved rows it stays.
          if (visit === "second") expect(spread(frames.map((f) => f.b)), "table bottom").toBeLessThanOrEqual(4);
          if (width >= 768) expect(spread(foot), "sidebar footer top").toBeLessThanOrEqual(1);
          const archiveTops = frames.map((f) => f.a).filter((v): v is number => v !== null);
          if (archiveTops.length > 0) expect(spread(archiveTops), "archive heading top, after it shows").toBeLessThanOrEqual(4);
        } finally {
          gatewayDelayMs = 0; archiveDelayMs = 0; statusDelayMs = 0; treeDelayMs = 0; gatewayRowsOut = undefined; archiveSessions = []; statusAisHome = undefined;
        }
      }, 90_000);
    }
  }
});
