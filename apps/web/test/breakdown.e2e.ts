// End-to-end: the Breakdown page in the built WebUI, driven in real Chromium over CDP.
//
// Not picked up by plain `bun test` (the file name has no .test. part). Run from the repo root with:
//   (cd apps/web && pnpm install --frozen-lockfile && pnpm build) && bun test ./apps/web/test/breakdown.e2e.ts
// Env: AIS_E2E_CHROMIUM (binary), AIS_E2E_EVIDENCE (dir for screenshots), AIS_WEB_E2E_SCRATCH (run folder).
//
// No daemon runs here. A small static server serves apps/web/dist with the single-page fallback and answers the
// identity, pool and breakdown series routes with synthetic data. The page must read the series once per server filter
// set, keep every filter in the URL, rebuild the view from a URL alone, map old links, say honestly when the rollup is
// building or stale, keep its frame while data loads, and open the chart at the newest bucket on a phone.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { Cdp, type Session } from "../../chrome-extension/test/e2e/cdp.ts";
import type { BreakdownSeriesIdentity, BreakdownSeriesResponse } from "../src/types/api.ts";

const repoRoot = join(import.meta.dir, "../../..");
const distDir = process.env.AIS_WEB_DIST ?? join(repoRoot, "apps/web/dist");
const chromium = process.env.AIS_E2E_CHROMIUM
  ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/local/bin/chromium"].find(p => existsSync(p));
const evidence = process.env.AIS_E2E_EVIDENCE;
const scratchRoot = process.env.AIS_WEB_E2E_SCRATCH ?? join(repoRoot, "apps/web/node_modules/.cache/ais-web-e2e");

const DAYS = 90;
const dayKey = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
/** One quiet synthetic history: every day has chat, Bash and one MCP server. Day 0 is today. */
function history(identities: BreakdownSeriesIdentity[], over: Partial<BreakdownSeriesResponse> = {}): BreakdownSeriesResponse {
  const days = Array.from({ length: DAYS }, (_, i) => dayKey(DAYS - 1 - i));
  const kinds = ["conversation", "mcp", "tool"];
  const names = ["conversation", "mcp:chrome", "Bash"];
  const cols = { day: [] as number[], kind: [] as number[], name: [] as number[], calls: [] as number[], input: [] as number[], output: [] as number[], cacheRead: [] as number[], cacheWrite: [] as number[], costUsd: [] as number[] };
  days.forEach((_, d) => {
    [[0, 0, 4, 100, 10, 1], [1, 1, 2, 0, 20, 0.5], [2, 2, 3, 0, 5, 0.25]].forEach(([k, n, calls, input, output, cost]) => {
      cols.day.push(d); cols.kind.push(k!); cols.name.push(n!); cols.calls.push(calls!); cols.input.push(input!); cols.output.push(output!);
      cols.cacheRead.push(0); cols.cacheWrite.push(0); cols.costUsd.push(cost!);
    });
  });
  const rows = cols.day.length;
  return {
    estimate: true, label: "ESTIMATES from local session logs.", attribution: "rule", generatedAt: new Date().toISOString(), zone: "UTC",
    range: { from: null, to: null }, identities, days, kinds, names, models: [], columns: cols, rows,
    totals: { calls: DAYS * 9, input: DAYS * 100, output: DAYS * 35, cacheRead: 0, cacheWrite: 0, costUsd: DAYS * 1.75 },
    grain: "day", truncated: false, complete: true, notes: [], ...over,
  };
}
const ready = (id: string, extra: Partial<BreakdownSeriesIdentity> = {}): BreakdownSeriesIdentity => ({ id, tool: id.split(".")[0]!, identity: id.split(".")[1]!, kind: "identity", state: "ready", filesRead: 3, ...extra });

