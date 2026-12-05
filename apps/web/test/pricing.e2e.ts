// End-to-end: the Pricing page in the built WebUI, driven in real Chromium over CDP.
//
// Not picked up by plain `bun test` (the file name has no .test. part). Run from the repo root with:
//   (cd apps/web && pnpm install --frozen-lockfile && pnpm build) && bun test ./apps/web/test/pricing.e2e.ts
// Env: AIS_E2E_CHROMIUM (binary), AIS_E2E_EVIDENCE (dir for screenshots), AIS_WEB_E2E_SCRATCH (run folder).
//
// No daemon runs here. A small static server serves apps/web/dist and answers /api/pricing with synthetic data, 3 s late.
// Everything above the filter row must hold its final height before the data arrives, and the blocks below it must not
// move the first table row or the first card: the filter row moves by at most 1 px and layout shift stays under 0.02.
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

const PROVIDERS = ["anthropic", "openai", "xai", "moonshot", "zai", "bedrock"];
type Variant = { name: string; fetched: boolean; unpriced: number; usageAvailable: boolean; stale?: true; catalogueAgeSeconds?: number };
const VARIANTS: Variant[] = [
  { name: "litellm with unpriced", fetched: true, unpriced: 2, usageAvailable: true },
  { name: "fallback rates", fetched: false, unpriced: 0, usageAvailable: true },
  { name: "fallback rates, no usage data", fetched: false, unpriced: 0, usageAvailable: false },
];
function pricingDoc(v: Variant) {
  const models = Array.from({ length: 24 }, (_, i) => {
    const unpriced = i < v.unpriced;
    return {
      model: `synthetic-model-${i}`, provider: PROVIDERS[i % PROVIDERS.length]!,
      inputPer1M: unpriced ? null : 1 + i, outputPer1M: unpriced ? null : 5 + i, cacheReadPer1M: unpriced ? null : 0.1, cacheWritePer1M: unpriced ? null : 1.25,
      source: unpriced ? "unpriced" : v.fetched ? "litellm" : "fallback", used: v.usageAvailable && i % 2 === 0,
    };
  });
  return {
    fetchedAt: v.fetched ? new Date(Date.now() - 5 * 60_000).toISOString() : null,
    litellmUrl: "x", litellmCount: v.fetched ? 22 : 0, fallbackCount: v.fetched ? 0 : 24,
    aliasCount: 0, unpricedCount: v.unpriced, providers: PROVIDERS, usageAvailable: v.usageAvailable, models,
    stale: v.stale,
    catalogueRevision: v.catalogueAgeSeconds === undefined ? undefined : new Date(Date.now() - v.catalogueAgeSeconds * 1000).toISOString(),
    snapshotAgeSeconds: v.catalogueAgeSeconds,
  };
}

let pricingDelayMs = 3_000;
let variant: Variant = VARIANTS[0]!;

let server: ReturnType<typeof Bun.serve> | undefined;
let runDir = "";
let shortTmp = "";
let chrome: ReturnType<typeof Bun.spawn> | undefined;
let cdp: Cdp | undefined;
let page: Session;
let base = "";

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function serve(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/api/pricing") {
    if (pricingDelayMs > 0) await new Promise((r) => setTimeout(r, pricingDelayMs));
    return json(pricingDoc(variant));
  }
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
    await sleep(50);
  }
}

async function setViewport(width: number, height: number, mobile: boolean): Promise<void> {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
}

async function shot(name: string): Promise<void> {
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  const r = await page.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
  await writeFile(join(evidence, name), Buffer.from(r.data, "base64"));
}

beforeAll(async () => {
  if (!chromium) throw new Error("no Chromium found; set AIS_E2E_CHROMIUM");
  if (!existsSync(join(distDir, "index.html"))) throw new Error(`apps/web is not built (${distDir}/index.html missing); run pnpm build in apps/web`);
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: serve });
  base = `http://127.0.0.1:${server.port}`;
  await mkdir(scratchRoot, { recursive: true });
  runDir = await mkdtemp(join(scratchRoot, "ais-web-pricing-e2e-"));
  shortTmp = await mkdtemp(join(existsSync("/dev/shm") ? "/dev/shm" : scratchRoot, "ais-pr-"));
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
const FILTER_TOP = "(document.querySelector('main [role=group][aria-label=Filters]')?.getBoundingClientRect().top ?? null)";
const FIRST_TOP = "([...document.querySelectorAll('main table tbody tr, main .md\\\\:hidden > div')].find((e) => e.getBoundingClientRect().height > 0)?.getBoundingClientRect().top ?? null)";
const LOADED = "/\\d+ models/.test(document.querySelector('main').innerText) && !document.querySelector('main [aria-busy=true]')";

