// End-to-end: the Usage page has zero horizontal overflow at phone widths (320, 360, 390, 450 px)
// across every Usage tab in both dark and light themes, the tab bar scrolls cleanly so "Gateway apps"
// is never clipped when active, and the chart tooltip stays strictly inside the viewport bounds.
//
// Not picked up by plain `bun test` (the file name has no .test. part). Run from the repo root with:
//   (cd apps/web && pnpm install --frozen-lockfile && pnpm build) && bun test ./apps/web/test/usage-mobile.e2e.ts
// Env: AIS_E2E_CHROMIUM (binary), AIS_E2E_EVIDENCE (dir for screenshots), AIS_WEB_E2E_SCRATCH (run folder).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { Cdp, type Session } from "../../chrome-extension/test/e2e/cdp.ts";
import type { GatewayUsageResponse, UsageProjectRow, UsageResponse, UsageResult, UsageSeriesResponse } from "../src/types/api.ts";

const repoRoot = join(import.meta.dir, "../../..");
const distDir = process.env.AIS_WEB_DIST ?? join(repoRoot, "apps/web/dist");
const chromium = process.env.AIS_E2E_CHROMIUM
  ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/local/bin/chromium"].find(p => existsSync(p));
const evidence = process.env.AIS_E2E_EVIDENCE;
const scratchRoot = process.env.AIS_WEB_E2E_SCRATCH ?? join(repoRoot, "apps/web/node_modules/.cache/ais-web-e2e");

const NOW = Date.now();
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const dayKey = (back: number) => iso(-back * 86_400_000).slice(0, 10);

const PROVIDERS = ["anthropic", "openai", "xai", "moonshot", "zai", "bedrock", "gemini"];
const MODELS = ["synthetic-model-alpha-long-name", "synthetic-model-beta", "synthetic-model-gamma"];
const APPS = ["synthetic-app-1", "synthetic-app-2", "synthetic-app-3"];
const IDENTITIES = PROVIDERS.flatMap((p) => [1, 2].map((n) => ({ provider: p, name: `SYNTHETIC_FIXTURE-${p}-${n}` })));
const identityDto = (name: string) => ({ name, label: name, configDir: `/x/${name}`, configDirExists: true, effectiveColour: "#000000" });
const REGISTRIES = [
  { toolName: "claude", path: "p", identities: IDENTITIES.filter((i) => i.provider === "anthropic").map((i) => identityDto(i.name)) },
  { toolName: "codex", path: "p", identities: IDENTITIES.filter((i) => i.provider === "openai").map((i) => identityDto(i.name)) },
];

const DAYS = 45;
function cubeDoc(): UsageSeriesResponse {
  const rows: { day: number; provider: string; identity: string; app: string; model: string }[] = [];
  for (let d = 0; d < DAYS; d++) {
    for (const id of IDENTITIES) {
      for (const m of MODELS) {
        rows.push({ day: d, provider: id.provider, identity: id.name, app: APPS[d % APPS.length]!, model: m });
      }
    }
  }
  const dict = {
    day: Array.from({ length: DAYS }, (_, i) => dayKey(DAYS - 1 - i)),
    provider: PROVIDERS,
    identity: IDENTITIES.map((i) => i.name),
    pool: [] as string[],
    app: APPS,
    consumer: [] as string[],
    model: MODELS,
    source: ["gateway"] as Array<"gateway" | "host">,
    costKind: ["estimate"] as Array<"estimate" | "real">,
  };
  return {
    generatedAt: iso(0),
    zone: "UTC",
    dayRule: "synthetic",
    from: dayKey(DAYS - 1),
    to: dayKey(0),
    noModelLabel: "(no model reported)",
    modelRule: "synthetic",
    appRule: "synthetic",
    costRule: "synthetic",
    gatewayAppGrain: true,
    segments: [{ from: dayKey(DAYS - 1), to: dayKey(0), grain: "day" }],
    rows: rows.length,
    dict,
    columns: {
      day: rows.map((r) => r.day),
      provider: rows.map((r) => PROVIDERS.indexOf(r.provider)),
      identity: rows.map((r) => dict.identity.indexOf(r.identity)),
      pool: rows.map(() => -1),
      app: rows.map((r) => APPS.indexOf(r.app)),
      consumer: rows.map(() => -1),
      model: rows.map((r) => MODELS.indexOf(r.model)),
      source: rows.map(() => 0),
      costKind: rows.map(() => 0),
      input: rows.map(() => 1_250_000),
      output: rows.map(() => 240_000),
      cacheRead: rows.map(() => 4_800_000),
      cacheWrite: rows.map(() => 320_000),
      reasoning: rows.map(() => 0),
      messages: rows.map(() => 14),
      cost: rows.map(() => 12.34),
    },
    errors: [],
  };
}