const claudeKey = ["claude", "alpha"].join(".");
const codexKey = ["codex", "beta"].join(".");
let answer: () => BreakdownSeriesResponse = () => history([ready(claudeKey), ready(codexKey)]);
let delayMs = 0;
const seriesRequests: string[] = [];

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
  if (url.pathname === "/api/usage/breakdown/series") {
    seriesRequests.push(url.search);
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    return json(answer());
  }
  if (url.pathname === "/api/identities") return json({ registries: [{ toolName: "claude", path: "p", identities: [identity("alpha")] }, { toolName: "codex", path: "p", identities: [identity("beta")] }] });
  if (url.pathname === "/api/pools/usage") return json({ todayKey: "2026-11-25", weekStartKey: "2026-11-19", pools: [], gateway: { today: { configured: false, rows: [] }, week: { configured: false, rows: [] } } });
  if (url.pathname === "/api/status") return json({ ok: true, version: "0.0.0-synthetic" });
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
const tableRows = () => page.eval<string[]>(`[...document.querySelectorAll('main tbody tr')].map(r => r.innerText.replace(/\\s+/g, ' ').trim())`);
const hasChart = () => page.eval<boolean>(`!!document.querySelector('main [data-slot=time-series-plot] svg')`);

async function setViewport(width: number, height: number, mobile: boolean): Promise<void> {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
}

/** The console saves page filters in localStorage. One browser profile serves every test of this file, so each navigation starts with an empty store. */
async function freshStorage(): Promise<void> {
  await page.send("Storage.clearDataForOrigin", { origin: base, storageTypes: "local_storage" });
}

async function open(path: string, ready: () => Promise<unknown>): Promise<void> {
  seriesRequests.length = 0;
  await freshStorage();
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
  runDir = await mkdtemp(join(scratchRoot, "ais-web-breakdown-e2e-"));
  shortTmp = await mkdtemp(join(existsSync("/dev/shm") ? "/dev/shm" : scratchRoot, "ais-bd-"));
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
  await setViewport(1440, 900, false);
}, 120_000);