/** Seeds what the page remembers about the loaded blocks (chip count and note line), as a second visit has it. */
async function seedShape(v: Variant): Promise<void> {
  await page.send("Page.navigate", { url: `${base}/api/status` });
  await sleep(200);
  await page.eval(`sessionStorage.setItem('ais.pricing.shape', JSON.stringify({ chips: ${v.usageAvailable ? PROVIDERS.length / 2 : PROVIDERS.length}, note: ${!v.usageAvailable || v.stale === true} }))`);
}

describe("Pricing page holds its frame while the data is late", () => {
  for (const [width, height, mobile] of [[360, 800, true], [390, 844, true], [1440, 900, false]] as const) {
    for (const v of VARIANTS) {
      test(`${width} px, ${v.name}: filter row moves at most 1 px, first row at most 4 px, layout shift under 0.02`, async () => {
        variant = v;
        pricingDelayMs = 3_000;
        await setViewport(width, height, mobile);
        await seedShape(v);
        await page.send("Page.navigate", { url: `${base}/pricing` });
        const before = await waitFor("the filter row", 20_000, async () => page.eval<number | null>(FILTER_TOP));
        // First paint: the answer is still 3 s away.
        expect(await page.eval<boolean>(LOADED)).toBe(false);
        await sleep(300);
        const firstBefore = await page.eval<number | null>(FIRST_TOP);
        if (v === VARIANTS[0]) await shot(`d18-pricing-loading-${width}.png`);
        await waitFor("the loaded table", 15_000, async () => page.eval<boolean>(LOADED));
        await sleep(400);
        const after = await page.eval<number | null>(FILTER_TOP);
        const firstAfter = await page.eval<number | null>(FIRST_TOP);
        const shifts = await page.eval<string>("JSON.stringify(window.__shifts ?? [])");
        console.log(`${width}px ${v.name}: filter row ${before} -> ${after}, first row ${firstBefore} -> ${firstAfter}, CLS ${(await cls()).toFixed(4)} ${shifts}`);
        if (v === VARIANTS[0]) await shot(`d18-pricing-loaded-${width}.png`);
        expect(Math.abs((after ?? 0) - (before ?? 0))).toBeLessThanOrEqual(1);
        expect(Math.abs((firstAfter ?? 0) - (firstBefore ?? 0))).toBeLessThanOrEqual(4);
        expect(await cls(), shifts).toBeLessThan(0.02);
      }, 60_000);
    }
  }

  test("a first visit with no memory still keeps the filter row still", async () => {
    variant = VARIANTS[0]!;
    pricingDelayMs = 2_500;
    await setViewport(390, 844, true);
    await page.send("Page.navigate", { url: `${base}/api/status` });
    await sleep(200);
    await page.eval("sessionStorage.clear()");
    await page.send("Page.navigate", { url: `${base}/pricing` });
    const before = await waitFor("the filter row", 20_000, async () => page.eval<number | null>(FILTER_TOP));
    await waitFor("the loaded table", 15_000, async () => page.eval<boolean>(LOADED));
    await sleep(300);
    expect(Math.abs(((await page.eval<number | null>(FILTER_TOP)) ?? 0) - (before ?? 0))).toBeLessThanOrEqual(1);
  }, 60_000);

  for (const [width, height, mobile] of [[390, 844, true], [1440, 900, false]] as const) {
    for (const theme of ["light", "dark"] as const) {
      for (const state of ["fresh", "stale"] as const) {
        test(`${width} px ${theme} ${state}: the header and notice match the catalogue age`, async () => {
          variant = { ...VARIANTS[0]!, stale: state === "stale" ? true : undefined, catalogueAgeSeconds: state === "stale" ? 180 : 12 };
          pricingDelayMs = 0;
          await setViewport(width, height, mobile);
          await seedShape(variant);
          await page.send("Page.navigate", { url: `${base}/pricing` });
          await waitFor("the loaded table", 15_000, () => page.eval<boolean>(LOADED));
          await page.eval(`document.documentElement.classList.toggle('dark', ${theme === "dark"})`);
          const main = await page.eval<string>("document.querySelector('main').innerText");
          if (state === "stale") {
            expect(main).toContain("Updated 3m ago");
            expect(main).toContain("The price catalogue is stale. Last refreshed 3m ago.");
          } else {
            expect(main).toMatch(/Updated 1[2-9]s ago/);
            expect(main).not.toContain("The price catalogue is stale.");
          }
          await shot(`pricing-${state}-${width}-${theme}.png`);
        }, 30_000);
      }
    }
  }
});