function usageDoc(): UsageResponse {
  const results: UsageResult[] = IDENTITIES.map((id, i) => ({
    provider: id.provider,
    identity: { name: id.name, label: id.name, configDir: `/x/${id.name}` },
    ...(i % 5 === 2
      ? { error: "synthetic failure" }
      : {
          report: { entries: [], totalInput: 120_000, totalOutput: 30_000, totalCacheRead: 400_000, totalCacheWrite: 50_000, totalMessages: 18, totalCost: 42.5 },
          dateSpan: { firstMs: NOW - 86_400_000 * 14, lastMs: NOW },
        }),
  }));
  return { results, generatedAt: iso(0) };
}

function projectsDoc(): { rows: UsageProjectRow[]; generatedAt: string; source: "gateway-ledger"; complete: boolean; projectDataFrom: string } {
  const rows: UsageProjectRow[] = Array.from({ length: 12 }, (_, i) => ({
    path: "",
    project: `synthetic-org-${i % 4}/synthetic-repository-name-${i}`,
    source: "ledger",
    provider: "anthropic",
    identity: IDENTITIES[0]!.name,
    tool: "claude",
    date: dayKey(i % 10),
    cost: 15.5 + i * 3.25,
    input: 50_000 * (i + 1),
    output: 12_000 * (i + 1),
    cacheRead: 100_000,
    cacheWrite: 10_000,
    messages: 20 + i,
    lastMs: NOW - i * 3_600_000,
  } as UsageProjectRow));
  return { rows, generatedAt: iso(0), source: "gateway-ledger", complete: true, projectDataFrom: dayKey(30) };
}

function gatewayUsageDoc(): GatewayUsageResponse {
  return {
    configured: true,
    rows: [
      { app: "synthetic-agent-runner", provider: "anthropic", tokens: 12_400_000 },
      { app: "synthetic-ci-reviewer", provider: "openai", tokens: 4_850_000 },
      { app: "synthetic-background-worker", provider: "gemini", tokens: 1_920_000 },
    ],
  };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const CACHED_CUBE = cubeDoc();
const CACHED_USAGE = usageDoc();
const CACHED_PROJECTS = projectsDoc();
const CACHED_GATEWAY = gatewayUsageDoc();

async function serve(req: Request): Promise<Response> {
  const url = new URL(req.url);
  switch (url.pathname) {
    case "/api/usage": return json(CACHED_USAGE);
    case "/api/usage/series": return json(CACHED_CUBE);
    case "/api/usage/projects": return json(CACHED_PROJECTS);
    case "/api/gateway/usage": return json(CACHED_GATEWAY);
    case "/api/identities": return json({ registries: REGISTRIES });
    case "/api/pools/usage": return json({ todayKey: dayKey(0), weekStartKey: dayKey(6), pools: [], gateway: { today: { configured: false, rows: [] }, week: { configured: false, rows: [] } } });
    case "/api/status": return json({ ok: true, version: "0.0.0-synthetic" });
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
    await sleep(40);
  }
}

let server: ReturnType<typeof Bun.serve> | undefined;
let runDir = "";
let shortTmp = "";
let chrome: ReturnType<typeof Bun.spawn> | undefined;
let cdp: Cdp | undefined;
let page: Session;
let base = "";

async function setViewport(width: number, height: number): Promise<void> {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true });
  await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, configuration: "mobile" });
}