afterAll(async () => {
  try { cdp?.close(); } catch { /* gone */ }
  if (chrome) { chrome.kill(); await chrome.exited; }
  if (server) await server.stop(true);
  if (shortTmp) await rm(shortTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  if (runDir) await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}, 60_000);

describe("Breakdown page", () => {
  test("the default view is all time and all identities, in one read of the series", async () => {
    answer = () => history([ready(claudeKey), ready(codexKey)]);
    await open("/breakdown", async () => (await hasChart()) && (await mainText()).includes("Est. cost (all time)"));
    expect(seriesRequests).toEqual(["?group=name"]);
    const text = await mainText();
    // 90 days at $1.75 a day, labelled as an estimate.
    expect(text).toContain("$157.50");
    expect(text).toContain("estimate");
    expect(await search()).toBe("");
    await shot("breakdown-1-default.png");
  }, 60_000);

  test("kind, metric and granularity are client work: the URL changes, the series is not read again", async () => {
    await open("/breakdown", async () => hasChart());
    const before = await historyLength();
    await pick("Kind", "mcp");
    await waitFor("the kind URL", 5_000, async () => (await search()) === "?kind=mcp");
    await clickAt(`[...document.querySelectorAll('main button')].find(b => b.textContent.trim() === 'Calls')`);
    await waitFor("the metric to apply", 5_000, async () => (await mainText()).includes("Tool calls over time"));
    await clickAt(`[...document.querySelectorAll('main button')].find(b => b.textContent.trim() === 'Weekly')`);
    await waitFor(`the metric URL (now ${await search()})`, 5_000, async () => (await search()) === "?g=week&kind=mcp&metric=calls");
    expect(seriesRequests).toEqual(["?group=name"]);
    expect(await historyLength()).toBe(before);
    // 90 days of 2 MCP calls: the total card is 180 calls, all in the mcp share.
    await waitFor("the calls total", 5_000, async () => (await mainText()).includes("Tool calls (all time)") && (await mainText()).includes("180"));
  }, 60_000);

  test("the tool and the period are server work: one new read each, with the filter in the query", async () => {
    await open("/breakdown", async () => hasChart());
    await pick("Tool", "claude");
    await waitFor("the tool read", 5_000, async () => seriesRequests.length === 2);
    expect(seriesRequests[1]).toBe("?group=name&tool=claude");
    expect(await search()).toBe("?tool=claude");
  }, 60_000);

  test("the URL alone rebuilds the view, on the top consumers tab too", async () => {
    await open("/breakdown/consumers?kind=mcp&metric=calls", async () => (await tableRows()).length > 0);
    const rows = await tableRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("mcp:chrome");
    expect(rows[0]).toContain("180");
    expect(await pathname()).toBe("/breakdown/consumers");
    await open("/breakdown/consumers?kind=tool&metric=tokens&since=30", async () => (await tableRows()).length > 0);
    expect((await tableRows())[0]).toContain("Bash");
    expect(seriesRequests).toHaveLength(1);
    expect(seriesRequests[0]).toMatch(/^\?group=name&from=\d{4}-\d{2}-\d{2}$/);
  }, 60_000);

  test("the top consumers tab is /breakdown/consumers; an unknown tab segment is replaced by the default tab", async () => {
    await open("/breakdown/consumers?kind=mcp", async () => (await tableRows()).length > 0);
    expect(await pathname()).toBe("/breakdown/consumers");
    await open("/breakdown/top?kind=mcp", async () => (await mainText()).includes("Est. cost (all time)"));
    await waitFor("the corrected address", 5_000, async () => (await pathname()) === "/breakdown");
    expect(await search()).toBe("?kind=mcp");
    // History replace: one step back leaves the page, it does not land on the bad address.
    await page.eval("history.back()");
    await sleep(300);
    expect(await pathname()).not.toBe("/breakdown/top");
  }, 60_000);

  test("old links map to the new keys with history replace", async () => {
    await open("/breakdown?days=30&identity=alpha", async () => (await search()) === `?identity=${encodeURIComponent(claudeKey)}&since=30`);
    await waitFor("the mapped read", 5_000, async () => seriesRequests.some((s) => s.includes(`identity=${encodeURIComponent(claudeKey)}`)));
  }, 60_000);

  test("a first build is said so and never shown as no usage; the page keeps its frame", async () => {
    answer = () => history([ready(claudeKey, { state: "building" as const })], { rows: 0, days: [], kinds: [], names: [], columns: { day: [], kind: [], name: [], calls: [], input: [], output: [], cacheRead: [], cacheWrite: [], costUsd: [] }, complete: false, totals: { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 } });
    await open("/breakdown", async () => (await mainText()).includes("Building the first rollup"));
    const text = await mainText();
    expect(text).not.toContain("No usage for these filters");
    expect(text).not.toContain("$0.00");
    await shot("breakdown-2-building.png");
  }, 60_000);

  test("stale, failed and retained sources show in the reserved note", async () => {
    answer = () => history([ready(claudeKey, { state: "stale", filesBehind: 2, filesRetained: 5 }), ready(codexKey, { state: "missing", failedSince: "2026-11-01T00:00:00.000Z" })]);
    await open("/breakdown", async () => (await mainText()).includes("may lag by 2 files"));
    const text = await mainText();
    expect(text).toContain("The rollup failed since");
    expect(text).toContain("5 source files are gone but still count.");
  }, 60_000);

  test("the header, the filter bar, the tabs and the cards do not move when data arrives", async () => {
    answer = () => history([ready(claudeKey)]);
    delayMs = 1200;
    try {
      const frame = () => page.eval<number[]>(`(() => {
        const top = (s) => { const el = document.querySelector(s); return el ? Math.round(el.getBoundingClientRect().top) : -1; };
        return [top('main h1'), top('main [role=group][aria-label=Filters]'), top('main [data-slot=tabs-list]'), top('main [data-slot=stat-card], main [data-slot=stat-card-skeleton]'), top('main [data-slot=chart-skeleton], main [data-slot=time-series-chart], main .border-dashed')];
      })()`);
      await freshStorage();
      await page.send("Page.navigate", { url: `${base}/breakdown` });
      await waitFor("the skeleton frame", 10_000, async () => (await frame()).every((v) => v >= 0));
      const loading = await frame();
      await waitFor("the chart", 10_000, async () => hasChart());
      const loaded = await frame();
      expect(loaded).toEqual(loading);
    } finally {
      delayMs = 0;
    }
  }, 60_000);
});

describe("Breakdown page, ledger source", () => {
  test("shows the source, the tool data day and the lower bound; partial totals say so", async () => {
    answer = () => history([ready(claudeKey)], { source: "gateway-ledger", toolDataFrom: dayKey(30), complete: false });
    await open("/breakdown", async () => (await mainText()).includes("Source: Gateway ledger"));
    const text = await mainText();
    expect(text).toContain("Rollup is catching up. Totals are partial.");
    expect(text).toContain(`Tool data starts on ${dayKey(30)}`);
    expect(text).toContain("lower bound");
    expect(text).toContain("estimate");
    expect(text).toContain("estimate from the gateway ledger, share by kind");
    expect(text).toContain("Estimates from the gateway ledger, stacked by kind");
    expect(text).not.toContain("local logs");
    expect(text).not.toContain("local session logs");
    expect(text).not.toContain("Local-log");
    expect(text).toContain("Days with usage");
    // The source note is never clipped by its slot.
    const clipped = await page.eval<boolean>(`(() => { const n = document.querySelector('main [aria-label="Data source and status"]'); return n.scrollHeight > n.clientHeight + 1; })()`);
    expect(clipped).toBe(false);
    await shot("breakdown-4-ledger-1440.png");
  }, 60_000);

  test("the source note reads in full at 360, 390 and 1440 px and the zone note names no operator step", async () => {
    answer = () => history([ready(claudeKey)], {
      source: "gateway-ledger", toolDataFrom: dayKey(30), complete: false,
      notes: ["Gateway days are cut in UTC. They can differ by one day from the console zone (Asia/Bangkok)."],
    });
    try {
      for (const [w, mobile] of [[360, true], [390, true], [1440, false]] as const) {
        await setViewport(w, 800, mobile);
        await open("/breakdown", async () => (await mainText()).includes("Source: Gateway ledger"));
        const r = await page.eval<{ clipped: boolean; overflow: boolean; text: string }>(`(() => {
          const n = document.querySelector('main [aria-label="Data source and status"]');
          const box = n.getBoundingClientRect();
          return { clipped: n.scrollHeight > n.clientHeight + 1 || getComputedStyle(n).overflowY !== 'visible', overflow: box.right > document.documentElement.clientWidth, text: n.innerText };
        })()`);
        expect(r.clipped).toBe(false);
        expect(r.overflow).toBe(false);
        expect(r.text).toContain("differ by one day from the console zone");
        expect(r.text).not.toContain("AIS_USAGE_DAY_ZONE");
      }
    } finally {
      await setViewport(1440, 900, false);
    }
  }, 60_000);
});

describe("Breakdown page on a phone", () => {
  test("the chart opens at the newest bucket and the page has no sideways overflow", async () => {
    answer = () => history([ready(claudeKey)]);
    await setViewport(360, 740, true);
    try {
      await open("/breakdown", async () => hasChart());
      const geometry = await waitFor("the scroller", 5_000, async () => page.eval<{ left: number; width: number; scroll: number; page: number; client: number } | null>(`(() => {
        const s = document.querySelector('main [data-slot=time-series-scroller]');
        return s ? { left: s.scrollLeft, width: s.clientWidth, scroll: s.scrollWidth, page: document.documentElement.scrollWidth, client: document.documentElement.clientWidth } : null;
      })()`));
      // 90 daily bars are wider than the 360 px screen, and the view sits at the end.
      expect(geometry.scroll).toBeGreaterThan(geometry.width * 2);
      expect(geometry.left + geometry.width).toBeGreaterThanOrEqual(geometry.scroll - 2);
      expect(geometry.page).toBeLessThanOrEqual(geometry.client);
      await shot("breakdown-3-phone.png");
    } finally {
      await setViewport(1440, 900, false);
    }
  }, 60_000);

  test("the chart still opens at the newest bucket when the series answer arrives late, in ledger mode", async () => {
    answer = () => history([ready(claudeKey)], { source: "gateway-ledger", toolDataFrom: dayKey(30) });
    delayMs = 1500;
    await setViewport(390, 844, true);
    try {
      await open("/breakdown", async () => hasChart());
      // The window can change width after the first layout (a headless window has a 500 px minimum). The chart follows.
      await setViewport(500, 844, true);
      await sleep(300);
      await setViewport(390, 844, true);
      await sleep(800);
      const geometry = await page.eval<{ left: number; width: number; scroll: number }>(`(() => {
        const s = document.querySelector('main [data-slot=time-series-scroller]');
        return { left: s.scrollLeft, width: s.clientWidth, scroll: s.scrollWidth };
      })()`);
      expect(geometry.scroll).toBeGreaterThan(geometry.width * 2);
      expect(geometry.left + geometry.width).toBeGreaterThanOrEqual(geometry.scroll - 2);
      await shot("breakdown-5-ledger-390.png");
    } finally {
      delayMs = 0;
      await setViewport(1440, 900, false);
    }
  }, 60_000);
});