async function setDesktopViewport(width: number, height: number): Promise<void> {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await page.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await page.send("Emulation.setEmitTouchEventsForMouse", { enabled: false, configuration: "desktop" });
}

async function setTheme(theme: "dark" | "light"): Promise<void> {
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
  await page.eval(`document.documentElement.classList.toggle("dark", ${theme === "dark"})`);
}

async function shot(name: string): Promise<void> {
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  const r = await page.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
  await writeFile(join(evidence, name), Buffer.from(r.data, "base64"));
}

const MEASURE_OVERFLOW = `(() => {
  const doc = document.documentElement;
  const vw = window.innerWidth;
  const cw = doc.clientWidth;
  const sw = doc.scrollWidth;
  const bsw = document.body.scrollWidth;
  const offenders = [];
  for (const el of document.querySelectorAll("main *")) {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    // Ignore children inside horizontal scrollers that clip them.
    let clipped = false;
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const ov = getComputedStyle(p).overflowX;
      if (ov === "auto" || ov === "scroll" || ov === "hidden" || ov === "clip") { clipped = true; break; }
    }
    if (clipped) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.right > cw + 1) {
      offenders.push(el.tagName.toLowerCase() + (el.getAttribute("data-slot") ? "[" + el.getAttribute("data-slot") + "]" : "") + " right=" + Math.round(r.right) + " > " + cw);
    }
  }
  return { innerWidth: vw, clientWidth: cw, scrollWidth: sw, bodyScrollWidth: bsw, offenders: offenders.slice(0, 10) };
})()`;

beforeAll(async () => {
  if (!chromium) throw new Error("no Chromium found; set AIS_E2E_CHROMIUM");
  if (!existsSync(join(distDir, "index.html"))) throw new Error(`apps/web is not built (${distDir}/index.html missing); run pnpm build in apps/web`);
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: serve });
  base = `http://127.0.0.1:${server.port}`;
  await mkdir(scratchRoot, { recursive: true });
  runDir = await mkdtemp(join(scratchRoot, "ais-web-usage-mobile-e2e-"));
  shortTmp = await mkdtemp(join(existsSync("/dev/shm") ? "/dev/shm" : scratchRoot, "ais-um-"));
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
}, 120_000);

afterAll(async () => {
  try { cdp?.close(); } catch { /* gone */ }
  if (chrome) { chrome.kill(); await chrome.exited; }
  if (server) await server.stop(true);
  if (shortTmp) await rm(shortTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  if (runDir) await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}, 60_000);

const PHONE_WIDTHS = [320, 360, 390, 450] as const;
const USAGE_TABS = [
  "/usage",
  "/usage?metric=cost&g=day",
  "/usage?metric=tokens&g=week",
  "/usage?metric=cost&g=month",
  "/usage/models",
  "/usage/sources",
  "/usage/projects",
  "/usage/repos",
  "/usage/orgs",
  "/usage/gateway",
] as const;

describe("Usage page mobile overflow across all tabs and themes", () => {
  for (const width of PHONE_WIDTHS) {
    for (const theme of ["dark", "light"] as const) {
      test(`${width} px (${theme}): zero horizontal page overflow across every Usage tab`, async () => {
        await setViewport(width, 844);
        for (const route of USAGE_TABS) {
          await page.send("Page.navigate", { url: `${base}${route}` });
          await waitFor(`page ready (${route})`, 15_000, async () =>
            page.eval<boolean>(`!!document.querySelector('main nav[aria-label="Page sections"]') && !document.querySelector('main [data-slot=skeleton], main .animate-pulse')`),
          );
          await setTheme(theme);
          await sleep(150);
          const m = await page.eval<{ innerWidth: number; clientWidth: number; scrollWidth: number; bodyScrollWidth: number; offenders: string[] }>(MEASURE_OVERFLOW);
          expect(m.scrollWidth <= m.innerWidth, `${width}px ${theme} ${route}: scrollWidth ${m.scrollWidth} > innerWidth ${m.innerWidth}; offenders: ${m.offenders.join(", ")}`).toBe(true);
          expect(m.scrollWidth <= m.clientWidth, `${width}px ${theme} ${route}: scrollWidth ${m.scrollWidth} > clientWidth ${m.clientWidth}; offenders: ${m.offenders.join(", ")}`).toBe(true);
          expect(m.bodyScrollWidth <= m.clientWidth, `${width}px ${theme} ${route}: body.scrollWidth ${m.bodyScrollWidth} > clientWidth ${m.clientWidth}`).toBe(true);
          expect(m.offenders, `${width}px ${theme} ${route}: unclipped offenders`).toEqual([]);
        }
      }, 60_000);
    }
  }
});

describe("Usage page tab bar scrolls cleanly at phone width", () => {
  for (const width of PHONE_WIDTHS) {
    test(`${width} px: Gateway apps tab scrolls fully into view when active without clipping or page overflow`, async () => {
      await setViewport(width, 844);
      await page.send("Page.navigate", { url: `${base}/usage/gateway` });
      await waitFor("gateway tab ready", 15_000, async () =>
        page.eval<boolean>(`!!document.querySelector('main nav[aria-label="Page sections"] [aria-current="page"]') && !document.querySelector('main .animate-pulse')`),
      );
      await sleep(150);
      const tabState = await page.eval<{
        navLeft: number;
        navRight: number;
        activeLeft: number;
        activeRight: number;
        activeText: string;
        clientWidth: number;
        scrollWidth: number;
      }>(`(() => {
        const nav = document.querySelector('main nav[aria-label="Page sections"]');
        const active = nav.querySelector('[aria-current="page"]');
        const nr = nav.getBoundingClientRect();
        const ar = active.getBoundingClientRect();
        return {
          navLeft: nr.left,
          navRight: nr.right,
          activeLeft: ar.left,
          activeRight: ar.right,
          activeText: active.textContent.trim(),
          clientWidth: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
        };
      })()`);
      expect(tabState.activeText).toBe("Gateway apps");
      expect(tabState.scrollWidth <= tabState.clientWidth).toBe(true);
      expect(tabState.navRight <= tabState.clientWidth + 0.5).toBe(true);
      expect(tabState.activeLeft >= tabState.navLeft - 0.5, "active tab left inside nav").toBe(true);
      expect(tabState.activeRight <= tabState.navRight + 0.5, "active tab right inside nav").toBe(true);
      await shot(`usage-gateway-tab-${width}.png`);
    }, 30_000);
  }
});

describe("Usage chart tooltip stays strictly inside viewport at phone width", () => {
  for (const width of PHONE_WIDTHS) {
    for (const metric of ["cost", "tokens"] as const) {
      test(`${width} px (${metric}): tooltip stays inside viewport when tapping leftmost, middle and rightmost visible bars`, async () => {
        await setViewport(width, 844);
        await page.send("Page.navigate", { url: `${base}/usage?metric=${metric}&g=day` });
        await waitFor("chart bars rendered", 15_000, async () =>
          page.eval<boolean>(`document.querySelectorAll('[data-slot="time-series-plot"] rect').length > 0`),
        );
        await sleep(200);
        // Scroll the chart card into view so bars are inside the viewport.
        await page.eval(`document.querySelector('[data-slot="time-series-chart"]').scrollIntoView({ block: "center" })`);
        await sleep(100);

        const bars = await page.eval<Array<{ x: number; y: number }>>(`(() => {
          const scroller = document.querySelector('[data-slot="time-series-scroller"]').getBoundingClientRect();
          const rects = [...document.querySelectorAll('[data-slot="time-series-plot"] rect')]
            .map((el) => el.getBoundingClientRect())
            .filter((r) => r.width > 2 && r.height > 4 && r.left >= scroller.left + 1 && r.right <= scroller.right - 1)
            .sort((a, b) => a.left - b.left);
          if (rects.length === 0) return [];
          const pick = [rects[0], rects[Math.floor(rects.length / 2)], rects[rects.length - 1]];
          return pick.map((r) => ({ x: Math.round(r.left + r.width / 2), y: Math.round(r["top"] + r.height / 2) }));
        })()`);
        expect(bars.length).toBeGreaterThan(0);

        for (let i = 0; i < bars.length; i++) {
          const pt = bars[i]!;
          await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
          await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
          await waitFor("tooltip visible", 5_000, async () =>
            page.eval<boolean>(`(() => { const t = document.querySelector('[role="tooltip"]'); return !!t && getComputedStyle(t).visibility === "visible"; })()`),
          );
          const tip = await page.eval<{
            left: number;
            right: number;
            tipTop: number;
            bottom: number;
            viewportWidth: number;
            viewportHeight: number;
            scrollWidth: number;
          }>(`(() => {
            const t = document.querySelector('[role="tooltip"]').getBoundingClientRect();
            return {
              left: t.left,
              right: t.right,
              tipTop: t["top"],
              bottom: t.bottom,
              viewportWidth: document.documentElement.clientWidth,
              viewportHeight: document.documentElement.clientHeight,
              scrollWidth: document.documentElement.scrollWidth,
            };
          })()`);
          expect(tip.left >= 7.5, `tooltip left ${tip.left} >= 8 (margin)`).toBe(true);
          expect(tip.right <= tip.viewportWidth - 7.5, `tooltip right ${tip.right} <= ${tip.viewportWidth - 8} (margin)`).toBe(true);
          expect(tip.tipTop >= 7.5, `tooltip top ${tip.tipTop} >= 8 (margin)`).toBe(true);
          expect(tip.bottom <= tip.viewportHeight - 7.5, `tooltip bottom ${tip.bottom} <= ${tip.viewportHeight - 8} (margin)`).toBe(true);
          expect(tip.scrollWidth <= tip.viewportWidth, `scrollWidth ${tip.scrollWidth} <= clientWidth ${tip.viewportWidth}`).toBe(true);
          if (i === bars.length - 1) await shot(`usage-tooltip-${metric}-${width}.png`);
        }
      }, 45_000);
    }
  }
});

describe("Usage chart bars are keyboard focusable and support Escape/Enter", () => {
  test("focus opens tooltip, Enter pins across blur, and Escape dismisses it", async () => {
    await setDesktopViewport(1024, 800);
    await page.send("Page.navigate", { url: `${base}/usage?metric=tokens&g=day` });
    await waitFor("focusable chart bars rendered", 15_000, async () =>
      page.eval<boolean>(`document.querySelectorAll('[data-slot="time-series-plot"] rect[tabindex="0"]').length > 0`),
    );
    await sleep(150);
    await page.eval(`document.querySelector('[data-slot="time-series-chart"]').scrollIntoView({ block: "center" })`);
    await sleep(100);

    const barInfo = await page.eval<{ role: string | null; ariaLabel: string | null; focused: boolean }>(`(() => {
      const scroller = document.querySelector('[data-slot="time-series-scroller"]').getBoundingClientRect();
      const rects = [...document.querySelectorAll('[data-slot="time-series-plot"] rect[tabindex="0"]')]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 2 && r.height > 4 && r.left >= scroller.left + 1 && r.right <= scroller.right - 1;
        });
      const target = rects[Math.floor(rects.length / 2)];
      if (!target) return { role: null, ariaLabel: null, focused: false };
      target.focus();
      return {
        role: target.getAttribute("role"),
        ariaLabel: target.getAttribute("aria-label"),
        focused: document.activeElement === target,
      };
    })()`);
    expect(barInfo.focused).toBe(true);
    expect(barInfo.role).toBe("button");
    expect(barInfo.ariaLabel).toMatch(/\d{4}-\d{2}-\d{2}.*total/i);

    await waitFor("tooltip visible on focus", 5_000, async () =>
      page.eval<boolean>(`(() => { const t = document.querySelector('[role="tooltip"]'); return !!t && getComputedStyle(t).visibility === "visible"; })()`),
    );

    // Escape dismisses the tooltip.
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await waitFor("tooltip dismissed on Escape", 5_000, async () =>
      page.eval<boolean>(`!document.querySelector('[role="tooltip"]')`),
    );

    // Enter toggles pin on the focused bar, keeping the tooltip open after blur.
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await waitFor("tooltip pinned on Enter", 5_000, async () =>
      page.eval<boolean>(`(() => {
        const t = document.querySelector('[role="tooltip"]');
        const active = document.activeElement;
        return !!t && getComputedStyle(t).visibility === "visible" && active?.getAttribute("aria-pressed") === "true";
      })()`),
    );

    // Space unpins the focused bar, then Enter pins it again so blur keeps it visible.
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    await waitFor("tooltip unpinned on Space", 5_000, async () =>
      page.eval<boolean>(`document.activeElement?.getAttribute("aria-pressed") === "false"`),
    );
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await waitFor("tooltip re-pinned on Enter", 5_000, async () =>
      page.eval<boolean>(`document.activeElement?.getAttribute("aria-pressed") === "true"`),
    );

    await page.eval(`document.activeElement?.blur()`);
    await sleep(100);
    const staysPinned = await page.eval<boolean>(`!!document.querySelector('[role="tooltip"]')`);
    expect(staysPinned).toBe(true);

    // Escape dismisses the pinned tooltip as well.
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await waitFor("pinned tooltip dismissed on Escape", 5_000, async () =>
      page.eval<boolean>(`!document.querySelector('[role="tooltip"]')`),
    );
  }, 30_000);
});

describe("Usage tab strip scrollbar respects pointer precision", () => {
  test("fine pointer keeps the horizontal scrollbar accessible when overflowing", async () => {
    await setDesktopViewport(420, 800);
    await page.send("Page.navigate", { url: `${base}/usage` });
    await waitFor("usage tabs ready", 15_000, async () =>
      page.eval<boolean>(`!!document.querySelector('main nav[aria-label="Page sections"]') && !document.querySelector('main .animate-pulse')`),
    );
    await sleep(100);
    const fine = await page.eval<{
      pointerCoarse: boolean;
      scrollbarWidth: string;
      overflows: boolean;
      pageOverflows: boolean;
    }>(`(() => {
      const nav = document.querySelector('main nav[aria-label="Page sections"]');
      return {
        pointerCoarse: window.matchMedia("(pointer: coarse)").matches,
        scrollbarWidth: getComputedStyle(nav).scrollbarWidth,
        overflows: nav.scrollWidth > nav.clientWidth,
        pageOverflows: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    })()`);
    expect(fine.pointerCoarse).toBe(false);
    expect(fine.overflows).toBe(true);
    expect(fine.scrollbarWidth).not.toBe("none");
    expect(fine.pageOverflows).toBe(false);

    // Coarse pointer keeps the scrollbar hidden at phone width.
    await setViewport(390, 844);
    await sleep(100);
    const coarse = await page.eval<{ pointerCoarse: boolean; scrollbarWidth: string }>(`(() => {
      const nav = document.querySelector('main nav[aria-label="Page sections"]');
      return {
        pointerCoarse: window.matchMedia("(pointer: coarse)").matches,
        scrollbarWidth: getComputedStyle(nav).scrollbarWidth,
      };
    })()`);
    expect(coarse.pointerCoarse).toBe(true);
    expect(coarse.scrollbarWidth).toBe("none");
  }, 30_000);
});
